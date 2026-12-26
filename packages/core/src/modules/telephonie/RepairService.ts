import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { inChunks } from "../../domain/periodReads";
import { assertValidAmount } from "../../domain/validation";
import { todayISO } from "../../domain/expiry";
import { checkApproval, verifyApprovalInput, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { findOrCreateCustomerByNameAndPhone } from "../../services/CustomersService";
import { nextDocumentNumber } from "../../services/documentNumber";
import { createSale } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { ensureLocationsForStore } from "../../services/StockService";
import { consumeMountedParts, consumeRepairParts, REPAIR_DEPOSIT_KIND, REPAIR_DEPOSIT_REFUND_KIND, REPAIR_EXTENSION_ID, type RepairSaleData } from "./RepairExtensions";
import { normalizeSerial, warrantyEndAfterDays } from "./serials";
import { getTechnicianOfStore } from "./TechnicianService";
import { getVariantProfiles } from "./TelephonieService";

// Atelier de réparation : un appareil est déposé, chiffré (devis), réparé puis remis. L'acompte n'est PAS une vente :
// la vente du prix entier est créée à la remise (le solde seul est alors encaissé), ou quand l'acompte est conservé
// après une annulation. Écritures réservées au Maître. Les pièces détachées sont comprises dans
// le devis et sortent du stock à la remise (réparation gratuite : en perte).

export type Repair = typeof schema.telephonieRepairs.$inferSelect;
export type RepairPaymentMethod = "cash" | "card" | "mobile_money";
/** États d'une réparation en cours, dans l'ordre habituel. */
export const OPEN_REPAIR_STATUSES = ["received", "quoted", "repairing", "ready"] as const;
export type OpenRepairStatus = (typeof OPEN_REPAIR_STATUSES)[number];

const METHODS: RepairPaymentMethod[] = ["cash", "card", "mobile_money"];
const CLOSED = ["delivered", "cancelled"];
const MAX_WARRANTY_DAYS = 3650;
/** Un appareil prêt depuis ce nombre de jours est à relancer. */
export const UNCOLLECTED_REPAIR_DAYS = 7;

/** Appareil prêt que le client n'est pas venu chercher. `now` et `readyAt` en UTC. */
export function isUncollected(repair: Pick<Repair, "status" | "readyAt">, now: Date = new Date()): boolean {
  if (repair.status !== "ready" || !repair.readyAt) return false;
  return now.getTime() - Date.parse(repair.readyAt.replace(" ", "T") + "Z") >= UNCOLLECTED_REPAIR_DAYS * 86_400_000;
}

function assertWarrantyDays(days: number) {
  if (!Number.isInteger(days) || days < 0 || days > MAX_WARRANTY_DAYS) throw new Error(t("telephonie.errors.repairWarrantyInvalid"));
}

function assertMethod(method: RepairPaymentMethod) {
  if (!METHODS.includes(method)) throw new Error(t("telephonie.errors.methodInvalid"));
}

async function getOpenRepair(db: Database, repairId: number): Promise<Repair> {
  const repair = await db.select().from(schema.telephonieRepairs).where(eq(schema.telephonieRepairs.id, repairId)).get();
  if (!repair || CLOSED.includes(repair.status)) throw new Error(t("telephonie.errors.repairClosed"));
  return repair;
}

// L'article sous lequel les réparations sont vendues : créé à la première réparation, sans stock ni prix catalogue.
async function ensureRepairVariant(db: Database): Promise<void> {
  const settings = await getSettings(db);
  if (settings.telephonieRepairVariantId != null) return;
  const product = await db
    .insert(schema.products)
    .values({ name: t("telephonie.repairs.productName"), unit: "unite", purchasePrice: 0, salePrice: 0, lowStockThreshold: 0, isActive: false })
    .returning()
    .get();
  const variant = await db.insert(schema.productVariants).values({ productId: product.id, attributes: "{}" }).returning().get();
  await db.update(schema.businessSettings).set({ telephonieRepairVariantId: variant.id }).where(eq(schema.businessSettings.id, settings.id)).run();
}

export interface RepairFields {
  device: string;
  serial?: string;
  problem: string;
  intakeNotes?: string;
  /** Devis TTC ; absent = pas encore chiffré. */
  quote?: number | null;
  /** Garantie donnée sur la réparation, en jours à partir de la remise (absent = inchangée, 0 = aucune). */
  warrantyDays?: number;
  /** Technicien qui répare (absent = inchangé, null = personne). */
  technicianId?: number | null;
}

function cleanFields(input: RepairFields) {
  const device = input.device.trim();
  const problem = input.problem.trim();
  if (!device) throw new Error(t("telephonie.errors.deviceRequired"));
  if (!problem) throw new Error(t("telephonie.errors.problemRequired"));
  if (input.quote != null) assertValidAmount(input.quote, { allowZero: true });
  if (input.warrantyDays != null) assertWarrantyDays(input.warrantyDays);
  return {
    ...(input.warrantyDays != null ? { warrantyDays: input.warrantyDays } : {}),
    ...(input.technicianId !== undefined ? { technicianId: input.technicianId } : {}),
    device,
    problem,
    serial: normalizeSerial(input.serial ?? "") || null,
    intakeNotes: input.intakeNotes?.trim() || null,
    quote: input.quote == null ? null : roundMoney(input.quote),
  };
}

async function insertDeposit(db: Database, repair: { id: number; storeId: number }, amount: number, method: RepairPaymentMethod, userId: number) {
  await db.insert(schema.payments).values({
    referenceType: REPAIR_DEPOSIT_KIND,
    referenceId: repair.id,
    method,
    amount,
    receivedBy: userId,
    storeId: repair.storeId,
  });
}

export interface CreateRepairInput extends RepairFields {
  storeId: number;
  customerId?: number;
  /** Client absent de la liste : retrouvé par téléphone ou par nom, sinon créé. */
  customerName?: string;
  customerPhone?: string;
  deposit?: number;
  depositMethod?: RepairPaymentMethod;
  userId: number;
}

export async function createRepair(db: Database, input: CreateRepairInput, actingPermissions: PermissionSet): Promise<Repair> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const fields = cleanFields(input);
  assertValidAmount(input.deposit ?? 0, { allowZero: true });
  const deposit = roundMoney(input.deposit ?? 0);
  if (fields.quote != null && deposit > fields.quote) throw new Error(t("telephonie.errors.depositTooHigh"));
  const method = input.depositMethod ?? "cash";
  if (deposit > 0) assertMethod(method);
  const phone = input.customerPhone?.trim() || null;

  return withTransaction(async () => {
    const customer = input.customerId
      ? await db.select().from(schema.customers).where(eq(schema.customers.id, input.customerId)).get()
      : input.customerName?.trim()
        ? await findOrCreateCustomerByNameAndPhone(db, input.customerName.trim(), phone ?? undefined)
        : undefined;
    if (!customer) throw new Error(t("telephonie.errors.customerRequired"));
    await ensureRepairVariant(db);
    if (fields.technicianId != null) await getTechnicianOfStore(db, fields.technicianId, input.storeId, true);
    const repair = await db
      .insert(schema.telephonieRepairs)
      .values({
        ...fields,
        number: await nextDocumentNumber(db, schema.telephonieRepairs, "REP"),
        storeId: input.storeId,
        customerId: customer.id,
        customerName: customer.fullName,
        customerPhone: phone ?? customer.phone,
        deposit,
        depositMethod: deposit > 0 ? method : null,
        createdBy: input.userId,
      })
      .returning()
      .get();
    if (deposit > 0) await insertDeposit(db, repair, deposit, method, input.userId);
    await logAction(db, { userId: input.userId, action: "create_repair", entity: "telephonie_repair", entityId: repair.id, metadata: { number: repair.number, quote: fields.quote, deposit } });
    return repair;
  });
}

/**
 * Corrige la fiche et le devis d'une réparation en cours. Baisser un devis déjà donné est une remise : elle demande le
 * droit de l'approuver ou un responsable, quel que soit le montant.
 */
export async function updateRepair(
  db: Database,
  input: RepairFields & { repairId: number; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const fields = cleanFields(input);
  // Responsable vérifié hors transaction (son compteur d'essais doit survivre à un refus).
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);
  await withTransaction(async () => {
    const repair = await getOpenRepair(db, input.repairId);
    // Effacer un devis puis en redonner un plus bas contournerait l'approbation.
    if (fields.quote == null && repair.quote != null) throw new Error(t("telephonie.errors.quoteCannotBeErased"));
    if (fields.quote != null && fields.quote < repair.deposit) throw new Error(t("telephonie.errors.quoteBelowDeposit"));
    if (fields.technicianId != null && fields.technicianId !== repair.technicianId) {
      await getTechnicianOfStore(db, fields.technicianId, repair.storeId, true);
    }
    const reduction = repair.quote != null && fields.quote != null ? roundMoney(repair.quote - fields.quote) : 0;
    const approvedBy =
      reduction > 0
        ? await checkApproval(db, { kind: "discount", amount: reduction, userId: input.userId, actingPermissions, verifiedApproverId, thresholdOverride: 0 })
        : null;
    await db.update(schema.telephonieRepairs).set(fields).where(eq(schema.telephonieRepairs.id, repair.id)).run();
    await logAction(db, {
      userId: input.userId,
      action: "update_repair",
      entity: "telephonie_repair",
      entityId: repair.id,
      metadata: { number: repair.number, quoteBefore: repair.quote, quote: fields.quote, ...(approvedBy != null ? { approvedBy } : {}) },
    });
  });
}

export async function setRepairStatus(
  db: Database,
  input: { repairId: number; status: OpenRepairStatus; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!OPEN_REPAIR_STATUSES.includes(input.status)) throw new Error(t("telephonie.errors.statusInvalid"));
  await withTransaction(async () => {
    const repair = await getOpenRepair(db, input.repairId);
    if (input.status !== "received" && repair.quote == null) throw new Error(t("telephonie.errors.quoteRequired"));
    // Date de mise à disposition : gardée tant que l'appareil reste prêt, oubliée s'il retourne à l'atelier.
    const ready =
      input.status !== "ready" ? { readyAt: null, remindedAt: null } : repair.status === "ready" ? {} : { readyAt: sql`CURRENT_TIMESTAMP` };
    await db.update(schema.telephonieRepairs).set({ status: input.status, ...ready }).where(eq(schema.telephonieRepairs.id, repair.id)).run();
    await logAction(db, { userId: input.userId, action: "set_repair_status", entity: "telephonie_repair", entityId: repair.id, metadata: { number: repair.number, status: input.status } });
  });
}

/** Acompte versé après le dépôt (souvent à l'acceptation du devis). */
export async function addRepairDeposit(
  db: Database,
  input: { repairId: number; amount: number; method: RepairPaymentMethod; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertValidAmount(input.amount);
  assertMethod(input.method);
  const amount = roundMoney(input.amount);
  await withTransaction(async () => {
    const repair = await getOpenRepair(db, input.repairId);
    const deposit = roundMoney(repair.deposit + amount);
    if (repair.quote != null && deposit > repair.quote) throw new Error(t("telephonie.errors.depositTooHigh"));
    await insertDeposit(db, repair, amount, input.method, input.userId);
    await db.update(schema.telephonieRepairs).set({ deposit, depositMethod: input.method }).where(eq(schema.telephonieRepairs.id, repair.id)).run();
    await logAction(db, { userId: input.userId, action: "add_repair_deposit", entity: "telephonie_repair", entityId: repair.id, metadata: { number: repair.number, amount } });
  });
}

// La vente d'une réparation (remise, ou acompte conservé). `createSale` ouvre sa propre transaction ; l'extension de
// l'atelier y relit la réparation, vérifie la vente et la clôt.
async function sellRepair(
  db: Database,
  repair: Repair,
  outcome: RepairSaleData["outcome"],
  paymentMethod: RepairPaymentMethod,
  userId: number,
  actingPermissions: PermissionSet,
  cancel?: Pick<RepairSaleData, "reason" | "mountedParts">,
) {
  const settings = await getSettings(db);
  const variantId = settings.telephonieRepairVariantId!;
  const product = await db
    .select({ taxRate: schema.products.taxRate })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.productVariants.id, variantId))
    .get();
  // Un acompte conservé est une indemnité, pas une prestation vendue : sans TVA.
  const taxRate = outcome === "delivered" && settings.taxEnabled ? (product?.taxRate ?? settings.defaultTaxRate ?? 0) : 0;
  const locations = await ensureLocationsForStore(db, repair.storeId);
  return createSale(
    db,
    {
      userId,
      // Acompte conservé : pas de client sur la vente, donc pas de points de fidélité pour une réparation annulée.
      customerId: outcome === "delivered" ? repair.customerId : null,
      saleMode: "form",
      items: [{ variantId, quantity: 1, unitPrice: outcome === "delivered" ? repair.quote! : repair.deposit, taxRate }],
      paymentMethod,
      surfaceLocationId: locations.surface_vente,
      storeId: repair.storeId,
      extensions: { [REPAIR_EXTENSION_ID]: { repairId: repair.id, outcome, ...cancel } satisfies RepairSaleData },
    },
    actingPermissions,
  );
}

/** Remise de l'appareil : encaisse le solde et crée la vente du devis. Réparation gratuite : close sans vente. */
export async function deliverRepair(
  db: Database,
  input: { repairId: number; paymentMethod: RepairPaymentMethod; warrantyDays?: number; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertMethod(input.paymentMethod);
  if (input.warrantyDays != null) assertWarrantyDays(input.warrantyDays);
  let repair = await getOpenRepair(db, input.repairId);
  if (repair.status !== "ready") throw new Error(t("telephonie.errors.repairNotReady"));
  // La garantie annoncée à la remise est enregistrée avant la vente, dont le ticket la porte.
  if (input.warrantyDays != null && input.warrantyDays !== repair.warrantyDays) {
    await db.update(schema.telephonieRepairs).set({ warrantyDays: input.warrantyDays }).where(eq(schema.telephonieRepairs.id, repair.id)).run();
    repair = { ...repair, warrantyDays: input.warrantyDays };
  }
  if (repair.quote! > 0) return sellRepair(db, repair, "delivered", input.paymentMethod, input.userId, actingPermissions);
  await withTransaction(async () => {
    const current = await getOpenRepair(db, repair.id);
    if (current.status !== "ready" || current.quote !== 0) throw new Error(t("telephonie.errors.repairSaleMismatch"));
    // Sans vente à laquelle rattacher leur coût, les pièces offertes sont une perte.
    const used = await consumeRepairParts(db, current, { movementType: "loss", referenceType: "repair_free", userId: input.userId });
    if (used > 0) requirePermission(actingPermissions, "record_stock_losses");
    await db
      .update(schema.telephonieRepairs)
      .set({ status: "delivered", warrantyEnd: warrantyEndAfterDays(todayISO(), current.warrantyDays), closedBy: input.userId, closedAt: sql`CURRENT_TIMESTAMP` })
      .where(eq(schema.telephonieRepairs.id, current.id))
      .run();
    await logAction(db, { userId: input.userId, action: "deliver_free_repair", entity: "telephonie_repair", entityId: current.id, metadata: { number: current.number } });
  });
  return null;
}

export interface CancelRepairInput {
  repairId: number;
  reason: string;
  /** Obligatoire si un acompte a été versé. */
  deposit?: "refund" | "keep";
  refundMethod?: RepairPaymentMethod;
  /** Obligatoire si des pièces sont prévues : celles restées montées sur l'appareil (liste vide = aucune). */
  mountedParts?: RepairPart[];
  userId: number;
  approval?: ApprovalInput;
}

export async function cancelRepair(db: Database, input: CancelRepairInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const reason = input.reason?.trim();
  if (!reason) throw new Error(t("telephonie.errors.cancelReasonRequired"));
  const repair = await getOpenRepair(db, input.repairId);
  if (repair.deposit > 0 && input.deposit !== "refund" && input.deposit !== "keep") {
    throw new Error(t("telephonie.errors.depositChoiceRequired"));
  }
  const listed = await listRepairParts(db, [repair.id]);
  if (listed.length > 0 && !input.mountedParts) throw new Error(t("telephonie.errors.mountedPartsRequired"));
  const mounted = input.mountedParts?.filter((p) => p.quantity !== 0) ?? [];
  if (mounted.length > 0) requirePermission(actingPermissions, "record_stock_losses");

  if (repair.deposit > 0 && input.deposit === "keep") {
    await sellRepair(db, repair, "kept", (repair.depositMethod as RepairPaymentMethod | null) ?? "cash", input.userId, actingPermissions, {
      reason,
      mountedParts: input.mountedParts,
    });
  } else {
    const refund = repair.deposit > 0;
    const method = input.refundMethod ?? "cash";
    if (refund) {
      requirePermission(actingPermissions, "manage_refunds");
      assertMethod(method);
    }
    // Responsable vérifié hors transaction (son compteur d'essais doit survivre à un refus).
    const verifiedApproverId = refund ? await verifyApprovalInput(db, input.userId, input.approval) : null;
    await withTransaction(async () => {
      const current = await getOpenRepair(db, repair.id);
      // Un acompte ajouté entre-temps : le choix doit être refait.
      if (current.deposit !== repair.deposit) throw new Error(t("telephonie.errors.repairSaleMismatch"));
      if (refund) {
        await checkApproval(db, { kind: "refund", amount: current.deposit, userId: input.userId, actingPermissions, verifiedApproverId });
        await db.insert(schema.payments).values({
          referenceType: REPAIR_DEPOSIT_REFUND_KIND,
          referenceId: current.id,
          method,
          amount: current.deposit,
          receivedBy: input.userId,
          storeId: current.storeId,
        });
      }
      await consumeMountedParts(db, current, input.mountedParts, input.userId);
      await db
        .update(schema.telephonieRepairs)
        .set({ status: "cancelled", cancelReason: reason, depositOutcome: refund ? "refunded" : null, closedBy: input.userId, closedAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(schema.telephonieRepairs.id, current.id))
        .run();
    });
  }
  await logAction(db, {
    userId: input.userId,
    action: "cancel_repair",
    entity: "telephonie_repair",
    entityId: repair.id,
    metadata: {
      number: repair.number,
      reason,
      deposit: repair.deposit,
      outcome: repair.deposit > 0 ? input.deposit : null,
      ...(mounted.length > 0 ? { parts: mounted.map((p) => [p.variantId, p.quantity]) } : {}),
    },
  });
}

/** Retour sous garantie : une réparation gratuite, liée à celle qui est garantie. */
export async function createWarrantyRepair(
  db: Database,
  input: { repairId: number; problem: string; intakeNotes?: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<Repair> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const problem = input.problem.trim();
  if (!problem) throw new Error(t("telephonie.errors.problemRequired"));
  return withTransaction(async () => {
    const origin = await db.select().from(schema.telephonieRepairs).where(eq(schema.telephonieRepairs.id, input.repairId)).get();
    if (!origin || origin.status !== "delivered" || !origin.warrantyEnd || origin.warrantyEnd < todayISO()) {
      throw new Error(t("telephonie.errors.notUnderWarranty"));
    }
    const repair = await db
      .insert(schema.telephonieRepairs)
      .values({
        number: await nextDocumentNumber(db, schema.telephonieRepairs, "REP"),
        storeId: origin.storeId,
        customerId: origin.customerId,
        customerName: origin.customerName,
        customerPhone: origin.customerPhone,
        device: origin.device,
        serial: origin.serial,
        problem,
        intakeNotes: input.intakeNotes?.trim() || null,
        quote: 0,
        technicianId: origin.technicianId,
        warrantyOfId: origin.id,
        createdBy: input.userId,
      })
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "create_repair", entity: "telephonie_repair", entityId: repair.id, metadata: { number: repair.number, warrantyOf: origin.number } });
    return repair;
  });
}

/** Note qu'un message de relance a été préparé pour un appareil prêt (rien n'est envoyé par l'application). */
export async function markRepairReminded(db: Database, input: { repairId: number; userId: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await withTransaction(async () => {
    const repair = await getOpenRepair(db, input.repairId);
    if (repair.status !== "ready") throw new Error(t("telephonie.errors.repairNotReady"));
    await db.update(schema.telephonieRepairs).set({ remindedAt: sql`CURRENT_TIMESTAMP` }).where(eq(schema.telephonieRepairs.id, repair.id)).run();
    await logAction(db, { userId: input.userId, action: "remind_repair", entity: "telephonie_repair", entityId: repair.id, metadata: { number: repair.number } });
  });
}

export interface RepairList {
  /** Réparations en cours, les plus anciennes d'abord. */
  open: Repair[];
  /** Les dernières remises ou annulées. */
  closed: Repair[];
}

export async function listRepairs(db: Database, storeId: number): Promise<RepairList> {
  const open = await db
    .select()
    .from(schema.telephonieRepairs)
    .where(and(eq(schema.telephonieRepairs.storeId, storeId), notInArray(schema.telephonieRepairs.status, CLOSED)))
    .orderBy(schema.telephonieRepairs.id);
  const closed = await db
    .select()
    .from(schema.telephonieRepairs)
    .where(and(eq(schema.telephonieRepairs.storeId, storeId), inArray(schema.telephonieRepairs.status, CLOSED)))
    .orderBy(desc(schema.telephonieRepairs.closedAt), desc(schema.telephonieRepairs.id))
    .limit(50);
  return { open, closed };
}

export interface RepairPart {
  variantId: number;
  quantity: number;
}

/** Remplace la liste des pièces d'une réparation en cours. Rien ne sort du stock ici. */
export async function setRepairParts(db: Database, input: { repairId: number; parts: RepairPart[]; userId: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const quantities = new Map<number, number>();
  for (const part of input.parts) {
    if (!Number.isFinite(part.quantity) || part.quantity <= 0) throw new Error(t("telephonie.errors.partQuantity"));
    quantities.set(part.variantId, (quantities.get(part.variantId) ?? 0) + part.quantity);
  }
  await withTransaction(async () => {
    const repair = await getOpenRepair(db, input.repairId);
    const ids = [...quantities.keys()];
    const known = ids.length
      ? await db
          .select({ id: schema.productVariants.id, productId: schema.productVariants.productId })
          .from(schema.productVariants)
          .where(inArray(schema.productVariants.id, ids))
      : [];
    if (known.length !== ids.length) throw new Error(t("telephonie.errors.partUnknown"));
    // Un appareil suivi à l'IMEI part par une vente, avec son numéro : pas comme pièce.
    const tracked = (await getVariantProfiles(db, ids)).values();
    for (const profile of tracked) if (profile.trackSerial) throw new Error(t("telephonie.errors.partTracked", { product: profile.productName }));
    await db.delete(schema.telephonieRepairParts).where(eq(schema.telephonieRepairParts.repairId, repair.id)).run();
    for (const [variantId, quantity] of quantities) await db.insert(schema.telephonieRepairParts).values({ repairId: repair.id, variantId, quantity }).run();
    await logAction(db, { userId: input.userId, action: "set_repair_parts", entity: "telephonie_repair", entityId: repair.id, metadata: { number: repair.number, parts: [...quantities] } });
  });
}

export async function listRepairParts(db: Database, repairIds: number[]): Promise<(RepairPart & { repairId: number })[]> {
  return inChunks(repairIds, (ids) =>
    db
      .select({ repairId: schema.telephonieRepairParts.repairId, variantId: schema.telephonieRepairParts.variantId, quantity: schema.telephonieRepairParts.quantity })
      .from(schema.telephonieRepairParts)
      .where(inArray(schema.telephonieRepairParts.repairId, ids))
      .orderBy(asc(schema.telephonieRepairParts.id)),
  );
}

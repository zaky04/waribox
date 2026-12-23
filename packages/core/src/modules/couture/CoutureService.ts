import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount, assertValidLines } from "../../domain/validation";
import { gridLabel } from "../../domain/variantGrid";
import { checkApproval, verifyApprovalInput, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { findOrCreateCustomerByNameAndPhone } from "../../services/CustomersService";
import { nextDocumentNumber } from "../../services/documentNumber";
import { cleanProductImage } from "../../domain/productImage";
import { createSale, getSalePayment } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { ensureLocationsForStore } from "../../services/StockService";
import { COUTURE_DEPOSIT_KIND, COUTURE_DEPOSIT_REFUND_KIND, COUTURE_MODULE_ID, type CoutureSaleData } from "./CoutureExtensions";
import { syncItemWage, wageOfItem } from "./CoutureWages";

// Couture : mesures par client, commandes sur mesure suivies pièce par pièce, livraison = vente ordinaire (`createSale`),
// tissu de l'atelier sorti du stock à ce moment-là. L'acompte n'est pas une vente. Écritures réservées au Maître.

export type CoutureOrder = typeof schema.coutureOrders.$inferSelect;
export type CoutureItem = typeof schema.coutureOrderItems.$inferSelect;
export type CoutureOrderWithItems = CoutureOrder & { items: CoutureItem[]; total: number };
export type GarmentStage = "to_cut" | "sewing" | "fitting" | "alterations" | "ready";
export const GARMENT_STAGES: GarmentStage[] = ["to_cut", "sewing", "fitting", "alterations", "ready"];
export type CouturePaymentMethod = "cash" | "card" | "mobile_money";

const METHODS: CouturePaymentMethod[] = ["cash", "card", "mobile_money"];
const CLOSED = ["delivered", "cancelled"];
/** Une commande est « bientôt due » à ce nombre de jours de la date promise. */
export const DUE_SOON_DAYS = 3;

export function coutureTotal(items: { quantity: number; unitPrice: number }[]): number {
  return roundMoney(items.reduce((sum, i) => sum + roundMoney(i.quantity * i.unitPrice), 0));
}

/** Toutes les pièces sont prêtes (une commande sans vêtement ne l'est jamais). */
export function isOrderReady(items: { kind: string; stage: string | null }[]): boolean {
  const garments = items.filter((i) => i.kind === "garment");
  return garments.length > 0 && garments.every((i) => i.stage === "ready");
}

/** Retard sur la date promise, pour une commande ouverte dont tout n'est pas prêt. Dates locales « AAAA-MM-JJ ». */
export function dueState(promisedDate: string, ready: boolean, today: string): "late" | "soon" | null {
  if (ready) return null;
  const days = Math.round((Date.parse(promisedDate) - Date.parse(today)) / 86_400_000);
  if (days < 0) return "late";
  return days <= DUE_SOON_DAYS ? "soon" : null;
}

/** Au-delà, une commande prête est « non retirée ». */
export const UNCOLLECTED_DAYS = 7;

/** Jours écoulés depuis que la commande est prête (jours locaux) ; `null` si elle ne l'est pas. */
export function daysSinceReady(readyAt: string | null, today: string): number | null {
  if (!readyAt) return null;
  return Math.max(0, Math.round((Date.parse(today) - Date.parse(utcToLocalDay(readyAt))) / 86_400_000));
}

/** Essayage du jour ou dépassé, tant qu'une pièce attend encore d'être essayée. */
export function fittingState(fittingDate: string | null, items: { kind: string; stage: string | null }[], today: string): "today" | "passed" | null {
  if (!fittingDate || fittingDate > today) return null;
  const waiting = items.some((i) => i.kind === "garment" && ["to_cut", "sewing", "fitting"].includes(i.stage ?? "to_cut"));
  if (!waiting) return null;
  return fittingDate === today ? "today" : "passed";
}

function assertMethod(method: CouturePaymentMethod) {
  if (!METHODS.includes(method)) throw new Error(t("couture.errors.methodInvalid"));
}

// ------------------------------------------------------------------------------------------------------------ Mesures

export interface Measure {
  name: string;
  value: string;
}

export interface MeasurementSheet {
  id: number;
  customerId: number;
  person: string;
  values: Measure[];
  notes: string | null;
  updatedAt: string;
}

const toSheet = (row: typeof schema.coutureMeasurements.$inferSelect): MeasurementSheet => ({
  id: row.id,
  customerId: row.customerId,
  person: row.person,
  values: JSON.parse(row.valuesJson) as Measure[],
  notes: row.notes,
  updatedAt: row.updatedAt,
});

export function formatMeasures(values: Measure[]): string {
  return values.map((v) => `${v.name} ${v.value}`).join(" · ");
}

export async function listMeasurements(db: Database, customerId?: number): Promise<MeasurementSheet[]> {
  const rows = await db
    .select()
    .from(schema.coutureMeasurements)
    .where(customerId ? eq(schema.coutureMeasurements.customerId, customerId) : undefined)
    .orderBy(asc(schema.coutureMeasurements.customerId), asc(schema.coutureMeasurements.person));
  return rows.map(toSheet);
}

/** Crée ou remplace la fiche d'une personne (« » = le client). Les commandes déjà prises gardent leur copie. */
export async function saveMeasurements(
  db: Database,
  input: { customerId: number; person?: string; values: Measure[]; notes?: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<MeasurementSheet> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const person = input.person?.trim() ?? "";
  const values = cleanMeasures(input.values);
  if (values.length === 0) throw new Error(t("couture.errors.measuresRequired"));
  return withTransaction(() => upsertSheet(db, input.customerId, person, values, input.notes?.trim() || null, input.userId));
}

const cleanMeasures = (values: Measure[]) => values.map((v) => ({ name: v.name.trim(), value: v.value.trim() })).filter((v) => v.name && v.value);

// Dans la transaction de l'appelant. `notes` absentes = celles de la fiche sont gardées (saisie depuis une commande).
async function upsertSheet(db: Database, customerId: number, person: string, values: Measure[], notes: string | null | undefined, userId: number): Promise<MeasurementSheet> {
  const customer = await db.select().from(schema.customers).where(eq(schema.customers.id, customerId)).get();
  if (!customer) throw new Error(t("couture.errors.customerRequired"));
  const set = { valuesJson: JSON.stringify(values), ...(notes === undefined ? {} : { notes }), updatedBy: userId };
  const row = await db
    .insert(schema.coutureMeasurements)
    .values({ customerId: customer.id, person, ...set })
    .onConflictDoUpdate({
      target: [schema.coutureMeasurements.customerId, schema.coutureMeasurements.person],
      set: { ...set, updatedAt: sql`CURRENT_TIMESTAMP` },
    })
    .returning()
    .get();
  // Ni nom ni mesures au journal : seulement de quoi retrouver la fiche.
  await logAction(db, { userId, action: "save_measurements", entity: "couture_measurement", entityId: row.id, metadata: { customerId: customer.id } });
  return toSheet(row);
}

// ---------------------------------------------------------------------------------------------------------- Commandes

export interface CoutureItemInput {
  /** Ligne existante à corriger. */
  id?: number;
  kind: "garment" | "fabric";
  /** Tissu ou fournitures de l'atelier. */
  variantId?: number;
  /** Nom du vêtement. */
  label?: string;
  quantity: number;
  /** TTC. */
  unitPrice: number;
  person?: string;
  /** Fiche de mesures à recopier sur la pièce ; absente, la copie existante est gardée. */
  measurementId?: number;
  /** Mesures saisies à la commande : enregistrées dans la fiche de la personne et recopiées sur la pièce. */
  newMeasures?: Measure[];
  customerFabric?: string;
  /** Photo du modèle (data URL) ; `null` l'enlève, absente la garde. */
  modelImage?: string | null;
  tailorId?: number | null;
  pieceRate?: number;
}

async function withItems(db: Database, orders: CoutureOrder[]): Promise<CoutureOrderWithItems[]> {
  const items = await inChunks(
    orders.map((o) => o.id),
    (ids) => db.select().from(schema.coutureOrderItems).where(inArray(schema.coutureOrderItems.orderId, ids)),
  );
  items.sort((a, b) => a.id - b.id);
  return orders.map((o) => {
    const own = items.filter((i) => i.orderId === o.id);
    return { ...o, items: own, total: coutureTotal(own) };
  });
}

export async function getCoutureOrder(db: Database, orderId: number): Promise<CoutureOrderWithItems | null> {
  const order = await db.select().from(schema.coutureOrders).where(eq(schema.coutureOrders.id, orderId)).get();
  return order ? (await withItems(db, [order]))[0]! : null;
}

/** Commandes ouvertes de la boutique (date promise la plus proche d'abord) et les 50 dernières livrées ou annulées. */
export async function listCoutureOrders(db: Database, storeId: number): Promise<{ open: CoutureOrderWithItems[]; closed: CoutureOrderWithItems[] }> {
  const open = await db
    .select()
    .from(schema.coutureOrders)
    .where(and(eq(schema.coutureOrders.storeId, storeId), notInArray(schema.coutureOrders.status, CLOSED)))
    .orderBy(asc(schema.coutureOrders.promisedDate), asc(schema.coutureOrders.id));
  const closed = await db
    .select()
    .from(schema.coutureOrders)
    .where(and(eq(schema.coutureOrders.storeId, storeId), inArray(schema.coutureOrders.status, CLOSED)))
    .orderBy(desc(schema.coutureOrders.closedAt), desc(schema.coutureOrders.id))
    .limit(50);
  return { open: await withItems(db, open), closed: await withItems(db, closed) };
}

async function getOpenOrder(db: Database, orderId: number): Promise<CoutureOrderWithItems> {
  const order = await getCoutureOrder(db, orderId);
  if (!order || CLOSED.includes(order.status)) throw new Error(t("couture.errors.orderClosed"));
  return order;
}

// Écrit les lignes d'une commande (dans la transaction de l'appelant). Une ligne gardée conserve son identifiant, donc
// son étape et sa paie. Le total ne descend jamais sous l'acompte encaissé.
async function writeItems(db: Database, order: CoutureOrderWithItems, inputs: CoutureItemInput[], userId: number): Promise<number> {
  assertValidLines(inputs);
  if (!inputs.some((i) => i.kind === "garment")) throw new Error(t("couture.errors.garmentRequired"));
  const settings = await getSettings(db);
  const rows: { id?: number; values: typeof schema.coutureOrderItems.$inferInsert }[] = [];
  for (const input of inputs) {
    const existing = input.id ? order.items.find((i) => i.id === input.id && i.kind === input.kind) : undefined;
    if (input.id && !existing) throw new Error(t("couture.errors.itemMissing"));
    const base = { orderId: order.id, quantity: input.quantity, unitPrice: roundMoney(input.unitPrice) };

    if (input.kind === "fabric") {
      const part = input.variantId
        ? await db
            .select({ name: schema.products.name, attributes: schema.productVariants.attributes })
            .from(schema.productVariants)
            .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
            .where(eq(schema.productVariants.id, input.variantId))
            .get()
        : undefined;
      if (!part || input.variantId === settings.coutureLaborVariantId) throw new Error(t("couture.errors.fabricRequired"));
      const grid = gridLabel(part.attributes);
      rows.push({ id: input.id, values: { ...base, kind: "fabric", variantId: input.variantId, label: grid ? `${part.name} (${grid})` : part.name } });
      continue;
    }

    const label = input.label?.trim();
    if (!label) throw new Error(t("couture.errors.garmentLabelRequired"));
    const pieceRate = roundMoney(input.pieceRate ?? 0);
    if (!Number.isFinite(pieceRate) || pieceRate < 0) throw new Error(t("couture.errors.rateInvalid"));
    const tailorId = input.tailorId ?? null;
    if (tailorId != null) {
      const tailor = await db.select().from(schema.coutureTailors).where(eq(schema.coutureTailors.id, tailorId)).get();
      if (!tailor || tailor.storeId !== order.storeId) throw new Error(t("couture.errors.tailorMissing"));
    }
    // Une paie déjà acquise ne change pas sous les pieds du tailleur : la pièce repasse d'abord en couture.
    if (existing && (await wageOfItem(db, existing.id)) !== 0) {
      if (tailorId !== existing.tailorId || pieceRate !== existing.pieceRate || input.quantity !== existing.quantity) {
        throw new Error(t("couture.errors.wageEarned", { label: existing.label }));
      }
    }
    let measurements = existing?.measurements ?? null;
    const typed = cleanMeasures(input.newMeasures ?? []);
    if (typed.length > 0) {
      await upsertSheet(db, order.customerId, input.person?.trim() ?? "", typed, undefined, userId);
      measurements = formatMeasures(typed);
    } else if (input.measurementId) {
      const sheet = await db.select().from(schema.coutureMeasurements).where(eq(schema.coutureMeasurements.id, input.measurementId)).get();
      if (!sheet || sheet.customerId !== order.customerId) throw new Error(t("couture.errors.measuresMissing"));
      measurements = formatMeasures(JSON.parse(sheet.valuesJson) as Measure[]);
    }
    rows.push({
      id: input.id,
      values: {
        ...base,
        kind: "garment",
        label,
        person: input.person?.trim() || null,
        measurements,
        customerFabric: input.customerFabric?.trim() || null,
        modelImage: input.modelImage === undefined ? (existing?.modelImage ?? null) : cleanProductImage(input.modelImage),
        tailorId,
        pieceRate,
        stage: existing?.stage ?? "to_cut",
      },
    });
  }
  const total = coutureTotal(rows.map((r) => r.values));
  if (total < order.deposit) throw new Error(t("couture.errors.totalBelowDeposit"));

  const kept = new Set(rows.map((r) => r.id));
  for (const item of order.items.filter((i) => !kept.has(i.id))) {
    if ((await wageOfItem(db, item.id)) !== 0) throw new Error(t("couture.errors.wageEarned", { label: item.label }));
    await db.delete(schema.coutureOrderItems).where(eq(schema.coutureOrderItems.id, item.id)).run();
  }
  for (const row of rows) {
    if (row.id) await db.update(schema.coutureOrderItems).set(row.values).where(eq(schema.coutureOrderItems.id, row.id)).run();
    else await db.insert(schema.coutureOrderItems).values(row.values).run();
  }
  await syncReady(db, order.id);
  return total;
}

// « Prête depuis » : posée quand la dernière pièce est prête, effacée (avec la relance) si une pièce recule ou s'ajoute.
async function syncReady(db: Database, orderId: number): Promise<void> {
  const order = (await getCoutureOrder(db, orderId))!;
  const ready = isOrderReady(order.items);
  if (ready === (order.readyAt != null)) return;
  await db
    .update(schema.coutureOrders)
    .set(ready ? { readyAt: sql`CURRENT_TIMESTAMP` } : { readyAt: null, remindedAt: null })
    .where(eq(schema.coutureOrders.id, orderId))
    .run();
}

export interface SaveCoutureOrderInput {
  /** Absent = nouvelle commande : boutique et client obligatoires. */
  orderId?: number;
  storeId?: number;
  customerId?: number;
  /** Client absent de la liste : retrouvé par téléphone ou par nom, sinon créé. */
  customerName?: string;
  customerPhone?: string;
  promisedDate: string;
  /** Rendez-vous d'essayage, au plus tard à la date promise. */
  fittingDate?: string;
  notes?: string;
  items: CoutureItemInput[];
  userId: number;
}

export async function saveCoutureOrder(db: Database, input: SaveCoutureOrderInput, actingPermissions: PermissionSet): Promise<CoutureOrderWithItems> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.promisedDate)) throw new Error(t("couture.errors.dateRequired"));
  const notes = input.notes?.trim() || null;
  const fittingDate = input.fittingDate?.trim() || null;
  if (fittingDate && (!/^\d{4}-\d{2}-\d{2}$/.test(fittingDate) || fittingDate > input.promisedDate)) {
    throw new Error(t("couture.errors.fittingDateInvalid"));
  }

  const id = await withTransaction(async () => {
    let order: CoutureOrderWithItems;
    if (input.orderId) {
      order = await getOpenOrder(db, input.orderId);
      await db.update(schema.coutureOrders).set({ promisedDate: input.promisedDate, fittingDate, notes }).where(eq(schema.coutureOrders.id, order.id)).run();
    } else {
      const phone = input.customerPhone?.trim() || null;
      const customer = input.customerId
        ? await db.select().from(schema.customers).where(eq(schema.customers.id, input.customerId)).get()
        : input.customerName?.trim()
          ? await findOrCreateCustomerByNameAndPhone(db, input.customerName.trim(), phone ?? undefined)
          : undefined;
      if (!customer || !input.storeId) throw new Error(t("couture.errors.customerRequired"));
      const created = await db
        .insert(schema.coutureOrders)
        .values({
          number: await nextDocumentNumber(db, schema.coutureOrders, "CT"),
          storeId: input.storeId,
          customerId: customer.id,
          customerName: customer.fullName,
          customerPhone: phone ?? customer.phone,
          promisedDate: input.promisedDate,
          fittingDate,
          notes,
          createdBy: input.userId,
        })
        .returning()
        .get();
      order = { ...created, items: [], total: 0 };
    }
    const total = await writeItems(db, order, input.items, input.userId);
    await logAction(db, {
      userId: input.userId,
      action: input.orderId ? "update_couture_order" : "create_couture_order",
      entity: "couture_order",
      entityId: order.id,
      metadata: { number: order.number, total },
    });
    return order.id;
  });
  return (await getCoutureOrder(db, id))!;
}

/** Fait avancer (ou reculer) une pièce. La paie à la pièce s'écrit quand elle est prête. */
export async function setGarmentStage(
  db: Database,
  input: { itemId: number; stage: GarmentStage; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!GARMENT_STAGES.includes(input.stage)) throw new Error(t("couture.errors.stageInvalid"));
  await withTransaction(async () => {
    const item = await db.select().from(schema.coutureOrderItems).where(eq(schema.coutureOrderItems.id, input.itemId)).get();
    if (!item || item.kind !== "garment") throw new Error(t("couture.errors.itemMissing"));
    const order = await getOpenOrder(db, item.orderId);
    await db.update(schema.coutureOrderItems).set({ stage: input.stage }).where(eq(schema.coutureOrderItems.id, item.id)).run();
    await syncItemWage(db, order, item, input.stage);
    await syncReady(db, order.id);
    await logAction(db, {
      userId: input.userId,
      action: "set_garment_stage",
      entity: "couture_order",
      entityId: order.id,
      metadata: { number: order.number, itemId: item.id, from: item.stage, to: input.stage },
    });
  });
}

export async function addCoutureDeposit(
  db: Database,
  input: { orderId: number; amount: number; method: CouturePaymentMethod; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertMethod(input.method);
  assertValidAmount(input.amount);
  const amount = roundMoney(input.amount);
  await withTransaction(async () => {
    const order = await getOpenOrder(db, input.orderId);
    const deposit = roundMoney(order.deposit + amount);
    if (deposit > order.total) throw new Error(t("couture.errors.depositTooHigh"));
    await db.update(schema.coutureOrders).set({ deposit }).where(eq(schema.coutureOrders.id, order.id)).run();
    await db.insert(schema.payments).values({
      referenceType: COUTURE_DEPOSIT_KIND,
      referenceId: order.id,
      method: input.method,
      amount,
      receivedBy: input.userId,
      storeId: order.storeId,
    });
    await logAction(db, { userId: input.userId, action: "add_couture_deposit", entity: "couture_order", entityId: order.id, metadata: { number: order.number, amount } });
  });
}

/** Note qu'un message de relance vient d'être préparé pour une commande prête (rien n'est envoyé seul). */
export async function markCoutureReminded(db: Database, input: { orderId: number; userId: number }, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await withTransaction(async () => {
    const order = await getOpenOrder(db, input.orderId);
    if (!isOrderReady(order.items)) throw new Error(t("couture.errors.notReady"));
    await db.update(schema.coutureOrders).set({ remindedAt: sql`CURRENT_TIMESTAMP` }).where(eq(schema.coutureOrders.id, order.id)).run();
    await logAction(db, { userId: input.userId, action: "remind_couture_order", entity: "couture_order", entityId: order.id, metadata: { number: order.number } });
  });
}

/** Les acomptes encaissés sur une commande, dans l'ordre : ils figurent sur le reçu remis au client. */
export async function listCoutureDeposits(db: Database, orderId: number): Promise<{ amount: number; method: string; createdAt: string }[]> {
  return db
    .select({ amount: schema.payments.amount, method: schema.payments.method, createdAt: schema.payments.createdAt })
    .from(schema.payments)
    .where(and(eq(schema.payments.referenceType, COUTURE_DEPOSIT_KIND), eq(schema.payments.referenceId, orderId)))
    .orderBy(asc(schema.payments.id));
}

// L'article sous lequel la confection est vendue : créé à la première livraison, sans stock ni prix catalogue.
async function ensureLaborVariant(db: Database): Promise<number> {
  return withTransaction(async () => {
    const settings = await getSettings(db);
    if (settings.coutureLaborVariantId != null) return settings.coutureLaborVariantId;
    const product = await db
      .insert(schema.products)
      .values({ name: t("couture.laborProductName"), unit: "unite", purchasePrice: 0, salePrice: 0, lowStockThreshold: 0, isActive: false })
      .returning()
      .get();
    const variant = await db.insert(schema.productVariants).values({ productId: product.id, attributes: "{}" }).returning().get();
    await db.update(schema.businessSettings).set({ coutureLaborVariantId: variant.id }).where(eq(schema.businessSettings.id, settings.id)).run();
    return variant.id;
  });
}

async function taxRates(db: Database, variantIds: number[]): Promise<Map<number, number>> {
  const settings = await getSettings(db);
  const rows = await db
    .select({ variantId: schema.productVariants.id, taxRate: schema.products.taxRate })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(inArray(schema.productVariants.id, variantIds));
  return new Map(rows.map((r) => [r.variantId, settings.taxEnabled ? (r.taxRate ?? settings.defaultTaxRate ?? 0) : 0] as const));
}

export interface DeliverCoutureInput {
  orderId: number;
  /** « credit » : rien n'est encaissé maintenant, le reste devient une créance du client. */
  paymentMethod: CouturePaymentMethod | "credit";
  userId: number;
  /** Remise (montant TTC) : soumise aux mêmes approbations qu'à la caisse. */
  discount?: number;
  approval?: ApprovalInput;
}

/** Livraison : la vente de la confection et du tissu de l'atelier (sorti du stock maintenant), acompte déduit. */
export async function deliverCoutureOrder(db: Database, input: DeliverCoutureInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.paymentMethod !== "credit") assertMethod(input.paymentMethod);
  const order = await getOpenOrder(db, input.orderId);
  if (!isOrderReady(order.items)) throw new Error(t("couture.errors.notReady"));
  const discount = roundMoney(input.discount ?? 0);
  if (!Number.isFinite(discount) || discount < 0) throw new Error(t("couture.errors.discountInvalid"));
  if (roundMoney(order.total - discount) < order.deposit) throw new Error(t("couture.errors.discountBelowDeposit"));
  const laborId = await ensureLaborVariant(db);
  const locations = await ensureLocationsForStore(db, order.storeId);
  const items = order.items.map((i) => ({ variantId: i.variantId ?? laborId, quantity: i.quantity, unitPrice: i.unitPrice }));
  const rates = await taxRates(db, items.map((i) => i.variantId));
  // `createSale` ouvre sa propre transaction ; l'extension « couture » y relit la commande, vérifie la vente et la clôt.
  return createSale(
    db,
    {
      userId: input.userId,
      customerId: order.customerId,
      saleMode: "form",
      items: items.map((i) => ({ ...i, taxRate: rates.get(i.variantId) ?? 0 })),
      paymentMethod: input.paymentMethod,
      amountPaid: input.paymentMethod === "credit" ? 0 : undefined,
      surfaceLocationId: locations.surface_vente,
      storeId: order.storeId,
      discount: discount || undefined,
      approval: input.approval,
      extensions: { [COUTURE_MODULE_ID]: { orderId: order.id, outcome: "delivered", discount } satisfies CoutureSaleData },
    },
    actingPermissions,
  );
}

/** La vente d'une commande livrée, pour (ré)imprimer son ticket : `amountPaid` compte l'acompte. */
export async function getCoutureInvoice(db: Database, orderId: number) {
  const order = await getCoutureOrder(db, orderId);
  if (!order || order.status !== "delivered" || order.saleId == null) return null;
  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, order.saleId)).get();
  if (!sale) return null;
  const payment = await getSalePayment(db, sale.id);
  return {
    order,
    sale,
    paymentMethod: payment?.method ?? (sale.paymentStatus === "paid" ? "cash" : "credit"),
    amountPaid: roundMoney(order.deposit + (payment?.amount ?? 0)),
  };
}

export async function cancelCoutureOrder(
  db: Database,
  input: { orderId: number; deposit?: "refund" | "keep"; refundMethod?: CouturePaymentMethod; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const order = await getOpenOrder(db, input.orderId);
  if (order.deposit > 0 && input.deposit !== "refund" && input.deposit !== "keep") {
    throw new Error(t("couture.errors.depositChoiceRequired"));
  }

  if (order.deposit > 0 && input.deposit === "keep") {
    // L'acompte conservé est une indemnité : vendu sans TVA et sans client (pas de points de fidélité).
    const laborId = await ensureLaborVariant(db);
    const locations = await ensureLocationsForStore(db, order.storeId);
    await createSale(
      db,
      {
        userId: input.userId,
        customerId: null,
        saleMode: "form",
        items: [{ variantId: laborId, quantity: 1, unitPrice: order.deposit, taxRate: 0 }],
        paymentMethod: "cash",
        surfaceLocationId: locations.surface_vente,
        storeId: order.storeId,
        extensions: { [COUTURE_MODULE_ID]: { orderId: order.id, outcome: "kept" } satisfies CoutureSaleData },
      },
      actingPermissions,
    );
  } else {
    const refund = order.deposit > 0;
    const method = input.refundMethod ?? "cash";
    if (refund) {
      requirePermission(actingPermissions, "manage_refunds");
      assertMethod(method);
    }
    // Responsable vérifié hors transaction (son compteur d'essais doit survivre à un refus).
    const verifiedApproverId = refund ? await verifyApprovalInput(db, input.userId, input.approval) : null;
    await withTransaction(async () => {
      const current = await getOpenOrder(db, order.id);
      if (current.deposit > 0) {
        // Un acompte ajouté entre-temps : le choix se refait en connaissant le montant.
        if (!refund) throw new Error(t("couture.errors.depositChoiceRequired"));
        await checkApproval(db, { kind: "refund", amount: current.deposit, userId: input.userId, actingPermissions, verifiedApproverId });
        await db.insert(schema.payments).values({
          referenceType: COUTURE_DEPOSIT_REFUND_KIND,
          referenceId: current.id,
          method,
          amount: current.deposit,
          receivedBy: input.userId,
          storeId: current.storeId,
        });
      }
      await db
        .update(schema.coutureOrders)
        .set({ status: "cancelled", depositOutcome: refund ? "refunded" : null, closedBy: input.userId, closedAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(schema.coutureOrders.id, current.id))
        .run();
    });
  }
  await logAction(db, {
    userId: input.userId,
    action: "cancel_couture_order",
    entity: "couture_order",
    entityId: order.id,
    metadata: { number: order.number, deposit: order.deposit, outcome: order.deposit > 0 ? input.deposit : null },
  });
}

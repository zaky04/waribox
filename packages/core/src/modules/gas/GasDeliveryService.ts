import { getGasCustomerPricing } from "./GasClients";
import { gasUnitPrice } from "./gasPricing";
import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import "./GasPaymentKinds";
import { GAS_ADVANCE_KIND, GAS_ADVANCE_REFUND_KIND, type GasAdvanceMethod } from "./GasDeliveryAdvance";
import { todayISO } from "../../domain/expiry";
import { roundMoney } from "../../domain/money";
import { checkApproval } from "../../services/ApprovalService";
import { assertDayOpen } from "../../services/dayLocks";
import { recordPaymentChannel, type MobileChannel } from "../../services/paymentChannels";
import { logAction } from "../../services/AuditService";
import { createSale } from "../../services/SalesService";
import { ensureLocationsForStore } from "../../services/StockService";
import { GAS_MODULE_ID, type GasSaleData } from "./GasSaleExtension";
import { listGasStock, type GasStockRow } from "./GasService";
import { getTourFree } from "./GasTourService";

// Livraisons de gaz : une commande « en attente » réserve des bouteilles pleines sans toucher au stock ; la
// validation (livreur sur place) crée la vraie vente (échange ou consigne) et fixe les espèces que le livreur doit
// remettre à la caisse. La remise du livreur (settleDriverCash) compare l'attendu au compté.

export type DeliveryStatus = "pending" | "delivering" | "delivered" | "failed" | "cancelled";
export type DeliveryLineMode = "exchange" | "deposit" | "loan" | "troc";
export interface DeliveryItem {
  productId: number;
  variantId: number;
  quantity: number;
  /** Mode de cette ligne ; absent = celui de la commande (`mode`). */
  mode?: DeliveryLineMode;
  /** Troc : modèle de la vide que le client rend. */
  trocProductId?: number;
}

/** Mode effectif d'une ligne : le sien, sinon celui de la commande. */
export function itemMode(item: DeliveryItem, orderMode: string): DeliveryLineMode {
  return item.mode ?? (orderMode as DeliveryLineMode);
}
export type GasDelivery = Omit<typeof schema.gasDeliveries.$inferSelect, "items"> & { items: DeliveryItem[] };

function parse(row: typeof schema.gasDeliveries.$inferSelect): GasDelivery {
  return { ...row, items: JSON.parse(row.items) as DeliveryItem[] };
}

/**
 * Bouteilles pleines déjà promises, par produit : commandes pas encore validées (hors tournée) et, pour chaque tournée
 * ouverte, ce qui est chargé et pas encore livré (les commandes de la tournée sont comprises dans le chargement).
 */
export async function getReservedByProduct(db: Database, storeId: number): Promise<Map<number, number>> {
  const rows = await db
    .select()
    .from(schema.gasDeliveries)
    .where(and(eq(schema.gasDeliveries.storeId, storeId), inArray(schema.gasDeliveries.status, ["pending", "delivering"]), sql`${schema.gasDeliveries.tourId} IS NULL`));
  const reserved = new Map<number, number>();
  for (const row of rows) for (const item of parse(row).items) reserved.set(item.productId, (reserved.get(item.productId) ?? 0) + item.quantity);
  const tours = await db.select({ id: schema.gasTours.id }).from(schema.gasTours).where(and(eq(schema.gasTours.storeId, storeId), eq(schema.gasTours.status, "open")));
  for (const tour of tours) {
    const { onBoard } = await getTourFree(db, tour.id);
    for (const [productId, qty] of onBoard) reserved.set(productId, (reserved.get(productId) ?? 0) + qty);
  }
  return reserved;
}

// Contrôle du troc à la commande (le crochet de vente le refait à la validation) : même contenance, modèle accepté.
async function assertTrocAllowed(db: Database, productId: number, trocProductId: number | undefined): Promise<void> {
  const [profile, other] = await Promise.all([
    db.select().from(schema.gasProfiles).where(eq(schema.gasProfiles.productId, productId)).get(),
    trocProductId ? db.select().from(schema.gasProfiles).where(eq(schema.gasProfiles.productId, trocProductId)).get() : undefined,
  ]);
  if (!profile || !other || other.productId === productId) throw new Error(t("gas.errors.trocModel"));
  if (other.sizeKg !== profile.sizeKg) throw new Error(t("gas.errors.trocSize"));
  if (other.trocRefused) throw new Error(t("gas.errors.trocRefused"));
}

export interface CreateDeliveryInput {
  storeId: number;
  customerId: number;
  items: { productId: number; quantity: number; mode?: DeliveryLineMode; trocProductId?: number }[];
  /** Mode par défaut des lignes qui n'ont pas le leur. */
  mode: "exchange" | "deposit";
  /** Commande ajoutée à une tournée ouverte : prise sur ce qui est déjà chargé, au livreur de la tournée. */
  tourId?: number;
  paymentMethod: "cash" | "card" | "mobile_money" | "credit";
  address?: string;
  area?: string;
  slot?: "any" | "morning" | "afternoon" | "evening";
  note?: string;
  driverId?: number;
  /** Frais de livraison facultatifs (TTC), encaissés avec la vente à la validation. 0 ou absent = aucun. */
  deliveryFee?: number;
  /** Acompte encaissé à la commande, déduit à la livraison. 0 ou absent = aucun. */
  advance?: number;
  advanceMethod?: GasAdvanceMethod;
  /** Compte mobile qui reçoit l'acompte. */
  mobile?: MobileChannel;
  userId: number;
}

/** Prix d'une commande au jour le jour : prix du client, supplément de troc, et consignes à part. */
export async function quoteDelivery(db: Database, storeId: number, customerId: number, items: DeliveryItem[], orderMode: string) {
  const [stock, pricing] = await Promise.all([listGasStock(db, storeId), getGasCustomerPricing(db, customerId)]);
  const lines = [];
  for (const item of items) {
    const row = stock.find((r) => r.productId === item.productId) as GasStockRow;
    const mode = itemMode(item, orderMode);
    // Troc : le supplément du modèle RENDU est compris dans le prix unitaire (le crochet de vente le vérifie).
    const surcharge =
      mode === "troc" && item.trocProductId
        ? ((await db.select().from(schema.gasProfiles).where(eq(schema.gasProfiles.productId, item.trocProductId)).get())?.trocSurcharge ?? 0)
        : 0;
    lines.push({ item, row, mode, unitPrice: gasUnitPrice(row, item.quantity, pricing).price + surcharge });
  }
  return {
    lines,
    gasTotal: lines.reduce((n, l) => n + l.unitPrice * l.item.quantity, 0),
    depositTotal: lines.filter((l) => l.mode === "deposit").reduce((n, l) => n + l.row.depositAmount * l.item.quantity, 0),
  };
}

/** Pour la feuille de route : ce que le livreur doit encaisser à chaque commande en attente (0 à crédit, consigne à part). */
export async function getDeliveryAmounts(db: Database, storeId: number): Promise<Map<number, number>> {
  const rows = await db
    .select()
    .from(schema.gasDeliveries)
    .where(and(eq(schema.gasDeliveries.storeId, storeId), eq(schema.gasDeliveries.status, "pending")));
  const amounts = new Map<number, number>();
  for (const row of rows.map(parse)) {
    const { gasTotal, depositTotal } = await quoteDelivery(db, storeId, row.customerId, row.items, row.mode);
    const gas = row.paymentMethod === "credit" ? 0 : Math.max(0, gasTotal + row.deliveryFee - row.advance);
    amounts.set(row.id, roundMoney(gas + depositTotal));
  }
  return amounts;
}

export async function createDelivery(db: Database, input: CreateDeliveryInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.items.length === 0 || input.items.some((i) => !Number.isInteger(i.quantity) || i.quantity <= 0)) throw new Error(t("gas.errors.quantityPositive"));
  const deliveryFee = input.deliveryFee ?? 0;
  assertValidAmount(deliveryFee, { allowZero: true });
  // Une variante ne figure qu'une fois par vente (le crochet gaz lit une entrée par variante).
  if (new Set(input.items.map((i) => i.productId)).size !== input.items.length) throw new Error(t("gas.errors.deliveryDuplicateLine"));
  const advance = roundMoney(input.advance ?? 0);
  assertValidAmount(advance, { allowZero: true });
  const advanceMethod = input.advanceMethod ?? "cash";
  return withTransaction(async () => {
    const stock = await listGasStock(db, input.storeId);
    const tour = input.tourId != null ? await db.select().from(schema.gasTours).where(eq(schema.gasTours.id, input.tourId)).get() : undefined;
    if (input.tourId != null && (!tour || tour.status !== "open" || tour.storeId !== input.storeId)) throw new Error(t("gas.errors.tourNotOpen"));
    // Dans une tournée, la limite est ce qui est chargé et pas encore promis ; sinon le stock moins les réservations.
    const free = tour ? (await getTourFree(db, tour.id)).free : null;
    const reserved = free ? null : await getReservedByProduct(db, input.storeId);
    const items: DeliveryItem[] = [];
    for (const line of input.items) {
      const row = stock.find((r) => r.productId === line.productId);
      if (!row || row.variantId == null) throw new Error(t("gas.errors.notGasProduct"));
      const available = free ? (free.get(line.productId) ?? 0) : row.full - (reserved!.get(line.productId) ?? 0);
      if (line.quantity > available) throw new Error(t("gas.errors.deliveryStock", { available: Math.max(0, available) }));
      const mode = line.mode ?? input.mode;
      if (mode === "troc") await assertTrocAllowed(db, line.productId, line.trocProductId);
      items.push({ productId: line.productId, variantId: row.variantId, quantity: line.quantity, ...(line.mode ? { mode: line.mode } : {}), ...(mode === "troc" ? { trocProductId: line.trocProductId } : {}) });
    }
    const customer = await db.select().from(schema.customers).where(eq(schema.customers.id, input.customerId)).get();
    if (!customer) throw new Error(t("gas.errors.customerRequired"));
    const created = await db
      .insert(schema.gasDeliveries)
      .values({
        storeId: input.storeId,
        customerId: input.customerId,
        address: input.address?.trim() || customer.address || null,
        area: input.area?.trim() || null,
        slot: input.slot ?? "any",
        note: input.note?.trim() || null,
        mode: input.mode,
        paymentMethod: input.paymentMethod,
        driverId: tour ? tour.driverId : (input.driverId ?? null),
        tourId: tour?.id ?? null,
        deliveryFee,
        advance,
        advanceMethod: advance > 0 ? advanceMethod : null,
        items: JSON.stringify(items),
        createdBy: input.userId,
      })
      .returning()
      .get();
    if (advance > 0) {
      await assertDayOpen(db, todayISO(), input.storeId);
      const { gasTotal } = await quoteDelivery(db, input.storeId, input.customerId, items, input.mode);
      // Jamais plus que le gaz et les frais : la consigne se paie à la livraison.
      if (advance > roundMoney(gasTotal + deliveryFee)) throw new Error(t("gas.errors.advanceTooHigh"));
      const paid = await db
        .insert(schema.payments)
        .values({ referenceType: GAS_ADVANCE_KIND, referenceId: created.id, method: advanceMethod, amount: advance, receivedBy: input.userId, storeId: input.storeId })
        .returning({ id: schema.payments.id })
        .get();
      await recordPaymentChannel(db, advanceMethod, { source: "payment", sourceId: paid.id, channel: input.mobile, userId: input.userId });
    }
    await logAction(db, { userId: input.userId, action: "gas_create_delivery", entity: "gas_delivery", entityId: created.id, metadata: { customerId: input.customerId, items, ...(advance > 0 ? { advance } : {}) } });
    return parse(created);
  });
}

export async function listDeliveries(db: Database, storeId: number, statuses?: DeliveryStatus[]): Promise<(GasDelivery & { customerName: string; driverName: string | null })[]> {
  const rows = await db
    .select()
    .from(schema.gasDeliveries)
    .where(statuses ? and(eq(schema.gasDeliveries.storeId, storeId), inArray(schema.gasDeliveries.status, statuses)) : eq(schema.gasDeliveries.storeId, storeId))
    .orderBy(desc(schema.gasDeliveries.id));
  const [customers, users] = await Promise.all([
    db.select({ id: schema.customers.id, name: schema.customers.fullName }).from(schema.customers),
    db.select({ id: schema.users.id, name: schema.users.fullName }).from(schema.users),
  ]);
  const customerName = new Map(customers.map((c) => [c.id, c.name]));
  const userName = new Map(users.map((u) => [u.id, u.name]));
  return rows.map((r) => ({ ...parse(r), customerName: customerName.get(r.customerId) ?? "", driverName: r.driverId ? (userName.get(r.driverId) ?? null) : null }));
}

async function closePending(db: Database, id: number, status: "cancelled" | "failed", reason: string | undefined, userId: number, actingPermissions: PermissionSet) {
  let refunded = 0;
  // L'état est relu et écrit dans la même transaction : une livraison déjà validée ne peut plus être annulée.
  await withTransaction(async () => {
    const row = await db.select().from(schema.gasDeliveries).where(eq(schema.gasDeliveries.id, id)).get();
    if (!row || row.status !== "pending") throw new Error(t("gas.errors.deliveryNotPending"));
    // L'acompte retourne au client par le même moyen, avec les droits d'un remboursement.
    if (row.advance > 0) {
      requirePermission(actingPermissions, "manage_refunds");
      await checkApproval(db, { kind: "refund", amount: row.advance, userId, actingPermissions, verifiedApproverId: null });
      await assertDayOpen(db, todayISO(), row.storeId);
      await db
        .insert(schema.payments)
        .values({ referenceType: GAS_ADVANCE_REFUND_KIND, referenceId: row.id, method: row.advanceMethod ?? "cash", amount: row.advance, receivedBy: userId, storeId: row.storeId })
        .run();
      refunded = row.advance;
    }
    await db.update(schema.gasDeliveries).set({ status, failedReason: reason ?? null }).where(eq(schema.gasDeliveries.id, id)).run();
  });
  await logAction(db, { userId, action: `gas_delivery_${status}`, entity: "gas_delivery", entityId: id, metadata: { reason, ...(refunded > 0 ? { amount: refunded } : {}) } });
  return refunded;
}

export async function cancelDelivery(db: Database, id: number, userId: number, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  return closePending(db, id, "cancelled", undefined, userId, actingPermissions);
}

export async function failDelivery(db: Database, id: number, reason: string, userId: number, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!reason.trim()) throw new Error(t("gas.errors.reasonRequired"));
  return closePending(db, id, "failed", reason.trim(), userId, actingPermissions);
}

/** Espèces que le livreur détient pour cette livraison : gaz payé en espèces + consigne (jamais à crédit). */
export function computeCashDue(method: string, mode: "exchange" | "deposit", gasTotal: number, depositTotal: number): number {
  const deposit = mode === "deposit" ? depositTotal : 0;
  if (method === "cash") return gasTotal + deposit;
  if (method === "credit") return deposit;
  return 0;
}

export async function completeDelivery(db: Database, input: { deliveryId: number; userId: number; mobile?: { operator: string; reference: string } }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  // 1) Prise de possession atomique : une seule validation peut passer de « pending » à « delivering ».
  const claimed = await withTransaction(async () => {
    const row = await db.select().from(schema.gasDeliveries).where(eq(schema.gasDeliveries.id, input.deliveryId)).get();
    if (!row || row.status !== "pending") throw new Error(t("gas.errors.deliveryNotPending"));
    await db.update(schema.gasDeliveries).set({ status: "delivering" }).where(eq(schema.gasDeliveries.id, row.id)).run();
    return parse(row);
  });
  // 2) La vente a sa propre transaction (non réentrante) : elle ne peut donc pas être imbriquée dans la précédente.
  try {
    // Troc : revérifié à la validation. Prix du client au jour de la livraison.
    for (const item of claimed.items) if (itemMode(item, claimed.mode) === "troc") await assertTrocAllowed(db, item.productId, item.trocProductId);
    const { lines, gasTotal, depositTotal } = await quoteDelivery(db, claimed.storeId, claimed.customerId, claimed.items, claimed.mode);
    // Un prix baissé depuis la commande ne doit pas faire garder plus que la vente.
    if (claimed.advance > roundMoney(gasTotal + claimed.deliveryFee)) throw new Error(t("gas.errors.advanceTooHigh"));
    const driverId = claimed.driverId ?? input.userId;
    const locations = await ensureLocationsForStore(db, claimed.storeId);
    // Les frais de livraison font partie de la vente : espèces du livreur si payé en espèces, jamais à crédit.
    const cashDue = computeCashDue(claimed.paymentMethod, "deposit", gasTotal + claimed.deliveryFee - claimed.advance, depositTotal);
    const gas: GasSaleData = {
      lines: lines.map((l) => ({ variantId: l.item.variantId, mode: l.mode, ...(l.mode === "troc" ? { trocProductId: l.item.trocProductId } : {}) })),
      delivery: { id: claimed.id, driverId, collectedCash: cashDue },
      ...(input.mobile ? { mobile: input.mobile } : {}),
    };
    const sale = await createSale(
      db,
      {
        // La vente est attribuée au livreur : c'est lui qui détient les espèces jusqu'à sa remise à la caisse.
        userId: driverId,
        customerId: claimed.customerId,
        saleMode: "pos",
        items: lines.map((l) => ({ variantId: l.item.variantId, quantity: l.item.quantity, unitPrice: l.unitPrice })),
        paymentMethod: claimed.paymentMethod as "cash" | "card" | "mobile_money" | "credit",
        amountPaid: claimed.paymentMethod === "credit" ? 0 : undefined,
        deliveryFee: claimed.deliveryFee,
        surfaceLocationId: locations.surface_vente,
        storeId: claimed.storeId,
        extensions: { [GAS_MODULE_ID]: gas },
      },
      actingPermissions,
    );
    await logAction(db, { userId: input.userId, action: "gas_complete_delivery", entity: "gas_delivery", entityId: claimed.id, metadata: { saleId: sale.id, cashDue } });
    return { saleId: sale.id, cashDue };
  } catch (err) {
    // La vente a été annulée avec sa transaction : la commande redevient en attente. Une commande déjà « livrée »
    // (échec après la vente enregistrée) ne doit surtout pas redevenir vendable.
    await db
      .update(schema.gasDeliveries)
      .set({ status: "pending" })
      .where(and(eq(schema.gasDeliveries.id, claimed.id), eq(schema.gasDeliveries.status, "delivering")))
      .run();
    throw err;
  }
}

// Reprise d'une livraison restée « en cours » (application fermée pendant la validation). La vente et le passage à
// « livrée » s'écrivent dans la même transaction : une commande encore « en cours » n'a donc pas de vente. Seule une
// commande bloquée par une version antérieure peut en avoir une ; on la propose alors pour la rattacher. La reprise ne
// crée JAMAIS de vente.

export interface RecoveryCandidate {
  saleId: number;
  number: string;
  createdAt: string;
  total: number;
}

function sameQuantities(a: { variantId: number; quantity: number }[], b: { variantId: number; quantity: number }[]): boolean {
  const key = (lines: { variantId: number; quantity: number }[]) => {
    const totals = new Map<number, number>();
    for (const l of lines) totals.set(l.variantId, (totals.get(l.variantId) ?? 0) + l.quantity);
    return JSON.stringify([...totals].sort((x, y) => x[0] - y[0]));
  };
  return key(a) === key(b);
}

/**
 * Ventes qui pourraient être celle de cette livraison : même boutique, client, articles, mode gaz et mode de paiement,
 * enregistrées après la commande, et rattachées à aucune autre livraison.
 */
export async function listRecoveryCandidates(db: Database, deliveryId: number): Promise<RecoveryCandidate[]> {
  const row = await db.select().from(schema.gasDeliveries).where(eq(schema.gasDeliveries.id, deliveryId)).get();
  if (!row || row.status !== "delivering") return [];
  const delivery = parse(row);
  const conditions = [
    eq(schema.sales.storeId, delivery.storeId),
    eq(schema.sales.customerId, delivery.customerId),
    gte(schema.sales.createdAt, delivery.createdAt),
    ne(schema.sales.status, "cancelled"),
  ];
  if (delivery.driverId != null) conditions.push(eq(schema.sales.userId, delivery.driverId));
  const sales = await db.select().from(schema.sales).where(and(...conditions)).orderBy(schema.sales.id);

  const candidates: RecoveryCandidate[] = [];
  for (const sale of sales) {
    if (await db.select({ id: schema.gasDeliveries.id }).from(schema.gasDeliveries).where(eq(schema.gasDeliveries.saleId, sale.id)).get()) continue;
    const items = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    if (!sameQuantities(items, delivery.items)) continue;
    const modes = delivery.items.map((i) => itemMode(i, delivery.mode));
    const gasRows = modes.includes("deposit")
      ? await db.select({ id: schema.gasDepositMovements.id }).from(schema.gasDepositMovements).where(and(eq(schema.gasDepositMovements.referenceType, "sale"), eq(schema.gasDepositMovements.referenceId, sale.id)))
      : modes.every((m) => m === "loan")
        ? await db.select({ id: schema.gasLoanMovements.id }).from(schema.gasLoanMovements).where(and(eq(schema.gasLoanMovements.referenceType, "sale"), eq(schema.gasLoanMovements.referenceId, sale.id)))
        : await db.select({ id: schema.gasEmptyMovements.id }).from(schema.gasEmptyMovements).where(and(eq(schema.gasEmptyMovements.referenceType, "sale"), eq(schema.gasEmptyMovements.referenceId, sale.id)));
    if (gasRows.length === 0) continue;
    if (delivery.paymentMethod === "credit") {
      if (sale.paymentStatus !== "credit") continue;
    } else {
      const paid = await db
        .select({ id: schema.payments.id })
        .from(schema.payments)
        .where(and(eq(schema.payments.referenceType, "sale"), eq(schema.payments.referenceId, sale.id), eq(schema.payments.method, delivery.paymentMethod)))
        .get();
      if (!paid) continue;
    }
    candidates.push({ saleId: sale.id, number: sale.number, createdAt: sale.createdAt, total: sale.total });
  }
  return candidates;
}

export interface RecoverDeliveryInput {
  deliveryId: number;
  userId: number;
  /** Rattacher cette vente (une de `listRecoveryCandidates`) ; sinon la commande redevient en attente. */
  saleId?: number;
  /** Obligatoire pour remettre en attente alors que des ventes ressemblent à la commande. */
  confirmNoSale?: boolean;
}

export async function recoverDelivery(db: Database, input: RecoverDeliveryInput, actingPermissions: PermissionSet): Promise<"delivered" | "pending"> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const outcome = await withTransaction(async () => {
    const row = await db.select().from(schema.gasDeliveries).where(eq(schema.gasDeliveries.id, input.deliveryId)).get();
    if (!row || row.status !== "delivering") throw new Error(t("gas.errors.deliveryNotStuck"));
    const candidates = await listRecoveryCandidates(db, row.id);
    if (input.saleId === undefined) {
      if (candidates.length > 0 && !input.confirmNoSale) throw new Error(t("gas.errors.saleMayExist"));
      await db.update(schema.gasDeliveries).set({ status: "pending" }).where(eq(schema.gasDeliveries.id, row.id)).run();
      return "pending" as const;
    }
    if (!candidates.some((c) => c.saleId === input.saleId)) throw new Error(t("gas.errors.saleNotCandidate"));
    const sale = (await db.select().from(schema.sales).where(eq(schema.sales.id, input.saleId)).get())!;
    const deposits = await db
      .select({ amount: schema.gasDepositMovements.amountDelta })
      .from(schema.gasDepositMovements)
      .where(and(eq(schema.gasDepositMovements.referenceType, "sale"), eq(schema.gasDepositMovements.referenceId, sale.id)));
    const depositTotal = deposits.reduce((n, d) => n + d.amount, 0);
    await db
      .update(schema.gasDeliveries)
      .set({
        status: "delivered",
        saleId: sale.id,
        driverId: sale.userId,
        collectedCash: computeCashDue(row.paymentMethod, "deposit", sale.total - row.advance, depositTotal),
        // Horodatage UTC « AAAA-MM-JJ HH:MM:SS » de la vente, au format ISO des validations normales.
        deliveredAt: sale.createdAt.includes("T") ? sale.createdAt : `${sale.createdAt.replace(" ", "T")}Z`,
      })
      .where(eq(schema.gasDeliveries.id, row.id))
      .run();
    return "delivered" as const;
  });
  await logAction(db, { userId: input.userId, action: "gas_recover_delivery", entity: "gas_delivery", entityId: input.deliveryId, metadata: { outcome, saleId: input.saleId } });
  return outcome;
}

export interface DriverCashRow {
  driverId: number;
  driverName: string;
  deliveries: number;
  expected: number;
}

/** Espèces encore détenues par chaque livreur (livraisons validées, non remises). */
export async function listDriverCashDue(db: Database, storeId: number): Promise<DriverCashRow[]> {
  const rows = await db
    .select({
      driverId: schema.gasDeliveries.driverId,
      deliveries: sql<number>`COUNT(*)`,
      expected: sql<number>`COALESCE(SUM(${schema.gasDeliveries.collectedCash}), 0)`,
    })
    .from(schema.gasDeliveries)
    .where(and(eq(schema.gasDeliveries.storeId, storeId), eq(schema.gasDeliveries.status, "delivered"), sql`${schema.gasDeliveries.settlementId} IS NULL`))
    .groupBy(schema.gasDeliveries.driverId);
  const users = await db.select({ id: schema.users.id, name: schema.users.fullName }).from(schema.users);
  const name = new Map(users.map((u) => [u.id, u.name]));
  return rows.filter((r) => r.driverId != null).map((r) => ({ driverId: r.driverId!, driverName: name.get(r.driverId!) ?? "", deliveries: Number(r.deliveries), expected: Number(r.expected) }));
}

export async function settleDriverCash(
  db: Database,
  input: { driverId: number; storeId: number; counted: number; note?: string; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "open_close_cash");
  const result = await withTransaction(() => settleDriverCashInTx(db, input));
  await logAction(db, { userId: input.userId, action: "gas_settle_driver_cash", entity: "gas_driver_settlement", entityId: result.id, metadata: { expected: result.expected, counted: result.counted, difference: result.difference } });
  return result;
}

/** Remise des espèces d'un livreur, à écrire DANS une transaction (la clôture d'une tournée la réutilise). */
export async function settleDriverCashInTx(db: Database, input: { driverId: number; storeId: number; counted: number; note?: string; userId: number }) {
  if (!Number.isFinite(input.counted) || input.counted < 0) throw new Error(t("gas.errors.countedInvalid"));
  {
    const due = await db
      .select()
      .from(schema.gasDeliveries)
      .where(and(eq(schema.gasDeliveries.storeId, input.storeId), eq(schema.gasDeliveries.driverId, input.driverId), eq(schema.gasDeliveries.status, "delivered"), sql`${schema.gasDeliveries.settlementId} IS NULL`));
    if (due.length === 0) throw new Error(t("gas.errors.nothingToSettle"));
    const expected = due.reduce((n, d) => n + d.collectedCash, 0);
    const difference = input.counted - expected;
    const settlement = await db
      .insert(schema.gasDriverSettlements)
      .values({ driverId: input.driverId, storeId: input.storeId, expected, counted: input.counted, difference, deliveriesCount: due.length, note: input.note?.trim() || null, createdBy: input.userId })
      .returning()
      .get();
    await db.update(schema.gasDeliveries).set({ settlementId: settlement.id }).where(inArray(schema.gasDeliveries.id, due.map((d) => d.id))).run();
    // Les espèces remises entrent dans le tiroir de la personne qui les reçoit.
    if (input.counted > 0) {
      await db.insert(schema.payments).values({ referenceType: "gas_driver_settlement", referenceId: settlement.id, method: "cash", amount: input.counted, receivedBy: input.userId, storeId: input.storeId });
    }
    return settlement;
  }
}

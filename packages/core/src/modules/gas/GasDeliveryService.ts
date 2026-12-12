import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import "./GasPaymentKinds";
import { logAction } from "../../services/AuditService";
import { createSale } from "../../services/SalesService";
import { ensureLocationsForStore } from "../../services/StockService";
import { GAS_MODULE_ID, type GasSaleData } from "./GasSaleExtension";
import { listGasStock, type GasStockRow } from "./GasService";

// Livraisons de gaz : une commande « en attente » réserve des bouteilles pleines sans toucher au stock ; la
// validation (livreur sur place) crée la vraie vente (échange ou consigne) et fixe les espèces que le livreur doit
// remettre à la caisse. La remise du livreur (settleDriverCash) compare l'attendu au compté.

export type DeliveryStatus = "pending" | "delivering" | "delivered" | "failed" | "cancelled";
export interface DeliveryItem {
  productId: number;
  variantId: number;
  quantity: number;
}
export type GasDelivery = Omit<typeof schema.gasDeliveries.$inferSelect, "items"> & { items: DeliveryItem[] };

function parse(row: typeof schema.gasDeliveries.$inferSelect): GasDelivery {
  return { ...row, items: JSON.parse(row.items) as DeliveryItem[] };
}

/** Bouteilles pleines déjà promises à des livraisons non terminées, par produit. */
export async function getReservedByProduct(db: Database, storeId: number): Promise<Map<number, number>> {
  const rows = await db
    .select()
    .from(schema.gasDeliveries)
    .where(and(eq(schema.gasDeliveries.storeId, storeId), inArray(schema.gasDeliveries.status, ["pending", "delivering"])));
  const reserved = new Map<number, number>();
  for (const row of rows) for (const item of parse(row).items) reserved.set(item.productId, (reserved.get(item.productId) ?? 0) + item.quantity);
  return reserved;
}

export interface CreateDeliveryInput {
  storeId: number;
  customerId: number;
  items: { productId: number; quantity: number }[];
  mode: "exchange" | "deposit";
  paymentMethod: "cash" | "card" | "mobile_money" | "credit";
  address?: string;
  area?: string;
  slot?: "any" | "morning" | "afternoon" | "evening";
  note?: string;
  driverId?: number;
  /** Frais de livraison facultatifs (TTC), encaissés avec la vente à la validation. 0 ou absent = aucun. */
  deliveryFee?: number;
  userId: number;
}

export async function createDelivery(db: Database, input: CreateDeliveryInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.items.length === 0 || input.items.some((i) => !Number.isInteger(i.quantity) || i.quantity <= 0)) throw new Error(t("gas.errors.quantityPositive"));
  const deliveryFee = input.deliveryFee ?? 0;
  assertValidAmount(deliveryFee, { allowZero: true });
  return withTransaction(async () => {
    const stock = await listGasStock(db, input.storeId);
    const reserved = await getReservedByProduct(db, input.storeId);
    const items: DeliveryItem[] = [];
    for (const line of input.items) {
      const row = stock.find((r) => r.productId === line.productId);
      if (!row || row.variantId == null) throw new Error(t("gas.errors.notGasProduct"));
      const available = row.full - (reserved.get(line.productId) ?? 0);
      if (line.quantity > available) throw new Error(t("gas.errors.deliveryStock", { available: Math.max(0, available) }));
      items.push({ productId: line.productId, variantId: row.variantId, quantity: line.quantity });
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
        driverId: input.driverId ?? null,
        deliveryFee,
        items: JSON.stringify(items),
        createdBy: input.userId,
      })
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "gas_create_delivery", entity: "gas_delivery", entityId: created.id, metadata: { customerId: input.customerId, items } });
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

async function closePending(db: Database, id: number, status: "cancelled" | "failed", reason: string | undefined, userId: number) {
  // L'état est relu et écrit dans la même transaction : une livraison déjà validée ne peut plus être annulée.
  await withTransaction(async () => {
    const row = await db.select().from(schema.gasDeliveries).where(eq(schema.gasDeliveries.id, id)).get();
    if (!row || row.status !== "pending") throw new Error(t("gas.errors.deliveryNotPending"));
    await db.update(schema.gasDeliveries).set({ status, failedReason: reason ?? null }).where(eq(schema.gasDeliveries.id, id)).run();
  });
  await logAction(db, { userId, action: `gas_delivery_${status}`, entity: "gas_delivery", entityId: id, metadata: { reason } });
}

export async function cancelDelivery(db: Database, id: number, userId: number, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await closePending(db, id, "cancelled", undefined, userId);
}

export async function failDelivery(db: Database, id: number, reason: string, userId: number, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!reason.trim()) throw new Error(t("gas.errors.reasonRequired"));
  await closePending(db, id, "failed", reason.trim(), userId);
}

/** Espèces que le livreur détient pour cette livraison : gaz payé en espèces + consigne (jamais à crédit). */
export function computeCashDue(method: string, mode: "exchange" | "deposit", gasTotal: number, depositTotal: number): number {
  const deposit = mode === "deposit" ? depositTotal : 0;
  if (method === "cash") return gasTotal + deposit;
  if (method === "credit") return deposit;
  return 0;
}

export async function completeDelivery(db: Database, input: { deliveryId: number; userId: number }, actingPermissions: PermissionSet) {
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
    const stock = await listGasStock(db, claimed.storeId);
    const lines = claimed.items.map((item) => ({ item, row: stock.find((r) => r.productId === item.productId) as GasStockRow }));
    const gasTotal = lines.reduce((n, l) => n + l.row.salePrice * l.item.quantity, 0);
    const depositTotal = lines.reduce((n, l) => n + l.row.depositAmount * l.item.quantity, 0);
    const driverId = claimed.driverId ?? input.userId;
    const locations = await ensureLocationsForStore(db, claimed.storeId);
    // Les frais de livraison font partie de la vente : espèces du livreur si payé en espèces, jamais à crédit.
    const cashDue = computeCashDue(claimed.paymentMethod, claimed.mode as "exchange" | "deposit", gasTotal + claimed.deliveryFee, depositTotal);
    const gas: GasSaleData = {
      lines: claimed.items.map((i) => ({ variantId: i.variantId, mode: claimed.mode as "exchange" | "deposit" })),
      delivery: { id: claimed.id, driverId, collectedCash: cashDue },
    };
    const sale = await createSale(
      db,
      {
        // La vente est attribuée au livreur : c'est lui qui détient les espèces jusqu'à sa remise à la caisse.
        userId: driverId,
        customerId: claimed.customerId,
        saleMode: "pos",
        items: lines.map((l) => ({ variantId: l.item.variantId, quantity: l.item.quantity, unitPrice: l.row.salePrice })),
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
    const gasRows =
      delivery.mode === "deposit"
        ? await db.select({ id: schema.gasDepositMovements.id }).from(schema.gasDepositMovements).where(and(eq(schema.gasDepositMovements.referenceType, "sale"), eq(schema.gasDepositMovements.referenceId, sale.id)))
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
        collectedCash: computeCashDue(row.paymentMethod, row.mode as "exchange" | "deposit", sale.total, depositTotal),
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
  if (!Number.isFinite(input.counted) || input.counted < 0) throw new Error(t("gas.errors.countedInvalid"));
  const result = await withTransaction(async () => {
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
  });
  await logAction(db, { userId: input.userId, action: "gas_settle_driver_cash", entity: "gas_driver_settlement", entityId: result.id, metadata: { expected: result.expected, counted: result.counted, difference: result.difference } });
  return result;
}

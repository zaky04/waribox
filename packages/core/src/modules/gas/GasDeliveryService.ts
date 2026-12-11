import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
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
  userId: number;
}

export async function createDelivery(db: Database, input: CreateDeliveryInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.items.length === 0 || input.items.some((i) => !Number.isInteger(i.quantity) || i.quantity <= 0)) throw new Error(t("gas.errors.quantityPositive"));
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
    const gas: GasSaleData = { lines: claimed.items.map((i) => ({ variantId: i.variantId, mode: claimed.mode as "exchange" | "deposit" })) };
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
        surfaceLocationId: locations.surface_vente,
        storeId: claimed.storeId,
        extensions: { [GAS_MODULE_ID]: gas },
      },
      actingPermissions,
    );
    const cashDue = computeCashDue(claimed.paymentMethod, claimed.mode as "exchange" | "deposit", gasTotal, depositTotal);
    await db
      .update(schema.gasDeliveries)
      .set({ status: "delivered", saleId: sale.id, collectedCash: cashDue, deliveredAt: new Date().toISOString(), driverId })
      .where(eq(schema.gasDeliveries.id, claimed.id))
      .run();
    await logAction(db, { userId: input.userId, action: "gas_complete_delivery", entity: "gas_delivery", entityId: claimed.id, metadata: { saleId: sale.id, cashDue } });
    return { saleId: sale.id, cashDue };
  } catch (err) {
    // La vente a été annulée avec sa transaction : la commande redevient en attente.
    await db.update(schema.gasDeliveries).set({ status: "pending" }).where(eq(schema.gasDeliveries.id, claimed.id)).run();
    throw err;
  }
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

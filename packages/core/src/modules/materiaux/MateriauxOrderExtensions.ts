import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gt, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { inChunks } from "../../domain/periodReads";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { localDateTime } from "../../services/AccountantExportService";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { registerTreasuryEntries } from "../../services/journalExtensions";
import { registerSaleExtension, registerSalePrepayment } from "../../services/saleExtensions";

// Tout ce que les commandes avant arrivage déclarent au cœur (voir MateriauxOrdersService). L'avance n'est PAS du
// chiffre d'affaires : la vente n'existe qu'au jour où la marchandise est servie (ou quand l'avance est gardée).

export const MATERIAUX_ORDER_ID = "materiaux_order";
export const MATERIAUX_ORDER_DEPOSIT_KIND = "materiaux_order_deposit";
export const MATERIAUX_ORDER_REFUND_KIND = "materiaux_order_refund";

export interface MateriauxOrderSaleData {
  orderId: number;
  outcome: "served" | "kept";
}

registerPaymentKind({ referenceType: MATERIAUX_ORDER_DEPOSIT_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: MATERIAUX_ORDER_REFUND_KIND, drawer: -1, cashFlow: "out" });

async function pendingOrder(db: Database, orderId: number) {
  const order = await db.select().from(schema.materiauxOrders).where(eq(schema.materiauxOrders.id, orderId)).get();
  if (!order || order.status !== "pending") throw new Error(t("materiaux.orders.errors.notPending"));
  return order;
}

registerSalePrepayment(MATERIAUX_ORDER_ID, {
  collect: async (db, data) => (await pendingOrder(db, (data as MateriauxOrderSaleData).orderId)).deposit,
  paidFor: async (db, saleId) => {
    const order = await db.select({ deposit: schema.materiauxOrders.deposit }).from(schema.materiauxOrders).where(eq(schema.materiauxOrders.saleId, saleId)).get();
    return order?.deposit ?? 0;
  },
});

// Dans la transaction de la vente : la commande est relue, la vente doit lui correspondre, puis elle est close.
registerSaleExtension(MATERIAUX_ORDER_ID, async (ctx) => {
  const data = ctx.data as MateriauxOrderSaleData;
  const order = await pendingOrder(ctx.db, data.orderId);
  const sale = await ctx.db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, ctx.saleId)).get();
  const sold = new Map<number, number>();
  for (const item of ctx.items) sold.set(item.variantId, (sold.get(item.variantId) ?? 0) + item.quantity);
  let goods: boolean;
  if (data.outcome === "served") {
    const lines = await ctx.db.select().from(schema.materiauxOrderLines).where(eq(schema.materiauxOrderLines.orderId, order.id));
    goods = lines.length === sold.size && lines.every((l) => Math.abs((sold.get(l.variantId) ?? 0) - l.quantity) < 1e-6) && ctx.customerId === order.customerId;
  } else {
    const settings = await ctx.db.select({ variantId: schema.businessSettings.materiauxDepositVariantId }).from(schema.businessSettings).get();
    goods = sold.size === 1 && sold.get(settings?.variantId ?? -1) === 1;
  }
  // Une ligne répartie entre surface et réserve s'arrondit séparément : moins d'une unité d'écart.
  const expected = data.outcome === "served" ? order.total : order.deposit;
  if (!goods || ctx.storeId !== order.storeId || !(Math.abs((sale?.total ?? NaN) - expected) < 1)) {
    throw new Error(t("materiaux.orders.errors.saleMismatch"));
  }
  await ctx.db
    .update(schema.materiauxOrders)
    .set({
      status: data.outcome === "served" ? "served" : "cancelled",
      depositOutcome: data.outcome === "kept" ? "kept" : null,
      saleId: ctx.saleId,
      closedBy: ctx.userId,
      closedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(eq(schema.materiauxOrders.id, order.id))
    .run();
});

// Au bilan, l'avance d'une commande pas encore servie (ni annulée) à la date est due au client.
registerBalanceLiability(MATERIAUX_ORDER_ID, async ({ db, utcTo }) => {
  const row = await db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.materiauxOrders.deposit}), 0)` })
    .from(schema.materiauxOrders)
    .where(and(lte(schema.materiauxOrders.createdAt, utcTo), or(isNull(schema.materiauxOrders.closedAt), gt(schema.materiauxOrders.closedAt, utcTo))))
    .get();
  const amount = roundMoney(Number(row?.amount ?? 0));
  return amount === 0 ? null : { label: t("materiaux.orders.balanceLiability"), amount };
});

async function depositPayments(db: Database, utcFrom: string, utcTo: string, storeId?: number) {
  const conditions = [
    inArray(schema.payments.referenceType, [MATERIAUX_ORDER_DEPOSIT_KIND, MATERIAUX_ORDER_REFUND_KIND]),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  const orders = await inChunks([...new Set(payments.map((p) => p.referenceId))], (ids) =>
    db.select().from(schema.materiauxOrders).where(inArray(schema.materiauxOrders.id, ids)),
  );
  const byId = new Map(orders.map((o) => [o.id, o] as const));
  return payments.map((p) => ({ payment: p, order: byId.get(p.referenceId), refund: p.referenceType === MATERIAUX_ORDER_REFUND_KIND }));
}

registerTreasuryEntries(MATERIAUX_ORDER_ID, async ({ db, utcFrom, utcTo, storeId }) =>
  (await depositPayments(db, utcFrom, utcTo, storeId)).map(({ payment, order, refund }) => ({
    at: payment.createdAt,
    piece: order?.number ?? String(payment.referenceId),
    label: t(refund ? "materiaux.orders.journal.refund" : "materiaux.orders.journal.deposit", { customer: order?.customerName ?? "" }),
    method: payment.method,
    amount: refund ? -payment.amount : payment.amount,
  })),
);

// Dossier comptable : les mouvements d'avances (celles imputées ou gardées expliquent la part des ventes
// qui n'apparaît pas dans les encaissements).
registerAccountantSection(MATERIAUX_ORDER_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const payments = await depositPayments(db, utcFrom, utcTo, storeId);
  const closedConditions = [gte(schema.materiauxOrders.closedAt, utcFrom), lte(schema.materiauxOrders.closedAt, utcTo), gt(schema.materiauxOrders.deposit, 0)];
  if (storeId) closedConditions.push(eq(schema.materiauxOrders.storeId, storeId));
  const closed = await db.select().from(schema.materiauxOrders).where(and(...closedConditions));
  if (payments.length === 0 && closed.length === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  const operation = (key: string) => t(`materiaux.orders.export.${key}`);
  const rows = [
    ...payments.map(({ payment, order, refund }) => ({ at: payment.createdAt, order, operation: operation(refund ? "refunded" : "received"), amount: payment.amount })),
    ...closed
      .filter((o) => o.saleId != null)
      .map((o) => ({ at: o.closedAt!, order: o, operation: operation(o.status === "served" ? "applied" : "kept"), amount: o.deposit })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const total = (refunded: boolean) => roundMoney(payments.filter((p) => p.refund === refunded).reduce((sum, p) => sum + p.payment.amount, 0));
  return {
    summary: [
      { label: t("materiaux.orders.export.totalReceived"), amount: total(false) },
      { label: t("materiaux.orders.export.totalRefunded"), amount: total(true) },
    ],
    sheets: [
      {
        name: t("materiaux.orders.export.sheet"),
        rows: rows.map((r) => ({
          [col("date")]: localDateTime(r.at),
          [col("number")]: r.order?.number ?? "",
          [col("customer")]: r.order?.customerName ?? "",
          [col("status")]: r.operation,
          [col("amount")]: r.amount,
        })),
      },
    ],
  };
});

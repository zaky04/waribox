import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gt, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { inChunks } from "../../domain/periodReads";
import { localDateTime } from "../../services/AccountantExportService";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { registerTreasuryEntries } from "../../services/journalExtensions";
import { cutFabricLoss, planDelivery, type CoutureDeliveryLine } from "./coutureDelivery";
import { registerIngredientSource, registerSaleExtension, registerSalePrepayment, registerStockExemption } from "../../services/saleExtensions";

// Tout ce que la couture déclare au cœur (voir CoutureService).

export const COUTURE_MODULE_ID = "couture";
export const COUTURE_DEPOSIT_KIND = "couture_order_deposit";
export const COUTURE_DEPOSIT_REFUND_KIND = "couture_order_refund";

export interface CoutureSaleData {
  orderId: number;
  outcome: "delivered" | "kept";
  /** Remise accordée à la facturation. */
  discount?: number;
  /** Ce qui part avec cette livraison. */
  lines?: CoutureDeliveryLine[];
  /** Acompte conservé : tissu déjà coupé, sorti du stock avec la même vente. */
  cutFabric?: CoutureDeliveryLine[];
}

// L'acompte entre en caisse sans être du chiffre d'affaires ; le rendre le fait sortir.
registerPaymentKind({ referenceType: COUTURE_DEPOSIT_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: COUTURE_DEPOSIT_REFUND_KIND, drawer: -1, cashFlow: "out" });

async function laborVariantId(db: Database): Promise<number | null> {
  const row = await db.select({ variantId: schema.businessSettings.coutureLaborVariantId }).from(schema.businessSettings).get();
  return row?.variantId ?? null;
}

// L'article « confection » n'a pas de stock et n'a pas sa place dans la grille de la caisse.
registerStockExemption(COUTURE_MODULE_ID, async (db, variantIds) => {
  const id = await laborVariantId(db);
  return id != null && variantIds.includes(id) ? [id] : [];
});
registerIngredientSource(COUTURE_MODULE_ID, async (db) => {
  const id = await laborVariantId(db);
  return id != null ? [id] : [];
});

const isOpen = (status: string) => status !== "delivered" && status !== "cancelled";

async function openOrder(db: Database, orderId: number) {
  const order = await db.select().from(schema.coutureOrders).where(eq(schema.coutureOrders.id, orderId)).get();
  if (!order || !isOpen(order.status)) throw new Error(t("couture.errors.orderClosed"));
  return order;
}

const orderLines = (db: Database, orderId: number) =>
  db.select().from(schema.coutureOrderItems).where(eq(schema.coutureOrderItems.orderId, orderId));

// La part d'acompte d'une vente : recalculée depuis la base, jamais reçue de l'écran.
async function prepaidFor(db: Database, data: CoutureSaleData) {
  const order = await openOrder(db, data.orderId);
  if (data.outcome === "kept") return { order, plan: null, applied: roundMoney(order.deposit - order.depositApplied) };
  const plan = planDelivery(order, await orderLines(db, order.id), data.lines ?? [], data.discount ?? 0);
  return { order, plan, applied: plan.depositApplied };
}

registerSalePrepayment(COUTURE_MODULE_ID, {
  collect: async (db, data) => (await prepaidFor(db, data as CoutureSaleData)).applied,
  paidFor: async (db, saleId) => {
    const row = await db.select({ amount: schema.coutureDeliveries.depositApplied }).from(schema.coutureDeliveries).where(eq(schema.coutureDeliveries.saleId, saleId)).get();
    return row?.amount ?? 0;
  },
});

const quantities = (items: { variantId: number; quantity: number }[]) => {
  const map = new Map<number, number>();
  for (const item of items) map.set(item.variantId, (map.get(item.variantId) ?? 0) + item.quantity);
  return JSON.stringify([...map].map(([v, q]) => [v, Math.round(q * 1e6) / 1e6] as const).sort(([a], [b]) => a - b));
};

// Dans la transaction de la vente : la commande est relue, la vente doit correspondre à ce qui est livré ; la commande est
// close quand plus rien ne reste à livrer.
registerSaleExtension(COUTURE_MODULE_ID, async (ctx) => {
  const data = ctx.data as CoutureSaleData;
  const { order, plan, applied } = await prepaidFor(ctx.db, data);
  const sale = await ctx.db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, ctx.saleId)).get();
  const labor = await laborVariantId(ctx.db);
  const expectedItems = plan ? plan.lines.map((l) => ({ variantId: l.item.variantId ?? labor!, quantity: l.quantity })) : [{ variantId: labor!, quantity: 1 }];
  const expectedTotal = plan ? roundMoney(plan.value - plan.discount) : applied;
  const matches =
    ctx.storeId === order.storeId &&
    quantities(ctx.items) === quantities(expectedItems) &&
    Math.abs((sale?.total ?? NaN) - expectedTotal) < 0.005;
  if (!matches) throw new Error(t("couture.errors.saleMismatch"));

  const delivery = await ctx.db
    .insert(schema.coutureDeliveries)
    .values({ orderId: order.id, saleId: ctx.saleId, depositApplied: applied, createdBy: ctx.userId })
    .returning()
    .get();
  for (const line of plan?.lines ?? []) {
    await ctx.db.insert(schema.coutureDeliveryItems).values({ deliveryId: delivery.id, itemId: line.item.id, quantity: line.quantity }).run();
    await ctx.db
      .update(schema.coutureOrderItems)
      .set({ deliveredQuantity: line.item.deliveredQuantity + line.quantity })
      .where(eq(schema.coutureOrderItems.id, line.item.id))
      .run();
  }
  if (!plan) await cutFabricLoss(ctx.db, order, data.cutFabric ?? [], ctx.userId);
  const closed = !plan || plan.complete;
  await ctx.db
    .update(schema.coutureOrders)
    .set({
      depositApplied: roundMoney(order.depositApplied + applied),
      ...(closed
        ? {
            status: data.outcome === "kept" ? "cancelled" : "delivered",
            depositOutcome: data.outcome === "kept" ? "kept" : null,
            saleId: ctx.saleId,
            closedBy: ctx.userId,
            closedAt: sql`CURRENT_TIMESTAMP`,
          }
        : {}),
    })
    .where(eq(schema.coutureOrders.id, order.id))
    .run();
});

// Au bilan, les acomptes reçus à la date sur des commandes pas encore livrées (ni annulées) sont dus aux clients.
registerBalanceLiability(COUTURE_MODULE_ID, async ({ db, utcTo }) => {
  const stillOpen = or(isNull(schema.coutureOrders.closedAt), gt(schema.coutureOrders.closedAt, utcTo));
  const received = await db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.payments.amount}), 0)` })
    .from(schema.payments)
    .innerJoin(schema.coutureOrders, eq(schema.coutureOrders.id, schema.payments.referenceId))
    .where(and(eq(schema.payments.referenceType, COUTURE_DEPOSIT_KIND), lte(schema.payments.createdAt, utcTo), stillOpen))
    .get();
  // La part déjà imputée sur une livraison partielle n'est plus due.
  const applied = await db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.coutureDeliveries.depositApplied}), 0)` })
    .from(schema.coutureDeliveries)
    .innerJoin(schema.coutureOrders, eq(schema.coutureOrders.id, schema.coutureDeliveries.orderId))
    .where(and(lte(schema.coutureDeliveries.createdAt, utcTo), stillOpen))
    .get();
  const amount = roundMoney(Number(received?.amount ?? 0) - Number(applied?.amount ?? 0));
  return amount === 0 ? null : { label: t("couture.balanceLiability"), amount };
});

async function depositPayments(db: Database, utcFrom: string, utcTo: string, storeId?: number) {
  const conditions = [
    inArray(schema.payments.referenceType, [COUTURE_DEPOSIT_KIND, COUTURE_DEPOSIT_REFUND_KIND]),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  const orders = await inChunks([...new Set(payments.map((p) => p.referenceId))], (ids) =>
    db.select().from(schema.coutureOrders).where(inArray(schema.coutureOrders.id, ids)),
  );
  const byId = new Map(orders.map((o) => [o.id, o] as const));
  return payments.map((p) => ({ payment: p, order: byId.get(p.referenceId), refund: p.referenceType === COUTURE_DEPOSIT_REFUND_KIND }));
}

registerTreasuryEntries(COUTURE_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) =>
  (await depositPayments(db, utcFrom, utcTo, storeId)).map(({ payment, order, refund }) => ({
    at: payment.createdAt,
    piece: order?.number ?? String(payment.referenceId),
    label: t(refund ? "couture.journal.refund" : "couture.journal.deposit", { customer: order?.customerName ?? "" }),
    method: payment.method,
    amount: refund ? -payment.amount : payment.amount,
  })),
);

// Dossier comptable : une feuille des mouvements d'acomptes, avec ceux soldés sans argent (imputés ou conservés).
registerAccountantSection(COUTURE_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const payments = await depositPayments(db, utcFrom, utcTo, storeId);
  const settledConditions = [gte(schema.coutureDeliveries.createdAt, utcFrom), lte(schema.coutureDeliveries.createdAt, utcTo), gt(schema.coutureDeliveries.depositApplied, 0)];
  if (storeId) settledConditions.push(eq(schema.coutureOrders.storeId, storeId));
  const settled = await db
    .select({ delivery: schema.coutureDeliveries, order: schema.coutureOrders })
    .from(schema.coutureDeliveries)
    .innerJoin(schema.coutureOrders, eq(schema.coutureOrders.id, schema.coutureDeliveries.orderId))
    .where(and(...settledConditions));
  if (payments.length === 0 && settled.length === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  const operation = (key: string) => t(`couture.export.${key}`);
  const rows = [
    ...payments.map(({ payment, order, refund }) => ({ at: payment.createdAt, order, operation: operation(refund ? "refunded" : "received"), amount: payment.amount })),
    ...settled.map(({ delivery, order }) => ({
      at: delivery.createdAt,
      order,
      operation: operation(order.depositOutcome === "kept" && order.saleId === delivery.saleId ? "kept" : "applied"),
      amount: delivery.depositApplied,
    })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const total = (refunded: boolean) => roundMoney(payments.filter((p) => p.refund === refunded).reduce((sum, p) => sum + p.payment.amount, 0));
  return {
    summary: [
      { label: t("couture.export.totalReceived"), amount: total(false) },
      { label: t("couture.export.totalRefunded"), amount: total(true) },
    ],
    sheets: [
      {
        name: t("couture.export.sheet"),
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

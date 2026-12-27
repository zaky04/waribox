import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gt, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { registerTreasuryEntries } from "../../services/journalExtensions";
import { registerIngredientSource, registerSaleCostSource, registerSaleExtension, registerSalePrepayment, registerStockExemption } from "../../services/saleExtensions";
import { consumeStockFefo, ensureLocationsForStore, getSellableQuantity } from "../../services/StockService";
import { inChunks } from "../../domain/periodReads";
import { localDateTime } from "../../services/AccountantExportService";

// Tout ce que les commandes spéciales déclarent au cœur (voir BakeryOrdersService).

export const BAKERY_MODULE_ID = "boulangerie";
export const BAKERY_DEPOSIT_KIND = "bakery_order_deposit";
export const BAKERY_DEPOSIT_REFUND_KIND = "bakery_order_refund";

export interface BakeryOrderSaleData {
  orderId: number;
  outcome: "delivered" | "kept";
  /** Motif de l'annulation (acompte conservé). */
  reason?: string;
}

/** Mouvements de stock des ingrédients d'une commande remise (`reference_id` = la vente). */
export const BAKERY_ORDER_PARTS = "bakery_order_parts";

// L'acompte entre en caisse sans être du chiffre d'affaires ; le rendre le fait sortir.
registerPaymentKind({ referenceType: BAKERY_DEPOSIT_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: BAKERY_DEPOSIT_REFUND_KIND, drawer: -1, cashFlow: "out" });

// L'article « commande spéciale » n'a pas de stock.
registerStockExemption(BAKERY_MODULE_ID, async (db, variantIds) => {
  const row = await db.select({ variantId: schema.businessSettings.bakeryOrderVariantId }).from(schema.businessSettings).get();
  return row?.variantId != null && variantIds.includes(row.variantId) ? [row.variantId] : [];
});

// Sans prix de vente, il n'a pas sa place dans la grille de la caisse : même règle que les matières premières.
registerIngredientSource(`${BAKERY_MODULE_ID}-orders`, async (db) => {
  const row = await db.select({ variantId: schema.businessSettings.bakeryOrderVariantId }).from(schema.businessSettings).get();
  return row?.variantId != null ? [row.variantId] : [];
});

async function pendingOrder(db: Database, orderId: number) {
  const order = await db.select().from(schema.bakeryOrders).where(eq(schema.bakeryOrders.id, orderId)).get();
  if (!order || order.status !== "pending") throw new Error(t("bakery.orders.errors.notPending"));
  return order;
}

registerSalePrepayment(BAKERY_MODULE_ID, {
  collect: async (db, data) => (await pendingOrder(db, (data as BakeryOrderSaleData).orderId)).deposit,
  paidFor: async (db, saleId) => {
    const order = await db.select({ deposit: schema.bakeryOrders.deposit }).from(schema.bakeryOrders).where(eq(schema.bakeryOrders.saleId, saleId)).get();
    return order?.deposit ?? 0;
  },
});

// Sort les ingrédients d'une commande remise : réserve puis surface, lots frais seulement. Jamais bloquant (un gâteau
// prêt se remet même si le stock saisi est faux) : le manque passe en solde négatif de la réserve, sans lot.
async function consumeOrderIngredients(db: Database, order: { id: number; storeId: number; number: string }, saleId: number, userId: number) {
  const items = await db.select().from(schema.bakeryOrderItems).where(eq(schema.bakeryOrderItems.orderId, order.id)).orderBy(asc(schema.bakeryOrderItems.id));
  if (items.length === 0) return;
  const locations = await ensureLocationsForStore(db, order.storeId);
  const out = { movementType: "adjustment" as const, referenceType: BAKERY_ORDER_PARTS, referenceId: saleId, userId, note: order.number, includeExpired: false };
  for (const item of items) {
    let remaining = item.quantity;
    for (const locationId of [locations.reserve, locations.surface_vente]) {
      const take = Math.min(remaining, (await getSellableQuantity(db, item.variantId, locationId)).sellable);
      if (take <= 0) continue;
      await consumeStockFefo(db, { ...out, variantId: item.variantId, locationId, quantity: take });
      remaining = Math.round((remaining - take) * 1000) / 1000;
    }
    if (remaining > 0) await consumeStockFefo(db, { ...out, variantId: item.variantId, locationId: locations.reserve, quantity: remaining });
  }
}

// Coût des ingrédients, rattaché à la vente de la commande (marges et compte de résultat).
registerSaleCostSource(BAKERY_MODULE_ID, async (db, saleIds) => {
  const movements = await inChunks(saleIds, (ids) =>
    db.select().from(schema.stockMovements).where(and(eq(schema.stockMovements.referenceType, BAKERY_ORDER_PARTS), inArray(schema.stockMovements.referenceId, ids))),
  );
  if (movements.length === 0) return [];
  const sold = (await db.select({ variantId: schema.businessSettings.bakeryOrderVariantId }).from(schema.businessSettings).get())!.variantId!;
  const batches = await inChunks([...new Set(movements.map((m) => m.batchId).filter((id): id is number => id != null))], (ids) =>
    db.select().from(schema.stockBatches).where(inArray(schema.stockBatches.id, ids)),
  );
  const batchCost = new Map(batches.map((b) => [b.id, b.unitCost] as const));
  const prices = await inChunks([...new Set(movements.map((m) => m.variantId))], (ids) =>
    db
      .select({ variantId: schema.productVariants.id, price: schema.products.purchasePrice })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(inArray(schema.productVariants.id, ids)),
  );
  const priceOf = new Map(prices.map((p) => [p.variantId, p.price] as const));
  return movements.map((m) => ({
    saleId: m.referenceId!,
    variantId: sold,
    cost: -m.quantityDelta * ((m.batchId != null ? batchCost.get(m.batchId) : undefined) ?? priceOf.get(m.variantId) ?? 0),
  }));
});

// Dans la transaction de la vente : la commande est relue, la vente doit lui correspondre exactement, puis elle est close.
registerSaleExtension(BAKERY_MODULE_ID, async (ctx) => {
  const data = ctx.data as BakeryOrderSaleData;
  const order = await pendingOrder(ctx.db, data.orderId);
  const sale = await ctx.db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, ctx.saleId)).get();
  const settings = await ctx.db.select({ variantId: schema.businessSettings.bakeryOrderVariantId }).from(schema.businessSettings).get();
  const expected = data.outcome === "delivered" ? order.price : order.deposit;
  const matches =
    ctx.storeId === order.storeId &&
    ctx.items.length === 1 &&
    ctx.items[0]!.variantId === settings?.variantId &&
    ctx.items[0]!.quantity === 1 &&
    Math.abs((sale?.total ?? NaN) - expected) < 0.005;
  if (!matches) throw new Error(t("bakery.orders.errors.saleMismatch"));
  if (data.outcome === "delivered") await consumeOrderIngredients(ctx.db, order, ctx.saleId, ctx.userId);
  await ctx.db
    .update(schema.bakeryOrders)
    .set({
      status: data.outcome === "delivered" ? "delivered" : "cancelled",
      depositOutcome: data.outcome === "kept" ? "kept" : null,
      cancelReason: data.outcome === "kept" ? (data.reason ?? null) : null,
      saleId: ctx.saleId,
      closedBy: ctx.userId,
      closedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(eq(schema.bakeryOrders.id, order.id))
    .run();
});

// Au bilan, l'acompte d'une commande pas encore remise (ni annulée) à la date est dû au client. Lu dans les paiements :
// un acompte ajouté après la date ne compte pas à cette date.
registerBalanceLiability(BAKERY_MODULE_ID, async ({ db, utcTo }) => {
  const row = await db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.payments.amount}), 0)` })
    .from(schema.payments)
    .innerJoin(schema.bakeryOrders, eq(schema.bakeryOrders.id, schema.payments.referenceId))
    .where(
      and(
        eq(schema.payments.referenceType, BAKERY_DEPOSIT_KIND),
        lte(schema.payments.createdAt, utcTo),
        or(isNull(schema.bakeryOrders.closedAt), gt(schema.bakeryOrders.closedAt, utcTo)),
      ),
    )
    .get();
  const amount = roundMoney(Number(row?.amount ?? 0));
  return amount === 0 ? null : { label: t("bakery.orders.balanceLiability"), amount };
});

async function depositPayments(db: Database, utcFrom: string, utcTo: string, storeId?: number) {
  const conditions = [
    inArray(schema.payments.referenceType, [BAKERY_DEPOSIT_KIND, BAKERY_DEPOSIT_REFUND_KIND]),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  const orders = await inChunks([...new Set(payments.map((p) => p.referenceId))], (ids) =>
    db.select().from(schema.bakeryOrders).where(inArray(schema.bakeryOrders.id, ids)),
  );
  const byId = new Map(orders.map((o) => [o.id, o] as const));
  return payments.map((p) => ({ payment: p, order: byId.get(p.referenceId), refund: p.referenceType === BAKERY_DEPOSIT_REFUND_KIND }));
}

registerTreasuryEntries(BAKERY_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) =>
  (await depositPayments(db, utcFrom, utcTo, storeId)).map(({ payment, order, refund }) => ({
    at: payment.createdAt,
    piece: order?.number ?? String(payment.referenceId),
    label: t(refund ? "bakery.orders.journal.refund" : "bakery.orders.journal.deposit", { customer: order?.customerName ?? "" }),
    method: payment.method,
    amount: refund ? -payment.amount : payment.amount,
  })),
);

// Dossier comptable : une feuille des mouvements d'acomptes (ceux imputés ou conservés expliquent la part des ventes
// qui n'apparaît pas dans les encaissements de la vente).
registerAccountantSection(BAKERY_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const payments = await depositPayments(db, utcFrom, utcTo, storeId);
  const closedConditions = [gte(schema.bakeryOrders.closedAt, utcFrom), lte(schema.bakeryOrders.closedAt, utcTo), gt(schema.bakeryOrders.deposit, 0)];
  if (storeId) closedConditions.push(eq(schema.bakeryOrders.storeId, storeId));
  const closed = await db.select().from(schema.bakeryOrders).where(and(...closedConditions));
  if (payments.length === 0 && closed.length === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  const operation = (key: string) => t(`bakery.orders.export.${key}`);
  const rows = [
    ...payments.map(({ payment, order, refund }) => ({
      at: payment.createdAt,
      order,
      operation: operation(refund ? "refunded" : "received"),
      amount: payment.amount,
    })),
    // Acomptes sortis de la dette sans mouvement d'argent : imputés sur la vente à la remise, ou conservés.
    ...closed
      .filter((o) => o.saleId != null)
      .map((o) => ({ at: o.closedAt!, order: o, operation: operation(o.status === "delivered" ? "applied" : "kept"), amount: o.deposit })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const total = (refunded: boolean) => roundMoney(payments.filter((p) => p.refund === refunded).reduce((sum, p) => sum + p.payment.amount, 0));
  return {
    summary: [
      { label: t("bakery.orders.export.totalReceived"), amount: total(false) },
      { label: t("bakery.orders.export.totalRefunded"), amount: total(true) },
    ],
    sheets: [
      {
        name: t("bakery.orders.export.sheet"),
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

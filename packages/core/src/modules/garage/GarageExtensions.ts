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
import { registerIngredientSource, registerSaleExtension, registerSalePrepayment, registerStockExemption } from "../../services/saleExtensions";

// Tout ce que le garage déclare au cœur (voir GarageService).

export const GARAGE_MODULE_ID = "garage";
export const GARAGE_DEPOSIT_KIND = "garage_order_deposit";
export const GARAGE_DEPOSIT_REFUND_KIND = "garage_order_refund";

export interface GarageSaleData {
  orderId: number;
  outcome: "invoiced" | "kept";
  /** Remise accordée à la facturation. */
  discount?: number;
}

// L'acompte entre en caisse sans être du chiffre d'affaires ; le rendre le fait sortir.
registerPaymentKind({ referenceType: GARAGE_DEPOSIT_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: GARAGE_DEPOSIT_REFUND_KIND, drawer: -1, cashFlow: "out" });

async function laborVariantId(db: Database): Promise<number | null> {
  const row = await db.select({ variantId: schema.businessSettings.garageLaborVariantId }).from(schema.businessSettings).get();
  return row?.variantId ?? null;
}

// L'article « prestation atelier » n'a pas de stock et n'a pas sa place dans la grille de la caisse.
registerStockExemption(GARAGE_MODULE_ID, async (db, variantIds) => {
  const id = await laborVariantId(db);
  return id != null && variantIds.includes(id) ? [id] : [];
});
registerIngredientSource(GARAGE_MODULE_ID, async (db) => {
  const id = await laborVariantId(db);
  return id != null ? [id] : [];
});

const isOpen = (status: string) => status !== "invoiced" && status !== "cancelled";

async function openOrder(db: Database, orderId: number) {
  const order = await db.select().from(schema.garageOrders).where(eq(schema.garageOrders.id, orderId)).get();
  if (!order || !isOpen(order.status)) throw new Error(t("garage.errors.orderClosed"));
  return order;
}

registerSalePrepayment(GARAGE_MODULE_ID, {
  collect: async (db, data) => (await openOrder(db, (data as GarageSaleData).orderId)).deposit,
  paidFor: async (db, saleId) => {
    const order = await db.select({ deposit: schema.garageOrders.deposit }).from(schema.garageOrders).where(eq(schema.garageOrders.saleId, saleId)).get();
    return order?.deposit ?? 0;
  },
});

// Quantités par article ET par provenance (réserve ou surface) : la vente doit sortir de là où l'ordre le dit.
const quantities = (items: { variantId: number; quantity: number; locationId?: number; fromReserve?: boolean }[]) => {
  const map = new Map<string, number>();
  for (const item of items) {
    const key = `${item.variantId}:${item.fromReserve || item.locationId != null ? "reserve" : "surface"}`;
    map.set(key, (map.get(key) ?? 0) + item.quantity);
  }
  return JSON.stringify([...map].sort(([a], [b]) => a.localeCompare(b)));
};

// Dans la transaction de la vente : l'ordre est relu, la vente doit correspondre à ses lignes, puis il est clos. Un
// ordre déjà facturé est refusé ici : les pièces ne sortent du stock qu'une fois.
registerSaleExtension(GARAGE_MODULE_ID, async (ctx) => {
  const data = ctx.data as GarageSaleData;
  const order = await openOrder(ctx.db, data.orderId);
  const sale = await ctx.db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, ctx.saleId)).get();
  const labor = await laborVariantId(ctx.db);
  let expectedItems: { variantId: number; quantity: number; fromReserve?: boolean }[];
  let expectedTotal: number;
  if (data.outcome === "kept") {
    expectedItems = [{ variantId: labor!, quantity: 1 }];
    expectedTotal = order.deposit;
  } else {
    if (order.status === "quote") throw new Error(t("garage.errors.quoteNotAccepted"));
    const lines = await ctx.db.select().from(schema.garageOrderLines).where(eq(schema.garageOrderLines.orderId, order.id));
    expectedItems = lines.map((l) => ({ variantId: l.variantId ?? labor!, quantity: l.quantity, fromReserve: l.fromReserve }));
    expectedTotal = roundMoney(lines.reduce((sum, l) => sum + roundMoney(l.quantity * l.unitPrice), 0) - (data.discount ?? 0));
    // La remise ne descend jamais sous l'acompte déjà encaissé.
    if (expectedTotal < order.deposit) throw new Error(t("garage.errors.discountBelowDeposit"));
  }
  const matches =
    ctx.storeId === order.storeId &&
    quantities(ctx.items) === quantities(expectedItems) &&
    Math.abs((sale?.total ?? NaN) - expectedTotal) < 0.005;
  if (!matches) throw new Error(t("garage.errors.saleMismatch"));
  await ctx.db
    .update(schema.garageOrders)
    .set({
      status: data.outcome === "kept" ? "cancelled" : "invoiced",
      depositOutcome: data.outcome === "kept" ? "kept" : null,
      saleId: ctx.saleId,
      closedBy: ctx.userId,
      closedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(eq(schema.garageOrders.id, order.id))
    .run();
});

// Au bilan, les acomptes reçus à la date sur des ordres pas encore facturés (ni annulés) sont dus aux clients.
registerBalanceLiability(GARAGE_MODULE_ID, async ({ db, utcTo }) => {
  const row = await db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.payments.amount}), 0)` })
    .from(schema.payments)
    .innerJoin(schema.garageOrders, eq(schema.garageOrders.id, schema.payments.referenceId))
    .where(
      and(
        eq(schema.payments.referenceType, GARAGE_DEPOSIT_KIND),
        lte(schema.payments.createdAt, utcTo),
        or(isNull(schema.garageOrders.closedAt), gt(schema.garageOrders.closedAt, utcTo)),
      ),
    )
    .get();
  const amount = roundMoney(Number(row?.amount ?? 0));
  return amount === 0 ? null : { label: t("garage.balanceLiability"), amount };
});

async function depositPayments(db: Database, utcFrom: string, utcTo: string, storeId?: number) {
  const conditions = [
    inArray(schema.payments.referenceType, [GARAGE_DEPOSIT_KIND, GARAGE_DEPOSIT_REFUND_KIND]),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  const orders = await inChunks([...new Set(payments.map((p) => p.referenceId))], (ids) =>
    db.select().from(schema.garageOrders).where(inArray(schema.garageOrders.id, ids)),
  );
  const byId = new Map(orders.map((o) => [o.id, o] as const));
  return payments.map((p) => ({ payment: p, order: byId.get(p.referenceId), refund: p.referenceType === GARAGE_DEPOSIT_REFUND_KIND }));
}

registerTreasuryEntries(GARAGE_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) =>
  (await depositPayments(db, utcFrom, utcTo, storeId)).map(({ payment, order, refund }) => ({
    at: payment.createdAt,
    piece: order?.number ?? String(payment.referenceId),
    label: t(refund ? "garage.journal.refund" : "garage.journal.deposit", { customer: order?.customerName ?? "" }),
    method: payment.method,
    amount: refund ? -payment.amount : payment.amount,
  })),
);

// Dossier comptable : une feuille des mouvements d'acomptes, avec ceux soldés sans argent (imputés ou conservés).
registerAccountantSection(GARAGE_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const payments = await depositPayments(db, utcFrom, utcTo, storeId);
  const closedConditions = [gte(schema.garageOrders.closedAt, utcFrom), lte(schema.garageOrders.closedAt, utcTo), gt(schema.garageOrders.deposit, 0)];
  if (storeId) closedConditions.push(eq(schema.garageOrders.storeId, storeId));
  const closed = await db.select().from(schema.garageOrders).where(and(...closedConditions));
  if (payments.length === 0 && closed.length === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  const operation = (key: string) => t(`garage.export.${key}`);
  const rows = [
    ...payments.map(({ payment, order, refund }) => ({ at: payment.createdAt, order, operation: operation(refund ? "refunded" : "received"), amount: payment.amount })),
    ...closed
      .filter((o) => o.saleId != null)
      .map((o) => ({ at: o.closedAt!, order: o, operation: operation(o.status === "invoiced" ? "applied" : "kept"), amount: o.deposit })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const total = (refunded: boolean) => roundMoney(payments.filter((p) => p.refund === refunded).reduce((sum, p) => sum + p.payment.amount, 0));
  return {
    summary: [
      { label: t("garage.export.totalReceived"), amount: total(false) },
      { label: t("garage.export.totalRefunded"), amount: total(true) },
    ],
    sheets: [
      {
        name: t("garage.export.sheet"),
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

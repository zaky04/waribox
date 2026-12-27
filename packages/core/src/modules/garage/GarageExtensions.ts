import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { inChunks } from "../../domain/periodReads";
import { localDateTime } from "../../services/AccountantExportService";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { registerTreasuryEntries } from "../../services/journalExtensions";
import { registerReceiptExtras } from "../../services/receiptExtensions";
import { registerIngredientSource, registerSaleExtension, registerSaleHook, registerSalePrepayment, registerStockExemption } from "../../services/saleExtensions";
import { consumeStockFefo, ensureLocationsForStore, getStockLevels } from "../../services/StockService";
import { getStaffOfStore, recordCommission } from "../salon/SalonCommissions";

// Tout ce que le garage déclare au cœur (voir GarageService).

export const GARAGE_MODULE_ID = "garage";
export const GARAGE_DEPOSIT_KIND = "garage_order_deposit";
export const GARAGE_DEPOSIT_REFUND_KIND = "garage_order_refund";

export interface GarageSaleData {
  orderId: number;
  outcome: "invoiced" | "kept";
  /** Remise accordée à la facturation. */
  discount?: number;
  mechanicId?: number | null;
  warrantyMonths?: number;
  warrantyKm?: number | null;
  /** Annulation avec acompte conservé. */
  cancellation?: CancellationData;
}

export interface UsedPart {
  lineId: number;
  quantity: number;
}

export interface CancellationData {
  reason: string;
  /** Pièces déjà posées : elles sortent du stock en perte. */
  usedParts: UsedPart[];
}

/** Motif de perte des pièces posées sur un ordre annulé. */
export const GARAGE_LOSS_REASON = "repair_abandoned";

/** Le travail a commencé, ou le devis est accepté : ses pièces sont retenues. */
const holdsParts = or(inArray(schema.garageOrders.status, ["accepted", "in_progress", "done"]), and(eq(schema.garageOrders.status, "quote"), isNotNull(schema.garageOrders.startedAt)));

/** Pièces retenues par les ordres ouverts d'une boutique, et les ordres concernés (voir le crochet de vente). */
export async function getReservedParts(db: Database, storeId: number) {
  return db
    .select({
      orderId: schema.garageOrders.id,
      number: schema.garageOrders.number,
      startedAt: schema.garageOrders.startedAt,
      variantId: schema.garageOrderLines.variantId,
      quantity: schema.garageOrderLines.quantity,
      fromReserve: schema.garageOrderLines.fromReserve,
    })
    .from(schema.garageOrders)
    .innerJoin(schema.garageOrderLines, eq(schema.garageOrderLines.orderId, schema.garageOrders.id))
    .where(and(eq(schema.garageOrders.storeId, storeId), isNotNull(schema.garageOrderLines.variantId), holdsParts));
}

/** Quantités retenues par article à un emplacement (surface de vente ou réserve), pour le comptage et la saisie. */
export async function getReservedPartQuantities(db: Database, storeId: number, fromReserve: boolean, exceptOrderId?: number): Promise<Map<number, number>> {
  const map = new Map<number, number>();
  for (const row of await getReservedParts(db, storeId)) {
    if (row.fromReserve !== fromReserve || row.orderId === exceptOrderId) continue;
    map.set(row.variantId!, (map.get(row.variantId!) ?? 0) + row.quantity);
  }
  return map;
}

async function partName(db: Database, variantId: number): Promise<string> {
  const row = await db
    .select({ name: schema.products.name })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.productVariants.id, variantId))
    .get();
  return row?.name ?? "";
}

/** Sort en perte les pièces déjà posées d'un ordre qu'on annule. Dans la transaction de l'appelant, tout ou rien. */
export async function writeOffUsedParts(db: Database, order: { id: number; storeId: number; number: string }, usedParts: UsedPart[], userId: number) {
  const locations = await ensureLocationsForStore(db, order.storeId);
  const lines = await db.select().from(schema.garageOrderLines).where(eq(schema.garageOrderLines.orderId, order.id));
  const written: [number, number][] = [];
  const seen = new Set<number>();
  for (const used of usedParts) {
    const line = lines.find((l) => l.id === used.lineId);
    if (!line || line.variantId == null || seen.has(used.lineId) || !(used.quantity >= 0) || used.quantity > line.quantity + 1e-9) {
      throw new Error(t("garage.errors.usedPartsInvalid"));
    }
    seen.add(used.lineId);
    if (used.quantity === 0) continue;
    const locationId = line.fromReserve ? locations.reserve : locations.surface_vente;
    const available = (await getStockLevels(db, order.storeId))
      .filter((l) => l.variantId === line.variantId && l.locationId === locationId)
      .reduce((sum, l) => sum + l.quantity, 0);
    if (available < used.quantity - 1e-9) throw new Error(t("garage.errors.usedPartMissing", { name: line.label, available }));
    await consumeStockFefo(db, {
      variantId: line.variantId,
      locationId,
      quantity: used.quantity,
      movementType: "loss",
      referenceType: GARAGE_LOSS_REASON,
      note: order.number,
      userId,
      includeExpired: true,
    });
    written.push([line.variantId, used.quantity]);
  }
  return written;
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

// Les pièces d'un ordre accepté ou commencé ne se vendent pas ailleurs. Pour la facture d'un ordre, seuls les ordres
// commencés avant lui comptent (sinon deux ordres qui visent la même pièce se bloqueraient l'un l'autre).
registerSaleHook(GARAGE_MODULE_ID, async (ctx) => {
  const data = ctx.data as GarageSaleData | undefined;
  if (data?.outcome === "kept") return;
  let held = await getReservedParts(ctx.db, ctx.storeId);
  if (data) {
    const own = await ctx.db.select().from(schema.garageOrders).where(eq(schema.garageOrders.id, data.orderId)).get();
    const rank = (startedAt: string | null | undefined, id: number) => `${startedAt ?? "9999"}|${String(id).padStart(10, "0")}`;
    held = held.filter((r) => r.orderId !== data.orderId && rank(r.startedAt, r.orderId) < rank(own?.startedAt, data.orderId));
  }
  if (held.length === 0) return;
  const locations = await ensureLocationsForStore(ctx.db, ctx.storeId);
  const levels = await getStockLevels(ctx.db, ctx.storeId);
  for (const item of ctx.items) {
    const fromReserve = item.locationId === locations.reserve;
    const same = held.filter((r) => r.variantId === item.variantId && r.fromReserve === fromReserve);
    if (same.length === 0) continue;
    const locationId = fromReserve ? locations.reserve : locations.surface_vente;
    const left = levels.filter((l) => l.variantId === item.variantId && l.locationId === locationId).reduce((sum, l) => sum + l.quantity, 0);
    const reserved = same.reduce((sum, r) => sum + r.quantity, 0);
    if (left < reserved - 1e-9) {
      const orders = [...new Set(same.map((r) => r.number))].join(", ");
      throw new Error(t("garage.errors.partsReserved", { name: await partName(ctx.db, item.variantId), quantity: reserved, orders }));
    }
  }
});

/** Jour local `day` + `months` mois, ramené à la fin du mois s'il n'existe pas (31 janvier + 1 = 28 février). */
export function addMonths(day: string, months: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
}

/** Mention de garantie d'un ordre facturé, pour son ticket. */
export function warrantyNote(order: { warrantyUntil: string | null; warrantyKm: number | null; mileage: number | null; number: string }): string | null {
  if (!order.warrantyUntil) return null;
  const date = order.warrantyUntil.split("-").reverse().join("/");
  const km = order.warrantyKm != null && order.mileage != null ? order.mileage + order.warrantyKm : null;
  return km == null ? t("garage.receipt.warranty", { date, number: order.number }) : t("garage.receipt.warrantyKm", { date, km, number: order.number });
}

registerReceiptExtras(GARAGE_MODULE_ID, async (db, saleId) => {
  const order = await db.select().from(schema.garageOrders).where(eq(schema.garageOrders.saleId, saleId)).get();
  const note = order && order.status === "invoiced" ? warrantyNote(order) : null;
  return note ? { notes: [note] } : {};
});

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
  const invoiced = data.outcome === "invoiced";
  const mechanicId = invoiced ? (data.mechanicId === undefined ? order.mechanicId : data.mechanicId) : order.mechanicId;
  const months = invoiced ? (data.warrantyMonths ?? 0) : 0;
  if (invoiced && mechanicId != null) {
    // Commission sur la main-d'œuvre seulement (les pièces n'en donnent pas).
    const staff = await getStaffOfStore(ctx.db, mechanicId, ctx.storeId);
    const sold = (await ctx.db.select().from(schema.sales).where(eq(schema.sales.id, ctx.saleId)).get())!;
    const saleLines = await ctx.db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, ctx.saleId)).orderBy(asc(schema.saleItems.id));
    for (const item of saleLines.filter((l) => l.variantId === labor)) await recordCommission(ctx.db, { sale: sold, item, shares: [{ staff, share: 1 }] });
  }
  if (!invoiced && data.cancellation) await writeOffUsedParts(ctx.db, order, data.cancellation.usedParts, ctx.userId);
  await ctx.db
    .update(schema.garageOrders)
    .set({
      mechanicId,
      cancelReason: data.cancellation?.reason ?? null,
      warrantyMonths: months,
      warrantyKm: months > 0 ? (data.warrantyKm ?? null) : null,
      warrantyUntil: months > 0 ? addMonths(todayISO(), months) : null,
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

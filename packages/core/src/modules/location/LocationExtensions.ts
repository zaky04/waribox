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
import { registerReceiptExtras } from "../../services/receiptExtensions";
import {
  registerIngredientSource,
  registerSaleExtension,
  registerSaleHook,
  registerSalePrepayment,
  registerStockExemption,
} from "../../services/saleExtensions";

// Tout ce que la location de matériel déclare au cœur (voir LocationService).
//
// Argent : l'avance (à la réservation) et la caution (au départ) ne sont PAS du chiffre d'affaires. La location est
// vendue au départ (l'avance y est imputée) ; pénalité et casse sont vendues au retour (la caution y est imputée).

export const LOCATION_MODULE_ID = "location";
export const LOCATION_ADVANCE_KIND = "location_advance";
export const LOCATION_ADVANCE_REFUND_KIND = "location_advance_refund";
export const LOCATION_CAUTION_KIND = "location_caution";
export const LOCATION_CAUTION_REFUND_KIND = "location_caution_refund";
export const LOCATION_PAYMENT_KINDS = [LOCATION_ADVANCE_KIND, LOCATION_ADVANCE_REFUND_KIND, LOCATION_CAUTION_KIND, LOCATION_CAUTION_REFUND_KIND];

export type LocationPaymentMethod = "cash" | "card" | "mobile_money";

export type LocationSaleData =
  /** Départ : la location est vendue, la caution encaissée. */
  | { bookingId: number; kind: "rental"; caution: number; cautionMethod: LocationPaymentMethod }
  /** Retour : pénalité et casse ; la caution les couvre d'abord, le reste de caution est rendu. */
  | { bookingId: number; kind: "charges"; penalty: number; damages: number; refundMethod: LocationPaymentMethod }
  /** Annulation : avance conservée. */
  | { bookingId: number; kind: "kept" };

registerPaymentKind({ referenceType: LOCATION_ADVANCE_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: LOCATION_ADVANCE_REFUND_KIND, drawer: -1, cashFlow: "out" });
registerPaymentKind({ referenceType: LOCATION_CAUTION_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: LOCATION_CAUTION_REFUND_KIND, drawer: -1, cashFlow: "out" });

export async function getServiceVariants(db: Database): Promise<number[]> {
  const row = await db
    .select({
      rental: schema.businessSettings.locationRentalVariantId,
      penalty: schema.businessSettings.locationPenaltyVariantId,
      damage: schema.businessSettings.locationDamageVariantId,
      delivery: schema.businessSettings.locationDeliveryVariantId,
      setup: schema.businessSettings.locationSetupVariantId,
    })
    .from(schema.businessSettings)
    .get();
  return [row?.rental, row?.penalty, row?.damage, row?.delivery, row?.setup].filter((id): id is number => id != null);
}

registerStockExemption(LOCATION_MODULE_ID, async (db, variantIds) => (await getServiceVariants(db)).filter((id) => variantIds.includes(id)));

// Sans prix de vente, ni les articles internes ni le matériel de location n'ont leur place dans la grille de la caisse.
registerIngredientSource(LOCATION_MODULE_ID, async (db) => {
  const items = await db.select({ variantId: schema.locationItems.variantId }).from(schema.locationItems);
  return [...(await getServiceVariants(db)), ...items.map((i) => i.variantId)];
});

/** Quantité de chaque variante actuellement dehors (partie, pas encore revenue ni déclarée perdue). */
export async function getOutQuantities(db: Database, storeId: number): Promise<Map<number, number>> {
  const lines = await db
    .select({ id: schema.locationBookingLines.id, variantId: schema.locationBookingLines.variantId, quantity: schema.locationBookingLines.quantity })
    .from(schema.locationBookingLines)
    .innerJoin(schema.locationBookings, eq(schema.locationBookings.id, schema.locationBookingLines.bookingId))
    .where(and(eq(schema.locationBookings.storeId, storeId), eq(schema.locationBookings.status, "out")));
  const returns = await inChunks(
    lines.map((l) => l.id),
    (ids) => db.select().from(schema.locationReturns).where(inArray(schema.locationReturns.lineId, ids)),
  );
  const out = new Map<number, number>();
  for (const line of lines) {
    const back = returns.filter((r) => r.lineId === line.id).reduce((n, r) => n + r.good + r.broken + r.missing + r.repair, 0);
    const still = line.quantity - back;
    if (still > 1e-9) out.set(line.variantId, (out.get(line.variantId) ?? 0) + still);
  }
  return out;
}

/** Matériel parti en réparation et pas encore sorti d'atelier, par retour (le plus ancien d'abord). */
export async function getOpenRepairs(db: Database, storeId: number) {
  const returns = await db
    .select({
      returnId: schema.locationReturns.id,
      variantId: schema.locationBookingLines.variantId,
      bookingId: schema.locationBookings.id,
      number: schema.locationBookings.number,
      customerName: schema.locationBookings.customerName,
      at: schema.locationReturns.createdAt,
      sent: schema.locationReturns.repair,
    })
    .from(schema.locationReturns)
    .innerJoin(schema.locationBookingLines, eq(schema.locationBookingLines.id, schema.locationReturns.lineId))
    .innerJoin(schema.locationBookings, eq(schema.locationBookings.id, schema.locationReturns.bookingId))
    .where(and(eq(schema.locationBookings.storeId, storeId), gt(schema.locationReturns.repair, 0)))
    .orderBy(asc(schema.locationReturns.id));
  const outcomes = await inChunks(
    returns.map((r) => r.returnId),
    (ids) => db.select().from(schema.locationRepairOutcomes).where(inArray(schema.locationRepairOutcomes.returnId, ids)),
  );
  return returns.flatMap((r) => {
    const done = outcomes.filter((o) => o.returnId === r.returnId).reduce((n, o) => n + o.repaired + o.scrapped, 0);
    const quantity = r.sent - done;
    return quantity > 1e-9 ? [{ ...r, quantity }] : [];
  });
}

export async function getInRepairQuantities(db: Database, storeId: number): Promise<Map<number, number>> {
  const map = new Map<number, number>();
  for (const r of await getOpenRepairs(db, storeId)) map.set(r.variantId, (map.get(r.variantId) ?? 0) + r.quantity);
  return map;
}

export async function getOwnedQuantities(db: Database, storeId: number, variantIds: number[]): Promise<Map<number, number>> {
  const rows = await inChunks(variantIds, (ids) =>
    db
      .select({ variantId: schema.stockMovements.variantId, quantity: sql<number>`COALESCE(SUM(${schema.stockMovements.quantityDelta}), 0)` })
      .from(schema.stockMovements)
      .innerJoin(schema.stockLocations, eq(schema.stockLocations.id, schema.stockMovements.locationId))
      .where(and(eq(schema.stockLocations.storeId, storeId), inArray(schema.stockMovements.variantId, ids)))
      .groupBy(schema.stockMovements.variantId),
  );
  return new Map(rows.map((r) => [r.variantId, Number(r.quantity)]));
}

// Un article loué peut aussi être vendu (vaisselle) : la vente ne doit pas emporter ce qui est chez un client.
registerSaleHook(LOCATION_MODULE_ID, async (ctx) => {
  const sold = [...new Set(ctx.items.map((i) => i.variantId))];
  const out = await getOutQuantities(ctx.db, ctx.storeId);
  const repair = await getInRepairQuantities(ctx.db, ctx.storeId);
  const concerned = sold.filter((id) => out.has(id) || repair.has(id));
  if (concerned.length === 0) return;
  const owned = await getOwnedQuantities(ctx.db, ctx.storeId, concerned);
  for (const id of concerned) {
    if ((owned.get(id) ?? 0) < (out.get(id) ?? 0) + (repair.get(id) ?? 0) - 1e-9) throw new Error(t("location.errors.soldWhileOut"));
  }
});

async function booking(db: Database, id: number) {
  const row = await db.select().from(schema.locationBookings).where(eq(schema.locationBookings.id, id)).get();
  if (!row) throw new Error(t("location.errors.wrongStatus"));
  return row;
}

// Argent déjà encaissé avant la vente : l'avance au départ (ou conservée), la caution au retour. Lu dans la
// transaction de la vente ; l'écran ne donne jamais le montant.
registerSalePrepayment(LOCATION_MODULE_ID, {
  collect: async (db, data, sale) => {
    const d = data as LocationSaleData;
    const row = await booking(db, d.bookingId);
    if (d.kind !== "charges") return row.advance;
    const total = roundMoney(sale.lines.reduce((n, l) => n + l.total, 0) - sale.discount);
    return Math.min(row.caution, total);
  },
  paidFor: async (db, saleId) => {
    const table = schema.locationBookings;
    const row = await db.select().from(table).where(or(eq(table.rentalSaleId, saleId), eq(table.chargesSaleId, saleId))).get();
    if (!row) return 0;
    return row.chargesSaleId === saleId ? row.cautionUsed : row.advance;
  },
});

// Dans la transaction de la vente : la réservation est relue, la vente doit lui correspondre, puis elle change d'état.
registerSaleExtension(LOCATION_MODULE_ID, async (ctx) => {
  const data = ctx.data as LocationSaleData;
  const row = await booking(ctx.db, data.bookingId);
  const sale = await ctx.db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, ctx.saleId)).get();
  const total = sale?.total ?? NaN;
  const expected = data.kind === "rental" ? row.rentalTotal : data.kind === "kept" ? row.advance : roundMoney(data.penalty + data.damages);
  const serviceVariants = await getServiceVariants(ctx.db);
  if (ctx.storeId !== row.storeId || !(Math.abs(total - expected) < 0.005) || ctx.items.some((i) => !serviceVariants.includes(i.variantId))) {
    throw new Error(t("location.errors.saleMismatch"));
  }
  const table = schema.locationBookings;
  const pay = (referenceType: string, method: LocationPaymentMethod, amount: number) =>
    ctx.db.insert(schema.payments).values({ referenceType, referenceId: row.id, method, amount, receivedBy: ctx.userId, storeId: row.storeId });

  if (data.kind === "rental") {
    if (row.status !== "reserved") throw new Error(t("location.errors.wrongStatus"));
    if (data.caution > 0) await pay(LOCATION_CAUTION_KIND, data.cautionMethod, data.caution);
    await ctx.db
      .update(table)
      .set({
        status: "out",
        rentalSaleId: ctx.saleId,
        caution: data.caution,
        cautionMethod: data.caution > 0 ? data.cautionMethod : null,
        departedAt: sql`CURRENT_TIMESTAMP`,
      })
      .where(eq(table.id, row.id))
      .run();
    return;
  }
  if (data.kind === "kept") {
    if (row.status !== "reserved") throw new Error(t("location.errors.wrongStatus"));
    await ctx.db
      .update(table)
      .set({ status: "cancelled", advanceOutcome: "kept", rentalSaleId: ctx.saleId, closedBy: ctx.userId, closedAt: sql`CURRENT_TIMESTAMP` })
      .where(eq(table.id, row.id))
      .run();
    return;
  }
  if (row.status !== "out") throw new Error(t("location.errors.wrongStatus"));
  const used = Math.min(row.caution, total);
  const back = roundMoney(row.caution - used);
  if (back > 0) await pay(LOCATION_CAUTION_REFUND_KIND, data.refundMethod, back);
  await ctx.db
    .update(table)
    .set({
      status: "closed",
      chargesSaleId: ctx.saleId,
      cautionUsed: used,
      penalty: data.penalty,
      damages: data.damages,
      closedBy: ctx.userId,
      closedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(eq(table.id, row.id))
    .run();
});

// Le ticket de la location dit ce qui est parti, pour quand, et la caution gardée (hors total).
registerReceiptExtras(LOCATION_MODULE_ID, async (db, saleId) => {
  const row = await db.select().from(schema.locationBookings).where(eq(schema.locationBookings.rentalSaleId, saleId)).get();
  if (!row || row.status === "cancelled") return {};
  const lines = await db
    .select({ quantity: schema.locationBookingLines.quantity, name: schema.products.name, variantId: schema.locationBookingLines.variantId })
    .from(schema.locationBookingLines)
    .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.locationBookingLines.variantId))
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.locationBookingLines.bookingId, row.id));
  return {
    notes: [
      t("location.receipt.period", { number: row.number, start: row.startDate, end: row.endDate }),
      ...lines.map((l) => t("location.receipt.line", { name: l.name, quantity: l.quantity })),
      ...(row.caution > 0 ? [t("location.receipt.caution", { amount: row.caution })] : []),
    ],
  };
});

// Au bilan : les avances des réservations pas encore parties et les cautions gardées sont dues aux clients.
registerBalanceLiability(LOCATION_MODULE_ID, async ({ db, utcTo }) => {
  const table = schema.locationBookings;
  const notYet = (column: typeof table.departedAt | typeof table.closedAt) => or(isNull(column), gt(column, utcTo));
  // D'après les paiements datés : une avance ajoutée ou rendue en partie plus tard ne change pas un bilan passé.
  const advances = await db
    .select({
      amount: sql<number>`COALESCE(SUM(CASE WHEN ${schema.payments.referenceType} = ${LOCATION_ADVANCE_KIND} THEN ${schema.payments.amount} ELSE -${schema.payments.amount} END), 0)`,
    })
    .from(schema.payments)
    .innerJoin(table, eq(table.id, schema.payments.referenceId))
    .where(
      and(
        inArray(schema.payments.referenceType, [LOCATION_ADVANCE_KIND, LOCATION_ADVANCE_REFUND_KIND]),
        lte(schema.payments.createdAt, utcTo),
        notYet(table.departedAt),
        notYet(table.closedAt),
      ),
    )
    .get();
  const cautions = await db
    .select({ amount: sql<number>`COALESCE(SUM(${table.caution}), 0)` })
    .from(table)
    .where(and(lte(table.departedAt, utcTo), notYet(table.closedAt)))
    .get();
  const amount = roundMoney(Number(advances?.amount ?? 0) + Number(cautions?.amount ?? 0));
  return amount === 0 ? null : { label: t("location.balanceLiability"), amount };
});

async function moneyMovements(db: Database, utcFrom: string, utcTo: string, storeId?: number) {
  const conditions = [
    inArray(schema.payments.referenceType, LOCATION_PAYMENT_KINDS),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  const bookings = await inChunks([...new Set(payments.map((p) => p.referenceId))], (ids) =>
    db.select().from(schema.locationBookings).where(inArray(schema.locationBookings.id, ids)),
  );
  const byId = new Map(bookings.map((b) => [b.id, b] as const));
  return payments.map((payment) => {
    const out = payment.referenceType === LOCATION_ADVANCE_REFUND_KIND || payment.referenceType === LOCATION_CAUTION_REFUND_KIND;
    return { payment, booking: byId.get(payment.referenceId), amount: out ? -payment.amount : payment.amount };
  });
}

registerTreasuryEntries(LOCATION_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) =>
  (await moneyMovements(db, utcFrom, utcTo, storeId)).map(({ payment, booking: b, amount }) => ({
    at: payment.createdAt,
    piece: b?.number ?? String(payment.referenceId),
    label: t(`location.journal.${payment.referenceType}`, { customer: b?.customerName ?? "" }),
    method: payment.method,
    amount,
  })),
);

registerAccountantSection(LOCATION_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const movements = await moneyMovements(db, utcFrom, utcTo, storeId);
  if (movements.length === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  const total = (kind: string) => roundMoney(movements.filter((m) => m.payment.referenceType === kind).reduce((n, m) => n + m.payment.amount, 0));
  return {
    summary: [
      { label: t("location.export.cautionReceived"), amount: total(LOCATION_CAUTION_KIND) },
      { label: t("location.export.cautionRefunded"), amount: total(LOCATION_CAUTION_REFUND_KIND) },
    ],
    sheets: [
      {
        name: t("location.export.sheet"),
        rows: movements.map((m) => ({
          [col("date")]: localDateTime(m.payment.createdAt),
          [col("number")]: m.booking?.number ?? "",
          [col("customer")]: m.booking?.customerName ?? "",
          [col("status")]: t(`location.export.${m.payment.referenceType}`),
          [col("amount")]: m.amount,
        })),
      },
    ],
  };
});

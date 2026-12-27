import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gt, gte, inArray, lte, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { inChunks } from "../../domain/periodReads";
import { localDateTime } from "../../services/AccountantExportService";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { registerTreasuryEntries } from "../../services/journalExtensions";
import { registerReceiptExtras } from "../../services/receiptExtensions";
import { getStockExemptVariants, registerIngredientSource, registerSaleExtension, registerSaleHook, registerSalePrepayment, registerStockExemption } from "../../services/saleExtensions";
import { ensureLocationsForStore, getStockLevels } from "../../services/StockService";
import { stayTotal, touristTaxTotal, type StayKind } from "./billing";

// Tout ce que l'auberge déclare au cœur (voir AubergeService).

export const AUBERGE_MODULE_ID = "auberge";
export const AUBERGE_DEPOSIT_KIND = "auberge_deposit";
export const AUBERGE_DEPOSIT_REFUND_KIND = "auberge_deposit_refund";

export const AUBERGE_BOOKING_DEPOSIT_KIND = "auberge_booking_deposit";
export const AUBERGE_BOOKING_REFUND_KIND = "auberge_booking_deposit_refund";

export interface AubergeSaleData {
  /** Le séjour encaissé ou annulé… */
  stayId?: number;
  /** … ou la réservation annulée dont l'avance est conservée. */
  bookingId?: number;
  outcome: "invoiced" | "kept";
  /** Supplément de départ tardif facturé (0 = aucun). */
  lateFee?: number;
  /** Nuits ou passages facturés. */
  units?: number;
  discount?: number;
}

// L'avance entre en caisse sans être du chiffre d'affaires ; la rendre la fait sortir.
registerPaymentKind({ referenceType: AUBERGE_DEPOSIT_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: AUBERGE_DEPOSIT_REFUND_KIND, drawer: -1, cashFlow: "out" });
registerPaymentKind({ referenceType: AUBERGE_BOOKING_DEPOSIT_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: AUBERGE_BOOKING_REFUND_KIND, drawer: -1, cashFlow: "out" });

/** Articles internes déjà créés : nuitée, passage, départ tardif, taxe de séjour. */
export async function getLodgingVariantIds(db: Database): Promise<number[]> {
  const row = await db
    .select({
      night: schema.businessSettings.aubergeNightVariantId,
      passage: schema.businessSettings.aubergePassageVariantId,
      late: schema.businessSettings.aubergeLateVariantId,
      tax: schema.businessSettings.aubergeTaxVariantId,
    })
    .from(schema.businessSettings)
    .get();
  return [row?.night, row?.passage, row?.late, row?.tax].filter((id): id is number => id != null);
}

// Une nuitée n'a pas de stock et n'a pas sa place dans la grille de la caisse.
registerStockExemption(AUBERGE_MODULE_ID, async (db, variantIds) => (await getLodgingVariantIds(db)).filter((id) => variantIds.includes(id)));
registerIngredientSource(AUBERGE_MODULE_ID, (db) => getLodgingVariantIds(db));

async function openStay(db: Database, stayId: number) {
  const stay = await db.select().from(schema.aubergeStays).where(eq(schema.aubergeStays.id, stayId)).get();
  if (!stay || stay.status !== "open") throw new Error(t("auberge.errors.stayClosed"));
  return stay;
}

/**
 * Quantités portées sur les notes ouvertes de la boutique, par variante : encore dans le stock (elles en sortent au
 * départ), mais déjà promises ou bues. `exceptStayId` : la note en cours d'encaissement.
 */
export async function getOpenNoteQuantities(db: Database, storeId: number, exceptStayId?: number): Promise<Map<number, number>> {
  const rows = await db
    .select({ stayId: schema.aubergeStays.id, variantId: schema.aubergeStayItems.variantId, quantity: schema.aubergeStayItems.quantity })
    .from(schema.aubergeStayItems)
    .innerJoin(schema.aubergeStays, eq(schema.aubergeStays.id, schema.aubergeStayItems.stayId))
    .where(and(eq(schema.aubergeStays.storeId, storeId), eq(schema.aubergeStays.status, "open")));
  const map = new Map<number, number>();
  for (const row of rows) if (row.stayId !== exceptStayId) map.set(row.variantId, (map.get(row.variantId) ?? 0) + row.quantity);
  return map;
}

// Aucune vente ne doit emporter ce qui est sur une note de chambre : le départ serait bloqué faute de stock. Le crochet
// s'exécute après les sorties de la vente, dans sa transaction.
registerSaleHook(AUBERGE_MODULE_ID, async (ctx) => {
  const held = await getOpenNoteQuantities(ctx.db, ctx.storeId, (ctx.data as AubergeSaleData | undefined)?.stayId);
  if (held.size === 0) return;
  const surface = (await ensureLocationsForStore(ctx.db, ctx.storeId)).surface_vente;
  const sold = [...new Set(ctx.items.filter((i) => (i.locationId ?? surface) === surface).map((i) => i.variantId))].filter((id) => held.has(id));
  if (sold.length === 0) return;
  const exempt = await getStockExemptVariants(ctx.db, sold);
  const levels = await getStockLevels(ctx.db, ctx.storeId);
  for (const id of sold) {
    if (exempt.has(id)) continue;
    const left = levels.filter((l) => l.variantId === id && l.locationId === surface).reduce((sum, l) => sum + l.quantity, 0);
    if (left < held.get(id)! - 1e-9) {
      const product = await ctx.db
        .select({ name: schema.products.name })
        .from(schema.productVariants)
        .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
        .where(eq(schema.productVariants.id, id))
        .get();
      throw new Error(t("auberge.errors.heldOnNotes", { name: product?.name ?? "", quantity: held.get(id) }));
    }
  }
});

async function bookedBooking(db: Database, bookingId: number) {
  const booking = await db.select().from(schema.aubergeBookings).where(eq(schema.aubergeBookings.id, bookingId)).get();
  if (!booking || booking.status !== "booked") throw new Error(t("auberge.errors.bookingClosed"));
  return booking;
}

registerSalePrepayment(AUBERGE_MODULE_ID, {
  collect: async (db, data) => {
    const { stayId, bookingId } = data as AubergeSaleData;
    return bookingId != null ? (await bookedBooking(db, bookingId)).deposit : (await openStay(db, stayId!)).deposit;
  },
  paidFor: async (db, saleId) => {
    const stay = await db.select({ deposit: schema.aubergeStays.deposit }).from(schema.aubergeStays).where(eq(schema.aubergeStays.saleId, saleId)).get();
    if (stay) return stay.deposit;
    const booking = await db.select({ deposit: schema.aubergeBookings.deposit }).from(schema.aubergeBookings).where(eq(schema.aubergeBookings.saleId, saleId)).get();
    return booking?.deposit ?? 0;
  },
});

const quantities = (items: { variantId: number; quantity: number }[]) => {
  const map = new Map<number, number>();
  for (const item of items) map.set(item.variantId, (map.get(item.variantId) ?? 0) + item.quantity);
  return JSON.stringify([...map].sort(([a], [b]) => a - b));
};

// Dans la transaction de la vente : la note est relue, la vente doit correspondre à ce qu'elle porte, puis elle est
// close et la chambre passe « à nettoyer ». Une note déjà encaissée est refusée ici.
registerSaleExtension(AUBERGE_MODULE_ID, async (ctx) => {
  const data = ctx.data as AubergeSaleData;
  const sale = await ctx.db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, ctx.saleId)).get();
  const settings = (await ctx.db.select().from(schema.businessSettings).get())!;
  const check = (expectedItems: { variantId: number; quantity: number }[], expectedTotal: number, storeId: number) => {
    const matches =
      ctx.storeId === storeId && quantities(ctx.items) === quantities(expectedItems) && Math.abs((sale?.total ?? NaN) - expectedTotal) < 0.005;
    if (!matches) throw new Error(t("auberge.errors.saleMismatch"));
  };
  const closing = { closedBy: ctx.userId, closedAt: sql`CURRENT_TIMESTAMP`, saleId: ctx.saleId };

  // Avance d'une réservation annulée, conservée.
  if (data.bookingId != null) {
    const booking = await bookedBooking(ctx.db, data.bookingId);
    check([{ variantId: settings.aubergeNightVariantId!, quantity: 1 }], booking.deposit, booking.storeId);
    await ctx.db
      .update(schema.aubergeBookings)
      .set({ ...closing, status: "cancelled", depositOutcome: "kept" })
      .where(eq(schema.aubergeBookings.id, booking.id))
      .run();
    return;
  }

  const stay = await openStay(ctx.db, data.stayId!);
  const lodgingId = (stay.kind === "passage" ? settings.aubergePassageVariantId : settings.aubergeNightVariantId)!;
  const kept = data.outcome === "kept";
  const units = data.units ?? 0;
  let lateFee = 0;
  if (kept) {
    check([{ variantId: lodgingId, quantity: 1 }], stay.deposit, stay.storeId);
  } else {
    const items = await ctx.db.select().from(schema.aubergeStayItems).where(eq(schema.aubergeStayItems.stayId, stay.id));
    const tax = touristTaxTotal(stay.kind as StayKind, stay.touristTax, stay.guests, units);
    lateFee = data.lateFee ?? 0;
    if (lateFee !== 0 && lateFee !== settings.aubergeLateFee) throw new Error(t("auberge.errors.saleMismatch"));
    const expectedItems = [
      { variantId: lodgingId, quantity: units },
      ...items,
      ...(tax > 0 ? [{ variantId: settings.aubergeTaxVariantId!, quantity: stay.guests * units }] : []),
      ...(lateFee > 0 ? [{ variantId: settings.aubergeLateVariantId!, quantity: 1 }] : []),
    ];
    const expectedTotal = roundMoney(stayTotal(units, stay.unitPrice, items) + tax + lateFee - (data.discount ?? 0));
    if (expectedTotal < stay.deposit) throw new Error(t("auberge.errors.totalBelowDeposit"));
    check(expectedItems, expectedTotal, stay.storeId);
  }
  await ctx.db
    .update(schema.aubergeStays)
    .set({ ...closing, status: kept ? "cancelled" : "done", depositOutcome: kept ? "kept" : null, billedUnits: kept ? null : units, lateFee })
    .where(eq(schema.aubergeStays.id, stay.id))
    .run();
  await ctx.db.update(schema.aubergeRooms).set({ needsCleaning: true }).where(eq(schema.aubergeRooms.id, stay.roomId)).run();
});

// Le ticket (même réimprimé) dit la chambre et les dates.
registerReceiptExtras(AUBERGE_MODULE_ID, async (db, saleId) => {
  const stay = await db.select().from(schema.aubergeStays).where(eq(schema.aubergeStays.saleId, saleId)).get();
  if (!stay || stay.status !== "done") return {};
  const room = await db.select({ name: schema.aubergeRooms.name }).from(schema.aubergeRooms).where(eq(schema.aubergeRooms.id, stay.roomId)).get();
  return {
    notes: [
      `${stay.number} · ${t("auberge.receipt.room", { room: room?.name ?? "" })}`,
      t("auberge.receipt.dates", { from: localDateTime(stay.checkInAt), to: localDateTime(stay.closedAt!) }),
    ],
  };
});

// Au bilan, les avances reçues à la date sont dues aux clients tant que le séjour n'est ni encaissé ni annulé. Celle d'une
// réservation suit la réservation puis, après l'arrivée, le séjour qu'elle est devenue.
registerBalanceLiability(AUBERGE_MODULE_ID, async ({ db, utcTo }) => {
  const stillDue = (closedAt: string | null | undefined) => !closedAt || closedAt > utcTo;
  const amounts = (await depositPayments(db, "", utcTo)).map(({ payment, stay, booking, refund }) =>
    stillDue(stay ? stay.closedAt : booking?.closedAt) ? (refund ? -payment.amount : payment.amount) : 0,
  );
  const amount = roundMoney(amounts.reduce((sum, a) => sum + a, 0));
  return amount === 0 ? null : { label: t("auberge.balanceLiability"), amount };
});

const STAY_KINDS = [AUBERGE_DEPOSIT_KIND, AUBERGE_DEPOSIT_REFUND_KIND];
const BOOKING_KINDS = [AUBERGE_BOOKING_DEPOSIT_KIND, AUBERGE_BOOKING_REFUND_KIND];

async function depositPayments(db: Database, utcFrom: string, utcTo: string, storeId?: number) {
  const conditions = [
    inArray(schema.payments.referenceType, [...STAY_KINDS, ...BOOKING_KINDS]),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  const ids = (kinds: string[]) => [...new Set(payments.filter((p) => kinds.includes(p.referenceType)).map((p) => p.referenceId))];
  const bookings = await inChunks(ids(BOOKING_KINDS), (chunk) => db.select().from(schema.aubergeBookings).where(inArray(schema.aubergeBookings.id, chunk)));
  const stayIds = [...new Set([...ids(STAY_KINDS), ...bookings.flatMap((b) => (b.stayId == null ? [] : [b.stayId]))])];
  const stays = await inChunks(stayIds, (chunk) => db.select().from(schema.aubergeStays).where(inArray(schema.aubergeStays.id, chunk)));
  return payments.map((p) => {
    const booking = BOOKING_KINDS.includes(p.referenceType) ? bookings.find((b) => b.id === p.referenceId) : undefined;
    const stay = stays.find((s) => s.id === (booking ? booking.stayId : STAY_KINDS.includes(p.referenceType) ? p.referenceId : null));
    const source = booking ?? stay;
    return {
      payment: p,
      stay,
      booking,
      number: source?.number ?? String(p.referenceId),
      guestName: source?.guestName ?? "",
      refund: p.referenceType === AUBERGE_DEPOSIT_REFUND_KIND || p.referenceType === AUBERGE_BOOKING_REFUND_KIND,
    };
  });
}

registerTreasuryEntries(AUBERGE_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) =>
  (await depositPayments(db, utcFrom, utcTo, storeId)).map(({ payment, number, guestName, refund }) => ({
    at: payment.createdAt,
    piece: number,
    label: t(refund ? "auberge.journal.refund" : "auberge.journal.deposit", { customer: guestName }),
    method: payment.method,
    amount: refund ? -payment.amount : payment.amount,
  })),
);

// Dossier comptable : les mouvements d'avances, avec celles soldées sans argent (imputées ou conservées), et la taxe de
// séjour facturée sur les départs de la période (à reverser ; les remboursements ne la diminuent pas).
registerAccountantSection(AUBERGE_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const payments = await depositPayments(db, utcFrom, utcTo, storeId);
  const closedIn = (table: typeof schema.aubergeStays | typeof schema.aubergeBookings) => {
    const conditions = [gte(table.closedAt, utcFrom), lte(table.closedAt, utcTo)];
    if (storeId) conditions.push(eq(table.storeId, storeId));
    return and(...conditions);
  };
  const stays = await db.select().from(schema.aubergeStays).where(closedIn(schema.aubergeStays));
  const keptBookings = (await db.select().from(schema.aubergeBookings).where(closedIn(schema.aubergeBookings))).filter((b) => b.saleId != null);
  const applied = stays.filter((s) => s.saleId != null && s.deposit > 0);
  const tax = roundMoney(
    stays.filter((s) => s.status === "done").reduce((sum, s) => sum + touristTaxTotal(s.kind as StayKind, s.touristTax, s.guests, s.billedUnits ?? 0), 0),
  );
  if (payments.length === 0 && applied.length === 0 && keptBookings.length === 0 && tax === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  const operation = (key: string) => t(`auberge.export.${key}`);
  const rows = [
    ...payments.map(({ payment, number, guestName, refund }) => ({ at: payment.createdAt, number, guestName, operation: operation(refund ? "refunded" : "received"), amount: payment.amount })),
    ...applied.map((s) => ({ at: s.closedAt!, number: s.number, guestName: s.guestName ?? "", operation: operation(s.status === "done" ? "applied" : "kept"), amount: s.deposit })),
    ...keptBookings.map((b) => ({ at: b.closedAt!, number: b.number, guestName: b.guestName, operation: operation("kept"), amount: b.deposit })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const total = (refunded: boolean) => roundMoney(payments.filter((p) => p.refund === refunded).reduce((sum, p) => sum + p.payment.amount, 0));
  return {
    summary: [
      { label: t("auberge.export.totalReceived"), amount: total(false) },
      { label: t("auberge.export.totalRefunded"), amount: total(true) },
      ...(tax > 0 ? [{ label: t("auberge.export.touristTax"), amount: tax }] : []),
    ],
    sheets: [
      {
        name: t("auberge.export.sheet"),
        rows: rows.map((r) => ({
          [col("date")]: localDateTime(r.at),
          [col("number")]: r.number,
          [col("customer")]: r.guestName,
          [col("status")]: r.operation,
          [col("amount")]: r.amount,
        })),
      },
    ],
  };
});

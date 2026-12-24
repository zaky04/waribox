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
import { getStockExemptVariants, registerIngredientSource, registerSaleExtension, registerSaleHook, registerSalePrepayment, registerStockExemption } from "../../services/saleExtensions";
import { ensureLocationsForStore, getStockLevels } from "../../services/StockService";
import { stayTotal } from "./billing";

// Tout ce que l'auberge déclare au cœur (voir AubergeService).

export const AUBERGE_MODULE_ID = "auberge";
export const AUBERGE_DEPOSIT_KIND = "auberge_deposit";
export const AUBERGE_DEPOSIT_REFUND_KIND = "auberge_deposit_refund";

export interface AubergeSaleData {
  stayId: number;
  outcome: "invoiced" | "kept";
  /** Nuits ou passages facturés. */
  units?: number;
  discount?: number;
}

// L'avance entre en caisse sans être du chiffre d'affaires ; la rendre la fait sortir.
registerPaymentKind({ referenceType: AUBERGE_DEPOSIT_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: AUBERGE_DEPOSIT_REFUND_KIND, drawer: -1, cashFlow: "out" });

/** Articles « Nuitée » et « Passage » déjà créés. */
export async function getLodgingVariantIds(db: Database): Promise<number[]> {
  const row = await db
    .select({ night: schema.businessSettings.aubergeNightVariantId, passage: schema.businessSettings.aubergePassageVariantId })
    .from(schema.businessSettings)
    .get();
  return [row?.night, row?.passage].filter((id): id is number => id != null);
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

registerSalePrepayment(AUBERGE_MODULE_ID, {
  collect: async (db, data) => (await openStay(db, (data as AubergeSaleData).stayId)).deposit,
  paidFor: async (db, saleId) => {
    const stay = await db.select({ deposit: schema.aubergeStays.deposit }).from(schema.aubergeStays).where(eq(schema.aubergeStays.saleId, saleId)).get();
    return stay?.deposit ?? 0;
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
  const stay = await openStay(ctx.db, data.stayId);
  const sale = await ctx.db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, ctx.saleId)).get();
  const lodging = await getLodgingVariantIds(ctx.db);
  const room = await ctx.db.select().from(schema.aubergeRooms).where(eq(schema.aubergeRooms.id, stay.roomId)).get();
  const settings = await ctx.db
    .select({ night: schema.businessSettings.aubergeNightVariantId, passage: schema.businessSettings.aubergePassageVariantId })
    .from(schema.businessSettings)
    .get();
  const lodgingId = (stay.kind === "passage" ? settings?.passage : settings?.night)!;
  let expectedItems: { variantId: number; quantity: number }[];
  let expectedTotal: number;
  if (data.outcome === "kept") {
    expectedItems = [{ variantId: lodgingId, quantity: 1 }];
    expectedTotal = stay.deposit;
  } else {
    const units = data.units ?? 0;
    const items = await ctx.db.select().from(schema.aubergeStayItems).where(eq(schema.aubergeStayItems.stayId, stay.id));
    expectedItems = [{ variantId: lodgingId, quantity: units }, ...items];
    expectedTotal = roundMoney(stayTotal(units, stay.unitPrice, items) - (data.discount ?? 0));
    if (expectedTotal < stay.deposit) throw new Error(t("auberge.errors.totalBelowDeposit"));
  }
  const matches =
    lodging.includes(lodgingId) &&
    ctx.storeId === stay.storeId &&
    quantities(ctx.items) === quantities(expectedItems) &&
    Math.abs((sale?.total ?? NaN) - expectedTotal) < 0.005;
  if (!matches) throw new Error(t("auberge.errors.saleMismatch"));
  const kept = data.outcome === "kept";
  await ctx.db
    .update(schema.aubergeStays)
    .set({
      status: kept ? "cancelled" : "done",
      depositOutcome: kept ? "kept" : null,
      billedUnits: kept ? null : data.units,
      saleId: ctx.saleId,
      closedBy: ctx.userId,
      closedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(eq(schema.aubergeStays.id, stay.id))
    .run();
  if (room) await ctx.db.update(schema.aubergeRooms).set({ needsCleaning: true }).where(eq(schema.aubergeRooms.id, room.id)).run();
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

// Au bilan, les avances reçues à la date sur des séjours pas encore encaissés (ni annulés) sont dues aux clients.
registerBalanceLiability(AUBERGE_MODULE_ID, async ({ db, utcTo }) => {
  const rows = await db
    .select({ type: schema.payments.referenceType, amount: schema.payments.amount })
    .from(schema.payments)
    .innerJoin(schema.aubergeStays, eq(schema.aubergeStays.id, schema.payments.referenceId))
    .where(
      and(
        inArray(schema.payments.referenceType, [AUBERGE_DEPOSIT_KIND, AUBERGE_DEPOSIT_REFUND_KIND]),
        lte(schema.payments.createdAt, utcTo),
        or(isNull(schema.aubergeStays.closedAt), gt(schema.aubergeStays.closedAt, utcTo)),
      ),
    );
  const amount = roundMoney(rows.reduce((sum, r) => sum + (r.type === AUBERGE_DEPOSIT_KIND ? r.amount : -r.amount), 0));
  return amount === 0 ? null : { label: t("auberge.balanceLiability"), amount };
});

async function depositPayments(db: Database, utcFrom: string, utcTo: string, storeId?: number) {
  const conditions = [
    inArray(schema.payments.referenceType, [AUBERGE_DEPOSIT_KIND, AUBERGE_DEPOSIT_REFUND_KIND]),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  const stays = await inChunks([...new Set(payments.map((p) => p.referenceId))], (ids) =>
    db.select().from(schema.aubergeStays).where(inArray(schema.aubergeStays.id, ids)),
  );
  const byId = new Map(stays.map((s) => [s.id, s] as const));
  return payments.map((p) => ({ payment: p, stay: byId.get(p.referenceId), refund: p.referenceType === AUBERGE_DEPOSIT_REFUND_KIND }));
}

registerTreasuryEntries(AUBERGE_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) =>
  (await depositPayments(db, utcFrom, utcTo, storeId)).map(({ payment, stay, refund }) => ({
    at: payment.createdAt,
    piece: stay?.number ?? String(payment.referenceId),
    label: t(refund ? "auberge.journal.refund" : "auberge.journal.deposit", { customer: stay?.guestName ?? "" }),
    method: payment.method,
    amount: refund ? -payment.amount : payment.amount,
  })),
);

// Dossier comptable : les mouvements d'avances, avec celles soldées sans argent (imputées ou conservées).
registerAccountantSection(AUBERGE_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const payments = await depositPayments(db, utcFrom, utcTo, storeId);
  const closedConditions = [gte(schema.aubergeStays.closedAt, utcFrom), lte(schema.aubergeStays.closedAt, utcTo), gt(schema.aubergeStays.deposit, 0)];
  if (storeId) closedConditions.push(eq(schema.aubergeStays.storeId, storeId));
  const closed = await db.select().from(schema.aubergeStays).where(and(...closedConditions));
  if (payments.length === 0 && closed.length === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  const operation = (key: string) => t(`auberge.export.${key}`);
  const rows = [
    ...payments.map(({ payment, stay, refund }) => ({ at: payment.createdAt, stay, operation: operation(refund ? "refunded" : "received"), amount: payment.amount })),
    ...closed
      .filter((s) => s.saleId != null)
      .map((s) => ({ at: s.closedAt!, stay: s, operation: operation(s.status === "done" ? "applied" : "kept"), amount: s.deposit })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const total = (refunded: boolean) => roundMoney(payments.filter((p) => p.refund === refunded).reduce((sum, p) => sum + p.payment.amount, 0));
  return {
    summary: [
      { label: t("auberge.export.totalReceived"), amount: total(false) },
      { label: t("auberge.export.totalRefunded"), amount: total(true) },
    ],
    sheets: [
      {
        name: t("auberge.export.sheet"),
        rows: rows.map((r) => ({
          [col("date")]: localDateTime(r.at),
          [col("number")]: r.stay?.number ?? "",
          [col("customer")]: r.stay?.guestName ?? "",
          [col("status")]: r.operation,
          [col("amount")]: r.amount,
        })),
      },
    ],
  };
});

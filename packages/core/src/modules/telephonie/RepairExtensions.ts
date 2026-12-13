import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gt, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { inChunks } from "../../domain/periodReads";
import { roundMoney } from "../../domain/money";
import { localDateTime } from "../../services/AccountantExportService";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { registerTreasuryEntries } from "../../services/journalExtensions";
import { consumeStockFefo, ensureLocationsForStore } from "../../services/StockService";
import { registerIngredientSource, registerSaleCostSource, registerSaleExtension, registerSalePrepayment, registerStockExemption } from "../../services/saleExtensions";

// Tout ce que l'atelier de réparation déclare au cœur (voir RepairService). Même principe que les commandes spéciales de
// la boulangerie : acompte hors chiffre d'affaires, vente du prix entier à la remise.

export const REPAIR_EXTENSION_ID = "telephonie-repair";
export const REPAIR_PARTS_MOVEMENT = "phone_repair";
export const REPAIR_DEPOSIT_KIND = "phone_repair_deposit";
export const REPAIR_DEPOSIT_REFUND_KIND = "phone_repair_refund";

export interface RepairSaleData {
  repairId: number;
  outcome: "delivered" | "kept";
}

registerPaymentKind({ referenceType: REPAIR_DEPOSIT_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: REPAIR_DEPOSIT_REFUND_KIND, drawer: -1, cashFlow: "out" });

async function repairVariant(db: Database): Promise<number | null> {
  const row = await db.select({ variantId: schema.businessSettings.telephonieRepairVariantId }).from(schema.businessSettings).get();
  return row?.variantId ?? null;
}

// L'article « réparation » n'a pas de stock, et n'a pas sa place dans la grille de la caisse (pas de prix catalogue).
registerStockExemption(REPAIR_EXTENSION_ID, async (db, variantIds) => {
  const variantId = await repairVariant(db);
  return variantId != null && variantIds.includes(variantId) ? [variantId] : [];
});
registerIngredientSource(REPAIR_EXTENSION_ID, async (db) => {
  const variantId = await repairVariant(db);
  return variantId != null ? [variantId] : [];
});

async function openRepair(db: Database, repairId: number) {
  const repair = await db.select().from(schema.telephonieRepairs).where(eq(schema.telephonieRepairs.id, repairId)).get();
  if (!repair || repair.status === "delivered" || repair.status === "cancelled") throw new Error(t("telephonie.errors.repairClosed"));
  return repair;
}

registerSalePrepayment(REPAIR_EXTENSION_ID, {
  collect: async (db, data) => (await openRepair(db, (data as RepairSaleData).repairId)).deposit,
  paidFor: async (db, saleId) => {
    const repair = await db.select({ deposit: schema.telephonieRepairs.deposit }).from(schema.telephonieRepairs).where(eq(schema.telephonieRepairs.saleId, saleId)).get();
    return repair?.deposit ?? 0;
  },
});

/**
 * Sort du stock les pièces d'une réparation : réserve d'abord, puis surface de vente (FEFO). Tout ou rien : une pièce
 * manquante refuse la remise (corriger le stock ou la liste). SANS transaction.
 */
export async function consumeRepairParts(
  db: Database,
  repair: { id: number; storeId: number; number: string },
  out: { movementType: "adjustment" | "loss"; referenceType: string; referenceId?: number; userId: number },
): Promise<number> {
  const parts = await db.select().from(schema.telephonieRepairParts).where(eq(schema.telephonieRepairParts.repairId, repair.id)).orderBy(asc(schema.telephonieRepairParts.id));
  if (parts.length === 0) return 0;
  const locations = await ensureLocationsForStore(db, repair.storeId);
  for (const part of parts) {
    let remaining = part.quantity;
    for (const locationId of [locations.reserve, locations.surface_vente]) {
      const row = await db
        .select({ total: sql<number>`COALESCE(SUM(${schema.stockMovements.quantityDelta}), 0)` })
        .from(schema.stockMovements)
        .where(and(eq(schema.stockMovements.variantId, part.variantId), eq(schema.stockMovements.locationId, locationId)))
        .get();
      const take = Math.min(remaining, Math.max(0, Number(row?.total ?? 0)));
      if (take <= 0) continue;
      await consumeStockFefo(db, { ...out, variantId: part.variantId, locationId, quantity: take, note: repair.number, includeExpired: true });
      remaining -= take;
    }
    if (remaining > 1e-9) {
      const product = await db
        .select({ name: schema.products.name })
        .from(schema.productVariants)
        .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
        .where(eq(schema.productVariants.id, part.variantId))
        .get();
      throw new Error(t("telephonie.errors.partMissing", { part: product?.name ?? "", missing: remaining }));
    }
  }
  return parts.length;
}

// Coût des pièces d'une réparation remise, rattaché à la vente de la réparation (marges et compte de résultat).
registerSaleCostSource(REPAIR_EXTENSION_ID, async (db, saleIds) => {
  const movements = await inChunks(saleIds, (ids) =>
    db.select().from(schema.stockMovements).where(and(eq(schema.stockMovements.referenceType, REPAIR_PARTS_MOVEMENT), inArray(schema.stockMovements.referenceId, ids))),
  );
  if (movements.length === 0) return [];
  const sold = (await repairVariant(db))!;
  const batches = await inChunks([...new Set(movements.map((m) => m.batchId).filter((id): id is number => id != null))], (ids) =>
    db.select().from(schema.stockBatches).where(inArray(schema.stockBatches.id, ids)),
  );
  const batchCost = new Map(batches.map((b) => [b.id, b.unitCost]));
  const prices = await inChunks([...new Set(movements.map((m) => m.variantId))], (ids) =>
    db
      .select({ variantId: schema.productVariants.id, price: schema.products.purchasePrice })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(inArray(schema.productVariants.id, ids)),
  );
  const priceOf = new Map(prices.map((p) => [p.variantId, p.price]));
  return movements.map((m) => ({
    saleId: m.referenceId!,
    variantId: sold,
    cost: -m.quantityDelta * ((m.batchId != null ? batchCost.get(m.batchId) : undefined) ?? priceOf.get(m.variantId) ?? 0),
  }));
});

// Dans la transaction de la vente : la réparation est relue, la vente doit lui correspondre, puis elle est close.
registerSaleExtension(REPAIR_EXTENSION_ID, async (ctx) => {
  const data = ctx.data as RepairSaleData;
  const repair = await openRepair(ctx.db, data.repairId);
  if (data.outcome === "delivered" && repair.status !== "ready") throw new Error(t("telephonie.errors.repairNotReady"));
  const sale = await ctx.db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, ctx.saleId)).get();
  const expected = data.outcome === "delivered" ? repair.quote : repair.deposit;
  const matches =
    ctx.storeId === repair.storeId &&
    ctx.items.length === 1 &&
    ctx.items[0]!.variantId === (await repairVariant(ctx.db)) &&
    ctx.items[0]!.quantity === 1 &&
    expected != null &&
    Math.abs((sale?.total ?? NaN) - expected) < 0.005;
  if (!matches) throw new Error(t("telephonie.errors.repairSaleMismatch"));
  // Les pièces quittent le stock avec l'appareil ; un acompte conservé après annulation n'en sort aucune.
  if (data.outcome === "delivered") {
    await consumeRepairParts(ctx.db, repair, { movementType: "adjustment", referenceType: REPAIR_PARTS_MOVEMENT, referenceId: ctx.saleId, userId: ctx.userId });
  }
  await ctx.db
    .update(schema.telephonieRepairs)
    .set({
      status: data.outcome === "delivered" ? "delivered" : "cancelled",
      depositOutcome: data.outcome === "kept" ? "kept" : null,
      saleId: ctx.saleId,
      closedBy: ctx.userId,
      closedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(eq(schema.telephonieRepairs.id, repair.id))
    .run();
});

// Au bilan, les acomptes reçus à la date pour des réparations pas encore remises (ni annulées) sont dus aux clients.
registerBalanceLiability(REPAIR_EXTENSION_ID, async ({ db, utcTo }) => {
  const row = await db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.payments.amount}), 0)` })
    .from(schema.payments)
    .innerJoin(schema.telephonieRepairs, eq(schema.telephonieRepairs.id, schema.payments.referenceId))
    .where(
      and(
        eq(schema.payments.referenceType, REPAIR_DEPOSIT_KIND),
        lte(schema.payments.createdAt, utcTo),
        or(isNull(schema.telephonieRepairs.closedAt), gt(schema.telephonieRepairs.closedAt, utcTo)),
      ),
    )
    .get();
  const amount = roundMoney(Number(row?.amount ?? 0));
  return amount === 0 ? null : { label: t("telephonie.repairs.balanceLiability"), amount };
});

async function depositPayments(db: Database, utcFrom: string, utcTo: string, storeId?: number) {
  const conditions = [
    inArray(schema.payments.referenceType, [REPAIR_DEPOSIT_KIND, REPAIR_DEPOSIT_REFUND_KIND]),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  const repairs = await inChunks([...new Set(payments.map((p) => p.referenceId))], (ids) =>
    db.select().from(schema.telephonieRepairs).where(inArray(schema.telephonieRepairs.id, ids)),
  );
  const byId = new Map(repairs.map((r) => [r.id, r] as const));
  return payments.map((p) => ({ payment: p, repair: byId.get(p.referenceId), refund: p.referenceType === REPAIR_DEPOSIT_REFUND_KIND }));
}

registerTreasuryEntries(REPAIR_EXTENSION_ID, async ({ db, utcFrom, utcTo, storeId }) =>
  (await depositPayments(db, utcFrom, utcTo, storeId)).map(({ payment, repair, refund }) => ({
    at: payment.createdAt,
    piece: repair?.number ?? String(payment.referenceId),
    label: t(refund ? "telephonie.repairs.journal.refund" : "telephonie.repairs.journal.deposit", { customer: repair?.customerName ?? "" }),
    method: payment.method,
    amount: refund ? -payment.amount : payment.amount,
  })),
);

// Dossier comptable : une feuille des mouvements d'acomptes, imputations et acomptes conservés compris.
registerAccountantSection(REPAIR_EXTENSION_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const payments = await depositPayments(db, utcFrom, utcTo, storeId);
  const closedConditions = [gte(schema.telephonieRepairs.closedAt, utcFrom), lte(schema.telephonieRepairs.closedAt, utcTo), gt(schema.telephonieRepairs.deposit, 0)];
  if (storeId) closedConditions.push(eq(schema.telephonieRepairs.storeId, storeId));
  const closed = await db.select().from(schema.telephonieRepairs).where(and(...closedConditions));
  if (payments.length === 0 && closed.length === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  const operation = (key: string) => t(`telephonie.repairs.export.${key}`);
  const rows = [
    ...payments.map(({ payment, repair, refund }) => ({
      at: payment.createdAt,
      repair,
      operation: operation(refund ? "refunded" : "received"),
      amount: payment.amount,
    })),
    // Acomptes sortis de la dette sans mouvement d'argent : imputés sur la vente à la remise, ou conservés.
    ...closed
      .filter((r) => r.saleId != null)
      .map((r) => ({ at: r.closedAt!, repair: r, operation: operation(r.status === "delivered" ? "applied" : "kept"), amount: r.deposit })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const total = (refunded: boolean) => roundMoney(payments.filter((p) => p.refund === refunded).reduce((sum, p) => sum + p.payment.amount, 0));
  return {
    summary: [
      { label: t("telephonie.repairs.export.totalReceived"), amount: total(false) },
      { label: t("telephonie.repairs.export.totalRefunded"), amount: total(true) },
    ],
    sheets: [
      {
        name: t("telephonie.repairs.export.sheet"),
        rows: rows.map((r) => ({
          [col("date")]: localDateTime(r.at),
          [col("number")]: r.repair?.number ?? "",
          [col("customer")]: r.repair?.customerName ?? "",
          [col("status")]: r.operation,
          [col("amount")]: r.amount,
        })),
      },
    ],
  };
});

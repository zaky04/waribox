import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, gt, inArray, isNull, lt } from "drizzle-orm";
import { daysUntilExpiry, todayISO } from "../../domain/expiry";
import { utcToLocalDay } from "../../domain/localDay";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { getDayMovementTotals } from "../../services/dayMovements";
import { registerIngredientSource } from "../../services/saleExtensions";
import {
  consumeStockFefo,
  createBatch,
  ensureLocationsForStore,
  getEffectiveBatchRemaining,
  getSellableQuantity,
  getStockLevels,
  listExpiringBatches,
  recordMovement,
} from "../../services/StockService";
import { addDaysISO } from "../bakery/BakeryService";
import { allocateCuttingCost } from "./cutting";
import { getSettings } from "../../services/SettingsService";

// Module « Boucherie / poissonnerie » — découpe d'une pièce pesée en morceaux pesés, fraîcheur.
//
// - Le stock est celui de WariBox : une découpe SORT la pièce (FEFO, lots non périmés) et ENTRE chaque morceau dans un
//   lot qui porte sa part du coût (prorata de la valeur de vente) et sa date limite, jamais plus lointaine que celle de
//   la pièce d'origine.
// - La perte de découpe (poids de la pièce - poids des morceaux) est un mouvement « perte » (motif `cutting`) : les
//   pertes existantes (LossesService) la passent en charge, à son coût de lot.
// - La vente au poids utilise la balance du supermarché ; les invendus, `recordUnsold` (boulangerie) ; les périmés,
//   `writeOffExpiredBatches`.
// - Un ABATTAGE (`slaughter`) est la même opération appliquée à un animal sur pied, acheté comme n'importe quel produit
//   (en têtes ou au kg vif) : la carcasse et les abats entrent au kg, au coût entier de l'animal. L'écart avec le poids
//   vif n'est pas une perte. Aucune règle sanitaire n'est appliquée.
// - Une découpe s'ANNULE (motif obligatoire) tant que ses morceaux sont intacts : mouvements inverses, rien n'est effacé.
// - Chaque pièce peut avoir sa perte habituelle (`butcher_piece_yields`), qui remplace la tolérance générale.
// - Ces écritures ne sont pas répliquées vers un appareil relié : réservées au Maître.

export type CutLocation = "reserve" | "surface_vente";

export interface CutOutputInput {
  variantId: number;
  weight: number;
  /** Jours de vente du morceau (null/absent = date de la pièce d'origine ; 0 = le jour même). */
  shelfLifeDays?: number | null;
  /** Abattage seulement : où entre ce produit (défaut : réserve, à découper). Une découpe entre toujours en surface. */
  to?: CutLocation;
}

export interface CutPieceInput {
  sourceVariantId: number;
  storeId: number;
  inputWeight: number;
  /** Où se trouve la pièce (défaut : réserve). Les morceaux entrent toujours en surface de vente. */
  from?: CutLocation;
  outputs: CutOutputInput[];
  note?: string;
  userId?: number;
  approval?: ApprovalInput;
  /** Abattage : `inputWeight` est alors la quantité d'animaux (têtes ou kg vif) ; poids vif facultatif, en kg. */
  slaughter?: { liveWeight?: number | null };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

const CANCEL_REFERENCE = "butcher_cutting_cancel";

/** Coût d'un lot sorti : coût du lot, à défaut le prix d'achat, puis le coût moyen des lots (comme LossesService). */
export async function costOfMovements(db: Database, variantId: number, movements: Array<typeof schema.stockMovements.$inferSelect>) {
  const batches = await db.select().from(schema.stockBatches).where(eq(schema.stockBatches.variantId, variantId));
  const product = await db
    .select({ price: schema.products.purchasePrice })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.productVariants.id, variantId))
    .get();
  const priced = batches.filter((b) => b.unitCost != null && b.quantity > 0);
  const quantity = priced.reduce((n, b) => n + b.quantity, 0);
  const fallback = (product?.price ?? 0) > 0 ? product!.price : quantity > 0 ? priced.reduce((n, b) => n + b.quantity * b.unitCost!, 0) / quantity : 0;
  const byId = new Map(batches.map((b) => [b.id, b] as const));
  return {
    cost: movements.reduce((n, m) => n - m.quantityDelta * (byId.get(m.batchId ?? -1)?.unitCost ?? fallback), 0),
    /** Date limite la plus proche parmi les lots sortis. */
    expiry: movements
      .map((m) => byId.get(m.batchId ?? -1)?.expiryDate)
      .filter((d): d is string => !!d)
      .sort()[0],
  };
}

export async function cutPiece(db: Database, input: CutPieceInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  const positive = (n: number) => Number.isFinite(n) && n > 0;
  if (!positive(input.inputWeight)) throw new Error(t("boucherie.errors.weightInvalid"));
  if (input.outputs.length === 0) throw new Error(t("boucherie.errors.outputsRequired"));
  const seen = new Set<number>();
  for (const o of input.outputs) {
    if (!positive(o.weight)) throw new Error(t("boucherie.errors.weightInvalid"));
    if (o.variantId === input.sourceVariantId) throw new Error(t("boucherie.errors.selfOutput"));
    if (seen.has(o.variantId)) throw new Error(t("boucherie.errors.duplicateOutput"));
    seen.add(o.variantId);
    const days = o.shelfLifeDays;
    if (days != null && !(Number.isInteger(days) && days >= 0 && days <= 365)) throw new Error(t("boucherie.errors.shelfLifeInvalid"));
  }
  const slaughter = input.slaughter;
  const inputWeight = round3(input.inputWeight);
  const outputWeight = round3(input.outputs.reduce((n, o) => n + o.weight, 0));
  if (!slaughter && outputWeight > inputWeight + 1e-9) throw new Error(t("boucherie.errors.tooHeavy", { outputs: outputWeight, input: inputWeight }));
  // Abattage : on ne compare pas des têtes à des kilos, et le poids vif non retrouvé n'est pas une perte de stock.
  const lossWeight = slaughter ? 0 : round3(inputWeight - outputWeight);

  const rows = await db
    .select({
      variantId: schema.productVariants.id,
      name: schema.products.name,
      purchasePrice: schema.products.purchasePrice,
      salePrice: schema.products.salePrice,
      priceOverride: schema.productVariants.priceOverride,
      unit: schema.products.unit,
    })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(inArray(schema.productVariants.id, [input.sourceVariantId, ...seen]));
  const byVariant = new Map(rows.map((r) => [r.variantId, r] as const));
  if (byVariant.size !== seen.size + 1) throw new Error(t("boucherie.errors.productNotFound"));
  const source = byVariant.get(input.sourceVariantId)!;
  // La perte se calcule en soustrayant des poids : morceaux et pièce se comptent dans la même unité.
  let liveWeight: number | null = null;
  if (slaughter) {
    if (rows.some((r) => r.variantId !== input.sourceVariantId && r.unit !== "kg")) throw new Error(t("boucherie.errors.outputsInKg"));
    if (source.unit !== "kg" && source.unit !== "unite") throw new Error(t("boucherie.errors.animalUnit"));
    if (source.unit === "unite" && !Number.isInteger(inputWeight)) throw new Error(t("boucherie.errors.headsWhole"));
    liveWeight = source.unit === "kg" ? inputWeight : (slaughter.liveWeight ?? null);
    if (liveWeight !== null) {
      if (!positive(liveWeight)) throw new Error(t("boucherie.errors.weightInvalid"));
      if (outputWeight > liveWeight + 1e-9) throw new Error(t("boucherie.errors.tooHeavy", { outputs: outputWeight, input: liveWeight }));
    }
  } else if (rows.some((r) => r.unit !== source.unit)) {
    throw new Error(t("boucherie.errors.unitMismatch", { unit: source.unit }));
  }

  const locations = await ensureLocationsForStore(db, input.storeId);
  const sourceLocation = locations[input.from ?? "reserve"];
  const locationOf = (output: CutOutputInput) => locations[slaughter ? (output.to ?? "reserve") : "surface_vente"];

  // Une grosse perte peut cacher de la viande sortie : au-delà de la part tolérée (os, parures) ET du seuil « stock », un
  // responsable l'approuve. La
  // vérification du code reste HORS transaction (un échec doit garder son compteur d'essais).
  let approvedBy: number | null = null;
  if (lossWeight > 0) {
    requirePermission(actingPermissions, "record_stock_losses");
  }
  const tolerated = (await getPieceLossPercent(db, input.sourceVariantId)) ?? (await getSettings(db)).butcherLossTolerancePercent;
  if (lossWeight > (inputWeight * tolerated) / 100 + 1e-9) {
    const sourceBatches = await db.select().from(schema.stockBatches).where(and(eq(schema.stockBatches.variantId, input.sourceVariantId), eq(schema.stockBatches.locationId, sourceLocation)));
    const lastCost = sourceBatches.filter((b) => b.unitCost != null).sort((a, b) => b.id - a.id)[0]?.unitCost;
    approvedBy = await requireApproval(db, {
      kind: "stock",
      amount: lossWeight * (lastCost ?? source.purchasePrice),
      userId: input.userId,
      actingPermissions,
      approval: input.approval,
    });
  }

  return withTransaction(async () => {
    // Contrôle relu dans la transaction ; les lots périmés ne se découpent pas.
    const stock = await getSellableQuantity(db, input.sourceVariantId, sourceLocation);
    if (stock.sellable + 1e-9 < inputWeight) {
      throw new Error(t("boucherie.errors.notEnough", { name: source.name, available: round3(stock.sellable), expired: round3(stock.expiredRemaining) }));
    }

    const cutting = await db
      .insert(schema.butcherCuttings)
      .values({ kind: slaughter ? "slaughter" : "cutting", liveWeight, storeId: input.storeId, sourceVariantId: input.sourceVariantId, inputWeight, lossWeight, inputCost: 0, note: input.note?.trim() || null, createdBy: input.userId })
      .returning()
      .get();

    const consume = (quantity: number, movementType: "adjustment" | "loss", referenceType: string) =>
      consumeStockFefo(db, {
        variantId: input.sourceVariantId,
        locationId: sourceLocation,
        quantity,
        movementType,
        referenceType,
        referenceId: movementType === "adjustment" ? cutting.id : undefined,
        userId: input.userId,
        approvedBy: approvedBy ?? undefined,
        note: source.name,
        includeExpired: false,
      });

    // Découpe : la pièce sort du poids retrouvé (le reste part en perte) ; abattage : de la quantité d'animaux.
    const taken = slaughter ? inputWeight : outputWeight;
    const used = taken > 0 ? await consume(taken, "adjustment", "butcher_cutting") : [];
    const product = await costOfMovements(db, input.sourceVariantId, used);
    const lost = lossWeight > 0 ? await consume(lossWeight, "loss", "cutting") : [];
    const loss = await costOfMovements(db, input.sourceVariantId, lost);
    // Convention des pertes réparties sur plusieurs lots : les suivantes citent la première (une saisie = UNE perte).
    for (const movement of lost.slice(1)) {
      await db.update(schema.stockMovements).set({ referenceId: lost[0]!.id }).where(eq(schema.stockMovements.id, movement.id));
    }

    const sourceExpiry = [product.expiry, loss.expiry].filter((d): d is string => !!d).sort()[0];
    const salePrices = input.outputs.map((o) => {
      const v = byVariant.get(o.variantId)!;
      return v.priceOverride ?? v.salePrice;
    });
    // Abattage : la carcasse se découpe et n'a souvent aucun prix de vente — répartir à la valeur ne lui laisserait aucun
    // coût. Sans un prix sur CHAQUE produit, le coût se répartit au poids.
    const byWeight = !!slaughter && salePrices.some((price) => !(price > 0));
    const unitCosts = allocateCuttingCost(input.outputs.map((o, i) => ({ weight: o.weight, salePrice: byWeight ? 0 : salePrices[i]! })), product.cost);

    for (const [i, output] of input.outputs.entries()) {
      const own = output.shelfLifeDays != null ? addDaysISO(todayISO(), output.shelfLifeDays) : undefined;
      // Un morceau ne se garde pas plus longtemps que la pièce dont il sort.
      const expiryDate = [own, sourceExpiry].filter((d): d is string => !!d).sort()[0];
      const outputLocation = locationOf(output);
      const batch = await createBatch(db, {
        variantId: output.variantId,
        locationId: outputLocation,
        lotNumber: `DC-${cutting.id}`,
        expiryDate,
        quantity: output.weight,
        unitCost: unitCosts[i],
      });
      await recordMovement(db, {
        variantId: output.variantId,
        locationId: outputLocation,
        quantityDelta: output.weight,
        movementType: "adjustment",
        referenceType: "butcher_cutting",
        referenceId: cutting.id,
        batchId: batch.id,
        userId: input.userId,
        note: source.name,
      });
      await db.insert(schema.butcherCuttingOutputs).values({
        cuttingId: cutting.id,
        variantId: output.variantId,
        weight: output.weight,
        salePrice: salePrices[i]!,
        unitCost: unitCosts[i]!,
        shelfLifeDays: output.shelfLifeDays ?? null,
        expiryDate: expiryDate ?? null,
        stockBatchId: batch.id,
      });
    }

    const done = await db
      .update(schema.butcherCuttings)
      .set({ inputCost: product.cost + loss.cost, lossCost: loss.cost })
      .where(eq(schema.butcherCuttings.id, cutting.id))
      .returning()
      .get();
    await logAction(db, {
      userId: input.userId,
      action: slaughter ? "butcher_slaughter" : "butcher_cutting",
      entity: "butcher_cutting",
      entityId: cutting.id,
      metadata: slaughter
        ? { product: source.name, quantity: inputWeight, liveWeight, inputCost: done.inputCost, outputs: input.outputs.length }
        : { product: source.name, inputWeight, lossWeight, inputCost: done.inputCost, lossCost: done.lossCost, outputs: input.outputs.length, approvedBy },
    });
    return done;
  });
}

async function getPieceLossPercent(db: Database, variantId: number): Promise<number | null> {
  const row = await db.select().from(schema.butcherPieceYields).where(eq(schema.butcherPieceYields.variantId, variantId)).get();
  return row?.lossPercent ?? null;
}

/** Perte habituelle d'une pièce (null = revenir à la tolérance générale). Même droit que la tolérance générale. */
export async function setPieceLossPercent(db: Database, variantId: number, lossPercent: number | null, userId: number | undefined, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_settings");
  if (lossPercent != null && !(Number.isFinite(lossPercent) && lossPercent >= 0 && lossPercent <= 100)) throw new Error(t("boucherie.errors.percentInvalid"));
  await withTransaction(async () => {
    const before = await getPieceLossPercent(db, variantId);
    await db.delete(schema.butcherPieceYields).where(eq(schema.butcherPieceYields.variantId, variantId));
    if (lossPercent != null) await db.insert(schema.butcherPieceYields).values({ variantId, lossPercent });
    await logAction(db, { userId, action: "set_butcher_piece_loss", entity: "product_variant", entityId: variantId, metadata: { before, after: lossPercent } });
  });
}

export interface PieceYield {
  /** Découpes non annulées de cette pièce. */
  count: number;
  /** Perte moyenne constatée, en % du poids découpé (null sans découpe). */
  averageLossPercent: number | null;
  /** Morceaux habituels : poids moyen obtenu pour 1 unité de pièce. */
  outputs: Array<{ variantId: number; weightPerUnit: number }>;
  /** Perte habituelle réglée pour cette pièce (null = tolérance générale). */
  lossPercent: number | null;
  /** Perte acceptée sans approbation au titre de la découpe, en %. */
  toleratedPercent: number;
}

/** Ce que donne d'habitude une pièce, d'après les découpes enregistrées (toutes boutiques). */
export async function getPieceYield(db: Database, variantId: number): Promise<PieceYield> {
  const cuttings = await db
    .select()
    .from(schema.butcherCuttings)
    .where(and(eq(schema.butcherCuttings.sourceVariantId, variantId), eq(schema.butcherCuttings.kind, "cutting"), isNull(schema.butcherCuttings.cancelledAt)));
  const input = cuttings.reduce((n, c) => n + c.inputWeight, 0);
  const outputs = cuttings.length
    ? await db.select().from(schema.butcherCuttingOutputs).where(inArray(schema.butcherCuttingOutputs.cuttingId, cuttings.map((c) => c.id))).orderBy(schema.butcherCuttingOutputs.id)
    : [];
  const weights = new Map<number, number>();
  for (const o of outputs) weights.set(o.variantId, (weights.get(o.variantId) ?? 0) + o.weight);
  const lossPercent = await getPieceLossPercent(db, variantId);
  return {
    count: cuttings.length,
    averageLossPercent: input > 0 ? Math.round((cuttings.reduce((n, c) => n + c.lossWeight, 0) / input) * 1000) / 10 : null,
    outputs: [...weights].map(([id, weight]) => ({ variantId: id, weightPerUnit: weight / input })),
    lossPercent,
    toleratedPercent: lossPercent ?? (await getSettings(db)).butcherLossTolerancePercent,
  };
}

export interface CancelCuttingInput {
  cuttingId: number;
  reason: string;
  userId?: number;
  approval?: ApprovalInput;
}

/**
 * Annule une découpe : les morceaux ressortent de leurs lots et la pièce (perte comprise) revient dans les siens, à son
 * coût. Refusé dès qu'un morceau a bougé (vendu, jeté, transféré, redécoupé, compté en moins). Rien n'est effacé : les
 * mouvements inverses sont datés du jour, et la perte est reprise (LossesService).
 */
export async function cancelCutting(db: Database, input: CancelCuttingInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("boucherie.errors.reasonRequired"));
  const found = await db.select().from(schema.butcherCuttings).where(eq(schema.butcherCuttings.id, input.cuttingId)).get();
  if (!found) throw new Error(t("boucherie.errors.cuttingNotFound"));
  if (found.lossWeight > 0) requirePermission(actingPermissions, "record_stock_losses");
  // Comme les autres corrections de stock : un responsable au-delà du seuil (code vérifié hors transaction).
  const approvedBy = await requireApproval(db, { kind: "stock", amount: found.inputCost, userId: input.userId, actingPermissions, approval: input.approval });

  return withTransaction(async () => {
    const cutting = (await db.select().from(schema.butcherCuttings).where(eq(schema.butcherCuttings.id, input.cuttingId)).get())!;
    if (cutting.cancelledAt) throw new Error(t("boucherie.errors.alreadyCancelled"));
    const outputs = await db.select().from(schema.butcherCuttingOutputs).where(eq(schema.butcherCuttingOutputs.cuttingId, cutting.id));
    const remaining = await getEffectiveBatchRemaining(db, outputs.map((o) => o.variantId));
    const names = await variantNames(db);

    const entries = await db
      .select()
      .from(schema.stockMovements)
      .where(and(eq(schema.stockMovements.referenceType, "butcher_cutting"), eq(schema.stockMovements.referenceId, cutting.id)))
      .orderBy(asc(schema.stockMovements.id));
    const produced = entries.filter((m) => m.quantityDelta > 0);
    const taken = entries.filter((m) => m.quantityDelta < 0);
    for (const output of outputs) {
      const entry = produced.find((m) => m.batchId === output.stockBatchId);
      if (!entry || (remaining.get(output.stockBatchId!) ?? 0) + 1e-9 < output.weight) {
        throw new Error(t("boucherie.errors.outputUsed", { name: names.get(output.variantId) ?? `#${output.variantId}` }));
      }
    }
    // La perte a été écrite dans la même transaction, entre la sortie de la pièce et l'entrée des morceaux.
    const lost = cutting.lossWeight > 0
      ? await db
          .select()
          .from(schema.stockMovements)
          .where(
            and(
              eq(schema.stockMovements.variantId, cutting.sourceVariantId),
              eq(schema.stockMovements.movementType, "loss"),
              eq(schema.stockMovements.referenceType, "cutting"),
              gt(schema.stockMovements.id, Math.max(0, ...taken.map((m) => m.id))),
              lt(schema.stockMovements.id, Math.min(...produced.map((m) => m.id))),
            ),
          )
      : [];

    for (const movement of [...produced, ...taken, ...lost]) {
      await recordMovement(db, {
        variantId: movement.variantId,
        locationId: movement.locationId,
        quantityDelta: -movement.quantityDelta,
        movementType: "adjustment",
        referenceType: CANCEL_REFERENCE,
        referenceId: cutting.id,
        batchId: movement.batchId ?? undefined,
        userId: input.userId,
        note: reason,
        approvedBy: approvedBy ?? undefined,
        // `:rev:<origine>` : LossesService reprend la perte annulée, comme pour une perte refusée.
        syncId: `cut-${cutting.id}:rev:${movement.syncId ?? movement.id}`,
      });
    }
    const done = await db
      .update(schema.butcherCuttings)
      .set({ cancelledAt: new Date().toISOString().replace("T", " ").slice(0, 19), cancelledBy: input.userId, cancelReason: reason })
      .where(eq(schema.butcherCuttings.id, cutting.id))
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "cancel_butcher_cutting", entity: "butcher_cutting", entityId: cutting.id, metadata: { reason, inputWeight: cutting.inputWeight, lossCost: cutting.lossCost, approvedBy } });
    return done;
  });
}

export interface CuttingView {
  /** Null = découpe valide. */
  cancelledAt: string | null;
  cancelReason: string | null;
  id: number;
  kind: "cutting" | "slaughter";
  liveWeight: number | null;
  sourceUnit: string;
  createdAt: string;
  sourceVariantId: number;
  sourceName: string;
  inputWeight: number;
  lossWeight: number;
  inputCost: number;
  lossCost: number;
  outputs: Array<{ variantId: number; name: string; weight: number; unitCost: number; salePrice: number; shelfLifeDays: number | null; expiryDate: string | null }>;
}

async function variantNames(db: Database): Promise<Map<number, string>> {
  const rows = await db
    .select({ id: schema.productVariants.id, name: schema.products.name })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId));
  return new Map(rows.map((r) => [r.id, r.name] as const));
}

export async function listCuttings(db: Database, storeId: number, options: { limit?: number; sourceVariantId?: number } = {}): Promise<CuttingView[]> {
  const conditions = [eq(schema.butcherCuttings.storeId, storeId)];
  if (options.sourceVariantId != null) conditions.push(eq(schema.butcherCuttings.sourceVariantId, options.sourceVariantId));
  const cuttings = await db
    .select()
    .from(schema.butcherCuttings)
    .where(and(...conditions))
    .orderBy(desc(schema.butcherCuttings.id))
    .limit(options.limit ?? 30);
  if (cuttings.length === 0) return [];
  const outputs = await db.select().from(schema.butcherCuttingOutputs).where(inArray(schema.butcherCuttingOutputs.cuttingId, cuttings.map((c) => c.id))).orderBy(schema.butcherCuttingOutputs.id);
  const names = await variantNames(db);
  const name = (id: number) => names.get(id) ?? `#${id}`;
  const units = new Map(
    (await db.select({ id: schema.productVariants.id, unit: schema.products.unit }).from(schema.productVariants).innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))).map((r) => [r.id, r.unit] as const),
  );
  return cuttings.map((c) => ({
    cancelledAt: c.cancelledAt,
    cancelReason: c.cancelReason,
    id: c.id,
    kind: c.kind as CuttingView["kind"],
    liveWeight: c.liveWeight,
    sourceUnit: units.get(c.sourceVariantId) ?? "kg",
    createdAt: c.createdAt,
    sourceVariantId: c.sourceVariantId,
    sourceName: name(c.sourceVariantId),
    inputWeight: c.inputWeight,
    lossWeight: c.lossWeight,
    inputCost: c.inputCost,
    lossCost: c.lossCost,
    outputs: outputs
      .filter((o) => o.cuttingId === c.id)
      .map((o) => ({ variantId: o.variantId, name: name(o.variantId), weight: o.weight, unitCost: o.unitCost, salePrice: o.salePrice, shelfLifeDays: o.shelfLifeDays, expiryDate: o.expiryDate })),
  }));
}

export interface FreshLot {
  batchId: number;
  variantId: number;
  name: string;
  lotNumber: string | null;
  expiryDate: string;
  /** Négatif : périmé. */
  daysLeft: number;
  remaining: number;
  value: number;
}

export interface FreshDayRow {
  variantId: number;
  name: string;
  /** Poids sorti des découpes du jour, vendu (net des retours), jeté (toutes pertes) et stock restant. */
  cut: number;
  sold: number;
  lost: number;
  remaining: number;
}

/** Fraîcheur d'une boutique : lots à date limite (restes réels) et bilan du jour par produit daté ou découpé. */
export async function getFreshness(db: Database, storeId: number, day: string = todayISO()): Promise<{ lots: FreshLot[]; rows: FreshDayRow[] }> {
  const [expiring, names, levels, cuttingRows, products] = await Promise.all([
    listExpiringBatches(db, 3650, storeId),
    variantNames(db),
    getStockLevels(db, storeId),
    db
      .select({ variantId: schema.butcherCuttingOutputs.variantId })
      .from(schema.butcherCuttingOutputs)
      .innerJoin(schema.butcherCuttings, eq(schema.butcherCuttings.id, schema.butcherCuttingOutputs.cuttingId))
      .where(eq(schema.butcherCuttings.storeId, storeId)),
    db
      .select({ variantId: schema.productVariants.id, purchasePrice: schema.products.purchasePrice })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId)),
  ]);
  const price = new Map(products.map((p) => [p.variantId, p.purchasePrice] as const));
  const lots: FreshLot[] = expiring
    .map(({ batch, remaining }) => ({
      batchId: batch.id,
      variantId: batch.variantId,
      name: names.get(batch.variantId) ?? `#${batch.variantId}`,
      lotNumber: batch.lotNumber,
      expiryDate: batch.expiryDate!,
      daysLeft: daysUntilExpiry(batch.expiryDate!, day),
      remaining: round3(remaining),
      value: remaining * (batch.unitCost ?? price.get(batch.variantId) ?? 0),
    }))
    .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate) || a.name.localeCompare(b.name));

  const variantIds = [...new Set([...cuttingRows.map((r) => r.variantId), ...lots.map((l) => l.variantId)])];
  const [movements, cutToday] = await Promise.all([
    getDayMovementTotals(db, storeId, day, variantIds, ["sale", "return", "loss"]),
    listCuttings(db, storeId, { limit: 500 }),
  ]);
  const ofDay = cutToday.filter((c) => utcToLocalDay(c.createdAt) === day);
  const todays = ofDay.filter((c) => !c.cancelledAt).flatMap((c) => c.outputs);
  // Perte d'une découpe du jour annulée le jour même : reprise, elle ne compte plus comme jetée.
  const takenBack = (variantId: number) =>
    ofDay.filter((c) => c.sourceVariantId === variantId && c.cancelledAt && utcToLocalDay(c.cancelledAt) === day).reduce((n, c) => n + c.lossWeight, 0);
  const total = (variantId: number, types: string[]) => -movements.filter((m) => m.variantId === variantId && types.includes(m.type)).reduce((n, m) => n + m.total, 0);
  const rows = variantIds
    .map((variantId) => ({
      variantId,
      name: names.get(variantId) ?? `#${variantId}`,
      cut: round3(todays.filter((o) => o.variantId === variantId).reduce((n, o) => n + o.weight, 0)),
      sold: round3(total(variantId, ["sale", "return"])),
      lost: round3(total(variantId, ["loss"]) - takenBack(variantId)),
      remaining: round3(levels.filter((l) => l.variantId === variantId).reduce((n, l) => n + l.quantity, 0)),
    }))
    .filter((r) => r.cut || r.sold || r.lost || r.remaining)
    .sort((a, b) => a.name.localeCompare(b.name));
  return { lots, rows };
}

// Pièces à découper : une matière première sans prix de vente n'apparaît pas à la caisse.
registerIngredientSource("boucherie", async (db) =>
  (await db.select({ id: schema.butcherCuttings.sourceVariantId }).from(schema.butcherCuttings)).map((r) => r.id),
);

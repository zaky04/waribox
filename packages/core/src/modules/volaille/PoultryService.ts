import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray, isNull, lte, or, gt, gte } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { registerBalanceAsset, registerOtherIncome } from "../../services/balanceExtensions";
import { registerIngredientSource } from "../../services/saleExtensions";
import {
  consumeStockFefo,
  createBatch,
  ensureLocationsForStore,
  getEffectiveBatchRemaining,
  getSellableQuantity,
  recordMovement,
} from "../../services/StockService";
import { costOfMovements } from "../boucherie/ButcherService";
import { allocateCuttingCost } from "../boucherie/cutting";
import { computeFlockIndicators, flockAgeDays, type FlockIndicators } from "./indicators";
import { listCare, type FlockCare } from "./PoultrySchedule";
import { EMPTY_RESULT, getFlockResults, type FlockResult } from "./results";

// Module « Élevage de volailles ».
//
// - Aucun argent ne passe par le module : poussins, aliment et soins sont des produits achetés normalement, puis SORTIS
//   du stock vers une bande ; œufs et volailles ENTRENT en stock à leur coût de revient et se vendent à la caisse.
// - Tant qu'il n'est pas passé aux œufs ou aux volailles, ce coût est à l'actif du bilan (« Élevage en cours »). À la
//   clôture d'une bande, ce qui reste est une perte (compte de résultat).
// - Œufs : le coût d'un ramassage = aliment et soins consommés depuis le début de la ponte et pas encore répercutés ;
//   l'élevage d'avant la ponte reste porté par les poules et part avec elles à la réforme.
// - Plusieurs calibres : le coût d'un ramassage se répartit selon la valeur de vente de chacun (au nombre d'œufs si un
//   calibre n'a pas de prix à l'unité) ; une saisie par calibre, annulées ensemble.
// - Volailles sorties : part du coût de la bande au prorata des sujets.
// - Tout s'annule avec un motif (mouvements inverses) tant que ce qui en est sorti n'a pas bougé.
// - Écritures réservées au Maître (tables non répliquées).

export type FlockKind = "broiler" | "layer";
export type PoultryFlock = typeof schema.poultryFlocks.$inferSelect;
export type PoultryOperation = typeof schema.poultryOperations.$inferSelect;

const EPSILON = 1e-6;
const nowUtc = () => new Date().toISOString().replace("T", " ").slice(0, 19);
export const positive = (n: number) => Number.isFinite(n) && n > 0;
const count = (n: number) => Number.isInteger(n) && n >= 0;
const addDays = (day: string, days: number) => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);

export function guard(actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
}

export function checkDay(day: string, arrivalDate?: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || day > todayISO()) throw new Error(t("volaille.errors.dayInvalid"));
  if (arrivalDate && day < arrivalDate) throw new Error(t("volaille.errors.beforeArrival"));
}

async function salePriceOf(db: Database, variantId: number): Promise<number> {
  const row = await db
    .select({ price: schema.products.salePrice, override: schema.productVariants.priceOverride })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.productVariants.id, variantId))
    .get();
  return row?.override ?? row?.price ?? 0;
}

/** Kg d'une quantité d'un produit vendu au kg ; null pour les autres unités. */
async function kilogramsOf(db: Database, variantId: number, quantity: number): Promise<number | null> {
  const row = await db
    .select({ unit: schema.products.unit })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.productVariants.id, variantId))
    .get();
  return row?.unit === "kg" ? quantity : null;
}

async function productOf(db: Database, variantId: number) {
  const row = await db
    .select({ name: schema.products.name })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.productVariants.id, variantId))
    .get();
  if (!row) throw new Error(t("volaille.errors.productNotFound"));
  return row;
}

const liveOperations = (db: Database, flockId: number) =>
  db
    .select()
    .from(schema.poultryOperations)
    .where(and(eq(schema.poultryOperations.flockId, flockId), isNull(schema.poultryOperations.cancelledAt)))
    .orderBy(asc(schema.poultryOperations.id));

/** Bande ouverte et ses chiffres, à relire DANS la transaction qui écrit. */
export async function openFlock(db: Database, flockId: number) {
  const flock = await db.select().from(schema.poultryFlocks).where(eq(schema.poultryFlocks.id, flockId)).get();
  if (!flock) throw new Error(t("volaille.errors.flockNotFound"));
  if (flock.closedAt) throw new Error(t("volaille.errors.closed"));
  const operations = await liveOperations(db, flockId);
  return { flock, operations, indicators: computeFlockIndicators(flock.initialCount, flock.writtenOffCost, operations, flock.arrivalDate) };
}

/** Sort un intrant de la réserve puis de la surface de vente (lots non périmés), et renvoie son coût réel. */
async function takeFromStock(
  db: Database,
  input: { storeId: number; variantId: number; quantity: number; operationId: number; userId?: number; note: string },
): Promise<number> {
  const locations = await ensureLocationsForStore(db, input.storeId);
  const ids = [locations.reserve, locations.surface_vente];
  const available: number[] = [];
  for (const id of ids) available.push(Math.max(0, (await getSellableQuantity(db, input.variantId, id)).sellable));
  const total = available.reduce((n, q) => n + q, 0);
  if (total + 1e-9 < input.quantity) {
    const { name } = await productOf(db, input.variantId);
    throw new Error(t("volaille.errors.notEnough", { name, available: Math.round(total * 1000) / 1000 }));
  }
  let left = input.quantity;
  let cost = 0;
  for (const [i, locationId] of ids.entries()) {
    const quantity = Math.min(left, available[i]!);
    if (quantity <= 0) continue;
    const movements = await consumeStockFefo(db, {
      variantId: input.variantId,
      locationId,
      quantity,
      movementType: "adjustment",
      referenceType: "poultry_input",
      referenceId: input.operationId,
      userId: input.userId,
      note: input.note,
      includeExpired: false,
    });
    cost += (await costOfMovements(db, input.variantId, movements)).cost;
    left -= quantity;
  }
  return cost;
}

/** Fait entrer œufs ou volailles en surface de vente, dans un lot qui porte leur coût. */
async function putInStock(
  db: Database,
  input: { storeId: number; variantId: number; quantity: number; cost: number; operationId: number; userId?: number; note: string; expiryDate?: string },
): Promise<number> {
  const locations = await ensureLocationsForStore(db, input.storeId);
  const batch = await createBatch(db, {
    variantId: input.variantId,
    locationId: locations.surface_vente,
    lotNumber: `VL-${input.operationId}`,
    quantity: input.quantity,
    unitCost: input.cost / input.quantity,
    expiryDate: input.expiryDate,
  });
  await recordMovement(db, {
    variantId: input.variantId,
    locationId: locations.surface_vente,
    quantityDelta: input.quantity,
    movementType: "adjustment",
    referenceType: "poultry_output",
    referenceId: input.operationId,
    batchId: batch.id,
    userId: input.userId,
    note: input.note,
  });
  return batch.id;
}

async function addOperation(db: Database, values: typeof schema.poultryOperations.$inferInsert) {
  return db.insert(schema.poultryOperations).values(values).returning().get();
}

async function finishOperation(db: Database, id: number, values: Partial<typeof schema.poultryOperations.$inferInsert>) {
  return db.update(schema.poultryOperations).set(values).where(eq(schema.poultryOperations.id, id)).returning().get();
}

/** Calibres d'une bande : ceux enregistrés, sinon le seul produit œufs. */
async function eggProductsOf(db: Database, flock: PoultryFlock): Promise<number[]> {
  const rows = await db.select().from(schema.poultryEggProducts).where(eq(schema.poultryEggProducts.flockId, flock.id)).orderBy(asc(schema.poultryEggProducts.id));
  if (rows.length > 0) return rows.map((r) => r.variantId);
  return flock.eggVariantId == null ? [] : [flock.eggVariantId];
}

async function writeEggProducts(db: Database, flockId: number, variantIds: number[]) {
  await db.delete(schema.poultryEggProducts).where(eq(schema.poultryEggProducts.flockId, flockId)).run();
  for (const variantId of variantIds) {
    await productOf(db, variantId);
    await db.insert(schema.poultryEggProducts).values({ flockId, variantId }).run();
  }
}

export async function setEggProducts(
  db: Database,
  input: { flockId: number; variantIds: number[]; userId?: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  guard(actingPermissions);
  const ids = input.variantIds;
  if (ids.length === 0 || new Set(ids).size !== ids.length) throw new Error(t("volaille.errors.eggProductsInvalid"));
  await withTransaction(async () => {
    const { flock } = await openFlock(db, input.flockId);
    if (flock.kind !== "layer") throw new Error(t("volaille.errors.notLayer"));
    await writeEggProducts(db, flock.id, ids);
    await db.update(schema.poultryFlocks).set({ eggVariantId: ids[0]! }).where(eq(schema.poultryFlocks.id, flock.id)).run();
    await logAction(db, { userId: input.userId, action: "set_poultry_egg_products", entity: "poultry_flock", entityId: flock.id, metadata: { eggProducts: ids.length } });
  });
}

export interface CreateFlockInput {
  storeId: number;
  name: string;
  kind: FlockKind;
  breed?: string;
  building?: string;
  arrivalDate: string;
  initialCount: number;
  /** Produit « poussins » sorti du stock (absent = bande déjà en place, sans coût de départ). */
  chickVariantId?: number | null;
  eggVariantId?: number | null;
  /** Calibres (le premier devient `eggVariantId`) ; absent = un seul produit. */
  eggVariantIds?: number[];
  eggsPerUnit?: number;
  /** Date limite des œufs = jour du ramassage + ce nombre de jours (absent ou 0 = sans date). */
  eggShelfDays?: number | null;
  birdVariantId?: number | null;
  userId?: number;
}

export async function createFlock(db: Database, input: CreateFlockInput, actingPermissions: PermissionSet): Promise<PoultryFlock> {
  guard(actingPermissions);
  const name = input.name.trim();
  if (!name) throw new Error(t("volaille.errors.nameRequired"));
  if (input.kind !== "broiler" && input.kind !== "layer") throw new Error(t("volaille.errors.kindInvalid"));
  if (!Number.isInteger(input.initialCount) || input.initialCount <= 0) throw new Error(t("volaille.errors.headsInvalid"));
  const eggsPerUnit = input.eggsPerUnit ?? 1;
  const eggShelfDays = input.eggShelfDays || null;
  if (eggShelfDays !== null && !(Number.isInteger(eggShelfDays) && eggShelfDays > 0)) throw new Error(t("volaille.errors.shelfInvalid"));
  if (!Number.isInteger(eggsPerUnit) || eggsPerUnit <= 0) throw new Error(t("volaille.errors.eggsPerUnitInvalid"));
  checkDay(input.arrivalDate);
  const eggProducts = input.kind === "layer" ? (input.eggVariantIds ?? []) : [];
  if (new Set(eggProducts).size !== eggProducts.length) throw new Error(t("volaille.errors.eggProductsInvalid"));
  return withTransaction(async () => {
    const flock = await db
      .insert(schema.poultryFlocks)
      .values({
        storeId: input.storeId,
        name,
        kind: input.kind,
        breed: input.breed?.trim() || null,
        building: input.building?.trim() || null,
        arrivalDate: input.arrivalDate,
        initialCount: input.initialCount,
        eggVariantId: eggProducts[0] ?? input.eggVariantId ?? null,
        eggsPerUnit,
        eggShelfDays,
        birdVariantId: input.birdVariantId ?? null,
        createdBy: input.userId,
      })
      .returning()
      .get();
    if (eggProducts.length > 0) await writeEggProducts(db, flock.id, eggProducts);
    if (input.chickVariantId != null) {
      const operation = await addOperation(db, { flockId: flock.id, type: "chicks", day: input.arrivalDate, variantId: input.chickVariantId, quantity: input.initialCount, createdBy: input.userId });
      const cost = await takeFromStock(db, { storeId: input.storeId, variantId: input.chickVariantId, quantity: input.initialCount, operationId: operation.id, userId: input.userId, note: name });
      await finishOperation(db, operation.id, { cost });
    }
    await logAction(db, { userId: input.userId, action: "create_poultry_flock", entity: "poultry_flock", entityId: flock.id, metadata: { name, kind: input.kind, initialCount: input.initialCount } });
    return flock;
  });
}

export interface FeedInput {
  flockId: number;
  /** 'feed' = aliment, 'care' = vaccins, médicaments, litière… */
  type: "feed" | "care";
  variantId: number;
  quantity: number;
  day: string;
  note?: string;
  /** Kg distribués (aliment seulement) ; inutile pour un produit compté en kg. */
  weightKg?: number | null;
  userId?: number;
}

export async function recordFlockInput(db: Database, input: FeedInput, actingPermissions: PermissionSet): Promise<PoultryOperation> {
  guard(actingPermissions);
  if (!positive(input.quantity)) throw new Error(t("volaille.errors.quantityInvalid"));
  if (input.weightKg != null && !positive(input.weightKg)) throw new Error(t("volaille.errors.weightInvalid"));
  return withTransaction(async () => {
    const { flock } = await openFlock(db, input.flockId);
    checkDay(input.day, flock.arrivalDate);
    const operation = await addOperation(db, { flockId: flock.id, type: input.type, day: input.day, variantId: input.variantId, quantity: input.quantity, weightKg: input.type === "feed" ? (input.weightKg ?? (await kilogramsOf(db, input.variantId, input.quantity))) : null, note: input.note?.trim() || null, createdBy: input.userId });
    const cost = await takeFromStock(db, { storeId: flock.storeId, variantId: input.variantId, quantity: input.quantity, operationId: operation.id, userId: input.userId, note: flock.name });
    const done = await finishOperation(db, operation.id, { cost });
    await logAction(db, { userId: input.userId, action: "record_poultry_input", entity: "poultry_flock", entityId: flock.id, metadata: { type: input.type, quantity: input.quantity, cost } });
    return done;
  });
}

export async function recordMortality(
  db: Database,
  input: { flockId: number; heads: number; day: string; note?: string; userId?: number },
  actingPermissions: PermissionSet,
): Promise<PoultryOperation> {
  guard(actingPermissions);
  if (!Number.isInteger(input.heads) || input.heads <= 0) throw new Error(t("volaille.errors.headsInvalid"));
  return withTransaction(async () => {
    const { flock, indicators } = await openFlock(db, input.flockId);
    checkDay(input.day, flock.arrivalDate);
    if (input.heads > indicators.headcount) throw new Error(t("volaille.errors.tooManyHeads", { headcount: indicators.headcount }));
    const operation = await addOperation(db, { flockId: flock.id, type: "mortality", day: input.day, heads: input.heads, note: input.note?.trim() || null, createdBy: input.userId });
    await logAction(db, { userId: input.userId, action: "record_poultry_mortality", entity: "poultry_flock", entityId: flock.id, metadata: { heads: input.heads, day: input.day } });
    return operation;
  });
}

export interface EggsInput {
  flockId: number;
  /** Un seul calibre : œufs ramassés, cassés compris. */
  eggs?: number;
  /** Plusieurs calibres : œufs BONS de chacun ; les cassés se comptent à part. */
  grades?: Array<{ variantId: number; eggs: number }>;
  broken?: number;
  day: string;
  note?: string;
  userId?: number;
}

/** Ramassage : les œufs bons entrent en stock ; les cassés ne coûtent rien de plus, les bons portent tout. */
export async function recordEggs(db: Database, input: EggsInput, actingPermissions: PermissionSet): Promise<PoultryOperation> {
  guard(actingPermissions);
  const broken = input.broken ?? 0;
  const entered = input.grades;
  if (!count(broken)) throw new Error(t("volaille.errors.eggsInvalid"));
  if (entered) {
    const total = entered.reduce((n, g) => n + g.eggs, 0);
    if (entered.some((g) => !count(g.eggs)) || total + broken === 0 || new Set(entered.map((g) => g.variantId)).size !== entered.length) throw new Error(t("volaille.errors.eggsInvalid"));
  } else if (input.eggs === undefined || !count(input.eggs) || input.eggs === 0 || broken > input.eggs) {
    throw new Error(t("volaille.errors.eggsInvalid"));
  }
  return withTransaction(async () => {
    const { flock, operations, indicators } = await openFlock(db, input.flockId);
    checkDay(input.day, flock.arrivalDate);
    if (flock.kind !== "layer") throw new Error(t("volaille.errors.notLayer"));
    const products = await eggProductsOf(db, flock);
    if (products.length === 0) throw new Error(t("volaille.errors.eggProductMissing"));
    if (entered?.some((g) => !products.includes(g.variantId))) throw new Error(t("volaille.errors.eggProductUnknown"));
    let graded = entered ? entered.filter((g) => g.eggs > 0) : [{ variantId: flock.eggVariantId!, eggs: input.eggs! - broken }];
    // Tout est cassé : une saisie sans entrée en stock, sur le premier calibre.
    if (graded.length === 0) graded = [{ variantId: products[0]!, eggs: 0 }];
    const good = graded.reduce((n, g) => n + g.eggs, 0);

    const layStart = [input.day, ...operations.filter((o) => o.type === "eggs").map((o) => o.day)].sort()[0]!;
    const fed = operations.filter((o) => (o.type === "feed" || o.type === "care") && o.day >= layStart).reduce((n, o) => n + o.cost, 0);
    const passed = operations.filter((o) => o.type === "eggs").reduce((n, o) => n + o.cost, 0);
    const cost = good > 0 ? Math.max(0, Math.min(fed - passed, indicators.capital)) : 0;
    const prices = await Promise.all(graded.map((g) => salePriceOf(db, g.variantId)));
    // Un calibre sans prix à l'unité (vendu seulement au plateau) ne doit pas laisser tout le coût aux autres.
    const byValue = prices.every((price) => price > 0);
    const weights = graded.map((g, i) => ({ weight: g.eggs, salePrice: byValue ? prices[i]! : 1 }));
    const unitCosts = allocateCuttingCost(weights, cost);

    let first: PoultryOperation | null = null;
    for (const [i, grade] of graded.entries()) {
      const quantity = grade.eggs / flock.eggsPerUnit;
      const lineCost = unitCosts[i]! * grade.eggs;
      const lineBroken = i === 0 ? broken : 0;
      let operation = await addOperation(db, { flockId: flock.id, type: "eggs", day: input.day, eggs: grade.eggs + lineBroken, broken: lineBroken, variantId: grade.variantId, quantity, cost: lineCost, note: input.note?.trim() || null, createdBy: input.userId });
      const groupId = graded.length > 1 ? (first?.id ?? operation.id) : null;
      const stockBatchId = grade.eggs > 0
        ? await putInStock(db, { storeId: flock.storeId, variantId: grade.variantId, quantity, cost: lineCost, operationId: operation.id, userId: input.userId, note: flock.name, expiryDate: flock.eggShelfDays ? addDays(input.day, flock.eggShelfDays) : undefined })
        : null;
      operation = await finishOperation(db, operation.id, { stockBatchId, groupId });
      first ??= operation;
    }
    await logAction(db, { userId: input.userId, action: "record_poultry_eggs", entity: "poultry_flock", entityId: flock.id, metadata: { eggs: good + broken, broken, cost } });
    return first!;
  });
}

/** Sortie de volailles vers la vente : `heads` sujets quittent la bande, `quantity` (pièces ou kg) entre en stock. */
export async function transferBirds(
  db: Database,
  input: { flockId: number; heads: number; quantity: number; weightKg?: number | null; day: string; note?: string; userId?: number },
  actingPermissions: PermissionSet,
): Promise<PoultryOperation> {
  guard(actingPermissions);
  if (!Number.isInteger(input.heads) || input.heads <= 0) throw new Error(t("volaille.errors.headsInvalid"));
  if (!positive(input.quantity)) throw new Error(t("volaille.errors.quantityInvalid"));
  if (input.weightKg != null && !positive(input.weightKg)) throw new Error(t("volaille.errors.weightInvalid"));
  return withTransaction(async () => {
    const { flock, indicators } = await openFlock(db, input.flockId);
    checkDay(input.day, flock.arrivalDate);
    if (flock.birdVariantId == null) throw new Error(t("volaille.errors.birdProductMissing"));
    if (input.heads > indicators.headcount) throw new Error(t("volaille.errors.tooManyHeads", { headcount: indicators.headcount }));
    const cost = Math.max(0, (indicators.capital * input.heads) / indicators.headcount);
    const operation = await addOperation(db, { flockId: flock.id, type: "birds", day: input.day, heads: input.heads, variantId: flock.birdVariantId, quantity: input.quantity, weightKg: input.weightKg ?? (await kilogramsOf(db, flock.birdVariantId, input.quantity)), cost, note: input.note?.trim() || null, createdBy: input.userId });
    const stockBatchId = await putInStock(db, { storeId: flock.storeId, variantId: flock.birdVariantId, quantity: input.quantity, cost, operationId: operation.id, userId: input.userId, note: flock.name });
    const done = await finishOperation(db, operation.id, { stockBatchId });
    await logAction(db, { userId: input.userId, action: "transfer_poultry_birds", entity: "poultry_flock", entityId: flock.id, metadata: { heads: input.heads, quantity: input.quantity, cost } });
    return done;
  });
}

/** Pesée d'un échantillon : `sample` sujets, `totalKg` au total. Ne touche ni au stock ni au coût. */
export async function recordWeighing(
  db: Database,
  input: { flockId: number; sample: number; totalKg: number; day: string; note?: string; userId?: number },
  actingPermissions: PermissionSet,
): Promise<PoultryOperation> {
  guard(actingPermissions);
  if (!Number.isInteger(input.sample) || input.sample <= 0) throw new Error(t("volaille.errors.headsInvalid"));
  if (!positive(input.totalKg)) throw new Error(t("volaille.errors.weightInvalid"));
  return withTransaction(async () => {
    const { flock, operations } = await openFlock(db, input.flockId);
    checkDay(input.day, flock.arrivalDate);
    const alive =
      flock.initialCount -
      operations.filter((o) => (o.type === "mortality" && o.day <= input.day) || (o.type === "birds" && o.day < input.day)).reduce((n, o) => n + o.heads, 0);
    if (input.sample > alive) throw new Error(t("volaille.errors.tooManyHeads", { headcount: alive }));
    const operation = await addOperation(db, { flockId: flock.id, type: "weighing", day: input.day, heads: input.sample, weightKg: input.totalKg, note: input.note?.trim() || null, createdBy: input.userId });
    await logAction(db, { userId: input.userId, action: "record_poultry_weighing", entity: "poultry_flock", entityId: flock.id, metadata: { heads: input.sample, weight: input.totalKg, day: input.day } });
    return operation;
  });
}

/** Complète le poids d'un aliment saisi sans lui (saisies d'avant, ou produit compté en sacs). */
export async function setFeedWeight(
  db: Database,
  input: { operationId: number; weightKg: number; userId?: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  guard(actingPermissions);
  if (!positive(input.weightKg)) throw new Error(t("volaille.errors.weightInvalid"));
  await withTransaction(async () => {
    const operation = await db.select().from(schema.poultryOperations).where(eq(schema.poultryOperations.id, input.operationId)).get();
    if (!operation || operation.type !== "feed") throw new Error(t("volaille.errors.operationNotFound"));
    if (operation.cancelledAt) throw new Error(t("volaille.errors.alreadyCancelled"));
    await openFlock(db, operation.flockId);
    await finishOperation(db, operation.id, { weightKg: input.weightKg });
    await logAction(db, { userId: input.userId, action: "set_poultry_feed_weight", entity: "poultry_flock", entityId: operation.flockId, metadata: { weight: input.weightKg } });
  });
}

/**
 * Rattache une dépense déjà saisie (électricité, main-d'œuvre…) à une bande, pour le coût de revient complet. La
 * dépense reste une charge de sa date : elle n'entre pas dans la valeur des œufs ni des volailles.
 */
export async function attachExpense(
  db: Database,
  input: { flockId: number; expenseId: number; userId?: number },
  actingPermissions: PermissionSet,
): Promise<PoultryOperation> {
  guard(actingPermissions);
  requirePermission(actingPermissions, "manage_expenses");
  return withTransaction(async () => {
    const { flock } = await openFlock(db, input.flockId);
    const expense = await db.select().from(schema.expenses).where(eq(schema.expenses.id, input.expenseId)).get();
    if (!expense) throw new Error(t("volaille.errors.expenseNotFound"));
    if (expense.storeId != null && expense.storeId !== flock.storeId) throw new Error(t("volaille.errors.expenseOtherStore"));
    const already = await db
      .select({ id: schema.poultryOperations.id })
      .from(schema.poultryOperations)
      .where(and(eq(schema.poultryOperations.expenseId, expense.id), isNull(schema.poultryOperations.cancelledAt)))
      .get();
    if (already) throw new Error(t("volaille.errors.expenseTaken"));
    return addOperation(db, { flockId: flock.id, type: "expense", day: expense.expenseDate.slice(0, 10), expenseId: expense.id, cost: expense.amount, note: expense.note?.trim() || expense.category, createdBy: input.userId });
  });
}

export async function cancelOperation(
  db: Database,
  input: { operationId: number; reason: string; userId?: number },
  actingPermissions: PermissionSet,
): Promise<PoultryOperation> {
  guard(actingPermissions);
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("volaille.errors.reasonRequired"));
  return withTransaction(async () => {
    const operation = await db.select().from(schema.poultryOperations).where(eq(schema.poultryOperations.id, input.operationId)).get();
    if (!operation) throw new Error(t("volaille.errors.operationNotFound"));
    if (operation.cancelledAt) throw new Error(t("volaille.errors.alreadyCancelled"));
    if (operation.type === "chicks") throw new Error(t("volaille.errors.chicksNotCancellable"));
    const { flock, indicators } = await openFlock(db, operation.flockId);
    if ((operation.type === "feed" || operation.type === "care") && operation.cost > indicators.capital + EPSILON) {
      throw new Error(t("volaille.errors.costAlreadyPassed"));
    }
    // Un ramassage à plusieurs calibres s'annule en entier : la répartition du coût n'a de sens que complète.
    const group =
      operation.groupId == null
        ? [operation]
        : await db
            .select()
            .from(schema.poultryOperations)
            .where(and(eq(schema.poultryOperations.groupId, operation.groupId), isNull(schema.poultryOperations.cancelledAt)));
    const outputs = group.filter((o) => o.stockBatchId != null);
    if (outputs.length > 0) {
      const remaining = await getEffectiveBatchRemaining(db, [...new Set(outputs.map((o) => o.variantId!))]);
      if (outputs.some((o) => (remaining.get(o.stockBatchId!) ?? 0) + 1e-9 < o.quantity)) throw new Error(t("volaille.errors.outputUsed"));
    }
    let done = operation;
    for (const row of group) {
      if (row.type !== "expense") {
        const movements = await db
          .select()
          .from(schema.stockMovements)
          .where(and(inArray(schema.stockMovements.referenceType, ["poultry_input", "poultry_output"]), eq(schema.stockMovements.referenceId, row.id)));
        for (const movement of movements) {
          await recordMovement(db, {
            variantId: movement.variantId,
            locationId: movement.locationId,
            quantityDelta: -movement.quantityDelta,
            movementType: "adjustment",
            referenceType: "poultry_cancel",
            referenceId: row.id,
            batchId: movement.batchId ?? undefined,
            userId: input.userId,
            note: reason,
          });
        }
      }
      const cancelled = await finishOperation(db, row.id, { cancelledAt: nowUtc(), cancelledBy: input.userId, cancelReason: reason });
      if (row.id === operation.id) done = cancelled;
    }
    await logAction(db, { userId: input.userId, action: "cancel_poultry_operation", entity: "poultry_flock", entityId: flock.id, metadata: { type: operation.type, reason } });
    return done;
  });
}

/** Clôture : plus aucun sujet vivant. Le coût resté sur la bande devient une perte. */
export async function closeFlock(
  db: Database,
  input: { flockId: number; note?: string; userId?: number },
  actingPermissions: PermissionSet,
): Promise<PoultryFlock> {
  guard(actingPermissions);
  return withTransaction(async () => {
    const { flock, indicators } = await openFlock(db, input.flockId);
    if (indicators.headcount > 0) throw new Error(t("volaille.errors.stillAlive", { headcount: indicators.headcount }));
    const writtenOffCost = Math.max(0, indicators.capital);
    if (writtenOffCost > 0) requirePermission(actingPermissions, "record_stock_losses");
    const done = await db
      .update(schema.poultryFlocks)
      .set({ closedAt: nowUtc(), closeNote: input.note?.trim() || null, writtenOffCost })
      .where(eq(schema.poultryFlocks.id, flock.id))
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "close_poultry_flock", entity: "poultry_flock", entityId: flock.id, metadata: { writtenOffCost } });
    return done;
  });
}

/**
 * Les dépenses rattachées suivent la page Dépenses : montant et date actuels, rien si la dépense a été supprimée.
 * (Les identifiants de dépense ne sont jamais réutilisés.)
 */
async function withLiveExpenses<T extends PoultryOperation>(db: Database, operations: T[]): Promise<(T & { expenseDeleted: boolean })[]> {
  const ids = [...new Set(operations.flatMap((o) => (o.expenseId == null ? [] : [o.expenseId])))];
  const expenses = await inChunks(ids, (chunk) => db.select().from(schema.expenses).where(inArray(schema.expenses.id, chunk)));
  const byId = new Map(expenses.map((e) => [e.id, e] as const));
  return operations.map((o) => {
    if (o.expenseId == null) return { ...o, expenseDeleted: false };
    const e = byId.get(o.expenseId);
    if (!e) return { ...o, cost: 0, expenseDeleted: true };
    return { ...o, cost: e.amount, day: e.expenseDate.slice(0, 10), note: e.note?.trim() || e.category, expenseDeleted: false };
  });
}

/** Dépenses déjà rattachées à une bande, quelle qu'elle soit : à ne plus proposer. */
export async function listAttachedExpenseIds(db: Database): Promise<number[]> {
  const rows = await db
    .select({ id: schema.poultryOperations.expenseId })
    .from(schema.poultryOperations)
    .where(and(eq(schema.poultryOperations.type, "expense"), isNull(schema.poultryOperations.cancelledAt)));
  return rows.flatMap((r) => (r.id == null ? [] : [r.id]));
}

export interface FlockView extends PoultryFlock {
  ageDays: number;
  indicators: FlockIndicators;
  result: FlockResult;
  /** Calibres d'œufs (un seul = bande simple). */
  eggVariantIds: number[];
  /** Calendrier de la bande, par date. */
  care: FlockCare[];
}

export async function listFlocks(db: Database, storeId: number): Promise<FlockView[]> {
  const flocks = await db.select().from(schema.poultryFlocks).where(eq(schema.poultryFlocks.storeId, storeId)).orderBy(desc(schema.poultryFlocks.id));
  if (flocks.length === 0) return [];
  const operations = await db
    .select()
    .from(schema.poultryOperations)
    .where(and(inArray(schema.poultryOperations.flockId, flocks.map((f) => f.id)), isNull(schema.poultryOperations.cancelledAt)));
  const live = await withLiveExpenses(db, operations);
  const results = await getFlockResults(db, operations);
  const care = await listCare(db, flocks.map((f) => f.id));
  const eggProducts = await Promise.all(flocks.map((f) => eggProductsOf(db, f)));
  return flocks.map((flock, index) => ({
    ...flock,
    eggVariantIds: eggProducts[index]!,
    care: care.filter((c) => c.flockId === flock.id),
    ageDays: flockAgeDays(flock.arrivalDate, flock.closedAt?.slice(0, 10) ?? todayISO()),
    indicators: computeFlockIndicators(flock.initialCount, flock.writtenOffCost, live.filter((o) => o.flockId === flock.id), flock.arrivalDate),
    result: results.get(flock.id) ?? { ...EMPTY_RESULT },
  }));
}

export interface OperationView extends PoultryOperation {
  productName: string | null;
  expenseDeleted: boolean;
}

/** Carnet d'une bande, annulations comprises, du plus récent au plus ancien. */
export async function listFlockOperations(db: Database, flockId: number): Promise<OperationView[]> {
  const rows = await db
    .select({ operation: schema.poultryOperations, productName: schema.products.name })
    .from(schema.poultryOperations)
    .leftJoin(schema.productVariants, eq(schema.productVariants.id, schema.poultryOperations.variantId))
    .leftJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.poultryOperations.flockId, flockId))
    .orderBy(desc(schema.poultryOperations.day), desc(schema.poultryOperations.id));
  return withLiveExpenses(db, rows.map((r) => ({ ...r.operation, productName: r.productName })));
}

// Bilan : coût porté par les bandes à la date demandée (saisies non annulées à cette date, moins les pertes de clôture).
registerBalanceAsset("volaille", async ({ db, utcTo }) => {
  const operations = await db
    .select()
    .from(schema.poultryOperations)
    .where(and(lte(schema.poultryOperations.createdAt, utcTo), or(isNull(schema.poultryOperations.cancelledAt), gt(schema.poultryOperations.cancelledAt, utcTo))));
  const closed = await db.select().from(schema.poultryFlocks).where(lte(schema.poultryFlocks.closedAt, utcTo));
  let amount = 0;
  for (const o of operations) {
    if (o.type === "chicks" || o.type === "feed" || o.type === "care") amount += o.cost;
    else if (o.type === "eggs" || o.type === "birds") amount -= o.cost;
  }
  for (const flock of closed) amount -= flock.writtenOffCost;
  return Math.abs(amount) > 0.005 ? { label: t("volaille.balanceAsset"), amount } : null;
});

// Compte de résultat : la perte d'une bande clôturée, à la date de sa clôture.
registerOtherIncome("volaille", async ({ db, utcFrom, utcTo }) => {
  const closed = await db
    .select()
    .from(schema.poultryFlocks)
    .where(and(gte(schema.poultryFlocks.closedAt, utcFrom), lte(schema.poultryFlocks.closedAt, utcTo)));
  const amount = closed.reduce((n, f) => n + f.writtenOffCost, 0);
  return amount > 0.005 ? [{ label: t("volaille.writeOffIncome"), amount: -amount }] : [];
});

// Aliment et poussins sans prix de vente : pas proposés à la caisse.
registerIngredientSource("volaille", async (db) =>
  (
    await db
      .select({ id: schema.poultryOperations.variantId })
      .from(schema.poultryOperations)
      .where(inArray(schema.poultryOperations.type, ["chicks", "feed", "care"]))
  ).flatMap((r) => (r.id == null ? [] : [r.id])),
);

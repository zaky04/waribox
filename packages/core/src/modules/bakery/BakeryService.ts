import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { seasonalOutlook, type SeasonalOutlook } from "../../domain/seasonality";
import { gridLabel } from "../../domain/variantGrid";
import { localDayEndUtc, localDayStartUtc, utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { checkApproval, requireApproval, verifyApprovalInput, type ApprovalInput } from "../../services/ApprovalService";
import { getDayMovementTotals } from "../../services/dayMovements";
import { logAction } from "../../services/AuditService";
import { registerIngredientSource } from "../../services/saleExtensions";
import {
  consumeStockFefo,
  createBatch,
  ensureLocationsForStore,
  getEffectiveBatchRemaining,
  getSellableQuantity,
  getStockLevels,
  recordMovement,
  recordStockLoss,
} from "../../services/StockService";

// Module « Boulangerie » — recettes, fournées et fin de journée.
//
// - Le stock est celui de WariBox : une fournée SORT les ingrédients (FEFO, depuis la réserve) et ENTRE le produit
//   fini (à la surface de vente) en un lot qui porte son COÛT DE REVIENT réel — la marge des rapports en profite.
// - Une recette = un produit fini (une variante) + des ingrédients PAR FOURNÉE + le nombre de pièces par fournée.
//   Elle peut avoir d'autres TAILLES (autres variantes) avec leur propre rendement : une fournée en fabrique UNE.
// - Aucune quantité n'est stockée en dehors du grand livre : produit, vendu et restant se recalculent.
// - Ces écritures ne sont pas répliquées vers un appareil relié : réservées au Maître (assertMasterOnly).
// - `completeProduction` ouvre sa propre transaction (non réentrante) : ne pas l'appeler depuis une autre.

export interface RecipeItemInput {
  ingredientVariantId: number;
  /** Quantité pour UNE fournée, dans l'unité du produit ingrédient. */
  quantity: number;
}

export interface RecipeSizeInput {
  outputVariantId: number;
  /** Pièces de cette taille obtenues pour une fournée. */
  yieldQuantity: number;
}

export interface RecipeInput {
  name: string;
  outputVariantId: number;
  /** Pièces obtenues pour une fournée. */
  yieldQuantity: number;
  /** Jours de vente du produit fini (null = pas de péremption suivie ; 0 = à vendre le jour même). */
  shelfLifeDays?: number | null;
  /** Produit intermédiaire (pâte, crème…) : non vendu, entre en réserve, sert d'ingrédient à d'autres recettes. */
  isIntermediate?: boolean;
  notes?: string;
  items: RecipeItemInput[];
  /** Autres tailles (absent = aucune). Pas pour un intermédiaire. */
  sizes?: RecipeSizeInput[];
  userId?: number;
}

// ---------------------------------------------------------------------------
// Calculs purs
// ---------------------------------------------------------------------------

export interface RecipeCostLine {
  quantity: number;
  unitCost: number;
}

/** Coût d'une fournée, d'une pièce, et marge à un prix de vente donné (prix TTC, comme partout dans WariBox). */
export function computeRecipeCost(lines: RecipeCostLine[], yieldQuantity: number, salePrice: number) {
  const costPerBatch = roundMoney(lines.reduce((sum, l) => sum + l.quantity * l.unitCost, 0));
  const costPerUnit = yieldQuantity > 0 ? roundMoney(costPerBatch / yieldQuantity) : 0;
  const marginPerUnit = roundMoney(salePrice - costPerUnit);
  const marginPercent = salePrice > 0 ? Math.round((marginPerUnit / salePrice) * 1000) / 10 : 0;
  return { costPerBatch, costPerUnit, marginPerUnit, marginPercent };
}

/** Jour local « AAAA-MM-JJ » + n jours. */
export function addDaysISO(day: string, days: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return todayISO(new Date(y!, m! - 1, d! + days));
}

// ---------------------------------------------------------------------------
// Recettes
// ---------------------------------------------------------------------------

async function validateRecipe(db: Database, input: RecipeInput, ignoreRecipeId?: number): Promise<void> {
  if (!input.name.trim()) throw new Error(t("bakery.errors.nameRequired"));
  if (!(Number.isFinite(input.yieldQuantity) && input.yieldQuantity > 0)) throw new Error(t("bakery.errors.yieldInvalid"));
  if (input.shelfLifeDays != null && !(Number.isInteger(input.shelfLifeDays) && input.shelfLifeDays >= 0 && input.shelfLifeDays <= 365)) {
    throw new Error(t("bakery.errors.shelfLifeInvalid"));
  }
  if (input.items.length === 0) throw new Error(t("bakery.errors.itemsRequired"));
  const seen = new Set<number>();
  for (const item of input.items) {
    if (!(Number.isFinite(item.quantity) && item.quantity > 0)) throw new Error(t("bakery.errors.quantityInvalid"));
    if (item.ingredientVariantId === input.outputVariantId) throw new Error(t("bakery.errors.selfIngredient"));
    if (seen.has(item.ingredientVariantId)) throw new Error(t("bakery.errors.duplicateIngredient"));
    seen.add(item.ingredientVariantId);
  }
  const sizes = input.sizes ?? [];
  if (sizes.length > 0 && input.isIntermediate) throw new Error(t("bakery.errors.sizeIntermediate"));
  const outputs = [input.outputVariantId, ...sizes.map((z) => z.outputVariantId)];
  if (new Set(outputs).size !== outputs.length) throw new Error(t("bakery.errors.duplicateSize"));
  for (const size of sizes) {
    if (!(Number.isFinite(size.yieldQuantity) && size.yieldQuantity > 0)) throw new Error(t("bakery.errors.yieldInvalid"));
    if (seen.has(size.outputVariantId)) throw new Error(t("bakery.errors.selfIngredient"));
  }
  const variantIds = [...new Set([...outputs, ...seen])];
  const found = await db.select({ id: schema.productVariants.id }).from(schema.productVariants).where(inArray(schema.productVariants.id, variantIds));
  if (found.length !== variantIds.length) throw new Error(t("bakery.errors.productNotFound"));

  const recipes = await db.select().from(schema.bakeryRecipes);
  const allSizes = await db.select().from(schema.bakeryRecipeSizes);
  const allItems = await db.select().from(schema.bakeryRecipeItems);
  // Une variante n'est fabriquée que par une recette ou une taille.
  const taken = new Set([
    ...recipes.filter((r) => r.id !== ignoreRecipeId).map((r) => r.outputVariantId),
    ...allSizes.filter((z) => z.recipeId !== ignoreRecipeId).map((z) => z.outputVariantId),
  ]);
  if (outputs.some((id) => taken.has(id))) throw new Error(t("bakery.errors.recipeExists"));

  // Pas de boucle : une recette ne peut pas dépendre, directement ou par ses sous-recettes, d'un de ses produits.
  const ingredientsOf = new Map<number, number[]>(); // variante produite → variantes ingrédients
  for (const r of recipes) {
    if (r.id === ignoreRecipeId) continue;
    const ingredients = allItems.filter((i) => i.recipeId === r.id).map((i) => i.ingredientVariantId);
    for (const output of [r.outputVariantId, ...allSizes.filter((z) => z.recipeId === r.id).map((z) => z.outputVariantId)]) {
      ingredientsOf.set(output, ingredients);
    }
  }
  const visited = new Set<number>();
  const reaches = (variantId: number): boolean => {
    if (outputs.includes(variantId)) return true;
    if (visited.has(variantId)) return false;
    visited.add(variantId);
    return (ingredientsOf.get(variantId) ?? []).some(reaches);
  };
  if ([...seen].some(reaches)) throw new Error(t("bakery.errors.cycle"));
}

async function writeSizes(db: Database, recipeId: number, sizes: RecipeSizeInput[]): Promise<void> {
  await db.delete(schema.bakeryRecipeSizes).where(eq(schema.bakeryRecipeSizes.recipeId, recipeId));
  for (const size of sizes) {
    await db.insert(schema.bakeryRecipeSizes).values({ recipeId, outputVariantId: size.outputVariantId, yieldQuantity: size.yieldQuantity });
  }
}

export async function createRecipe(db: Database, input: RecipeInput, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  await validateRecipe(db, input);
  return withTransaction(async () => {
    const recipe = await db
      .insert(schema.bakeryRecipes)
      .values({
        name: input.name.trim(),
        outputVariantId: input.outputVariantId,
        yieldQuantity: input.yieldQuantity,
        shelfLifeDays: input.shelfLifeDays ?? null,
        isIntermediate: input.isIntermediate ?? false,
        notes: input.notes?.trim() || null,
      })
      .returning()
      .get();
    for (const item of input.items) {
      await db.insert(schema.bakeryRecipeItems).values({ recipeId: recipe.id, ingredientVariantId: item.ingredientVariantId, quantity: item.quantity });
    }
    await writeSizes(db, recipe.id, input.sizes ?? []);
    await logAction(db, { userId: input.userId, action: "create_bakery_recipe", entity: "bakery_recipe", entityId: recipe.id, metadata: { name: recipe.name, items: input.items.length } });
    return recipe;
  });
}

export async function updateRecipe(db: Database, recipeId: number, input: RecipeInput, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  await validateRecipe(db, input, recipeId);
  return withTransaction(async () => {
    const before = await db.select().from(schema.bakeryRecipes).where(eq(schema.bakeryRecipes.id, recipeId)).get();
    if (!before) throw new Error(t("bakery.errors.recipeNotFound"));
    const recipe = await db
      .update(schema.bakeryRecipes)
      .set({
        name: input.name.trim(),
        outputVariantId: input.outputVariantId,
        yieldQuantity: input.yieldQuantity,
        shelfLifeDays: input.shelfLifeDays ?? null,
        isIntermediate: input.isIntermediate ?? false,
        notes: input.notes?.trim() || null,
      })
      .where(eq(schema.bakeryRecipes.id, recipeId))
      .returning()
      .get();
    await db.delete(schema.bakeryRecipeItems).where(eq(schema.bakeryRecipeItems.recipeId, recipeId));
    for (const item of input.items) {
      await db.insert(schema.bakeryRecipeItems).values({ recipeId, ingredientVariantId: item.ingredientVariantId, quantity: item.quantity });
    }
    await writeSizes(db, recipeId, input.sizes ?? []);
    // Une fournée déjà faite garde SON coût réel : modifier la recette n'y touche pas.
    await logAction(db, {
      userId: input.userId,
      action: "update_bakery_recipe",
      entity: "bakery_recipe",
      entityId: recipeId,
      metadata: { before: { name: before.name, yieldQuantity: before.yieldQuantity }, after: { name: recipe.name, yieldQuantity: recipe.yieldQuantity }, items: input.items.length },
    });
    return recipe;
  });
}

export async function setRecipeActive(db: Database, recipeId: number, isActive: boolean, userId: number | undefined, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const recipe = await db.update(schema.bakeryRecipes).set({ isActive }).where(eq(schema.bakeryRecipes.id, recipeId)).returning().get();
  if (!recipe) throw new Error(t("bakery.errors.recipeNotFound"));
  await logAction(db, { userId, action: "set_bakery_recipe_active", entity: "bakery_recipe", entityId: recipeId, metadata: { isActive } });
  return recipe;
}

export interface RecipeIngredientView {
  ingredientVariantId: number;
  name: string;
  unit: string;
  quantity: number;
  /** Prix d'achat courant du produit ingrédient, ou coût de revient estimé de sa sous-recette (le coût réel d'une fournée vient des lots sortis). */
  unitCost: number;
  /** Cet ingrédient est le produit d'une autre recette (sous-recette). */
  isSubRecipe: boolean;
}

export interface RecipeSizeView {
  outputVariantId: number;
  outputName: string;
  yieldQuantity: number;
  salePrice: number;
  costPerUnit: number;
  marginPerUnit: number;
  marginPercent: number;
}

export interface RecipeView {
  id: number;
  name: string;
  outputVariantId: number;
  outputName: string;
  yieldQuantity: number;
  shelfLifeDays: number | null;
  notes: string | null;
  isActive: boolean;
  isIntermediate: boolean;
  salePrice: number;
  ingredients: RecipeIngredientView[];
  /** Autres tailles de la même pâte. */
  sizes: RecipeSizeView[];
  costPerBatch: number;
  costPerUnit: number;
  marginPerUnit: number;
  marginPercent: number;
}

export async function listRecipes(db: Database, options: { activeOnly?: boolean } = {}): Promise<RecipeView[]> {
  const recipes = await db.select().from(schema.bakeryRecipes).orderBy(schema.bakeryRecipes.name);
  const items = await db.select().from(schema.bakeryRecipeItems);
  const variantRows = await db
    .select({
      variantId: schema.productVariants.id,
      name: schema.products.name,
      unit: schema.products.unit,
      purchasePrice: schema.products.purchasePrice,
      salePrice: schema.products.salePrice,
      priceOverride: schema.productVariants.priceOverride,
      attributes: schema.productVariants.attributes,
    })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId));
  const variantById = new Map(variantRows.map((v) => [v.variantId, v] as const));
  const sizeRows = await db.select().from(schema.bakeryRecipeSizes).orderBy(schema.bakeryRecipeSizes.id);
  // Variante fabriquée (principale ou taille) → sa recette et son rendement.
  const recipeByOutput = new Map([
    ...recipes.map((r) => [r.outputVariantId, { id: r.id, yieldQuantity: r.yieldQuantity }] as const),
    ...sizeRows.map((z) => [z.outputVariantId, { id: z.recipeId, yieldQuantity: z.yieldQuantity }] as const),
  ]);
  const nameOfVariant = (id: number) => {
    const v = variantById.get(id);
    if (!v) return `#${id}`;
    const grid = gridLabel(v.attributes);
    return grid ? `${v.name} (${grid})` : v.name;
  };

  // Coût estimé d'une pièce : prix d'achat de la fiche, ou — pour un intermédiaire — coût de revient de SA recette
  // (récursif ; la validation interdit les boucles, la profondeur est bornée par prudence).
  const costMemo = new Map<number, number>();
  const unitCostOf = (variantId: number, depth = 0): number => {
    const sub = recipeByOutput.get(variantId);
    if (!sub || depth > 8) return variantById.get(variantId)?.purchasePrice ?? 0;
    if (costMemo.has(variantId)) return costMemo.get(variantId)!;
    const lines = items.filter((i) => i.recipeId === sub.id).map((i) => ({ quantity: i.quantity, unitCost: unitCostOf(i.ingredientVariantId, depth + 1) }));
    const cost = computeRecipeCost(lines, sub.yieldQuantity, 0).costPerUnit;
    costMemo.set(variantId, cost);
    return cost;
  };

  return recipes
    .filter((r) => (options.activeOnly ? r.isActive : true))
    .map((r) => {
      const out = variantById.get(r.outputVariantId);
      const ingredients: RecipeIngredientView[] = items
        .filter((i) => i.recipeId === r.id)
        .map((i) => {
          const v = variantById.get(i.ingredientVariantId);
          return {
            ingredientVariantId: i.ingredientVariantId,
            name: v?.name ?? `#${i.ingredientVariantId}`,
            unit: v?.unit ?? "unite",
            quantity: i.quantity,
            unitCost: unitCostOf(i.ingredientVariantId),
            isSubRecipe: recipeByOutput.has(i.ingredientVariantId),
          };
        });
      const salePrice = r.isIntermediate ? 0 : out ? (out.priceOverride ?? out.salePrice) : 0;
      const sizes = sizeRows
        .filter((z) => z.recipeId === r.id)
        .map((z) => {
          const v = variantById.get(z.outputVariantId);
          const price = v ? (v.priceOverride ?? v.salePrice) : 0;
          const { costPerUnit, marginPerUnit, marginPercent } = computeRecipeCost(ingredients, z.yieldQuantity, price);
          return { outputVariantId: z.outputVariantId, outputName: nameOfVariant(z.outputVariantId), yieldQuantity: z.yieldQuantity, salePrice: price, costPerUnit, marginPerUnit, marginPercent };
        });
      return {
        sizes,
        id: r.id,
        name: r.name,
        outputVariantId: r.outputVariantId,
        outputName: nameOfVariant(r.outputVariantId),
        yieldQuantity: r.yieldQuantity,
        shelfLifeDays: r.shelfLifeDays,
        notes: r.notes,
        isActive: r.isActive,
        isIntermediate: r.isIntermediate,
        salePrice,
        ingredients,
        ...computeRecipeCost(ingredients, r.yieldQuantity, salePrice),
      };
    });
}

// ---------------------------------------------------------------------------
// Fournées
// ---------------------------------------------------------------------------

export interface PlanProductionInput {
  recipeId: number;
  storeId: number;
  /** Nombre de fournées (fractionnaire accepté : une demi-fournée). */
  batches: number;
  /** Taille à fabriquer (absent = le produit principal). */
  outputVariantId?: number;
  plannedFor?: string;
  note?: string;
  userId?: number;
}

export async function planProduction(db: Database, input: PlanProductionInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  if (!(Number.isFinite(input.batches) && input.batches > 0)) throw new Error(t("bakery.errors.batchesInvalid"));
  const recipe = await db.select().from(schema.bakeryRecipes).where(eq(schema.bakeryRecipes.id, input.recipeId)).get();
  if (!recipe) throw new Error(t("bakery.errors.recipeNotFound"));
  if (!recipe.isActive) throw new Error(t("bakery.errors.recipeInactive"));
  const outputVariantId = input.outputVariantId ?? recipe.outputVariantId;
  let yieldQuantity = recipe.yieldQuantity;
  if (outputVariantId !== recipe.outputVariantId) {
    const size = await db.select().from(schema.bakeryRecipeSizes).where(and(eq(schema.bakeryRecipeSizes.recipeId, recipe.id), eq(schema.bakeryRecipeSizes.outputVariantId, outputVariantId))).get();
    if (!size) throw new Error(t("bakery.errors.sizeNotFound"));
    yieldQuantity = size.yieldQuantity;
  }
  const production = await db
    .insert(schema.bakeryProductions)
    .values({
      storeId: input.storeId,
      recipeId: recipe.id,
      outputVariantId,
      batches: input.batches,
      plannedQuantity: roundQuantity(yieldQuantity * input.batches),
      plannedFor: input.plannedFor ?? todayISO(),
      note: input.note?.trim() || null,
      createdBy: input.userId,
    })
    .returning()
    .get();
  await logAction(db, { userId: input.userId, action: "plan_bakery_production", entity: "bakery_production", entityId: production.id, metadata: { recipe: recipe.name, batches: input.batches, plannedQuantity: production.plannedQuantity } });
  return production;
}

const roundQuantity = (n: number) => Math.round(n * 1000) / 1000;

export interface CompleteProductionInput {
  productionId: number;
  /** Pièces réellement obtenues (défaut : la quantité prévue). */
  producedQuantity?: number;
  /** Compléter avec des ingrédients périmés quand le frais ne suffit pas : exige l'accord d'un responsable. */
  useExpired?: boolean;
  approval?: ApprovalInput;
  userId?: number;
}

/** Le frais ne suffit pas, le périmé compléterait : rien n'est sorti tant qu'un responsable ne l'a pas demandé. */
export class ExpiredIngredientsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpiredIngredientsError";
  }
}

interface ExpiredConsent {
  allowed: boolean;
  verifiedApproverId: number | null;
  permissions: PermissionSet;
}

/**
 * Réalise une fournée : sort les ingrédients (lots frais d'abord, FEFO, réserve), entre le produit fini (surface de vente) dans un lot au
 * coût de revient réel. Tout ou rien : un ingrédient manquant annule l'ensemble, et une fournée déjà faite ne se refait pas.
 */
export async function completeProduction(db: Database, input: CompleteProductionInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  // Code du responsable vérifié hors transaction (son compteur d'essais doit survivre à un refus).
  const verifiedApproverId = input.useExpired ? await verifyApprovalInput(db, input.userId, input.approval) : null;
  const expired: ExpiredConsent = { allowed: input.useExpired ?? false, verifiedApproverId, permissions: actingPermissions };

  return withTransaction(async () => {
    const production = await db.select().from(schema.bakeryProductions).where(eq(schema.bakeryProductions.id, input.productionId)).get();
    if (!production) throw new Error(t("bakery.errors.productionNotFound"));
    if (production.status !== "planned") throw new Error(t("bakery.errors.productionNotPlanned"));
    const produced = input.producedQuantity ?? production.plannedQuantity;
    if (!(Number.isFinite(produced) && produced > 0)) throw new Error(t("bakery.errors.producedInvalid"));
    return completeInTx(db, production, produced, input.userId, 0, expired);
  });
}

const MAX_SUBRECIPE_DEPTH = 6;

/** Recette active qui fabrique cette variante (produit principal ou taille), avec le rendement correspondant. */
async function producerOf(db: Database, variantId: number): Promise<{ id: number; yieldQuantity: number } | undefined> {
  const main = await db
    .select()
    .from(schema.bakeryRecipes)
    .where(and(eq(schema.bakeryRecipes.outputVariantId, variantId), eq(schema.bakeryRecipes.isActive, true)))
    .get();
  if (main) return main;
  return db
    .select({ id: schema.bakeryRecipes.id, yieldQuantity: schema.bakeryRecipeSizes.yieldQuantity })
    .from(schema.bakeryRecipeSizes)
    .innerJoin(schema.bakeryRecipes, eq(schema.bakeryRecipes.id, schema.bakeryRecipeSizes.recipeId))
    .where(and(eq(schema.bakeryRecipeSizes.outputVariantId, variantId), eq(schema.bakeryRecipes.isActive, true)))
    .get();
}

/**
 * Réalise une fournée DANS la transaction en cours (n'en ouvre pas). Si un ingrédient est lui-même le produit d'une
 * recette (sous-recette) et qu'il n'y en a pas assez en réserve, la fournée de l'intermédiaire manquant est faite
 * d'abord, automatiquement (récursif) : elle laisse sa propre ligne d'historique, rattachée à la fournée parente.
 * Un intermédiaire sort et entre en RÉSERVE ; un produit fini entre en surface de vente.
 */
async function completeInTx(
  db: Database,
  production: typeof schema.bakeryProductions.$inferSelect,
  produced: number,
  userId: number | undefined,
  depth: number,
  expired: ExpiredConsent,
) {
  if (depth > MAX_SUBRECIPE_DEPTH) throw new Error(t("bakery.errors.cycle"));
  const recipe = await db.select().from(schema.bakeryRecipes).where(eq(schema.bakeryRecipes.id, production.recipeId)).get();
  if (!recipe) throw new Error(t("bakery.errors.recipeNotFound"));
  const items = await db.select().from(schema.bakeryRecipeItems).where(eq(schema.bakeryRecipeItems.recipeId, recipe.id));
  const locations = await ensureLocationsForStore(db, production.storeId);
  const reserveBalance = async (variantId: number) =>
    (
      await db
        .select({ total: sql<number>`COALESCE(SUM(${schema.stockMovements.quantityDelta}), 0)` })
        .from(schema.stockMovements)
        .where(and(eq(schema.stockMovements.variantId, variantId), eq(schema.stockMovements.locationId, locations.reserve)))
        .get()
    )?.total ?? 0;
  // Ce qui est frais : le solde moins les lots périmés.
  const freshBalance = async (variantId: number) => (await getSellableQuantity(db, variantId, locations.reserve)).sellable;

  const products = await db
    .select({ variantId: schema.productVariants.id, name: schema.products.name, purchasePrice: schema.products.purchasePrice })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(inArray(schema.productVariants.id, items.map((i) => i.ingredientVariantId)));
  const productByVariant = new Map(products.map((p) => [p.variantId, p] as const));
  const needs = items.map((i) => ({ ...i, needed: roundQuantity(i.quantity * production.batches) }));

  // 1) Sous-recettes : fabriquer ce qui manque d'un intermédiaire (avant de toucher aux matières premières).
  for (const need of needs) {
    // Un intermédiaire périmé ne compte pas : on en refait du frais.
    const available = await freshBalance(need.ingredientVariantId);
    if (available + 1e-9 >= need.needed) continue;
    const sub = await producerOf(db, need.ingredientVariantId);
    if (!sub) continue; // matière première : le contrôle de manque ci-dessous le signalera
    const subBatches = batchesFor(need.needed - available, sub.yieldQuantity);
    const subProduction = await db
      .insert(schema.bakeryProductions)
      .values({
        storeId: production.storeId,
        recipeId: sub.id,
        outputVariantId: need.ingredientVariantId,
        batches: subBatches,
        plannedQuantity: roundQuantity(sub.yieldQuantity * subBatches),
        plannedFor: production.plannedFor,
        parentProductionId: production.id,
        note: recipe.name,
        createdBy: userId,
      })
      .returning()
      .get();
    await completeInTx(db, subProduction, subProduction.plannedQuantity, userId, depth + 1, expired);
  }

  // 2) Tout est vérifié AVANT de sortir quoi que ce soit : un manque se signale ingrédient par ingrédient.
  const shortages: string[] = [];
  for (const need of needs) {
    const available = await reserveBalance(need.ingredientVariantId);
    if (available + 1e-9 < need.needed) {
      shortages.push(t("bakery.errors.shortageLine", { name: productByVariant.get(need.ingredientVariantId)?.name ?? `#${need.ingredientVariantId}`, needed: need.needed, available: roundQuantity(available) }));
    }
  }
  if (shortages.length > 0) throw new Error(t("bakery.errors.shortage", { lines: shortages.join(" ; ") }));

  // Le frais ne suffit pas : le périmé ne sort qu'à la demande, avec l'accord d'un responsable.
  const fresh = new Map<number, number>();
  const stale: string[] = [];
  let staleValue = 0;
  for (const need of needs) {
    const available = Math.min(need.needed, await freshBalance(need.ingredientVariantId));
    fresh.set(need.ingredientVariantId, available);
    const missing = roundQuantity(need.needed - available);
    if (missing <= 0) continue;
    const product = productByVariant.get(need.ingredientVariantId);
    stale.push(t("bakery.errors.expiredLine", { name: product?.name ?? `#${need.ingredientVariantId}`, quantity: missing }));
    staleValue += missing * (product?.purchasePrice ?? 0);
  }
  let approvedBy: number | null = null;
  if (stale.length > 0) {
    if (!expired.allowed) throw new ExpiredIngredientsError(t("bakery.errors.expired", { lines: stale.join(" ; ") }));
    // Seuil à zéro : quel que soit le réglage des approbations, il faut un responsable.
    approvedBy = await checkApproval(db, { kind: "stock", amount: Math.max(0.01, roundMoney(staleValue)), userId, actingPermissions: expired.permissions, verifiedApproverId: expired.verifiedApproverId, thresholdOverride: 0 });
  }

  // 3) Sortie des ingrédients, au coût réel des lots sortis (repli : prix d'achat de la fiche).
  let ingredientCost = 0;
  for (const need of needs) {
    const out = {
      variantId: need.ingredientVariantId,
      locationId: locations.reserve,
      movementType: "adjustment" as const,
      referenceType: "bakery_production",
      referenceId: production.id,
      userId,
      note: recipe.name,
    };
    const freshQuantity = fresh.get(need.ingredientVariantId)!;
    const movements = freshQuantity > 0 ? await consumeStockFefo(db, { ...out, quantity: freshQuantity, includeExpired: false }) : [];
    // Le complément (accord donné ci-dessus) : les lots périmés, les seuls qui restent.
    const rest = roundQuantity(need.needed - freshQuantity);
    if (rest > 0) movements.push(...(await consumeStockFefo(db, { ...out, quantity: rest, includeExpired: true, approvedBy: approvedBy ?? undefined })));
    const batchIds = movements.map((m) => m.batchId).filter((id): id is number => id != null);
    const batches = batchIds.length > 0 ? await db.select().from(schema.stockBatches).where(inArray(schema.stockBatches.id, batchIds)) : [];
    const costByBatch = new Map(batches.map((b) => [b.id, b.unitCost] as const));
    const fallback = productByVariant.get(need.ingredientVariantId)?.purchasePrice ?? 0;
    for (const m of movements) {
      const unitCost = m.batchId != null ? (costByBatch.get(m.batchId) ?? fallback) : fallback;
      ingredientCost += -m.quantityDelta * unitCost;
    }
  }
  ingredientCost = roundMoney(ingredientCost);
  const unitCost = roundMoney(ingredientCost / produced);

  // 4) Entrée du produit : un lot au coût de revient, avec sa date limite éventuelle.
  const outputVariantId = production.outputVariantId ?? recipe.outputVariantId;
  const outputLocation = recipe.isIntermediate ? locations.reserve : locations.surface_vente;
  const batch = await createBatch(db, {
    variantId: outputVariantId,
    locationId: outputLocation,
    lotNumber: `BK-${production.id}`,
    expiryDate: recipe.shelfLifeDays != null ? addDaysISO(todayISO(), recipe.shelfLifeDays) : undefined,
    quantity: produced,
    unitCost,
  });
  await recordMovement(db, {
    variantId: outputVariantId,
    locationId: outputLocation,
    quantityDelta: produced,
    movementType: "adjustment",
    referenceType: "bakery_production",
    referenceId: production.id,
    batchId: batch.id,
    userId,
    note: recipe.name,
  });

  const done = await db
    .update(schema.bakeryProductions)
    .set({
      status: "done",
      producedQuantity: produced,
      ingredientCost,
      unitCost,
      stockBatchId: batch.id,
      doneBy: userId,
      doneAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(schema.bakeryProductions.id, production.id))
    .returning()
    .get();
  await logAction(db, {
    userId,
    action: "complete_bakery_production",
    entity: "bakery_production",
    entityId: production.id,
    metadata: { recipe: recipe.name, planned: production.plannedQuantity, produced, ingredientCost, unitCost, parent: production.parentProductionId ?? null, ...(stale.length > 0 ? { expiredIngredients: stale.join(" ; "), approvedBy: approvedBy ?? userId ?? null } : {}) },
  });
  return done;
}

export async function cancelProduction(db: Database, productionId: number, userId: number | undefined, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  return withTransaction(async () => {
    const production = await db.select().from(schema.bakeryProductions).where(eq(schema.bakeryProductions.id, productionId)).get();
    if (!production) throw new Error(t("bakery.errors.productionNotFound"));
    if (production.status !== "planned") throw new Error(t("bakery.errors.productionNotPlanned"));
    const cancelled = await db.update(schema.bakeryProductions).set({ status: "cancelled" }).where(eq(schema.bakeryProductions.id, productionId)).returning().get();
    await logAction(db, { userId, action: "cancel_bakery_production", entity: "bakery_production", entityId: productionId, metadata: {} });
    return cancelled;
  });
}

const CANCEL_REFERENCE = "bakery_production_cancel";

export interface CancelDoneProductionInput {
  productionId: number;
  reason: string;
  /** Corriger : replanifier la même fournée, à valider de nouveau avec les bonnes quantités. */
  replan?: boolean;
  userId?: number;
  approval?: ApprovalInput;
}

// La fournée a encore tout son produit : rien n'a été vendu, jeté, transféré, consommé ou compté en moins.
async function isOutputIntact(db: Database, production: typeof schema.bakeryProductions.$inferSelect): Promise<boolean> {
  if (production.stockBatchId == null) return false;
  const batch = await db.select().from(schema.stockBatches).where(eq(schema.stockBatches.id, production.stockBatchId)).get();
  if (!batch) return false;
  const remaining = await getEffectiveBatchRemaining(db, [batch.variantId]);
  return (remaining.get(batch.id) ?? 0) + 1e-9 >= (production.producedQuantity ?? 0);
}

// Mouvements inverses d'une fournée, puis des sous-fournées faites pour elle dont le produit est resté entier. SANS transaction.
async function reverseProduction(db: Database, production: typeof schema.bakeryProductions.$inferSelect, reason: string, userId: number | undefined, approvedBy: number | null) {
  const movements = await db
    .select()
    .from(schema.stockMovements)
    .where(and(eq(schema.stockMovements.referenceType, "bakery_production"), eq(schema.stockMovements.referenceId, production.id)))
    .orderBy(schema.stockMovements.id);
  for (const movement of movements) {
    await recordMovement(db, {
      variantId: movement.variantId,
      locationId: movement.locationId,
      quantityDelta: -movement.quantityDelta,
      movementType: "adjustment",
      referenceType: CANCEL_REFERENCE,
      referenceId: production.id,
      batchId: movement.batchId ?? undefined,
      userId,
      note: reason,
      approvedBy: approvedBy ?? undefined,
      syncId: `bk-${production.id}:rev:${movement.syncId ?? movement.id}`,
    });
  }
  await db
    .update(schema.bakeryProductions)
    .set({ status: "cancelled", cancelledAt: new Date().toISOString().replace("T", " ").slice(0, 19), cancelledBy: userId, cancelReason: reason })
    .where(eq(schema.bakeryProductions.id, production.id))
    .run();
  const children = await db
    .select()
    .from(schema.bakeryProductions)
    .where(and(eq(schema.bakeryProductions.parentProductionId, production.id), eq(schema.bakeryProductions.status, "done")));
  for (const child of children) if (await isOutputIntact(db, child)) await reverseProduction(db, child, reason, userId, approvedBy);
}

/**
 * Annule une fournée FAITE (erreur de saisie) : le produit ressort de son lot et les ingrédients reviennent dans les
 * leurs. Refusé dès que le produit a bougé. Rien n'est effacé : mouvements inverses datés du jour, motif obligatoire.
 */
export async function cancelDoneProduction(db: Database, input: CancelDoneProductionInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("bakery.errors.reasonRequired"));
  const found = await db.select().from(schema.bakeryProductions).where(eq(schema.bakeryProductions.id, input.productionId)).get();
  if (!found) throw new Error(t("bakery.errors.productionNotFound"));
  // Comme les autres corrections de stock : un responsable au-delà du seuil (code vérifié hors transaction).
  const approvedBy = await requireApproval(db, { kind: "stock", amount: found.ingredientCost ?? 0, userId: input.userId, actingPermissions, approval: input.approval });

  return withTransaction(async () => {
    const production = (await db.select().from(schema.bakeryProductions).where(eq(schema.bakeryProductions.id, input.productionId)).get())!;
    if (production.status !== "done") throw new Error(t("bakery.errors.productionNotDone"));
    if (!(await isOutputIntact(db, production))) throw new Error(t("bakery.errors.outputUsed"));
    await reverseProduction(db, production, reason, input.userId, approvedBy);
    if (input.replan) {
      await db.insert(schema.bakeryProductions).values({
        storeId: production.storeId,
        recipeId: production.recipeId,
        outputVariantId: production.outputVariantId,
        batches: production.batches,
        plannedQuantity: production.plannedQuantity,
        plannedFor: todayISO(),
        note: production.note,
        createdBy: input.userId,
      });
    }
    await logAction(db, { userId: input.userId, action: "cancel_done_bakery_production", entity: "bakery_production", entityId: production.id, metadata: { reason, ingredientCost: production.ingredientCost, approvedBy } });
  });
}

export interface ProductionView {
  id: number;
  recipeId: number;
  recipeName: string;
  /** Produit fabriqué, quand ce n'est pas le principal de la recette (autre taille). */
  sizeName: string | null;
  batches: number;
  plannedQuantity: number;
  producedQuantity: number | null;
  status: string;
  plannedFor: string | null;
  ingredientCost: number | null;
  unitCost: number | null;
  doneAt: string | null;
  /** Motif, quand une fournée faite a été annulée. */
  cancelReason: string | null;
  /** Fournée d'un intermédiaire déclenchée automatiquement par cette fournée parente (null = fournée demandée). */
  parentProductionId: number | null;
}

export async function listProductions(
  db: Database,
  filters: { storeId?: number; status?: "planned" | "done" | "cancelled"; limit?: number } = {},
): Promise<ProductionView[]> {
  const conditions = [];
  if (filters.storeId != null) conditions.push(eq(schema.bakeryProductions.storeId, filters.storeId));
  if (filters.status) conditions.push(eq(schema.bakeryProductions.status, filters.status));
  const rows = await db
    .select({ p: schema.bakeryProductions, recipeName: schema.bakeryRecipes.name, main: schema.bakeryRecipes.outputVariantId })
    .from(schema.bakeryProductions)
    .innerJoin(schema.bakeryRecipes, eq(schema.bakeryRecipes.id, schema.bakeryProductions.recipeId))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(schema.bakeryProductions.id))
    .limit(filters.limit ?? 100);
  const isSize = (p: { outputVariantId: number | null }, main: number) => p.outputVariantId != null && p.outputVariantId !== main;
  const sized = [...new Set(rows.filter(({ p, main }) => isSize(p, main)).map(({ p }) => p.outputVariantId!))];
  const variants = sized.length
    ? await db
        .select({ id: schema.productVariants.id, name: schema.products.name, attributes: schema.productVariants.attributes })
        .from(schema.productVariants)
        .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
        .where(inArray(schema.productVariants.id, sized))
    : [];
  const sizeNames = new Map(variants.map((v) => [v.id, gridLabel(v.attributes) ? `${v.name} (${gridLabel(v.attributes)})` : v.name] as const));
  return rows.map(({ p, recipeName, main }) => ({
    id: p.id,
    recipeId: p.recipeId,
    recipeName,
    sizeName: isSize(p, main) ? (sizeNames.get(p.outputVariantId!) ?? `#${p.outputVariantId}`) : null,
    batches: p.batches,
    plannedQuantity: p.plannedQuantity,
    producedQuantity: p.producedQuantity,
    status: p.status,
    plannedFor: p.plannedFor,
    ingredientCost: p.ingredientCost,
    unitCost: p.unitCost,
    doneAt: p.doneAt,
    cancelReason: p.cancelReason,
    parentProductionId: p.parentProductionId,
  }));
}

// ---------------------------------------------------------------------------
// Fin de journée : produit, vendu, restant (invendus)
// ---------------------------------------------------------------------------

export interface EndOfDayRow {
  recipeId: number;
  variantId: number;
  name: string;
  produced: number;
  sold: number;
  /** Stock actuel du produit fini dans la boutique (à la clôture, ce sont les invendus). */
  remaining: number;
  unitCost: number;
  salePrice: number;
}

interface Output {
  recipeId: number;
  recipeName: string;
  variantId: number;
  name: string;
  yieldQuantity: number;
  costPerUnit: number;
  salePrice: number;
  mainVariantId: number;
  ingredients: RecipeIngredientView[];
}

/** Produits finis vendus des recettes : le principal et chaque taille (les intermédiaires ne se vendent pas). */
function finishedOutputs(recipes: RecipeView[]): Output[] {
  return recipes
    .filter((r) => !r.isIntermediate)
    .flatMap((r) => {
      const base = { recipeId: r.id, recipeName: r.name, mainVariantId: r.outputVariantId, ingredients: r.ingredients };
      return [
        { ...base, variantId: r.outputVariantId, name: r.outputName, yieldQuantity: r.yieldQuantity, costPerUnit: r.costPerUnit, salePrice: r.salePrice },
        ...r.sizes.map((z) => ({ ...base, variantId: z.outputVariantId, name: z.outputName, yieldQuantity: z.yieldQuantity, costPerUnit: z.costPerUnit, salePrice: z.salePrice })),
      ];
    });
}

/** La fournée a fabriqué ce produit (les fournées d'avant les tailles : le principal). */
const produces = (p: { recipeId: number; outputVariantId: number | null }, output: Output) =>
  p.recipeId === output.recipeId && (p.outputVariantId ?? output.mainVariantId) === output.variantId;

/** Pour chaque produit fini d'une recette active : produit ce jour (local), vendu ce jour (net des retours), restant. */
export async function getEndOfDay(db: Database, storeId: number, day: string = todayISO()): Promise<EndOfDayRow[]> {
  const outputs = finishedOutputs(await listRecipes(db, { activeOnly: true }));
  if (outputs.length === 0) return [];
  const from = localDayStartUtc(day);
  const to = localDayEndUtc(day);
  const variantIds = outputs.map((o) => o.variantId);

  const productions = await db
    .select()
    .from(schema.bakeryProductions)
    .where(and(eq(schema.bakeryProductions.storeId, storeId), eq(schema.bakeryProductions.status, "done"), gte(schema.bakeryProductions.doneAt, from), lte(schema.bakeryProductions.doneAt, to)));

  const movements = await getDayMovementTotals(db, storeId, day, variantIds, ["sale", "return"]);
  const levels = await getStockLevels(db, storeId);

  return outputs.map((o) => {
    const sold = movements.filter((m) => m.variantId === o.variantId).reduce((n, m) => n - Number(m.total), 0);
    return {
      recipeId: o.recipeId,
      variantId: o.variantId,
      name: o.name,
      produced: productions.filter((p) => produces(p, o)).reduce((n, p) => n + (p.producedQuantity ?? 0), 0),
      sold: roundQuantity(sold),
      remaining: roundQuantity(levels.filter((l) => l.variantId === o.variantId).reduce((n, l) => n + l.quantity, 0)),
      unitCost: o.costPerUnit,
      salePrice: o.salePrice,
    };
  });
}

export interface RecordUnsoldInput {
  variantId: number;
  storeId: number;
  quantity: number;
  userId?: number;
  note?: string;
  approval?: ApprovalInput;
}

/** Sort des invendus du stock (motif « unsold »), depuis la surface de vente. Une ligne = une opération (approbation éventuelle par ligne). */
export async function recordUnsold(db: Database, input: RecordUnsoldInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  const locations = await ensureLocationsForStore(db, input.storeId);
  await recordStockLoss(
    db,
    { variantId: input.variantId, locationId: locations.surface_vente, quantity: input.quantity, reason: "unsold", note: input.note, userId: input.userId, approval: input.approval },
    actingPermissions,
  );
}

// ---------------------------------------------------------------------------
// Plan de production suggéré
// ---------------------------------------------------------------------------

export interface SuggestedPlanRow {
  /** Produit à fabriquer (principal ou taille) ; `name` l'affiche. */
  variantId: number;
  name: string;
  /** Coefficient de fête du jour visé (1 = aucun) et fêtes concernées. */
  seasonFactor: number;
  seasonEvents: SeasonalOutlook["events"];
  /** Invendus moyens par jour (retirés ou périmés) sur la période. */
  unsoldAverage: number;
  /** Arrondi à la demi-fournée INFÉRIEURE parce que les invendus habituels couvrent ce qui manquerait. */
  roundedDown: boolean;
  recipeId: number;
  recipeName: string;
  yieldQuantity: number;
  /** Ventes attendues ce jour-là (moyenne des mêmes jours de semaine récents ; repli : moyenne de tous les jours). */
  expectedSales: number;
  /** 'weekday' = moyenne des mêmes jours de semaine ; 'all' = moyenne de tous les jours ; 'none' = pas d'historique. */
  basis: "weekday" | "all" | "none";
  daysUsed: number;
  inStock: number;
  alreadyPlanned: number;
  /** Pièces restant à fabriquer = ventes attendues − stock − déjà planifié (jamais négatif). */
  toMake: number;
  /** Fournées à planifier : arrondi au demi supérieur. */
  suggestedBatches: number;
  /** Ingrédients qui manqueraient en réserve pour ces fournées (vide = tout est disponible). */
  shortages: Array<{ name: string; needed: number; available: number }>;
}

/** Moyenne des ventes sur les jours donnés (pur, testable). `soldByDay` : jour local → pièces vendues. */
export function expectedSalesFor(
  soldByDay: Map<string, number>,
  targetDay: string,
  firstDay: string | null,
  windowDays = 28,
  /** Coefficient de fête d'un jour : l'historique est ramené à un jour ordinaire, puis porté au jour visé. */
  factorOf: (day: string) => number = () => 1,
): { expected: number; basis: "weekday" | "all" | "none"; daysUsed: number } {
  if (!firstDay) return { expected: 0, basis: "none", daysUsed: 0 };
  const weekday = (d: string) => {
    const [y, m, dd] = d.split("-").map(Number);
    return new Date(y!, m! - 1, dd!).getDay();
  };
  const target = weekday(targetDay);
  const sameWeekday: string[] = [];
  const everyDay: string[] = [];
  for (let i = 1; i <= windowDays; i++) {
    const d = addDaysISO(targetDay, -i);
    if (d < firstDay) break; // avant la première vente/fournée : le produit n'existait pas encore
    everyDay.push(d);
    if (weekday(d) === target) sameWeekday.push(d);
  }
  const avg = (days: string[]) => (days.reduce((n, d) => n + (soldByDay.get(d) ?? 0) / factorOf(d), 0) / days.length) * factorOf(targetDay);
  if (sameWeekday.length > 0) return { expected: roundQuantity(avg(sameWeekday)), basis: "weekday", daysUsed: sameWeekday.length };
  if (everyDay.length > 0) return { expected: roundQuantity(avg(everyDay)), basis: "all", daysUsed: everyDay.length };
  return { expected: 0, basis: "none", daysUsed: 0 };
}

/** Fournées nécessaires pour produire `pieces` pièces, arrondies au demi supérieur. */
export function batchesFor(pieces: number, yieldQuantity: number): number {
  if (!(pieces > 0) || !(yieldQuantity > 0)) return 0;
  return Math.ceil((pieces / yieldQuantity) * 2 - 1e-9) / 2;
}

/**
 * Fournées à proposer pour `toMake` pièces : la demi-fournée supérieure ; mais si les invendus habituels (`unsold` par
 * jour) sont au moins égaux à ce que manquerait la demi-fournée inférieure, on propose celle-ci (jamais zéro).
 */
export function suggestBatches(toMake: number, yieldQuantity: number, unsold: number): { batches: number; roundedDown: boolean } {
  const up = batchesFor(toMake, yieldQuantity);
  const down = up - 0.5;
  if (down > 0 && unsold > 0 && toMake - down * yieldQuantity <= unsold + 1e-9) return { batches: down, roundedDown: true };
  return { batches: up, roundedDown: false };
}

/**
 * Matières premières nécessaires pour `batches` fournées d'une recette, sous-recettes développées. `stock` (modifié) est
 * le stock en réserve : un intermédiaire déjà fabriqué est consommé avant d'en refaire ; le manque se fabrique par
 * demi-fournée entière, comme à la production. Une boucle (interdite à la saisie) s'arrête à la profondeur 6.
 */
export function explodeRawNeeds(
  recipeByOutput: Map<number, { yieldQuantity: number; ingredients: Array<{ ingredientVariantId: number; quantity: number }> }>,
  ingredients: Array<{ ingredientVariantId: number; quantity: number }>,
  batches: number,
  stock: Map<number, number>,
  depth = 0,
  into: Map<number, number> = new Map(),
): Map<number, number> {
  for (const ing of ingredients) {
    const needed = ing.quantity * batches;
    const sub = recipeByOutput.get(ing.ingredientVariantId);
    if (!sub || depth >= 6) {
      into.set(ing.ingredientVariantId, (into.get(ing.ingredientVariantId) ?? 0) + needed);
      continue;
    }
    const have = Math.max(0, stock.get(ing.ingredientVariantId) ?? 0);
    const used = Math.min(have, needed);
    stock.set(ing.ingredientVariantId, have - used);
    const deficit = needed - used;
    if (deficit > 1e-9) explodeRawNeeds(recipeByOutput, sub.ingredients, batchesFor(deficit, sub.yieldQuantity), stock, depth + 1, into);
  }
  return into;
}

/**
 * Suggère quoi fabriquer pour `day` (défaut : aujourd'hui) : ventes attendues d'après l'historique des 4 dernières semaines,
 * corrigées des fêtes (`useSeasons`, voir seasonality.ts), moins ce qui est encore vendable en stock et ce qui est déjà
 * planifié ce jour-là ; les invendus habituels évitent d'arrondir au-dessus. C'est une aide : rien n'est planifié sans
 * action. La météo et les jours fériés civils ne sont pas pris en compte.
 */
export async function getSuggestedPlan(db: Database, storeId: number, day: string = todayISO(), options: { useSeasons?: boolean } = {}): Promise<SuggestedPlanRow[]> {
  const allRecipes = await listRecipes(db, { activeOnly: true });
  const outputs = finishedOutputs(allRecipes);
  if (outputs.length === 0) return [];
  const useSeasons = options.useSeasons ?? true;
  const factorOf = useSeasons ? (d: string) => seasonalOutlook(d, 1).factor : () => 1;
  const season = useSeasons ? seasonalOutlook(day, 1) : { factor: 1, events: [] };
  const windowDays = 28;
  const from = localDayStartUtc(addDaysISO(day, -windowDays));
  const locationRows = await db.select({ id: schema.stockLocations.id }).from(schema.stockLocations).where(eq(schema.stockLocations.storeId, storeId));
  const locationIds = locationRows.map((l) => l.id);
  const variantIds = outputs.map((o) => o.variantId);

  const movements = locationIds.length
    ? await db
        .select({ variantId: schema.stockMovements.variantId, qty: schema.stockMovements.quantityDelta, at: schema.stockMovements.createdAt, type: schema.stockMovements.movementType, reference: schema.stockMovements.referenceType })
        .from(schema.stockMovements)
        .where(
          and(
            inArray(schema.stockMovements.variantId, variantIds),
            inArray(schema.stockMovements.locationId, locationIds),
            inArray(schema.stockMovements.movementType, ["sale", "return", "loss"]),
            gte(schema.stockMovements.createdAt, from),
          ),
        )
    : [];
  const productions = await db
    .select()
    .from(schema.bakeryProductions)
    .where(and(eq(schema.bakeryProductions.storeId, storeId), inArray(schema.bakeryProductions.status, ["planned", "done"])));
  const reserve = (await ensureLocationsForStore(db, storeId)).reserve;
  // Réserve FRAÎCHE des ingrédients : un lot périmé n'est pas disponible pour une fournée.
  const freshReserve = new Map<number, number>();
  for (const variantId of new Set(allRecipes.flatMap((r) => r.ingredients.map((i) => i.ingredientVariantId)))) {
    freshReserve.set(variantId, (await getSellableQuantity(db, variantId, reserve)).sellable);
  }
  // Produit → sa recette (avec le rendement de CE produit), pour développer les besoins d'un ingrédient fabriqué.
  const recipeByOutput = new Map(
    allRecipes.flatMap((r) => [
      [r.outputVariantId, { yieldQuantity: r.yieldQuantity, ingredients: r.ingredients }] as const,
      ...r.sizes.map((z) => [z.outputVariantId, { yieldQuantity: z.yieldQuantity, ingredients: r.ingredients }] as const),
    ]),
  );
  const nameOf = new Map(allRecipes.flatMap((r) => r.ingredients.map((i) => [i.ingredientVariantId, i.name] as const)));

  const rows: SuggestedPlanRow[] = [];
  for (const o of outputs) {
    const soldByDay = new Map<string, number>();
    const unsoldByDay = new Map<string, number>();
    let firstDay: string | null = null;
    for (const m of movements.filter((x) => x.variantId === o.variantId)) {
      const d = utcToLocalDay(m.at);
      if (m.type === "loss") {
        // Invendus retirés ou périmés rebutés ; la casse et le vol ne disent rien de la demande.
        if (m.reference === "unsold" || m.reference === "expiry") unsoldByDay.set(d, (unsoldByDay.get(d) ?? 0) - m.qty);
        continue;
      }
      soldByDay.set(d, (soldByDay.get(d) ?? 0) - m.qty);
      if (!firstDay || d < firstDay) firstDay = d;
    }
    for (const p of productions.filter((x) => produces(x, o) && x.status === "done" && x.doneAt)) {
      const d = utcToLocalDay(p.doneAt!);
      if (!firstDay || d < firstDay) firstDay = d;
    }
    const { expected, basis, daysUsed } = expectedSalesFor(soldByDay, day, firstDay, windowDays, factorOf);
    let unsold = 0;
    let days = 0;
    for (let i = 1; firstDay && i <= windowDays; i++) {
      const d = addDaysISO(day, -i);
      if (d < firstDay) break;
      unsold += unsoldByDay.get(d) ?? 0;
      days += 1;
    }
    const unsoldAverage = days > 0 ? roundQuantity(unsold / days) : 0;
    // Le stock périmé ne se vendra pas : il ne compte pas comme déjà disponible.
    let inStock = 0;
    for (const locationId of locationIds) inStock += Math.max(0, (await getSellableQuantity(db, o.variantId, locationId)).sellable);
    inStock = roundQuantity(inStock);
    const alreadyPlanned = roundQuantity(productions.filter((p) => produces(p, o) && p.status === "planned" && p.plannedFor === day).reduce((n, p) => n + p.plannedQuantity, 0));
    const toMake = roundQuantity(Math.max(0, expected - inStock - alreadyPlanned));
    const { batches: suggestedBatches, roundedDown } = suggestBatches(toMake, o.yieldQuantity, unsoldAverage);

    const shortages: SuggestedPlanRow["shortages"] = [];
    if (suggestedBatches > 0) {
      // Besoins en matières premières, sous-recettes développées (l'intermédiaire déjà en réserve est déduit d'abord).
      const raw = explodeRawNeeds(recipeByOutput, o.ingredients, suggestedBatches, new Map(freshReserve));
      for (const [variantId, needed] of raw) {
        const available = roundQuantity(freshReserve.get(variantId) ?? 0);
        if (available + 1e-9 < needed) shortages.push({ name: nameOf.get(variantId) ?? `#${variantId}`, needed: roundQuantity(needed), available });
      }
    }
    // Une recette à plusieurs tailles nomme aussi le produit principal.
    rows.push({ recipeId: o.recipeId, recipeName: o.recipeName, variantId: o.variantId,
      name: o.variantId !== o.mainVariantId ? o.name : outputs.some((x) => x.recipeId === o.recipeId && x.variantId !== o.variantId) ? `${o.recipeName} — ${o.name}` : o.recipeName, yieldQuantity: o.yieldQuantity, expectedSales: roundQuantity(expected), basis, daysUsed, inStock, alreadyPlanned, toMake, suggestedBatches, roundedDown, unsoldAverage, seasonFactor: season.factor, seasonEvents: season.events, shortages });
  }
  return rows;
}

// Matières premières (écartées de la grille de vente sans prix) : ingrédients des recettes et produits intermédiaires.
registerIngredientSource("bakery", async (db) => {
  const items = await db.select({ id: schema.bakeryRecipeItems.ingredientVariantId }).from(schema.bakeryRecipeItems);
  const intermediates = await db
    .select({ id: schema.bakeryRecipes.outputVariantId })
    .from(schema.bakeryRecipes)
    .where(eq(schema.bakeryRecipes.isIntermediate, true));
  return [...items, ...intermediates].map((r) => r.id);
});

import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getStockLevels } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import {
  addDaysISO,
  completeProduction,
  createRecipe,
  expectedSalesFor,
  getEndOfDay,
  getSuggestedPlan,
  listProductions,
  listRecipes,
  planProduction,
  suggestBatches,
  updateRecipe,
} from "./BakeryService";

let device: TestDevice;
let biz: SeededBusiness;
let flour: number;
let baguette: number;
let half: number;
let other: number;
let recipeId: number;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const mk = async (name: string, salePrice: number, purchasePrice = 0, unit = "unite") =>
  (await createProduct(db(), { name, purchasePrice, salePrice, unit, createdBy: biz.admin.id }, perms())).defaultVariant.id;
const recipe = (outputVariantId: number, sizes: { outputVariantId: number; yieldQuantity: number }[] = [], shelfLifeDays: number | null = null) => ({
  name: "Pâte à pain",
  outputVariantId,
  yieldQuantity: 40,
  shelfLifeDays,
  items: [{ ingredientVariantId: flour, quantity: 10 }],
  sizes,
  userId: biz.admin.id,
});
const sell = (variantId: number, quantity: number, day: string) =>
  db().insert(schema.stockMovements).values({
    syncId: crypto.randomUUID(), variantId, locationId: biz.locations.surface, quantityDelta: -quantity, movementType: "sale", createdAt: `${day} 12:00:00`,
  });

beforeAll(async () => {
  device = await createDevice("boulangerie-tailles");
  biz = await seedBusiness(db());
  flour = await mk("Farine", 0, 500, "kg");
  baguette = await mk("Baguette", 200);
  half = await mk("Demi-baguette", 125);
  other = await mk("Brioche", 300);
  const supplierId = (await createSupplier(db(), { name: "Moulin", createdBy: biz.admin.id }, perms())).id;
  await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId: flour, quantity: 100, unitCost: 600 }], paymentMethod: "cash", storeId: biz.storeId }, perms());
  recipeId = (await createRecipe(db(), recipe(baguette, [{ outputVariantId: half, yieldQuantity: 75 }]), perms())).id;
});

afterAll(() => releaseDevices());

describe("boulangerie — tailles", () => {
  it("chaque taille a son rendement, son coût et sa marge", async () => {
    const [r] = await listRecipes(db());
    expect(r!.costPerUnit).toBe(125); // 10 kg × 500 / 40
    expect(r!.sizes).toEqual([expect.objectContaining({ outputName: "Demi-baguette", yieldQuantity: 75, costPerUnit: 66.67, marginPerUnit: 58.33 })]);
  });

  it("refuse une variante fabriquée deux fois et un produit qui n'est pas une taille", async () => {
    await expect(createRecipe(db(), recipe(half), perms())).rejects.toThrow();
    await expect(createRecipe(db(), recipe(other, [{ outputVariantId: baguette, yieldQuantity: 10 }]), perms())).rejects.toThrow();
    await expect(updateRecipe(db(), recipeId, recipe(baguette, [{ outputVariantId: baguette, yieldQuantity: 10 }]), perms())).rejects.toThrow();
    await expect(updateRecipe(db(), recipeId, recipe(baguette, [{ outputVariantId: half, yieldQuantity: 0 }]), perms())).rejects.toThrow();
    await expect(planProduction(db(), { recipeId, storeId: biz.storeId, batches: 1, outputVariantId: other }, perms())).rejects.toThrow(/taille/);
  });

  it("fabrique la taille demandée, au rendement de cette taille, et la compte à part en fin de journée", async () => {
    const planned = await planProduction(db(), { recipeId, storeId: biz.storeId, batches: 2, outputVariantId: half, userId: biz.admin.id }, perms());
    expect(planned.plannedQuantity).toBe(150);
    const done = await completeProduction(db(), { productionId: planned.id, userId: biz.admin.id }, perms());
    expect(done.unitCost).toBe(80); // 20 kg × 600 (coût du lot) / 150
    const levels = await getStockLevels(db(), biz.storeId);
    expect(levels.find((l) => l.variantId === half)?.quantity).toBe(150);
    expect(levels.find((l) => l.variantId === baguette)?.quantity ?? 0).toBe(0);
    expect((await listProductions(db(), { storeId: biz.storeId }))[0]!.sizeName).toBe("Demi-baguette");
    const rows = await getEndOfDay(db(), biz.storeId);
    expect(rows.find((r) => r.variantId === half)?.produced).toBe(150);
    expect(rows.find((r) => r.variantId === baguette)?.produced).toBe(0);
  });
});

describe("boulangerie — plan suggéré : fêtes et invendus", () => {
  // 25 décembre : Noël (coefficient 1,4 sur les 14 jours qui précèdent).
  const christmas = "2027-12-20"; // lundi, dans la période ; les lundis précédents hors période : 12-06, 11-29, 11-22

  it("ramène l'historique à un jour ordinaire puis applique le coefficient du jour visé", () => {
    const sold = new Map([["2027-12-13", 140], ["2027-12-06", 100]]);
    const factor = (d: string) => (d >= "2027-12-11" && d <= "2027-12-25" ? 1.4 : 1);
    expect(expectedSalesFor(sold, christmas, "2027-12-06", 28, factor).expected).toBe(140);
    expect(expectedSalesFor(sold, christmas, "2027-12-06", 28).expected).toBe(120);
  });

  it("gonfle la suggestion avant une fête, sauf si les fêtes sont décochées", async () => {
    for (const d of ["2027-12-06", "2027-11-29", "2027-11-22"]) await sell(baguette, 40, d);
    const row = async (useSeasons: boolean) =>
      (await getSuggestedPlan(db(), biz.storeId, christmas, { useSeasons })).find((r) => r.variantId === baguette)!;
    // Lundi 12-13 (en période, 0 vente) entre aussi dans la moyenne : (0 + 40 × 3) / 4 = 30, porté à 42.
    const withSeason = await row(true);
    expect(withSeason.seasonFactor).toBe(1.4);
    expect(withSeason.seasonEvents.map((e) => e.key)).toContain("christmas");
    expect(withSeason.expectedSales).toBe(42);
    const without = await row(false);
    expect(without.seasonFactor).toBe(1);
    expect(without.expectedSales).toBe(30);
  });

  it("n'arrondit à la demi-fournée inférieure que si les invendus couvrent le manque (jamais à zéro)", () => {
    expect(suggestBatches(42, 40, 0)).toEqual({ batches: 1.5, roundedDown: false });
    expect(suggestBatches(42, 40, 5)).toEqual({ batches: 1, roundedDown: true });
    expect(suggestBatches(55, 40, 5)).toEqual({ batches: 1.5, roundedDown: false });
    expect(suggestBatches(3, 40, 10)).toEqual({ batches: 0.5, roundedDown: false });
  });

  it("lit les invendus et les périmés (pas la casse) et ne compte pas le stock périmé comme disponible", async () => {
    const day = todayISO();
    const target = addDaysISO(day, 1);
    for (let i = 1; i <= 4; i++) await sell(other, 44, addDaysISO(target, -7 * i));
    await createRecipe(db(), { ...recipe(other), name: "Brioche" }, perms());
    const lose = (reason: string, quantity: number) =>
      db().insert(schema.stockMovements).values({
        syncId: crypto.randomUUID(), variantId: other, locationId: biz.locations.surface, quantityDelta: -quantity, movementType: "loss", referenceType: reason, createdAt: `${addDaysISO(target, -3)} 18:00:00`,
      });
    await lose("unsold", 100);
    await lose("expiry", 40);
    await lose("breakage", 500);
    // Un lot périmé hier, encore en rayon (900 pièces pour compenser les sorties injectées) : pas disponible à la vente.
    const batch = await db().insert(schema.stockBatches).values({ syncId: crypto.randomUUID(), variantId: other, locationId: biz.locations.surface, quantity: 900, expiryDate: addDaysISO(day, -1) }).returning().get();
    await db().insert(schema.stockMovements).values({ syncId: crypto.randomUUID(), variantId: other, locationId: biz.locations.surface, quantityDelta: 900, movementType: "adjustment", batchId: batch.id });
    const row = (await getSuggestedPlan(db(), biz.storeId, target, { useSeasons: false })).find((r) => r.variantId === other)!;
    expect(row.unsoldAverage).toBe(5); // (100 + 40) sur 28 jours
    expect(row.inStock).toBe(0);
  });
});

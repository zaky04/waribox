import { getIngredientVariants } from "../../services/saleExtensions";
import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSupplier } from "../../services/SuppliersService";
import { getStockLevels } from "../../services/StockService";
import {
  completeProduction,
  createRecipe,
  explodeRawNeeds,
  getEndOfDay,
  getSuggestedPlan,
  listProductions,
  listRecipes,
  planProduction,
  updateRecipe,
} from "./BakeryService";

// Sous-recettes : « pâte » (intermédiaire, en kg, rendement 20) → « pain » (produit fini, rendement 40, 10 kg de pâte).
// Pâte : 14 kg de farine (600) + 0,2 kg de levure (1000) = 8 600 → 430 le kg.
// Pain : 10 kg de pâte (4 300) + 40 sachets (10) = 4 700 → 117,5 la pièce.

let device: TestDevice;
let biz: SeededBusiness;
let flour: number, yeast: number, bag: number, dough: number, bread: number;
let doughRecipe: number, breadRecipe: number;

const stock = async (variantId: number, location: number) =>
  (await getStockLevels(device.db!, biz.storeId)).find((l) => l.variantId === variantId && l.locationId === location)?.quantity ?? 0;
const perm = () => biz.admin.permissions;

beforeAll(async () => {
  device = await createDevice("sous-recettes");
  const db = device.db!;
  biz = await seedBusiness(db);
  const mk = async (name: string, purchasePrice: number, salePrice: number, unit = "unite") =>
    (await createProduct(db, { name, purchasePrice, salePrice, unit, createdBy: biz.admin.id }, perm())).defaultVariant.id;
  flour = await mk("Farine", 600, 0, "kg");
  yeast = await mk("Levure", 1000, 0, "kg");
  bag = await mk("Sachet", 10, 0);
  dough = await mk("Pâte", 0, 0, "kg");
  bread = await mk("Pain", 0, 150);
  const supplierId = (await createSupplier(db, { name: "Moulin", createdBy: biz.admin.id }, perm())).id;
  await createPurchase(
    db,
    { userId: biz.admin.id, supplierId, items: [{ variantId: flour, quantity: 100, unitCost: 600 }, { variantId: yeast, quantity: 5, unitCost: 1000 }, { variantId: bag, quantity: 200, unitCost: 10 }], paymentMethod: "cash", storeId: biz.storeId },
    perm(),
  );
  doughRecipe = (await createRecipe(db, { name: "Pâte", outputVariantId: dough, yieldQuantity: 20, isIntermediate: true, shelfLifeDays: 1, items: [{ ingredientVariantId: flour, quantity: 14 }, { ingredientVariantId: yeast, quantity: 0.2 }] }, perm())).id;
  breadRecipe = (await createRecipe(db, { name: "Pain", outputVariantId: bread, yieldQuantity: 40, shelfLifeDays: 0, items: [{ ingredientVariantId: dough, quantity: 10 }, { ingredientVariantId: bag, quantity: 40 }] }, perm())).id;
});
afterAll(releaseDevices);

describe("sous-recettes — coût estimé et boucles", () => {
  it("le coût estimé du pain intègre le coût de revient de la pâte", async () => {
    const recipes = await listRecipes(device.db!);
    const bread_ = recipes.find((r) => r.id === breadRecipe)!;
    const doughLine = bread_.ingredients.find((i) => i.ingredientVariantId === dough)!;
    expect(doughLine.isSubRecipe).toBe(true);
    expect(doughLine.unitCost).toBe(430);
    expect(bread_.costPerBatch).toBe(4700);
    expect(bread_.costPerUnit).toBe(117.5);
    const doughView = recipes.find((r) => r.id === doughRecipe)!;
    expect(doughView.isIntermediate).toBe(true);
    expect(doughView.salePrice).toBe(0);
  });

  it("refuse une boucle : directe, ou par une sous-recette", async () => {
    const db = device.db!;
    // la pâte ne peut pas dépendre du pain (pain → pâte → pain)
    await expect(
      updateRecipe(db, doughRecipe, { name: "Pâte", outputVariantId: dough, yieldQuantity: 20, isIntermediate: true, items: [{ ingredientVariantId: bread, quantity: 1 }] }, perm()),
    ).rejects.toThrow(/boucle|loop|dépend|depend/i);
    // une recette qui produit la farine à partir du pain boucle aussi (pain → pâte → farine → pain)
    await expect(createRecipe(db, { name: "Farine", outputVariantId: flour, yieldQuantity: 1, items: [{ ingredientVariantId: bread, quantity: 1 }] }, perm())).rejects.toThrow();
  });
});

describe("sous-recettes — fournées", () => {
  it("une fournée de pain fabrique d'abord la pâte manquante, la consomme, et le pain porte le coût cumulé", async () => {
    const db = device.db!;
    const p = await planProduction(db, { recipeId: breadRecipe, storeId: biz.storeId, batches: 1 }, perm());
    const done = await completeProduction(db, { productionId: p.id, userId: biz.admin.id }, perm());
    // pâte : 10 kg manquants → une demi-fournée (10 kg), 7 kg de farine, 0,1 kg de levure
    expect(await stock(flour, biz.locations.reserve)).toBe(93);
    expect(await stock(yeast, biz.locations.reserve)).toBeCloseTo(4.9, 6);
    expect(await stock(dough, biz.locations.reserve)).toBe(0);
    expect(await stock(dough, biz.locations.surface)).toBe(0);
    expect(await stock(bread, biz.locations.surface)).toBe(40);
    expect(done.ingredientCost).toBe(4700);
    expect(done.unitCost).toBe(117.5);
    const all = await listProductions(db);
    const sub = all.find((x) => x.parentProductionId === p.id)!;
    expect(sub.recipeName).toBe("Pâte");
    expect(sub.status).toBe("done");
    expect(sub.producedQuantity).toBe(10);
    expect(sub.unitCost).toBe(430);
  });

  it("un intermédiaire déjà en réserve est consommé avant d'en refaire", async () => {
    const db = device.db!;
    // une fournée de pâte faite à l'avance : 20 kg, en RÉSERVE
    const dp = await planProduction(db, { recipeId: doughRecipe, storeId: biz.storeId, batches: 1 }, perm());
    await completeProduction(db, { productionId: dp.id }, perm());
    expect(await stock(dough, biz.locations.reserve)).toBe(20);
    const before = (await listProductions(db)).length;
    const p1 = await planProduction(db, { recipeId: breadRecipe, storeId: biz.storeId, batches: 1 }, perm());
    await completeProduction(db, { productionId: p1.id }, perm());
    expect(await stock(dough, biz.locations.reserve)).toBe(10);
    expect((await listProductions(db)).length).toBe(before + 1); // seule la fournée de pain : rien de fabriqué en plus
    // 2 fournées : 20 kg de pâte nécessaires, 10 en réserve → 10 de plus (une demi-fournée)
    const p2 = await planProduction(db, { recipeId: breadRecipe, storeId: biz.storeId, batches: 2 }, perm());
    await completeProduction(db, { productionId: p2.id }, perm());
    expect(await stock(dough, biz.locations.reserve)).toBe(0);
    expect(await stock(bread, biz.locations.surface)).toBe(160);
    expect(await stock(flour, biz.locations.reserve)).toBe(72);
  });

  it("manque de matière première en profondeur : tout est annulé, même la pâte déjà « fabriquée »", async () => {
    const db = device.db!;
    const before = (await listProductions(db)).length;
    const p = await planProduction(db, { recipeId: breadRecipe, storeId: biz.storeId, batches: 100 }, perm());
    await expect(completeProduction(db, { productionId: p.id }, perm())).rejects.toThrow(/Farine/);
    expect((await listProductions(db)).length).toBe(before + 1); // seule la fournée planifiée reste
    expect(await stock(flour, biz.locations.reserve)).toBe(72);
    expect(await stock(dough, biz.locations.reserve)).toBe(0);
    expect((await listProductions(db, { status: "planned" })).map((x) => x.id)).toContain(p.id);
  });
});

describe("sous-recettes — fin de journée et plan suggéré", () => {
  it("l'intermédiaire n'apparaît ni en fin de journée ni dans le plan suggéré", async () => {
    const db = device.db!;
    expect((await getEndOfDay(db, biz.storeId)).map((r) => r.variantId)).toEqual([bread]);
    expect((await getSuggestedPlan(db, biz.storeId)).map((r) => r.recipeId)).toEqual([breadRecipe]);
  });

  it("explodeRawNeeds développe la sous-recette et déduit l'intermédiaire en réserve", () => {
    const recipes = new Map([
      [dough, { yieldQuantity: 20, ingredients: [{ ingredientVariantId: flour, quantity: 14 }, { ingredientVariantId: yeast, quantity: 0.2 }] }],
    ]);
    const ing = [{ ingredientVariantId: dough, quantity: 10 }, { ingredientVariantId: bag, quantity: 40 }];
    // sans pâte en réserve : 2 fournées = 20 kg de pâte = 1 fournée de pâte
    const raw = explodeRawNeeds(recipes, ing, 2, new Map());
    expect(raw.get(flour)).toBe(14);
    expect(raw.get(yeast)).toBeCloseTo(0.2, 9);
    expect(raw.get(bag)).toBe(80);
    expect(raw.has(dough)).toBe(false);
    // avec 15 kg de pâte déjà faits : il manque 5 kg → une demi-fournée (7 kg de farine)
    const raw2 = explodeRawNeeds(recipes, ing, 2, new Map([[dough, 15]]));
    expect(raw2.get(flour)).toBe(7);
  });
});

describe("matières premières", () => {
  it("les ingrédients et la pâte intermédiaire sont signalés à la grille de vente, pas le pain", async () => {
    const ids = await getIngredientVariants(device.db!);
    for (const id of [flour, yeast, bag, dough]) expect(ids.has(id)).toBe(true);
    expect(ids.has(bread)).toBe(false);
  });
});

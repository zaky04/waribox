import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { setRelayDevice } from "../../domain/relayGuard";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSupplier } from "../../services/SuppliersService";
import { getStockLevels } from "../../services/StockService";
import {
  addDaysISO,
  batchesFor,
  expectedSalesFor,
  getSuggestedPlan,
  cancelProduction,
  completeProduction,
  computeRecipeCost,
  createRecipe,
  getEndOfDay,
  listProductions,
  listRecipes,
  planProduction,
  recordUnsold,
  setRecipeActive,
  updateRecipe,
} from "./BakeryService";

let device: TestDevice;
let biz: SeededBusiness;
let flour: number;
let sugar: number;
let bread: number;
let recipeId: number;

const stockOf = async (variantId: number, locationId: number) =>
  (await getStockLevels(device.db!, biz.storeId)).find((l) => l.variantId === variantId && l.locationId === locationId)?.quantity ?? 0;

beforeAll(async () => {
  device = await createDevice("boulangerie");
  const db = device.db!;
  biz = await seedBusiness(db);
  const mk = async (name: string, purchasePrice: number, salePrice: number, unit = "unite") =>
    (await createProduct(db, { name, purchasePrice, salePrice, unit, createdBy: biz.admin.id }, biz.admin.permissions)).defaultVariant.id;
  flour = await mk("Farine", 500, 0, "kg");
  sugar = await mk("Sucre", 800, 0, "kg");
  bread = await mk("Pain", 0, 150);
  const supplierId = (await createSupplier(db, { name: "Moulin", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  // Farine achetée à 600 le kg (≠ prix d'achat de la fiche) : le coût de revient doit suivre le LOT, pas la fiche.
  await createPurchase(
    db,
    { userId: biz.admin.id, supplierId, items: [{ variantId: flour, quantity: 50, unitCost: 600 }, { variantId: sugar, quantity: 2, unitCost: 800 }], paymentMethod: "cash", storeId: biz.storeId },
    biz.admin.permissions,
  );
  recipeId = (
    await createRecipe(
      db,
      { name: "Pain", outputVariantId: bread, yieldQuantity: 40, shelfLifeDays: 0, items: [{ ingredientVariantId: flour, quantity: 10 }, { ingredientVariantId: sugar, quantity: 0.5 }], userId: biz.admin.id },
      biz.admin.permissions,
    )
  ).id;
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("module boulangerie — calculs purs", () => {
  it("coût d'une fournée, d'une pièce et marge", () => {
    const c = computeRecipeCost([{ quantity: 10, unitCost: 500 }, { quantity: 0.5, unitCost: 800 }], 40, 150);
    expect(c.costPerBatch).toBe(5400);
    expect(c.costPerUnit).toBe(135);
    expect(c.marginPerUnit).toBe(15);
    expect(c.marginPercent).toBe(10);
  });
  it("rendement nul : pas de division par zéro", () => {
    expect(computeRecipeCost([{ quantity: 1, unitCost: 10 }], 0, 100).costPerUnit).toBe(0);
  });
  it("addDaysISO passe les fins de mois", () => {
    expect(addDaysISO("2026-12-30", 3)).toBe("2027-01-02");
  });
});

describe("module boulangerie — recettes", () => {
  it("liste la recette avec son coût estimé et sa marge", async () => {
    const r = (await listRecipes(device.db!))[0]!;
    expect(r.ingredients).toHaveLength(2);
    expect(r.costPerBatch).toBe(5400);
    expect(r.salePrice).toBe(150);
  });
  it("refuse une recette sans ingrédient, un rendement nul, un doublon et un ingrédient = produit fini", async () => {
    const base = { name: "X", outputVariantId: sugar, yieldQuantity: 1, items: [{ ingredientVariantId: flour, quantity: 1 }] };
    const p = biz.admin.permissions;
    await expect(createRecipe(device.db!, { ...base, items: [] }, p)).rejects.toThrow();
    await expect(createRecipe(device.db!, { ...base, yieldQuantity: 0 }, p)).rejects.toThrow();
    await expect(createRecipe(device.db!, { ...base, items: [{ ingredientVariantId: sugar, quantity: 1 }] }, p)).rejects.toThrow();
    await expect(createRecipe(device.db!, { ...base, items: [{ ingredientVariantId: flour, quantity: 1 }, { ingredientVariantId: flour, quantity: 2 }] }, p)).rejects.toThrow();
    // une seule recette par produit fini
    await expect(createRecipe(device.db!, { ...base, outputVariantId: bread }, p)).rejects.toThrow();
  });
  it("le caissier ne peut pas créer de recette", async () => {
    await expect(createRecipe(device.db!, { name: "Y", outputVariantId: sugar, yieldQuantity: 1, items: [{ ingredientVariantId: flour, quantity: 1 }] }, biz.cashier.permissions)).rejects.toThrow();
  });
});

describe("module boulangerie — fournées", () => {
  it("une fournée sort les ingrédients, entre le pain au coût du LOT et fixe sa date limite", async () => {
    const db = device.db!;
    const p = await planProduction(db, { recipeId, storeId: biz.storeId, batches: 2, userId: biz.admin.id }, biz.admin.permissions);
    expect(p.plannedQuantity).toBe(80);
    const flourBefore = await stockOf(flour, biz.locations.reserve);
    const done = await completeProduction(db, { productionId: p.id, producedQuantity: 78, userId: biz.admin.id }, biz.admin.permissions);
    expect(done.status).toBe("done");
    expect(await stockOf(flour, biz.locations.reserve)).toBe(flourBefore - 20);
    expect(await stockOf(bread, biz.locations.surface)).toBe(78);
    // 20 kg × 600 + 1 kg × 800 = 12 800 → 164,1 par pièce sur 78
    expect(done.ingredientCost).toBe(12800);
    expect(done.unitCost).toBeCloseTo(12800 / 78, 1);
    const batch = await db.select().from(schema.stockBatches).where(eq(schema.stockBatches.id, done.stockBatchId!)).get();
    expect(batch?.quantity).toBe(78);
    expect(batch?.unitCost).toBeCloseTo(12800 / 78, 1);
    expect(batch?.expiryDate).toBeTruthy();
  });

  it("une fournée déjà faite ne se refait pas ni ne s'annule", async () => {
    const db = device.db!;
    const done = (await listProductions(db, { status: "done" }))[0]!;
    await expect(completeProduction(db, { productionId: done.id }, biz.admin.permissions)).rejects.toThrow();
    await expect(cancelProduction(db, done.id, biz.admin.id, biz.admin.permissions)).rejects.toThrow();
  });

  it("un ingrédient manquant annule tout : aucun mouvement, la fournée reste à faire", async () => {
    const db = device.db!;
    // reste 30 kg de farine, 1 kg de sucre : 4 fournées en demandent 40 kg
    const p = await planProduction(db, { recipeId, storeId: biz.storeId, batches: 4, userId: biz.admin.id }, biz.admin.permissions);
    const before = { flour: await stockOf(flour, biz.locations.reserve), sugar: await stockOf(sugar, biz.locations.reserve), bread: await stockOf(bread, biz.locations.surface) };
    await expect(completeProduction(db, { productionId: p.id }, biz.admin.permissions)).rejects.toThrow(/Farine/);
    expect(await stockOf(flour, biz.locations.reserve)).toBe(before.flour);
    expect(await stockOf(sugar, biz.locations.reserve)).toBe(before.sugar);
    expect(await stockOf(bread, biz.locations.surface)).toBe(before.bread);
    expect((await listProductions(db, { status: "planned" })).map((x) => x.id)).toContain(p.id);
    await cancelProduction(db, p.id, biz.admin.id, biz.admin.permissions);
    expect((await listProductions(db, { status: "cancelled" })).map((x) => x.id)).toContain(p.id);
  });

  it("modifier la recette ne change pas le coût d'une fournée déjà faite", async () => {
    const db = device.db!;
    const done = (await listProductions(db, { status: "done" }))[0]!;
    await updateRecipe(db, recipeId, { name: "Pain", outputVariantId: bread, yieldQuantity: 40, shelfLifeDays: 0, items: [{ ingredientVariantId: flour, quantity: 12 }] }, biz.admin.permissions);
    expect((await listProductions(db, { status: "done" }))[0]!.ingredientCost).toBe(done.ingredientCost);
  });

  it("une recette désactivée ne se planifie plus", async () => {
    const db = device.db!;
    await setRecipeActive(db, recipeId, false, biz.admin.id, biz.admin.permissions);
    await expect(planProduction(db, { recipeId, storeId: biz.storeId, batches: 1 }, biz.admin.permissions)).rejects.toThrow();
    await setRecipeActive(db, recipeId, true, biz.admin.id, biz.admin.permissions);
  });

  it("refuse un nombre de fournées invalide", async () => {
    await expect(planProduction(device.db!, { recipeId, storeId: biz.storeId, batches: 0 }, biz.admin.permissions)).rejects.toThrow();
  });
});

describe("module boulangerie — fin de journée", () => {
  it("produit, vendu, restant ; les invendus sortent du stock", async () => {
    const db = device.db!;
    let row = (await getEndOfDay(db, biz.storeId)).find((r) => r.variantId === bread)!;
    expect(row.produced).toBe(78);
    expect(row.sold).toBe(0);
    expect(row.remaining).toBe(78);
    await recordUnsold(db, { variantId: bread, storeId: biz.storeId, quantity: 8, userId: biz.admin.id }, biz.admin.permissions);
    row = (await getEndOfDay(db, biz.storeId)).find((r) => r.variantId === bread)!;
    expect(row.remaining).toBe(70);
    const loss = await db.select().from(schema.stockMovements).where(eq(schema.stockMovements.movementType, "loss")).get();
    expect(loss?.referenceType).toBe("unsold");
    expect(loss?.quantityDelta).toBe(-8);
  });

  it("on ne peut pas sortir plus d'invendus qu'il n'en reste", async () => {
    await expect(recordUnsold(device.db!, { variantId: bread, storeId: biz.storeId, quantity: 9999, userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
  });
});

describe("module boulangerie — appareil relié", () => {
  it("lecture seule : recettes et fournées refusées", async () => {
    setRelayDevice(true);
    try {
      await expect(planProduction(device.db!, { recipeId, storeId: biz.storeId, batches: 1 }, biz.admin.permissions)).rejects.toThrow();
      await expect(createRecipe(device.db!, { name: "Z", outputVariantId: sugar, yieldQuantity: 1, items: [{ ingredientVariantId: flour, quantity: 1 }] }, biz.admin.permissions)).rejects.toThrow();
    } finally {
      setRelayDevice(false);
    }
  });
});

describe("module boulangerie — plan suggéré (calculs purs)", () => {
  it("batchesFor arrondit au demi supérieur", () => {
    expect(batchesFor(0, 40)).toBe(0);
    expect(batchesFor(40, 40)).toBe(1);
    expect(batchesFor(41, 40)).toBe(1.5);
    expect(batchesFor(61, 40)).toBe(2);
  });
  it("moyenne des mêmes jours de semaine, en ignorant la période avant le premier jour connu", () => {
    // 2026-12-14 est un lundi ; lundis précédents : 07, 11-30, 11-23, 11-16
    const sold = new Map([["2026-12-07", 100], ["2026-11-30", 60], ["2026-12-08", 5]]);
    const r = expectedSalesFor(sold, "2026-12-14", "2026-11-28");
    expect(r.basis).toBe("weekday");
    expect(r.daysUsed).toBe(2); // 12-07 et 11-30 seulement (les lundis plus anciens précèdent le 11-28)
    expect(r.expected).toBe(80);
  });
  it("repli sur tous les jours quand aucun même jour de semaine n'existe encore ; aucun historique = none", () => {
    const sold = new Map([["2026-12-12", 30]]);
    const r = expectedSalesFor(sold, "2026-12-14", "2026-12-12");
    expect(r.basis).toBe("all");
    expect(r.expected).toBe(15); // 12-12 (30) et 12-13 (0)
    expect(expectedSalesFor(new Map(), "2026-12-14", null).basis).toBe("none");
  });
});

describe("module boulangerie — plan suggéré (base réelle)", () => {
  it("sans historique de vente : rien à suggérer ; le stock et le planifié viennent en déduction", async () => {
    const db = device.db!;
    const rows = await getSuggestedPlan(db, biz.storeId);
    const row = rows.find((r) => r.recipeId === recipeId)!;
    // des fournées ont été faites aujourd'hui, mais aucune vente : attendu 0 → rien à faire
    expect(row.expectedSales).toBe(0);
    expect(row.toMake).toBe(0);
    expect(row.suggestedBatches).toBe(0);
  });

  it("avec des ventes passées le même jour de semaine : suggère ce qui manque et signale un ingrédient en rupture", async () => {
    const db = device.db!;
    // 3 lundis passés à 100 pièces vendues, injectés au grand livre (surface de vente)
    const target = "2026-12-14";
    for (const d of ["2026-12-07", "2026-11-30", "2026-11-23"]) {
      await db.insert(schema.stockMovements).values({
        syncId: crypto.randomUUID(), variantId: bread, locationId: biz.locations.surface, quantityDelta: -100, movementType: "sale",
        createdAt: `${d} 12:00:00`,
      });
    }
    const row = (await getSuggestedPlan(db, biz.storeId, target, { useSeasons: false })).find((r) => r.recipeId === recipeId)!;
    expect(row.basis).toBe("weekday");
    expect(row.expectedSales).toBe(100);
    // les 3 ventes injectées (−300) ont vidé le stock (78 − 8 − 300 < 0, ramené à 0) : tout est à fabriquer
    expect(row.inStock).toBe(0);
    expect(row.toMake).toBe(100);
    expect(row.suggestedBatches).toBe(2.5);
    // 2,5 fournées × 12 kg = 30 kg ; il reste exactement 30 kg en réserve : pas de rupture (cas limite)
    expect(row.shortages).toHaveLength(0);
    await planProduction(db, { recipeId, storeId: biz.storeId, batches: 3, plannedFor: target }, biz.admin.permissions);
    const short = (await getSuggestedPlan(db, biz.storeId, target, { useSeasons: false })).find((r) => r.recipeId === recipeId)!;
    expect(short.alreadyPlanned).toBe(120);
    expect(short.toMake).toBe(0);
  });

  it("signale l'ingrédient qui manquerait pour les fournées suggérées", async () => {
    const db = device.db!;
    // autre jour (mardi) à 200 pièces vendues : 5 fournées × 12 kg = 60 kg, il n'en reste que 30
    const target = "2026-12-15";
    // ventes passées, compensées par un ajustement pour ne pas toucher au stock actuel
    for (const d of ["2026-12-08", "2026-12-01", "2026-11-24"]) {
      await db.insert(schema.stockMovements).values({
        syncId: crypto.randomUUID(), variantId: bread, locationId: biz.locations.surface, quantityDelta: -200, movementType: "sale", createdAt: `${d} 13:00:00`,
      });
      await db.insert(schema.stockMovements).values({
        syncId: crypto.randomUUID(), variantId: bread, locationId: biz.locations.surface, quantityDelta: 200, movementType: "adjustment", createdAt: `${d} 13:01:00`,
      });
    }
    const row = (await getSuggestedPlan(db, biz.storeId, target, { useSeasons: false })).find((r) => r.recipeId === recipeId)!;
    expect(row.expectedSales).toBe(200);
    expect(row.suggestedBatches).toBe(5);
    expect(row.shortages).toEqual([{ name: "Farine", needed: 60, available: 30 }]);
  });
});

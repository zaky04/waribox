import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { createSale } from "../../services/SalesService";
import { getIngredientVariants } from "../../services/saleExtensions";
import { getStockLevels } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { listDishes, removeDishSheet, setDishSheet } from "./index";

let device: TestDevice;
let biz: SeededBusiness;
let tomato: number;
let oil: number;
let chicken: number;
let base: number; // préparation : 4 litres de base avec 2 kg de tomate et 1 l d'huile
let sauce: number; // préparation : 2 litres avec 1 litre de base
let dish: number; // 0,2 kg de poulet + 0,5 litre de sauce

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const qty = async (variantId: number) =>
  (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId).reduce((n, l) => n + l.quantity, 0);
const sheet = (dishVariantId: number, items: [number, number][], preparationYield?: number) =>
  setDishSheet(db(), { dishVariantId, items: items.map(([ingredientVariantId, quantity]) => ({ ingredientVariantId, quantity })), preparationYield, userId: biz.admin.id }, perms());

beforeAll(async () => {
  device = await createDevice("restaurant-preparations");
  biz = await seedBusiness(db());
  const mk = async (name: string, purchasePrice: number, salePrice: number, unit: string) =>
    (await createProduct(db(), { name, purchasePrice, salePrice, unit, createdBy: biz.admin.id }, perms())).defaultVariant.id;
  tomato = await mk("Tomate", 600, 0, "kg");
  oil = await mk("Huile", 1200, 0, "litre");
  chicken = await mk("Poulet", 3000, 0, "kg");
  base = await mk("Base tomate", 0, 0, "litre");
  sauce = await mk("Sauce", 0, 0, "litre");
  dish = await mk("Poulet sauce", 0, 2500, "unite");
  const supplierId = (await createSupplier(db(), { name: "Marche", createdBy: biz.admin.id }, perms())).id;
  await createPurchase(
    db(),
    { userId: biz.admin.id, supplierId, items: [{ variantId: tomato, quantity: 10, unitCost: 600 }, { variantId: oil, quantity: 5, unitCost: 1200 }, { variantId: chicken, quantity: 5, unitCost: 3000 }], paymentMethod: "cash", storeId: biz.storeId },
    perms(),
  );
  await sheet(base, [[tomato, 2], [oil, 1]], 4);
  await sheet(sauce, [[base, 1]], 2);
  await sheet(dish, [[chicken, 0.2], [sauce, 0.5]]);
});

afterAll(() => releaseDevices());

describe("restaurant — sous-fiches", () => {
  it("cumule le coût à travers deux niveaux, au rendement de chaque préparation", async () => {
    const all = await listDishes(db());
    const view = (id: number) => all.find((d) => d.dishVariantId === id)!;
    expect(view(base).costPerPortion).toBe(600); // (2×600 + 1×1200) / 4
    expect(view(sauce).costPerPortion).toBe(300); // 1×600 / 2
    expect(view(dish).costPerPortion).toBe(750); // 0,2×3000 + 0,5×300
    expect(view(dish).preparationYield).toBeNull();
    expect(view(sauce).preparationYield).toBe(2);
    expect(view(dish).ingredients.map((i) => i.isPreparation)).toEqual([false, true]);
    const hidden = await getIngredientVariants(db());
    expect(hidden.has(base)).toBe(true);
    expect(hidden.has(sauce)).toBe(true);
  });

  it("à la vente, sort les matières premières (jamais la préparation) et les rend au remboursement", async () => {
    const sale = await createSale(
      db(),
      { userId: biz.admin.id, saleMode: "pos", items: [{ variantId: dish, quantity: 4, unitPrice: 2500, taxRate: 0 }], paymentMethod: "cash", amountPaid: 10000, surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
      perms(),
    );
    // 4 plats = 2 l de sauce = 1 l de base = 0,5 kg de tomate + 0,25 l d'huile ; 0,8 kg de poulet.
    expect(await qty(tomato)).toBeCloseTo(9.5);
    expect(await qty(oil)).toBeCloseTo(4.75);
    expect(await qty(chicken)).toBeCloseTo(4.2);
    expect(await qty(sauce)).toBe(0);
    expect(await qty(base)).toBe(0);
    expect((await db().select().from(schema.stockMovements).where(eq(schema.stockMovements.variantId, sauce))).length).toBe(0);

    const [item] = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    await createRefund(db(), { saleId: sale.id, userId: biz.admin.id, items: [{ saleItemId: item!.id, quantity: 2, restock: true }], method: "cash", reason: "erreur" }, perms());
    expect(await qty(tomato)).toBeCloseTo(9.75);
    expect(await qty(chicken)).toBeCloseTo(4.6);
  });

  it("refuse les boucles, un plat comme ingrédient et le retrait d'une préparation utilisée", async () => {
    await expect(sheet(base, [[sauce, 1]], 4)).rejects.toThrow(/Boucle/);
    await expect(sheet(base, [[base, 1]], 4)).rejects.toThrow();
    await expect(sheet(sauce, [[dish, 1]], 2)).rejects.toThrow(/plat/i);
    // Une préparation utilisée ne peut ni redevenir un plat ni perdre sa fiche.
    await expect(sheet(sauce, [[base, 1]])).rejects.toThrow();
    await expect(removeDishSheet(db(), sauce, biz.admin.id, perms())).rejects.toThrow(/autres fiches/);
    await expect(sheet(sauce, [[base, 1]], 0)).rejects.toThrow();
    expect((await listDishes(db())).find((d) => d.dishVariantId === sauce)!.preparationYield).toBe(2);
    // Libre (plus utilisée), elle se retire avec son rendement.
    await removeDishSheet(db(), dish, biz.admin.id, perms());
    await removeDishSheet(db(), sauce, biz.admin.id, perms());
    expect((await db().select().from(schema.restaurantPreparations)).map((p) => p.variantId)).toEqual([base]);
  });
});

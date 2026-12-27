import { getIngredientVariants } from "../../services/saleExtensions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { setRelayDevice } from "../../domain/relayGuard";
import { createSale } from "../../services/SalesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSupplier } from "../../services/SuppliersService";
import { getStockLevels, transferStock } from "../../services/StockService";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import {
  addOrderLine,
  cancelOrder,
  getOrder,
  listDishes,
  listOpenOrders,
  openOrder,
  payOrder,
  removeDishSheet,
  removeOrderLine,
  sendToKitchen,
  setDishSheet,
} from "./index";

let device: TestDevice;
let biz: SeededBusiness;
let rice: number; // kg
let chicken: number; // kg
let beer: number; // boisson, vendue depuis son stock
let dish: number; // poulet-riz, 0,2 kg de riz + 0,3 kg de poulet
let sheetDish: number;

const qty = async (variantId: number, locationId: number) =>
  (await getStockLevels(device.db!, biz.storeId)).find((l) => l.variantId === variantId && l.locationId === locationId)?.quantity ?? 0;
const perms = () => biz.admin.permissions;

beforeAll(async () => {
  device = await createDevice("restaurant");
  const db = device.db!;
  biz = await seedBusiness(db);
  const mk = async (name: string, purchasePrice: number, salePrice: number, unit = "unite") =>
    (await createProduct(db, { name, purchasePrice, salePrice, unit, createdBy: biz.admin.id }, perms())).defaultVariant.id;
  rice = await mk("Riz", 1000, 0, "kg");
  chicken = await mk("Poulet", 3000, 0, "kg");
  beer = await mk("Biere", 400, 1000);
  dish = await mk("Poulet riz", 0, 2500);
  const supplierId = (await createSupplier(db, { name: "Marche", createdBy: biz.admin.id }, perms())).id;
  await createPurchase(
    db,
    { userId: biz.admin.id, supplierId, items: [{ variantId: rice, quantity: 10, unitCost: 1000 }, { variantId: chicken, quantity: 5, unitCost: 3000 }, { variantId: beer, quantity: 24, unitCost: 400 }], paymentMethod: "cash", storeId: biz.storeId },
    perms(),
  );
  await transferStock(db, { variantId: beer, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 24, userId: biz.admin.id }, perms());
  await setDishSheet(db, { dishVariantId: dish, items: [{ ingredientVariantId: rice, quantity: 0.2 }, { ingredientVariantId: chicken, quantity: 0.3 }], userId: biz.admin.id }, perms());
  sheetDish = dish;
});

afterAll(async () => {
  setRelayDevice(false);
  await releaseDevices();
});

describe("fiches techniques", () => {
  it("calcule le coût et la marge d'une portion à partir des ingrédients", async () => {
    const [d] = await listDishes(device.db!);
    expect(d!.dishVariantId).toBe(sheetDish);
    expect(d!.costPerPortion).toBe(1100); // 0,2×1000 + 0,3×3000
    expect(d!.marginPerPortion).toBe(1400);
    expect(d!.marginPercent).toBe(56);
  });

  it("refuse les fiches incohérentes", async () => {
    const db = device.db!;
    await expect(setDishSheet(db, { dishVariantId: beer, items: [], userId: 1 }, perms())).rejects.toThrow();
    await expect(setDishSheet(db, { dishVariantId: beer, items: [{ ingredientVariantId: beer, quantity: 1 }] }, perms())).rejects.toThrow();
    await expect(setDishSheet(db, { dishVariantId: beer, items: [{ ingredientVariantId: rice, quantity: 0 }] }, perms())).rejects.toThrow();
    // le riz sert d'ingrédient : il ne peut pas devenir un plat ; le plat ne peut pas servir d'ingrédient
    await expect(setDishSheet(db, { dishVariantId: rice, items: [{ ingredientVariantId: chicken, quantity: 1 }] }, perms())).rejects.toThrow();
    await expect(setDishSheet(db, { dishVariantId: beer, items: [{ ingredientVariantId: sheetDish, quantity: 1 }] }, perms())).rejects.toThrow();
  });

  it("exige la permission", async () => {
    await expect(setDishSheet(device.db!, { dishVariantId: beer, items: [{ ingredientVariantId: rice, quantity: 1 }] }, {})).rejects.toThrow();
  });
});

describe("commande par table", () => {
  it("une seule commande ouverte par table ; lignes identiques additionnées tant qu'elles ne sont pas parties", async () => {
    const db = device.db!;
    const order = await openOrder(db, { storeId: biz.storeId, tableLabel: " 4 ", userId: biz.admin.id }, perms());
    expect(order.tableLabel).toBe("4");
    await expect(openOrder(db, { storeId: biz.storeId, tableLabel: "4", userId: biz.admin.id }, perms())).rejects.toThrow();
    await addOrderLine(db, { orderId: order.id, variantId: sheetDish, quantity: 1 }, perms());
    await addOrderLine(db, { orderId: order.id, variantId: sheetDish, quantity: 1 }, perms());
    await addOrderLine(db, { orderId: order.id, variantId: sheetDish, quantity: 1, note: "sans piment" }, perms());
    const view = await getOrder(db, order.id);
    expect(view.lines.map((l) => l.quantity)).toEqual([2, 1]);
    expect(view.total).toBe(7500);
    await cancelOrder(db, { orderId: order.id, reason: "test", userId: biz.admin.id }, perms());
    expect(await listOpenOrders(db, biz.storeId)).toHaveLength(0);
    await expect(addOrderLine(db, { orderId: order.id, variantId: beer, quantity: 1 }, perms())).rejects.toThrow();
  });

  it("ticket cuisine : n'envoie que les lignes nouvelles, et une ligne partie ne se retire plus", async () => {
    const db = device.db!;
    const order = await openOrder(db, { storeId: biz.storeId, tableLabel: "Terrasse", userId: biz.admin.id }, perms());
    await addOrderLine(db, { orderId: order.id, variantId: sheetDish, quantity: 2, note: "sans piment" }, perms());
    const first = await sendToKitchen(db, order.id, biz.admin.id, perms());
    expect(first.lines).toEqual([{ name: "Poulet riz", quantity: 2, note: "sans piment" }]);
    await expect(sendToKitchen(db, order.id, biz.admin.id, perms())).rejects.toThrow();
    await addOrderLine(db, { orderId: order.id, variantId: beer, quantity: 1 }, perms());
    // même plat après envoi : nouvelle ligne, pas de fusion avec celle déjà partie
    await addOrderLine(db, { orderId: order.id, variantId: sheetDish, quantity: 1, note: "sans piment" }, perms());
    const second = await sendToKitchen(db, order.id, biz.admin.id, perms());
    expect(second.lines.map((l) => l.name)).toEqual(["Biere", "Poulet riz"]);
    const sentLine = (await getOrder(db, order.id)).lines[0]!;
    await expect(removeOrderLine(db, sentLine.id, perms())).rejects.toThrow();
    await cancelOrder(db, { orderId: order.id, reason: "test", userId: biz.admin.id }, perms());
  });
});

describe("encaissement", () => {
  it("vend le plat sans stock propre, sort les ingrédients du stock (réserve) et clôt la commande ; la boisson sort de son stock", async () => {
    const db = device.db!;
    const riceBefore = await qty(rice, biz.locations.reserve);
    const chickenBefore = await qty(chicken, biz.locations.reserve);
    const beerBefore = await qty(beer, biz.locations.surface) + (await qty(beer, biz.locations.reserve));
    const order = await openOrder(db, { storeId: biz.storeId, tableLabel: "7", userId: biz.admin.id }, perms());
    await addOrderLine(db, { orderId: order.id, variantId: sheetDish, quantity: 3 }, perms());
    await addOrderLine(db, { orderId: order.id, variantId: beer, quantity: 2 }, perms());
    const sale = await payOrder(db, { orderId: order.id, userId: biz.admin.id, paymentMethod: "cash" }, perms());
    expect(sale.total).toBe(3 * 2500 + 2 * 1000);

    expect(riceBefore - (await qty(rice, biz.locations.reserve))).toBeCloseTo(0.6, 6);
    expect(chickenBefore - (await qty(chicken, biz.locations.reserve))).toBeCloseTo(0.9, 6);
    // aucun mouvement de stock sur le plat lui-même
    expect(await db.select().from(schema.stockMovements).where(eq(schema.stockMovements.variantId, sheetDish))).toHaveLength(0);
    const beerAfter = (await qty(beer, biz.locations.surface)) + (await qty(beer, biz.locations.reserve));
    expect(beerBefore - beerAfter).toBe(2);

    const closed = await getOrder(db, order.id);
    expect(closed.status).toBe("paid");
    expect(closed.saleId).toBe(sale.id);
    // pas de double encaissement
    await expect(payOrder(db, { orderId: order.id, userId: biz.admin.id, paymentMethod: "cash" }, perms())).rejects.toThrow();
    expect(riceBefore - (await qty(rice, biz.locations.reserve))).toBeCloseTo(0.6, 6);
  });

  it("la clôture est relue dans la transaction de la vente : une vente rattachée à une commande déjà encaissée est refusée en bloc", async () => {
    const db = device.db!;
    const order = await openOrder(db, { storeId: biz.storeId, tableLabel: "20", userId: biz.admin.id }, perms());
    await addOrderLine(db, { orderId: order.id, variantId: sheetDish, quantity: 1 }, perms());
    await payOrder(db, { orderId: order.id, userId: biz.admin.id, paymentMethod: "cash" }, perms());
    const salesBefore = (await db.select().from(schema.sales)).length;
    const riceBefore = await qty(rice, biz.locations.reserve);
    await expect(
      createSale(
        db,
        { userId: biz.admin.id, saleMode: "pos", items: [{ variantId: sheetDish, quantity: 1, unitPrice: 2500 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, extensions: { restaurant: { orderId: order.id } } },
        perms(),
      ),
    ).rejects.toThrow();
    expect((await db.select().from(schema.sales)).length).toBe(salesBefore);
    expect(await qty(rice, biz.locations.reserve)).toBe(riceBefore);
  });

  it("les ingrédients manquants en réserve sont pris en surface de vente avant de passer en négatif", async () => {
    const db = device.db!;
    const flour = (await createProduct(db, { name: "Semoule", purchasePrice: 500, salePrice: 0, unit: "kg", createdBy: biz.admin.id }, perms())).defaultVariant.id;
    const supplierId = (await createSupplier(db, { name: "Grossiste", createdBy: biz.admin.id }, perms())).id;
    await createPurchase(db, { userId: biz.admin.id, supplierId, items: [{ variantId: flour, quantity: 3, unitCost: 500 }], paymentMethod: "cash", storeId: biz.storeId }, perms());
    await transferStock(db, { variantId: flour, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 2, userId: biz.admin.id }, perms());
    const couscous = (await createProduct(db, { name: "Couscous", purchasePrice: 0, salePrice: 2000, unit: "unite", createdBy: biz.admin.id }, perms())).defaultVariant.id;
    await setDishSheet(db, { dishVariantId: couscous, items: [{ ingredientVariantId: flour, quantity: 1 }] }, perms());
    const order = await openOrder(db, { storeId: biz.storeId, tableLabel: "21", userId: biz.admin.id }, perms());
    await addOrderLine(db, { orderId: order.id, variantId: couscous, quantity: 2.5 }, perms());
    await payOrder(db, { orderId: order.id, userId: biz.admin.id, paymentMethod: "cash" }, perms());
    // 1 kg en réserve puis 1,5 kg en surface
    expect(await qty(flour, biz.locations.reserve)).toBe(0);
    expect(await qty(flour, biz.locations.surface)).toBe(0.5);
  });

  it("un manque d'ingrédient ne bloque pas l'encaissement : le solde devient négatif", async () => {
    const db = device.db!;
    const order = await openOrder(db, { storeId: biz.storeId, tableLabel: "9", userId: biz.admin.id }, perms());
    await addOrderLine(db, { orderId: order.id, variantId: sheetDish, quantity: 100 }, perms());
    await payOrder(db, { orderId: order.id, userId: biz.admin.id, paymentMethod: "cash" }, perms());
    expect(await qty(rice, biz.locations.reserve)).toBeLessThan(0);
  });

  it("une commande vide ne s'encaisse pas ; un plat sans fiche garde son contrôle de stock", async () => {
    const db = device.db!;
    const order = await openOrder(db, { storeId: biz.storeId, tableLabel: "11", userId: biz.admin.id }, perms());
    await expect(payOrder(db, { orderId: order.id, userId: biz.admin.id, paymentMethod: "cash" }, perms())).rejects.toThrow();
    await addOrderLine(db, { orderId: order.id, variantId: beer, quantity: 500 }, perms());
    await expect(payOrder(db, { orderId: order.id, userId: biz.admin.id, paymentMethod: "cash" }, perms())).rejects.toThrow();
    expect((await getOrder(db, order.id)).status).toBe("open");
    await cancelOrder(db, { orderId: order.id, reason: "test", userId: biz.admin.id }, perms());
  });

  it("une fiche retirée rend au plat son contrôle de stock habituel", async () => {
    const db = device.db!;
    const d2 = (await createProduct(db, { name: "Salade", purchasePrice: 0, salePrice: 1500, unit: "unite", createdBy: biz.admin.id }, perms())).defaultVariant.id;
    await setDishSheet(db, { dishVariantId: d2, items: [{ ingredientVariantId: rice, quantity: 0.1 }] }, perms());
    await removeDishSheet(db, d2, biz.admin.id, perms());
    const order = await openOrder(db, { storeId: biz.storeId, tableLabel: "12", userId: biz.admin.id }, perms());
    await addOrderLine(db, { orderId: order.id, variantId: d2, quantity: 1 }, perms());
    await expect(payOrder(db, { orderId: order.id, userId: biz.admin.id, paymentMethod: "cash" }, perms())).rejects.toThrow();
    await cancelOrder(db, { orderId: order.id, reason: "test", userId: biz.admin.id }, perms());
  });
});

describe("appareil relié", () => {
  it("refuse les écritures du module", async () => {
    setRelayDevice(true);
    try {
      await expect(openOrder(device.db!, { storeId: biz.storeId, tableLabel: "R", userId: biz.admin.id }, perms())).rejects.toThrow();
      await expect(setDishSheet(device.db!, { dishVariantId: beer, items: [{ ingredientVariantId: rice, quantity: 1 }] }, perms())).rejects.toThrow();
    } finally {
      setRelayDevice(false);
    }
  });
});

describe("matières premières", () => {
  it("les ingrédients des fiches sont signalés à la grille de vente, pas les plats ni les boissons", async () => {
    const ids = await getIngredientVariants(device.db!);
    expect(ids.has(rice)).toBe(true);
    expect(ids.has(chicken)).toBe(true);
    expect(ids.has(beer)).toBe(false);
    expect(ids.has(sheetDish)).toBe(false);
  });
});

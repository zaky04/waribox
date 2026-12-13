import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@gestion-boutique/database";
import { and, eq } from "drizzle-orm";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { setRelayDevice } from "../../domain/relayGuard";
import { createSale } from "../../services/SalesService";
import { getLowStockProducts, getStockLevels, transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { getNothingToRestockVariants, getStockExemptVariants, registerRefundExtension } from "../../services/saleExtensions";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { addOrderLine, openOrder, payOrder, removeDishSheet, setDishSheet } from "./index";

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
let n = 0;
const perms = () => biz.admin.permissions;

beforeAll(async () => {
  device = await createDevice("restaurant-refund");
  biz = await seedBusiness(device.db!);
  supplierId = (await createSupplier(device.db!, { name: "Marche", createdBy: biz.admin.id }, perms())).id;
});
afterAll(releaseDevices);

const mk = async (purchasePrice: number, salePrice: number) =>
  (await createProduct(device.db!, { name: `P${++n}`, purchasePrice, salePrice, unit: "kg", createdBy: biz.admin.id }, perms())).defaultVariant.id;
const buy = (variantId: number, quantity: number, unitCost: number) =>
  createPurchase(device.db!, { userId: biz.admin.id, supplierId, items: [{ variantId, quantity, unitCost }], paymentMethod: "cash", storeId: biz.storeId }, perms());
const sheet = (dishVariantId: number, items: [number, number][]) =>
  setDishSheet(device.db!, { dishVariantId, items: items.map(([ingredientVariantId, quantity]) => ({ ingredientVariantId, quantity })) }, perms());
const stock = async (variantId: number) =>
  (await getStockLevels(device.db!, biz.storeId)).filter((l) => l.variantId === variantId).reduce((s, l) => s + l.quantity, 0);
const movements = (variantId: number) => device.db!.select().from(schema.stockMovements).where(eq(schema.stockMovements.variantId, variantId));

async function sell(lines: [number, number][]) {
  const db = device.db!;
  const order = await openOrder(db, { storeId: biz.storeId, tableLabel: `T${++n}`, userId: biz.admin.id }, perms());
  for (const [variantId, quantity] of lines) await addOrderLine(db, { orderId: order.id, variantId, quantity }, perms());
  const sale = await payOrder(db, { orderId: order.id, userId: biz.admin.id, paymentMethod: "cash" }, perms());
  const items = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
  return { sale, item: (v: number) => items.find((i) => i.variantId === v)!.id };
}
const refund = (saleId: number, items: { saleItemId: number; quantity: number; restock: boolean }[], extensions?: Record<string, unknown>) =>
  createRefund(device.db!, { saleId, items, reason: "retour", method: "cash", userId: biz.admin.id, extensions }, perms());

/** Plat à 1 kg de riz (deux lots à coûts différents) et 2 kg de poulet (un lot). */
async function kitchen() {
  const rice = await mk(1000, 0);
  const chicken = await mk(3000, 0);
  const dish = await mk(0, 2500);
  await buy(rice, 2, 800);
  await buy(rice, 10, 1200);
  await buy(chicken, 20, 3000);
  await sheet(dish, [[rice, 1], [chicken, 2]]);
  return { rice, chicken, dish };
}

/** Quantité restante par coût de lot. */
async function byCost(variantId: number) {
  const batches = await device.db!.select().from(schema.stockBatches).where(eq(schema.stockBatches.variantId, variantId));
  const rows = await movements(variantId);
  return Object.fromEntries(batches.map((b) => [b.unitCost, rows.filter((m) => m.batchId === b.id).reduce((s, m) => s + m.quantityDelta, 0)]));
}

describe("remboursement d'un plat", () => {
  it("sans remise en stock : le plat est consommé, rien ne revient", async () => {
    const { rice, chicken, dish } = await kitchen();
    const { sale, item } = await sell([[dish, 3]]);
    await refund(sale.id, [{ saleItemId: item(dish), quantity: 3, restock: false }]);
    expect(await stock(rice)).toBe(9);
    expect(await stock(chicken)).toBe(14);
    expect(await movements(dish)).toHaveLength(0);
  });

  it("avec remise en stock : les ingrédients retournent dans leurs lots (donc à leur coût), jamais le plat", async () => {
    const { rice, chicken, dish } = await kitchen();
    const { sale, item } = await sell([[dish, 3]]);
    expect(await byCost(rice)).toEqual({ 800: 0, 1200: 9 });
    await refund(sale.id, [{ saleItemId: item(dish), quantity: 3, restock: true }]);
    expect(await byCost(rice)).toEqual({ 800: 2, 1200: 10 });
    expect(await stock(chicken)).toBe(20);
    expect(await movements(dish)).toHaveLength(0);
  });

  it("remboursements partiels : au prorata des portions remises, sans rendre deux fois le même lot", async () => {
    const { rice, chicken, dish } = await kitchen();
    const { sale, item } = await sell([[dish, 4]]); // 2 kg du lot à 800 puis 2 kg du lot à 1200
    const one = (restock: boolean) => refund(sale.id, [{ saleItemId: item(dish), quantity: 1, restock }]);
    await one(true);
    expect(await byCost(rice)).toEqual({ 800: 1, 1200: 8 });
    await one(false); // ne compte pas dans ce qui a été rendu
    await one(true);
    expect(await byCost(rice)).toEqual({ 800: 2, 1200: 8 });
    await one(true); // franchit la limite de lot
    expect(await byCost(rice)).toEqual({ 800: 2, 1200: 9 });
    expect(await stock(chicken)).toBe(18);
  });

  it("ingrédient partagé : seul ce que le plat remboursé a sorti revient ; la boisson revient sur son stock", async () => {
    const { rice, chicken, dish } = await kitchen();
    const other = await mk(0, 1000);
    await sheet(other, [[rice, 3]]);
    const drink = await mk(400, 1000);
    await buy(drink, 6, 400);
    await transferStock(device.db!, { variantId: drink, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 6, userId: biz.admin.id }, perms());
    const { sale, item } = await sell([[dish, 1], [other, 2], [drink, 2]]);
    expect(await stock(rice)).toBe(5);
    await refund(sale.id, [{ saleItemId: item(dish), quantity: 1, restock: true }, { saleItemId: item(drink), quantity: 1, restock: true }]);
    expect(await stock(rice)).toBe(6);
    expect(await stock(chicken)).toBe(20);
    expect(await stock(drink)).toBe(5);
    expect(await movements(other)).toHaveLength(0);
  });

  it("la fiche modifiée puis retirée après la vente ne change pas ce qui est rendu", async () => {
    const { rice, chicken, dish } = await kitchen();
    const { sale, item } = await sell([[dish, 2]]);
    await sheet(dish, [[rice, 5]]);
    await removeDishSheet(device.db!, dish, biz.admin.id, perms());
    expect((await getStockExemptVariants(device.db!, [dish])).has(dish)).toBe(false);
    expect((await getStockExemptVariants(device.db!, [dish], sale.id)).has(dish)).toBe(true);
    // Un plat rend ses ingrédients : la case « Remettre en stock » reste proposée.
    expect((await getNothingToRestockVariants(device.db!, [dish], sale.id)).has(dish)).toBe(false);
    await refund(sale.id, [{ saleItemId: item(dish), quantity: 2, restock: true }]);
    expect(await stock(rice)).toBe(12);
    expect(await stock(chicken)).toBe(20);
    expect(await movements(dish)).toHaveLength(0);
  });

  const atTill = async (items: [number, number][]) => {
    const sale = await createSale(
      device.db!,
      { userId: biz.admin.id, saleMode: "pos", items: items.map(([variantId, quantity]) => ({ variantId, quantity, unitPrice: 2500 })), paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
      perms(),
    );
    const lines = await device.db!.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    return { sale, lines };
  };

  it("à la caisse (écran Ventes), un plat sort ses ingrédients, même sur deux lignes, et jamais lui-même", async () => {
    const { rice, chicken, dish } = await kitchen();
    await atTill([[dish, 1], [dish, 2]]);
    expect(await stock(rice)).toBe(9);
    expect(await stock(chicken)).toBe(14);
    expect(await movements(dish)).toHaveLength(0);
  });

  it("à la caisse, la remise en stock au remboursement marche comme à la table, fiche retirée comprise", async () => {
    const { rice, chicken, dish } = await kitchen();
    const { sale, lines } = await atTill([[dish, 3]]);
    await refund(sale.id, [{ saleItemId: lines[0]!.id, quantity: 1, restock: false }]);
    expect(await stock(rice)).toBe(9);
    await removeDishSheet(device.db!, dish, biz.admin.id, perms());
    await refund(sale.id, [{ saleItemId: lines[0]!.id, quantity: 2, restock: true }]);
    expect(await stock(rice)).toBe(11);
    expect(await stock(chicken)).toBe(18);
    expect(await movements(dish)).toHaveLength(0);
  });

  it("la commande par table ne sort ses ingrédients qu'une fois", async () => {
    const { rice, chicken, dish } = await kitchen();
    await sell([[dish, 3]]);
    expect(await stock(rice)).toBe(9);
    expect(await stock(chicken)).toBe(14);
  });

  it("appareil relié : une vente sans plat passe, une vente de plat (écritures du Maître) est refusée en bloc", async () => {
    const { rice, dish } = await kitchen();
    const drink = await mk(400, 1000);
    await buy(drink, 3, 400);
    await transferStock(device.db!, { variantId: drink, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 3, userId: biz.admin.id }, perms());
    setRelayDevice(true);
    try {
      await atTill([[drink, 1]]);
      await expect(atTill([[dish, 1]])).rejects.toThrow();
    } finally {
      setRelayDevice(false);
    }
    expect(await stock(drink)).toBe(2);
    expect(await stock(rice)).toBe(12);
  });

  it("vente sans étiquette par plat (ancienne version) : la remise en stock est refusée, le remboursement simple reste possible", async () => {
    const { rice, dish } = await kitchen();
    const { sale, item } = await sell([[dish, 1]]);
    await device.db!.update(schema.stockMovements).set({ note: null }).where(and(eq(schema.stockMovements.referenceType, "restaurant_order"), eq(schema.stockMovements.referenceId, sale.id)));
    await expect(refund(sale.id, [{ saleItemId: item(dish), quantity: 1, restock: true }])).rejects.toThrow();
    await refund(sale.id, [{ saleItemId: item(dish), quantity: 1, restock: false }]);
    expect(await stock(rice)).toBe(11);
  });

  it("un refus plus loin dans le remboursement annule aussi le retour des ingrédients", async () => {
    const { rice, dish } = await kitchen();
    const { sale, item } = await sell([[dish, 1]]);
    registerRefundExtension("zz_refus", async (ctx) => {
      if (ctx.data) throw new Error("refus");
    });
    await expect(refund(sale.id, [{ saleItemId: item(dish), quantity: 1, restock: true }], { zz_refus: true })).rejects.toThrow("refus");
    expect(await stock(rice)).toBe(11);
    expect(await device.db!.select().from(schema.refunds).where(eq(schema.refunds.saleId, sale.id))).toHaveLength(0);
  });
});

describe("alertes de stock bas", () => {
  it("un plat avec fiche n'y figure pas ; ses ingrédients bas si ; sans fiche il y revient", async () => {
    const low = await mk(1000, 0);
    const dish = await mk(0, 2500);
    await sheet(dish, [[low, 1]]);
    const productOf = async (variantId: number) =>
      (await device.db!.select().from(schema.productVariants).where(eq(schema.productVariants.id, variantId)).get())!.productId;
    const ids = async () => (await getLowStockProducts(device.db!, biz.storeId)).map((l) => l.product.id);
    expect(await ids()).toContain(await productOf(low));
    expect(await ids()).not.toContain(await productOf(dish));
    await removeDishSheet(device.db!, dish, biz.admin.id, perms());
    expect(await ids()).toContain(await productOf(dish));
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { getIncomeStatement } from "../../services/AccountingService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { getMarginsSummary, getProductMarginsBreakdown } from "../../services/ReportsService";
import { createSale } from "../../services/SalesService";
import { createSupplier } from "../../services/SuppliersService";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { addOrderLine, openOrder, payOrder, setDishSheet } from "./index";

// Le coût d'un plat vendu est celui des ingrédients réellement sortis (au coût de leur lot), et non le prix d'achat
// de la fiche du plat : sans cela le compte de résultat d'un restaurant ignore toute la matière.

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
let n = 0;
const perms = () => biz.admin.permissions;
const range = { from: "2000-01-01", to: "2100-01-01" };

beforeAll(async () => {
  device = await createDevice("restaurant-cost");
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

const totals = async () => ({
  cogs: (await getIncomeStatement(device.db!, range)).cogs,
  cost: (await getMarginsSummary(device.db!, range)).cost,
});

describe("coût des plats vendus", () => {
  it("compte les ingrédients au coût de leur lot, à la caisse comme à table, et les rend au remboursement remis en stock", async () => {
    const db = device.db!;
    const rice = await mk(1000, 0);
    const dish = await mk(0, 2500);
    await buy(rice, 2, 800); // lot 1 (sorti en premier)
    await buy(rice, 10, 1200);
    await sheet(dish, [[rice, 1]]);
    const before = await totals();

    // Caisse : 1 portion = 1 kg au premier lot (800).
    await createSale(
      db,
      { userId: biz.admin.id, saleMode: "pos", items: [{ variantId: dish, quantity: 1, unitPrice: 2500 }], paymentMethod: "cash", amountPaid: 2500, surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
      perms(),
    );
    expect(await totals()).toEqual({ cogs: before.cogs + 800, cost: before.cost + 800 });

    // Table : 2 portions = 1 kg à 800 + 1 kg à 1200.
    const order = await openOrder(db, { storeId: biz.storeId, tableLabel: "T1", userId: biz.admin.id }, perms());
    await addOrderLine(db, { orderId: order.id, variantId: dish, quantity: 2 }, perms());
    const sale = await payOrder(db, { orderId: order.id, userId: biz.admin.id, paymentMethod: "cash" }, perms());
    expect(await totals()).toEqual({ cogs: before.cogs + 2800, cost: before.cost + 2800 });
    const breakdown = await getProductMarginsBreakdown(db, range);
    const [variant] = await db.select().from(schema.productVariants).where(eq(schema.productVariants.id, dish));
    expect(breakdown.find((p) => p.productId === variant!.productId)!.cost).toBe(2800);

    // Remboursement sans remise en stock : le coût reste une charge.
    const [item] = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    const refund = (restock: boolean) =>
      createRefund(db, { saleId: sale.id, items: [{ saleItemId: item!.id, quantity: 1, restock }], reason: "retour", method: "cash", userId: biz.admin.id }, perms());
    await refund(false);
    expect((await totals()).cogs).toBe(before.cogs + 2800);
    // Avec remise en stock : la moitié de cette vente (1 portion sur 2) revient.
    await refund(true);
    expect((await totals()).cogs).toBe(before.cogs + 2800 - 1000);
  });

  it("répartit entre les plats les sorties d'avant l'étiquetage par plat, et se replie sur le prix d'achat sans lot", async () => {
    const db = device.db!;
    const oil = await mk(500, 0); // jamais acheté : aucun lot, le stock passe en négatif
    const dishA = await mk(0, 1000);
    const dishB = await mk(0, 1000);
    await sheet(dishA, [[oil, 1]]);
    await sheet(dishB, [[oil, 1]]);
    const before = await totals();
    const sale = await createSale(
      db,
      { userId: biz.admin.id, saleMode: "pos", items: [{ variantId: dishA, quantity: 1, unitPrice: 1000 }, { variantId: dishB, quantity: 3, unitPrice: 1000 }], paymentMethod: "cash", amountPaid: 4000, surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
      perms(),
    );
    expect((await totals()).cogs).toBe(before.cogs + 2000);
    // Comme une vente encaissée par une version antérieure : sorties sans note.
    await db.update(schema.stockMovements).set({ note: null }).where(eq(schema.stockMovements.referenceId, sale.id));
    expect((await totals()).cogs).toBe(before.cogs + 2000);
    const costs = await getProductMarginsBreakdown(db, range);
    const products = await db.select().from(schema.productVariants);
    const costOf = (v: number) => costs.find((c) => c.productId === products.find((p) => p.id === v)!.productId)!.cost;
    expect(costOf(dishA)).toBe(500);
    expect(costOf(dishB)).toBe(1500);
  });
});

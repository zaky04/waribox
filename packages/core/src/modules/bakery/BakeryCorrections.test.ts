import { schema } from "@gestion-boutique/database";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, ADMIN_APPROVAL_PIN, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { todayISO } from "../../domain/expiry";
import { getBalanceSheet } from "../../services/AccountingService";
import { ApprovalRequiredError } from "../../services/ApprovalService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getMarginsSummary } from "../../services/ReportsService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { getStockLevels } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { getStockLosses } from "../../services/LossesService";
import {
  ExpiredIngredientsError,
  addDaysISO,
  cancelDoneProduction,
  completeProduction,
  createRecipe,
  getSuggestedPlan,
  listProductions,
  planProduction,
} from "./BakeryService";
import "./BakeryOrderExtensions";
import {
  addBakeryOrderDeposit,
  cancelBakeryOrder,
  completeBakeryOrder,
  createBakeryOrder,
  listBakeryOrderIngredients,
  updateBakeryOrder,
} from "./BakeryOrdersService";
import {
  collectResellerPayment,
  deliverToReseller,
  listResellerDeliveries,
  listResellers,
  returnResellerUnsold,
  saveReseller,
} from "./BakeryResellersService";

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;

const db = () => device.db!;
const admin = () => biz.admin.permissions;
const today = todayISO();
// Un employé qui fabrique, sans pouvoir approuver.
const baker = { manage_stock: true, manage_sales: true } as const;
const adminPin = () => ({ approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN });

const product = async (name: string, purchasePrice: number, salePrice: number) =>
  (await createProduct(db(), { name, purchasePrice, salePrice, unit: "kg", createdBy: biz.admin.id }, admin())).defaultVariant.id;
const buy = (variantId: number, quantity: number, unitCost: number, expiryDate?: string) =>
  createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity, unitCost, expiryDate }], paymentMethod: "cash", storeId: biz.storeId }, admin());
const recipe = async (name: string, outputVariantId: number, items: [number, number][], extra: Record<string, unknown> = {}) =>
  (await createRecipe(db(), { name, outputVariantId, yieldQuantity: 10, items: items.map(([ingredientVariantId, quantity]) => ({ ingredientVariantId, quantity })), userId: biz.admin.id, ...extra }, admin())).id;
const plan = async (recipeId: number) => (await planProduction(db(), { recipeId, storeId: biz.storeId, batches: 1, userId: biz.admin.id }, admin())).id;
const stock = async (variantId: number, locationId: number) =>
  (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId && l.locationId === locationId).reduce((n, l) => n + l.quantity, 0);
/** Reste du lot d'une date limite donnée. */
const batchLeft = async (variantId: number, expiryDate: string) => {
  const batch = (await db().select().from(schema.stockBatches).where(and(eq(schema.stockBatches.variantId, variantId), eq(schema.stockBatches.expiryDate, expiryDate))).get())!;
  const movements = await db().select().from(schema.stockMovements).where(eq(schema.stockMovements.batchId, batch.id));
  return movements.reduce((n, m) => n + m.quantityDelta, 0);
};
const reloadOrder = async (id: number) => (await db().select().from(schema.bakeryOrders).where(eq(schema.bakeryOrders.id, id)).get())!;

beforeAll(async () => {
  device = await createDevice("boulangerie-corrections");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "boulangerie" }, admin());
  supplierId = (await createSupplier(db(), { name: "Moulin", createdBy: biz.admin.id }, admin())).id;
});

afterAll(() => releaseDevices());

describe("fournée : ingrédients périmés", () => {
  const old = addDaysISO(today, -3);
  const later = addDaysISO(today, 30);
  let flour: number;
  let recipeId: number;

  beforeAll(async () => {
    flour = await product("Farine T", 500, 0);
    await buy(flour, 10, 500, old);
    await buy(flour, 10, 500, later);
    recipeId = await recipe("Pain T", await product("Pain T", 0, 150), [[flour, 6]]);
  });

  it("sort le lot frais, pas le périmé", async () => {
    await completeProduction(db(), { productionId: await plan(recipeId), userId: biz.admin.id }, admin());
    expect(await batchLeft(flour, later)).toBe(4);
    expect(await batchLeft(flour, old)).toBe(10);
  });

  it("frais insuffisant : refuse, sans rien sortir", async () => {
    const id = await plan(recipeId);
    await expect(completeProduction(db(), { productionId: id, userId: biz.admin.id }, admin())).rejects.toThrow(ExpiredIngredientsError);
    expect(await batchLeft(flour, later)).toBe(4);
    const rows = await getSuggestedPlan(db(), biz.storeId);
    expect(rows).toBeDefined();
  });

  it("périmé demandé par un employé : un responsable doit donner son code, même sans seuil réglé", async () => {
    const id = (await listProductions(db(), { status: "planned" }))[0]!.id;
    const input = { productionId: id, useExpired: true, userId: biz.cashier.id };
    await expect(completeProduction(db(), input, baker)).rejects.toThrow(ApprovalRequiredError);
    await completeProduction(db(), { ...input, approval: adminPin() }, baker);
    // Le frais (4) d'abord, le périmé pour le reste (2).
    expect(await batchLeft(flour, later)).toBe(0);
    expect(await batchLeft(flour, old)).toBe(8);
  });
});

describe("fournée faite : annulation", () => {
  let flour: number;
  let dough: number;
  let bread: number;
  let recipeId: number;
  let productionId: number;

  beforeAll(async () => {
    flour = await product("Farine A", 500, 0);
    dough = await product("Pâte A", 0, 0);
    bread = await product("Pain A", 0, 150);
    await buy(flour, 40, 600);
    await recipe("Pâte A", dough, [[flour, 10]], { isIntermediate: true });
    recipeId = await recipe("Pain A", bread, [[dough, 10]]);
    productionId = await plan(recipeId);
    await completeProduction(db(), { productionId, userId: biz.admin.id }, admin());
  });

  const cancel = (over: Partial<Parameters<typeof cancelDoneProduction>[1]> = {}) =>
    cancelDoneProduction(db(), { productionId, reason: "Erreur de saisie", userId: biz.admin.id, ...over }, admin());

  it("exige un motif", async () => {
    await expect(cancel({ reason: "  " })).rejects.toThrow();
  });

  it("rend les ingrédients, retire le produit, annule aussi la sous-fournée, et replanifie si demandé", async () => {
    expect(await stock(flour, biz.locations.reserve)).toBe(30);
    await cancel({ replan: true });
    expect(await stock(flour, biz.locations.reserve)).toBe(40);
    expect(await stock(bread, biz.locations.surface)).toBe(0);
    expect(await stock(dough, biz.locations.reserve)).toBe(0);
    const all = await listProductions(db());
    expect(all.find((p) => p.id === productionId)).toMatchObject({ status: "cancelled", cancelReason: "Erreur de saisie" });
    expect(all.find((p) => p.parentProductionId === productionId)).toMatchObject({ status: "cancelled" });
    expect(all.filter((p) => p.recipeId === recipeId && p.status === "planned")).toHaveLength(1);
    // Ni perte ni gain.
    expect((await getStockLosses(db(), { from: "2000-01-01", to: today })).total).toBe(0);
    await expect(cancel()).rejects.toThrow();
  });

  it("refuse dès que le produit a été vendu", async () => {
    productionId = (await listProductions(db(), { status: "planned" })).find((p) => p.recipeId === recipeId)!.id;
    await completeProduction(db(), { productionId, userId: biz.admin.id }, admin());
    await createSale(db(), { userId: biz.admin.id, saleMode: "pos", items: [{ variantId: bread, quantity: 1, unitPrice: 150 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId }, admin());
    await expect(cancel()).rejects.toThrow();
    expect(await stock(bread, biz.locations.surface)).toBe(9);
  });
});

describe("commandes spéciales", () => {
  let butter: number;

  const order = (over: Partial<Parameters<typeof createBakeryOrder>[1]> = {}) =>
    createBakeryOrder(db(), { storeId: biz.storeId, customerName: "Awa", description: "Gâteau", pickupDate: today, pickupTime: "17:00", price: 10000, deposit: 2000, userId: biz.admin.id, ...over }, admin());

  beforeAll(async () => {
    butter = await product("Beurre", 3000, 0);
    await buy(butter, 10, 3000);
  });

  it("les ingrédients sortent à la remise et la marge les compte", async () => {
    const o = await order({ ingredients: [{ variantId: butter, quantity: 2 }] });
    expect((await listBakeryOrderIngredients(db(), [o.id])).get(o.id)).toEqual([{ variantId: butter, quantity: 2 }]);
    expect(await stock(butter, biz.locations.reserve)).toBe(10);
    const range = { from: today, to: today };
    const before = await getMarginsSummary(db(), range);
    await completeBakeryOrder(db(), { orderId: o.id, paymentMethod: "cash", userId: biz.admin.id }, admin());
    expect(await stock(butter, biz.locations.reserve)).toBe(8);
    const after = await getMarginsSummary(db(), range);
    expect(after.revenue - before.revenue).toBe(10000);
    expect(after.cost - before.cost).toBe(6000);
  });

  it("un acompte s'ajoute, jusqu'au prix ; le bilan d'avant ne le voit pas", async () => {
    const o = await order();
    await db().update(schema.bakeryOrders).set({ createdAt: "2026-01-01 08:00:00" }).where(eq(schema.bakeryOrders.id, o.id)).run();
    await db().update(schema.payments).set({ createdAt: "2026-01-01 08:00:00" }).where(and(eq(schema.payments.referenceType, "bakery_order_deposit"), eq(schema.payments.referenceId, o.id))).run();
    await addBakeryOrderDeposit(db(), { orderId: o.id, amount: 3000, method: "cash", userId: biz.admin.id }, admin());
    expect((await reloadOrder(o.id)).deposit).toBe(5000);
    await expect(addBakeryOrderDeposit(db(), { orderId: o.id, amount: 6000, method: "cash", userId: biz.admin.id }, admin())).rejects.toThrow();
    const liability = async (day: string) => (await getBalanceSheet(db(), day)).moduleLiabilities.find((l) => l.id === "boulangerie")?.amount ?? 0;
    expect(await liability("2026-01-02")).toBe(2000);
    expect(await liability(today)).toBe(5000);
  });

  it("baisser le prix demande un responsable, l'augmenter non", async () => {
    const o = await order();
    const edit = (price: number, over: object = {}) =>
      updateBakeryOrder(db(), { orderId: o.id, description: "Gâteau", pickupDate: today, pickupTime: "17:00", price, userId: biz.cashier.id, ...over }, baker);
    await edit(11000);
    await expect(edit(9000)).rejects.toThrow(ApprovalRequiredError);
    expect((await reloadOrder(o.id)).price).toBe(11000);
    await edit(9000, { approval: adminPin() });
    expect((await reloadOrder(o.id)).price).toBe(9000);
  });

  it("annuler exige un motif, gardé avec la commande", async () => {
    const refunded = await order();
    const kept = await order();
    await expect(cancelBakeryOrder(db(), { orderId: refunded.id, reason: " ", deposit: "refund", userId: biz.admin.id }, admin())).rejects.toThrow();
    await cancelBakeryOrder(db(), { orderId: refunded.id, reason: "Client absent", deposit: "refund", userId: biz.admin.id }, admin());
    await cancelBakeryOrder(db(), { orderId: kept.id, reason: "Trop tard", deposit: "keep", userId: biz.admin.id }, admin());
    expect((await reloadOrder(refunded.id)).cancelReason).toBe("Client absent");
    expect((await reloadOrder(kept.id)).cancelReason).toBe("Trop tard");
  });
});

describe("revendeurs", () => {
  let bread: number;
  let resellerId: number;

  const delivery = (over: Partial<Parameters<typeof deliverToReseller>[1]> = {}) =>
    deliverToReseller(db(), { resellerId, storeId: biz.storeId, lines: [{ variantId: bread, quantity: 20 }], userId: biz.admin.id, ...over }, admin());
  const due = async () => (await listResellers(db(), biz.storeId))[0]!.due;

  beforeAll(async () => {
    const flour = await product("Farine R", 500, 0);
    bread = await product("Pain R", 0, 150);
    await buy(flour, 100, 500);
    const recipeId = await recipe("Pain R", bread, [[flour, 2]], { yieldQuantity: 100 });
    await completeProduction(db(), { productionId: await plan(recipeId), userId: biz.admin.id }, admin());
    // Un seuil de remise à zéro : sans le prix autorisé du revendeur, la livraison exigerait un responsable.
    await updateSettings(db(), { approvalDiscountThreshold: 0 }, admin());
    resellerId = await saveReseller(db(), { customerName: "Dépôt Koffi", discountPercent: 10, prices: [{ variantId: bread, price: 125 }], userId: biz.admin.id }, admin());
  });

  it("livre à crédit au prix convenu, sans passer pour une remise", async () => {
    await delivery({ userId: biz.cashier.id });
    expect(await due()).toBe(2500);
    expect(await stock(bread, biz.locations.surface)).toBe(80);
  });

  it("le prix revendeur ne vaut pas pour un autre client, ni en dessous", async () => {
    const sale = (unitPrice: number, customerId: number | null) =>
      createSale(db(), { userId: biz.cashier.id, customerId, saleMode: "form", items: [{ variantId: bread, quantity: 1, unitPrice }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId }, biz.cashier.permissions);
    const customerId = (await listResellers(db(), biz.storeId))[0]!.customerId;
    await expect(sale(125, null)).rejects.toThrow(ApprovalRequiredError);
    await expect(sale(100, customerId)).rejects.toThrow(ApprovalRequiredError);
  });

  it("invendus repris : la dette baisse et le pain revient en stock", async () => {
    const [last] = await listResellerDeliveries(db(), resellerId, biz.storeId);
    await returnResellerUnsold(db(), { resellerId, saleId: last!.saleId, lines: [{ saleItemId: last!.lines[0]!.saleItemId, quantity: 4 }], userId: biz.admin.id }, admin());
    expect(await due()).toBe(2000);
    expect(await stock(bread, biz.locations.surface)).toBe(84);
    expect((await listResellerDeliveries(db(), resellerId, biz.storeId))[0]!.lines[0]!.returned).toBe(4);
  });

  it("le paiement solde les livraisons les plus anciennes, jamais plus que le dû", async () => {
    await delivery();
    const pay = (amount: number) => collectResellerPayment(db(), { resellerId, storeId: biz.storeId, amount, method: "cash", userId: biz.admin.id }, admin());
    await expect(pay(9999)).rejects.toThrow();
    await pay(3000);
    expect(await due()).toBe(1500);
    const [newest, oldest] = await listResellerDeliveries(db(), resellerId, biz.storeId);
    expect([oldest!.due, newest!.due]).toEqual([0, 1500]);
  });
});

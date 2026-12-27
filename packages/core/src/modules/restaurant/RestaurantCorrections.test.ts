import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { ApprovalDeniedError } from "../../services/ApprovalService";
import { getStockLosses } from "../../services/LossesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSupplier } from "../../services/SuppliersService";
import { getEffectiveBatchRemaining, getStockLevels, transferStock } from "../../services/StockService";
import { ADMIN_APPROVAL_PIN, seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import {
  ManagerRequiredError,
  addOrderLine,
  assignServer,
  cancelOrder,
  checkIngredients,
  correctSentLine,
  getOrder,
  listDishes,
  listServers,
  listShortDishes,
  openOrder,
  payOrder,
  removeDishSheet,
  sendToKitchen,
  setDishOptions,
  setDishSheet,
  setUnavailable,
} from "./index";

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
let tableNumber = 0;

const db = () => device.db!;
const admin = () => biz.admin.permissions;
const cashier = () => biz.cashier.permissions;
// Par défaut, seuls Admin et Propriétaire détiennent `approve_actions` (le gérant n'approuve rien).
const managerCode = () => ({ approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN });

const product = async (name: string, purchasePrice: number, salePrice: number, unit = "unite") =>
  (await createProduct(db(), { name, purchasePrice, salePrice, unit, createdBy: biz.admin.id }, admin())).defaultVariant.id;
const buy = async (variantId: number, quantity: number, expiryDate?: string) =>
  createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity, unitCost: 100, expiryDate }], paymentMethod: "cash", storeId: biz.storeId }, admin());
const qty = async (variantId: number) => (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId).reduce((n, l) => n + l.quantity, 0);
const lots = async (variantId: number) => {
  const rows = await db().select().from(schema.stockBatches).where(eq(schema.stockBatches.variantId, variantId));
  const remaining = await getEffectiveBatchRemaining(db(), [variantId]);
  return Object.fromEntries(rows.map((b) => [b.expiryDate!, remaining.get(b.id) ?? 0]));
};
const audits = async (action: string) => db().select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
const dishWith = async (ingredient: number, perPortion: number, name: string) => {
  const dish = await product(name, 0, 2000);
  await setDishSheet(db(), { dishVariantId: dish, items: [{ ingredientVariantId: ingredient, quantity: perPortion }] }, admin());
  return dish;
};
const tableWith = async (variantId: number, quantity: number, send = true) => {
  const order = await openOrder(db(), { storeId: biz.storeId, tableLabel: `C${++tableNumber}`, userId: biz.cashier.id }, cashier());
  await addOrderLine(db(), { orderId: order.id, variantId, quantity }, cashier());
  if (send) await sendToKitchen(db(), order.id, biz.cashier.id, cashier());
  return order.id;
};

beforeAll(async () => {
  device = await createDevice("restaurant-corrections");
  biz = await seedBusiness(db());
  supplierId = (await createSupplier(db(), { name: "Marché", createdBy: biz.admin.id }, admin())).id;
});
afterAll(async () => {
  await releaseDevices();
});

describe("ingrédients périmés", () => {
  const OLD = "2020-01-01";
  const FRESH = "2099-01-01";

  it("les lots frais sortent d'abord, y compris ceux de la surface ; le périmé ne sort qu'à défaut, et c'est signalé", async () => {
    const fish = await product("Poisson", 100, 0, "kg");
    await buy(fish, 2, OLD);
    await buy(fish, 1, FRESH);
    await buy(fish, 1, "2098-01-01");
    await transferStock(db(), { variantId: fish, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 1, userId: biz.admin.id }, admin());
    const dish = await dishWith(fish, 1, "Poisson braisé");

    await payOrder(db(), { orderId: await tableWith(dish, 2), userId: biz.admin.id, paymentMethod: "cash" }, admin());
    expect(await lots(fish)).toMatchObject({ [OLD]: 2, [FRESH]: 0 });
    expect(await audits("restaurant_expired_ingredient")).toHaveLength(0);
    expect(await listShortDishes(db(), biz.storeId)).toContain(dish);
    expect(await checkIngredients(db(), biz.storeId, [{ variantId: dish, quantity: 3 }])).toMatchObject([{ variantId: fish, expired: 2, missing: 1 }]);

    // Plus que du périmé : la cuisine est avertie, l'encaissement passe, le stock devient négatif, tout est tracé.
    const orderId = await tableWith(dish, 3, false);
    const ticket = await sendToKitchen(db(), orderId, biz.cashier.id, cashier());
    expect(ticket.warnings).toMatchObject([{ variantId: fish, expired: 2, missing: 1 }]);
    await payOrder(db(), { orderId, userId: biz.admin.id, paymentMethod: "cash" }, admin());
    expect(await qty(fish)).toBe(-1);
    const [alert] = await audits("restaurant_expired_ingredient");
    expect(JSON.parse(alert!.metadata!)).toMatchObject({ variantId: fish, dishVariantId: dish, quantity: 2 });
  });
});

describe("annulation d'une commande en cuisine", () => {
  let rice: number;
  let dish: number;
  beforeAll(async () => {
    rice = await product("Riz", 100, 0, "kg");
    await buy(rice, 50);
    dish = await dishWith(rice, 0.5, "Riz sauce");
  });

  it("rien en cuisine : un motif suffit ; sans motif, refus", async () => {
    const orderId = await tableWith(dish, 1, false);
    await expect(cancelOrder(db(), { orderId, reason: "  ", userId: biz.cashier.id }, cashier())).rejects.toThrow();
    const before = await qty(rice);
    await cancelOrder(db(), { orderId, reason: "client parti", userId: biz.cashier.id }, cashier());
    expect(await qty(rice)).toBe(before);
  });

  it("après envoi : le caissier a besoin du code d'un responsable, et les ingrédients sortent en perte", async () => {
    const orderId = await tableWith(dish, 4);
    const before = await qty(rice);
    const input = { orderId, reason: "client parti", userId: biz.cashier.id };
    await expect(cancelOrder(db(), input, cashier())).rejects.toBeInstanceOf(ManagerRequiredError);
    await expect(cancelOrder(db(), { ...input, approval: { approverId: biz.admin.id, pin: "000000" } }, cashier())).rejects.toBeInstanceOf(ApprovalDeniedError);
    expect((await getOrder(db(), orderId)).status).toBe("open");
    expect(await qty(rice)).toBe(before);

    await cancelOrder(db(), { ...input, approval: managerCode() }, cashier());
    expect((await getOrder(db(), orderId)).status).toBe("cancelled");
    expect(before - (await qty(rice))).toBe(2);
    const today = new Date().toLocaleDateString("sv");
    const losses = await getStockLosses(db(), { from: today, to: today }, biz.storeId);
    expect(losses.byReason).toContainEqual({ reason: "restaurant_cancel", amount: 200 });
    const entry = (await audits("cancel_restaurant_order")).find((a) => a.entityId === orderId)!;
    expect(JSON.parse(entry.metadata!)).toMatchObject({ reason: "client parti", approvedBy: biz.admin.id, count: 1 });
  });

  it("une ligne partie se diminue ou se retire avec les mêmes contrôles", async () => {
    const orderId = await tableWith(dish, 3);
    const line = (await getOrder(db(), orderId)).lines[0]!;
    const before = await qty(rice);
    const input = { lineId: line.id, quantity: 1, reason: "erreur", userId: biz.cashier.id };
    await expect(correctSentLine(db(), input, cashier())).rejects.toBeInstanceOf(ManagerRequiredError);
    await expect(correctSentLine(db(), { ...input, reason: "", approval: managerCode() }, cashier())).rejects.toThrow();
    await expect(correctSentLine(db(), { ...input, quantity: 5, approval: managerCode() }, cashier())).rejects.toThrow();
    await correctSentLine(db(), { ...input, approval: managerCode() }, cashier());
    expect((await getOrder(db(), orderId)).lines[0]!.quantity).toBe(1);
    expect(before - (await qty(rice))).toBe(1);
    await correctSentLine(db(), { ...input, quantity: 0, userId: biz.admin.id }, admin());
    expect((await getOrder(db(), orderId)).lines).toHaveLength(0);
    expect(before - (await qty(rice))).toBe(1.5);
    expect(await audits("correct_restaurant_order_line")).toHaveLength(2);
  });
});

describe("disponibilité, serveur, menus et accompagnements", () => {
  let flour: number;
  let dish: number;
  let juice: number;
  let fries: number;
  let sauce: number;
  beforeAll(async () => {
    flour = await product("Farine", 100, 0, "kg");
    await buy(flour, 50);
    juice = await product("Bissap", 100, 500);
    await buy(juice, 20);
    dish = await dishWith(flour, 1, "Beignets");
    fries = await product("Alloco", 100, 700);
    await buy(fries, 20);
    sauce = await product("Piment", 0, 0);
  });

  it("un plat signalé indisponible ne s'ajoute plus, jusqu'à ce qu'il revienne", async () => {
    const orderId = await tableWith(juice, 1, false);
    await setUnavailable(db(), { storeId: biz.storeId, variantId: dish, unavailable: true, userId: biz.cashier.id }, cashier());
    await expect(addOrderLine(db(), { orderId, variantId: dish, quantity: 1 }, cashier())).rejects.toThrow(/Beignets/);
    await setUnavailable(db(), { storeId: biz.storeId, variantId: dish, unavailable: false, userId: biz.cashier.id }, cashier());
    await addOrderLine(db(), { orderId, variantId: dish, quantity: 1 }, cashier());
  });

  it("la table a un serveur : celui qui l'ouvre, changeable", async () => {
    const orderId = await tableWith(dish, 1);
    expect((await getOrder(db(), orderId)).serverName).toBe("Caissier");
    expect((await listServers(db(), biz.storeId)).map((s) => s.fullName)).toContain("Gérant");
    await assignServer(db(), { orderId, serverId: biz.manager.id, userId: biz.cashier.id }, cashier());
    expect((await getOrder(db(), orderId)).serverName).toBe("Gérant");
    await expect(assignServer(db(), { orderId, serverId: 9999 }, cashier())).rejects.toThrow();
  });

  it("accompagnements proposés : vendus à leur prix (offert compris), refusés s'ils ne sont pas proposés", async () => {
    await setDishOptions(db(), { dishVariantId: dish, optionVariantIds: [fries, sauce] }, admin());
    const orderId = (await openOrder(db(), { storeId: biz.storeId, tableLabel: "ACC", userId: biz.admin.id }, admin())).id;
    await expect(addOrderLine(db(), { orderId, variantId: dish, quantity: 1, options: [juice] }, admin())).rejects.toThrow();
    await addOrderLine(db(), { orderId, variantId: dish, quantity: 2, options: [fries, sauce] }, admin());
    const view = await getOrder(db(), orderId);
    expect(view.total).toBe(2 * 2000 + 2 * 700);
    expect(view.lines.map((l) => l.note)).toEqual([null, "avec Beignets", "avec Beignets"]);
    // le piment n'a pas de stock : il ne sert qu'à montrer un accompagnement offert
    await buy(sauce, 5);
    await transferStock(db(), { variantId: sauce, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 5, userId: biz.admin.id }, admin());
    await transferStock(db(), { variantId: fries, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 5, userId: biz.admin.id }, admin());
    const sale = await payOrder(db(), { orderId, userId: biz.admin.id, paymentMethod: "cash" }, admin());
    expect(sale.total).toBe(5400);
  });

  it("un menu contient des plats et des boissons : à la vente, ingrédients et bouteilles sortent", async () => {
    const menu = await product("Menu midi", 0, 2200);
    const items = [{ ingredientVariantId: dish, quantity: 1 }, { ingredientVariantId: juice, quantity: 1 }];
    await expect(setDishSheet(db(), { dishVariantId: menu, items }, admin())).rejects.toThrow();
    await setDishSheet(db(), { dishVariantId: menu, items, isMenu: true }, admin());
    const view = (await listDishes(db())).find((d) => d.dishVariantId === menu)!;
    expect(view).toMatchObject({ isMenu: true, costPerPortion: 200 });
    await expect(removeDishSheet(db(), dish, biz.admin.id, admin())).rejects.toThrow();
    // le plat du menu reste modifiable
    await setDishSheet(db(), { dishVariantId: dish, items: [{ ingredientVariantId: flour, quantity: 1 }] }, admin());

    const before = { flour: await qty(flour), juice: await qty(juice) };
    const orderId = await tableWith(menu, 2, false);
    const ticket = await sendToKitchen(db(), orderId, biz.cashier.id, cashier());
    expect(ticket.lines[0]!.note).toBe("1 x Beignets, 1 x Bissap");
    await payOrder(db(), { orderId, userId: biz.admin.id, paymentMethod: "cash" }, admin());
    expect(before.flour - (await qty(flour))).toBe(2);
    expect(before.juice - (await qty(juice))).toBe(2);
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { setRelayDevice } from "../../domain/relayGuard";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSale } from "../../services/SalesService";
import { getStockLevels, transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import {
  addOrderLine,
  buildFloor,
  cancelOrder,
  deleteRestaurantTable,
  getOrder,
  listOpenOrders,
  listRestaurantTables,
  mergeOrders,
  openOrder,
  payOrder,
  planPayment,
  saveRestaurantTable,
  sendToKitchen,
  setDishSheet,
  transferOrder,
  type PayableLine,
} from "./index";

let device: TestDevice;
let biz: SeededBusiness;
let rice: number; // kg
let beer: number; // boisson à 1000, vendue depuis son stock
let soda: number; // boisson à 500, une seule en stock
let dish: number; // 2500, 0,3 kg de riz

const perms = () => biz.admin.permissions;
const db = () => device.db!;
const qty = async (variantId: number, locationId: number) =>
  (await getStockLevels(db(), biz.storeId)).find((l) => l.variantId === variantId && l.locationId === locationId)?.quantity ?? 0;
const riceStock = async () => (await qty(rice, biz.locations.reserve)) + (await qty(rice, biz.locations.surface));
const beerStock = async () => (await qty(beer, biz.locations.reserve)) + (await qty(beer, biz.locations.surface));

/** Ouvre une table avec ces lignes, envoyées en cuisine sauf demande contraire. */
async function tableWith(label: string, lines: [number, number][], send = true) {
  const order = await openOrder(db(), { storeId: biz.storeId, tableLabel: label, userId: biz.admin.id }, perms());
  for (const [variantId, quantity] of lines) await addOrderLine(db(), { orderId: order.id, variantId, quantity }, perms());
  if (send) await sendToKitchen(db(), order.id, biz.admin.id, perms());
  return order.id;
}

const pay = (orderId: number, split?: Parameters<typeof payOrder>[1]["split"], discount?: number) =>
  payOrder(db(), { orderId, userId: biz.admin.id, paymentMethod: "cash", split, discount }, perms());

const itemsOf = (saleId: number) => db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId));

/** Quantités par variante de toutes les lignes, tous encaissements et commandes confondus. */
async function linesAcross(orderIds: number[]) {
  const totals = new Map<number, number>();
  const all = await db().select().from(schema.restaurantOrderLines);
  for (const l of all.filter((x) => orderIds.includes(x.orderId))) totals.set(l.variantId, (totals.get(l.variantId) ?? 0) + l.quantity);
  return totals;
}
const paidParts = async (label: string) =>
  (await db().select().from(schema.restaurantOrders).where(eq(schema.restaurantOrders.tableLabel, label))).filter((o) => o.status === "paid");

beforeAll(async () => {
  device = await createDevice("restaurant-floor");
  biz = await seedBusiness(db());
  const mk = async (name: string, purchasePrice: number, salePrice: number, unit = "unite") =>
    (await createProduct(db(), { name, purchasePrice, salePrice, unit, createdBy: biz.admin.id }, perms())).defaultVariant.id;
  rice = await mk("Riz", 1000, 0, "kg");
  beer = await mk("Biere", 400, 1000);
  soda = await mk("Soda", 200, 500);
  dish = await mk("Riz sauce", 0, 2500);
  const supplierId = (await createSupplier(db(), { name: "Marche", createdBy: biz.admin.id }, perms())).id;
  await createPurchase(
    db(),
    { userId: biz.admin.id, supplierId, items: [{ variantId: rice, quantity: 100, unitCost: 1000 }, { variantId: beer, quantity: 100, unitCost: 400 }, { variantId: soda, quantity: 1, unitCost: 200 }], paymentMethod: "cash", storeId: biz.storeId },
    perms(),
  );
  for (const [variantId, quantity] of [[beer, 100], [soda, 1]] as const) {
    await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity, userId: biz.admin.id }, perms());
  }
  await setDishSheet(db(), { dishVariantId: dish, items: [{ ingredientVariantId: rice, quantity: 0.3 }] }, perms());
});

afterAll(async () => {
  setRelayDevice(false);
  await releaseDevices();
});

describe("tables de la salle", () => {
  const save = (name: string, zone?: string, id?: number) => saveRestaurantTable(db(), { id, storeId: biz.storeId, name, zone }, perms());
  const floor = async () => buildFloor(await listRestaurantTables(db(), biz.storeId), await listOpenOrders(db(), biz.storeId));
  const tile = async (name: string) => (await floor()).zones.flatMap((z) => z.tiles).find((x) => x.name === name)!;

  it("enregistre nom et zone, refuse les doublons et le droit manquant", async () => {
    await save(" Terrasse 1 ", " Terrasse ");
    await save("Salle 2");
    await save("Salle 10");
    expect((await floor()).zones.map((z) => [z.zone, z.tiles.map((x) => x.name)])).toEqual([["", ["Salle 2", "Salle 10"]], ["Terrasse", ["Terrasse 1"]]]);
    await expect(save("terrasse 1")).rejects.toThrow();
    await expect(save("  ")).rejects.toThrow();
    await expect(save("x".repeat(31))).rejects.toThrow();
    await expect(saveRestaurantTable(db(), { storeId: biz.storeId, name: "Z" }, {})).rejects.toThrow();
  });

  it("la grille suit l'état : libre, occupée, envoyée en cuisine ; la saisie libre reste possible", async () => {
    expect((await tile("Terrasse 1")).state).toBe("free");
    const id = await tableWith("terrasse 1", [], false);
    expect((await getOrder(db(), id)).tableLabel).toBe("Terrasse 1");
    expect((await tile("Terrasse 1")).state).toBe("occupied");
    await addOrderLine(db(), { orderId: id, variantId: dish, quantity: 1 }, perms());
    expect((await tile("Terrasse 1")).state).toBe("occupied");
    await sendToKitchen(db(), id, biz.admin.id, perms());
    expect((await tile("Terrasse 1")).state).toBe("kitchen");
    await addOrderLine(db(), { orderId: id, variantId: beer, quantity: 1 }, perms());
    expect((await tile("Terrasse 1")).state).toBe("occupied");

    const free = await tableWith("Comptoir", [], false);
    expect((await floor()).others.map((o) => o.tableLabel)).toEqual(["Comptoir"]);
    await expect(openOrder(db(), { storeId: biz.storeId, tableLabel: "comptoir", userId: biz.admin.id }, perms())).rejects.toThrow();

    const table = (await listRestaurantTables(db(), biz.storeId)).find((x) => x.name === "Terrasse 1")!;
    await expect(deleteRestaurantTable(db(), table.id, biz.admin.id, perms())).rejects.toThrow();
    await expect(save("Autre nom", "Terrasse", table.id)).rejects.toThrow();
    await save("Terrasse 1", "Jardin", table.id);
    await cancelOrder(db(), { orderId: id, reason: "test", userId: biz.admin.id }, perms());
    await cancelOrder(db(), { orderId: free, reason: "test", userId: biz.admin.id }, perms());
    await deleteRestaurantTable(db(), table.id, biz.admin.id, perms());
    expect(await listRestaurantTables(db(), biz.storeId)).toHaveLength(2);
  });
});

describe("transfert", () => {
  it("déplace la commande avec ses lignes et leur état, vers une table libre seulement", async () => {
    const id = await tableWith("A", [[dish, 2]]);
    const busy = await tableWith("B", [[beer, 1]]);
    const move = (tableLabel: string, orderId = id) => transferOrder(db(), { orderId, tableLabel }, perms());
    await expect(move("b")).rejects.toThrow();
    await expect(move(" a ")).rejects.toThrow();
    await expect(move("  ")).rejects.toThrow();
    await move("salle 2");
    const moved = await getOrder(db(), id);
    expect(moved.tableLabel).toBe("Salle 2");
    expect(moved.lines.map((l) => [l.quantity, l.sent])).toEqual([[2, true]]);
    await cancelOrder(db(), { orderId: busy, reason: "test", userId: biz.admin.id }, perms());
    await cancelOrder(db(), { orderId: id, reason: "test", userId: biz.admin.id }, perms());
    await expect(move("C")).rejects.toThrow();
  });
});

describe("fusion", () => {
  it("réunit toutes les lignes, sans rien renvoyer en cuisine, et sort les ingrédients une seule fois", async () => {
    const source = await tableWith("M1", [[dish, 1], [beer, 2]]);
    const target = await tableWith("M2", [[dish, 2]], false);
    await expect(mergeOrders(db(), { sourceId: source, targetId: source }, perms())).rejects.toThrow();
    await mergeOrders(db(), { sourceId: source, targetId: target }, perms());
    const merged = await getOrder(db(), target);
    expect(merged.lines.map((l) => [l.variantId, l.quantity, l.sent])).toEqual([[dish, 1, true], [beer, 2, true], [dish, 2, false]]);
    expect(merged.total).toBe(9500);
    expect((await getOrder(db(), source)).status).toBe("merged");
    expect((await getOrder(db(), source)).lines).toHaveLength(0);
    // la table source est de nouveau libre, et une commande fusionnée ne se rouvre pas
    await expect(mergeOrders(db(), { sourceId: source, targetId: target }, perms())).rejects.toThrow();
    await expect(mergeOrders(db(), { sourceId: target, targetId: source }, perms())).rejects.toThrow();
    await expect(addOrderLine(db(), { orderId: source, variantId: beer, quantity: 1 }, perms())).rejects.toThrow();
    await cancelOrder(db(), { orderId: await tableWith("M1", [], false), reason: "test", userId: biz.admin.id }, perms());

    const before = await riceStock();
    const sale = await pay(target);
    expect(sale.total).toBe(9500);
    expect(before - (await riceStock())).toBeCloseTo(0.9, 9);
  });
});

describe("addition partagée par plats", () => {
  it("encaisse les plats choisis, garde le reste et ne sort que leurs ingrédients", async () => {
    const id = await tableWith("P1", [[dish, 3], [beer, 2]]);
    const [dishLine, beerLine] = (await getOrder(db(), id)).lines;
    const riceBefore = await riceStock();
    const beerBefore = await beerStock();
    const first = await pay(id, { kind: "lines", lines: [{ lineId: dishLine!.id, quantity: 1 }, { lineId: beerLine!.id, quantity: 2 }] });
    expect(first.total).toBe(4500);
    expect(riceBefore - (await riceStock())).toBeCloseTo(0.3, 9);
    expect(beerBefore - (await beerStock())).toBe(2);
    const rest = await getOrder(db(), id);
    expect(rest.status).toBe("open");
    expect(rest.lines.map((l) => [l.variantId, l.quantity, l.sent])).toEqual([[dish, 2, true]]);
    const [part] = await paidParts("P1");
    expect(part!.saleId).toBe(first.id);
    expect((await getOrder(db(), part!.id)).total).toBe(4500);
    expect(await linesAcross([id, part!.id])).toEqual(new Map([[dish, 3], [beer, 2]]));

    const second = await pay(id);
    expect(second.total).toBe(5000);
    expect((await getOrder(db(), id)).status).toBe("paid");
    expect(riceBefore - (await riceStock())).toBeCloseTo(0.9, 9);
  });

  it("choisir tout ce qui reste clôt la commande sans créer de part", async () => {
    const id = await tableWith("P2", [[beer, 1]]);
    const [line] = (await getOrder(db(), id)).lines;
    const sale = await pay(id, { kind: "lines", lines: [{ lineId: line!.id, quantity: 1 }] });
    const order = await getOrder(db(), id);
    expect([order.status, order.saleId, order.lines.length]).toEqual(["paid", sale.id, 1]);
    expect(await paidParts("P2")).toHaveLength(1);
  });

  it("refuse une sélection fausse, des plats pas encore partis en cuisine, ou une remise sur une partie", async () => {
    const id = await tableWith("P3", [[dish, 2]]);
    await addOrderLine(db(), { orderId: id, variantId: beer, quantity: 1 }, perms());
    const [dishLine, beerLine] = (await getOrder(db(), id)).lines;
    const lines = (...l: [number, number][]) => ({ kind: "lines" as const, lines: l.map(([lineId, quantity]) => ({ lineId, quantity })) });
    const sales = (await db().select().from(schema.sales)).length;
    await expect(pay(id, lines())).rejects.toThrow();
    await expect(pay(id, lines([dishLine!.id, 3]))).rejects.toThrow();
    await expect(pay(id, lines([dishLine!.id, 0]))).rejects.toThrow();
    await expect(pay(id, lines([dishLine!.id, 1], [dishLine!.id, 1]))).rejects.toThrow();
    await expect(pay(id, lines([999999, 1]))).rejects.toThrow();
    await expect(pay(id, lines([beerLine!.id, 1]))).rejects.toThrow();
    await expect(pay(id, lines([dishLine!.id, 1]), 100)).rejects.toThrow();
    expect((await db().select().from(schema.sales)).length).toBe(sales);
    // un plat envoyé peut être payé même si une autre ligne attend
    await pay(id, lines([dishLine!.id, 1]));
    expect((await getOrder(db(), id)).lines.map((l) => [l.quantity, l.sent])).toEqual([[1, true], [1, false]]);
    await cancelOrder(db(), { orderId: id, reason: "test", userId: biz.admin.id }, perms());
  });
});

describe("addition partagée en parts égales", () => {
  it("les parts s'additionnent au franc près et les ingrédients sortent une seule fois", async () => {
    // 2 500 + 2 × 1 000 + 2 500 = 7 000, en trois
    const id = await tableWith("E1", [[dish, 1], [beer, 2], [dish, 1]], false);
    await expect(pay(id, { kind: "equal", parts: 3 })).rejects.toThrow();
    await sendToKitchen(db(), id, biz.admin.id, perms());
    const riceBefore = await riceStock();
    const beerBefore = await beerStock();

    const first = await pay(id, { kind: "equal", parts: 3 });
    expect((await getOrder(db(), id)).sharesLeft).toBe(2);
    const second = await pay(id, { kind: "equal", parts: 2 });
    expect((await getOrder(db(), id)).sharesLeft).toBe(1);
    const third = await pay(id, { kind: "equal", parts: 1 });
    expect([first.total, second.total, third.total]).toEqual([2333, 2334, 2333]);
    const done = await getOrder(db(), id);
    expect([done.status, done.sharesLeft]).toEqual(["paid", null]);

    expect(riceBefore - (await riceStock())).toBeCloseTo(0.6, 7);
    expect(beerBefore - (await beerStock())).toBeCloseTo(2, 7);
    const all = await paidParts("E1");
    expect(all).toHaveLength(3);
    const totals = await linesAcross(all.map((o) => o.id));
    expect(totals.get(dish)).toBeCloseTo(2, 7);
    expect(totals.get(beer)).toBeCloseTo(2, 7);
    const sold = (await Promise.all([first, second, third].map((s) => itemsOf(s.id)))).flat();
    expect(sold.filter((i) => i.variantId === dish).reduce((s, i) => s + i.quantity, 0)).toBeCloseTo(2, 7);
  });

  it("une part à cheval sur deux lignes prend la première en entier et le reste sur la suivante", async () => {
    const id = await tableWith("E4", [[beer, 1], [dish, 1]]);
    const first = await pay(id, { kind: "equal", parts: 2 });
    expect(first.total).toBe(1750);
    const sold = await itemsOf(first.id);
    expect(sold.map((i) => [i.variantId, i.quantity])).toEqual([[beer, 1], [dish, 0.3]]);
    expect((await getOrder(db(), id)).lines.map((l) => [l.variantId, l.quantity])).toEqual([[dish, 0.7]]);
    expect((await pay(id, { kind: "equal", parts: 1 })).total).toBe(1750);
  });

  it("partage jusqu'à la dernière unité en stock", async () => {
    const id = await tableWith("E2", [[soda, 1]]);
    const totals = [];
    for (const parts of [3, 2, 1]) totals.push((await pay(id, { kind: "equal", parts })).total);
    expect(totals).toEqual([167, 167, 166]);
    expect((await qty(soda, biz.locations.surface)) + (await qty(soda, biz.locations.reserve))).toBeCloseTo(0, 7);
  });

  it("une part préparée sur un état dépassé est refusée en bloc dans la transaction", async () => {
    const id = await tableWith("E3", [[dish, 2]]);
    await pay(id, { kind: "equal", parts: 2 });
    const sales = (await db().select().from(schema.sales)).length;
    const rice0 = await riceStock();
    // l'ancienne première part (1 plat entier) ne correspond plus à la moitié de ce qui reste
    await expect(
      createSale(
        db(),
        { userId: biz.admin.id, saleMode: "pos", items: [{ variantId: dish, quantity: 1, unitPrice: 2500 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, extensions: { restaurant: { orderId: id, split: { kind: "equal", parts: 2 } } } },
        perms(),
      ),
    ).rejects.toThrow();
    expect((await db().select().from(schema.sales)).length).toBe(sales);
    expect(await riceStock()).toBe(rice0);
    expect((await getOrder(db(), id)).lines.map((l) => l.quantity)).toEqual([1]);
    for (const parts of [0, 1.5, 51]) await expect(pay(id, { kind: "equal", parts })).rejects.toThrow();
    await cancelOrder(db(), { orderId: id, reason: "test", userId: biz.admin.id }, perms());
  });

  it("devise à centimes : la part garde deux décimales", () => {
    const lines: PayableLine[] = [{ id: 1, variantId: 1, quantity: 1, unitPrice: 10, sent: true }];
    const plan = planPayment(lines, { kind: "equal", parts: 3 }, 2);
    expect(typeof plan !== "string" && [plan.amount, plan.everything]).toEqual([3.33, false]);
  });
});

describe("appareil relié", () => {
  it("refuse les écritures de la salle", async () => {
    const id = await tableWith("R1", [[beer, 1]]);
    const other = await tableWith("R2", [[beer, 1]]);
    setRelayDevice(true);
    try {
      await expect(saveRestaurantTable(db(), { storeId: biz.storeId, name: "Relais" }, perms())).rejects.toThrow();
      await expect(deleteRestaurantTable(db(), 1, biz.admin.id, perms())).rejects.toThrow();
      await expect(transferOrder(db(), { orderId: id, tableLabel: "R3" }, perms())).rejects.toThrow();
      await expect(mergeOrders(db(), { sourceId: id, targetId: other }, perms())).rejects.toThrow();
    } finally {
      setRelayDevice(false);
    }
  });
});

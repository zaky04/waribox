import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getCashFlow } from "../../services/ReportsService";
import { createSupplier } from "../../services/SuppliersService";
import { transferStock } from "../../services/StockService";
import "./GasSaleExtension";
import { cancelDelivery, completeDelivery, createDelivery, failDelivery, listDeliveries, listDriverCashDue, settleDriverCash } from "./GasDeliveryService";
import { adjustEmpties, listCustomerHoldings, listGasStock, upsertGasProfile } from "./GasService";

let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let variantId: number;
let customerId: number;
let supplierId: number;
let sessionId: number;

const row = async () => (await listGasStock(device.db!, biz.storeId))[0]!;
const drawer = async () => getExpectedCashAmount(device.db!, (await device.db!.select().from(schema.cashSessions).all()).find((s) => s.id === sessionId)!);
const order = (qty: number, extra: Record<string, unknown> = {}) =>
  createDelivery(device.db!, { storeId: biz.storeId, customerId, items: [{ productId, quantity: qty }], mode: "exchange", paymentMethod: "cash", driverId: biz.manager.id, userId: biz.admin.id, ...extra }, biz.admin.permissions);

beforeAll(async () => {
  device = await createDevice("gaz-livraison");
  const db = device.db!;
  biz = await seedBusiness(db);
  const p = await createProduct(db, { name: "Butane 12,5 kg", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, biz.admin.permissions);
  productId = p.product.id;
  variantId = p.defaultVariant.id;
  supplierId = (await createSupplier(db, { name: "F", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  customerId = (await createCustomer(db, { fullName: "Awa", address: "Cocody", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await upsertGasProfile(db, { productId, brand: "PETROCI", sizeKg: 12.5, depositAmount: 10000 }, biz.admin.permissions);
  sessionId = (await openSession(db, { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, biz.admin.permissions)).id;
});

afterAll(releaseDevices);

describe("achat de gaz avec vides rendus", () => {
  it("les pleines entrent, les vides rendues sortent dans la même opération", async () => {
    await adjustEmpties(device.db!, { productId, storeId: biz.storeId, delta: 8, reason: "Stock initial de vides" }, biz.admin.permissions);
    await createPurchase(
      device.db!,
      { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 10, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId, extensions: { gaz: { lines: [{ variantId, emptiesReturned: 8 }] } } },
      biz.admin.permissions,
    );
    await transferStock(device.db!, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 10, userId: biz.admin.id }, biz.admin.permissions);
    expect(await row()).toMatchObject({ full: 10, empty: 0 });
  });

  it("rendre plus de vides qu'on n'en a annule tout l'achat", async () => {
    await expect(
      createPurchase(device.db!, { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 5, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId, extensions: { gaz: { lines: [{ variantId, emptiesReturned: 3 }] } } }, biz.admin.permissions),
    ).rejects.toThrow();
    expect((await row()).full).toBe(10);
  });
});

describe("livraisons", () => {
  it("une commande réserve sans toucher au stock, et refuse de promettre plus que le disponible", async () => {
    await order(6);
    expect((await row()).full).toBe(10);
    await expect(order(5)).rejects.toThrow();
    await order(4);
  });

  it("annuler libère la réservation ; une livraison déjà traitée ne s'annule plus", async () => {
    const [last] = await listDeliveries(device.db!, biz.storeId, ["pending"]);
    await cancelDelivery(device.db!, last!.id, biz.admin.id, biz.admin.permissions);
    await expect(cancelDelivery(device.db!, last!.id, biz.admin.id, biz.admin.permissions)).rejects.toThrow();
    await order(4);
  });

  it("valider crée la vente : le stock bouge, les espèces restent chez le livreur, pas au tiroir", async () => {
    const [first] = (await listDeliveries(device.db!, biz.storeId, ["pending"])).reverse();
    const before = await drawer();
    const { cashDue } = await completeDelivery(device.db!, { deliveryId: first!.id, userId: biz.admin.id }, biz.admin.permissions);
    expect(cashDue).toBe(6 * 6500);
    expect((await row()).full).toBe(4);
    expect((await row()).empty).toBe(6);
    expect(await drawer()).toBe(before);
    expect(await listDriverCashDue(device.db!, biz.storeId)).toMatchObject([{ driverId: biz.manager.id, deliveries: 1, expected: 39000 }]);
    await expect(completeDelivery(device.db!, { deliveryId: first!.id, userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
  });

  it("une livraison échouée libère la réservation", async () => {
    const [pending] = await listDeliveries(device.db!, biz.storeId, ["pending"]);
    await expect(failDelivery(device.db!, pending!.id, " ", biz.admin.id, biz.admin.permissions)).rejects.toThrow();
    await failDelivery(device.db!, pending!.id, "Client absent", biz.admin.id, biz.admin.permissions);
    expect(await listDeliveries(device.db!, biz.storeId, ["pending"])).toHaveLength(0);
  });

  it("avec consigne : la bouteille est rattachée au client et la consigne s'ajoute aux espèces du livreur", async () => {
    const d = await order(1, { mode: "deposit" });
    const { cashDue } = await completeDelivery(device.db!, { deliveryId: d.id, userId: biz.admin.id }, biz.admin.permissions);
    expect(cashDue).toBe(6500 + 10000);
    expect(await listCustomerHoldings(device.db!, customerId)).toMatchObject([{ bottles: 1, deposit: 10000 }]);
  });

  it("une validation qui échoue laisse tout intact et la commande en attente", async () => {
    const d = await order(3);
    // On vide la surface de vente : la vente ne pourra pas se faire.
    await transferStock(device.db!, { variantId, fromLocationId: biz.locations.surface, toLocationId: biz.locations.reserve, quantity: 3, userId: biz.admin.id }, biz.admin.permissions);
    const before = await row();
    await expect(completeDelivery(device.db!, { deliveryId: d.id, userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
    expect(await row()).toEqual(before);
    expect((await listDeliveries(device.db!, biz.storeId, ["pending"])).map((x) => x.id)).toContain(d.id);
    await cancelDelivery(device.db!, d.id, biz.admin.id, biz.admin.permissions);
  });

  it("la remise du livreur compare l'attendu au compté et entre dans le tiroir de la caisse", async () => {
    const due = (await listDriverCashDue(device.db!, biz.storeId))[0]!;
    expect(due.expected).toBe(39000 + 16500);
    const before = await drawer();
    await expect(settleDriverCash(device.db!, { driverId: biz.manager.id, storeId: biz.storeId, counted: -1, userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
    const settlement = await settleDriverCash(device.db!, { driverId: biz.manager.id, storeId: biz.storeId, counted: 55000, userId: biz.admin.id }, biz.admin.permissions);
    expect(settlement).toMatchObject({ expected: 55500, counted: 55000, difference: -500 });
    expect(await drawer()).toBe(before + 55000);
    expect(await listDriverCashDue(device.db!, biz.storeId)).toHaveLength(0);
    await expect(settleDriverCash(device.db!, { driverId: biz.manager.id, storeId: biz.storeId, counted: 0, userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
  });

  it("la remise du livreur n'est pas comptée deux fois dans la trésorerie", async () => {
    const flow = await getCashFlow(device.db!, { from: "2000-01-01", to: "2100-01-01" });
    // achats par carte (non cash) : on regarde seulement les entrées = ventes (39 000 + 6 500) + consigne 10 000
    expect(flow.byMonth.reduce((n, m) => n + m.cashIn, 0)).toBe(39000 + 6500 + 10000);
  });
});

describe("le livreur est la personne qui tient la caisse", () => {
  it("ses espèces (gaz et consigne) n'entrent au tiroir qu'une fois, à la remise", async () => {
    const db = device.db!;
    await createPurchase(db, { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 5, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
    await transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 5, userId: biz.admin.id }, biz.admin.permissions);
    const before = await drawer();
    // Sans livreur désigné, la vente est au nom de la personne qui valide.
    const d = await order(2, { mode: "deposit", driverId: undefined });
    const { cashDue } = await completeDelivery(db, { deliveryId: d.id, userId: biz.admin.id }, biz.admin.permissions);
    expect(cashDue).toBe(2 * (6500 + 10000));
    expect(await drawer()).toBe(before);
    await settleDriverCash(db, { driverId: biz.admin.id, storeId: biz.storeId, counted: cashDue, userId: biz.admin.id }, biz.admin.permissions);
    expect(await drawer()).toBe(before + cashDue);
  });
});

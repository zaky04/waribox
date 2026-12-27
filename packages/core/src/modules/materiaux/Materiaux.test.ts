import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getActivityProfile } from "../activities";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getReceiptExtras } from "../../services/receiptExtensions";
import { getBalanceSheet } from "../../services/AccountingService";
import { createRefund } from "../../services/RefundsService";
import { createSale } from "../../services/SalesService";
import { getStockLevels, transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { updateSettings } from "../../services/SettingsService";
import { cancelMateriauxOrder, createMateriauxOrder, listMateriauxOrders, serveMateriauxOrder } from "./MateriauxOrdersService";
import { MATERIAUX_ORDER_DEPOSIT_KIND } from "./MateriauxOrderExtensions";
import { cancelPickup, getHeldQuantities, getSalePending, listPendingSales, listPickups, recordPickup, type MateriauxRefundData } from "./MateriauxService";

let device: TestDevice;
let biz: SeededBusiness;
let variantId: number;
let customerId: number;

const stock = async () => (await getStockLevels(device.db!, biz.storeId)).filter((l) => l.variantId === variantId && l.locationId === biz.locations.surface).reduce((n, l) => n + l.quantity, 0);

const sell = (quantity: number, later: number, extra: Record<string, unknown> = {}) =>
  createSale(
    device.db!,
    {
      userId: biz.admin.id,
      saleMode: "pos",
      customerId,
      items: [{ variantId, quantity, unitPrice: 5500 }],
      paymentMethod: "cash",
      surfaceLocationId: biz.locations.surface,
      storeId: biz.storeId,
      extensions: { materiaux: { lines: [{ variantId, later }] } },
      ...extra,
    },
    biz.admin.permissions,
  );

const holdsOf = async (saleId: number) => (await listPendingSales(device.db!, { storeId: biz.storeId, includeDone: true })).find((s) => s.saleId === saleId)!;

const pick = async (saleId: number, quantity: number) =>
  recordPickup(device.db!, { saleId, lines: [{ holdId: (await holdsOf(saleId)).lines[0]!.holdId, quantity }], takerName: "Chauffeur", userId: biz.admin.id }, biz.admin.permissions);

const refund = async (saleId: number, quantity: number, restock: boolean, data?: MateriauxRefundData["lines"][number]["returned"]) => {
  const item = (await device.db!.select().from(schema.saleItems).all()).find((i) => i.saleId === saleId)!;
  return createRefund(
    device.db!,
    {
      saleId,
      items: [{ saleItemId: item.id, quantity, restock }],
      reason: "annulation",
      method: "cash",
      userId: biz.admin.id,
      ...(data === undefined ? {} : { extensions: { materiaux: { lines: [{ saleItemId: item.id, returned: data }] } } }),
    },
    biz.admin.permissions,
  );
};

beforeAll(async () => {
  device = await createDevice("materiaux");
  const db = device.db!;
  biz = await seedBusiness(db);
  await updateSettings(db, { sectorType: "materiaux" }, biz.admin.permissions);
  const p = await createProduct(db, { name: "Ciment 50 kg", purchasePrice: 4500, salePrice: 5500, createdBy: biz.admin.id }, biz.admin.permissions);
  variantId = p.defaultVariant.id;
  const supplierId = (await createSupplier(db, { name: "F", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await createPurchase(db, { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 1000, unitCost: 4500 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
  await transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 1000, userId: biz.admin.id }, biz.admin.permissions);
  customerId = (await createCustomer(db, { fullName: "Chantier Koné", createdBy: biz.admin.id }, biz.admin.permissions)).id;
});

afterAll(releaseDevices);

describe("matériaux : reste à livrer", () => {
  it("propose l'activité avec les clients obligatoires", () => {
    expect(getActivityProfile("materiaux")?.required).toContain("customers");
  });

  it("sort le stock à la vente et suit les enlèvements jusqu'au bout", async () => {
    const before = await stock();
    const { sale } = { sale: await sell(100, 80) } as { sale: { id: number } };
    expect(await stock()).toBe(before - 100);
    expect((await holdsOf(sale.id)).remaining).toBe(80);
    expect((await getHeldQuantities(device.db!, biz.storeId)).get(variantId)).toBe(80);
    await pick(sale.id, 30);
    await pick(sale.id, 20);
    expect((await holdsOf(sale.id)).remaining).toBe(30);
    await expect(pick(sale.id, 31)).rejects.toThrow();
    expect((await getReceiptExtras(device.db!, sale.id)).notes.join(" ")).toContain("30");
    await pick(sale.id, 30);
    expect((await listPendingSales(device.db!, { storeId: biz.storeId })).some((s) => s.saleId === sale.id)).toBe(false);
    expect(await listPickups(device.db!, sale.id)).toHaveLength(3);
  });

  it("annule un enlèvement avec un motif, sans rien supprimer", async () => {
    const sale = await sell(10, 10);
    const pickupId = await pick(sale.id, 4);
    await expect(cancelPickup(device.db!, { pickupId, reason: " ", userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
    await expect(cancelPickup(device.db!, { pickupId, reason: "erreur", userId: biz.cashier.id }, biz.cashier.permissions)).rejects.toThrow();
    await cancelPickup(device.db!, { pickupId, reason: "erreur", userId: biz.admin.id }, biz.admin.permissions);
    expect((await holdsOf(sale.id)).remaining).toBe(10);
    expect((await listPickups(device.db!, sale.id))[0]!.cancelled).toBe(true);
    await expect(cancelPickup(device.db!, { pickupId, reason: "bis", userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
  });

  it("refuse une vente sans client, sans écrire quoi que ce soit", async () => {
    const before = await stock();
    await expect(sell(5, 5, { customerId: undefined })).rejects.toThrow();
    await expect(sell(5, 6)).rejects.toThrow();
    expect(await stock()).toBe(before);
  });

  it("tout emporté à la caisse : rien à suivre", async () => {
    const sale = await sell(3, 0);
    expect(await getSalePending(device.db!, sale.id)).toEqual(new Map());
  });

  it("un remboursement annule d'abord ce qui n'a pas été enlevé et le remet en stock", async () => {
    const sale = await sell(20, 15); // 5 emportés, 15 sur le parc
    await expect(refund(sale.id, 4, false)).rejects.toThrow();
    const before = await stock();
    await refund(sale.id, 4, true);
    expect(await stock()).toBe(before + 4);
    expect((await holdsOf(sale.id)).remaining).toBe(11);
    // 2 sacs déchirés rapportés (non remis en stock) : le reste à enlever ne bouge pas.
    await refund(sale.id, 2, false, 2);
    expect((await holdsOf(sale.id)).remaining).toBe(11);
    // Il ne reste que 3 sacs chez le client : impossible d'en rapporter 4.
    await expect(refund(sale.id, 4, true, 4)).rejects.toThrow();
    // Tout le reste : les 11 non enlevés sont annulés, les 3 autres sont rapportés.
    await refund(sale.id, 14, true);
    expect((await holdsOf(sale.id)).remaining).toBe(0);
  });

  it("refuse d'annuler un enlèvement dont la marchandise a été rapportée et remboursée", async () => {
    const sale = await sell(8, 8);
    const pickupId = await pick(sale.id, 8);
    await refund(sale.id, 8, true);
    await expect(cancelPickup(device.db!, { pickupId, reason: "erreur", userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
  });
});

const today = () => new Date().toISOString().slice(0, 10);
const payments = async (kind: string) => (await device.db!.select().from(schema.payments).all()).filter((p) => p.referenceType === kind);

describe("matériaux : frais de camion", () => {
  it("facture le passage par une vente à part et garde le lien", async () => {
    const sale = await sell(20, 20);
    const before = await stock();
    const holdId = (await holdsOf(sale.id)).lines[0]!.holdId;
    const pickupId = await recordPickup(device.db!, { saleId: sale.id, lines: [{ holdId, quantity: 12 }], deliveryFee: 15000, userId: biz.admin.id }, biz.admin.permissions);
    expect(await stock()).toBe(before);
    expect((await holdsOf(sale.id)).remaining).toBe(8);
    const record = (await listPickups(device.db!, sale.id)).find((p) => p.id === pickupId)!;
    expect(record.deliveryFee).toBe(15000);
    const feeSale = (await device.db!.select().from(schema.sales).all()).find((s) => s.id === record.deliverySaleId)!;
    expect(feeSale.total).toBe(15000);
    expect(feeSale.customerId).toBe(customerId);
    // Frais encaissés : l'annulation du passage attend le remboursement.
    await expect(cancelPickup(device.db!, { pickupId, reason: "erreur", userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
    await refund(feeSale.id, 1, false);
    await cancelPickup(device.db!, { pickupId, reason: "erreur", userId: biz.admin.id }, biz.admin.permissions);
    expect((await holdsOf(sale.id)).remaining).toBe(20);
  });

  it("n'encaisse rien si le passage est refusé", async () => {
    const sale = await sell(5, 5);
    const holdId = (await holdsOf(sale.id)).lines[0]!.holdId;
    const count = (await device.db!.select().from(schema.sales).all()).length;
    await expect(recordPickup(device.db!, { saleId: sale.id, lines: [{ holdId, quantity: 6 }], deliveryFee: 5000, userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
    expect((await device.db!.select().from(schema.sales).all()).length).toBe(count);
    expect(await listPickups(device.db!, sale.id)).toHaveLength(0);
  });
});

describe("matériaux : commande avant arrivage", () => {
  let tiles: number;
  let supplierId: number;

  beforeAll(async () => {
    const db = device.db!;
    tiles = (await createProduct(db, { name: "Fer 12 mm", purchasePrice: 3000, salePrice: 4000, createdBy: biz.admin.id }, biz.admin.permissions)).defaultVariant.id;
    supplierId = (await createSupplier(db, { name: "Aciers", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  });

  const order = (quantity: number, deposit: number) =>
    createMateriauxOrder(
      device.db!,
      { storeId: biz.storeId, customerId, lines: [{ variantId: tiles, quantity, unitPrice: 4000 }], deposit, expectedDate: today(), userId: biz.admin.id },
      biz.admin.permissions,
    );
  const view = async (id: number) => (await listMateriauxOrders(device.db!, biz.storeId)).pending.find((o) => o.id === id);
  const serve = (orderId: number, later = false) => serveMateriauxOrder(device.db!, { orderId, paymentMethod: "cash", later, userId: biz.admin.id }, biz.admin.permissions);
  const tileStock = async () => (await getStockLevels(device.db!, biz.storeId)).filter((l) => l.variantId === tiles).reduce((n, l) => n + l.quantity, 0);

  it("encaisse une avance sans toucher au stock, puis vend à la réception", async () => {
    const created = await order(50, 80000);
    expect(await tileStock()).toBe(0);
    expect((await payments(MATERIAUX_ORDER_DEPOSIT_KIND)).map((p) => p.amount)).toContain(80000);
    expect((await view(created.id))!.ready).toBe(false);
    await expect(serve(created.id)).rejects.toThrow();

    // Arrivage (en réserve) : la commande devient prête.
    await createPurchase(device.db!, { userId: biz.admin.id, supplierId, items: [{ variantId: tiles, quantity: 60, unitCost: 3000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
    expect((await view(created.id))!.ready).toBe(true);

    const sale = await serve(created.id, true);
    expect(sale.total).toBe(200000);
    expect(await tileStock()).toBe(10);
    const paid = (await payments("sale")).filter((p) => p.referenceId === sale.id);
    expect(paid.map((p) => p.amount)).toEqual([120000]);
    // Reste sur le parc jusqu'à l'enlèvement.
    expect((await holdsOf(sale.id)).remaining).toBe(50);
    expect(await view(created.id)).toBeUndefined();
    await expect(serve(created.id)).rejects.toThrow();
  });

  it("sert les commandes les plus anciennes d'abord", async () => {
    const first = await order(8, 0);
    const second = await order(8, 0);
    expect((await view(first.id))!.ready).toBe(true);
    expect((await view(second.id))!.lines[0]!.available).toBe(2);
    expect((await view(second.id))!.ready).toBe(false);
    for (const o of [first, second]) await cancelMateriauxOrder(device.db!, { orderId: o.id, userId: biz.admin.id }, biz.admin.permissions);
  });

  it("annule en rendant ou en gardant l'avance, sans toucher au stock", async () => {
    const before = await tileStock();
    const rendered = await order(3, 5000);
    await expect(cancelMateriauxOrder(device.db!, { orderId: rendered.id, userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
    await cancelMateriauxOrder(device.db!, { orderId: rendered.id, deposit: "refund", userId: biz.admin.id }, biz.admin.permissions);
    expect((await payments("materiaux_order_refund")).map((p) => p.amount)).toContain(5000);

    const kept = await order(3, 4000);
    await cancelMateriauxOrder(device.db!, { orderId: kept.id, deposit: "keep", userId: biz.admin.id }, biz.admin.permissions);
    const row = (await listMateriauxOrders(device.db!, biz.storeId)).closed.find((o) => o.id === kept.id)!;
    expect(row.depositOutcome).toBe("kept");
    expect(await tileStock()).toBe(before);
  });

  it("garde le bilan équilibré : l'avance est une dette tant que la commande est en attente", async () => {
    const gap = async () => (await getBalanceSheet(device.db!, "2100-01-01")).equityGap;
    const before = await gap();
    const pending = await order(2, 3000);
    expect(await gap()).toBeCloseTo(before, 2);
    await cancelMateriauxOrder(device.db!, { orderId: pending.id, deposit: "refund", userId: biz.admin.id }, biz.admin.permissions);
    expect(await gap()).toBeCloseTo(before, 2);
  });

  it("refuse une avance supérieure au total et une commande sans client", async () => {
    await expect(order(1, 4001)).rejects.toThrow();
    await expect(
      createMateriauxOrder(device.db!, { storeId: biz.storeId, lines: [{ variantId: tiles, quantity: 1, unitPrice: 4000 }], deposit: 0, userId: biz.admin.id }, biz.admin.permissions),
    ).rejects.toThrow();
  });
});

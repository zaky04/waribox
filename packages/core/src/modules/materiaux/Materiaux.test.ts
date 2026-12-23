import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getActivityProfile } from "../activities";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getReceiptExtras } from "../../services/receiptExtensions";
import { createRefund } from "../../services/RefundsService";
import { createSale } from "../../services/SalesService";
import { getStockLevels, transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { updateSettings } from "../../services/SettingsService";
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

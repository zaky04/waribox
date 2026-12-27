import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { todayISO } from "../../domain/expiry";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { listGasRecovery, listGasCustomerPrices, recordGasReminder, removeGasCustomerPrice, setGasCustomerPrice } from "./GasClients";
import { completeDelivery, createDelivery } from "./GasDeliveryService";
import { removeGasProfile, upsertGasProfile } from "./GasService";
import "./GasSaleExtension";

let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let variantId: number;
let customerId: number;

const sell = (unitPrice: number, quantity = 1, extra: Record<string, unknown> = {}) =>
  createSale(
    device.db!,
    { userId: biz.cashier.id, saleMode: "pos", customerId, items: [{ variantId, quantity, unitPrice }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, ...extra },
    biz.cashier.permissions,
  );

beforeAll(async () => {
  device = await createDevice("gaz-clients");
  const db = device.db!;
  biz = await seedBusiness(db);
  await updateSettings(db, { sectorType: "gaz" }, biz.admin.permissions);
  const p = await createProduct(db, { name: "Butane 12,5 kg", purchasePrice: 4000, salePrice: 5200, createdBy: biz.admin.id }, biz.admin.permissions);
  productId = p.product.id;
  variantId = p.defaultVariant.id;
  const supplierId = (await createSupplier(db, { name: "F", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await createPurchase(db, { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 60, unitCost: 4000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
  await transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 60, userId: biz.admin.id }, biz.admin.permissions);
  customerId = (await createCustomer(db, { fullName: "Awa", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await upsertGasProfile(db, { productId, brand: "Oryx", sizeKg: 12.5, depositAmount: 8000, wholesalePrice: 5000, wholesaleMinQty: 10 }, biz.admin.permissions);
});

afterAll(releaseDevices);

describe("prix des clients du dépôt", () => {
  it("un caissier vend au gros à partir du seuil, pas en dessous", async () => {
    await expect(sell(5000, 9)).rejects.toThrow();
    expect((await sell(5000, 10)).total).toBe(50000);
  });

  it("le prix négocié est permis pour ce client seulement, et son retrait le referme", async () => {
    await expect(sell(4900)).rejects.toThrow();
    await expect(setGasCustomerPrice(device.db!, { customerId, productId, price: 4900 }, biz.cashier.permissions)).rejects.toThrow();
    await setGasCustomerPrice(device.db!, { customerId, productId, price: 4900, userId: biz.admin.id }, biz.admin.permissions);
    expect((await sell(4900)).total).toBe(4900);
    await expect(sell(4900, 1, { customerId: null })).rejects.toThrow();
    await expect(sell(4800)).rejects.toThrow();
  });

  it("la livraison est chiffrée au prix du client", async () => {
    const delivery = await createDelivery(
      device.db!,
      { storeId: biz.storeId, customerId, mode: "exchange", paymentMethod: "cash", items: [{ productId, quantity: 2 }], userId: biz.admin.id },
      biz.admin.permissions,
    );
    await completeDelivery(device.db!, { deliveryId: delivery.id, userId: biz.admin.id }, biz.admin.permissions);
    const sale = (await device.db!.select().from(schema.sales).all()).at(-1)!;
    expect(sale.total).toBe(9800);
    const [price] = await listGasCustomerPrices(device.db!);
    await removeGasCustomerPrice(device.db!, price!.id, biz.admin.id, biz.admin.permissions);
    await expect(sell(4900)).rejects.toThrow();
  });
});

describe("recouvrement", () => {
  it("liste la dette, note une relance et signale la promesse non tenue", async () => {
    await sell(5200, 1, { paymentMethod: "credit", amountPaid: 0, userId: biz.admin.id });
    await expect(recordGasReminder(device.db!, { customerId, channel: "call", promisedDate: "2000-01-01", userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
    await recordGasReminder(device.db!, { customerId, channel: "call", promisedDate: todayISO(), userId: biz.admin.id }, biz.admin.permissions);
    const [row] = await listGasRecovery(device.db!, biz.storeId);
    expect(row).toMatchObject({ name: "Awa", balance: 5200, promiseBroken: false, lastReminder: { channel: "call" } });
    const later = "2099-01-01";
    expect((await listGasRecovery(device.db!, biz.storeId, later))[0]).toMatchObject({ promiseBroken: true });
  });

  it("signale une consigne de plus de 60 jours, sans dette", async () => {
    const other = (await createCustomer(device.db!, { fullName: "Bakary", createdBy: biz.admin.id }, biz.admin.permissions)).id;
    await sell(5200, 2, { customerId: other, userId: biz.admin.id, extensions: { gaz: { lines: [{ variantId, mode: "deposit" }] } } });
    expect((await listGasRecovery(device.db!)).map((r) => r.name)).toEqual(["Awa"]);
    await device.db!.update(schema.gasDepositMovements).set({ createdAt: "2026-01-01 10:00:00" }).run();
    const rows = await listGasRecovery(device.db!);
    expect(rows.find((r) => r.name === "Bakary")).toMatchObject({ balance: 0, oldBottles: 2 });
  });

  it("retirer la fiche gaz retire les prix négociés", async () => {
    const p = await createProduct(device.db!, { name: "Butane 6 kg", purchasePrice: 1500, salePrice: 2000, createdBy: biz.admin.id }, biz.admin.permissions);
    await upsertGasProfile(device.db!, { productId: p.product.id, brand: "Oryx", sizeKg: 6, depositAmount: 3000 }, biz.admin.permissions);
    await setGasCustomerPrice(device.db!, { customerId, productId: p.product.id, price: 1900 }, biz.admin.permissions);
    await removeGasProfile(device.db!, p.product.id, biz.admin.permissions);
    expect(await listGasCustomerPrices(device.db!)).toEqual([]);
  });
});

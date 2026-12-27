import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getCashFlow } from "../../services/ReportsService";
import { updateSettings } from "../../services/SettingsService";
import { transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { cancelDelivery, completeDelivery, createDelivery, getDeliveryAmounts } from "./GasDeliveryService";
import { upsertGasProfile } from "./GasService";
import "./GasSaleExtension";

let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let customerId: number;
let sessionId: number;

const drawer = async () => {
  const session = (await device.db!.select().from(schema.cashSessions).all()).find((s) => s.id === sessionId)!;
  return getExpectedCashAmount(device.db!, session);
};
const order = (advance: number, mode: "exchange" | "deposit" = "exchange") =>
  createDelivery(
    device.db!,
    { storeId: biz.storeId, customerId, mode, paymentMethod: "cash", items: [{ productId, quantity: 2 }], deliveryFee: 500, advance, userId: biz.admin.id },
    biz.admin.permissions,
  );

beforeAll(async () => {
  device = await createDevice("gaz-acompte");
  const db = device.db!;
  biz = await seedBusiness(db);
  await updateSettings(db, { sectorType: "gaz" }, biz.admin.permissions);
  const p = await createProduct(db, { name: "Butane 12,5 kg", purchasePrice: 4000, salePrice: 5200, createdBy: biz.admin.id }, biz.admin.permissions);
  productId = p.product.id;
  const supplierId = (await createSupplier(db, { name: "F", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await createPurchase(db, { userId: biz.admin.id, supplierId, items: [{ variantId: p.defaultVariant.id, quantity: 20, unitCost: 4000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
  await transferStock(db, { variantId: p.defaultVariant.id, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 20, userId: biz.admin.id }, biz.admin.permissions);
  customerId = (await createCustomer(db, { fullName: "Awa", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await upsertGasProfile(db, { productId, brand: "Oryx", sizeKg: 12.5, depositAmount: 8000 }, biz.admin.permissions);
  sessionId = (await openSession(db, { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 1000 }, biz.admin.permissions)).id;
});

afterAll(releaseDevices);

describe("acompte à la commande de livraison", () => {
  it("entre en caisse à la commande, se déduit à la livraison, sans compter deux fois", async () => {
    await expect(order(10901)).rejects.toThrow();
    expect(await drawer()).toBe(1000);
    const delivery = await order(3000, "deposit");
    expect(await drawer()).toBe(4000);
    // 2 × 5 200 + 500 de frais − 3 000 + 2 consignes.
    expect((await getDeliveryAmounts(device.db!, biz.storeId)).get(delivery.id)).toBe(7900 + 16000);
    const { cashDue } = await completeDelivery(device.db!, { deliveryId: delivery.id, userId: biz.admin.id }, biz.admin.permissions);
    expect(cashDue).toBe(7900 + 16000);
    // Les espèces du livreur ne sont pas encore au tiroir.
    expect(await drawer()).toBe(4000);
    const sale = (await device.db!.select().from(schema.sales).all()).at(-1)!;
    expect(sale).toMatchObject({ total: 10900, paymentStatus: "paid" });
    const flow = await getCashFlow(device.db!, { from: "2000-01-01", to: "2100-01-01" });
    expect(flow.byMonth.reduce((n, m) => n + m.cashIn, 0)).toBe(10900 + 16000);
  });

  it("est rendu quand la commande est annulée, avec le droit de rembourser", async () => {
    const before = await drawer();
    const delivery = await order(2000);
    await expect(cancelDelivery(device.db!, delivery.id, biz.cashier.id, biz.cashier.permissions)).rejects.toThrow();
    expect(await drawer()).toBe(before + 2000);
    expect(await cancelDelivery(device.db!, delivery.id, biz.admin.id, biz.admin.permissions)).toBe(2000);
    expect(await drawer()).toBe(before);
  });
});

import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { closeSession, getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getCashFlow } from "../../services/ReportsService";
import { createSale } from "../../services/SalesService";
import { getStockLevels, transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { getDepositLiability, listCustomerHoldings, listGasStock, recordCustomerReturn, upsertGasProfile } from "./GasService";
import "./GasSaleExtension";
import type { GasSaleData } from "./GasSaleExtension";

let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let variantId: number;
let customerId: number;
let sessionId: number;

const surfaceStock = async () => (await getStockLevels(device.db!, biz.storeId)).filter((l) => l.variantId === variantId && l.locationId === biz.locations.surface).reduce((n, l) => n + l.quantity, 0);
const drawer = async () => {
  const session = (await device.db!.select().from(schema.cashSessions).all()).find((s) => s.id === sessionId)!;
  return getExpectedCashAmount(device.db!, session);
};
const sell = (qty: number, gas: GasSaleData, extra: Record<string, unknown> = {}) =>
  createSale(
    device.db!,
    {
      userId: biz.admin.id,
      saleMode: "pos",
      items: [{ variantId, quantity: qty, unitPrice: 6500 }],
      paymentMethod: "cash",
      surfaceLocationId: biz.locations.surface,
      storeId: biz.storeId,
      extensions: { gaz: gas },
      ...extra,
    },
    biz.admin.permissions,
  );

beforeAll(async () => {
  device = await createDevice("gaz-vente");
  const db = device.db!;
  biz = await seedBusiness(db);
  const p = await createProduct(db, { name: "Butane 12,5 kg", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, biz.admin.permissions);
  productId = p.product.id;
  variantId = p.defaultVariant.id;
  const supplierId = (await createSupplier(db, { name: "F", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await createPurchase(db, { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 20, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
  await transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 20, userId: biz.admin.id }, biz.admin.permissions);
  customerId = (await createCustomer(db, { fullName: "Awa", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await upsertGasProfile(db, { productId, brand: "PETROCI", sizeKg: 12.5, depositAmount: 10000 }, biz.admin.permissions);
  sessionId = (await openSession(db, { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 1000 }, biz.admin.permissions)).id;
});

afterAll(releaseDevices);

describe("vente gaz : échange et consigne", () => {
  it("échange : le prix du gaz seul est encaissé, la vide entre en stock", async () => {
    const sale = await sell(2, { lines: [{ variantId, mode: "exchange" }] });
    expect(sale.total).toBe(13000);
    expect(await surfaceStock()).toBe(18);
    expect((await listGasStock(device.db!, biz.storeId))[0]!.empty).toBe(2);
    expect(await drawer()).toBe(1000 + 13000);
  });

  it("avec consigne : la consigne est encaissée à part, hors chiffre d'affaires, et rattachée au client", async () => {
    const sale = await sell(1, { lines: [{ variantId, mode: "deposit" }] }, { customerId });
    expect(sale.total).toBe(6500);
    expect(await surfaceStock()).toBe(17);
    expect(await listCustomerHoldings(device.db!, customerId)).toMatchObject([{ bottles: 1, deposit: 10000 }]);
    expect(await drawer()).toBe(14000 + 6500 + 10000);
    const flow = await getCashFlow(device.db!, { from: "2000-01-01", to: "2100-01-01" });
    expect(flow.byMonth.reduce((n, m) => n + m.cashIn, 0)).toBe(13000 + 6500 + 10000);
  });

  it("une consigne sans client annule toute la vente (stock, caisse, consignes)", async () => {
    const before = await drawer();
    await expect(sell(1, { lines: [{ variantId, mode: "deposit" }] })).rejects.toThrow();
    expect(await surfaceStock()).toBe(17);
    expect(await drawer()).toBe(before);
    expect((await getDepositLiability(device.db!)).bottles).toBe(1);
  });

  it("une vente à crédit encaisse quand même la consigne, jamais à crédit", async () => {
    const before = await drawer();
    await sell(1, { lines: [{ variantId, mode: "deposit" }] }, { customerId, paymentMethod: "credit", amountPaid: 0 });
    expect(await drawer()).toBe(before + 10000);
  });

  it("le retour d'une bouteille sort la consigne du tiroir", async () => {
    const before = await drawer();
    await recordCustomerReturn(device.db!, { customerId, productId, storeId: biz.storeId, quantity: 1, userId: biz.admin.id }, biz.admin.permissions);
    expect(await drawer()).toBe(before - 10000);
  });

  it("l'écart de caisse à la clôture tient compte des consignes", async () => {
    const expected = await drawer();
    const result = await closeSession(device.db!, { sessionId, closingAmount: expected }, biz.admin.permissions);
    expect(result.expectedAmount).toBe(expected);
  });

  it("refuse un module d'activité inconnu", async () => {
    await expect(
      createSale(device.db!, { userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: 1, unitPrice: 6500 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, extensions: { inconnu: {} } }, biz.admin.permissions),
    ).rejects.toThrow();
  });
});

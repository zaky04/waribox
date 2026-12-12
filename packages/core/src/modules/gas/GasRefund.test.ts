import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { getCashFlow } from "../../services/ReportsService";
import { createSale } from "../../services/SalesService";
import { transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { getCustomerHolding, getDepositLiability, getEmptyBalance, recordCustomerReturn, upsertGasProfile } from "./GasService";
import "./GasSaleExtension";

let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let variantId: number;
let customerId: number;
let sessionId: number;

const drawer = async () => {
  const session = (await device.db!.select().from(schema.cashSessions).all()).find((s) => s.id === sessionId)!;
  return getExpectedCashAmount(device.db!, session);
};
const sell = (qty: number, mode: "deposit" | "exchange") =>
  createSale(
    device.db!,
    {
      userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: qty, unitPrice: 6500 }], paymentMethod: "cash",
      surfaceLocationId: biz.locations.surface, storeId: biz.storeId, customerId, extensions: { gaz: { lines: [{ variantId, mode }] } },
    },
    biz.admin.permissions,
  );
const refund = async (saleId: number, quantity: number, restock: boolean, extensions?: Record<string, unknown>) => {
  const item = (await device.db!.select().from(schema.saleItems).all()).find((i) => i.saleId === saleId)!;
  return createRefund(device.db!, { saleId, items: [{ saleItemId: item.id, quantity, restock }], reason: "retour", method: "cash", userId: biz.admin.id, extensions }, biz.admin.permissions);
};

beforeAll(async () => {
  device = await createDevice("gaz-refund");
  const db = device.db!;
  biz = await seedBusiness(db);
  const p = await createProduct(db, { name: "Butane", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, biz.admin.permissions);
  productId = p.product.id;
  variantId = p.defaultVariant.id;
  const supplierId = (await createSupplier(db, { name: "F", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await createPurchase(db, { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 30, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
  await transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 30, userId: biz.admin.id }, biz.admin.permissions);
  customerId = (await createCustomer(db, { fullName: "Awa", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await upsertGasProfile(db, { productId, brand: "P", sizeKg: 12.5, depositAmount: 10000 }, biz.admin.permissions);
  sessionId = (await openSession(db, { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, biz.admin.permissions)).id;
});
afterAll(releaseDevices);

describe("remboursement d'une vente gaz avec consigne", () => {
  it("remboursement partiel : consigne rendue au prorata, vides réintégrées, hors chiffre d'affaires", async () => {
    const sale = await sell(3, "deposit"); // 19 500 + 30 000 de consigne
    const before = await drawer();
    const liabilityBefore = await getDepositLiability(device.db!);
    const r = await refund(sale.id, 1, false);
    expect(r.total).toBe(6500);
    // espèces : prix du gaz 6 500 + consigne 10 000
    expect(await drawer()).toBe(before - 6500 - 10000);
    expect((await getDepositLiability(device.db!)).amount).toBe(liabilityBefore.amount - 10000);
    expect((await getDepositLiability(device.db!)).bottles).toBe(liabilityBefore.bottles - 1);
    expect(await getEmptyBalance(device.db!, productId, biz.storeId)).toBe(1);
    const pays = (await device.db!.select().from(schema.payments).all()).filter((p) => p.referenceType === "gas_deposit_refund");
    expect(pays).toHaveLength(1);
    expect(pays[0]!.amount).toBe(10000);
    const refunds = await device.db!.select().from(schema.refunds).all();
    expect(refunds.find((x) => x.id === r.id)!.total).toBe(6500); // la consigne n'entre pas dans le remboursement de vente
  });

  it("remboursement du reste : total jamais supérieur à la consigne versée, bouteille remise en stock = pas de vide", async () => {
    const sale = await sell(2, "deposit");
    await refund(sale.id, 1, true);
    const empties = await getEmptyBalance(device.db!, productId, biz.storeId);
    const before = await drawer();
    await refund(sale.id, 1, true);
    expect(await drawer()).toBe(before - 6500 - 10000);
    expect(await getEmptyBalance(device.db!, productId, biz.storeId)).toBe(empties);
    const rows = (await device.db!.select().from(schema.gasDepositMovements).all()).filter((m) => m.referenceType === "sale" && m.referenceId === sale.id);
    expect(rows.reduce((n, m) => n + m.amountDelta, 0)).toBe(20000);
    const cf = await getCashFlow(device.db!, { from: "2000-01-01", to: "2100-01-01" });
    expect(cf.byMonth.reduce((n, m) => n + m.cashOut, 0)).toBeGreaterThan(0);
  });

  it("vente sans consigne (échange) : remboursement inchangé, aucune écriture gaz", async () => {
    const sale = await sell(1, "exchange");
    const movs = (await device.db!.select().from(schema.gasDepositMovements).all()).length;
    const before = await drawer();
    await refund(sale.id, 1, true);
    expect(await drawer()).toBe(before - 6500);
    expect((await device.db!.select().from(schema.gasDepositMovements).all()).length).toBe(movs);
  });

  it("un échec du module annule tout le remboursement", async () => {
    const sale = await sell(1, "deposit");
    const before = await drawer();
    const refundsBefore = (await device.db!.select().from(schema.refunds).all()).length;
    await expect(refund(sale.id, 1, false, { gaz: { lines: [{ variantId, emptiesReturned: 5 }] } })).rejects.toThrow();
    await expect(refund(sale.id, 1, false, { inconnu: {} })).rejects.toThrow();
    expect(await drawer()).toBe(before);
    expect((await device.db!.select().from(schema.refunds).all()).length).toBe(refundsBefore);
  });
});

describe("consigne déjà rendue au retour de la bouteille", () => {
  it("le remboursement de la vente ne la rend pas une seconde fois", async () => {
    const first = customerId;
    customerId = (await createCustomer(device.db!, { fullName: "Kofi", createdBy: biz.admin.id }, biz.admin.permissions)).id;
    try {
      const sale = await sell(2, "deposit");
      await recordCustomerReturn(device.db!, { customerId, productId, storeId: biz.storeId, quantity: 1, userId: biz.admin.id }, biz.admin.permissions);
      const before = await drawer();
      const empties = await getEmptyBalance(device.db!, productId, biz.storeId);
      await refund(sale.id, 1, false);
      // Il reste une bouteille chez le client : sa consigne est rendue, une fois.
      expect(await drawer()).toBe(before - 6500 - 10000);
      expect(await getCustomerHolding(device.db!, customerId, productId)).toEqual({ bottles: 0, deposit: 0 });
      expect(await getEmptyBalance(device.db!, productId, biz.storeId)).toBe(empties + 1);
      await refund(sale.id, 1, false);
      // Plus rien chez le client : seul le gaz est remboursé, ni consigne ni vide de plus.
      expect(await drawer()).toBe(before - 2 * 6500 - 10000);
      expect(await getCustomerHolding(device.db!, customerId, productId)).toEqual({ bottles: 0, deposit: 0 });
      expect(await getEmptyBalance(device.db!, productId, biz.storeId)).toBe(empties + 1);
    } finally {
      customerId = first;
    }
  });

  it("prix de consigne changé entre deux ventes : jamais plus que le montant encore détenu", async () => {
    const first = customerId;
    customerId = (await createCustomer(device.db!, { fullName: "Yao", createdBy: biz.admin.id }, biz.admin.permissions)).id;
    try {
      await sell(1, "deposit");
      await upsertGasProfile(device.db!, { productId, brand: "P", sizeKg: 12.5, depositAmount: 12000 }, biz.admin.permissions);
      const dear = await sell(1, "deposit");
      // Retour d'une bouteille : la consigne moyenne (11 000) est rendue, il reste 11 000.
      await recordCustomerReturn(device.db!, { customerId, productId, storeId: biz.storeId, quantity: 1, userId: biz.admin.id }, biz.admin.permissions);
      const before = await drawer();
      await refund(dear.id, 1, false);
      expect(await drawer()).toBe(before - 6500 - 11000);
      expect(await getCustomerHolding(device.db!, customerId, productId)).toEqual({ bottles: 0, deposit: 0 });
    } finally {
      customerId = first;
      await upsertGasProfile(device.db!, { productId, brand: "P", sizeKg: 12.5, depositAmount: 10000 }, biz.admin.permissions);
    }
  });
});

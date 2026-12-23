import { schema } from "@gestion-boutique/database";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { createCustomer } from "../../services/CustomersService";
import { createSale } from "../../services/SalesService";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { updateSettings } from "../../services/SettingsService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { getReceiptExtras } from "../../services/receiptExtensions";
import "./GasSaleExtension";
import { completeDelivery, createDelivery, listDriverCashDue } from "./GasDeliveryService";
import { getGasReceiptExtras, gasReceiptNotes } from "./GasReceiptService";
import { adjustEmpties, listGasStock, upsertGasProfile } from "./GasService";

let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let variantId: number;
let customerId: number;

const row = async () => (await listGasStock(device.db!, biz.storeId))[0]!;
const saleTotal = async (saleId: number) => (await device.db!.select().from(schema.sales).where(eq(schema.sales.id, saleId)).get())!.total;
const paymentOf = async (saleId: number) =>
  (await device.db!.select().from(schema.payments).where(and(eq(schema.payments.referenceType, "sale"), eq(schema.payments.referenceId, saleId))).get())?.amount ?? 0;
const order = (qty: number, extra: Record<string, unknown> = {}) =>
  createDelivery(
    device.db!,
    { storeId: biz.storeId, customerId, items: [{ productId, quantity: qty }], mode: "exchange", paymentMethod: "cash", driverId: biz.manager.id, userId: biz.admin.id, ...extra },
    biz.admin.permissions,
  );

beforeAll(async () => {
  device = await createDevice("gaz-recu");
  const db = device.db!;
  biz = await seedBusiness(db);
  const p = await createProduct(db, { name: "Butane 12,5 kg", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, biz.admin.permissions);
  productId = p.product.id;
  variantId = p.defaultVariant.id;
  const supplierId = (await createSupplier(db, { name: "F", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  customerId = (await createCustomer(db, { fullName: "Awa", address: "Cocody", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await upsertGasProfile(db, { productId, brand: "PETROCI", sizeKg: 12.5, depositAmount: 10000 }, biz.admin.permissions);
  await adjustEmpties(db, { productId, storeId: biz.storeId, delta: 4, reason: "Stock initial de vides" }, biz.admin.permissions);
  await createPurchase(
    db,
    { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 10, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId },
    biz.admin.permissions,
  );
  await transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 10, userId: biz.admin.id }, biz.admin.permissions);
});

afterAll(releaseDevices);

describe("frais de livraison", () => {
  it("sans frais, une commande se valide exactement comme avant (total = gaz, 0 de frais)", async () => {
    const d = await order(2);
    expect(d.deliveryFee).toBe(0);
    const { saleId, cashDue } = await completeDelivery(device.db!, { deliveryId: d.id, userId: biz.admin.id }, biz.admin.permissions);
    expect(cashDue).toBe(2 * 6500);
    expect(await saleTotal(saleId)).toBe(2 * 6500);
    expect(await paymentOf(saleId)).toBe(2 * 6500);
  });

  it("en espèces, les frais entrent dans le total de la vente (recette) et dans les espèces du livreur", async () => {
    const d = await order(2, { deliveryFee: 1500 });
    expect(d.deliveryFee).toBe(1500);
    const { saleId, cashDue } = await completeDelivery(device.db!, { deliveryId: d.id, userId: biz.admin.id }, biz.admin.permissions);
    expect(cashDue).toBe(2 * 6500 + 1500);
    expect(await saleTotal(saleId)).toBe(2 * 6500 + 1500);
    expect(await paymentOf(saleId)).toBe(2 * 6500 + 1500);
    const sale = (await device.db!.select().from(schema.sales).where(eq(schema.sales.id, saleId)).get())!;
    expect(sale.taxTotal).toBe(0);
    // Le livreur détient aussi la première livraison (sans frais) : 13 000 + 14 500.
    expect(await listDriverCashDue(device.db!, biz.storeId)).toMatchObject([{ deliveries: 2, expected: 2 * 6500 + (2 * 6500 + 1500) }]);
  });

  it("à crédit, les frais restent une créance : ni espèces du livreur, ni consigne", async () => {
    const d = await order(1, { mode: "deposit", paymentMethod: "credit", deliveryFee: 1000 });
    const { saleId, cashDue } = await completeDelivery(device.db!, { deliveryId: d.id, userId: biz.admin.id }, biz.admin.permissions);
    expect(cashDue).toBe(10000);
    expect(await saleTotal(saleId)).toBe(6500 + 1000);
    expect(await paymentOf(saleId)).toBe(0);
  });

  it("des frais négatifs ou non numériques sont refusés à la commande", async () => {
    await expect(order(1, { deliveryFee: -5 })).rejects.toThrow();
    await expect(order(1, { deliveryFee: Number.NaN })).rejects.toThrow();
    expect((await row()).full).toBe(10 - 2 - 2 - 1);
  });
});

describe("ticket gaz", () => {
  it("lit les vides reprises et la consigne, séparés du chiffre d'affaires", async () => {
    const exchange = await order(2, { deliveryFee: 1500 });
    const ex = await completeDelivery(device.db!, { deliveryId: exchange.id, userId: biz.admin.id }, biz.admin.permissions);
    expect(await getGasReceiptExtras(device.db!, ex.saleId)).toEqual({ deliveryFee: 1500, emptiesTaken: 2, depositBottles: 0, depositAmount: 0, troc: null, loanedBottles: 0 });
    // Le ticket commun (historique des ventes) reprend les frais en ligne et les vides en mention.
    const receipt = await getReceiptExtras(device.db!, ex.saleId);
    expect(receipt.lines).toEqual([{ label: "Frais de livraison", quantity: 1, unitPrice: 1500, total: 1500 }]);
    expect(receipt.notes).toEqual([expect.stringContaining("2")]);
    expect(await getReceiptExtras(device.db!, 999999)).toEqual({ lines: [], notes: [] });

    const deposit = await order(1, { mode: "deposit", paymentMethod: "cash" });
    const dep = await completeDelivery(device.db!, { deliveryId: deposit.id, userId: biz.admin.id }, biz.admin.permissions);
    expect(await getGasReceiptExtras(device.db!, dep.saleId)).toEqual({ deliveryFee: 0, emptiesTaken: 0, depositBottles: 1, depositAmount: 10000, troc: null, loanedBottles: 0 });
    // La consigne n'entre pas dans le total du ticket.
    expect(await saleTotal(dep.saleId)).toBe(6500);
  });

  it("une vente sans gaz n'a aucun élément à imprimer", async () => {
    const extras = await getGasReceiptExtras(device.db!, 999999);
    expect(extras).toEqual({ deliveryFee: 0, emptiesTaken: 0, depositBottles: 0, depositAmount: 0, troc: null, loanedBottles: 0 });
    expect(gasReceiptNotes(extras)).toEqual([]);
  });

  it("une consigne et des vides reprises donnent une ligne chacun sous le paiement", () => {
    expect(gasReceiptNotes({ deliveryFee: 0, emptiesTaken: 2, depositBottles: 0, depositAmount: 0, troc: null, loanedBottles: 0 })).toHaveLength(1);
    expect(gasReceiptNotes({ deliveryFee: 1500, emptiesTaken: 0, depositBottles: 1, depositAmount: 10000, troc: null, loanedBottles: 0 })).toHaveLength(1);
    expect(gasReceiptNotes({ deliveryFee: 0, emptiesTaken: 1, depositBottles: 1, depositAmount: 10000, troc: null, loanedBottles: 0 })).toHaveLength(2);
  });
});

describe("createSale avec frais de livraison", () => {
  it("les frais s'ajoutent au total sans toucher au stock ni à la TVA des articles", async () => {
    const before = await row();
    const sale = await createSale(
      device.db!,
      {
        userId: biz.admin.id,
        customerId,
        saleMode: "pos",
        items: [{ variantId, quantity: 1, unitPrice: 6500 }],
        paymentMethod: "cash",
        surfaceLocationId: biz.locations.surface,
        storeId: biz.storeId,
        deliveryFee: 800,
      },
      biz.admin.permissions,
    );
    expect(sale.total).toBe(7300);
    expect(sale.subtotal).toBe(6500);
    expect((await row()).surface).toBe(before.surface - 1);
  });

  it("les frais sont une recette du compte de résultat, remise comprise, et ne créent aucun écart au bilan", async () => {
    const db = device.db!;
    const today = new Date().toISOString().slice(0, 10);
    const range = { from: "2000-01-01", to: "2100-01-01" };
    const revenueBefore = (await getIncomeStatement(db, range)).revenue;
    const gapBefore = (await getBalanceSheet(db, today)).equityGap;
    await createSale(
      db,
      { userId: biz.admin.id, customerId, saleMode: "pos", items: [{ variantId, quantity: 1, unitPrice: 6500 }], discount: 500, paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, deliveryFee: 800 },
      biz.admin.permissions,
    );
    expect((await getIncomeStatement(db, range)).revenue - revenueBefore).toBe(6800);
    expect((await getBalanceSheet(db, today)).equityGap).toBeCloseTo(gapBefore, 6);
  });

  it("les points de fidélité se gagnent sur les articles, pas sur les frais", async () => {
    await updateSettings(device.db!, { loyaltyPointsRatio: 0.01 }, biz.admin.permissions);
    const supplierId = (await createSupplier(device.db!, { name: "G", createdBy: biz.admin.id }, biz.admin.permissions)).id;
    await createPurchase(device.db!, { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 2, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
    await transferStock(device.db!, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 2, userId: biz.admin.id }, biz.admin.permissions);
    const a = (await createCustomer(device.db!, { fullName: "Ama", createdBy: biz.admin.id }, biz.admin.permissions)).id;
    const b = (await createCustomer(device.db!, { fullName: "Bintou", createdBy: biz.admin.id }, biz.admin.permissions)).id;
    const sellTo = (customerId: number, deliveryFee: number) =>
      createSale(
        device.db!,
        { userId: biz.admin.id, customerId, saleMode: "pos", items: [{ variantId, quantity: 1, unitPrice: 6500 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, deliveryFee },
        biz.admin.permissions,
      );
    await sellTo(a, 0);
    await sellTo(b, 5000);
    const points = async (id: number) => (await device.db!.select().from(schema.customers).where(eq(schema.customers.id, id)).get())!.loyaltyPoints;
    const pa = await points(a);
    expect(pa).toBeGreaterThan(0);
    expect(await points(b)).toBe(pa);
  });

  it("refuse des frais négatifs avant toute écriture", async () => {
    await expect(
      createSale(
        device.db!,
        { userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: 1, unitPrice: 6500 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, deliveryFee: -1 },
        biz.admin.permissions,
      ),
    ).rejects.toThrow();
  });
});

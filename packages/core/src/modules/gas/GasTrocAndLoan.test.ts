import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { createSale } from "../../services/SalesService";
import { transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { getEmptyBalance, listCustomerHoldings, upsertGasProfile } from "./GasService";
import { getCustomerLoan, listCustomerLoans, payLoanedBottles, returnLoanedBottles } from "./GasLoanService";
import { listGasPark, submitGasCount } from "./GasParkService";
import { getGasReceiptExtras } from "./GasReceiptService";
import "./GasSaleExtension";
import type { GasSaleData } from "./GasSaleExtension";

// Troc entre marques et bouteilles prêtées : mouvements de bouteilles, argent et parc.
let device: TestDevice;
let biz: SeededBusiness;
let customerId: number;
let sessionId: number;
const ids: Record<"oryx" | "total" | "petro" | "small", { productId: number; variantId: number }> = {} as never;

const db = () => device.db!;
const empties = (model: keyof typeof ids) => getEmptyBalance(db(), ids[model].productId, biz.storeId);
const park = async (model: keyof typeof ids) => (await listGasPark(db(), biz.storeId)).find((r) => r.productId === ids[model].productId)!;
const drawer = async () => {
  const session = await db().select().from(schema.cashSessions).where(eq(schema.cashSessions.id, sessionId)).get();
  return getExpectedCashAmount(db(), session!);
};
const sell = (model: keyof typeof ids, quantity: number, gas: Omit<GasSaleData["lines"][number], "variantId">, extra: Record<string, unknown> = {}, unitPrice = 6000) =>
  createSale(
    db(),
    {
      userId: biz.admin.id,
      saleMode: "pos",
      items: [{ variantId: ids[model].variantId, quantity, unitPrice }],
      paymentMethod: "cash",
      surfaceLocationId: biz.locations.surface,
      storeId: biz.storeId,
      extensions: { gaz: { lines: [{ variantId: ids[model].variantId, ...gas }] } },
      ...extra,
    },
    biz.admin.permissions,
  );
const refund = async (saleId: number, quantity: number, restock: boolean) => {
  const item = (await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId)).get())!;
  return createRefund(db(), { saleId, userId: biz.admin.id, reason: "retour", method: "cash", items: [{ saleItemId: item.id, quantity, restock }] }, biz.admin.permissions);
};

beforeAll(async () => {
  device = await createDevice("gaz-troc");
  biz = await seedBusiness(db());
  const supplierId = (await createSupplier(db(), { name: "F", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  const models = { oryx: ["ORYX", 12.5], total: ["TOTAL", 12.5], petro: ["PETRO", 12.5], small: ["TOTAL", 6] } as const;
  for (const [key, [brand, sizeKg]] of Object.entries(models)) {
    const p = await createProduct(db(), { name: `${brand} ${sizeKg}`, purchasePrice: 5000, salePrice: 6000, createdBy: biz.admin.id }, biz.admin.permissions);
    ids[key as keyof typeof ids] = { productId: p.product.id, variantId: p.defaultVariant.id };
    await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId: p.defaultVariant.id, quantity: 20, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
    await transferStock(db(), { variantId: p.defaultVariant.id, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 20, userId: biz.admin.id }, biz.admin.permissions);
    await upsertGasProfile(db(), { productId: p.product.id, brand, sizeKg, depositAmount: 10000, trocSurcharge: key === "total" ? 500 : 0, trocRefused: key === "petro" }, biz.admin.permissions);
  }
  customerId = (await createCustomer(db(), { fullName: "Maquis Awa", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  sessionId = (await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, biz.admin.permissions)).id;
});

afterAll(releaseDevices);

describe("troc entre marques", () => {
  it("sort la pleine d'une marque, fait entrer la vide de l'autre et garde le supplément dans la vente", async () => {
    const before = await drawer();
    const sale = await sell("oryx", 2, { mode: "troc", trocProductId: ids.total.productId }, {}, 6500);
    expect(sale.total).toBe(13000);
    expect(await drawer()).toBe(before + 13000);
    expect(await empties("total")).toBe(2);
    expect(await empties("oryx")).toBe(0);
    expect(await park("oryx")).toMatchObject({ full: 18, park: 18, trocNet: -2 });
    expect(await park("total")).toMatchObject({ park: 22, trocNet: 2 });
    expect(await getGasReceiptExtras(db(), sale.id)).toMatchObject({ emptiesTaken: 2, troc: { bottles: 2, brand: "TOTAL", fee: 1000 } });

    // Remboursement avec remise en stock : le client récupère ses vides TOTAL.
    await refund(sale.id, 1, true);
    expect(await empties("total")).toBe(1);
    expect((await park("total")).trocNet).toBe(1);
    expect((await park("oryx")).trocNet).toBe(-1);
    // Sans remise en stock, les vides ne bougent pas.
    await refund(sale.id, 1, false);
    expect(await empties("total")).toBe(1);
  });

  it("refuse le modèle refusé, une autre contenance, le même modèle et le supplément oublié", async () => {
    const before = await park("oryx");
    await expect(sell("oryx", 1, { mode: "troc", trocProductId: ids.petro.productId })).rejects.toThrow();
    await expect(sell("oryx", 1, { mode: "troc", trocProductId: ids.small.productId })).rejects.toThrow();
    await expect(sell("oryx", 1, { mode: "troc", trocProductId: ids.oryx.productId })).rejects.toThrow();
    await expect(sell("oryx", 1, { mode: "troc" })).rejects.toThrow();
    await expect(sell("oryx", 1, { mode: "troc", trocProductId: ids.total.productId })).rejects.toThrow();
    expect(await park("oryx")).toEqual(before);
  });
});

describe("bouteilles prêtées", () => {
  it("exige un client", async () => {
    await expect(sell("oryx", 1, { mode: "loan" })).rejects.toThrow();
  });

  it("suit le prêt jusqu'au retour, puis au paiement de la consigne", async () => {
    const parkBefore = (await park("oryx")).park;
    const drawerBefore = await drawer();
    const sale = await sell("oryx", 3, { mode: "loan" }, { customerId, paymentMethod: "credit", amountPaid: 0 });
    expect(await drawer()).toBe(drawerBefore);
    expect(await park("oryx")).toMatchObject({ lent: 3, park: parkBefore, atCustomers: 0 });
    expect(await empties("oryx")).toBe(0);
    expect((await getGasReceiptExtras(db(), sale.id)).loanedBottles).toBe(3);

    await returnLoanedBottles(db(), { customerId, productId: ids.oryx.productId, storeId: biz.storeId, quantity: 1, userId: biz.admin.id }, biz.admin.permissions);
    expect(await empties("oryx")).toBe(1);
    expect((await listCustomerLoans(db()))[0]).toMatchObject({ customerName: "Maquis Awa", bottles: 2 });

    const paid = await payLoanedBottles(db(), { customerId, productId: ids.oryx.productId, storeId: biz.storeId, quantity: 1, method: "cash", userId: biz.admin.id }, biz.admin.permissions);
    expect(paid.depositAmount).toBe(10000);
    expect(await drawer()).toBe(drawerBefore + 10000);
    expect(await listCustomerHoldings(db())).toMatchObject([{ bottles: 1, deposit: 10000 }]);
    expect(await park("oryx")).toMatchObject({ lent: 1, atCustomers: 1, park: parkBefore });

    await expect(returnLoanedBottles(db(), { customerId, productId: ids.oryx.productId, storeId: biz.storeId, quantity: 2, userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();

    // Rembourser les 3 : seule la bouteille encore prêtée est soldée.
    await refund(sale.id, 3, true);
    expect(await getCustomerLoan(db(), customerId, ids.oryx.productId)).toBe(0);
    expect(await empties("oryx")).toBe(1);
  });

  it("un remboursement sans remise en stock fait entrer la vide, et le comptage montre le parc", async () => {
    const sale = await sell("oryx", 2, { mode: "loan" }, { customerId });
    await sell("oryx", 3, { mode: "exchange", deposits: 1, loans: 1 }, { customerId });
    expect(await getCustomerLoan(db(), customerId, ids.oryx.productId)).toBe(3);
    const before = await empties("oryx");
    await refund(sale.id, 1, false);
    expect(await getCustomerLoan(db(), customerId, ids.oryx.productId)).toBe(2);
    expect(await empties("oryx")).toBe(before + 1);

    const rows = await listGasPark(db(), biz.storeId);
    const count = await submitGasCount(db(), { storeId: biz.storeId, userId: biz.admin.id, lines: rows.map((r) => ({ productId: r.productId, full: r.full, empty: r.empty, defective: r.defective })) }, biz.admin.permissions);
    expect(count.missing).toBe(0);
    expect(count.lines.find((l) => l.productId === ids.oryx.productId)).toMatchObject({ lent: 2, atCustomers: 2 });
  });
});

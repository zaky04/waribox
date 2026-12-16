import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { getBalanceSheet } from "../../services/AccountingService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSale } from "../../services/SalesService";
import { transferStock } from "../../services/StockService";
import { updateSettings } from "../../services/SettingsService";
import { createSupplier } from "../../services/SuppliersService";
import { getJournalTresorerie } from "../../services/SyscohadaService";
import { getEmptyBalance, getSupplierBottleHolding, listCustomerHoldings, returnEmptiesToSupplier, upsertGasProfile } from "./GasService";
import "./GasSaleExtension";
import "./GasBalanceSection";
import "./GasAccountantSection";

// Bouteilles suivies depuis n'importe quel écran de vente, et consigne versée au fournisseur à part du coût du gaz.
let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let variantId: number;
let customerId: number;
let supplierId: number;
let sessionId: number;

const db = () => device.db!;
const day = new Date().toISOString().slice(0, 10);
const drawer = async () => {
  const session = (await db().select().from(schema.cashSessions).where(eq(schema.cashSessions.id, sessionId)).get())!;
  return getExpectedCashAmount(db(), session);
};
const empties = () => getEmptyBalance(db(), productId, biz.storeId);
// Comme l'écran Ventes sans son panneau, la caisse simplifiée d'avant ou un devis converti : aucune donnée gaz.
const sellPlain = (quantity: number, extra: Record<string, unknown> = {}) =>
  createSale(
    db(),
    { userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity, unitPrice: 6500 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, ...extra },
    biz.admin.permissions,
  );
const receive = (quantity: number, gas: { emptiesReturned: number; consigned?: number; unitDeposit?: number }) =>
  createPurchase(
    db(),
    { userId: biz.admin.id, supplierId, items: [{ variantId, quantity, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId, extensions: { gaz: { lines: [{ variantId, ...gas }] } } },
    biz.admin.permissions,
  );

beforeAll(async () => {
  device = await createDevice("gaz-comptoir");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "gaz" }, biz.admin.permissions);
  const p = await createProduct(db(), { name: "Butane 6 kg", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, biz.admin.permissions);
  productId = p.product.id;
  variantId = p.defaultVariant.id;
  supplierId = (await createSupplier(db(), { name: "Dépôt", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  customerId = (await createCustomer(db(), { fullName: "Maquis", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await upsertGasProfile(db(), { productId, brand: "Oryx", sizeKg: 6, depositAmount: 10000 }, biz.admin.permissions);
  await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 30, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
  await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 30, userId: biz.admin.id }, biz.admin.permissions);
  sessionId = (await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 100000 }, biz.admin.permissions)).id;
});

afterAll(releaseDevices);

describe("vente de gaz hors des écrans gaz", () => {
  it("sans saisie, la vente est un échange : la vide entre", async () => {
    await sellPlain(2);
    expect(await empties()).toBe(2);
    expect(await listCustomerHoldings(db())).toEqual([]);
  });

  it("une vente mêle échange et consigne", async () => {
    const before = await drawer();
    await sellPlain(3, { customerId, extensions: { gaz: { lines: [{ variantId, mode: "deposit", deposits: 1 }] } } });
    expect(await empties()).toBe(4);
    expect(await listCustomerHoldings(db())).toMatchObject([{ bottles: 1, deposit: 10000 }]);
    expect(await drawer()).toBe(before + 3 * 6500 + 10000);
  });

  it("plus de consignes que de bouteilles : toute la vente est refusée", async () => {
    const before = await drawer();
    await expect(sellPlain(1, { customerId, extensions: { gaz: { lines: [{ variantId, mode: "deposit", deposits: 2 }] } } })).rejects.toThrow();
    expect(await drawer()).toBe(before);
    expect(await empties()).toBe(4);
  });

  it("une autre activité ne suit pas les bouteilles", async () => {
    await updateSettings(db(), { sectorType: "boutique" }, biz.admin.permissions);
    await sellPlain(1);
    expect(await empties()).toBe(4);
    await updateSettings(db(), { sectorType: "gaz" }, biz.admin.permissions);
  });
});

describe("consigne versée au fournisseur", () => {
  it("est payée à part : ni dans la facture, ni dans le coût, et le bilan reste juste", async () => {
    const gapBefore = (await getBalanceSheet(db(), "2100-01-01")).equityGap;
    const before = await drawer();
    const purchase = await receive(5, { emptiesReturned: 2, consigned: 3, unitDeposit: 9000 });
    expect(purchase.total).toBe(25000);
    expect(await drawer()).toBe(before - 27000);
    expect(await empties()).toBe(2);
    expect(await getSupplierBottleHolding(db(), supplierId, productId)).toEqual({ bottles: 3, deposit: 27000 });
    const batch = (await db().select().from(schema.stockBatches).all()).at(-1)!;
    expect(batch.unitCost).toBe(5000);
    expect((await getBalanceSheet(db(), "2100-01-01")).equityGap).toBeCloseTo(gapBefore, 6);
    const journal = await getJournalTresorerie(db(), { from: day, to: day });
    expect(journal.filter((l) => l.piece.startsWith("CG-")).map((l) => l.debit + l.credit)).toEqual([27000, 27000]);
  });

  it("refuse plus de consignes que de bouteilles reçues", async () => {
    await expect(receive(1, { emptiesReturned: 0, consigned: 2 })).rejects.toThrow();
    expect((await getSupplierBottleHolding(db(), supplierId, productId)).bottles).toBe(3);
  });

  it("un échange ne la récupère pas, un rendu définitif oui", async () => {
    await returnEmptiesToSupplier(db(), { productId, storeId: biz.storeId, quantity: 1, userId: biz.admin.id }, biz.admin.permissions);
    expect((await getSupplierBottleHolding(db(), supplierId, productId)).bottles).toBe(3);
    const before = await drawer();
    const { refundAmount } = await returnEmptiesToSupplier(db(), { productId, storeId: biz.storeId, quantity: 1, supplierId, userId: biz.admin.id }, biz.admin.permissions);
    expect(refundAmount).toBe(9000);
    expect(await drawer()).toBe(before + 9000);
    expect(await getSupplierBottleHolding(db(), supplierId, productId)).toEqual({ bottles: 2, deposit: 18000 });
  });
});

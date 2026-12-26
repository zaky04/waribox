import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { openSession, getExpectedCashAmount } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createExpense, getExpenseReceipt, listExpenses } from "../../services/ExpensesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { createSupplier } from "../../services/SuppliersService";
import { transferStock } from "../../services/StockService";
import "./GasSaleExtension";
import { upsertGasProfile } from "./GasService";
import {
  cancelVaultMovement,
  getExpensePhotoThreshold,
  getTwoCashView,
  getVaultBalances,
  recordVaultMovement,
  setExpensePhotoThreshold,
} from "./GasTreasuryService";
import { getMobileTotals } from "./GasMobileAccounts";

let device: TestDevice;
let biz: SeededBusiness;
let variantId: number;
let customerId: number;
let session: Awaited<ReturnType<typeof openSession>>;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const sell = (extra: Record<string, unknown> = {}) =>
  createSale(
    db(),
    {
      userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: 2, unitPrice: 6500 }], paymentMethod: "cash",
      surfaceLocationId: biz.locations.surface, storeId: biz.storeId, customerId, extensions: { gaz: { lines: [{ variantId, mode: "exchange" }] } }, ...extra,
    },
    perms(),
  );
const today = () => new Date().toISOString().slice(0, 10);
const PHOTO = "data:image/jpeg;base64,AAAA";

beforeAll(async () => {
  device = await createDevice("gaz-tresorerie");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "gaz" }, perms());
  const p = await createProduct(db(), { name: "Butane", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, perms());
  variantId = p.defaultVariant.id;
  const supplierId = (await createSupplier(db(), { name: "F", createdBy: biz.admin.id }, perms())).id;
  await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 50, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId }, perms());
  await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 50, userId: biz.admin.id }, perms());
  customerId = (await createCustomer(db(), { fullName: "Awa", createdBy: biz.admin.id }, perms())).id;
  await upsertGasProfile(db(), { productId: p.product.id, brand: "P", sizeKg: 12.5, depositAmount: 10000 }, perms());
  session = await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, perms());
});

afterAll(releaseDevices);

describe("paiements mobiles", () => {
  it("exige l'opérateur et la référence, et refuse toute la vente sinon", async () => {
    const before = (await db().select().from(schema.sales).all()).length;
    await expect(sell({ paymentMethod: "mobile_money" })).rejects.toThrow();
    await expect(sell({ paymentMethod: "mobile_money", extensions: { gaz: { lines: [{ variantId, mode: "exchange" }], mobile: { operator: "wave", reference: "AB" } } } })).rejects.toThrow();
    await expect(sell({ paymentMethod: "mobile_money", extensions: { gaz: { lines: [{ variantId, mode: "exchange" }], mobile: { operator: "paypal", reference: "ABCD" } } } })).rejects.toThrow();
    expect((await db().select().from(schema.sales).all()).length).toBe(before);
  });

  it("totalise par opérateur avec les références, hors espèces", async () => {
    const mobile = (operator: string, reference: string) => ({ gaz: { lines: [{ variantId, mode: "exchange" }], mobile: { operator, reference } } });
    await sell({ paymentMethod: "mobile_money", extensions: mobile("wave", "ab12") });
    await sell({ paymentMethod: "mobile_money", extensions: mobile("wave", "CD3456") });
    await sell({ paymentMethod: "mobile_money", extensions: mobile("orange", "ZZ99") });
    await sell(); // espèces : pas de ligne mobile
    const totals = await getMobileTotals(db(), { storeId: biz.storeId, from: today(), to: today() });
    const by = (op: string) => totals.find((x) => x.operator === op)!;
    expect(by("wave").total).toBe(26000);
    expect(by("wave").payments.map((p) => p.reference)).toEqual(["AB12", "CD3456"]);
    expect(by("orange").total).toBe(13000);
    expect(by("mtn").count).toBe(0);
  });
});

describe("coffre et banque", () => {
  it("un versement allège le tiroir sans être une charge, un retrait le rend", async () => {
    const before = await getExpectedCashAmount(db(), session);
    const v = await recordVaultMovement(db(), { storeId: biz.storeId, kind: "deposit", destination: "vault", amount: 5000, userId: biz.admin.id }, perms());
    expect(await getExpectedCashAmount(db(), session)).toBe(before - 5000);
    expect(await getVaultBalances(db(), biz.storeId)).toEqual({ vault: 5000, bank: 0 });
    await expect(recordVaultMovement(db(), { storeId: biz.storeId, kind: "withdrawal", destination: "bank", amount: 1, userId: biz.admin.id }, perms())).rejects.toThrow();
    await recordVaultMovement(db(), { storeId: biz.storeId, kind: "withdrawal", destination: "vault", amount: 2000, userId: biz.admin.id }, perms());
    expect(await getExpectedCashAmount(db(), session)).toBe(before - 3000);
    // Le versement ne peut plus être annulé : un retrait en a repris une partie.
    await expect(cancelVaultMovement(db(), { id: v.id, reason: "erreur", userId: biz.admin.id }, perms())).rejects.toThrow();
  });

  it("annuler exige un motif, ne supprime rien et rend l'argent au tiroir", async () => {
    const before = await getExpectedCashAmount(db(), session);
    const v = await recordVaultMovement(db(), { storeId: biz.storeId, kind: "deposit", destination: "bank", amount: 4000, userId: biz.admin.id }, perms());
    await expect(cancelVaultMovement(db(), { id: v.id, reason: " ", userId: biz.admin.id }, perms())).rejects.toThrow();
    await cancelVaultMovement(db(), { id: v.id, reason: "saisie en double", userId: biz.admin.id }, perms());
    expect(await getExpectedCashAmount(db(), session)).toBe(before);
    expect((await getVaultBalances(db(), biz.storeId)).bank).toBe(0);
    expect((await db().select().from(schema.gasVaultMovements).all()).find((m) => m.id === v.id)!.cancelReason).toBe("saisie en double");
    await expect(cancelVaultMovement(db(), { id: v.id, reason: "encore", userId: biz.admin.id }, perms())).rejects.toThrow();
  });

  it("est réservé à un responsable", async () => {
    await expect(recordVaultMovement(db(), { storeId: biz.storeId, kind: "deposit", destination: "vault", amount: 100, userId: biz.manager.id }, { ...perms(), approve_actions: false })).rejects.toThrow();
  });
});

describe("deux caisses", () => {
  it("sépare le roulement (coût du gaz + consignes) de la marge", async () => {
    const view = await getTwoCashView(db(), { storeId: biz.storeId, from: today(), to: today() });
    // 4 ventes de 2 bouteilles à 6500, coût 5000.
    expect(view.revenue).toBe(52000);
    expect(view.cogs).toBe(40000);
    expect(view.grossMargin).toBe(12000);
    expect(view.roulement).toBe(view.cogs + view.depositsNet);
  });
});

describe("justificatif des dépenses", () => {
  const expense = (amount: number, extra: Record<string, unknown> = {}) =>
    createExpense(db(), { category: "Carburant", amount, expenseDate: today(), paymentMethod: "cash", userId: biz.admin.id, storeId: biz.storeId, ...extra }, perms());

  it("sans seuil, aucune photo n'est exigée", async () => {
    expect(await getExpensePhotoThreshold(db())).toBe(0);
    await expect(expense(50000)).resolves.toBeTruthy();
  });

  it("au-dessus du seuil la photo est obligatoire, au-dessous non", async () => {
    await setExpensePhotoThreshold(db(), 5000, perms());
    await expect(expense(5000)).resolves.toBeTruthy();
    await expect(expense(5001)).rejects.toThrow();
    const e = await expense(8000, { receiptImage: PHOTO });
    expect(await getExpenseReceipt(db(), e.id)).toBe(PHOTO);
    const listed = (await listExpenses(db())).find((x) => x.id === e.id)!;
    expect(listed.hasReceipt).toBe(1);
    expect("receiptImage" in listed).toBe(false);
  });
});

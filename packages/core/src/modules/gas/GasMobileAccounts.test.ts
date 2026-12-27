import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { utcToLocalDay } from "../../domain/localDay";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { closeSession, getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { recordCreditRepayment } from "../../services/CreditsService";
import { createCustomer } from "../../services/CustomersService";
import { recordDebtPayment } from "../../services/DebtsService";
import { cancelExpense, createExpense } from "../../services/ExpensesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { transferStock } from "../../services/StockService";
import { createStore } from "../../services/StoresService";
import { createSupplier } from "../../services/SuppliersService";
import "./GasCashClosing";
import "./GasSaleExtension";
import { reopenGasDay, signOffAudit } from "./GasAuditService";
import { payLoanedBottles } from "./GasLoanService";
import {
  assignMobileOperator,
  cancelMobileTransfer,
  declareMobileBalance,
  getMobileAccounts,
  getMobileTotals,
  recordMobileTransfer,
} from "./GasMobileAccounts";
import { getEmptyBalance, returnEmptiesToSupplier, transferEmpties, upsertGasProfile } from "./GasService";

let device: TestDevice;
let biz: SeededBusiness;
let variantId: number;
let productId: number;
let supplierId: number;
let customerId: number;
let session: Awaited<ReturnType<typeof openSession>>;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const today = () => utcToLocalDay(new Date().toISOString().replace("T", " ").slice(0, 19));
const wave = { operator: "wave", reference: "AB12" };
const orange = { operator: "orange" };

const sell = (lines: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  createSale(
    db(),
    {
      userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: 1, unitPrice: 6500 }], paymentMethod: "mobile_money",
      surfaceLocationId: biz.locations.surface, storeId: biz.storeId, customerId, extensions: { gaz: { lines: [{ variantId, ...lines }], mobile: wave } }, ...extra,
    },
    perms(),
  );
const account = async (operator: string) => (await getMobileAccounts(db(), biz.storeId, perms())).accounts.find((a) => a.operator === operator)!;
const balance = async (operator: string) => (await account(operator)).balance;

beforeAll(async () => {
  device = await createDevice("gaz-mobile");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "gaz" }, perms());
  const p = await createProduct(db(), { name: "Butane", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, perms());
  variantId = p.defaultVariant.id;
  productId = p.product.id;
  supplierId = (await createSupplier(db(), { name: "F", createdBy: biz.admin.id }, perms())).id;
  await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 50, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId }, perms());
  await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 50, userId: biz.admin.id }, perms());
  customerId = (await createCustomer(db(), { fullName: "Awa", createdBy: biz.admin.id }, perms())).id;
  await upsertGasProfile(db(), { productId, brand: "P", sizeKg: 12.5, depositAmount: 10000 }, perms());
  session = await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 100000 }, perms());
});

afterAll(releaseDevices);

describe("comptes mobiles", () => {
  it("une vente avec consigne payée par Wave compte la consigne, en une seule ligne à pointer", async () => {
    await sell({ mode: "deposit" });
    const totals = await getMobileTotals(db(), { storeId: biz.storeId, from: today(), to: today() });
    const w = totals.find((x) => x.operator === "wave")!;
    expect(w.total).toBe(16500);
    expect(w.payments).toEqual([expect.objectContaining({ reference: "AB12", amount: 16500 })]);
    expect(await balance("wave")).toBe(16500);
  });

  it("exige le compte mobile pour une dette, une dépense, un prêt payé, un achat", async () => {
    await sell({ mode: "loan" }, { paymentMethod: "credit", amountPaid: 0, extensions: { gaz: { lines: [{ variantId, mode: "loan" }] } } });
    const credit = (await db().select().from(schema.customerCredits).get())!;
    await expect(recordCreditRepayment(db(), { creditId: credit.id, amount: 1000, method: "mobile_money", userId: biz.admin.id }, perms())).rejects.toThrow();
    expect((await db().select().from(schema.creditRepayments)).length).toBe(0);
    await expect(createExpense(db(), { category: "Divers", amount: 500, expenseDate: today(), paymentMethod: "mobile_money", userId: biz.admin.id, storeId: biz.storeId }, perms())).rejects.toThrow();
    expect((await db().select().from(schema.expenses)).length).toBe(0);
    await expect(payLoanedBottles(db(), { customerId, productId, storeId: biz.storeId, quantity: 1, method: "mobile_money", userId: biz.admin.id }, perms())).rejects.toThrow();

    await recordCreditRepayment(db(), { creditId: credit.id, amount: 6500, method: "mobile_money", mobile: wave, userId: biz.admin.id }, perms());
    await payLoanedBottles(db(), { customerId, productId, storeId: biz.storeId, quantity: 1, method: "mobile_money", mobile: orange, userId: biz.admin.id }, perms());
    expect(await balance("wave")).toBe(23000);
    expect(await balance("orange")).toBe(10000);
    const totals = await getMobileTotals(db(), { storeId: biz.storeId, from: today(), to: today() });
    expect(totals.map((x) => x.total)).toEqual([23000, 10000, 0]);
  });

  it("paie fournisseurs et dépenses depuis un compte ; une dépense annulée y revient", async () => {
    await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 1, unitCost: 5000 }], paymentMethod: "mobile_money", mobile: wave, storeId: biz.storeId }, perms());
    await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 1, unitCost: 4000 }], paymentMethod: "credit", amountPaid: 0, storeId: biz.storeId }, perms());
    const debt = (await db().select().from(schema.supplierDebts).get())!;
    await recordDebtPayment(db(), { debtId: debt.id, amount: 3000, method: "mobile_money", mobile: wave, userId: biz.admin.id }, perms());
    const expense = await createExpense(db(), { category: "Divers", amount: 2000, expenseDate: today(), paymentMethod: "mobile_money", mobile: wave, userId: biz.admin.id, storeId: biz.storeId }, perms());
    expect(await balance("wave")).toBe(23000 - 5000 - 3000 - 2000);
    await cancelExpense(db(), { id: expense.id, reason: "erreur", userId: biz.admin.id }, perms());
    expect(await balance("wave")).toBe(15000);
  });

  it("récupère une consigne fournisseur et rembourse un client sur le bon compte", async () => {
    const empties = await getEmptyBalance(db(), productId, biz.storeId);
    await createPurchase(
      db(),
      { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 1, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId, extensions: { gaz: { lines: [{ variantId, emptiesReturned: 0, consigned: 1, unitDeposit: 3000 }], depositMethod: "mobile_money", depositMobile: orange } } },
      perms(),
    );
    expect(await balance("orange")).toBe(7000);
    if (empties < 1) await db().insert(schema.gasEmptyMovements).values({ productId, storeId: biz.storeId, quantityDelta: 1, movementType: "adjustment" }).run();
    await returnEmptiesToSupplier(db(), { productId, storeId: biz.storeId, quantity: 1, supplierId, method: "mobile_money", mobile: orange, userId: biz.admin.id }, perms());
    expect(await balance("orange")).toBe(10000);

    const sale = await sell({ mode: "exchange" });
    const item = (await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id)).get())!;
    const before = await balance("wave");
    await expect(createRefund(db(), { saleId: sale.id, items: [{ saleItemId: item.id, quantity: 1, restock: false }], reason: "r", method: "mobile_money", userId: biz.admin.id }, perms())).rejects.toThrow();
    await createRefund(db(), { saleId: sale.id, items: [{ saleItemId: item.id, quantity: 1, restock: false }], reason: "r", method: "mobile_money", mobile: wave, userId: biz.admin.id }, perms());
    expect(await balance("wave")).toBe(before - 6500);
  });

  it("part du solde constaté, puis suit les mouvements ; un écart s'explique", async () => {
    await declareMobileBalance(db(), { storeId: biz.storeId, operator: "wave", amount: 50000, userId: biz.admin.id }, perms());
    expect(await balance("wave")).toBe(50000);
    await sell({ mode: "exchange" });
    expect(await balance("wave")).toBe(56500);
    await expect(declareMobileBalance(db(), { storeId: biz.storeId, operator: "wave", amount: 56000, userId: biz.admin.id }, perms())).rejects.toThrow();
    const { difference } = await declareMobileBalance(db(), { storeId: biz.storeId, operator: "wave", amount: 56000, note: "frais", userId: biz.admin.id }, perms());
    expect(difference).toBe(-500);
    expect(await balance("wave")).toBe(56000);
  });

  it("un retrait vers la caisse passe du compte au tiroir, et s'annule sans rien supprimer", async () => {
    const till = await getExpectedCashAmount(db(), session);
    const transfer = await recordMobileTransfer(db(), { storeId: biz.storeId, operator: "wave", kind: "to_cash", amount: 10000, userId: biz.admin.id }, perms());
    expect(await balance("wave")).toBe(46000);
    expect(await getExpectedCashAmount(db(), session)).toBe(till + 10000);
    await cancelMobileTransfer(db(), { id: transfer.id, reason: "erreur", userId: biz.admin.id }, perms());
    expect(await balance("wave")).toBe(56000);
    expect(await getExpectedCashAmount(db(), session)).toBe(till);
    const totals = await getMobileTotals(db(), { storeId: biz.storeId, from: today(), to: today() });
    expect(totals[0]!.payments.some((p) => p.type.startsWith("gas_mobile"))).toBe(false);
  });

  it("un paiement mobile sans compte est signalé et s'attribue une fois", async () => {
    await db().insert(schema.payments).values({ referenceType: "sale", referenceId: 9999, method: "mobile_money", amount: 700, storeId: biz.storeId }).run();
    const [orphan] = (await getMobileAccounts(db(), biz.storeId, perms())).unassigned;
    expect(orphan!.amount).toBe(700);
    const before = await balance("mtn");
    await assignMobileOperator(db(), { source: orphan!.source, sourceId: orphan!.sourceId, operator: "mtn", userId: biz.admin.id }, perms());
    expect(await balance("mtn")).toBe(before + 700);
    await expect(assignMobileOperator(db(), { source: orphan!.source, sourceId: orphan!.sourceId, operator: "wave", userId: biz.admin.id }, perms())).rejects.toThrow();
  });

  it("à la clôture, chaque opérateur attend tout ce qu'il a reçu : aucune fausse alerte", async () => {
    const totals = await getMobileTotals(db(), { storeId: biz.storeId, from: today(), to: today() });
    const by = (op: string) => totals.find((x) => x.operator === op)!.total;
    const counted = { wave: by("wave"), orange: by("orange"), mtn: by("mtn") };
    const result = await closeSession(db(), { sessionId: session.id, closingAmount: await getExpectedCashAmount(db(), session), extensions: { gaz: { mobile: counted } } }, perms());
    expect(result.summary!.map((l) => l.expected)).toEqual([counted.wave, counted.orange, counted.mtn]);
    const alerts = await db().select().from(schema.auditLog).where(eq(schema.auditLog.action, "gas_mobile_gap"));
    expect(alerts.length).toBe(0);
  });
});

describe("journée validée", () => {
  it("ni vente ni remboursement après la validation, jusqu'à la réouverture", async () => {
    const sale = await sell({ mode: "exchange" });
    const item = (await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id)).get())!;
    await signOffAudit(db(), { storeId: biz.storeId, level: "daily", key: today(), note: "vu", userId: biz.admin.id }, perms());
    const count = async () => (await db().select().from(schema.sales)).length;
    const before = await count();
    await expect(sell({ mode: "exchange" })).rejects.toThrow(today());
    await expect(createRefund(db(), { saleId: sale.id, items: [{ saleItemId: item.id, quantity: 1, restock: true }], reason: "r", method: "cash", userId: biz.admin.id }, perms())).rejects.toThrow(today());
    expect(await count()).toBe(before);
    await reopenGasDay(db(), { storeId: biz.storeId, day: today(), reason: "client tardif", userId: biz.admin.id }, perms());
    await sell({ mode: "exchange" });
    expect(await count()).toBe(before + 1);
  });
});

describe("vides entre boutiques", () => {
  it("sortent d'une boutique et entrent dans l'autre, sans en créer", async () => {
    const other = (await createStore(db(), { name: "Kiosque" }, perms())).id;
    const here = await getEmptyBalance(db(), productId, biz.storeId);
    expect(here).toBeGreaterThan(0);
    await expect(transferEmpties(db(), { productId, fromStoreId: biz.storeId, toStoreId: other, quantity: here + 1, userId: biz.admin.id }, perms())).rejects.toThrow();
    await expect(transferEmpties(db(), { productId, fromStoreId: biz.storeId, toStoreId: biz.storeId, quantity: 1, userId: biz.admin.id }, perms())).rejects.toThrow();
    await transferEmpties(db(), { productId, fromStoreId: biz.storeId, toStoreId: other, quantity: 1, userId: biz.admin.id }, perms());
    expect(await getEmptyBalance(db(), productId, biz.storeId)).toBe(here - 1);
    expect(await getEmptyBalance(db(), productId, other)).toBe(1);
  });
});

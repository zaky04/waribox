import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { getExpectedCashAmount, openSession } from "./CashSessionService";
import { getCreditRepaymentHistory, recordCreditRepayment } from "./CreditsService";
import { getDebtPaymentHistory, recordDebtPayment } from "./DebtsService";
import { getJournalTresorerie, getSyscohadaAccountSettings } from "./SyscohadaService";

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
let customerId: number;
let otherStore: number;

const db = () => device.db!;

const newDebt = (amount: number, storeId = biz.storeId) =>
  db()
    .insert(schema.supplierDebts)
    .values({ supplierId, storeId, originalAmount: amount, remainingBalance: amount, status: "open" })
    .returning()
    .get();

const newCredit = (amount: number, storeId = biz.storeId) =>
  db()
    .insert(schema.customerCredits)
    .values({ customerId, storeId, originalAmount: amount, remainingBalance: amount, status: "open" })
    .returning()
    .get();

beforeAll(async () => {
  device = await createDevice("payment-history");
  biz = await seedBusiness(db());
  supplierId = (await db().insert(schema.suppliers).values({ name: "Grossiste" }).returning().get()).id;
  customerId = (await db().insert(schema.customers).values({ fullName: "Awa" }).returning().get()).id;
  otherStore = (await db().insert(schema.stores).values({ name: "Autre" }).returning().get()).id;
});

afterAll(releaseDevices);

describe("historique des règlements d'une dette fournisseur", () => {
  it("rend les règlements de CETTE dette, du plus récent au plus ancien, avec le mode et le payeur", async () => {
    const debt = await newDebt(10_000);
    const other = await newDebt(10_000);
    // Règlement d'avant la migration 34 : ni mode ni payeur ; saisi en dernier mais le plus ancien.
    await recordDebtPayment(db(), { debtId: debt.id, amount: 1000, method: "mobile_money", userId: biz.admin.id }, biz.admin.permissions);
    await recordDebtPayment(db(), { debtId: other.id, amount: 999, userId: biz.admin.id }, biz.admin.permissions);
    await db().insert(schema.supplierDebtPayments).values({ debtId: debt.id, amount: 500, paidAt: "2020-01-05 10:00:00" });

    const rows = await getDebtPaymentHistory(db(), debt.id, biz.admin.permissions);
    expect(rows.map((r) => [r.amount, r.method, r.userName])).toEqual([
      [1000, "mobile_money", "Admin"],
      [500, null, null],
    ]);
    expect(rows[1]!.paidAt).toBe("2020-01-05 10:00:00");
  });

  it("exige le droit sur les dettes et respecte le cantonnement par boutique", async () => {
    const debt = await newDebt(2000, otherStore);
    await expect(getDebtPaymentHistory(db(), debt.id, biz.cashier.permissions)).rejects.toThrow();
    await expect(getDebtPaymentHistory(db(), debt.id, { manage_credits: true })).rejects.toThrow();
    await expect(getDebtPaymentHistory(db(), debt.id, biz.admin.permissions, biz.storeId)).rejects.toThrow();
    await expect(getDebtPaymentHistory(db(), debt.id, biz.admin.permissions, otherStore)).resolves.toEqual([]);
    await expect(getDebtPaymentHistory(db(), debt.id, biz.admin.permissions)).resolves.toEqual([]);
    await expect(getDebtPaymentHistory(db(), 999_999, biz.admin.permissions)).rejects.toThrow();
  });
});

describe("historique des règlements d'une créance client", () => {
  it("rend les encaissements de CETTE créance et la part effacée sans encaissement", async () => {
    const credit = await newCredit(10_000);
    const other = await newCredit(10_000);
    await recordCreditRepayment(db(), { creditId: credit.id, amount: 3000, method: "card", userId: biz.admin.id }, biz.admin.permissions);
    await recordCreditRepayment(db(), { creditId: other.id, amount: 999, userId: biz.admin.id }, biz.admin.permissions);
    await db().insert(schema.creditRepayments).values({ creditId: credit.id, amount: 500, paidAt: "2020-01-05 10:00:00" });
    // Solde après un règlement ancien (500) puis un retour de marchandise (2000).
    await db().update(schema.customerCredits).set({ remainingBalance: 4500 }).where(eq(schema.customerCredits.id, credit.id)).run();

    const history = await getCreditRepaymentHistory(db(), credit.id, biz.admin.permissions);
    expect(history.payments.map((r) => [r.amount, r.method, r.userName])).toEqual([
      [3000, "card", "Admin"],
      [500, null, null],
    ]);
    expect(history.reducedWithoutPayment).toBe(2000);
    expect((await getCreditRepaymentHistory(db(), other.id, biz.admin.permissions)).reducedWithoutPayment).toBe(0);
  });

  it("exige le droit sur les créances et respecte le cantonnement par boutique", async () => {
    const credit = await newCredit(2000, otherStore);
    await expect(getCreditRepaymentHistory(db(), credit.id, biz.cashier.permissions)).rejects.toThrow();
    await expect(getCreditRepaymentHistory(db(), credit.id, { manage_debts: true })).rejects.toThrow();
    await expect(getCreditRepaymentHistory(db(), credit.id, biz.admin.permissions, biz.storeId)).rejects.toThrow();
    await expect(getCreditRepaymentHistory(db(), credit.id, biz.admin.permissions, otherStore)).resolves.toEqual({ payments: [], reducedWithoutPayment: 0 });
    await expect(getCreditRepaymentHistory(db(), 999_999, biz.admin.permissions)).rejects.toThrow();
  });
});

describe("mode d'encaissement d'une créance (suivi des tickets de service)", () => {
  it("le mode choisi est enregistré ; seules les espèces (défaut) entrent dans le tiroir, le journal suit le mode", async () => {
    // Droit du suivi des tickets seul : il suffit pour encaisser.
    const permissions = { manage_service_orders: true };
    const session = await openSession(db(), { userId: biz.manager.id, storeId: biz.storeId, openingAmount: 1000 }, biz.manager.permissions);
    const expected = async () => {
      const current = (await db().select().from(schema.cashSessions)).find((s) => s.id === session.id)!;
      return getExpectedCashAmount(db(), current);
    };
    const credit = await newCredit(10_000);
    const pay = (amount: number, method?: string) =>
      recordCreditRepayment(db(), { creditId: credit.id, amount, method, userId: biz.manager.id }, permissions);

    await pay(2000, "mobile_money");
    await pay(1500, "card");
    expect(await expected()).toBe(1000);
    await pay(700);
    expect(await expected()).toBe(1700);

    const stored = (await db().select().from(schema.creditRepayments)).filter((r) => r.creditId === credit.id);
    expect(stored.map((r) => r.method)).toEqual(["mobile_money", "card", "cash"]);

    const accounts = await getSyscohadaAccountSettings(db());
    const lines = await getJournalTresorerie(db(), { from: "2000-01-01", to: "2100-01-01" });
    const debits = lines.filter((l) => l.piece === `REG-C${credit.id}` && l.debit > 0).map((l) => [l.compte, l.debit]);
    expect(debits).toEqual([
      [accounts.mobileMoney.code, 2000],
      [accounts.banque.code, 1500],
      [accounts.caisse.code, 700],
    ]);
  });
});

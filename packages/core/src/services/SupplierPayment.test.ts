import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_APPROVAL_PIN, seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { closeSession, getExpectedCashAmount, openSession } from "./CashSessionService";
import { listDebtPayments, recordDebtPayment, type DebtPaymentMethod } from "./DebtsService";
import { getCashFlow } from "./ReportsService";
import { getSyscohadaAccountSettings, getJournalTresorerie } from "./SyscohadaService";

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
let otherStore: number;

const db = () => device.db!;

async function newDebt(amount: number, storeId = biz.storeId) {
  return db()
    .insert(schema.supplierDebts)
    .values({ supplierId, storeId, originalAmount: amount, remainingBalance: amount, status: "open" })
    .returning()
    .get();
}

const pay = (debtId: number, amount: number, method?: DebtPaymentMethod) =>
  recordDebtPayment(db(), { debtId, amount, method, userId: biz.admin.id }, biz.admin.permissions);

async function expected(sessionId: number) {
  const session = (await db().select().from(schema.cashSessions)).find((s) => s.id === sessionId)!;
  return getExpectedCashAmount(db(), session);
}

const range = () => ({ from: "2000-01-01", to: "2100-01-01" });

beforeAll(async () => {
  device = await createDevice("supplier-payment");
  biz = await seedBusiness(db());
  supplierId = (await db().insert(schema.suppliers).values({ name: "Grossiste" }).returning().get()).id;
  otherStore = (await db().insert(schema.stores).values({ name: "Autre" }).returning().get()).id;
});

afterAll(releaseDevices);

describe("règlement d'une dette fournisseur avec mode de paiement", () => {
  it("seules les espèces du même caissier et de la même boutique, depuis l'ouverture, sortent du tiroir", async () => {
    const debt = await newDebt(100_000);
    // Payé AVANT l'ouverture : n'appartient pas à la session.
    await pay(debt.id, 111, "cash");
    await new Promise((r) => setTimeout(r, 1100));
    const session = await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 50_000 }, biz.admin.permissions);
    expect(await expected(session.id)).toBe(50_000);

    await pay(debt.id, 3000, "cash");
    expect(await expected(session.id)).toBe(47_000);
    for (const method of ["card", "mobile_money", "bank_transfer", "other"] as const) await pay(debt.id, 500, method);
    expect(await expected(session.id)).toBe(47_000);
    // Sans mode précisé : espèces, comme les dépenses.
    await pay(debt.id, 1000);
    expect(await expected(session.id)).toBe(46_000);
    // Un autre utilisateur, puis la dette d'une autre boutique : pas ce tiroir.
    await recordDebtPayment(
      db(),
      { debtId: debt.id, amount: 700, method: "cash", userId: biz.manager.id, approval: { approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN } },
      biz.manager.permissions,
    );
    const elsewhere = await newDebt(5000, otherStore);
    await pay(elsewhere.id, 900, "cash");
    expect(await expected(session.id)).toBe(46_000);

    // Une fois la caisse clôturée, son montant attendu est figé, quoi qu'on règle ensuite.
    await closeSession(db(), { sessionId: session.id, closingAmount: 46_000 }, biz.admin.permissions);
    await pay(debt.id, 2000, "cash");
    const closed = (await db().select().from(schema.cashSessions).where(eq(schema.cashSessions.id, session.id)).get())!;
    expect(closed.expectedAmount).toBe(46_000);
  });

  it("la trésorerie compte chaque règlement une seule fois, quel que soit le mode, sans ligne dans payments", async () => {
    const totals = async () => (await getCashFlow(db(), range())).byMonth.reduce((n, m) => n + m.cashOut, 0);
    const before = await totals();
    const paymentsBefore = (await db().select().from(schema.payments)).length;
    const debt = await newDebt(10_000);
    await pay(debt.id, 1200, "cash");
    await pay(debt.id, 800, "mobile_money");
    expect(await totals()).toBe(before + 2000);
    expect((await db().select().from(schema.payments)).length).toBe(paymentsBefore);
  });

  it("le journal SYSCOHADA crédite le compte de trésorerie du mode", async () => {
    const accounts = await getSyscohadaAccountSettings(db());
    const debt = await newDebt(10_000);
    const cases: [DebtPaymentMethod, number, string][] = [
      ["cash", 11, accounts.caisse.code],
      ["card", 12, accounts.banque.code],
      ["bank_transfer", 13, accounts.banque.code],
      ["mobile_money", 14, accounts.mobileMoney.code],
      ["other", 15, accounts.caisse.code],
    ];
    for (const [method, amount] of cases) await pay(debt.id, amount, method);
    const lines = (await getJournalTresorerie(db(), range())).filter((l) => l.piece === `REG-F${debt.id}`);
    for (const [, amount, code] of cases) {
      expect(lines.find((l) => l.credit === amount)?.compte).toBe(code);
      expect(lines.find((l) => l.debit === amount)?.compte).toBe(accounts.fournisseurs.code);
    }
    expect(lines).toHaveLength(cases.length * 2);
  });

  it("un mode inconnu est refusé sans rien écrire", async () => {
    const debt = await newDebt(1000);
    await expect(pay(debt.id, 100, "credit" as DebtPaymentMethod)).rejects.toThrow(/Mode de paiement/);
    expect(await listDebtPayments(db(), debt.id)).toHaveLength(0);
    const after = (await db().select().from(schema.supplierDebts).where(eq(schema.supplierDebts.id, debt.id)).get())!;
    expect(after.remainingBalance).toBe(1000);
  });
});

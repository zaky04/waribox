import { schema } from "@gestion-boutique/database";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { getExpectedCashAmount } from "./CashSessionService";
import { getCashFlow } from "./ReportsService";
import { getBalanceGenerale, getJournalTresorerie } from "./SyscohadaService";

// Les règlements de dettes fournisseurs ont reçu un mode de paiement. Ceux d'AVANT n'en ont pas (NULL) et leurs
// lectures (tiroir, trésorerie, journal, balance) ne doivent rien changer. Instantané pris avec l'ANCIEN code :
//   CAPTURE_READS=1 pnpm --filter @gestion-boutique/core exec vitest run src/services/SupplierPaymentLegacy.test.ts
const SNAPSHOT = join(__dirname, "SupplierPaymentLegacy.snapshot.json");
const range = { from: "2026-01-01", to: "2026-12-31" };

let device: TestDevice;
let biz: SeededBusiness;
let otherStore: number;
const sessionIds: number[] = [];

beforeAll(async () => {
  device = await createDevice("legacy-debt-payments");
  const db = device.db!;
  biz = await seedBusiness(db);
  otherStore = (await db.insert(schema.stores).values({ name: "Autre" }).returning().get()).id;
  const admin = biz.admin.id;
  const supplier = await db.insert(schema.suppliers).values({ name: "Grossiste" }).returning().get();
  const customer = await db.insert(schema.customers).values({ fullName: "Awa" }).returning().get();

  // Une dette par boutique, réglée en plusieurs fois, sans mode de paiement.
  for (const [i, storeId] of [biz.storeId, otherStore].entries()) {
    const debt = await db
      .insert(schema.supplierDebts)
      .values({ supplierId: supplier.id, storeId, originalAmount: 9000, remainingBalance: 4000, status: "partial", createdAt: "2026-02-01 09:00:00" })
      .returning()
      .get();
    await db.insert(schema.supplierDebtPayments).values([
      { debtId: debt.id, amount: 3000 + i, paidBy: admin, paidAt: "2026-03-05 10:00:00" },
      { debtId: debt.id, amount: 2000 + i, paidBy: null, paidAt: "2026-04-07 11:00:00" },
    ]);
    await db.insert(schema.payments).values({ referenceType: "purchase", referenceId: 900 + i, method: "cash", amount: 700 + i, receivedBy: admin, storeId, createdAt: "2026-03-06 10:00:00" });
    const expense = await db
      .insert(schema.expenses)
      .values({ category: "Loyer", amount: 500 + i, expenseDate: "2026-03-07", paymentMethod: "cash", userId: admin, storeId, createdAt: "2026-03-07 08:00:00" })
      .returning()
      .get();
    await db.insert(schema.payments).values({ referenceType: "expense", referenceId: expense.id, method: "cash", amount: 500 + i, receivedBy: admin, storeId, createdAt: "2026-03-07 12:00:00" });
    const credit = await db
      .insert(schema.customerCredits)
      .values({ customerId: customer.id, storeId, originalAmount: 2000, remainingBalance: 1000, status: "partial" })
      .returning()
      .get();
    await db.insert(schema.creditRepayments).values({ creditId: credit.id, amount: 1000 + i, receivedBy: admin, storeId, paidAt: "2026-03-08 09:00:00" });
    const session = await db
      .insert(schema.cashSessions)
      .values({ userId: admin, storeId, openingAmount: 10000, openedAt: "2026-03-01 07:00:00" })
      .returning()
      .get();
    sessionIds.push(session.id);
  }
});

afterAll(releaseDevices);

async function runAll() {
  const db = device.db!;
  const sessions = await db.select().from(schema.cashSessions);
  const drawers: number[] = [];
  for (const id of sessionIds) drawers.push(await getExpectedCashAmount(db, sessions.find((s) => s.id === id)!));
  return {
    drawers,
    journal: await getJournalTresorerie(db, range),
    journalBoutique: await getJournalTresorerie(db, range, biz.storeId),
    balance: await getBalanceGenerale(db, range),
    tresorerie: await getCashFlow(db, range),
    tresorerieBoutique: await getCashFlow(db, range, otherStore),
  };
}

describe("règlements de dettes sans mode de paiement = comme avant", () => {
  it("instantané (capture avec CAPTURE_READS=1 sur l'ancien code)", async () => {
    const got = JSON.parse(JSON.stringify(await runAll()));
    if (process.env.CAPTURE_READS) {
      writeFileSync(SNAPSHOT, JSON.stringify(got, null, 1));
      return;
    }
    expect(existsSync(SNAPSHOT)).toBe(true);
    expect(got).toEqual(JSON.parse(readFileSync(SNAPSHOT, "utf-8")));
  });
});

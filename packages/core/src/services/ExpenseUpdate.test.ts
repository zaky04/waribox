import { schema } from "@gestion-boutique/database";
import { afterEach, describe, expect, it } from "vitest";
import { seedBusiness } from "../test/seed";
import { createDevice, releaseDevices } from "../test/testDb";
import { createExpense, updateExpense } from "./ExpensesService";

afterEach(() => releaseDevices());

describe("correction d'une dépense", () => {
  it("refuse un montant négatif ou nul, sans toucher à la trésorerie", async () => {
    const db = (await createDevice("expense-update")).db!;
    const s = await seedBusiness(db);
    const perms = s.admin.permissions;
    const expense = await createExpense(db, { category: "Autre", amount: 100, expenseDate: "2026-12-01", userId: s.admin.id }, perms);
    for (const amount of [-5000, 0, Number.NaN]) {
      await expect(updateExpense(db, expense.id, { amount }, perms)).rejects.toThrow();
    }
    expect((await db.select().from(schema.expenses)).map((e) => e.amount)).toEqual([100]);
    expect((await db.select().from(schema.payments)).map((p) => p.amount)).toEqual([100]);
    await updateExpense(db, expense.id, { amount: 80 }, perms);
    expect((await db.select().from(schema.payments)).map((p) => p.amount)).toEqual([80]);
  });
});

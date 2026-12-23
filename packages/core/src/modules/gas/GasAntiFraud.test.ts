import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { todayISO } from "../../domain/expiry";
import { getIncomeStatement } from "../../services/AccountingService";
import { eventAlertFromAudit, listRecentAlerts } from "../../services/AlertService";
import { getActiveSession, getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { cancelExpense, createExpense, deleteExpense, getExpenseCategories, listExpenses, updateExpense } from "../../services/ExpensesService";
import { createProduct } from "../../services/ProductsService";
import { getCashFlow } from "../../services/ReportsService";
import { updateSettings } from "../../services/SettingsService";
import { recordMovement } from "../../services/StockService";
import { getJournalTresorerie } from "../../services/SyscohadaService";
import { upsertGasProfile } from "./GasService";
import { collectGasLowStockAlerts } from "./GasStockAlerts";

let device: TestDevice;
let biz: SeededBusiness;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const today = () => todayISO();
const range = () => ({ from: today(), to: today() });
const spend = (amount: number, category = "Carburant") =>
  createExpense(db(), { category, amount, expenseDate: today(), paymentMethod: "cash", userId: biz.admin.id, storeId: biz.storeId }, perms());
const cancel = (id: number, reason = "saisie en double") => cancelExpense(db(), { id, reason, userId: biz.admin.id }, perms());
const drawer = async () => getExpectedCashAmount(db(), (await getActiveSession(db(), biz.admin.id, biz.storeId))!);
const cashOut = async () => (await getCashFlow(db(), range())).byMonth.reduce((n, m) => n + m.cashOut, 0);

beforeAll(async () => {
  device = await createDevice("gaz-antifraude");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "gaz" }, perms());
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 100000 }, perms());
});

afterAll(releaseDevices);

describe("annulation d'une dépense au dépôt de gaz", () => {
  it("ne supprime rien et remet la caisse, la trésorerie et le résultat comme avant", async () => {
    const before = { drawer: await drawer(), out: await cashOut(), expenses: (await getIncomeStatement(db(), range())).expensesTotal };
    const e = await spend(3000);
    await expect(deleteExpense(db(), e.id, perms(), biz.admin.id)).rejects.toThrow();
    await expect(cancel(e.id, "  ")).rejects.toThrow();
    expect(await drawer()).toBe(before.drawer - 3000);

    await cancel(e.id);
    expect(await drawer()).toBe(before.drawer);
    expect(await cashOut()).toBe(before.out);
    expect((await getIncomeStatement(db(), range())).expensesTotal).toBe(before.expenses);

    const rows = await listExpenses(db(), { storeId: biz.storeId });
    const original = rows.find((r) => r.id === e.id)!;
    expect(original).toMatchObject({ amount: 3000, cancelReason: "saisie en double", cancelledBy: biz.admin.id });
    expect(rows.find((r) => r.reversesExpenseId === e.id)).toMatchObject({ amount: -3000, category: "Carburant" });
    expect((await db().select().from(schema.payments)).filter((p) => p.referenceType === "expense").map((p) => p.amount)).toEqual(expect.arrayContaining([3000, -3000]));

    const lines = await getJournalTresorerie(db(), range(), biz.storeId);
    expect(lines.every((l) => l.debit >= 0 && l.credit >= 0)).toBe(true);
    const net = new Map<string, number>();
    for (const l of lines) net.set(l.compte, (net.get(l.compte) ?? 0) + l.debit - l.credit);
    expect([...net.values()].every((v) => Math.abs(v) < 0.001)).toBe(true);

    const audit = (await db().select().from(schema.auditLog)).filter((r) => r.action === "cancel_expense").at(-1)!;
    const alert = eventAlertFromAudit(audit, new Map());
    expect(alert?.text).toContain("saisie en double");
  });

  it("fige la dépense annulée et sa ligne inverse", async () => {
    const e = await spend(500);
    await cancel(e.id);
    const reversal = (await listExpenses(db(), {})).find((r) => r.reversesExpenseId === e.id)!;
    for (const id of [e.id, reversal.id]) {
      await expect(cancel(id)).rejects.toThrow();
      await expect(updateExpense(db(), id, { amount: 1 }, perms())).rejects.toThrow();
    }
  });

  it("propose la catégorie Carburant au dépôt de gaz seulement", () => {
    expect(getExpenseCategories("gaz")).toContain("Carburant");
    expect(getExpenseCategories("salon")).not.toContain("Carburant");
  });
});

describe("alerte de stock bas des bouteilles", () => {
  it("alerte une seule fois par passage sous le seuil", async () => {
    const { product, defaultVariant: variant } = await createProduct(db(), { name: "Butane B12", purchasePrice: 4000, salePrice: 5200, lowStockThreshold: 10, createdBy: biz.admin.id }, perms());
    await upsertGasProfile(db(), { productId: product.id, brand: "Total", sizeKg: 12, depositAmount: 20000 }, perms());
    const location = (await db().select().from(schema.stockLocations)).find((l) => l.storeId === biz.storeId)!;
    const move = (quantityDelta: number) => recordMovement(db(), { variantId: variant.id, locationId: location.id, quantityDelta, movementType: "adjustment", userId: biz.admin.id });
    const run = () => collectGasLowStockAlerts(db(), { minSeverity: "warning" });

    await move(20);
    expect(await run()).toBe(0);
    await move(-11); // 9 pleines
    expect(await run()).toBe(1);
    await move(-1);
    expect(await run()).toBe(0);
    await move(10); // 18 : repassé au-dessus
    expect(await run()).toBe(0);
    await move(-8); // 10 : au seuil
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await run()).toBe(1);
    const alerts = (await listRecentAlerts(db())).filter((a) => a.key.startsWith("gaslow:"));
    expect(alerts).toHaveLength(2);
    expect(alerts[0]!.text).toContain("Butane B12");
  });
});

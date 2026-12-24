import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { DEFAULT_ROLES } from "../../domain/permissions";
import { todayISO } from "../../domain/expiry";
import { getBalanceSheet } from "../../services/AccountingService";
import { eventAlertFromAudit } from "../../services/AlertService";
import { closeSession, getActiveSession, getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { cancelExpense, createExpense, updateExpense } from "../../services/ExpensesService";
import { cancelOwnerWithdrawal, recordOwnerWithdrawal } from "../../services/OwnerWithdrawalsService";
import { updateSettings } from "../../services/SettingsService";
import { getJournalTresorerie } from "../../services/SyscohadaService";
import { reopenGasDay, signOffAudit } from "./GasAuditService";
import "./GasCashClosing";
import { isGasManagerRestricted, restrictGasManager } from "./GasManagerRights";

let device: TestDevice;
let biz: SeededBusiness;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const today = () => todayISO();
const open = () => openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 100000 }, perms());
const withdraw = (amount: number, method = "cash") => recordOwnerWithdrawal(db(), { amount, method, userId: biz.admin.id, storeId: biz.storeId }, perms());
const expense = (amount: number) => createExpense(db(), { category: "Divers", amount, expenseDate: today(), paymentMethod: "cash", userId: biz.admin.id, storeId: biz.storeId }, perms());
const lastAudit = async (action: string) => (await db().select().from(schema.auditLog)).filter((r) => r.action === action).at(-1)!;

beforeAll(async () => {
  device = await createDevice("gaz-controle");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "gaz" }, perms());
});

afterAll(releaseDevices);

describe("retraits du propriétaire", () => {
  it("sort du tiroir sans baisser le résultat ni créer d'écart au bilan", async () => {
    await open();
    const session = () => getActiveSession(db(), biz.admin.id, biz.storeId);
    const before = await getBalanceSheet(db(), today());
    const row = await withdraw(5000);
    await withdraw(2000, "bank_transfer");
    expect(await getExpectedCashAmount(db(), (await session())!)).toBe(95000);
    const after = await getBalanceSheet(db(), today());
    expect(after.ownerWithdrawals - before.ownerWithdrawals).toBe(7000);
    expect(after.cumulativeResult).toBe(before.cumulativeResult);
    expect(after.equityGap).toBe(before.equityGap);
    const lines = await getJournalTresorerie(db(), { from: today(), to: today() }, biz.storeId);
    expect(lines.filter((l) => l.compte === "104").reduce((n, l) => n + l.debit, 0)).toBe(7000);

    await cancelOwnerWithdrawal(db(), { id: row.id, reason: "erreur de saisie", userId: biz.admin.id }, perms());
    expect(await getExpectedCashAmount(db(), (await session())!)).toBe(100000);
    expect((await getBalanceSheet(db(), today())).ownerWithdrawals).toBe(2000);
    await expect(cancelOwnerWithdrawal(db(), { id: row.id, reason: "encore", userId: biz.admin.id }, perms())).rejects.toThrow();
  });

  it("est réservé à qui a le droit, et le Gérant ne l'a pas", async () => {
    await expect(recordOwnerWithdrawal(db(), { amount: 10, method: "cash", userId: biz.admin.id, storeId: biz.storeId }, DEFAULT_ROLES.gerant.permissions)).rejects.toThrow();
    expect(DEFAULT_ROLES.proprietaire.permissions.manage_owner_withdrawals).toBe(true);
    expect(DEFAULT_ROLES.proprietaire.permissions.reopen_closed_day).toBe(true);
    expect(DEFAULT_ROLES.gerant.permissions.reopen_closed_day).toBeFalsy();
  });
});

describe("clôture de caisse détaillée", () => {
  it("exige les totaux mobiles et un détail de billets cohérent, sinon la caisse reste ouverte", async () => {
    const session = (await getActiveSession(db(), biz.admin.id, biz.storeId))!;
    const close = (closingAmount: number, gaz?: unknown) => closeSession(db(), { sessionId: session.id, closingAmount, extensions: gaz ? { gaz } : undefined }, perms());
    const mobile = { wave: 1000, orange: 0, mtn: 0 };
    await expect(close(100000)).rejects.toThrow();
    await expect(close(100000, { mobile: { wave: 1 } })).rejects.toThrow();
    await expect(close(100000, { mobile, denominations: { "10000": 9 } })).rejects.toThrow();
    expect(await getActiveSession(db(), biz.admin.id, biz.storeId)).toBeTruthy();

    const result = await close(98000, { mobile, denominations: { "10000": 9, "2000": 4 } });
    expect(result.summary).toEqual([
      { label: "Wave", expected: 0, counted: 1000 },
      { label: "Orange Money", expected: 0, counted: 0 },
      { label: "MTN MoMo", expected: 0, counted: 0 },
    ]);
    const stored = (await db().select().from(schema.gasCashClosings)).at(-1)!;
    expect(stored).toMatchObject({ sessionId: session.id, waveCounted: 1000, waveExpected: 0 });
    expect(eventAlertFromAudit(await lastAudit("gas_mobile_gap"), new Map())?.severity).toBe("danger");
  });
});

describe("dépenses : alertes et journée verrouillée", () => {
  it("alerte sur un montant modifié et sur une suppression, pas sur une note", async () => {
    const e = await expense(1000);
    await updateExpense(db(), e.id, { note: "précision", userId: biz.admin.id }, perms());
    expect(eventAlertFromAudit(await lastAudit("update_expense"), new Map())).toBeNull();
    await updateExpense(db(), e.id, { amount: 800, userId: biz.admin.id }, perms());
    expect(eventAlertFromAudit(await lastAudit("update_expense"), new Map())).not.toBeNull();
    await cancelExpense(db(), { id: e.id, reason: "erreur", userId: biz.admin.id }, perms());
    expect(eventAlertFromAudit(await lastAudit("cancel_expense"), new Map())).not.toBeNull();
  });

  it("une journée validée refuse ajout, correction et suppression, jusqu'à sa réouverture", async () => {
    const e = await expense(1000);
    const sign = () => signOffAudit(db(), { storeId: biz.storeId, level: "daily", key: today(), note: "vu", userId: biz.admin.id }, perms());
    await sign();
    await expect(expense(500)).rejects.toThrow();
    await expect(updateExpense(db(), e.id, { amount: 1 }, perms())).rejects.toThrow();
    await expect(cancelExpense(db(), { id: e.id, reason: "erreur", userId: biz.admin.id }, perms())).rejects.toThrow();
    const reopen = { storeId: biz.storeId, day: today(), reason: "ticket oublié", userId: biz.admin.id };
    await expect(reopenGasDay(db(), reopen, DEFAULT_ROLES.gerant.permissions)).rejects.toThrow();
    await expect(reopenGasDay(db(), { ...reopen, reason: " " }, perms())).rejects.toThrow();
    await reopenGasDay(db(), reopen, perms());
    await expense(500);
    await cancelExpense(db(), { id: e.id, reason: "erreur", userId: biz.admin.id }, perms());
    await sign(); // revalidation de la même journée
    await expect(expense(100)).rejects.toThrow();
  });
});

describe("droits du Gérant", () => {
  it("retire prix, inventaire et suppression de dépense sur demande seulement", async () => {
    if (!(await db().select().from(schema.roles)).some((r) => r.name === DEFAULT_ROLES.gerant.name)) {
      await db().insert(schema.roles).values({ name: DEFAULT_ROLES.gerant.name, permissions: JSON.stringify(DEFAULT_ROLES.gerant.permissions) }).run();
    }
    expect(await isGasManagerRestricted(db())).toBe(false);
    await restrictGasManager(db(), { userId: biz.admin.id }, perms());
    expect(await isGasManagerRestricted(db())).toBe(true);
    const role = (await db().select().from(schema.roles)).find((r) => r.name === DEFAULT_ROLES.gerant.name)!;
    expect(JSON.parse(role.permissions)).toMatchObject({ edit_product_prices: false, manage_inventory: false, delete_expenses: false, manage_sales: true });
  });
});

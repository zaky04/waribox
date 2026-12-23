import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { assertExpenseNotLocked } from "../../services/expenseLocks";
import { updateSettings } from "../../services/SettingsService";
import { listExpenses } from "../../services/ExpensesService";
import {
  addBonus, addDeduction, cancelAdvance, cancelDeduction, cancelPayslip, createAdvance, currentPeriod, getProvision, listCountShortfalls, listPayslips,
  payPayslip, saveFixedCharge, savePayrollStaff, setAdvanceMaxPercent,
} from "./GasPayrollService";

// Données de test fictives : « Employé A » et des montants ronds, rien de réel.
let device: TestDevice;
let biz: SeededBusiness;
let staffId: number;
let countId: number;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const payrollOnly = { manage_payroll: true } as const; // sans approve_actions : pas un responsable
const period = currentPeriod();

beforeAll(async () => {
  device = await createDevice("gaz-paie");
  biz = await seedBusiness(db());
  // Seuil d'approbation des dépenses très haut : seul le plafond d'avance de la paie est en jeu ici.
  await updateSettings(db(), { approvalExpenseThreshold: 10_000_000 }, perms());
  const staff = await savePayrollStaff(db(), { storeId: biz.storeId, name: "Employé A", job: "Livreur", baseSalary: 100000, actorId: biz.admin.id }, perms());
  staffId = staff.id;
  // Un comptage du soir avec un manque valorisé 30 000 (ligne insérée telle que submitGasCount l'écrit).
  const count = await db()
    .insert(schema.gasCounts)
    .values({ storeId: biz.storeId, lines: "[]", missing: 3, missingValue: 30000, createdBy: biz.admin.id })
    .returning()
    .get();
  countId = count.id;
});

afterAll(releaseDevices);

describe("paie : droits", () => {
  it("refuse tout sans le droit manage_payroll", async () => {
    await expect(listPayslips(db(), biz.storeId, period, { manage_expenses: true })).rejects.toThrow();
    await expect(savePayrollStaff(db(), { storeId: biz.storeId, name: "X", baseSalary: 1, actorId: biz.admin.id }, { manage_expenses: true })).rejects.toThrow();
  });
});

describe("paie : avances", () => {
  it("plafonne l'avance à un % du salaire de base, sauf pour un responsable", async () => {
    await setAdvanceMaxPercent(db(), 50, perms());
    const adv = await createAdvance(db(), { staffId, storeId: biz.storeId, amount: 40000, method: "cash", userId: biz.admin.id }, payrollOnly);
    expect(adv.amount).toBe(40000);
    // 40 000 + 20 000 = 60 % : au-dessus de 50 %, refusé sans responsable
    await expect(createAdvance(db(), { staffId, storeId: biz.storeId, amount: 20000, method: "cash", userId: biz.admin.id }, payrollOnly)).rejects.toThrow();
    // accepté par un responsable
    await createAdvance(db(), { staffId, storeId: biz.storeId, amount: 20000, method: "cash", userId: biz.admin.id }, perms());
    // jamais au-delà du salaire du mois
    await expect(createAdvance(db(), { staffId, storeId: biz.storeId, amount: 50000, method: "cash", userId: biz.admin.id }, perms())).rejects.toThrow();
  });

  it("verrouille la dépense « Salaires » née de l'avance et l'annule avec motif", async () => {
    const expenses = await listExpenses(db(), {});
    const salary = expenses.find((e) => e.category === "Salaires" && e.amount === 40000);
    expect(salary).toBeTruthy();
    await expect(assertExpenseNotLocked(db(), salary!.id)).rejects.toThrow();
    const advances = await db().select().from(schema.gasPayrollAdvances).where(eq(schema.gasPayrollAdvances.amount, 20000));
    await expect(cancelAdvance(db(), { advanceId: advances[0]!.id, reason: "", userId: biz.admin.id }, perms())).rejects.toThrow();
    await cancelAdvance(db(), { advanceId: advances[0]!.id, reason: "erreur de saisie", userId: biz.admin.id }, perms());
    const after = await db().select().from(schema.gasPayrollAdvances).where(eq(schema.gasPayrollAdvances.id, advances[0]!.id)).get();
    expect(after?.cancelledAt).toBeTruthy();
    // La dépense reste, annulée, avec sa ligne inverse.
    const rows = await listExpenses(db(), {});
    expect(rows.find((e) => e.id === advances[0]!.expenseId)?.cancelledAt).toBeTruthy();
    expect(rows.some((e) => e.reversesExpenseId === advances[0]!.expenseId && e.amount < 0)).toBe(true);
  });
});

describe("paie : retenue d'un manque et fiche", () => {
  it("propose le manque du comptage sans jamais le modifier, et le plafonne à sa valeur", async () => {
    const [row] = (await listCountShortfalls(db(), biz.storeId, perms())).filter((s) => s.countId === countId);
    expect(row?.remaining).toBe(30000);
    await expect(addDeduction(db(), { staffId, storeId: biz.storeId, amount: 30001, reason: "manque", countId, userId: biz.admin.id }, perms())).rejects.toThrow();
    await expect(addDeduction(db(), { staffId, storeId: biz.storeId, amount: 10, reason: "", countId, userId: biz.admin.id }, perms())).rejects.toThrow();
    await addDeduction(db(), { staffId, storeId: biz.storeId, amount: 30000, reason: "manque", countId, userId: biz.admin.id }, perms());
    const [after] = (await listCountShortfalls(db(), biz.storeId, perms())).filter((s) => s.countId === countId);
    expect(after?.remaining).toBe(0);
    expect((await db().select().from(schema.gasCounts).where(eq(schema.gasCounts.id, countId)).get())?.missingValue).toBe(30000);
  });

  it("calcule le net : base + primes - avances - retenue (au plus 1/3 du net), le reste est reporté", async () => {
    await addBonus(db(), { staffId, storeId: biz.storeId, period, amount: 10000, reason: "prime de caisse", userId: biz.admin.id }, perms());
    const [p] = await listPayslips(db(), biz.storeId, period, perms());
    // avant retenue : 100 000 + 10 000 - 40 000 = 70 000 ; un tiers = 23 333,33 ; retenue demandée 30 000
    expect(p!.advances).toBe(40000);
    expect(p!.bonuses).toBe(10000);
    expect(p!.deductions).toBeCloseTo(23333.33, 1);
    expect(p!.carriedOver).toBeCloseTo(6666.67, 1);
    expect(p!.net).toBeCloseTo(46666.67, 1);
  });

  it("paie la fiche, fige les chiffres, refuse un second paiement et bloque les saisies du mois", async () => {
    const slip = await payPayslip(db(), { staffId, storeId: biz.storeId, period, method: "cash", userId: biz.admin.id }, perms());
    expect(slip.net).toBeCloseTo(46666.67, 1);
    const salaryExpenses = (await listExpenses(db(), {})).filter((e) => e.category === "Salaires");
    expect(salaryExpenses.some((e) => e.id === slip.expenseId)).toBe(true);
    await expect(assertExpenseNotLocked(db(), slip.expenseId!)).rejects.toThrow();
    await expect(payPayslip(db(), { staffId, storeId: biz.storeId, period, method: "cash", userId: biz.admin.id }, perms())).rejects.toThrow();
    await expect(createAdvance(db(), { staffId, storeId: biz.storeId, amount: 1000, method: "cash", userId: biz.admin.id }, perms())).rejects.toThrow();
    await expect(addBonus(db(), { staffId, storeId: biz.storeId, period, amount: 1000, reason: "x", userId: biz.admin.id }, perms())).rejects.toThrow();
    // la retenue déjà prise ne s'annule pas sans annuler la fiche
    const ded = await db().select().from(schema.gasPayrollDeductions).where(eq(schema.gasPayrollDeductions.staffId, staffId)).get();
    await expect(cancelDeduction(db(), { deductionId: ded!.id, reason: "test", userId: biz.admin.id }, perms())).rejects.toThrow();
  });

  it("annuler la fiche rend la retenue et contre-passe la dépense, sans rien effacer", async () => {
    const [p] = await listPayslips(db(), biz.storeId, period, perms());
    await cancelPayslip(db(), { slipId: p!.slip!.id, reason: "erreur", userId: biz.admin.id }, perms());
    const [again] = await listPayslips(db(), biz.storeId, period, perms());
    expect(again!.slip).toBeNull();
    expect(again!.deductions).toBeCloseTo(23333.33, 1);
    // La dépense reste, annulée, avec sa ligne inverse.
    const rows = await listExpenses(db(), {});
    expect(rows.find((e) => e.id === p!.slip!.expenseId)?.cancelledAt).toBeTruthy();
    expect(rows.some((e) => e.reversesExpenseId === p!.slip!.expenseId && e.amount < 0)).toBe(true);
  });
});

describe("paie : provision", () => {
  it("additionne charges fixes et salaires de base, par jour sur 30", async () => {
    await saveFixedCharge(db(), { storeId: biz.storeId, label: "Loyer", monthlyAmount: 80000, userId: biz.admin.id }, perms());
    const prov = await getProvision(db(), { storeId: biz.storeId }, perms());
    expect(prov.monthly).toBe(180000);
    expect(prov.perDay).toBe(6000);
    await expect(getProvision(db(), { storeId: biz.storeId }, { manage_expenses: true })).rejects.toThrow();
  });
});

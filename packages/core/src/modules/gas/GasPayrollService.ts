import { assertExpenseDayOpen } from "../../services/ExpensesService";
import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { formatMoneyPlain, t } from "@gestion-boutique/i18n";
import { and, desc, eq, gte, isNull, lte } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { localDayEndUtc, localDayStartUtc, utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { hasPermission, requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { insertExpenseInTransaction } from "../../services/ExpensesService";
import { registerExpenseLock } from "../../services/expenseLocks";
import { emitSyncEvent } from "../../sync/syncEvents";
import { GAS_COMMISSION_EXPENSE_CATEGORY, type DriverPayoutMethod } from "./GasDriverCommissions";
import { listGasCounts } from "./GasParkService";
import { getTwoCashView } from "./GasTreasuryService";

// Paie d'un dépôt de gaz. Règles (décidées avec le propriétaire) :
// - tout l'écran exige `manage_payroll` ; Maître seulement, aucune table n'est dans l'instantané réseau ;
// - une AVANCE est une sortie immédiate (dépense « Salaires », tiroir si espèces), plafonnée à un % du salaire de base
//   (réglable, 50 % par défaut) sauf par un responsable (`approve_actions`), jamais au-delà de base + primes du mois ;
// - une RETENUE est proposée depuis un comptage avec manque (jamais automatique, jamais plus que la valeur du manque,
//   le comptage n'est pas modifié) ou saisie avec un motif ; elle se déduit par tranches d'au plus 1/3 du net du mois,
//   le reste est reporté ;
// - les commissions de livraison restent versées par leur circuit (Tournées) : la fiche les AFFICHE sans les ajouter au
//   net, pour ne rien payer deux fois ;
// - net = base + primes - avances - retenues appliquées. Payer une fiche = une dépense « Salaires » du net (les avances
//   l'ont déjà été) : la charge est donc comptée à mesure des sorties d'argent. Annuler ne supprime rien : motif, ligne gardée.
// - la PROVISION est une lecture : (charges fixes + salaires de base) / 30 par jour, comparée à la marge brute du mois ;
//   rien n'est bloqué ni mis de côté.

export const PAYROLL_EXPENSE_CATEGORY = GAS_COMMISSION_EXPENSE_CATEGORY;
export const PAYROLL_MODULE_ID = "gaz-paie";
/** Part du net du mois qu'une retenue peut prendre en une fois. */
export const DEDUCTION_CAP_RATIO = 1 / 3;
export const PROVISION_DAYS = 30;
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const METHODS: DriverPayoutMethod[] = ["cash", "mobile_money", "card"];

export type PayrollStaff = typeof schema.gasPayrollStaff.$inferSelect;
export type PayrollSlip = typeof schema.gasPayrollSlips.$inferSelect;
export type PayrollAdvance = typeof schema.gasPayrollAdvances.$inferSelect;
export type PayrollBonus = typeof schema.gasPayrollBonuses.$inferSelect;
export type PayrollDeduction = typeof schema.gasPayrollDeductions.$inferSelect;
export type FixedCharge = typeof schema.gasFixedCharges.$inferSelect;

export function currentPeriod(): string {
  return todayISO().slice(0, 7);
}

export function monthBounds(period: string): { from: string; to: string; fromDay: string; toDay: string } {
  if (!PERIOD.test(period)) throw new Error(t("gas.errors.periodInvalid"));
  const y = Number(period.slice(0, 4));
  const m = Number(period.slice(5, 7));
  const lastDay = new Date(y, m, 0).getDate();
  const fromDay = `${period}-01`;
  const toDay = `${period}-${String(lastDay).padStart(2, "0")}`;
  return { from: localDayStartUtc(fromDay), to: localDayEndUtc(toDay), fromDay, toDay };
}

const nowSql = () => new Date().toISOString().replace("T", " ").slice(0, 19);

function guard(permissions: PermissionSet): void {
  assertMasterOnly("operation");
  requirePermission(permissions, "manage_payroll");
}

function cleanMethod(method: string): DriverPayoutMethod {
  if (!METHODS.includes(method as DriverPayoutMethod)) throw new Error(t("gas.errors.payrollMethod"));
  return method as DriverPayoutMethod;
}

async function getStaff(db: Database, staffId: number): Promise<PayrollStaff> {
  const staff = await db.select().from(schema.gasPayrollStaff).where(eq(schema.gasPayrollStaff.id, staffId)).get();
  if (!staff) throw new Error(t("gas.errors.staffNotFound"));
  return staff;
}

async function activeSlip(db: Database, staffId: number, period: string): Promise<PayrollSlip | undefined> {
  return db
    .select()
    .from(schema.gasPayrollSlips)
    .where(and(eq(schema.gasPayrollSlips.staffId, staffId), eq(schema.gasPayrollSlips.period, period), isNull(schema.gasPayrollSlips.cancelledAt)))
    .get();
}

async function assertMonthOpen(db: Database, staffId: number, period: string): Promise<void> {
  if (await activeSlip(db, staffId, period)) throw new Error(t("gas.errors.periodPaid"));
}

// ---------------------------------------------------------------------------------------------------------------------
// Employés et réglages

export async function listPayrollStaff(db: Database, storeId: number, permissions: PermissionSet): Promise<PayrollStaff[]> {
  requirePermission(permissions, "manage_payroll");
  return db.select().from(schema.gasPayrollStaff).where(eq(schema.gasPayrollStaff.storeId, storeId)).orderBy(schema.gasPayrollStaff.name);
}

export interface SaveStaffInput {
  id?: number;
  storeId: number;
  name: string;
  job?: string;
  userId?: number | null;
  baseSalary: number;
  active?: boolean;
  actorId: number;
}

export async function savePayrollStaff(db: Database, input: SaveStaffInput, permissions: PermissionSet): Promise<PayrollStaff> {
  guard(permissions);
  const name = input.name.trim();
  if (!name) throw new Error(t("gas.errors.staffName"));
  if (!Number.isFinite(input.baseSalary) || input.baseSalary < 0) throw new Error(t("gas.errors.salaryInvalid"));
  const values = { name, job: input.job?.trim() || null, userId: input.userId ?? null, baseSalary: roundMoney(input.baseSalary), active: input.active === false ? 0 : 1 };
  let row: PayrollStaff;
  if (input.id) {
    await getStaff(db, input.id);
    row = await db.update(schema.gasPayrollStaff).set(values).where(eq(schema.gasPayrollStaff.id, input.id)).returning().get();
  } else {
    row = await db.insert(schema.gasPayrollStaff).values({ ...values, storeId: input.storeId }).returning().get();
  }
  await logAction(db, { userId: input.actorId, action: "gas_payroll_staff", entity: "gas_payroll_staff", entityId: row.id, metadata: { created: !input.id } });
  return row;
}

export async function getAdvanceMaxPercent(db: Database): Promise<number> {
  const row = await db.select({ v: schema.businessSettings.gasAdvanceMaxPercent }).from(schema.businessSettings).get();
  return Number(row?.v ?? 50);
}

export async function setAdvanceMaxPercent(db: Database, value: number, permissions: PermissionSet): Promise<void> {
  requirePermission(permissions, "manage_payroll");
  assertMasterOnly("catalog");
  if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error(t("gas.errors.percentInvalid"));
  await db.update(schema.businessSettings).set({ gasAdvanceMaxPercent: value }).run();
}

// ---------------------------------------------------------------------------------------------------------------------
// Avances

async function monthAdvances(db: Database, staffId: number, period: string): Promise<number> {
  const b = monthBounds(period);
  const rows = await db
    .select({ amount: schema.gasPayrollAdvances.amount })
    .from(schema.gasPayrollAdvances)
    .where(
      and(
        eq(schema.gasPayrollAdvances.staffId, staffId),
        isNull(schema.gasPayrollAdvances.cancelledAt),
        gte(schema.gasPayrollAdvances.createdAt, b.from),
        lte(schema.gasPayrollAdvances.createdAt, b.to),
      ),
    );
  return roundMoney(rows.reduce((n, r) => n + r.amount, 0));
}

async function monthBonuses(db: Database, staffId: number, period: string): Promise<number> {
  const rows = await db
    .select({ amount: schema.gasPayrollBonuses.amount })
    .from(schema.gasPayrollBonuses)
    .where(and(eq(schema.gasPayrollBonuses.staffId, staffId), eq(schema.gasPayrollBonuses.period, period), isNull(schema.gasPayrollBonuses.cancelledAt)));
  return roundMoney(rows.reduce((n, r) => n + r.amount, 0));
}

export interface AdvanceInput {
  staffId: number;
  storeId: number;
  amount: number;
  method: DriverPayoutMethod;
  note?: string;
  userId: number;
  approval?: ApprovalInput;
}

export async function createAdvance(db: Database, input: AdvanceInput, permissions: PermissionSet): Promise<PayrollAdvance> {
  guard(permissions);
  assertValidAmount(input.amount);
  const method = cleanMethod(input.method);
  // Hors transaction : un PIN refusé doit laisser son compteur d'essais.
  const approvedBy = await requireApproval(db, { kind: "expense", amount: input.amount, userId: input.userId, actingPermissions: permissions, approval: input.approval });
  const maxPercent = await getAdvanceMaxPercent(db);
  const period = currentPeriod();
  const { advance, event } = await withTransaction(async () => {
    const staff = await getStaff(db, input.staffId);
    if (!staff.active) throw new Error(t("gas.errors.staffInactive"));
    await assertMonthOpen(db, staff.id, period);
    const [already, bonuses] = await Promise.all([monthAdvances(db, staff.id, period), monthBonuses(db, staff.id, period)]);
    const total = roundMoney(already + input.amount);
    if (total > roundMoney(staff.baseSalary + bonuses) + 1e-9) throw new Error(t("gas.errors.advanceTooHigh", { left: formatMoneyPlain(Math.max(0, roundMoney(staff.baseSalary + bonuses - already))) }));
    const overCap = total > roundMoney((staff.baseSalary * maxPercent) / 100) + 1e-9;
    if (overCap && !hasPermission(permissions, "approve_actions")) throw new Error(t("gas.errors.advanceOverCap", { percent: maxPercent }));
    const { expense, event } = await insertExpenseInTransaction(
      db,
      { category: PAYROLL_EXPENSE_CATEGORY, amount: input.amount, expenseDate: todayISO(), note: t("gas.payroll.advanceNote"), paymentMethod: method, userId: input.userId, storeId: input.storeId },
      approvedBy,
    );
    const advance = await db
      .insert(schema.gasPayrollAdvances)
      .values({ storeId: input.storeId, staffId: staff.id, amount: input.amount, method, expenseId: expense.id, note: input.note?.trim() || null, createdBy: input.userId })
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "gas_payroll_advance", entity: "gas_payroll_advance", entityId: advance.id, metadata: { staffId: staff.id, overCap, approvedBy } });
    return { advance, event };
  });
  emitSyncEvent(event);
  return advance;
}

export async function cancelAdvance(db: Database, input: { advanceId: number; reason: string; userId: number }, permissions: PermissionSet): Promise<void> {
  guard(permissions);
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reasonRequired"));
  await withTransaction(async () => {
    const adv = await db.select().from(schema.gasPayrollAdvances).where(eq(schema.gasPayrollAdvances.id, input.advanceId)).get();
    if (!adv || adv.cancelledAt) throw new Error(t("gas.errors.advanceNotFound"));
    // Une fiche payée du mois de l'avance l'a déjà reprise : annuler la fiche d'abord.
    const period = utcToLocalDay(adv.createdAt).slice(0, 7);
    await assertMonthOpen(db, adv.staffId, period);
    await db.delete(schema.payments).where(and(eq(schema.payments.referenceType, "expense"), eq(schema.payments.referenceId, adv.expenseId)));
    await assertExpenseDayOpen(db, adv.expenseId);
    await db.delete(schema.expenses).where(eq(schema.expenses.id, adv.expenseId));
    await db.update(schema.gasPayrollAdvances).set({ cancelledAt: nowSql(), cancelReason: reason, cancelledBy: input.userId }).where(eq(schema.gasPayrollAdvances.id, adv.id));
    await logAction(db, { userId: input.userId, action: "gas_payroll_advance_cancel", entity: "gas_payroll_advance", entityId: adv.id, metadata: { staffId: adv.staffId } });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Primes

export async function addBonus(
  db: Database,
  input: { staffId: number; storeId: number; period: string; amount: number; reason: string; userId: number },
  permissions: PermissionSet,
): Promise<PayrollBonus> {
  guard(permissions);
  monthBounds(input.period);
  assertValidAmount(input.amount);
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reasonRequired"));
  return withTransaction(async () => {
    const staff = await getStaff(db, input.staffId);
    await assertMonthOpen(db, staff.id, input.period);
    const row = await db
      .insert(schema.gasPayrollBonuses)
      .values({ storeId: input.storeId, staffId: staff.id, period: input.period, amount: input.amount, reason, createdBy: input.userId })
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "gas_payroll_bonus", entity: "gas_payroll_bonus", entityId: row.id, metadata: { staffId: staff.id, period: input.period } });
    return row;
  });
}

export async function cancelBonus(db: Database, input: { bonusId: number; reason: string; userId: number }, permissions: PermissionSet): Promise<void> {
  guard(permissions);
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reasonRequired"));
  await withTransaction(async () => {
    const row = await db.select().from(schema.gasPayrollBonuses).where(eq(schema.gasPayrollBonuses.id, input.bonusId)).get();
    if (!row || row.cancelledAt) throw new Error(t("gas.errors.bonusNotFound"));
    await assertMonthOpen(db, row.staffId, row.period);
    await db.update(schema.gasPayrollBonuses).set({ cancelledAt: nowSql(), cancelReason: reason, cancelledBy: input.userId }).where(eq(schema.gasPayrollBonuses.id, row.id));
    await logAction(db, { userId: input.userId, action: "gas_payroll_bonus_cancel", entity: "gas_payroll_bonus", entityId: row.id, metadata: { staffId: row.staffId } });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Retenues (dont les bouteilles manquantes d'un comptage)

async function chargedForCount(db: Database, countId: number): Promise<number> {
  const rows = await db
    .select({ amount: schema.gasPayrollDeductions.amount })
    .from(schema.gasPayrollDeductions)
    .where(and(eq(schema.gasPayrollDeductions.countId, countId), isNull(schema.gasPayrollDeductions.cancelledAt)));
  return roundMoney(rows.reduce((n, r) => n + r.amount, 0));
}

export interface CountShortfall {
  countId: number;
  createdAt: string;
  missing: number;
  missingValue: number;
  charged: number;
  remaining: number;
}

/** Comptages du soir avec un manque : ce qui a déjà été mis en retenue et ce qui peut encore l'être. Lecture seule. */
export async function listCountShortfalls(db: Database, storeId: number, permissions: PermissionSet): Promise<CountShortfall[]> {
  requirePermission(permissions, "manage_payroll");
  const counts = await listGasCounts(db, storeId, 60);
  const rows: CountShortfall[] = [];
  for (const c of counts) {
    if (c.missing <= 0 || c.missingValue <= 0) continue;
    const charged = await chargedForCount(db, c.id);
    rows.push({ countId: c.id, createdAt: c.createdAt, missing: c.missing, missingValue: c.missingValue, charged, remaining: Math.max(0, roundMoney(c.missingValue - charged)) });
  }
  return rows;
}

export async function addDeduction(
  db: Database,
  input: { staffId: number; storeId: number; amount: number; reason: string; countId?: number | null; userId: number },
  permissions: PermissionSet,
): Promise<PayrollDeduction> {
  guard(permissions);
  assertValidAmount(input.amount);
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reasonRequired"));
  return withTransaction(async () => {
    const staff = await getStaff(db, input.staffId);
    if (input.countId != null) {
      const count = await db.select().from(schema.gasCounts).where(eq(schema.gasCounts.id, input.countId)).get();
      if (!count || count.storeId !== input.storeId || count.missingValue <= 0) throw new Error(t("gas.errors.countNoShortfall"));
      const left = roundMoney(count.missingValue - (await chargedForCount(db, count.id)));
      if (input.amount > left + 1e-9) throw new Error(t("gas.errors.deductionTooHigh", { left: formatMoneyPlain(Math.max(0, left)) }));
    }
    const row = await db
      .insert(schema.gasPayrollDeductions)
      .values({ storeId: input.storeId, staffId: staff.id, countId: input.countId ?? null, amount: input.amount, reason, createdBy: input.userId })
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "gas_payroll_deduction", entity: "gas_payroll_deduction", entityId: row.id, metadata: { staffId: staff.id, countId: input.countId ?? null } });
    return row;
  });
}

/** Retenues encore à prendre : tout ce qui a été décidé, moins ce que les fiches payées ont déjà déduit. */
export async function getPendingDeductions(db: Database, staffId: number): Promise<number> {
  const [decided, applied] = await Promise.all([
    db.select({ amount: schema.gasPayrollDeductions.amount }).from(schema.gasPayrollDeductions).where(and(eq(schema.gasPayrollDeductions.staffId, staffId), isNull(schema.gasPayrollDeductions.cancelledAt))),
    db.select({ amount: schema.gasPayrollSlips.deductions }).from(schema.gasPayrollSlips).where(and(eq(schema.gasPayrollSlips.staffId, staffId), isNull(schema.gasPayrollSlips.cancelledAt))),
  ]);
  return roundMoney(decided.reduce((n, r) => n + r.amount, 0) - applied.reduce((n, r) => n + r.amount, 0));
}

export async function cancelDeduction(db: Database, input: { deductionId: number; reason: string; userId: number }, permissions: PermissionSet): Promise<void> {
  guard(permissions);
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reasonRequired"));
  await withTransaction(async () => {
    const row = await db.select().from(schema.gasPayrollDeductions).where(eq(schema.gasPayrollDeductions.id, input.deductionId)).get();
    if (!row || row.cancelledAt) throw new Error(t("gas.errors.deductionNotFound"));
    // Pas d'annulation d'une retenue déjà (en partie) prise sur une fiche : annuler la fiche d'abord.
    if ((await getPendingDeductions(db, row.staffId)) < row.amount - 1e-9) throw new Error(t("gas.errors.deductionApplied"));
    await db.update(schema.gasPayrollDeductions).set({ cancelledAt: nowSql(), cancelReason: reason, cancelledBy: input.userId }).where(eq(schema.gasPayrollDeductions.id, row.id));
    await logAction(db, { userId: input.userId, action: "gas_payroll_deduction_cancel", entity: "gas_payroll_deduction", entityId: row.id, metadata: { staffId: row.staffId } });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Fiches de paie

export interface Payslip {
  staff: PayrollStaff;
  period: string;
  baseSalary: number;
  bonuses: number;
  advances: number;
  /** Retenues prises sur CETTE fiche (au plus 1/3 du net du mois). */
  deductions: number;
  /** Retenues décidées mais pas encore prises, reportées. */
  carriedOver: number;
  net: number;
  /** Commissions de livraison gagnées dans le mois : affichées, versées par leur circuit, jamais ajoutées au net. */
  deliveryCommissions: number;
  slip: PayrollSlip | null;
}

async function deliveryCommissions(db: Database, staff: PayrollStaff, period: string): Promise<number> {
  if (!staff.userId) return 0;
  const b = monthBounds(period);
  const rows = await db
    .select({ amount: schema.gasDriverCommissionEntries.commission })
    .from(schema.gasDriverCommissionEntries)
    .where(and(eq(schema.gasDriverCommissionEntries.driverId, staff.userId), gte(schema.gasDriverCommissionEntries.createdAt, b.from), lte(schema.gasDriverCommissionEntries.createdAt, b.to)));
  return roundMoney(rows.reduce((n, r) => n + r.amount, 0));
}

async function buildPayslip(db: Database, staff: PayrollStaff, period: string): Promise<Payslip> {
  const slip = (await activeSlip(db, staff.id, period)) ?? null;
  const commissions = await deliveryCommissions(db, staff, period);
  if (slip) {
    const pending = await getPendingDeductions(db, staff.id);
    return { staff, period, baseSalary: slip.baseSalary, bonuses: slip.bonuses, advances: slip.advances, deductions: slip.deductions, carriedOver: Math.max(0, pending), net: slip.net, deliveryCommissions: commissions, slip };
  }
  const [bonuses, advances, pending] = await Promise.all([monthBonuses(db, staff.id, period), monthAdvances(db, staff.id, period), getPendingDeductions(db, staff.id)]);
  const beforeDeductions = Math.max(0, roundMoney(staff.baseSalary + bonuses - advances));
  const cap = roundMoney(beforeDeductions * DEDUCTION_CAP_RATIO);
  const deductions = Math.max(0, Math.min(pending, cap));
  return {
    staff,
    period,
    baseSalary: staff.baseSalary,
    bonuses,
    advances,
    deductions,
    carriedOver: Math.max(0, roundMoney(pending - deductions)),
    net: roundMoney(beforeDeductions - deductions),
    deliveryCommissions: commissions,
    slip: null,
  };
}

/** Une fiche par employé actif (et par employé déjà payé ce mois-là). */
export async function listPayslips(db: Database, storeId: number, period: string, permissions: PermissionSet): Promise<Payslip[]> {
  requirePermission(permissions, "manage_payroll");
  monthBounds(period);
  const staff = await db.select().from(schema.gasPayrollStaff).where(eq(schema.gasPayrollStaff.storeId, storeId)).orderBy(schema.gasPayrollStaff.name);
  const slips: Payslip[] = [];
  for (const s of staff) {
    const slip = await buildPayslip(db, s, period);
    if (s.active || slip.slip) slips.push(slip);
  }
  return slips;
}

export async function listPayrollLedger(
  db: Database,
  storeId: number,
  period: string,
  permissions: PermissionSet,
): Promise<{ advances: PayrollAdvance[]; bonuses: PayrollBonus[]; deductions: PayrollDeduction[] }> {
  requirePermission(permissions, "manage_payroll");
  const b = monthBounds(period);
  const [advances, bonuses, deductions] = await Promise.all([
    db.select().from(schema.gasPayrollAdvances).where(and(eq(schema.gasPayrollAdvances.storeId, storeId), gte(schema.gasPayrollAdvances.createdAt, b.from), lte(schema.gasPayrollAdvances.createdAt, b.to))).orderBy(desc(schema.gasPayrollAdvances.id)),
    db.select().from(schema.gasPayrollBonuses).where(and(eq(schema.gasPayrollBonuses.storeId, storeId), eq(schema.gasPayrollBonuses.period, period))).orderBy(desc(schema.gasPayrollBonuses.id)),
    db.select().from(schema.gasPayrollDeductions).where(eq(schema.gasPayrollDeductions.storeId, storeId)).orderBy(desc(schema.gasPayrollDeductions.id)).limit(60),
  ]);
  return { advances, bonuses, deductions };
}

export async function payPayslip(
  db: Database,
  input: { staffId: number; storeId: number; period: string; method: DriverPayoutMethod; userId: number; approval?: ApprovalInput },
  permissions: PermissionSet,
): Promise<PayrollSlip> {
  guard(permissions);
  const method = cleanMethod(input.method);
  if (input.period > currentPeriod()) throw new Error(t("gas.errors.periodFuture"));
  const preview = await buildPayslip(db, await getStaff(db, input.staffId), input.period);
  // Hors transaction : un PIN refusé doit laisser son compteur d'essais.
  const approvedBy = preview.net > 0 ? await requireApproval(db, { kind: "expense", amount: preview.net, userId: input.userId, actingPermissions: permissions, approval: input.approval }) : null;
  const { slip, event } = await withTransaction(async () => {
    const staff = await getStaff(db, input.staffId);
    if (await activeSlip(db, staff.id, input.period)) throw new Error(t("gas.errors.periodPaid"));
    // Les chiffres se relisent ici : si quelque chose a bougé depuis l'écran, on s'arrête plutôt que de payer autre chose.
    const p = await buildPayslip(db, staff, input.period);
    if (Math.abs(p.net - preview.net) > 1e-9) throw new Error(t("gas.errors.slipChanged"));
    let expenseId: number | null = null;
    let event: Awaited<ReturnType<typeof insertExpenseInTransaction>>["event"] | null = null;
    if (p.net > 0) {
      const res = await insertExpenseInTransaction(
        db,
        { category: PAYROLL_EXPENSE_CATEGORY, amount: p.net, expenseDate: todayISO(), note: t("gas.payroll.slipNote", { period: input.period }), paymentMethod: method, userId: input.userId, storeId: input.storeId },
        approvedBy,
      );
      expenseId = res.expense.id;
      event = res.event;
    }
    const slip = await db
      .insert(schema.gasPayrollSlips)
      .values({ storeId: input.storeId, staffId: staff.id, period: input.period, baseSalary: p.baseSalary, bonuses: p.bonuses, advances: p.advances, deductions: p.deductions, net: p.net, method, expenseId, createdBy: input.userId })
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "gas_payroll_slip", entity: "gas_payroll_slip", entityId: slip.id, metadata: { staffId: staff.id, period: input.period, approvedBy } });
    return { slip, event };
  });
  if (event) emitSyncEvent(event);
  return slip;
}

export async function cancelPayslip(db: Database, input: { slipId: number; reason: string; userId: number }, permissions: PermissionSet): Promise<void> {
  guard(permissions);
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reasonRequired"));
  await withTransaction(async () => {
    const slip = await db.select().from(schema.gasPayrollSlips).where(eq(schema.gasPayrollSlips.id, input.slipId)).get();
    if (!slip || slip.cancelledAt) throw new Error(t("gas.errors.slipNotFound"));
    if (slip.expenseId != null) {
      await db.delete(schema.payments).where(and(eq(schema.payments.referenceType, "expense"), eq(schema.payments.referenceId, slip.expenseId)));
      await assertExpenseDayOpen(db, slip.expenseId);
      await db.delete(schema.expenses).where(eq(schema.expenses.id, slip.expenseId));
    }
    await db.update(schema.gasPayrollSlips).set({ cancelledAt: nowSql(), cancelReason: reason, cancelledBy: input.userId }).where(eq(schema.gasPayrollSlips.id, slip.id));
    await logAction(db, { userId: input.userId, action: "gas_payroll_slip_cancel", entity: "gas_payroll_slip", entityId: slip.id, metadata: { staffId: slip.staffId, period: slip.period } });
  });
}

// Les dépenses « Salaires » nées de la paie ne se corrigent pas depuis la page Dépenses.
registerExpenseLock(PAYROLL_MODULE_ID, async (db, expenseId) => {
  const adv = await db
    .select({ id: schema.gasPayrollAdvances.id })
    .from(schema.gasPayrollAdvances)
    .where(and(eq(schema.gasPayrollAdvances.expenseId, expenseId), isNull(schema.gasPayrollAdvances.cancelledAt)))
    .get();
  const slip = adv
    ? undefined
    : await db.select({ id: schema.gasPayrollSlips.id }).from(schema.gasPayrollSlips).where(and(eq(schema.gasPayrollSlips.expenseId, expenseId), isNull(schema.gasPayrollSlips.cancelledAt))).get();
  return adv || slip ? t("gas.errors.payrollExpenseLocked") : null;
});

// ---------------------------------------------------------------------------------------------------------------------
// Provision des charges fixes (lecture seule)

export async function listFixedCharges(db: Database, storeId: number, permissions: PermissionSet): Promise<FixedCharge[]> {
  requirePermission(permissions, "manage_payroll");
  return db.select().from(schema.gasFixedCharges).where(and(eq(schema.gasFixedCharges.storeId, storeId), eq(schema.gasFixedCharges.active, 1))).orderBy(schema.gasFixedCharges.label);
}

export async function saveFixedCharge(
  db: Database,
  input: { id?: number; storeId: number; label: string; monthlyAmount: number; userId: number },
  permissions: PermissionSet,
): Promise<FixedCharge> {
  guard(permissions);
  const label = input.label.trim();
  if (!label) throw new Error(t("gas.errors.chargeLabel"));
  assertValidAmount(input.monthlyAmount);
  const row = input.id
    ? await db.update(schema.gasFixedCharges).set({ label, monthlyAmount: input.monthlyAmount }).where(eq(schema.gasFixedCharges.id, input.id)).returning().get()
    : await db.insert(schema.gasFixedCharges).values({ storeId: input.storeId, label, monthlyAmount: input.monthlyAmount }).returning().get();
  if (!row) throw new Error(t("gas.errors.chargeNotFound"));
  await logAction(db, { userId: input.userId, action: "gas_fixed_charge", entity: "gas_fixed_charge", entityId: row.id, metadata: { created: !input.id } });
  return row;
}

export async function removeFixedCharge(db: Database, input: { id: number; userId: number }, permissions: PermissionSet): Promise<void> {
  guard(permissions);
  await db.update(schema.gasFixedCharges).set({ active: 0 }).where(eq(schema.gasFixedCharges.id, input.id));
  await logAction(db, { userId: input.userId, action: "gas_fixed_charge_remove", entity: "gas_fixed_charge", entityId: input.id });
}

export interface Provision {
  period: string;
  fixedCharges: number;
  baseSalaries: number;
  monthly: number;
  perDay: number;
  /** Jours écoulés du mois (plafonnés à 30), base du « déjà à provisionner ». */
  daysElapsed: number;
  toDate: number;
  /** Marge brute (ventes - coût du gaz vendu) du début du mois à aujourd'hui (ou à la fin du mois passé). */
  grossMargin: number;
  /** Marge brute - provision à ce jour : négatif = les charges fixes ne sont pas encore couvertes. */
  surplus: number;
  coverage: number;
}

export async function getProvision(db: Database, input: { storeId: number; period?: string }, permissions: PermissionSet): Promise<Provision> {
  requirePermission(permissions, "manage_payroll");
  const period = input.period ?? currentPeriod();
  const b = monthBounds(period);
  const today = todayISO();
  const upTo = period === today.slice(0, 7) ? today : b.toDay;
  const [charges, staff, view] = await Promise.all([
    db.select({ amount: schema.gasFixedCharges.monthlyAmount }).from(schema.gasFixedCharges).where(and(eq(schema.gasFixedCharges.storeId, input.storeId), eq(schema.gasFixedCharges.active, 1))),
    db.select({ salary: schema.gasPayrollStaff.baseSalary }).from(schema.gasPayrollStaff).where(and(eq(schema.gasPayrollStaff.storeId, input.storeId), eq(schema.gasPayrollStaff.active, 1))),
    getTwoCashView(db, { storeId: input.storeId, from: b.fromDay, to: upTo }),
  ]);
  const fixedCharges = roundMoney(charges.reduce((n, c) => n + c.amount, 0));
  const baseSalaries = roundMoney(staff.reduce((n, s) => n + s.salary, 0));
  const monthly = roundMoney(fixedCharges + baseSalaries);
  const perDay = roundMoney(monthly / PROVISION_DAYS);
  const daysElapsed = Math.min(PROVISION_DAYS, Number(upTo.slice(8, 10)));
  const toDate = roundMoney(perDay * daysElapsed);
  return {
    period,
    fixedCharges,
    baseSalaries,
    monthly,
    perDay,
    daysElapsed,
    toDate,
    grossMargin: view.grossMargin,
    surplus: roundMoney(view.grossMargin - toDate),
    coverage: monthly > 0 ? Math.round((view.grossMargin / monthly) * 100) : 0,
  };
}

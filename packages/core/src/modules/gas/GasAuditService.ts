import { registerDayLock } from "../../services/dayLocks";
import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, gte, inArray, isNull, lte, notInArray, sql } from "drizzle-orm";
import { isAlertSeverity, meetsSeverity, type AlertSeverity } from "../../domain/alertChannel";
import { todayISO } from "../../domain/expiry";
import { localDayEndUtc, localDayStartUtc, utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { hasPermission, requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { enqueueAlert } from "../../services/AlertService";
import { getSettings } from "../../services/SettingsService";
import { getCustomerLoan, listCustomerLoans } from "./GasLoanService";
import { listGasPark, type GasParkRow } from "./GasParkService";
import { getMobileTotals } from "./GasMobileAccounts";
import { getTwoCashView } from "./GasTreasuryService";
import { getProvision, monthBounds } from "./GasPayrollService";

// Audits et indicateurs d'un dépôt de gaz (lot 5). Règles décidées avec le propriétaire :
// - TOUT est une LECTURE calculée sur les données des lots précédents (comptage, caisse, tournées, trésorerie, paie,
//   prêts) : rien n'est dupliqué. Seules deux choses se gardent, parce qu'une personne les fait : la VALIDATION d'un
//   contrôle (`gas_audit_signoffs`, jamais modifiée) et une relance « faite » (`gas_loan_reminders`) ;
// - trois niveaux : jour (la journée locale, à valider le soir), semaine (lundi → dimanche, due dès le lundi), mois civil
//   (dû dès le 1er du suivant). Un contrôle non validé après son échéance est « en retard » : rien n'est bloqué ;
// - écran réservé à `approve_actions` (validation comprise) ; les chiffres de paie (couverture des charges, fiches) ne
//   s'affichent qu'avec `manage_payroll` ; Maître seulement pour les écritures (tables hors instantané) ;
// - valider un contrôle qui porte des écarts exige une note (perte acceptée, retenue décidée...) ;
// - relance d'un prêt de bouteilles : au bout de `gas_loan_reminder_hours` (48 h) une alerte unique part dans la file
//   d'alertes du propriétaire ; « relance faite » la met en veille pour le même délai. Rien n'est envoyé au client.

export type AuditLevel = "daily" | "weekly" | "monthly";
export type CheckStatus = "ok" | "info" | "warning" | "danger";

export interface AuditCheck {
  /** Clé de texte `gas.audit.check.<code>` ; `values` en donne les paramètres. */
  code: string;
  status: CheckStatus;
  values: Record<string, string | number>;
}

export interface AuditPeriod {
  level: AuditLevel;
  key: string;
  from: string;
  to: string;
  checks: AuditCheck[];
  /** Nombre de contrôles en alerte ou en danger. */
  flags: number;
  signoff: AuditSignoff | null;
}

export type AuditSignoff = typeof schema.gasAuditSignoffs.$inferSelect;

/** Seuil du troc : une marque dont les vides reçues par troc dépassent 2 fois ses ventes des 30 jours accumule sans rotation. */
export const TROC_ACCUMULATION_RATIO = 2;
const SALES_WINDOW_DAYS = 30;
const FUEL_CATEGORY = /carburant|essence|gasoil|gazoil|fuel/i;

// ---------- jours, semaines, mois (jours LOCAUX, voir domain/localDay) ----------

function parseDay(day: string): Date {
  return new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)), 12);
}

function dayString(d: Date): string {
  return todayISO(d);
}

export function addDays(day: string, n: number): string {
  const d = parseDay(day);
  d.setDate(d.getDate() + n);
  return dayString(d);
}

/** Le lundi de la semaine qui contient ce jour. */
export function weekStart(day: string): string {
  const dow = parseDay(day).getDay(); // 0 = dimanche
  return addDays(day, -((dow + 6) % 7));
}

export function periodBounds(level: AuditLevel, key: string): { fromDay: string; toDay: string } {
  if (level === "daily") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw new Error(t("gas.errors.periodInvalid"));
    return { fromDay: key, toDay: key };
  }
  if (level === "weekly") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || weekStart(key) !== key) throw new Error(t("gas.errors.periodInvalid"));
    return { fromDay: key, toDay: addDays(key, 6) };
  }
  if (level !== "monthly") throw new Error(t("gas.errors.periodInvalid"));
  const b = monthBounds(key);
  return { fromDay: b.fromDay, toDay: b.toDay };
}

function parseUtc(value: string): number {
  const iso = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  return new Date(/Z$|[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`).getTime();
}

// ---------- réglages ----------

export interface AuditSettings {
  fuelMaxPerBottle: number;
  slowStockDays: number;
  loanReminderHours: number;
}

export async function getAuditSettings(db: Database): Promise<AuditSettings> {
  const row = await db
    .select({ fuel: schema.businessSettings.gasFuelMaxPerBottle, slow: schema.businessSettings.gasSlowStockDays, hours: schema.businessSettings.gasLoanReminderHours })
    .from(schema.businessSettings)
    .get();
  return { fuelMaxPerBottle: Number(row?.fuel ?? 150), slowStockDays: Number(row?.slow ?? 30), loanReminderHours: Number(row?.hours ?? 48) };
}

export async function setAuditSettings(db: Database, input: Partial<AuditSettings>, permissions: PermissionSet): Promise<void> {
  requirePermission(permissions, "manage_settings");
  assertMasterOnly("catalog");
  const set: Record<string, number> = {};
  const take = (value: number | undefined, column: string, min: number) => {
    if (value === undefined) return;
    if (!Number.isFinite(value) || value < min) throw new Error(t("gas.errors.thresholdInvalid"));
    set[column] = value;
  };
  take(input.fuelMaxPerBottle, "gasFuelMaxPerBottle", 0);
  take(input.slowStockDays, "gasSlowStockDays", 1);
  take(input.loanReminderHours, "gasLoanReminderHours", 1);
  if (Object.keys(set).length > 0) await db.update(schema.businessSettings).set(set).run();
}

// ---------- lectures communes ----------

/** Bouteilles vendues par modèle sur les 30 jours qui finissent ce jour-là (ventes non annulées de la boutique). */
async function soldByProduct(db: Database, storeId: number, endDay: string): Promise<Map<number, number>> {
  const rows = await db
    .select({ productId: schema.productVariants.productId, qty: sql<number>`SUM(${schema.saleItems.quantity})` })
    .from(schema.saleItems)
    .innerJoin(schema.sales, eq(schema.sales.id, schema.saleItems.saleId))
    .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.saleItems.variantId))
    .where(
      and(
        eq(schema.sales.storeId, storeId),
        notInArray(schema.sales.status, ["draft", "cancelled"]),
        gte(schema.sales.createdAt, localDayStartUtc(addDays(endDay, 1 - SALES_WINDOW_DAYS))),
        lte(schema.sales.createdAt, localDayEndUtc(endDay)),
      ),
    )
    .groupBy(schema.productVariants.productId);
  return new Map(rows.map((r) => [r.productId, Number(r.qty)]));
}

const parkBottles = (r: GasParkRow) => r.full + r.empty + r.defective + r.atCustomers + r.lent;

export function parkValue(park: GasParkRow[]): { bottles: number; value: number } {
  return { bottles: park.reduce((n, r) => n + parkBottles(r), 0), value: roundMoney(park.reduce((n, r) => n + parkBottles(r) * r.depositAmount, 0)) };
}

const label = (r: GasParkRow) => `${r.brand || r.name} ${r.sizeKg} kg`;

// ---------- les contrôles ----------

async function dailyChecks(db: Database, storeId: number, day: string, today: string): Promise<AuditCheck[]> {
  const from = localDayStartUtc(day);
  const to = localDayEndUtc(day);
  const past = day < today;
  const checks: AuditCheck[] = [];

  // Comptage du soir (lot 0)
  const counts = await db.select().from(schema.gasCounts).where(and(eq(schema.gasCounts.storeId, storeId), gte(schema.gasCounts.createdAt, from), lte(schema.gasCounts.createdAt, to))).orderBy(asc(schema.gasCounts.id));
  if (counts.length === 0) checks.push({ code: "countMissing", status: past ? "danger" : "warning", values: {} });
  else {
    const missing = counts.reduce((n, c) => n + c.missing, 0);
    const value = roundMoney(counts.reduce((n, c) => n + c.missingValue, 0));
    checks.push(missing > 0 ? { code: "countGap", status: "danger", values: { count: missing, value } } : { code: "countOk", status: "ok", values: {} });
  }

  // Caisse : sessions fermées ce jour (écart attendu / compté) et sessions encore ouvertes
  const settings = await getSettings(db);
  const threshold = Number(settings.cashVarianceThreshold ?? 0);
  const closed = await db
    .select()
    .from(schema.cashSessions)
    .where(and(eq(schema.cashSessions.storeId, storeId), gte(schema.cashSessions.closedAt, from), lte(schema.cashSessions.closedAt, to)));
  const open = await db
    .select({ id: schema.cashSessions.id })
    .from(schema.cashSessions)
    .where(and(eq(schema.cashSessions.storeId, storeId), isNull(schema.cashSessions.closedAt), lte(schema.cashSessions.openedAt, to)));
  const variance = roundMoney(closed.reduce((n, s) => n + (s.closingAmount ?? 0) - (s.expectedAmount ?? 0), 0));
  const worst = closed.reduce((m, s) => Math.max(m, Math.abs((s.closingAmount ?? 0) - (s.expectedAmount ?? 0))), 0);
  if (worst > threshold) checks.push({ code: "cashVariance", status: "danger", values: { amount: variance, sessions: closed.length } });
  else if (closed.length > 0) checks.push({ code: "cashOk", status: "ok", values: { sessions: closed.length } });
  if (open.length > 0) checks.push({ code: "cashOpen", status: past ? "danger" : "warning", values: { sessions: open.length } });

  // Tournées (lot 2) : toutes doivent être clôturées ; les écarts de clôture du jour sont relevés
  const openTours = await db.select({ id: schema.gasTours.id }).from(schema.gasTours).where(and(eq(schema.gasTours.storeId, storeId), eq(schema.gasTours.status, "open"), lte(schema.gasTours.createdAt, to)));
  const closedAt = sql<string>`datetime(${schema.gasTours.closedAt})`; // écrit en ISO, comme les livraisons
  const closedTours = await db.select().from(schema.gasTours).where(and(eq(schema.gasTours.storeId, storeId), gte(closedAt, from), lte(closedAt, to)));
  if (openTours.length > 0) checks.push({ code: "toursOpen", status: past ? "danger" : "warning", values: { count: openTours.length } });
  const gaps = closedTours.reduce((n, tour) => n + tour.gapFull + tour.gapEmpty, 0);
  if (gaps > 0) checks.push({ code: "toursGap", status: "danger", values: { count: gaps, tours: closedTours.length } });
  else if (closedTours.length > 0 && openTours.length === 0) checks.push({ code: "toursOk", status: "ok", values: { tours: closedTours.length } });

  // Paiements mobiles (lot 3) : à pointer sur le téléphone marchand avant de valider
  const mobile = await getMobileTotals(db, { storeId, from: day, to: day });
  const count = mobile.reduce((n, m) => n + m.count, 0);
  if (count > 0) checks.push({ code: "mobileTotals", status: "info", values: { count, amount: roundMoney(mobile.reduce((n, m) => n + m.total, 0)) } });
  return checks;
}

async function weeklyChecks(db: Database, storeId: number, fromDay: string, toDay: string, today: string): Promise<AuditCheck[]> {
  const from = localDayStartUtc(fromDay);
  const to = localDayEndUtc(toDay);
  const settings = await getAuditSettings(db);
  const checks: AuditCheck[] = [];

  // Fournisseurs : achats reçus et règlements de la semaine, dettes échues
  const purchases = await db
    .select({ total: schema.purchases.total })
    .from(schema.purchases)
    .where(and(eq(schema.purchases.storeId, storeId), eq(schema.purchases.status, "received"), gte(schema.purchases.createdAt, from), lte(schema.purchases.createdAt, to)));
  const debts = await db.select().from(schema.supplierDebts).where(eq(schema.supplierDebts.storeId, storeId));
  const debtIds = debts.map((d) => d.id);
  const payments = debtIds.length === 0 ? [] : await db.select({ amount: schema.supplierDebtPayments.amount }).from(schema.supplierDebtPayments).where(and(inArray(schema.supplierDebtPayments.debtId, debtIds), gte(schema.supplierDebtPayments.paidAt, from), lte(schema.supplierDebtPayments.paidAt, to)));
  checks.push({ code: "suppliersWeek", status: "info", values: { purchases: purchases.length, bought: roundMoney(purchases.reduce((n, p) => n + p.total, 0)), paid: roundMoney(payments.reduce((n, p) => n + p.amount, 0)) } });
  const overdue = debts.filter((d) => d.remainingBalance > 0 && d.dueDate && d.dueDate.slice(0, 10) < today);
  if (overdue.length > 0) checks.push({ code: "suppliersOverdue", status: "danger", values: { count: overdue.length, amount: roundMoney(overdue.reduce((n, d) => n + d.remainingBalance, 0)) } });

  // Trocs : une marque qui accumule des vides reçues sans rotation
  const park = await listGasPark(db, storeId);
  const sold = await soldByProduct(db, storeId, toDay);
  const piling = park.filter((r) => r.trocNet > 0 && r.trocNet > TROC_ACCUMULATION_RATIO * (sold.get(r.productId) ?? 0));
  if (piling.length > 0) checks.push({ code: "trocPiling", status: "warning", values: { names: piling.map((r) => `${label(r)} (${r.trocNet})`).join(", ") } });
  else checks.push({ code: "trocOk", status: "ok", values: {} });

  // Carburant : coût par bouteille livrée (dépenses dont la catégorie dit carburant / essence)
  const expenses = await db
    .select({ category: schema.expenses.category, amount: schema.expenses.amount })
    .from(schema.expenses)
    .where(and(eq(schema.expenses.storeId, storeId), gte(schema.expenses.expenseDate, fromDay), lte(schema.expenses.expenseDate, toDay)));
  const fuel = roundMoney(expenses.filter((e) => FUEL_CATEGORY.test(e.category)).reduce((n, e) => n + e.amount, 0));
  // `delivered_at` est en ISO (« 2026-01-04T… »), les bornes au format SQL : sans `datetime`, le dernier jour serait exclu.
  const deliveredAt = sql<string>`datetime(${schema.gasDeliveries.deliveredAt})`;
  const deliveries = await db
    .select({ items: schema.gasDeliveries.items })
    .from(schema.gasDeliveries)
    .where(and(eq(schema.gasDeliveries.storeId, storeId), eq(schema.gasDeliveries.status, "delivered"), gte(deliveredAt, from), lte(deliveredAt, to)));
  const delivered = deliveries.reduce((n, d) => n + (JSON.parse(d.items) as { quantity: number }[]).reduce((q, i) => q + Number(i.quantity || 0), 0), 0);
  if (fuel > 0 && delivered === 0) checks.push({ code: "fuelNoDelivery", status: "warning", values: { amount: fuel } });
  else if (fuel > 0) {
    const ratio = Math.round(fuel / delivered);
    checks.push({ code: ratio > settings.fuelMaxPerBottle ? "fuelHigh" : "fuelOk", status: ratio > settings.fuelMaxPerBottle ? "danger" : "ok", values: { ratio, max: settings.fuelMaxPerBottle, amount: fuel, bottles: delivered } });
  }

  // Coffre / banque : l'argent de la semaine a-t-il quitté le tiroir ?
  const vault = await db
    .select()
    .from(schema.gasVaultMovements)
    .where(and(eq(schema.gasVaultMovements.storeId, storeId), isNull(schema.gasVaultMovements.cancelledAt), gte(schema.gasVaultMovements.createdAt, from), lte(schema.gasVaultMovements.createdAt, to)));
  const secured = roundMoney(vault.reduce((n, v) => n + (v.kind === "deposit" ? v.amount : -v.amount), 0));
  const view = await getTwoCashView(db, { storeId, from: fromDay, to: toDay });
  checks.push(secured <= 0 && view.revenue > 0 ? { code: "vaultNone", status: "warning", values: { revenue: view.revenue } } : { code: "vaultOk", status: secured > 0 ? "ok" : "info", values: { amount: secured } });
  return checks;
}

async function monthlyChecks(db: Database, storeId: number, key: string, fromDay: string, toDay: string, today: string, permissions: PermissionSet): Promise<AuditCheck[]> {
  const ended = toDay < today;
  const checks: AuditCheck[] = [];
  const park = await listGasPark(db, storeId);
  const pv = parkValue(park);
  checks.push({ code: "parkValue", status: "info", values: pv });

  const counts = await db.select().from(schema.gasCounts).where(and(eq(schema.gasCounts.storeId, storeId), gte(schema.gasCounts.createdAt, localDayStartUtc(fromDay)), lte(schema.gasCounts.createdAt, localDayEndUtc(toDay))));
  const days = new Set(counts.map((c) => utcToLocalDay(c.createdAt))).size;
  const missing = counts.reduce((n, c) => n + c.missing, 0);
  checks.push(missing > 0 ? { code: "countsMissing", status: "danger", values: { days, count: missing, value: roundMoney(counts.reduce((n, c) => n + c.missingValue, 0)) } } : { code: "countsMonth", status: "info", values: { days } });

  const view = await getTwoCashView(db, { storeId, from: fromDay, to: toDay });
  checks.push({ code: "result", status: ended && view.netIncome < 0 ? "danger" : "info", values: { revenue: view.revenue, margin: view.grossMargin, expenses: view.expensesTotal, net: view.netIncome } });

  // Paie et couverture des charges : chiffres de salaires, donc réservés à `manage_payroll`
  if (hasPermission(permissions, "manage_payroll")) {
    const [staff, slips] = await Promise.all([
      db.select({ id: schema.gasPayrollStaff.id }).from(schema.gasPayrollStaff).where(and(eq(schema.gasPayrollStaff.storeId, storeId), eq(schema.gasPayrollStaff.active, 1))),
      db.select({ staffId: schema.gasPayrollSlips.staffId }).from(schema.gasPayrollSlips).where(and(eq(schema.gasPayrollSlips.storeId, storeId), eq(schema.gasPayrollSlips.period, key), isNull(schema.gasPayrollSlips.cancelledAt))),
    ]);
    const unpaid = staff.length - new Set(slips.map((s) => s.staffId)).size;
    checks.push(staff.length > 0 && unpaid > 0 ? { code: "payrollUnpaid", status: ended ? "danger" : "info", values: { count: unpaid, staff: staff.length } } : { code: "payrollOk", status: "ok", values: { staff: staff.length } });
    const provision = await getProvision(db, { storeId, period: key }, permissions);
    if (provision.monthly > 0) checks.push({ code: "coverage", status: ended && provision.coverage < 100 ? "warning" : "info", values: { percent: provision.coverage, margin: provision.grossMargin, monthly: provision.monthly } });
  }
  return checks;
}

export async function getAuditPeriod(db: Database, input: { storeId: number; level: AuditLevel; key: string }, permissions: PermissionSet): Promise<AuditPeriod> {
  requirePermission(permissions, "approve_actions");
  const { fromDay, toDay } = periodBounds(input.level, input.key);
  const today = todayISO();
  const checks =
    input.level === "daily"
      ? await dailyChecks(db, input.storeId, input.key, today)
      : input.level === "weekly"
        ? await weeklyChecks(db, input.storeId, fromDay, toDay, today)
        : await monthlyChecks(db, input.storeId, input.key, fromDay, toDay, today, permissions);
  const signoff = await db
    .select()
    .from(schema.gasAuditSignoffs)
    .where(and(eq(schema.gasAuditSignoffs.storeId, input.storeId), eq(schema.gasAuditSignoffs.level, input.level), eq(schema.gasAuditSignoffs.periodKey, input.key)))
    .get();
  // Une journée rouverte redevient « à valider ».
  return { level: input.level, key: input.key, from: fromDay, to: toDay, checks, flags: checks.filter((c) => c.status === "warning" || c.status === "danger").length, signoff: signoff && !signoff.reopenedAt ? signoff : null };
}

// ---------- validation ----------

/** Valider ne fige rien d'autre que « une personne l'a vu » : les chiffres se recalculent toujours. */
export async function signOffAudit(db: Database, input: { storeId: number; level: AuditLevel; key: string; note?: string; userId: number }, permissions: PermissionSet): Promise<AuditSignoff> {
  requirePermission(permissions, "approve_actions");
  assertMasterOnly("operation");
  const { toDay } = periodBounds(input.level, input.key);
  const today = todayISO();
  // Le jour se valide le soir même ; la semaine et le mois seulement une fois écoulés.
  if (input.level === "daily" ? input.key > today : toDay >= today) throw new Error(t("gas.errors.auditNotDue"));
  const period = await getAuditPeriod(db, input, permissions);
  const note = input.note?.trim() || null;
  if (period.flags > 0 && !note) throw new Error(t("gas.errors.auditNoteRequired"));
  const row = await withTransaction(async () => {
    const existing = await db
      .select({ id: schema.gasAuditSignoffs.id, reopenedAt: schema.gasAuditSignoffs.reopenedAt })
      .from(schema.gasAuditSignoffs)
      .where(and(eq(schema.gasAuditSignoffs.storeId, input.storeId), eq(schema.gasAuditSignoffs.level, input.level), eq(schema.gasAuditSignoffs.periodKey, input.key)))
      .get();
    if (existing && !existing.reopenedAt) throw new Error(t("gas.errors.auditAlreadySigned"));
    // Revalidation après réouverture : la même ligne est réécrite, le journal d'audit garde les deux passages.
    if (existing) {
      return db
        .update(schema.gasAuditSignoffs)
        .set({ flags: period.flags, note, signedBy: input.userId, signedAt: new Date().toISOString().replace("T", " ").slice(0, 19), reopenedAt: null, reopenedBy: null, reopenReason: null })
        .where(eq(schema.gasAuditSignoffs.id, existing.id))
        .returning()
        .get();
    }
    return db.insert(schema.gasAuditSignoffs).values({ storeId: input.storeId, level: input.level, periodKey: input.key, flags: period.flags, note, signedBy: input.userId }).returning().get();
  });
  await logAction(db, { userId: input.userId, action: "gas_audit_signoff", entity: "gas_audit_signoff", entityId: row.id, metadata: { level: input.level, key: input.key, flags: period.flags } });
  return row;
}

/** Rouvre une journée validée : ses dépenses redeviennent modifiables jusqu'à la prochaine validation. */
export async function reopenGasDay(db: Database, input: { storeId: number; day: string; reason: string; userId: number }, permissions: PermissionSet): Promise<void> {
  requirePermission(permissions, "reopen_closed_day");
  assertMasterOnly("operation");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reopenReasonRequired"));
  const s = schema.gasAuditSignoffs;
  const row = await db
    .update(s)
    .set({ reopenedAt: new Date().toISOString().replace("T", " ").slice(0, 19), reopenedBy: input.userId, reopenReason: reason })
    .where(and(eq(s.storeId, input.storeId), eq(s.level, "daily"), eq(s.periodKey, input.day), isNull(s.reopenedAt)))
    .returning()
    .get();
  if (!row) throw new Error(t("gas.errors.dayNotLocked"));
  await logAction(db, { userId: input.userId, action: "gas_day_reopened", entity: "gas_audit_signoff", entityId: row.id, metadata: { day: input.day, reason } });
}

// Le contrôle du jour validé verrouille les dépenses de ce jour (et de cette boutique).
registerDayLock("gas", async (db, { day, storeId }) => {
  const s = schema.gasAuditSignoffs;
  const locked = await db
    .select({ id: s.id })
    .from(s)
    .where(and(eq(s.level, "daily"), eq(s.periodKey, day), isNull(s.reopenedAt), ...(storeId != null ? [eq(s.storeId, storeId)] : [])))
    .get();
  return locked ? t("gas.errors.dayLocked", { day }) : null;
});

export interface AgendaItem {
  level: AuditLevel;
  key: string;
  from: string;
  to: string;
  state: "signed" | "todo" | "overdue";
  signoff: AuditSignoff | null;
}

/** Les contrôles à faire : 7 jours, 4 semaines, 3 mois, du plus récent au plus ancien, sans remonter avant le premier modèle de gaz. */
export async function getAuditAgenda(db: Database, input: { storeId: number; today?: string }, permissions: PermissionSet): Promise<AgendaItem[]> {
  requirePermission(permissions, "approve_actions");
  const today = input.today ?? todayISO();
  const first = await db.select({ at: schema.gasProfiles.createdAt }).from(schema.gasProfiles).orderBy(asc(schema.gasProfiles.id)).limit(1).get();
  const startDay = first ? utcToLocalDay(first.at) : today;
  const signoffs = await db.select().from(schema.gasAuditSignoffs).where(eq(schema.gasAuditSignoffs.storeId, input.storeId));
  const signed = new Map(signoffs.filter((s) => !s.reopenedAt).map((s) => [`${s.level}:${s.periodKey}`, s]));
  const items: AgendaItem[] = [];
  const add = (level: AuditLevel, key: string, fromDay: string, toDay: string) => {
    if (toDay < startDay) return;
    const signoff = signed.get(`${level}:${key}`) ?? null;
    items.push({ level, key, from: fromDay, to: toDay, state: signoff ? "signed" : toDay < today ? "overdue" : "todo", signoff });
  };
  for (let i = 0; i < 7; i++) {
    const day = addDays(today, -i);
    add("daily", day, day, day);
  }
  for (let i = 0; i < 4; i++) {
    const start = addDays(weekStart(today), -7 * i);
    // la semaine en cours n'est pas encore due : elle n'apparaît qu'une fois écoulée
    if (addDays(start, 6) >= today) continue;
    add("weekly", start, start, addDays(start, 6));
  }
  const [y, m] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  for (let i = 1; i <= 3; i++) {
    const d = new Date(y, m - 1 - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const b = monthBounds(key);
    add("monthly", key, b.fromDay, b.toDay);
  }
  return items;
}

// ---------- indicateurs ----------

export interface BrandRotation {
  brand: string;
  full: number;
  sold30: number;
  /** Jours pour écouler les pleines au rythme des 30 derniers jours ; null = rien vendu. */
  days: number | null;
  slow: boolean;
}

export interface GasKpis {
  parkBottles: number;
  parkValue: number;
  /** Couverture des charges fixes du mois en % (null sans le droit `manage_payroll`, ou sans charge ni salaire saisi). */
  coverage: number | null;
  rotation: BrandRotation[];
  month: { from: string; to: string; revenue: number; grossMargin: number; expenses: number; losses: number; net: number };
  overdueAudits: number;
  loanReminders: number;
  alertsActive: number;
}

export async function getGasKpis(db: Database, input: { storeId: number }, permissions: PermissionSet): Promise<GasKpis> {
  requirePermission(permissions, "approve_actions");
  const today = todayISO();
  const settings = await getAuditSettings(db);
  const park = await listGasPark(db, input.storeId);
  const pv = parkValue(park);
  const sold = await soldByProduct(db, input.storeId, today);
  const byBrand = new Map<string, BrandRotation>();
  for (const r of park) {
    const brand = r.brand || r.name;
    const entry = byBrand.get(brand) ?? { brand, full: 0, sold30: 0, days: null, slow: false };
    entry.full += r.full;
    entry.sold30 += sold.get(r.productId) ?? 0;
    byBrand.set(brand, entry);
  }
  const rotation = [...byBrand.values()].map((e) => {
    const days = e.sold30 > 0 ? Math.round((e.full / (e.sold30 / SALES_WINDOW_DAYS)) * 10) / 10 : null;
    return { ...e, days, slow: e.full > 0 && (days === null || days > settings.slowStockDays) };
  });
  const period = today.slice(0, 7);
  const b = monthBounds(period);
  const view = await getTwoCashView(db, { storeId: input.storeId, from: b.fromDay, to: today });
  // Sans charge fixe ni salaire saisi, « couvert à 0 % » serait trompeur : pas d'indicateur.
  const provision = hasPermission(permissions, "manage_payroll") ? await getProvision(db, { storeId: input.storeId, period }, permissions) : null;
  const coverage = provision && provision.monthly > 0 ? provision.coverage : null;
  const agenda = await getAuditAgenda(db, { storeId: input.storeId, today }, permissions);
  const overdueAudits = agenda.filter((a) => a.state === "overdue").length;
  const loanReminders = (await listLoanReminders(db, {}, permissions)).filter((l) => l.state === "due").length;
  return {
    parkBottles: pv.bottles,
    parkValue: pv.value,
    coverage,
    rotation,
    month: { from: b.fromDay, to: today, revenue: view.revenue, grossMargin: view.grossMargin, expenses: view.expensesTotal, losses: view.lossesTotal, net: view.netIncome },
    overdueAudits,
    loanReminders,
    alertsActive: overdueAudits + loanReminders,
  };
}

// ---------- relance des bouteilles prêtées ----------

export interface LoanReminderRow {
  customerId: number;
  customerName: string;
  phone: string | null;
  productId: number;
  productName: string;
  bottles: number;
  since: string;
  ageHours: number;
  /** pending : pas encore l'heure ; due : à relancer ; snoozed : relance faite, en veille. */
  state: "pending" | "due" | "snoozed";
  lastNote: string | null;
  lastHandledAt: string | null;
}

export async function listLoanReminders(db: Database, input: { now?: Date }, permissions: PermissionSet): Promise<LoanReminderRow[]> {
  requirePermission(permissions, "approve_actions");
  const now = (input.now ?? new Date()).getTime();
  const { loanReminderHours } = await getAuditSettings(db);
  const loans = await listCustomerLoans(db);
  if (loans.length === 0) return [];
  const [handled, customers] = await Promise.all([
    db.select().from(schema.gasLoanReminders).orderBy(desc(schema.gasLoanReminders.id)),
    db.select({ id: schema.customers.id, phone: schema.customers.phone }).from(schema.customers),
  ]);
  const phone = new Map(customers.map((c) => [c.id, c.phone]));
  const rows = loans.map<LoanReminderRow>((loan) => {
    const ageHours = Math.max(0, (now - parseUtc(loan.since)) / 3600000);
    const last = handled.find((h) => h.customerId === loan.customerId && h.productId === loan.productId && parseUtc(h.handledAt) >= parseUtc(loan.since));
    const snoozed = last ? now < parseUtc(last.handledAt) + loanReminderHours * 3600000 : false;
    const state = ageHours < loanReminderHours ? "pending" : snoozed ? "snoozed" : "due";
    return { ...loan, phone: phone.get(loan.customerId) ?? null, ageHours: Math.floor(ageHours), state, lastNote: last?.note ?? null, lastHandledAt: last?.handledAt ?? null };
  });
  const rank = { due: 0, snoozed: 1, pending: 2 } as const;
  return rows.sort((a, b) => rank[a.state] - rank[b.state] || a.since.localeCompare(b.since));
}

export async function markLoanReminderDone(db: Database, input: { customerId: number; productId: number; note?: string; userId: number }, permissions: PermissionSet): Promise<void> {
  requirePermission(permissions, "approve_actions");
  assertMasterOnly("operation");
  const id = await withTransaction(async () => {
    if ((await getCustomerLoan(db, input.customerId, input.productId)) <= 0) throw new Error(t("gas.errors.loanNone"));
    const row = await db
      .insert(schema.gasLoanReminders)
      .values({ customerId: input.customerId, productId: input.productId, note: input.note?.trim() || null, handledBy: input.userId })
      .returning()
      .get();
    return row.id;
  });
  await logAction(db, { userId: input.userId, action: "gas_loan_reminder", entity: "gas_loan_reminder", entityId: id, metadata: { customerId: input.customerId, productId: input.productId } });
}

/**
 * Met en file UNE alerte par prêt arrivé à l'échéance (clé = client, modèle, date du plus ancien prêt) : la file d'alertes
 * du propriétaire (URL / WhatsApp) existe déjà. Sur le Maître ou en mode Solo seulement (le prêt n'est pas répliqué).
 */
export async function collectLoanReminderAlerts(db: Database, options: { minSeverity: AlertSeverity; businessName?: string | null; now?: Date }): Promise<number> {
  const severity: AlertSeverity = "warning";
  if (!isAlertSeverity(options.minSeverity) || !meetsSeverity(severity, options.minSeverity)) return 0;
  const { loanReminderHours } = await getAuditSettings(db);
  const now = (options.now ?? new Date()).getTime();
  let queued = 0;
  for (const loan of await listCustomerLoans(db)) {
    const ageHours = (now - parseUtc(loan.since)) / 3600000;
    if (ageHours < loanReminderHours) continue;
    const text = t("alerts.event.gasLoanOverdue", { customer: loan.customerName, count: loan.bottles, product: loan.productName, hours: Math.floor(ageHours) });
    const name = options.businessName?.trim();
    if (await enqueueAlert(db, { key: `gasloan:${loan.customerId}:${loan.productId}:${loan.since}`, severity, text: name ? `[${name}] ${text}` : text })) queued++;
  }
  return queued;
}

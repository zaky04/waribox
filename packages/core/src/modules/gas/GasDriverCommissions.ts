import { assertExpenseDayOpen } from "../../services/ExpensesService";
import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray, isNull, lte } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { registerAccruedCharges } from "../../services/accruedChargeExtensions";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { insertExpenseInTransaction } from "../../services/ExpensesService";
import { registerExpenseLock } from "../../services/expenseLocks";
import { registerRefundExtension } from "../../services/saleExtensions";
import { emitSyncEvent } from "../../sync/syncEvents";

// Commissions des livreurs : barème par livreur (montant par bouteille livrée + % des frais de livraison), écrites
// dans un grand livre à chaque livraison validée (taux figé), reprises au prorata des bouteilles remboursées. Une
// commission est une charge quand elle est GAGNÉE et une dette (422) tant qu'elle n'est pas versée ; le versement est
// une dépense « Salaires » comme celui du salon.

export const GAS_COMMISSION_MODULE_ID = "gaz-commission";
export const GAS_COMMISSION_EXPENSE_CATEGORY = "Salaires";
export type DriverPayoutMethod = "cash" | "mobile_money" | "card";

export type DriverRate = typeof schema.gasDriverRates.$inferSelect;

export async function getDriverRate(db: Database, driverId: number): Promise<{ perBottle: number; feePercent: number }> {
  const row = await db.select().from(schema.gasDriverRates).where(eq(schema.gasDriverRates.driverId, driverId)).get();
  return { perBottle: row?.perBottle ?? 0, feePercent: row?.feePercent ?? 0 };
}

export async function saveDriverRate(
  db: Database,
  input: { driverId: number; perBottle: number; feePercent: number; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  if (!Number.isFinite(input.perBottle) || input.perBottle < 0 || !Number.isFinite(input.feePercent) || input.feePercent < 0 || input.feePercent > 100) {
    throw new Error(t("gas.errors.rateInvalid"));
  }
  const user = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, input.driverId)).get();
  if (!user) throw new Error(t("gas.errors.driverNotFound"));
  await db
    .insert(schema.gasDriverRates)
    .values({ driverId: input.driverId, perBottle: input.perBottle, feePercent: input.feePercent })
    .onConflictDoUpdate({ target: schema.gasDriverRates.driverId, set: { perBottle: input.perBottle, feePercent: input.feePercent } })
    .run();
  await logAction(db, { userId: input.userId, action: "gas_driver_rate", entity: "user", entityId: input.driverId, metadata: { perBottle: input.perBottle, feePercent: input.feePercent } });
}

/** Écrit la commission d'une livraison validée (à appeler DANS la transaction de la vente). Rien si le barème est nul. */
export async function recordDeliveryCommission(
  db: Database,
  input: { storeId: number; driverId: number; deliveryId: number; saleId: number; bottles: number; deliveryFee: number },
): Promise<void> {
  const rate = await getDriverRate(db, input.driverId);
  const bottleCommission = roundMoney(rate.perBottle * input.bottles);
  const feeCommission = roundMoney((input.deliveryFee * rate.feePercent) / 100);
  const commission = roundMoney(bottleCommission + feeCommission);
  if (commission <= 0) return;
  await db.insert(schema.gasDriverCommissionEntries).values({
    storeId: input.storeId,
    driverId: input.driverId,
    deliveryId: input.deliveryId,
    saleId: input.saleId,
    bottles: input.bottles,
    bottleCommission,
    feeCommission,
    commission,
  });
}

// Remboursement : la part « bouteilles » est reprise au prorata (le dernier absorbe les arrondis). La part des frais de
// livraison n'est pas reprise (limite connue : les frais ne se remboursent pas par ligne).
registerRefundExtension(GAS_COMMISSION_MODULE_ID, async ({ db, refundId, saleId }) => {
  const entries = await db.select().from(schema.gasDriverCommissionEntries).where(eq(schema.gasDriverCommissionEntries.saleId, saleId));
  const earned = entries.find((e) => e.refundId == null);
  if (!earned) return;
  const refunds = await db.select({ id: schema.refunds.id }).from(schema.refunds).where(eq(schema.refunds.saleId, saleId));
  const refundedRows = refunds.length
    ? await db.select({ quantity: schema.refundItems.quantity }).from(schema.refundItems).where(inArray(schema.refundItems.refundId, refunds.map((r) => r.id)))
    : [];
  const ratio = Math.min(1, refundedRows.reduce((n, r) => n + r.quantity, 0) / earned.bottles);
  const reversals = entries.filter((e) => e.refundId != null);
  const bottles = Math.round(earned.bottles * ratio) + reversals.reduce((n, e) => n + e.bottles, 0);
  const amount = roundMoney(earned.bottleCommission * ratio + reversals.reduce((n, e) => n + e.bottleCommission, 0));
  if (bottles <= 0 && amount <= 0) return;
  await db.insert(schema.gasDriverCommissionEntries).values({
    storeId: earned.storeId,
    driverId: earned.driverId,
    deliveryId: earned.deliveryId,
    saleId,
    refundId,
    bottles: -Math.max(0, bottles),
    bottleCommission: -amount,
    feeCommission: 0,
    commission: -amount,
  });
});

export interface DriverCommissionRow {
  driverId: number;
  driverName: string;
  perBottle: number;
  feePercent: number;
  earned: number;
  paid: number;
  /** Reste dû (négatif = trop versé). */
  due: number;
}

async function dueFor(db: Database, storeId: number, driverId: number): Promise<{ earned: number; paid: number }> {
  const entries = await db
    .select({ commission: schema.gasDriverCommissionEntries.commission })
    .from(schema.gasDriverCommissionEntries)
    .where(and(eq(schema.gasDriverCommissionEntries.storeId, storeId), eq(schema.gasDriverCommissionEntries.driverId, driverId)));
  const payouts = await db
    .select({ amount: schema.gasDriverCommissionPayouts.amount })
    .from(schema.gasDriverCommissionPayouts)
    .where(and(eq(schema.gasDriverCommissionPayouts.storeId, storeId), eq(schema.gasDriverCommissionPayouts.driverId, driverId), isNull(schema.gasDriverCommissionPayouts.cancelledAt)));
  return { earned: roundMoney(entries.reduce((n, e) => n + e.commission, 0)), paid: roundMoney(payouts.reduce((n, p) => n + p.amount, 0)) };
}

/** Une ligne par livreur ayant un barème ou une commission : gagné, versé, reste dû. */
export async function listDriverCommissions(db: Database, storeId: number, actingPermissions: PermissionSet): Promise<DriverCommissionRow[]> {
  requirePermission(actingPermissions, "manage_expenses");
  const [rates, entryDrivers, users] = await Promise.all([
    db.select().from(schema.gasDriverRates),
    db.selectDistinct({ driverId: schema.gasDriverCommissionEntries.driverId }).from(schema.gasDriverCommissionEntries).where(eq(schema.gasDriverCommissionEntries.storeId, storeId)),
    db.select({ id: schema.users.id, name: schema.users.fullName }).from(schema.users),
  ]);
  const ids = new Set([...rates.map((r) => r.driverId), ...entryDrivers.map((e) => e.driverId)]);
  const rows: DriverCommissionRow[] = [];
  for (const driverId of ids) {
    const rate = rates.find((r) => r.driverId === driverId);
    const { earned, paid } = await dueFor(db, storeId, driverId);
    rows.push({ driverId, driverName: users.find((u) => u.id === driverId)?.name ?? "", perBottle: rate?.perBottle ?? 0, feePercent: rate?.feePercent ?? 0, earned, paid, due: roundMoney(earned - paid) });
  }
  return rows.sort((a, b) => a.driverName.localeCompare(b.driverName));
}

export type DriverCommissionPayout = typeof schema.gasDriverCommissionPayouts.$inferSelect;

export async function listDriverPayouts(db: Database, storeId: number, actingPermissions: PermissionSet): Promise<DriverCommissionPayout[]> {
  requirePermission(actingPermissions, "manage_expenses");
  return db.select().from(schema.gasDriverCommissionPayouts).where(eq(schema.gasDriverCommissionPayouts.storeId, storeId)).orderBy(desc(schema.gasDriverCommissionPayouts.id)).limit(20);
}

export interface PayDriverInput {
  driverId: number;
  storeId: number;
  amount: number;
  method: DriverPayoutMethod;
  userId: number;
  approval?: ApprovalInput;
}

/** Verse tout ou partie du dû : une dépense (trésorerie, tiroir si espèces) et la ligne de versement, ensemble. */
export async function payDriverCommission(db: Database, input: PayDriverInput, actingPermissions: PermissionSet): Promise<DriverCommissionPayout> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  assertValidAmount(input.amount);
  // Hors transaction : un PIN refusé doit laisser son compteur d'essais.
  const approvedBy = await requireApproval(db, { kind: "expense", amount: input.amount, userId: input.userId, actingPermissions, approval: input.approval });
  const { payout, event } = await withTransaction(async () => {
    const driver = await db.select({ name: schema.users.fullName }).from(schema.users).where(eq(schema.users.id, input.driverId)).get();
    if (!driver) throw new Error(t("gas.errors.driverNotFound"));
    const { earned, paid } = await dueFor(db, input.storeId, input.driverId);
    const due = roundMoney(earned - paid);
    if (input.amount > due + 1e-9) throw new Error(t("gas.errors.payTooMuch", { due }));
    const { expense, event } = await insertExpenseInTransaction(
      db,
      {
        category: GAS_COMMISSION_EXPENSE_CATEGORY,
        amount: input.amount,
        expenseDate: todayISO(),
        note: t("gas.commissions.expenseNote", { name: driver.name }),
        paymentMethod: input.method,
        userId: input.userId,
        storeId: input.storeId,
      },
      approvedBy,
    );
    const payout = await db
      .insert(schema.gasDriverCommissionPayouts)
      .values({ storeId: input.storeId, driverId: input.driverId, amount: input.amount, method: input.method, expenseId: expense.id, createdBy: input.userId })
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "pay_gas_driver_commission", entity: "gas_driver_commission_payout", entityId: payout.id, metadata: { driverId: input.driverId, amount: input.amount, method: input.method, approvedBy } });
    return { payout, event };
  });
  emitSyncEvent(event);
  return payout;
}

/** Annule un versement saisi par erreur : la dépense est supprimée, la ligne reste avec son motif. */
export async function cancelDriverPayout(
  db: Database,
  input: { payoutId: number; reason: string; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "delete_expenses");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reasonRequired"));
  const find = () => db.select().from(schema.gasDriverCommissionPayouts).where(eq(schema.gasDriverCommissionPayouts.id, input.payoutId)).get();
  const before = await find();
  if (!before) throw new Error(t("gas.errors.payoutNotFound"));
  const approvedBy = await requireApproval(db, { kind: "expense", amount: before.amount, userId: input.userId, actingPermissions, approval: input.approval });
  await withTransaction(async () => {
    const payout = await find();
    if (!payout || payout.cancelledAt) throw new Error(t("gas.errors.payoutNotFound"));
    await db.delete(schema.payments).where(and(eq(schema.payments.referenceType, "expense"), eq(schema.payments.referenceId, payout.expenseId)));
    await assertExpenseDayOpen(db, payout.expenseId);
    await db.delete(schema.expenses).where(eq(schema.expenses.id, payout.expenseId));
    await db
      .update(schema.gasDriverCommissionPayouts)
      .set({ cancelledAt: new Date().toISOString().replace("T", " ").slice(0, 19), cancelReason: reason, cancelledBy: input.userId })
      .where(eq(schema.gasDriverCommissionPayouts.id, payout.id));
    await logAction(db, { userId: input.userId, action: "cancel_gas_driver_commission", entity: "gas_driver_commission_payout", entityId: payout.id, metadata: { amount: payout.amount, reason, approvedBy } });
  });
}

registerExpenseLock(GAS_COMMISSION_MODULE_ID, async (db, expenseId) => {
  const payout = await db
    .select({ id: schema.gasDriverCommissionPayouts.id })
    .from(schema.gasDriverCommissionPayouts)
    .where(and(eq(schema.gasDriverCommissionPayouts.expenseId, expenseId), isNull(schema.gasDriverCommissionPayouts.cancelledAt)))
    .get();
  return payout ? t("gas.errors.expenseLocked") : null;
});

registerAccruedCharges(GAS_COMMISSION_MODULE_ID, {
  charges: async ({ db, utcFrom, utcTo, storeId }) => {
    const rows = await db
      .select({ id: schema.gasDriverCommissionEntries.id, at: schema.gasDriverCommissionEntries.createdAt, amount: schema.gasDriverCommissionEntries.commission, storeId: schema.gasDriverCommissionEntries.storeId, driver: schema.users.fullName })
      .from(schema.gasDriverCommissionEntries)
      .innerJoin(schema.users, eq(schema.users.id, schema.gasDriverCommissionEntries.driverId))
      .orderBy(asc(schema.gasDriverCommissionEntries.id));
    return rows
      .filter((r) => r.at >= utcFrom && r.at <= utcTo && (!storeId || r.storeId === storeId))
      .map((r) => ({ piece: `GCO-${r.id}`, at: r.at, amount: r.amount, label: r.driver, category: GAS_COMMISSION_EXPENSE_CATEGORY }));
  },
  settlingExpenseIds: async (db) => (await db.select({ id: schema.gasDriverCommissionPayouts.expenseId }).from(schema.gasDriverCommissionPayouts)).map((p) => p.id),
  payableAccount: () => ({ code: "422", label: t("gas.commissions.payableAccount") }),
});

registerBalanceLiability(GAS_COMMISSION_MODULE_ID, async ({ db, utcTo }) => {
  const entries = await db
    .select({ commission: schema.gasDriverCommissionEntries.commission })
    .from(schema.gasDriverCommissionEntries)
    .where(lte(schema.gasDriverCommissionEntries.createdAt, utcTo));
  const payouts = await db
    .select({ amount: schema.gasDriverCommissionPayouts.amount })
    .from(schema.gasDriverCommissionPayouts)
    .where(and(lte(schema.gasDriverCommissionPayouts.createdAt, utcTo), isNull(schema.gasDriverCommissionPayouts.cancelledAt)));
  const due = roundMoney(entries.reduce((n, e) => n + e.commission, 0) - payouts.reduce((n, p) => n + p.amount, 0));
  return Math.abs(due) > 0.005 ? { label: t("gas.commissions.balance"), amount: due } : null;
});

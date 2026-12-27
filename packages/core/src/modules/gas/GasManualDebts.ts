import { schema, withTransaction, type Database } from "@gestion-boutique/database";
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
import { insertExpenseInTransaction, reverseExpenseInTransaction } from "../../services/ExpensesService";
import { registerExpenseLock } from "../../services/expenseLocks";
import type { MobileChannel } from "../../services/paymentChannels";
import { emitSyncEvent } from "../../sync/syncEvents";

// Dettes saisies à la main (loyer dû, salaire dû, facture d'électricité…). La charge est comptée à la saisie, la dette
// reste au bilan jusqu'au paiement ; chaque paiement est une dépense qui la solde (comptée une seule fois). Une annulation
// ne supprime rien : reprise de la charge datée du jour, motif gardé.

export type ManualDebtMethod = "cash" | "mobile_money" | "card";
export type ManualDebt = typeof schema.gasManualDebts.$inferSelect;
export type ManualDebtPayment = typeof schema.gasManualDebtPayments.$inferSelect;

const now = () => new Date().toISOString().replace("T", " ").slice(0, 19);

async function paidOn(db: Database, debtId: number): Promise<number> {
  const rows = await db
    .select({ amount: schema.gasManualDebtPayments.amount })
    .from(schema.gasManualDebtPayments)
    .where(and(eq(schema.gasManualDebtPayments.debtId, debtId), isNull(schema.gasManualDebtPayments.cancelledAt)));
  return roundMoney(rows.reduce((n, r) => n + r.amount, 0));
}

export async function createManualDebt(
  db: Database,
  input: { storeId: number; party: string; motive: string; category: string; amount: number; dueDate?: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<ManualDebt> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  assertValidAmount(input.amount);
  if (!input.party.trim() || !input.motive.trim()) throw new Error(t("gas.errors.debtIncomplete"));
  const debt = await db
    .insert(schema.gasManualDebts)
    .values({ storeId: input.storeId, party: input.party.trim(), motive: input.motive.trim(), category: input.category, amount: roundMoney(input.amount), dueDate: input.dueDate || null, createdBy: input.userId })
    .returning()
    .get();
  await logAction(db, { userId: input.userId, action: "gas_debt_create", entity: "gas_manual_debt", entityId: debt.id, metadata: { amount: debt.amount, category: debt.category } });
  return debt;
}

export interface ManualDebtRow extends ManualDebt {
  paid: number;
  due: number;
  overdue: boolean;
  payments: ManualDebtPayment[];
}

export async function listManualDebts(db: Database, storeId: number, actingPermissions: PermissionSet): Promise<ManualDebtRow[]> {
  requirePermission(actingPermissions, "manage_expenses");
  const debts = await db.select().from(schema.gasManualDebts).where(eq(schema.gasManualDebts.storeId, storeId)).orderBy(desc(schema.gasManualDebts.id));
  const payments = await db.select().from(schema.gasManualDebtPayments).orderBy(asc(schema.gasManualDebtPayments.id));
  return debts.map((d) => {
    const mine = payments.filter((p) => p.debtId === d.id);
    const paid = roundMoney(mine.filter((p) => !p.cancelledAt).reduce((n, p) => n + p.amount, 0));
    const due = d.cancelledAt ? 0 : roundMoney(d.amount - paid);
    return { ...d, paid, due, overdue: due > 0 && !!d.dueDate && d.dueDate < todayISO(), payments: mine };
  });
}

export async function payManualDebt(
  db: Database,
  input: { debtId: number; amount: number; method: ManualDebtMethod; mobile?: MobileChannel; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  assertValidAmount(input.amount);
  const approvedBy = await requireApproval(db, { kind: "expense", amount: input.amount, userId: input.userId, actingPermissions, approval: input.approval });
  const event = await withTransaction(async () => {
    const debt = await db.select().from(schema.gasManualDebts).where(eq(schema.gasManualDebts.id, input.debtId)).get();
    if (!debt || debt.cancelledAt) throw new Error(t("gas.errors.debtNotFound"));
    const due = roundMoney(debt.amount - (await paidOn(db, debt.id)));
    if (input.amount > due + 1e-9) throw new Error(t("gas.errors.payTooMuch", { due }));
    const { expense, event } = await insertExpenseInTransaction(
      db,
      {
        category: debt.category,
        amount: input.amount,
        expenseDate: todayISO(),
        note: `${debt.party} — ${debt.motive}`,
        paymentMethod: input.method,
        mobile: input.mobile,
        userId: input.userId,
        storeId: debt.storeId,
      },
      approvedBy,
    );
    await db.insert(schema.gasManualDebtPayments).values({ debtId: debt.id, amount: input.amount, method: input.method, expenseId: expense.id, createdBy: input.userId }).run();
    await logAction(db, { userId: input.userId, action: "gas_debt_pay", entity: "gas_manual_debt", entityId: debt.id, metadata: { amount: input.amount, method: input.method } });
    return event;
  });
  emitSyncEvent(event);
}

export async function cancelManualDebtPayment(db: Database, input: { paymentId: number; reason: string; userId: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "delete_expenses");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reasonRequired"));
  await withTransaction(async () => {
    const payment = await db.select().from(schema.gasManualDebtPayments).where(eq(schema.gasManualDebtPayments.id, input.paymentId)).get();
    if (!payment || payment.cancelledAt) throw new Error(t("gas.errors.payoutNotFound"));
    await reverseExpenseInTransaction(db, payment.expenseId, { reason, userId: input.userId });
    await db.update(schema.gasManualDebtPayments).set({ cancelledAt: now(), cancelReason: reason }).where(eq(schema.gasManualDebtPayments.id, payment.id)).run();
    await logAction(db, { userId: input.userId, action: "gas_debt_pay_cancel", entity: "gas_manual_debt", entityId: payment.debtId, metadata: { amount: payment.amount, reason } });
  });
}

export async function cancelManualDebt(db: Database, input: { debtId: number; reason: string; userId: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "delete_expenses");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reasonRequired"));
  await withTransaction(async () => {
    const debt = await db.select().from(schema.gasManualDebts).where(eq(schema.gasManualDebts.id, input.debtId)).get();
    if (!debt || debt.cancelledAt) throw new Error(t("gas.errors.debtNotFound"));
    if ((await paidOn(db, debt.id)) > 0) throw new Error(t("gas.errors.debtHasPayments"));
    await db.update(schema.gasManualDebts).set({ cancelledAt: now(), cancelReason: reason }).where(eq(schema.gasManualDebts.id, debt.id)).run();
    await logAction(db, { userId: input.userId, action: "gas_debt_cancel", entity: "gas_manual_debt", entityId: debt.id, metadata: { amount: debt.amount, reason } });
  });
}

registerExpenseLock("gaz-debt", async (db, expenseId) => {
  const payment = await db
    .select({ id: schema.gasManualDebtPayments.id })
    .from(schema.gasManualDebtPayments)
    .where(and(eq(schema.gasManualDebtPayments.expenseId, expenseId), isNull(schema.gasManualDebtPayments.cancelledAt)))
    .get();
  return payment ? t("gas.errors.expenseLocked") : null;
});

registerAccruedCharges("gaz-debt", {
  charges: async ({ db, utcFrom, utcTo, storeId }) => {
    const rows = await db.select().from(schema.gasManualDebts);
    const inPeriod = (at: string) => at >= utcFrom && at <= utcTo;
    return rows
      .filter((d) => !storeId || d.storeId === storeId)
      .flatMap((d) => {
        const charge = { piece: `DET-${d.id}`, at: d.createdAt, amount: d.amount, label: `${d.party} — ${d.motive}`, category: d.category };
        const reversal = d.cancelledAt ? [{ ...charge, piece: `DET-${d.id}-A`, at: d.cancelledAt, amount: -d.amount }] : [];
        return [charge, ...reversal].filter((c) => inPeriod(c.at));
      });
  },
  settlingExpenseIds: async (db) => (await db.select({ id: schema.gasManualDebtPayments.expenseId }).from(schema.gasManualDebtPayments)).map((p) => p.id),
  payableAccount: () => ({ code: "408", label: t("gas.debts.payableAccount") }),
});

registerBalanceLiability("gaz-debt", async ({ db, utcTo }) => {
  const debts = await db.select().from(schema.gasManualDebts).where(lte(schema.gasManualDebts.createdAt, utcTo));
  const open = debts.filter((d) => !d.cancelledAt || d.cancelledAt > utcTo);
  if (open.length === 0) return null;
  const payments = await db
    .select()
    .from(schema.gasManualDebtPayments)
    .where(and(inArray(schema.gasManualDebtPayments.debtId, open.map((d) => d.id)), lte(schema.gasManualDebtPayments.createdAt, utcTo)));
  const paid = payments.filter((p) => !p.cancelledAt || p.cancelledAt > utcTo).reduce((n, p) => n + p.amount, 0);
  const due = roundMoney(open.reduce((n, d) => n + d.amount, 0) - paid);
  return Math.abs(due) > 0.005 ? { label: t("gas.debts.balance"), amount: due } : null;
});

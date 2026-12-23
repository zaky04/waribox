import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { registerAccruedCharges } from "../../services/accruedChargeExtensions";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { registerExpenseLock } from "../../services/expenseLocks";
import { insertExpenseInTransaction } from "../../services/ExpensesService";
import { emitSyncEvent } from "../../sync/syncEvents";
import { GROSSISTE_MODULE_ID, listReps, type GrossisteRep } from "./GrossisteClients";

// Commissions des commerciaux : toujours RECALCULÉES depuis les ventes, les encaissements et les retours (taux et règle
// figés sur la vente), jamais tenues dans un solde. Base hors taxe. Règle « sale » : gagnée à la vente, reprise au
// retour. Règle « collected » : gagnée quand le client paie, reprise quand on lui rend de l'argent.

const CATEGORY = "Salaires";

export interface RepCommissionEvent {
  repId: number;
  storeId: number;
  saleId: number;
  saleNumber: string;
  at: string;
  kind: "sale" | "payment" | "repayment" | "refund";
  /** Référence unique dans son type. */
  ref: number;
  base: number;
  commission: number;
}

export async function getCommissionEvents(db: Database, filter: { repId?: number; storeId?: number } = {}): Promise<RepCommissionEvent[]> {
  const conditions = [isNotNull(schema.grossisteSales.repId)];
  if (filter.repId != null) conditions.push(eq(schema.grossisteSales.repId, filter.repId));
  if (filter.storeId != null) conditions.push(eq(schema.grossisteSales.storeId, filter.storeId));
  const rows = await db
    .select({ link: schema.grossisteSales, sale: schema.sales })
    .from(schema.grossisteSales)
    .innerJoin(schema.sales, eq(schema.sales.id, schema.grossisteSales.saleId))
    .where(and(...conditions))
    .orderBy(asc(schema.grossisteSales.id));
  const saleIds = rows.map((r) => r.sale.id);
  const refunds = await inChunks(saleIds, (ids) => db.select().from(schema.refunds).where(inArray(schema.refunds.saleId, ids)));
  const payments = await inChunks(saleIds, (ids) =>
    db.select().from(schema.payments).where(and(eq(schema.payments.referenceType, "sale"), inArray(schema.payments.referenceId, ids))),
  );
  const refundPayments = await inChunks(refunds.map((r) => r.id), (ids) =>
    db.select().from(schema.payments).where(and(eq(schema.payments.referenceType, "refund"), inArray(schema.payments.referenceId, ids))),
  );
  const credits = await inChunks(saleIds, (ids) => db.select().from(schema.customerCredits).where(inArray(schema.customerCredits.saleId, ids)));
  const repayments = await inChunks(credits.map((c) => c.id), (ids) => db.select().from(schema.creditRepayments).where(inArray(schema.creditRepayments.creditId, ids)));

  const events: RepCommissionEvent[] = [];
  for (const { link, sale } of rows) {
    const taxFree = sale.total > 0 ? (sale.total - sale.taxTotal) / sale.total : 0;
    const push = (kind: RepCommissionEvent["kind"], ref: number, at: string, base: number) =>
      events.push({
        repId: link.repId!,
        storeId: link.storeId,
        saleId: sale.id,
        saleNumber: sale.number,
        at,
        kind,
        ref,
        base: roundMoney(base),
        commission: roundMoney((base * link.commissionPercent) / 100),
      });
    const saleRefunds = refunds.filter((r) => r.saleId === sale.id);
    if (link.commissionBasis === "sale") {
      push("sale", sale.id, sale.createdAt, sale.total - sale.taxTotal);
      for (const r of saleRefunds) push("refund", r.id, r.createdAt, -(r.total - r.taxTotal));
      continue;
    }
    for (const p of payments.filter((x) => x.referenceId === sale.id)) push("payment", p.id, p.createdAt, p.amount * taxFree);
    const creditIds = new Set(credits.filter((c) => c.saleId === sale.id).map((c) => c.id));
    for (const p of repayments.filter((x) => creditIds.has(x.creditId))) push("repayment", p.id, p.paidAt, p.amount * taxFree);
    const refundIds = new Set(saleRefunds.map((r) => r.id));
    for (const p of refundPayments.filter((x) => refundIds.has(x.referenceId))) push("refund", p.referenceId, p.createdAt, -p.amount * taxFree);
  }
  return events.sort((a, b) => a.at.localeCompare(b.at));
}

export type RepPayout = typeof schema.grossisteCommissionPayouts.$inferSelect;

async function livePayouts(db: Database, repId?: number) {
  const conditions = [isNull(schema.grossisteCommissionPayouts.cancelledAt)];
  if (repId != null) conditions.push(eq(schema.grossisteCommissionPayouts.repId, repId));
  return db.select().from(schema.grossisteCommissionPayouts).where(and(...conditions));
}

// Ce qui reste dû : tout ce qui est acquis moins tout ce qui a été versé.
async function dueAmount(db: Database, repId: number): Promise<number> {
  const earned = (await getCommissionEvents(db, { repId })).reduce((sum, e) => sum + e.commission, 0);
  const paid = (await livePayouts(db, repId)).reduce((sum, p) => sum + p.amount, 0);
  return roundMoney(earned - paid);
}

export interface RepSummary {
  rep: GrossisteRep;
  base: number;
  earned: number;
  /** Reste dû à ce jour (négatif = trop versé). */
  due: number;
}

export async function listRepCommissions(
  db: Database,
  input: { storeId: number; from: string; to: string },
  actingPermissions: PermissionSet,
): Promise<RepSummary[]> {
  requirePermission(actingPermissions, "manage_expenses");
  const from = localDayStartUtc(input.from);
  const to = localDayEndUtc(input.to);
  const summaries: RepSummary[] = [];
  for (const rep of await listReps(db, input.storeId, true)) {
    const inPeriod = (await getCommissionEvents(db, { repId: rep.id })).filter((e) => e.at >= from && e.at <= to);
    const summary = {
      rep,
      base: roundMoney(inPeriod.reduce((sum, e) => sum + e.base, 0)),
      earned: roundMoney(inPeriod.reduce((sum, e) => sum + e.commission, 0)),
      due: await dueAmount(db, rep.id),
    };
    if (rep.isActive || summary.earned !== 0 || summary.due !== 0) summaries.push(summary);
  }
  return summaries;
}

export async function getRepStatement(db: Database, input: { repId: number; from: string; to: string }, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_expenses");
  const from = localDayStartUtc(input.from);
  const to = localDayEndUtc(input.to);
  const lines = (await getCommissionEvents(db, { repId: input.repId })).filter((e) => e.at >= from && e.at <= to);
  const payouts = await db
    .select()
    .from(schema.grossisteCommissionPayouts)
    .where(eq(schema.grossisteCommissionPayouts.repId, input.repId))
    .orderBy(asc(schema.grossisteCommissionPayouts.id));
  return { lines, due: await dueAmount(db, input.repId), payouts: payouts.reverse().slice(0, 20) };
}

export async function payRepCommission(
  db: Database,
  input: { repId: number; amount: number; method: "cash" | "mobile_money" | "card"; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
): Promise<RepPayout> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  assertValidAmount(input.amount);
  // Hors transaction : un PIN refusé doit laisser son compteur d'essais.
  const approvedBy = await requireApproval(db, { kind: "expense", amount: input.amount, userId: input.userId, actingPermissions, approval: input.approval });
  const { payout, event } = await withTransaction(async () => {
    const rep = await db.select().from(schema.grossisteReps).where(eq(schema.grossisteReps.id, input.repId)).get();
    if (!rep) throw new Error(t("grossiste.errors.repNotFound"));
    const due = await dueAmount(db, rep.id);
    if (input.amount > due + 1e-9) throw new Error(t("grossiste.errors.payTooMuch", { due }));
    const { expense, event } = await insertExpenseInTransaction(
      db,
      {
        category: CATEGORY,
        amount: input.amount,
        expenseDate: todayISO(),
        note: t("grossiste.commissions.expenseNote", { name: rep.name }),
        paymentMethod: input.method,
        userId: input.userId,
        storeId: rep.storeId,
      },
      approvedBy,
    );
    const payout = await db
      .insert(schema.grossisteCommissionPayouts)
      .values({ storeId: rep.storeId, repId: rep.id, amount: input.amount, method: input.method, expenseId: expense.id, createdBy: input.userId })
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "grossiste_pay_commission", entity: "grossiste_commission_payout", entityId: payout.id, metadata: { repId: rep.id, amount: input.amount, approvedBy } });
    return { payout, event };
  });
  emitSyncEvent(event);
  return payout;
}

/** Annule un versement saisi par erreur : la dépense est supprimée, la ligne reste avec son motif. */
export async function cancelRepPayout(
  db: Database,
  input: { payoutId: number; reason: string; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "delete_expenses");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("grossiste.errors.reason"));
  const find = () => db.select().from(schema.grossisteCommissionPayouts).where(eq(schema.grossisteCommissionPayouts.id, input.payoutId)).get();
  const before = await find();
  if (!before) throw new Error(t("grossiste.errors.payoutNotFound"));
  const approvedBy = await requireApproval(db, { kind: "expense", amount: before.amount, userId: input.userId, actingPermissions, approval: input.approval });
  await withTransaction(async () => {
    const payout = await find();
    if (!payout || payout.cancelledAt) throw new Error(t("grossiste.errors.payoutNotFound"));
    await db.delete(schema.payments).where(and(eq(schema.payments.referenceType, "expense"), eq(schema.payments.referenceId, payout.expenseId)));
    await db.delete(schema.expenses).where(eq(schema.expenses.id, payout.expenseId));
    await db
      .update(schema.grossisteCommissionPayouts)
      .set({ cancelledAt: new Date().toISOString().replace("T", " ").slice(0, 19), cancelReason: reason, cancelledBy: input.userId })
      .where(eq(schema.grossisteCommissionPayouts.id, payout.id));
    await logAction(db, { userId: input.userId, action: "grossiste_cancel_commission", entity: "grossiste_commission_payout", entityId: payout.id, metadata: { amount: payout.amount, reason, approvedBy } });
  });
}

registerExpenseLock(GROSSISTE_MODULE_ID, async (db, expenseId) => {
  const payout = await db
    .select({ id: schema.grossisteCommissionPayouts.id })
    .from(schema.grossisteCommissionPayouts)
    .where(and(eq(schema.grossisteCommissionPayouts.expenseId, expenseId), isNull(schema.grossisteCommissionPayouts.cancelledAt)))
    .get();
  return payout ? t("grossiste.errors.expenseLocked") : null;
});

// Charge quand elle est GAGNÉE, dette tant qu'elle n'est pas versée.
registerAccruedCharges(GROSSISTE_MODULE_ID, {
  charges: async ({ db, utcFrom, utcTo, storeId }) => {
    const reps = await db.select().from(schema.grossisteReps);
    return (await getCommissionEvents(db, { storeId }))
      .filter((e) => e.at >= utcFrom && e.at <= utcTo && e.commission !== 0)
      .map((e) => ({ piece: `COMG-${e.kind}-${e.ref}`, at: e.at, amount: e.commission, label: reps.find((r) => r.id === e.repId)?.name ?? "", category: CATEGORY }));
  },
  settlingExpenseIds: async (db) => (await db.select({ id: schema.grossisteCommissionPayouts.expenseId }).from(schema.grossisteCommissionPayouts)).map((p) => p.id),
  payableAccount: () => ({ code: "422", label: t("grossiste.accounting.payableAccount") }),
});

registerBalanceLiability(GROSSISTE_MODULE_ID, async ({ db, utcTo }) => {
  const earned = (await getCommissionEvents(db)).filter((e) => e.at <= utcTo).reduce((sum, e) => sum + e.commission, 0);
  const paid = await db
    .select({ amount: schema.grossisteCommissionPayouts.amount })
    .from(schema.grossisteCommissionPayouts)
    .where(and(lte(schema.grossisteCommissionPayouts.createdAt, utcTo), isNull(schema.grossisteCommissionPayouts.cancelledAt)));
  const due = roundMoney(earned - paid.reduce((sum, p) => sum + p.amount, 0));
  return Math.abs(due) > 0.005 ? { label: t("grossiste.accounting.balance"), amount: due } : null;
});

import { schema, withTransaction, type Database } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, gte, inArray, isNull, lte, ne } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { inChunks } from "../../domain/periodReads";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { insertExpenseInTransaction, reverseExpenseInTransaction } from "../../services/ExpensesService";
import { registerExpenseLock } from "../../services/expenseLocks";
import type { MobileChannel } from "../../services/paymentChannels";
import { emitSyncEvent } from "../../sync/syncEvents";

// Objectifs mensuels et commissions des vendeurs. Le chiffre d'un vendeur = ses ventes du mois dans la boutique, moins
// leurs remboursements, SANS les livraisons (le livreur a sa propre commission). La commission se calcule à la lecture et
// devient une charge au VERSEMENT (dépense « Salaires », verrouillée dans Dépenses, annulable avec motif).

export type SellerPayoutMethod = "cash" | "mobile_money" | "card";

function monthRange(period: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error(t("gas.errors.periodInvalid"));
  const [y, m] = period.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: localDayStartUtc(`${period}-01`), to: localDayEndUtc(`${period}-${String(last).padStart(2, "0")}`) };
}

async function sellerSales(db: Database, storeId: number, period: string): Promise<Map<number, number>> {
  const { from, to } = monthRange(period);
  const sales = await db
    .select({ id: schema.sales.id, userId: schema.sales.userId, total: schema.sales.total })
    .from(schema.sales)
    .where(and(eq(schema.sales.storeId, storeId), ne(schema.sales.status, "cancelled"), gte(schema.sales.createdAt, from), lte(schema.sales.createdAt, to)));
  const ids = sales.map((s) => s.id);
  const [deliveries, refunds] = await Promise.all([
    inChunks(ids, (chunk) => db.select({ saleId: schema.gasDeliveries.saleId }).from(schema.gasDeliveries).where(inArray(schema.gasDeliveries.saleId, chunk))),
    inChunks(ids, (chunk) => db.select({ saleId: schema.refunds.saleId, total: schema.refunds.total }).from(schema.refunds).where(inArray(schema.refunds.saleId, chunk))),
  ]);
  const delivered = new Set(deliveries.map((d) => d.saleId));
  const refunded = new Map<number, number>();
  for (const r of refunds) refunded.set(r.saleId, (refunded.get(r.saleId) ?? 0) + r.total);
  const byUser = new Map<number, number>();
  for (const sale of sales) {
    if (delivered.has(sale.id)) continue;
    byUser.set(sale.userId, roundMoney((byUser.get(sale.userId) ?? 0) + sale.total - (refunded.get(sale.id) ?? 0)));
  }
  return byUser;
}

export async function saveSellerTarget(
  db: Database,
  input: { userId: number; monthlyTarget: number; rate: number; actorId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_payroll");
  assertValidAmount(input.monthlyTarget, { allowZero: true });
  if (!Number.isFinite(input.rate) || input.rate < 0 || input.rate > 100) throw new Error(t("gas.errors.rateInvalid"));
  const values = { userId: input.userId, monthlyTarget: input.monthlyTarget, rate: input.rate };
  await db.insert(schema.gasSellerTargets).values(values).onConflictDoUpdate({ target: schema.gasSellerTargets.userId, set: values }).run();
  await logAction(db, { userId: input.actorId, action: "gas_seller_target", entity: "user", entityId: input.userId, metadata: { target: input.monthlyTarget, rate: input.rate } });
}

export interface SellerRow {
  userId: number;
  name: string;
  monthlyTarget: number;
  rate: number;
  sales: number;
  /** Part de l'objectif atteinte, en % (null = pas d'objectif). */
  progress: number | null;
  commission: number;
  paid: number;
  due: number;
}

async function paidFor(db: Database, storeId: number, period: string, userId: number): Promise<number> {
  const rows = await db
    .select({ amount: schema.gasSellerPayouts.amount })
    .from(schema.gasSellerPayouts)
    .where(and(eq(schema.gasSellerPayouts.storeId, storeId), eq(schema.gasSellerPayouts.period, period), eq(schema.gasSellerPayouts.userId, userId), isNull(schema.gasSellerPayouts.cancelledAt)));
  return roundMoney(rows.reduce((n, r) => n + r.amount, 0));
}

export async function listSellers(db: Database, input: { storeId: number; period: string }, permissions: PermissionSet): Promise<SellerRow[]> {
  requirePermission(permissions, "manage_payroll");
  const [users, targets, sales] = await Promise.all([
    db.select({ id: schema.users.id, name: schema.users.fullName, active: schema.users.isActive }).from(schema.users),
    db.select().from(schema.gasSellerTargets),
    sellerSales(db, input.storeId, input.period),
  ]);
  const rows: SellerRow[] = [];
  for (const user of users) {
    const target = targets.find((x) => x.userId === user.id);
    const total = sales.get(user.id) ?? 0;
    const paid = await paidFor(db, input.storeId, input.period, user.id);
    if (!user.active && total === 0 && paid === 0) continue;
    const monthlyTarget = target?.monthlyTarget ?? 0;
    const rate = target?.rate ?? 0;
    const commission = roundMoney((total * rate) / 100);
    rows.push({
      userId: user.id,
      name: user.name,
      monthlyTarget,
      rate,
      sales: total,
      progress: monthlyTarget > 0 ? Math.round((total / monthlyTarget) * 100) : null,
      commission,
      paid,
      due: roundMoney(commission - paid),
    });
  }
  return rows.sort((a, b) => b.sales - a.sales || a.name.localeCompare(b.name));
}

export type SellerPayout = typeof schema.gasSellerPayouts.$inferSelect;

export async function listSellerPayouts(db: Database, input: { storeId: number; period: string }, permissions: PermissionSet): Promise<SellerPayout[]> {
  requirePermission(permissions, "manage_payroll");
  return db
    .select()
    .from(schema.gasSellerPayouts)
    .where(and(eq(schema.gasSellerPayouts.storeId, input.storeId), eq(schema.gasSellerPayouts.period, input.period)))
    .orderBy(desc(schema.gasSellerPayouts.id));
}

export async function paySellerCommission(
  db: Database,
  input: { storeId: number; userId: number; period: string; amount: number; method: SellerPayoutMethod; mobile?: MobileChannel; actorId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
): Promise<SellerPayout> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_payroll");
  assertValidAmount(input.amount);
  const approvedBy = await requireApproval(db, { kind: "expense", amount: input.amount, userId: input.actorId, actingPermissions, approval: input.approval });
  const { payout, event } = await withTransaction(async () => {
    const seller = await db.select({ name: schema.users.fullName }).from(schema.users).where(eq(schema.users.id, input.userId)).get();
    const target = await db.select().from(schema.gasSellerTargets).where(eq(schema.gasSellerTargets.userId, input.userId)).get();
    const total = (await sellerSales(db, input.storeId, input.period)).get(input.userId) ?? 0;
    const due = roundMoney((total * (target?.rate ?? 0)) / 100 - (await paidFor(db, input.storeId, input.period, input.userId)));
    if (!seller || input.amount > due + 1e-9) throw new Error(t("gas.errors.payTooMuch", { due: Math.max(0, due) }));
    const { expense, event } = await insertExpenseInTransaction(
      db,
      {
        category: "Salaires",
        amount: input.amount,
        expenseDate: todayISO(),
        note: t("gas.sellers.expenseNote", { name: seller.name, period: input.period }),
        paymentMethod: input.method,
        mobile: input.mobile,
        userId: input.actorId,
        storeId: input.storeId,
      },
      approvedBy,
    );
    const payout = await db
      .insert(schema.gasSellerPayouts)
      .values({ storeId: input.storeId, userId: input.userId, period: input.period, amount: input.amount, method: input.method, expenseId: expense.id, createdBy: input.actorId })
      .returning()
      .get();
    await logAction(db, { userId: input.actorId, action: "gas_seller_pay", entity: "gas_seller_payout", entityId: payout.id, metadata: { period: input.period, amount: input.amount, method: input.method } });
    return { payout, event };
  });
  emitSyncEvent(event);
  return payout;
}

export async function cancelSellerPayout(
  db: Database,
  input: { payoutId: number; reason: string; actorId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_payroll");
  requirePermission(actingPermissions, "delete_expenses");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reasonRequired"));
  await withTransaction(async () => {
    const payout = await db.select().from(schema.gasSellerPayouts).where(eq(schema.gasSellerPayouts.id, input.payoutId)).get();
    if (!payout || payout.cancelledAt) throw new Error(t("gas.errors.payoutNotFound"));
    await reverseExpenseInTransaction(db, payout.expenseId, { reason, userId: input.actorId });
    await db
      .update(schema.gasSellerPayouts)
      .set({ cancelledAt: new Date().toISOString().replace("T", " ").slice(0, 19), cancelReason: reason, cancelledBy: input.actorId })
      .where(eq(schema.gasSellerPayouts.id, payout.id))
      .run();
    await logAction(db, { userId: input.actorId, action: "gas_seller_pay_cancel", entity: "gas_seller_payout", entityId: payout.id, metadata: { amount: payout.amount, reason } });
  });
}

registerExpenseLock("gaz-seller", async (db, expenseId) => {
  const payout = await db
    .select({ id: schema.gasSellerPayouts.id })
    .from(schema.gasSellerPayouts)
    .where(and(eq(schema.gasSellerPayouts.expenseId, expenseId), isNull(schema.gasSellerPayouts.cancelledAt)))
    .get();
  return payout ? t("gas.errors.expenseLocked") : null;
});

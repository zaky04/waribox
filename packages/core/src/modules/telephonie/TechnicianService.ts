import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gte, isNull, lte, sql } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { registerAccruedCharges } from "../../services/accruedChargeExtensions";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { assertDayOpen } from "../../services/dayLocks";
import { registerExpenseLock } from "../../services/expenseLocks";
import { insertExpenseInTransaction } from "../../services/ExpensesService";
import { registerRefundExtension } from "../../services/saleExtensions";
import { emitSyncEvent } from "../../sync/syncEvents";
import { repairPartsCosts } from "./RepairExtensions";

// Techniciens de l'atelier et leurs commissions, sur le modèle du salon : acquise à la remise (charge et dette), reprise
// au remboursement, versée par une dépense « Salaires » verrouillée. La commission est un pourcentage du prix de la
// réparation, pièces déduites. Écritures réservées au Maître.

export type Technician = typeof schema.telephonieTechnicians.$inferSelect;
export type TechnicianPayout = typeof schema.telephonieCommissionPayouts.$inferSelect;
export type TechnicianPayoutMethod = "cash" | "mobile_money" | "card";

const COMMISSION_ID = "telephonie-commission";
// Donnée stockée, comme les autres catégories de dépense.
const EXPENSE_CATEGORY = "Salaires";

export async function listTechnicians(db: Database, storeId: number, includeInactive = false): Promise<Technician[]> {
  const table = schema.telephonieTechnicians;
  return db
    .select()
    .from(table)
    .where(and(eq(table.storeId, storeId), includeInactive ? undefined : eq(table.isActive, true)))
    .orderBy(asc(table.name));
}

export async function getTechnicianOfStore(db: Database, technicianId: number, storeId: number, activeOnly = false): Promise<Technician> {
  const technician = await db.select().from(schema.telephonieTechnicians).where(eq(schema.telephonieTechnicians.id, technicianId)).get();
  if (!technician || technician.storeId !== storeId || (activeOnly && !technician.isActive)) throw new Error(t("telephonie.errors.technicianNotFound"));
  return technician;
}

export interface SaveTechnicianInput {
  id?: number;
  storeId: number;
  name: string;
  phone?: string;
  commissionPercent: number;
  isActive?: boolean;
  userId: number;
}

export async function saveTechnician(db: Database, input: SaveTechnicianInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  const name = input.name.trim();
  if (!name) throw new Error(t("telephonie.errors.technicianName"));
  const percent = input.commissionPercent;
  if (!(percent >= 0 && percent <= 100)) throw new Error(t("telephonie.errors.commissionPercent"));
  const values = { name, phone: input.phone?.trim() || null, commissionPercent: percent, isActive: input.isActive ?? true };
  await withTransaction(async () => {
    let id = input.id;
    if (id != null) {
      await getTechnicianOfStore(db, id, input.storeId);
      await db.update(schema.telephonieTechnicians).set(values).where(eq(schema.telephonieTechnicians.id, id)).run();
    } else {
      id = (await db.insert(schema.telephonieTechnicians).values({ ...values, storeId: input.storeId }).returning().get()).id;
    }
    await logAction(db, { userId: input.userId, action: "save_repair_technician", entity: "telephonie_technician", entityId: id, metadata: { name, percent, isActive: values.isActive } });
  });
}

/** Écrit la commission d'une réparation remise (dans la transaction de la vente, pièces déjà sorties). */
export async function recordRepairCommission(
  db: Database,
  input: { repair: { id: number; storeId: number; technicianId: number | null }; saleId: number; price: number },
): Promise<void> {
  const { repair, saleId, price } = input;
  if (repair.technicianId == null) return;
  const technician = await getTechnicianOfStore(db, repair.technicianId, repair.storeId);
  if (!(technician.commissionPercent > 0)) return;
  const parts = (await repairPartsCosts(db, [saleId])).reduce((sum, c) => sum + c.cost, 0);
  const base = roundMoney(Math.max(0, price - parts));
  if (!(base > 0)) return;
  await db.insert(schema.telephonieCommissionEntries).values({
    storeId: repair.storeId,
    technicianId: technician.id,
    repairId: repair.id,
    saleId,
    baseAmount: base,
    commission: roundMoney((base * technician.commissionPercent) / 100),
  });
}

// Remboursement d'une réparation : la commission est reprise au prorata de la part rendue, tous remboursements confondus.
registerRefundExtension(COMMISSION_ID, async ({ db, saleId, refundId, lines }) => {
  const entries = await db.select().from(schema.telephonieCommissionEntries).where(eq(schema.telephonieCommissionEntries.saleId, saleId));
  const earned = entries.find((e) => e.refundId == null);
  if (!earned || lines.length === 0) return;
  // La vente d'une réparation n'a qu'une ligne, de quantité 1.
  const refunded = await db
    .select({ quantity: schema.refundItems.quantity })
    .from(schema.refundItems)
    .where(eq(schema.refundItems.saleItemId, lines[0]!.saleItemId));
  const ratio = Math.min(1, refunded.reduce((sum, r) => sum + r.quantity, 0));
  const reversed = entries.filter((e) => e.refundId != null);
  const rest = (pick: (e: (typeof entries)[number]) => number) => roundMoney(pick(earned) * ratio + reversed.reduce((sum, e) => sum + pick(e), 0));
  const commission = rest((e) => e.commission);
  if (commission <= 0) return;
  await db.insert(schema.telephonieCommissionEntries).values({
    storeId: earned.storeId,
    technicianId: earned.technicianId,
    repairId: earned.repairId,
    saleId,
    refundId,
    baseAmount: -rest((e) => e.baseAmount),
    commission: -commission,
  });
});

// Ce qui reste dû à la fin du jour `to` : acquis jusque-là, moins TOUT ce qui a été versé.
async function dueAmount(db: Database, technicianId: number, to: string): Promise<number> {
  const entries = await db
    .select({ commission: schema.telephonieCommissionEntries.commission, createdAt: schema.telephonieCommissionEntries.createdAt })
    .from(schema.telephonieCommissionEntries)
    .where(eq(schema.telephonieCommissionEntries.technicianId, technicianId));
  const payouts = await db
    .select({ amount: schema.telephonieCommissionPayouts.amount })
    .from(schema.telephonieCommissionPayouts)
    .where(and(eq(schema.telephonieCommissionPayouts.technicianId, technicianId), isNull(schema.telephonieCommissionPayouts.cancelledAt)));
  const end = localDayEndUtc(to);
  const upTo = entries.filter((e) => e.createdAt <= end).reduce((sum, e) => sum + e.commission, 0);
  const all = entries.reduce((sum, e) => sum + e.commission, 0);
  return roundMoney(Math.min(upTo, all) - payouts.reduce((sum, p) => sum + p.amount, 0));
}

export interface TechnicianStatement {
  technician: Technician;
  lines: { entryId: number; repairNumber: string; device: string; at: string; baseAmount: number; commission: number }[];
  earned: number;
  /** Reste dû à la fin de la période, tous versements déduits (négatif = trop versé). */
  due: number;
  payouts: TechnicianPayout[];
}

export async function getTechnicianStatement(
  db: Database,
  input: { technicianId: number; storeId: number; from: string; to: string },
  actingPermissions: PermissionSet,
): Promise<TechnicianStatement> {
  requirePermission(actingPermissions, "manage_expenses");
  const technician = await getTechnicianOfStore(db, input.technicianId, input.storeId);
  const table = schema.telephonieCommissionEntries;
  const lines = await db
    .select({
      entryId: table.id,
      repairNumber: schema.telephonieRepairs.number,
      device: schema.telephonieRepairs.device,
      at: table.createdAt,
      baseAmount: table.baseAmount,
      commission: table.commission,
    })
    .from(table)
    .innerJoin(schema.telephonieRepairs, eq(schema.telephonieRepairs.id, table.repairId))
    .where(and(eq(table.technicianId, technician.id), gte(table.createdAt, localDayStartUtc(input.from)), lte(table.createdAt, localDayEndUtc(input.to))))
    .orderBy(asc(table.createdAt), asc(table.id));
  const payouts = await db
    .select()
    .from(schema.telephonieCommissionPayouts)
    .where(eq(schema.telephonieCommissionPayouts.technicianId, technician.id))
    .orderBy(asc(schema.telephonieCommissionPayouts.id));
  return {
    technician,
    lines,
    earned: roundMoney(lines.reduce((sum, l) => sum + l.commission, 0)),
    due: await dueAmount(db, technician.id, input.to),
    payouts: payouts.reverse().slice(0, 20),
  };
}

export async function payTechnicianCommission(
  db: Database,
  input: { technicianId: number; storeId: number; to: string; amount: number; method: TechnicianPayoutMethod; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
): Promise<TechnicianPayout> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  assertValidAmount(input.amount);
  // Hors transaction : un PIN refusé doit laisser son compteur d'essais.
  const approvedBy = await requireApproval(db, { kind: "expense", amount: input.amount, userId: input.userId, actingPermissions, approval: input.approval });
  const { payout, event } = await withTransaction(async () => {
    const technician = await getTechnicianOfStore(db, input.technicianId, input.storeId);
    const due = await dueAmount(db, technician.id, input.to);
    if (input.amount > due + 1e-9) throw new Error(t("telephonie.errors.payTooMuch", { due }));
    const { expense, event } = await insertExpenseInTransaction(
      db,
      {
        category: EXPENSE_CATEGORY,
        amount: input.amount,
        expenseDate: todayISO(),
        note: t("telephonie.technicians.expenseNote", { name: technician.name }),
        paymentMethod: input.method,
        userId: input.userId,
        storeId: technician.storeId,
      },
      approvedBy,
    );
    const payout = await db
      .insert(schema.telephonieCommissionPayouts)
      .values({ storeId: technician.storeId, technicianId: technician.id, amount: input.amount, method: input.method, expenseId: expense.id, createdBy: input.userId })
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "pay_repair_commission", entity: "telephonie_commission_payout", entityId: payout.id, metadata: { technician: technician.name, amount: input.amount, method: input.method, approvedBy } });
    return { payout, event };
  });
  emitSyncEvent(event);
  return payout;
}

/** Annule un versement saisi par erreur : la dépense est supprimée, la ligne reste avec son motif. */
export async function cancelTechnicianPayout(
  db: Database,
  input: { payoutId: number; reason: string; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "delete_expenses");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("telephonie.errors.reasonRequired"));
  const find = () => db.select().from(schema.telephonieCommissionPayouts).where(eq(schema.telephonieCommissionPayouts.id, input.payoutId)).get();
  const before = await find();
  if (!before) throw new Error(t("telephonie.errors.payoutNotFound"));
  const approvedBy = await requireApproval(db, { kind: "expense", amount: before.amount, userId: input.userId, actingPermissions, approval: input.approval });
  await withTransaction(async () => {
    const payout = await find();
    if (!payout || payout.cancelledAt) throw new Error(t("telephonie.errors.payoutNotFound"));
    const expense = await db.select().from(schema.expenses).where(eq(schema.expenses.id, payout.expenseId)).get();
    if (expense) await assertDayOpen(db, expense.expenseDate, expense.storeId ?? undefined);
    await db.delete(schema.payments).where(and(eq(schema.payments.referenceType, "expense"), eq(schema.payments.referenceId, payout.expenseId)));
    await db.delete(schema.expenses).where(eq(schema.expenses.id, payout.expenseId));
    await db
      .update(schema.telephonieCommissionPayouts)
      .set({ cancelledAt: sql`CURRENT_TIMESTAMP`, cancelReason: reason, cancelledBy: input.userId })
      .where(eq(schema.telephonieCommissionPayouts.id, payout.id));
    await logAction(db, { userId: input.userId, action: "cancel_repair_commission", entity: "telephonie_commission_payout", entityId: payout.id, metadata: { amount: payout.amount, reason, approvedBy } });
  });
}

registerExpenseLock(COMMISSION_ID, async (db, expenseId) => {
  const table = schema.telephonieCommissionPayouts;
  const payout = await db.select({ id: table.id }).from(table).where(and(eq(table.expenseId, expenseId), isNull(table.cancelledAt))).get();
  return payout ? t("telephonie.errors.expenseLocked") : null;
});

registerAccruedCharges(COMMISSION_ID, {
  charges: async ({ db, utcFrom, utcTo, storeId }) => {
    const table = schema.telephonieCommissionEntries;
    const conditions = [gte(table.createdAt, utcFrom), lte(table.createdAt, utcTo)];
    if (storeId) conditions.push(eq(table.storeId, storeId));
    const rows = await db
      .select({ id: table.id, at: table.createdAt, amount: table.commission, technician: schema.telephonieTechnicians.name })
      .from(table)
      .innerJoin(schema.telephonieTechnicians, eq(schema.telephonieTechnicians.id, table.technicianId))
      .where(and(...conditions))
      .orderBy(asc(table.id));
    return rows.map((r) => ({ piece: `COMT-${r.id}`, at: r.at, amount: r.amount, label: r.technician, category: EXPENSE_CATEGORY }));
  },
  settlingExpenseIds: async (db) => (await db.select({ id: schema.telephonieCommissionPayouts.expenseId }).from(schema.telephonieCommissionPayouts)).map((p) => p.id),
  payableAccount: () => ({ code: "422", label: t("telephonie.technicians.payableAccount") }),
});

registerBalanceLiability(COMMISSION_ID, async ({ db, utcTo }) => {
  const entries = await db
    .select({ commission: schema.telephonieCommissionEntries.commission })
    .from(schema.telephonieCommissionEntries)
    .where(lte(schema.telephonieCommissionEntries.createdAt, utcTo));
  const payouts = await db
    .select({ amount: schema.telephonieCommissionPayouts.amount })
    .from(schema.telephonieCommissionPayouts)
    .where(and(lte(schema.telephonieCommissionPayouts.createdAt, utcTo), isNull(schema.telephonieCommissionPayouts.cancelledAt)));
  const due = roundMoney(entries.reduce((sum, e) => sum + e.commission, 0) - payouts.reduce((sum, p) => sum + p.amount, 0));
  return Math.abs(due) > 0.005 ? { label: t("telephonie.technicians.balance"), amount: due } : null;
});

import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { invoiceDiscountFactor, roundMoney } from "../../domain/money";
import { inChunks } from "../../domain/periodReads";
import { assertMasterOnly } from "../../domain/relayGuard";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertValidAmount } from "../../domain/validation";
import { logAction } from "../../services/AuditService";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { insertExpenseInTransaction } from "../../services/ExpensesService";
import { registerExpenseLock } from "../../services/expenseLocks";
import { registerAccruedCharges } from "../../services/accruedChargeExtensions";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { registerRefundExtension } from "../../services/saleExtensions";
import { emitSyncEvent } from "../../sync/syncEvents";
import { commissionOf, getSalonServiceVariantIds, listSalonStaff, SALON_MODULE_ID, type SalonStaff } from "./SalonService";

// Catégorie de la dépense d'une commission versée (donnée stockée, comme les autres catégories de dépense).
export const SALON_COMMISSION_EXPENSE_CATEGORY = "Salaires";

export type CommissionPayoutMethod = "cash" | "mobile_money" | "card";

export async function getStaffOfStore(db: Database, staffId: number, storeId?: number): Promise<SalonStaff> {
  const staff = await db.select().from(schema.salonStaff).where(eq(schema.salonStaff.id, staffId)).get();
  if (!staff || (storeId != null && staff.storeId !== storeId)) throw new Error(t("salon.errors.staffNotFound"));
  return staff;
}

type Sale = typeof schema.sales.$inferSelect;
type SaleItem = typeof schema.saleItems.$inferSelect;

// Base de la commission : ce que la ligne a réellement rapporté (remise sur la facture répartie au prorata).
async function lineBase(db: Database, sale: Sale, item: SaleItem): Promise<number> {
  const items = await db.select({ total: schema.saleItems.total }).from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
  const itemsTotal = items.reduce((sum, i) => sum + i.total, 0);
  return roundMoney(item.total * invoiceDiscountFactor(sale.discount, itemsTotal));
}

/** Écrit les commissions d'une ligne de vente, partagées entre ceux qui l'ont faite (à appeler dans une transaction). */
export async function recordCommission(
  db: Database,
  input: { sale: Sale; item: SaleItem; shares: { staff: SalonStaff; share: number }[]; extraBase?: number },
): Promise<void> {
  const { sale, item, shares } = input;
  const base = roundMoney((await lineBase(db, sale, item)) + (input.extraBase ?? 0));
  let given = 0;
  for (const [index, { staff, share }] of shares.entries()) {
    // Le dernier prend le reste : les bases s'additionnent exactement à la ligne.
    const part = index === shares.length - 1 ? roundMoney(base - given) : roundMoney(base * share);
    given = roundMoney(given + part);
    await db.insert(schema.salonCommissionEntries).values({
      storeId: sale.storeId!,
      staffId: staff.id,
      saleId: sale.id,
      saleItemId: item.id,
      variantId: item.variantId,
      quantity: item.quantity * share,
      baseAmount: part,
      commission: await commissionOf(db, staff, item.variantId, part, item.quantity * share),
      createdAt: sale.createdAt,
    });
  }
}

// Reprend la commission d'une ligne au prorata de ce qui en a été remboursé, tous remboursements confondus (le dernier
// absorbe les arrondis), pour chacun de ceux qui l'ont faite. Sans commission sur la ligne : rien.
async function reverseCommission(db: Database, saleItemId: number, refundId: number, createdAt?: string): Promise<void> {
  const all = await db.select().from(schema.salonCommissionEntries).where(eq(schema.salonCommissionEntries.saleItemId, saleItemId));
  if (all.length === 0) return;
  const item = (await db.select({ quantity: schema.saleItems.quantity }).from(schema.saleItems).where(eq(schema.saleItems.id, saleItemId)).get())!;
  const refunded = await db
    .select({ quantity: schema.refundItems.quantity })
    .from(schema.refundItems)
    .where(eq(schema.refundItems.saleItemId, saleItemId));
  const ratio = Math.min(1, refunded.reduce((sum, r) => sum + r.quantity, 0) / item.quantity);
  for (const earned of all.filter((e) => e.refundId == null)) {
    const reversals = all.filter((e) => e.refundId != null && e.staffId === earned.staffId);
    // Ce qui reste à reprendre = part remboursée de l'acquis, moins les reprises déjà écrites (négatives).
    const rest = (pick: (e: (typeof all)[number]) => number) => roundMoney(pick(earned) * ratio + reversals.reduce((sum, e) => sum + pick(e), 0));
    // La quantité d'une part (un tiers de lavage) ne s'arrondit pas au centime.
    const quantity = earned.quantity * ratio + reversals.reduce((sum, e) => sum + e.quantity, 0);
    if (quantity <= 1e-9) continue;
    await db.insert(schema.salonCommissionEntries).values({
      storeId: earned.storeId,
      staffId: earned.staffId,
      saleId: earned.saleId,
      saleItemId,
      variantId: earned.variantId,
      refundId,
      quantity: -quantity,
      baseAmount: -rest((e) => e.baseAmount),
      commission: -rest((e) => e.commission),
      ...(createdAt ? { createdAt } : {}),
    });
  }
}

registerRefundExtension(SALON_MODULE_ID, async ({ db, refundId, lines }) => {
  for (const line of lines) await reverseCommission(db, line.saleItemId, refundId);
});

export interface UnassignedService {
  saleItemId: number;
  saleNumber: string;
  soldAt: string;
  name: string;
  quantity: number;
  total: number;
}

/** Prestations vendues sans employé (vente depuis l'écran Ventes ou un appareil relié) : à attribuer. */
export async function listUnassignedServices(
  db: Database,
  input: { storeId: number; from: string; to: string },
  actingPermissions: PermissionSet,
): Promise<UnassignedService[]> {
  requirePermission(actingPermissions, "manage_expenses");
  const rows = await db
    .select({
      saleItemId: schema.saleItems.id,
      quantity: schema.saleItems.quantity,
      total: schema.saleItems.total,
      saleNumber: schema.sales.number,
      soldAt: schema.sales.createdAt,
      name: schema.products.name,
    })
    .from(schema.sales)
    .innerJoin(schema.saleItems, eq(schema.saleItems.saleId, schema.sales.id))
    .innerJoin(schema.salonServices, eq(schema.salonServices.variantId, schema.saleItems.variantId))
    .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.saleItems.variantId))
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(and(eq(schema.sales.storeId, input.storeId), gte(schema.sales.createdAt, localDayStartUtc(input.from)), lte(schema.sales.createdAt, localDayEndUtc(input.to))))
    .orderBy(asc(schema.saleItems.id));
  const itemIds = rows.map((r) => r.saleItemId);
  const [assigned, refunded] = await Promise.all([
    inChunks(itemIds, (ids) =>
      db.select({ id: schema.salonCommissionEntries.saleItemId }).from(schema.salonCommissionEntries).where(inArray(schema.salonCommissionEntries.saleItemId, ids)),
    ),
    inChunks(itemIds, (ids) =>
      db.select({ id: schema.refundItems.saleItemId, quantity: schema.refundItems.quantity }).from(schema.refundItems).where(inArray(schema.refundItems.saleItemId, ids)),
    ),
  ]);
  const done = new Set(assigned.map((a) => a.id));
  // Une ligne entièrement remboursée n'a plus rien à attribuer.
  const refundedOf = (id: number) => refunded.filter((r) => r.id === id).reduce((sum, r) => sum + r.quantity, 0);
  return rows.filter((r) => !done.has(r.saleItemId) && refundedOf(r.saleItemId) < r.quantity - 1e-9);
}

/** Attribue après coup une prestation vendue à un employé, au taux actuel. */
export async function assignServiceStaff(
  db: Database,
  input: { saleItemId: number; staffId: number; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  await withTransaction(async () => {
    const item = await db.select().from(schema.saleItems).where(eq(schema.saleItems.id, input.saleItemId)).get();
    if (!item || (await getSalonServiceVariantIds(db, [item.variantId])).length === 0) throw new Error(t("salon.errors.notAService"));
    const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, item.saleId)).get();
    const existing = await db.select().from(schema.salonCommissionEntries).where(eq(schema.salonCommissionEntries.saleItemId, item.id));
    if (!sale || existing.length > 0) throw new Error(t("salon.errors.alreadyAssigned"));
    const staff = await getStaffOfStore(db, input.staffId, sale.storeId!);
    await recordCommission(db, { sale, item, shares: [{ staff, share: 1 }] });
    // Déjà remboursée en partie : la commission correspondante est reprise aussitôt, à la date du remboursement.
    const refunds = await db
      .select({ id: schema.refunds.id, createdAt: schema.refunds.createdAt })
      .from(schema.refundItems)
      .innerJoin(schema.refunds, eq(schema.refunds.id, schema.refundItems.refundId))
      .where(eq(schema.refundItems.saleItemId, item.id))
      .orderBy(asc(schema.refunds.id));
    const last = refunds.at(-1);
    if (last) await reverseCommission(db, item.id, last.id, last.createdAt);
    await logAction(db, { userId: input.userId, action: "assign_salon_service", entity: "sale", entityId: sale.id, metadata: { saleItemId: item.id, staffId: staff.id } });
  });
}

// Ce qui reste dû à la fin du jour `to` : commissions acquises jusque-là, moins TOUT ce qui a été versé (quelle que soit la
// période notée sur le versement, pour ne jamais payer deux fois). Un remboursement postérieur à `to` diminue aussi le dû.
async function dueAmount(db: Database, staffId: number, to: string): Promise<number> {
  const entries = await db
    .select({ commission: schema.salonCommissionEntries.commission, createdAt: schema.salonCommissionEntries.createdAt })
    .from(schema.salonCommissionEntries)
    .where(eq(schema.salonCommissionEntries.staffId, staffId));
  const payouts = await db
    .select({ amount: schema.salonCommissionPayouts.amount })
    .from(schema.salonCommissionPayouts)
    .where(and(eq(schema.salonCommissionPayouts.staffId, staffId), isNull(schema.salonCommissionPayouts.cancelledAt)));
  const end = localDayEndUtc(to);
  const upTo = entries.filter((e) => e.createdAt <= end).reduce((sum, e) => sum + e.commission, 0);
  const all = entries.reduce((sum, e) => sum + e.commission, 0);
  return roundMoney(Math.min(upTo, all) - payouts.reduce((sum, p) => sum + p.amount, 0));
}

export interface CommissionLine {
  entryId: number;
  saleNumber: string;
  at: string;
  name: string;
  quantity: number;
  baseAmount: number;
  commission: number;
  isRefund: boolean;
}

export type CommissionPayout = typeof schema.salonCommissionPayouts.$inferSelect;

export interface CommissionStatement {
  staff: SalonStaff;
  /** Prestations (et remboursements) de la période. */
  lines: CommissionLine[];
  revenue: number;
  earned: number;
  /** Reste dû à la fin de la période, tous versements déduits (négatif = trop versé). */
  due: number;
  /** Derniers versements, annulés compris. */
  payouts: CommissionPayout[];
}

export async function getCommissionStatement(
  db: Database,
  input: { staffId: number; from: string; to: string },
  actingPermissions: PermissionSet,
): Promise<CommissionStatement> {
  requirePermission(actingPermissions, "manage_expenses");
  const staff = await getStaffOfStore(db, input.staffId);
  const rows = await db
    .select({
      entryId: schema.salonCommissionEntries.id,
      saleNumber: schema.sales.number,
      at: schema.salonCommissionEntries.createdAt,
      name: schema.products.name,
      quantity: schema.salonCommissionEntries.quantity,
      baseAmount: schema.salonCommissionEntries.baseAmount,
      commission: schema.salonCommissionEntries.commission,
      refundId: schema.salonCommissionEntries.refundId,
    })
    .from(schema.salonCommissionEntries)
    .innerJoin(schema.sales, eq(schema.sales.id, schema.salonCommissionEntries.saleId))
    .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.salonCommissionEntries.variantId))
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(
      and(
        eq(schema.salonCommissionEntries.staffId, input.staffId),
        gte(schema.salonCommissionEntries.createdAt, localDayStartUtc(input.from)),
        lte(schema.salonCommissionEntries.createdAt, localDayEndUtc(input.to)),
      ),
    )
    .orderBy(asc(schema.salonCommissionEntries.createdAt), asc(schema.salonCommissionEntries.id));
  const payouts = await db
    .select()
    .from(schema.salonCommissionPayouts)
    .where(eq(schema.salonCommissionPayouts.staffId, input.staffId))
    .orderBy(asc(schema.salonCommissionPayouts.id));
  return {
    staff,
    lines: rows.map(({ refundId, ...r }) => ({ ...r, isRefund: refundId != null })),
    revenue: roundMoney(rows.reduce((sum, r) => sum + r.baseAmount, 0)),
    earned: roundMoney(rows.reduce((sum, r) => sum + r.commission, 0)),
    due: await dueAmount(db, input.staffId, input.to),
    payouts: payouts.reverse().slice(0, 20),
  };
}

export interface CommissionSummary {
  staff: SalonStaff;
  earned: number;
  due: number;
}

/** Une ligne par employé de la boutique (les inactifs seulement s'ils ont quelque chose). */
export async function listCommissionSummaries(
  db: Database,
  input: { storeId: number; from: string; to: string },
  actingPermissions: PermissionSet,
): Promise<CommissionSummary[]> {
  requirePermission(actingPermissions, "manage_expenses");
  const staff = await listSalonStaff(db, input.storeId, true);
  const summaries: CommissionSummary[] = [];
  for (const s of staff) {
    const statement = await getCommissionStatement(db, { staffId: s.id, from: input.from, to: input.to }, actingPermissions);
    if (s.isActive || statement.earned !== 0 || statement.due !== 0) summaries.push({ staff: s, earned: statement.earned, due: statement.due });
  }
  return summaries;
}

export interface PayCommissionInput {
  staffId: number;
  from: string;
  to: string;
  amount: number;
  method: CommissionPayoutMethod;
  userId: number;
  approval?: ApprovalInput;
}

/** Verse tout ou partie du dû : une dépense (trésorerie, tiroir si espèces) et la ligne de versement, ensemble. */
export async function payCommission(db: Database, input: PayCommissionInput, actingPermissions: PermissionSet): Promise<CommissionPayout> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  assertValidAmount(input.amount);
  // Hors transaction : un PIN refusé doit laisser son compteur d'essais.
  const approvedBy = await requireApproval(db, { kind: "expense", amount: input.amount, userId: input.userId, actingPermissions, approval: input.approval });
  const { payout, event } = await withTransaction(async () => {
    const staff = await getStaffOfStore(db, input.staffId);
    const due = await dueAmount(db, staff.id, input.to);
    if (input.amount > due + 1e-9) throw new Error(t("salon.errors.payTooMuch", { due }));
    const { expense, event } = await insertExpenseInTransaction(
      db,
      {
        category: SALON_COMMISSION_EXPENSE_CATEGORY,
        amount: input.amount,
        expenseDate: todayISO(),
        note: t("salon.commissions.expenseNote", { name: staff.name, from: input.from, to: input.to }),
        paymentMethod: input.method,
        userId: input.userId,
        storeId: staff.storeId,
      },
      approvedBy,
    );
    const payout = await db
      .insert(schema.salonCommissionPayouts)
      .values({
        storeId: staff.storeId,
        staffId: staff.id,
        periodFrom: input.from,
        periodTo: input.to,
        amount: input.amount,
        method: input.method,
        expenseId: expense.id,
        createdBy: input.userId,
      })
      .returning()
      .get();
    await logAction(db, {
      userId: input.userId,
      action: "pay_salon_commission",
      entity: "salon_commission_payout",
      entityId: payout.id,
      metadata: { staffId: staff.id, amount: input.amount, method: input.method, approvedBy },
    });
    return { payout, event };
  });
  emitSyncEvent(event);
  return payout;
}

/** Annule un versement saisi par erreur : la dépense est supprimée, la ligne reste avec son motif. */
export async function cancelCommissionPayout(
  db: Database,
  input: { payoutId: number; reason: string; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "delete_expenses");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("salon.errors.reason"));
  const find = () => db.select().from(schema.salonCommissionPayouts).where(eq(schema.salonCommissionPayouts.id, input.payoutId)).get();
  const before = await find();
  if (!before) throw new Error(t("salon.errors.payoutNotFound"));
  const approvedBy = await requireApproval(db, { kind: "expense", amount: before.amount, userId: input.userId, actingPermissions, approval: input.approval });
  await withTransaction(async () => {
    const payout = await find();
    if (!payout || payout.cancelledAt) throw new Error(t("salon.errors.payoutNotFound"));
    await db.delete(schema.payments).where(and(eq(schema.payments.referenceType, "expense"), eq(schema.payments.referenceId, payout.expenseId)));
    await db.delete(schema.expenses).where(eq(schema.expenses.id, payout.expenseId));
    await db
      .update(schema.salonCommissionPayouts)
      .set({ cancelledAt: new Date().toISOString().replace("T", " ").slice(0, 19), cancelReason: reason, cancelledBy: input.userId })
      .where(eq(schema.salonCommissionPayouts.id, payout.id));
    await logAction(db, {
      userId: input.userId,
      action: "cancel_salon_commission",
      entity: "salon_commission_payout",
      entityId: payout.id,
      metadata: { amount: payout.amount, reason, approvedBy },
    });
  });
}

registerExpenseLock(SALON_MODULE_ID, async (db, expenseId) => {
  const payout = await db
    .select({ id: schema.salonCommissionPayouts.id })
    .from(schema.salonCommissionPayouts)
    .where(and(eq(schema.salonCommissionPayouts.expenseId, expenseId), isNull(schema.salonCommissionPayouts.cancelledAt)))
    .get();
  return payout ? t("salon.errors.expenseLocked") : null;
});

// Une commission est une charge quand elle est GAGNÉE et une dette tant qu'elle n'est pas versée.
registerAccruedCharges(SALON_MODULE_ID, {
  charges: async ({ db, utcFrom, utcTo, storeId }) => {
    const conditions = [gte(schema.salonCommissionEntries.createdAt, utcFrom), lte(schema.salonCommissionEntries.createdAt, utcTo)];
    if (storeId) conditions.push(eq(schema.salonCommissionEntries.storeId, storeId));
    const rows = await db
      .select({
        id: schema.salonCommissionEntries.id,
        at: schema.salonCommissionEntries.createdAt,
        amount: schema.salonCommissionEntries.commission,
        staff: schema.salonStaff.name,
      })
      .from(schema.salonCommissionEntries)
      .innerJoin(schema.salonStaff, eq(schema.salonStaff.id, schema.salonCommissionEntries.staffId))
      .where(and(...conditions))
      .orderBy(asc(schema.salonCommissionEntries.id));
    return rows.map((r) => ({ piece: `COM-${r.id}`, at: r.at, amount: r.amount, label: r.staff, category: SALON_COMMISSION_EXPENSE_CATEGORY }));
  },
  settlingExpenseIds: async (db) => (await db.select({ id: schema.salonCommissionPayouts.expenseId }).from(schema.salonCommissionPayouts)).map((p) => p.id),
  payableAccount: () => ({ code: "422", label: t("salon.accounting.payableAccount") }),
});

registerBalanceLiability(SALON_MODULE_ID, async ({ db, utcTo }) => {
  const entries = await db
    .select({ commission: schema.salonCommissionEntries.commission })
    .from(schema.salonCommissionEntries)
    .where(lte(schema.salonCommissionEntries.createdAt, utcTo));
  const payouts = await db
    .select({ amount: schema.salonCommissionPayouts.amount })
    .from(schema.salonCommissionPayouts)
    .where(and(lte(schema.salonCommissionPayouts.createdAt, utcTo), isNull(schema.salonCommissionPayouts.cancelledAt)));
  // Négatif = trop versé (remboursement après paiement).
  const due = roundMoney(entries.reduce((sum, e) => sum + e.commission, 0) - payouts.reduce((sum, p) => sum + p.amount, 0));
  return Math.abs(due) > 0.005 ? { label: t("salon.accounting.balance"), amount: due } : null;
});

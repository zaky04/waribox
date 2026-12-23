import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, gte, isNull, lte } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { roundMoney } from "../../domain/money";
import { assertMasterOnly } from "../../domain/relayGuard";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertValidAmount } from "../../domain/validation";
import { logAction } from "../../services/AuditService";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { insertExpenseInTransaction } from "../../services/ExpensesService";
import { registerExpenseLock } from "../../services/expenseLocks";
import { registerAccruedCharges } from "../../services/accruedChargeExtensions";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { emitSyncEvent } from "../../sync/syncEvents";
import { COUTURE_MODULE_ID } from "./CoutureExtensions";

// Tailleurs payés à la pièce : la paie est acquise quand la pièce est prête (charge et dette à ce moment-là), versée plus
// tard par une dépense « Salaires ». Catégorie = donnée stockée, comme les autres catégories de dépense.
export const COUTURE_WAGE_EXPENSE_CATEGORY = "Salaires";

export type Tailor = typeof schema.coutureTailors.$inferSelect;
export type TailorPayout = typeof schema.coutureTailorPayouts.$inferSelect;
export type TailorEntry = typeof schema.coutureTailorEntries.$inferSelect;
export type WagePayoutMethod = "cash" | "mobile_money" | "card";

export async function listTailors(db: Database, storeId: number): Promise<Tailor[]> {
  return db.select().from(schema.coutureTailors).where(eq(schema.coutureTailors.storeId, storeId)).orderBy(asc(schema.coutureTailors.name));
}

export async function saveTailor(
  db: Database,
  input: { tailorId?: number; storeId: number; name: string; phone?: string; isActive?: boolean; userId: number },
  actingPermissions: PermissionSet,
): Promise<Tailor> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  const name = input.name.trim();
  if (!name) throw new Error(t("couture.errors.tailorName"));
  const values = { name, phone: input.phone?.trim() || null, isActive: input.isActive ?? true };
  return withTransaction(async () => {
    const tailor = input.tailorId
      ? await db.update(schema.coutureTailors).set(values).where(eq(schema.coutureTailors.id, input.tailorId)).returning().get()
      : await db.insert(schema.coutureTailors).values({ ...values, storeId: input.storeId }).returning().get();
    if (!tailor) throw new Error(t("couture.errors.tailorMissing"));
    await logAction(db, { userId: input.userId, action: "save_tailor", entity: "couture_tailor", entityId: tailor.id });
    return tailor;
  });
}

/** Ce que la pièce a rapporté au(x) tailleur(s), reprises déduites. */
export async function wageOfItem(db: Database, itemId: number): Promise<number> {
  const entries = await db.select({ amount: schema.coutureTailorEntries.amount }).from(schema.coutureTailorEntries).where(eq(schema.coutureTailorEntries.itemId, itemId));
  return roundMoney(entries.reduce((sum, e) => sum + e.amount, 0));
}

/**
 * Au changement d'étape (dans la transaction) : « prête » crédite la paie une seule fois ; « retouches » la garde ; un
 * retour en arrière (marquée prête par erreur) la reprend.
 */
export async function syncItemWage(
  db: Database,
  order: { id: number; number: string; storeId: number },
  item: typeof schema.coutureOrderItems.$inferSelect,
  stage: string,
): Promise<void> {
  if (stage === "alterations") return;
  const earned = await wageOfItem(db, item.id);
  if (stage === "ready") {
    const amount = roundMoney(item.pieceRate * item.quantity);
    if (earned !== 0 || item.tailorId == null || amount <= 0) return;
    await db.insert(schema.coutureTailorEntries).values({
      storeId: order.storeId,
      tailorId: item.tailorId,
      orderId: order.id,
      itemId: item.id,
      label: `${order.number} · ${item.label}`,
      amount,
    });
  } else if (earned !== 0) {
    await db.insert(schema.coutureTailorEntries).values({
      storeId: order.storeId,
      tailorId: item.tailorId!,
      orderId: order.id,
      itemId: item.id,
      label: `${order.number} · ${item.label}`,
      amount: -earned,
    });
  }
}

async function dueAmount(db: Database, tailorId: number): Promise<number> {
  const entries = await db.select({ amount: schema.coutureTailorEntries.amount }).from(schema.coutureTailorEntries).where(eq(schema.coutureTailorEntries.tailorId, tailorId));
  const payouts = await db
    .select({ amount: schema.coutureTailorPayouts.amount })
    .from(schema.coutureTailorPayouts)
    .where(and(eq(schema.coutureTailorPayouts.tailorId, tailorId), isNull(schema.coutureTailorPayouts.cancelledAt)));
  return roundMoney(entries.reduce((sum, e) => sum + e.amount, 0) - payouts.reduce((sum, p) => sum + p.amount, 0));
}

export interface TailorStatement {
  tailor: Tailor;
  /** Reste dû, tous versements déduits (négatif = trop versé après une reprise). */
  due: number;
  /** Dernières pièces, reprises comprises. */
  entries: TailorEntry[];
  /** Derniers versements, annulés compris. */
  payouts: TailorPayout[];
}

export async function listTailorStatements(db: Database, storeId: number, actingPermissions: PermissionSet): Promise<TailorStatement[]> {
  requirePermission(actingPermissions, "manage_expenses");
  const statements: TailorStatement[] = [];
  for (const tailor of await listTailors(db, storeId)) {
    const entries = await db
      .select()
      .from(schema.coutureTailorEntries)
      .where(eq(schema.coutureTailorEntries.tailorId, tailor.id))
      .orderBy(desc(schema.coutureTailorEntries.id))
      .limit(20);
    const payouts = await db
      .select()
      .from(schema.coutureTailorPayouts)
      .where(eq(schema.coutureTailorPayouts.tailorId, tailor.id))
      .orderBy(desc(schema.coutureTailorPayouts.id))
      .limit(10);
    statements.push({ tailor, due: await dueAmount(db, tailor.id), entries, payouts });
  }
  return statements;
}

export interface PayTailorInput {
  tailorId: number;
  amount: number;
  method: WagePayoutMethod;
  userId: number;
  approval?: ApprovalInput;
}

/** Verse tout ou partie du dû : une dépense (trésorerie, tiroir si espèces) et la ligne de versement, ensemble. */
export async function payTailor(db: Database, input: PayTailorInput, actingPermissions: PermissionSet): Promise<TailorPayout> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  assertValidAmount(input.amount);
  // Hors transaction : un PIN refusé doit laisser son compteur d'essais.
  const approvedBy = await requireApproval(db, { kind: "expense", amount: input.amount, userId: input.userId, actingPermissions, approval: input.approval });
  const { payout, event } = await withTransaction(async () => {
    const tailor = await db.select().from(schema.coutureTailors).where(eq(schema.coutureTailors.id, input.tailorId)).get();
    if (!tailor) throw new Error(t("couture.errors.tailorMissing"));
    const due = await dueAmount(db, tailor.id);
    if (input.amount > due + 1e-9) throw new Error(t("couture.errors.payTooMuch", { due }));
    const { expense, event } = await insertExpenseInTransaction(
      db,
      {
        category: COUTURE_WAGE_EXPENSE_CATEGORY,
        amount: input.amount,
        expenseDate: todayISO(),
        note: t("couture.tailors.expenseNote", { name: tailor.name }),
        paymentMethod: input.method,
        userId: input.userId,
        storeId: tailor.storeId,
      },
      approvedBy,
    );
    const payout = await db
      .insert(schema.coutureTailorPayouts)
      .values({
        storeId: tailor.storeId,
        tailorId: tailor.id,
        amount: input.amount,
        method: input.method,
        expenseId: expense.id,
        createdBy: input.userId,
      })
      .returning()
      .get();
    await logAction(db, {
      userId: input.userId,
      action: "pay_tailor",
      entity: "couture_tailor_payout",
      entityId: payout.id,
      metadata: { tailorId: tailor.id, amount: input.amount, method: input.method, approvedBy },
    });
    return { payout, event };
  });
  emitSyncEvent(event);
  return payout;
}

/** Annule un versement saisi par erreur : la dépense est supprimée, la ligne reste avec son motif. */
export async function cancelTailorPayout(
  db: Database,
  input: { payoutId: number; reason: string; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "delete_expenses");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("couture.errors.reason"));
  const find = () => db.select().from(schema.coutureTailorPayouts).where(eq(schema.coutureTailorPayouts.id, input.payoutId)).get();
  const before = await find();
  if (!before) throw new Error(t("couture.errors.payoutNotFound"));
  const approvedBy = await requireApproval(db, { kind: "expense", amount: before.amount, userId: input.userId, actingPermissions, approval: input.approval });
  await withTransaction(async () => {
    const payout = await find();
    if (!payout || payout.cancelledAt) throw new Error(t("couture.errors.payoutNotFound"));
    await db.delete(schema.payments).where(and(eq(schema.payments.referenceType, "expense"), eq(schema.payments.referenceId, payout.expenseId)));
    await db.delete(schema.expenses).where(eq(schema.expenses.id, payout.expenseId));
    await db
      .update(schema.coutureTailorPayouts)
      .set({ cancelledAt: new Date().toISOString().replace("T", " ").slice(0, 19), cancelReason: reason, cancelledBy: input.userId })
      .where(eq(schema.coutureTailorPayouts.id, payout.id));
    await logAction(db, {
      userId: input.userId,
      action: "cancel_tailor_payout",
      entity: "couture_tailor_payout",
      entityId: payout.id,
      metadata: { amount: payout.amount, reason, approvedBy },
    });
  });
}

registerExpenseLock(COUTURE_MODULE_ID, async (db, expenseId) => {
  const payout = await db
    .select({ id: schema.coutureTailorPayouts.id })
    .from(schema.coutureTailorPayouts)
    .where(and(eq(schema.coutureTailorPayouts.expenseId, expenseId), isNull(schema.coutureTailorPayouts.cancelledAt)))
    .get();
  return payout ? t("couture.errors.expenseLocked") : null;
});

// La paie est une charge quand elle est GAGNÉE et une dette tant qu'elle n'est pas versée.
registerAccruedCharges(COUTURE_MODULE_ID, {
  charges: async ({ db, utcFrom, utcTo, storeId }) => {
    const conditions = [gte(schema.coutureTailorEntries.createdAt, utcFrom), lte(schema.coutureTailorEntries.createdAt, utcTo)];
    if (storeId) conditions.push(eq(schema.coutureTailorEntries.storeId, storeId));
    const rows = await db
      .select({
        id: schema.coutureTailorEntries.id,
        at: schema.coutureTailorEntries.createdAt,
        amount: schema.coutureTailorEntries.amount,
        tailor: schema.coutureTailors.name,
      })
      .from(schema.coutureTailorEntries)
      .innerJoin(schema.coutureTailors, eq(schema.coutureTailors.id, schema.coutureTailorEntries.tailorId))
      .where(and(...conditions))
      .orderBy(asc(schema.coutureTailorEntries.id));
    return rows.map((r) => ({ piece: `TAIL-${r.id}`, at: r.at, amount: r.amount, label: r.tailor, category: COUTURE_WAGE_EXPENSE_CATEGORY }));
  },
  settlingExpenseIds: async (db) => (await db.select({ id: schema.coutureTailorPayouts.expenseId }).from(schema.coutureTailorPayouts)).map((p) => p.id),
  payableAccount: () => ({ code: "422", label: t("couture.accounting.payableAccount") }),
});

// Identifiant propre : les acomptes occupent déjà « couture ».
registerBalanceLiability(`${COUTURE_MODULE_ID}-wages`, async ({ db, utcTo }) => {
  const entries = await db
    .select({ amount: schema.coutureTailorEntries.amount })
    .from(schema.coutureTailorEntries)
    .where(lte(schema.coutureTailorEntries.createdAt, utcTo));
  const payouts = await db
    .select({ amount: schema.coutureTailorPayouts.amount })
    .from(schema.coutureTailorPayouts)
    .where(and(lte(schema.coutureTailorPayouts.createdAt, utcTo), isNull(schema.coutureTailorPayouts.cancelledAt)));
  const due = roundMoney(entries.reduce((sum, e) => sum + e.amount, 0) - payouts.reduce((sum, p) => sum + p.amount, 0));
  return Math.abs(due) > 0.005 ? { label: t("couture.accounting.balance"), amount: due } : null;
});

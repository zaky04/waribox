import type { Database } from "@gestion-boutique/database";
import { recordPaymentChannel, type MobileChannel } from "./paymentChannels";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { localDayEndUtc } from "../domain/localDay";
import { roundMoney } from "../domain/money";
import { OWNER_WITHDRAWAL_CANCEL_KIND, OWNER_WITHDRAWAL_KIND } from "../domain/ownerWithdrawalKinds";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { assertMasterOnly } from "../domain/relayGuard";
import { assertValidAmount } from "../domain/validation";
import { logAction } from "./AuditService";
import { registerTreasuryEntries, type TreasuryEntry } from "./journalExtensions";

// Retraits personnels du propriétaire. Ce ne sont pas des charges : ils réduisent la trésorerie, pas le résultat.
// Datés de l'instant de la saisie (pas d'antidatage). Une erreur s'annule avec un motif. Maître seulement.

export const OWNER_WITHDRAWAL_METHODS = ["cash", "card", "mobile_money", "bank_transfer"] as const;

export type OwnerWithdrawal = typeof schema.ownerWithdrawals.$inferSelect;

function nowSql(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

export async function recordOwnerWithdrawal(
  db: Database,
  input: { amount: number; method: string; note?: string; userId: number; storeId: number; mobile?: MobileChannel },
  actingPermissions: PermissionSet,
): Promise<OwnerWithdrawal> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_owner_withdrawals");
  assertValidAmount(input.amount);
  if (!(OWNER_WITHDRAWAL_METHODS as readonly string[]).includes(input.method)) throw new Error(t("coreErrors.ownerWithdrawals.invalidMethod"));
  const amount = roundMoney(input.amount);
  const at = nowSql();
  return withTransaction(async () => {
    const row = await db
      .insert(schema.ownerWithdrawals)
      .values({ storeId: input.storeId, amount, method: input.method, note: input.note?.trim() || null, createdBy: input.userId, createdAt: at })
      .returning()
      .get();
    const paid = await db.insert(schema.payments).values({
      referenceType: OWNER_WITHDRAWAL_KIND,
      referenceId: row.id,
      method: input.method,
      amount,
      receivedBy: input.userId,
      storeId: input.storeId,
      createdAt: at,
    }).returning({ id: schema.payments.id }).get();
    await recordPaymentChannel(db, input.method, { source: "payment", sourceId: paid.id, channel: input.mobile, userId: input.userId });
    await logAction(db, { userId: input.userId, action: "record_owner_withdrawal", entity: "owner_withdrawal", entityId: row.id, metadata: { amount, method: input.method } });
    return row;
  });
}

export async function cancelOwnerWithdrawal(db: Database, input: { id: number; reason: string; userId: number }, actingPermissions: PermissionSet): Promise<OwnerWithdrawal> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_owner_withdrawals");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("coreErrors.ownerWithdrawals.cancelReasonRequired"));
  return withTransaction(async () => {
    const current = await db.select().from(schema.ownerWithdrawals).where(eq(schema.ownerWithdrawals.id, input.id)).get();
    if (!current) throw new Error(t("coreErrors.ownerWithdrawals.notFound"));
    if (current.cancelledAt) throw new Error(t("coreErrors.ownerWithdrawals.alreadyCancelled"));
    const at = nowSql();
    const updated = await db
      .update(schema.ownerWithdrawals)
      .set({ cancelledAt: at, cancelledBy: input.userId, cancelReason: reason })
      .where(and(eq(schema.ownerWithdrawals.id, input.id), isNull(schema.ownerWithdrawals.cancelledAt)))
      .returning()
      .get();
    await db.insert(schema.payments).values({
      referenceType: OWNER_WITHDRAWAL_CANCEL_KIND,
      referenceId: current.id,
      method: current.method,
      amount: current.amount,
      receivedBy: input.userId,
      storeId: current.storeId,
      createdAt: at,
    });
    await logAction(db, { userId: input.userId, action: "cancel_owner_withdrawal", entity: "owner_withdrawal", entityId: current.id, metadata: { amount: current.amount, reason } });
    return updated;
  });
}

export async function listOwnerWithdrawals(db: Database, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_owner_withdrawals");
  const rows = await db.select().from(schema.ownerWithdrawals).orderBy(desc(schema.ownerWithdrawals.id));
  const users = await db.select({ id: schema.users.id, fullName: schema.users.fullName }).from(schema.users);
  const name = new Map(users.map((u) => [u.id, u.fullName] as const));
  return rows.map((r) => ({ ...r, createdByName: r.createdBy != null ? (name.get(r.createdBy) ?? null) : null }));
}

/** Total retiré depuis l'origine jusqu'à ce jour, annulations déduites (bilan). */
export async function getOwnerWithdrawalsTotal(db: Database, asOfDate: string): Promise<number> {
  const rows = await db
    .select({ type: schema.payments.referenceType, amount: sql<number>`SUM(${schema.payments.amount})` })
    .from(schema.payments)
    .where(and(inArray(schema.payments.referenceType, [OWNER_WITHDRAWAL_KIND, OWNER_WITHDRAWAL_CANCEL_KIND]), lte(schema.payments.createdAt, localDayEndUtc(asOfDate.slice(0, 10)))))
    .groupBy(schema.payments.referenceType);
  return roundMoney(rows.reduce((sum, r) => sum + (r.type === OWNER_WITHDRAWAL_KIND ? Number(r.amount) : -Number(r.amount)), 0));
}

// Journal de trésorerie : contrepartie au compte de l'exploitant (numéro non validé par un comptable).
registerTreasuryEntries("ownerWithdrawals", async ({ db, utcFrom, utcTo, storeId }) => {
  const w = schema.ownerWithdrawals;
  const rows = await db
    .select()
    .from(w)
    .where(or(and(gte(w.createdAt, utcFrom), lte(w.createdAt, utcTo)), and(gte(w.cancelledAt, utcFrom), lte(w.cancelledAt, utcTo))));
  const account = { code: "104", label: t("syscohadaLabels.ownerAccount") };
  const entries: TreasuryEntry[] = [];
  for (const r of rows) {
    if (storeId && r.storeId !== storeId) continue;
    const piece = `RET-${r.id}`;
    if (r.createdAt >= utcFrom && r.createdAt <= utcTo) entries.push({ at: r.createdAt, piece, label: t("syscohadaLabels.ownerWithdrawal"), method: r.method, amount: -r.amount, counterpart: account });
    if (r.cancelledAt && r.cancelledAt >= utcFrom && r.cancelledAt <= utcTo) entries.push({ at: r.cancelledAt, piece, label: t("syscohadaLabels.ownerWithdrawalCancel"), method: r.method, amount: r.amount, counterpart: account });
  }
  return entries;
});

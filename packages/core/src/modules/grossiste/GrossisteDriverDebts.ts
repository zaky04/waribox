import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, lte } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { logAction } from "../../services/AuditService";
import { registerBalanceAsset, registerOtherIncome } from "../../services/balanceExtensions";
import { registerMiscEntries, registerTreasuryEntries, type JournalAccount } from "../../services/journalExtensions";
import { GROSSISTE_MODULE_ID } from "./GrossisteClients";

// Manque à la remise d'un livreur : une dette à son nom. La vente a déjà compté l'argent en trésorerie ; le manque l'en
// retire et le porte à l'actif, jusqu'à ce qu'il soit remboursé (espèces : tiroir de qui reçoit) ou passé en perte.

const SHORTFALL = "grossiste_driver_shortfall";
const REPAYMENT = "grossiste_driver_repayment";
const REPAYMENT_CANCEL = "grossiste_driver_repayment_cancel";

registerPaymentKind({ referenceType: SHORTFALL, drawer: 0, cashFlow: "out" });
registerPaymentKind({ referenceType: REPAYMENT, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: REPAYMENT_CANCEL, drawer: -1, cashFlow: "out" });

export type DriverDebtKind = "shortfall" | "repayment" | "writeoff";
export type DriverDebtMovement = typeof schema.grossisteDriverDebts.$inferSelect;
export interface DriverDebt {
  driverId: number;
  driverName: string;
  balance: number;
  /** Du plus récent au plus ancien, annulés compris. */
  movements: DriverDebtMovement[];
}

const table = schema.grossisteDriverDebts;
const nowStamp = () => new Date().toISOString().replace("T", " ").slice(0, 19);
const signed = (m: { kind: string; amount: number }) => (m.kind === "shortfall" ? m.amount : -m.amount);
const balanceOf = (movements: DriverDebtMovement[]) => roundMoney(movements.filter((m) => !m.cancelledAt).reduce((sum, m) => sum + signed(m), 0));
const movementsOf = (db: Database, storeId: number, driverId: number) =>
  db.select().from(table).where(and(eq(table.storeId, storeId), eq(table.driverId, driverId))).orderBy(asc(table.id));

/** Appelé DANS la transaction de la remise. */
export async function recordShortfallInTx(
  db: Database,
  input: { storeId: number; driverId: number; settlementId: number; amount: number; userId: number },
): Promise<void> {
  const amount = roundMoney(input.amount);
  const row = await db
    .insert(table)
    .values({ storeId: input.storeId, driverId: input.driverId, kind: "shortfall", amount, settlementId: input.settlementId, createdBy: input.userId })
    .returning()
    .get();
  await db.insert(schema.payments).values({ referenceType: SHORTFALL, referenceId: row.id, method: "cash", amount, receivedBy: input.userId, storeId: input.storeId });
}

export async function listDriverDebts(db: Database, storeId: number): Promise<DriverDebt[]> {
  const rows = await db.select().from(table).where(eq(table.storeId, storeId)).orderBy(asc(table.id));
  const users = await db.select({ id: schema.users.id, name: schema.users.fullName }).from(schema.users);
  return [...new Set(rows.map((r) => r.driverId))]
    .map((driverId) => {
      const movements = rows.filter((r) => r.driverId === driverId);
      return { driverId, driverName: users.find((u) => u.id === driverId)?.name ?? "", balance: balanceOf(movements), movements: movements.reverse() };
    })
    .sort((a, b) => b.balance - a.balance || a.driverName.localeCompare(b.driverName));
}

async function assertOwed(db: Database, storeId: number, driverId: number, amount: number): Promise<void> {
  const balance = balanceOf(await movementsOf(db, storeId, driverId));
  if (amount > balance + 0.005) throw new Error(t("grossiste.errors.debtExceeded", { amount: balance }));
}

export async function repayDriverDebt(
  db: Database,
  input: { storeId: number; driverId: number; amount: number; method: "cash" | "mobile_money" | "card"; note?: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "open_close_cash");
  assertValidAmount(input.amount);
  if (!["cash", "mobile_money", "card"].includes(input.method)) throw new Error(t("grossiste.errors.method"));
  const amount = roundMoney(input.amount);
  await withTransaction(async () => {
    await assertOwed(db, input.storeId, input.driverId, amount);
    const row = await db
      .insert(table)
      .values({ storeId: input.storeId, driverId: input.driverId, kind: "repayment", amount, method: input.method, note: input.note?.trim() || null, createdBy: input.userId })
      .returning()
      .get();
    await db.insert(schema.payments).values({ referenceType: REPAYMENT, referenceId: row.id, method: input.method, amount, receivedBy: input.userId, storeId: input.storeId });
    await logAction(db, { userId: input.userId, action: "grossiste_driver_repayment", entity: "user", entityId: input.driverId, metadata: { amount, method: input.method } });
  });
}

/** Abandon de tout ou partie de la dette : une charge, jamais décidée par le livreur lui-même. */
export async function writeOffDriverDebt(
  db: Database,
  input: { storeId: number; driverId: number; amount: number; reason: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "approve_actions");
  assertValidAmount(input.amount);
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("grossiste.errors.reason"));
  if (input.userId === input.driverId) throw new Error(t("grossiste.errors.ownDebt"));
  const amount = roundMoney(input.amount);
  await withTransaction(async () => {
    await assertOwed(db, input.storeId, input.driverId, amount);
    await db.insert(table).values({ storeId: input.storeId, driverId: input.driverId, kind: "writeoff", amount, note: reason, createdBy: input.userId });
    await logAction(db, { userId: input.userId, action: "grossiste_driver_writeoff", entity: "user", entityId: input.driverId, metadata: { amount, reason } });
  });
}

/** Saisie erronée : remboursement ou abandon annulé avec motif, la ligne reste. Un manque ne s'annule pas. */
export async function cancelDriverDebtMovement(
  db: Database,
  input: { movementId: number; reason: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "approve_actions");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("grossiste.errors.reason"));
  await withTransaction(async () => {
    const row = await db.select().from(table).where(eq(table.id, input.movementId)).get();
    if (!row || row.cancelledAt || row.kind === "shortfall") throw new Error(t("grossiste.errors.debtMovement"));
    await db.update(table).set({ cancelledAt: nowStamp(), cancelledBy: input.userId, cancelReason: reason }).where(eq(table.id, row.id)).run();
    if (row.kind === "repayment") {
      await db.insert(schema.payments).values({ referenceType: REPAYMENT_CANCEL, referenceId: row.id, method: row.method!, amount: row.amount, receivedBy: input.userId, storeId: row.storeId });
    }
    await logAction(db, { userId: input.userId, action: "grossiste_driver_debt_cancel", entity: "user", entityId: row.driverId, metadata: { amount: row.amount, reason } });
  });
}

registerBalanceAsset(`${GROSSISTE_MODULE_ID}-driver-debts`, async ({ db, utcTo }) => {
  const rows = await db.select().from(table).where(lte(table.createdAt, utcTo));
  const amount = roundMoney(rows.filter((r) => !r.cancelledAt || r.cancelledAt > utcTo).reduce((sum, r) => sum + signed(r), 0));
  return Math.abs(amount) > 0.005 ? { label: t("grossiste.debts.balanceLabel"), amount } : null;
});

/** Abandons de la période (une annulation reprend la charge à sa propre date). */
async function writeOffs(db: Database, utcFrom: string, utcTo: string, storeId?: number) {
  const rows = await db
    .select()
    .from(table)
    .where(and(eq(table.kind, "writeoff"), storeId ? eq(table.storeId, storeId) : undefined));
  const within = (at: string | null): at is string => at != null && at >= utcFrom && at <= utcTo;
  return rows.flatMap((r) => [
    ...(within(r.createdAt) ? [{ at: r.createdAt, id: r.id, amount: r.amount }] : []),
    ...(within(r.cancelledAt) ? [{ at: r.cancelledAt, id: r.id, amount: -r.amount }] : []),
  ]);
}

registerOtherIncome(`${GROSSISTE_MODULE_ID}-driver-debts`, async ({ db, utcFrom, utcTo }) => {
  const amount = roundMoney((await writeOffs(db, utcFrom, utcTo)).reduce((sum, w) => sum - w.amount, 0));
  return Math.abs(amount) > 0.005 ? [{ label: t("grossiste.debts.lossLabel"), amount }] : [];
});

// Comptes proposés (non validés par un comptable) : 421 pour la dette du personnel, 658 pour son abandon.
const debtAccount = (): JournalAccount => ({ code: "421", label: t("grossiste.debts.account") });

registerTreasuryEntries(`${GROSSISTE_MODULE_ID}-driver-debts`, async ({ db, utcFrom, utcTo, storeId }) => {
  const rows = await db.select().from(table).where(storeId ? eq(table.storeId, storeId) : undefined);
  const within = (at: string | null): at is string => at != null && at >= utcFrom && at <= utcTo;
  const entry = (at: string, id: number, method: string, amount: number) => ({
    at,
    piece: `LIV-${id}`,
    label: t("grossiste.debts.journalLabel"),
    method,
    amount,
    counterpart: debtAccount(),
  });
  return rows.flatMap((r) => {
    if (r.kind === "writeoff") return [];
    const sign = r.kind === "shortfall" ? -1 : 1;
    return [
      ...(within(r.createdAt) ? [entry(r.createdAt, r.id, r.method ?? "cash", sign * r.amount)] : []),
      ...(within(r.cancelledAt) ? [entry(r.cancelledAt, r.id, r.method ?? "cash", -sign * r.amount)] : []),
    ];
  });
});

registerMiscEntries(`${GROSSISTE_MODULE_ID}-driver-debts`, async ({ db, utcFrom, utcTo, storeId }) =>
  (await writeOffs(db, utcFrom, utcTo, storeId)).map((w) => {
    const loss = { code: "658", label: t("grossiste.debts.lossLabel") };
    return {
      at: w.at,
      piece: `LIV-${w.id}`,
      label: t("grossiste.debts.lossLabel"),
      debit: w.amount > 0 ? loss : debtAccount(),
      credit: w.amount > 0 ? debtAccount() : loss,
      amount: Math.abs(w.amount),
    };
  }),
);

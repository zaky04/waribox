import { roundMoney } from "../domain/money";
import { recordPaymentChannel, type MobileChannel } from "./paymentChannels";
import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { formatAmount, t } from "@gestion-boutique/i18n";
import { desc, eq } from "drizzle-orm";
import { logAction } from "./AuditService";
import { checkApproval, requireApproval, type ApprovalInput } from "./ApprovalService";
import { loadActorPermissions } from "../sync/workerApproval";
import { assertReplayTime } from "../sync/replay";
import { buildSyncEvent, emitSyncEvent, type DebtPaymentCreatedEventPayload } from "../sync/syncEvents";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { assertValidAmount } from "../domain/validation";

export async function listSupplierDebts(db: Database, storeId?: number) {
  const query = db.select().from(schema.supplierDebts).orderBy(desc(schema.supplierDebts.id));
  return storeId ? query.where(eq(schema.supplierDebts.storeId, storeId)) : query;
}

export async function listDebtPayments(db: Database, debtId: number) {
  return db
    .select()
    .from(schema.supplierDebtPayments)
    .where(eq(schema.supplierDebtPayments.debtId, debtId))
    .orderBy(desc(schema.supplierDebtPayments.id));
}

// Historique affiché sur l'écran Dettes : mêmes droit et cantonnement par boutique que la liste
// (une dette hors de la boutique courante est « introuvable »). Du plus récent au plus ancien.
export async function getDebtPaymentHistory(
  db: Database,
  debtId: number,
  actingPermissions: PermissionSet,
  storeId?: number,
) {
  requirePermission(actingPermissions, "manage_debts");
  const debt = await db.select().from(schema.supplierDebts).where(eq(schema.supplierDebts.id, debtId)).get();
  if (!debt || (storeId && debt.storeId !== storeId)) {
    throw new Error(t("coreErrors.debts.notFound"));
  }
  return db
    .select({
      id: schema.supplierDebtPayments.id,
      paidAt: schema.supplierDebtPayments.paidAt,
      amount: schema.supplierDebtPayments.amount,
      method: schema.supplierDebtPayments.method,
      userName: schema.users.fullName,
    })
    .from(schema.supplierDebtPayments)
    .leftJoin(schema.users, eq(schema.users.id, schema.supplierDebtPayments.paidBy))
    .where(eq(schema.supplierDebtPayments.debtId, debtId))
    .orderBy(desc(schema.supplierDebtPayments.paidAt), desc(schema.supplierDebtPayments.id));
}

// Mêmes modes que les dépenses (« à crédit » n'a pas de sens pour régler une dette).
export const DEBT_PAYMENT_METHODS = ["cash", "card", "mobile_money", "bank_transfer", "other"] as const;
export type DebtPaymentMethod = (typeof DEBT_PAYMENT_METHODS)[number];

export interface RecordDebtPaymentInput {
  debtId: number;
  amount: number;
  // Espèces par défaut, comme les dépenses. En espèces, l'argent sort du tiroir de l'utilisateur.
  method?: DebtPaymentMethod;
  userId: number;
  approval?: ApprovalInput;
  mobile?: MobileChannel;
}

export async function recordDebtPayment(
  db: Database,
  input: RecordDebtPaymentInput,
  actingPermissions: PermissionSet,
) {
  const method = assertDebtPayment(input, actingPermissions);
  // Un paiement fournisseur est une sortie d'argent : seuil d'approbation dédié.
  const approvedBy = await requireApproval(db, { kind: "payment", amount: input.amount, userId: input.userId, actingPermissions, approval: input.approval });

  // Même raison que recordCreditRepayment : lecture du solde et écritures dans
  // une seule transaction, sinon deux paiements simultanés dépassent la dette.
  const { updated, event } = await withTransaction(async () => {
    const done = await payDebtInTransaction(db, input, method, approvedBy);
    await recordPaymentChannel(db, method, { source: "debt_payment", sourceId: done.payment.id, channel: input.mobile, userId: input.userId });
    const payload: DebtPaymentCreatedEventPayload = {
      payment: {
        syncId: done.payment.syncId!,
        debtSyncId: done.updated.syncId!,
        amount: done.payment.amount,
        method,
        userId: input.userId,
        paidAt: done.payment.paidAt,
      },
    };
    return { updated: done.updated, event: buildSyncEvent("debtPayment.created", payload, { actorId: input.userId, approverId: approvedBy }) };
  });
  emitSyncEvent(event);
  return updated;
}

function assertDebtPayment(input: { amount: number; method?: DebtPaymentMethod }, actingPermissions: PermissionSet): DebtPaymentMethod {
  requirePermission(actingPermissions, "manage_debts");
  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    throw new Error(t("coreErrors.debts.amountPositive"));
  }
  assertValidAmount(input.amount);
  const method = input.method ?? "cash";
  if (!DEBT_PAYMENT_METHODS.includes(method)) {
    throw new Error(t("coreErrors.debts.invalidMethod"));
  }
  return method;
}

/** Maître : rejoue un règlement de dette fait sur un appareil relié, dans la transaction de l'appelant. */
export async function replayDebtPayment(db: Database, payload: DebtPaymentCreatedEventPayload, verifiedApproverId: number | null): Promise<void> {
  const { payment } = payload;
  if (await db.select({ id: schema.supplierDebtPayments.id }).from(schema.supplierDebtPayments).where(eq(schema.supplierDebtPayments.syncId, payment.syncId)).get()) return;
  const debt = await db.select({ id: schema.supplierDebts.id }).from(schema.supplierDebts).where(eq(schema.supplierDebts.syncId, payment.debtSyncId)).get();
  if (!debt) throw new Error(t("coreErrors.debts.notFound"));
  const input = { debtId: debt.id, amount: payment.amount, method: payment.method as DebtPaymentMethod, userId: payment.userId };
  const actingPermissions = await loadActorPermissions(db, payment.userId);
  const method = assertDebtPayment(input, actingPermissions);
  const approvedBy = await checkApproval(db, { kind: "payment", amount: input.amount, userId: input.userId, actingPermissions, verifiedApproverId });
  await payDebtInTransaction(db, input, method, approvedBy, { syncId: payment.syncId, paidAt: assertReplayTime(payment.paidAt) });
}

async function payDebtInTransaction(
  db: Database,
  input: { debtId: number; amount: number; userId: number },
  method: DebtPaymentMethod,
  approvedBy: number | null,
  replay?: { syncId: string; paidAt: string },
) {
  const debt = await db
    .select()
    .from(schema.supplierDebts)
    .where(eq(schema.supplierDebts.id, input.debtId))
    .get();

  if (!debt) {
    throw new Error(t("coreErrors.debts.notFound"));
  }
  if (input.amount > debt.remainingBalance + 0.005) {
    throw new Error(t("coreErrors.common.amountExceedsBalance", { balance: formatAmount(debt.remainingBalance) }));
  }

  const payment = await db.insert(schema.supplierDebtPayments).values({
    debtId: input.debtId,
    amount: input.amount,
    paidBy: input.userId,
    method,
    ...(replay ?? {}),
  }).returning().get();

  const remainingBalance = Math.max(0, roundMoney(debt.remainingBalance - input.amount));
  const status = remainingBalance <= 0 ? "settled" : "partial";

  const updated = await db
    .update(schema.supplierDebts)
    .set({ remainingBalance, status })
    .where(eq(schema.supplierDebts.id, input.debtId))
    .returning()
    .get();

  await logAction(db, {
    userId: input.userId,
    action: "record_debt_payment",
    entity: "supplier_debt",
    entityId: debt.id,
    metadata: { amount: input.amount, method, remainingBalance, approvedBy },
  });

  return { updated, payment };
}

import { roundMoney } from "../domain/money";
import { recordPaymentChannel, type MobileChannel } from "./paymentChannels";
import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { formatAmount, t } from "@gestion-boutique/i18n";
import { desc, eq } from "drizzle-orm";
import { logAction } from "./AuditService";
import { requireAnyPermission, requirePermission, type PermissionSet } from "../domain/permissions";
import { assertValidAmount } from "../domain/validation";
import { loadActorPermissions } from "../sync/workerApproval";
import { assertReplayTime } from "../sync/replay";
import { buildSyncEvent, emitSyncEvent, type CreditRepaymentCreatedEventPayload } from "../sync/syncEvents";

export async function listCustomerCredits(db: Database, storeId?: number) {
  const query = db.select().from(schema.customerCredits).orderBy(desc(schema.customerCredits.id));
  return storeId ? query.where(eq(schema.customerCredits.storeId, storeId)) : query;
}

// Prédicat partagé "en retard" (créance non soldée dont l'échéance est
// dépassée) — utilisé à la fois par le Dashboard (compteur) et CreditsPage
// (bouton de relance WhatsApp), pour éviter que les deux dérivent avec des
// définitions légèrement différentes.
export function isCreditOverdue(
  credit: { status: string; dueDate: string | null },
  today: string = new Date().toISOString().slice(0, 10),
): boolean {
  return credit.status !== "settled" && !!credit.dueDate && credit.dueDate < today;
}

export async function listCreditRepayments(db: Database, creditId: number) {
  return db
    .select()
    .from(schema.creditRepayments)
    .where(eq(schema.creditRepayments.creditId, creditId))
    .orderBy(desc(schema.creditRepayments.id));
}

// Historique affiché sur l'écran Créances : mêmes droit et cantonnement par boutique que la liste.
// `reducedWithoutPayment` = part du montant initial effacée sans encaissement (retour de marchandise,
// annulation d'un ticket) : sans elle, l'historique ne recouperait pas le solde restant.
export async function getCreditRepaymentHistory(
  db: Database,
  creditId: number,
  actingPermissions: PermissionSet,
  storeId?: number,
) {
  requirePermission(actingPermissions, "manage_credits");
  const credit = await db.select().from(schema.customerCredits).where(eq(schema.customerCredits.id, creditId)).get();
  if (!credit || (storeId && credit.storeId !== storeId)) {
    throw new Error(t("coreErrors.credits.notFound"));
  }
  const payments = await db
    .select({
      id: schema.creditRepayments.id,
      paidAt: schema.creditRepayments.paidAt,
      amount: schema.creditRepayments.amount,
      method: schema.creditRepayments.method,
      userName: schema.users.fullName,
    })
    .from(schema.creditRepayments)
    .leftJoin(schema.users, eq(schema.users.id, schema.creditRepayments.receivedBy))
    .where(eq(schema.creditRepayments.creditId, creditId))
    .orderBy(desc(schema.creditRepayments.paidAt), desc(schema.creditRepayments.id));
  const paid = payments.reduce((sum, p) => sum + p.amount, 0);
  const reducedWithoutPayment = Math.max(0, roundMoney(credit.originalAmount - credit.remainingBalance - paid));
  return { payments, reducedWithoutPayment };
}

export interface RecordCreditRepaymentInput {
  creditId: number;
  amount: number;
  method?: string;
  userId: number;
  /** Compte mobile qui reçoit (voir paymentChannels.ts). */
  mobile?: MobileChannel;
}

// Accessible depuis Créances (manage_credits) ET depuis le suivi des tickets
// de service (manage_service_orders, pour régler une créance née d'un ticket
// partiellement payé) — une seule des deux permissions suffit, voir
// requireAnyPermission.
export async function recordCreditRepayment(
  db: Database,
  input: RecordCreditRepaymentInput,
  actingPermissions: PermissionSet,
  /** Écritures d'un module dans la MÊME transaction (ex. dette encaissée en tournée). Un refus annule le règlement. */
  alongside?: (repayment: { id: number; amount: number }) => Promise<void>,
) {
  assertRepayment(input, actingPermissions);

  // Lecture du solde, contrôle et écritures dans UNE transaction : sinon deux
  // règlements simultanés lisaient le même solde, passaient tous deux le contrôle
  // « ne dépasse pas le solde », et encaissaient plus que la créance ; une
  // erreur au milieu laissait aussi un règlement sans mise à jour de la créance.
  const { updated, event } = await withTransaction(async () => {
    const done = await repayInTransaction(db, input);
    const { repayment } = done;
    await recordPaymentChannel(db, repayment.method, { source: "credit_repayment", sourceId: repayment.id, channel: input.mobile, userId: input.userId });
    await alongside?.(repayment);
    const payload: CreditRepaymentCreatedEventPayload = {
      repayment: {
        syncId: repayment.syncId!,
        creditSyncId: done.updated.syncId!,
        amount: repayment.amount,
        method: repayment.method!,
        userId: input.userId,
        paidAt: repayment.paidAt,
      },
    };
    return { updated: done.updated, event: buildSyncEvent("creditRepayment.created", payload, { actorId: input.userId }) };
  });
  emitSyncEvent(event);
  return updated;
}

function assertRepayment(input: { amount: number }, actingPermissions: PermissionSet) {
  requireAnyPermission(actingPermissions, ["manage_credits", "manage_service_orders"]);
  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    throw new Error(t("coreErrors.credits.amountPositive"));
  }
  assertValidAmount(input.amount);
}

/** Maître : rejoue un règlement de créance fait sur un appareil relié, dans la transaction de l'appelant. */
export async function replayCreditRepayment(db: Database, payload: CreditRepaymentCreatedEventPayload): Promise<void> {
  const { repayment } = payload;
  if (await db.select({ id: schema.creditRepayments.id }).from(schema.creditRepayments).where(eq(schema.creditRepayments.syncId, repayment.syncId)).get()) return;
  const credit = await db.select({ id: schema.customerCredits.id }).from(schema.customerCredits).where(eq(schema.customerCredits.syncId, repayment.creditSyncId)).get();
  if (!credit) throw new Error(t("coreErrors.credits.notFound"));
  const input = { creditId: credit.id, amount: repayment.amount, method: repayment.method, userId: repayment.userId };
  assertRepayment(input, await loadActorPermissions(db, repayment.userId));
  await repayInTransaction(db, input, { syncId: repayment.syncId, paidAt: assertReplayTime(repayment.paidAt) });
}

async function repayInTransaction(db: Database, input: RecordCreditRepaymentInput, replay?: { syncId: string; paidAt: string }) {
  const credit = await db
    .select()
    .from(schema.customerCredits)
    .where(eq(schema.customerCredits.id, input.creditId))
    .get();

  if (!credit) {
    throw new Error(t("coreErrors.credits.notFound"));
  }
  if (input.amount > credit.remainingBalance + 0.005) {
    throw new Error(t("coreErrors.common.amountExceedsBalance", { balance: formatAmount(credit.remainingBalance) }));
  }

  // Espèces par défaut, comme le tiroir-caisse et le journal comptent un règlement sans mode.
  const method = input.method ?? "cash";
  const repayment = await db.insert(schema.creditRepayments).values({
    creditId: input.creditId,
    amount: input.amount,
    method,
    // Qui a encaissé, et où : permet de rapprocher le règlement du tiroir-caisse.
    receivedBy: input.userId,
    storeId: credit.storeId,
    ...(replay ?? {}),
  }).returning().get();

  const remainingBalance = Math.max(0, roundMoney(credit.remainingBalance - input.amount));
  const status = remainingBalance <= 0 ? "settled" : "partial";

  const updated = await db
    .update(schema.customerCredits)
    .set({ remainingBalance, status })
    .where(eq(schema.customerCredits.id, input.creditId))
    .returning()
    .get();

  // La vente (ou le ticket de service) d'origine était « partielle »/« à crédit » :
  // une fois la créance soldée elle est payée. Sans ça elle restait « impayée »
  // dans l'historique et les filtres de Journaux/Historique des ventes.
  if (status === "settled") {
    if (credit.saleId != null) {
      await db.update(schema.sales).set({ paymentStatus: "paid" }).where(eq(schema.sales.id, credit.saleId)).run();
    }
    if (credit.serviceOrderId != null) {
      await db.update(schema.serviceOrders).set({ paymentStatus: "paid" }).where(eq(schema.serviceOrders.id, credit.serviceOrderId)).run();
    }
  }

  await logAction(db, {
    userId: input.userId,
    action: "record_credit_repayment",
    entity: "customer_credit",
    entityId: credit.id,
    metadata: { amount: input.amount, method, remainingBalance },
  });

  return { updated, repayment };
}

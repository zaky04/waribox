import type { Database } from "@gestion-boutique/database";
import { recordPaymentChannel, type MobileChannel } from "./paymentChannels";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, inArray, isNull, lte, notInArray, sql } from "drizzle-orm";
import { localDayEndUtc, utcToLocalDay } from "../domain/localDay";
import { roundMoney } from "../domain/money";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { assertMasterOnly } from "../domain/relayGuard";
import { assertValidAmount } from "../domain/validation";
import { VAT_PAYMENT_CANCEL_KIND, VAT_PAYMENT_KIND } from "../domain/vatPaymentKinds";
import { logAction } from "./AuditService";

// Versements de TVA à l'État. Réservés au Maître (non répliqués). Un versement réduit la « TVA due » et la
// trésorerie ; il n'est jamais une charge. Une erreur de saisie s'annule avec un motif : rien n'est effacé, une
// ligne de paiement inverse et une écriture inverse sont ajoutées à la date de l'annulation.

export const VAT_PAYMENT_METHODS = ["cash", "card", "mobile_money", "bank_transfer"] as const;
export type VatPaymentMethod = (typeof VAT_PAYMENT_METHODS)[number];

export type VatPayment = typeof schema.vatPayments.$inferSelect;

export interface RecordVatPaymentInput {
  // Jours locaux « AAAA-MM-JJ ».
  paymentDate: string;
  periodFrom: string;
  periodTo: string;
  amount: number;
  method: string;
  note?: string;
  userId: number;
  storeId: number;
  mobile?: MobileChannel;
}

function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function nowSql(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

export async function recordVatPayment(db: Database, input: RecordVatPaymentInput, actingPermissions: PermissionSet): Promise<VatPayment> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_vat_payments");
  assertValidAmount(input.amount);
  if (!VAT_PAYMENT_METHODS.includes(input.method as VatPaymentMethod)) throw new Error(t("coreErrors.vatPayments.invalidMethod"));
  if (![input.paymentDate, input.periodFrom, input.periodTo].every(isDay)) throw new Error(t("coreErrors.vatPayments.invalidDate"));
  if (input.paymentDate > utcToLocalDay(nowSql())) throw new Error(t("coreErrors.vatPayments.futureDate"));
  if (input.periodFrom > input.periodTo) throw new Error(t("coreErrors.vatPayments.invalidPeriod"));
  const amount = roundMoney(input.amount);

  return withTransaction(async () => {
    const payment = await db
      .insert(schema.vatPayments)
      .values({
        paymentDate: input.paymentDate,
        periodFrom: input.periodFrom,
        periodTo: input.periodTo,
        amount,
        method: input.method,
        note: input.note?.trim() || null,
        storeId: input.storeId,
        createdBy: input.userId,
      })
      .returning()
      .get();
    // Comme pour les dépenses : la trésorerie rattache le mouvement à la date du versement, pas à celle de saisie.
    const paid = await db.insert(schema.payments).values({
      referenceType: VAT_PAYMENT_KIND,
      referenceId: payment.id,
      method: input.method,
      amount,
      receivedBy: input.userId,
      storeId: input.storeId,
      createdAt: `${input.paymentDate} 12:00:00`,
    }).returning({ id: schema.payments.id }).get();
    await recordPaymentChannel(db, input.method, { source: "payment", sourceId: paid.id, channel: input.mobile, userId: input.userId });
    await logAction(db, {
      userId: input.userId,
      action: "record_vat_payment",
      entity: "vat_payment",
      entityId: payment.id,
      metadata: { amount, method: input.method, paymentDate: input.paymentDate, periodFrom: input.periodFrom, periodTo: input.periodTo },
    });
    return payment;
  });
}

export async function cancelVatPayment(db: Database, input: { id: number; reason: string; userId: number }, actingPermissions: PermissionSet): Promise<VatPayment> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_vat_payments");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("coreErrors.vatPayments.cancelReasonRequired"));

  return withTransaction(async () => {
    const current = await db.select().from(schema.vatPayments).where(eq(schema.vatPayments.id, input.id)).get();
    if (!current) throw new Error(t("coreErrors.vatPayments.notFound"));
    if (current.cancelledAt) throw new Error(t("coreErrors.vatPayments.alreadyCancelled"));
    const cancelledAt = nowSql();
    const updated = await db
      .update(schema.vatPayments)
      .set({ cancelledAt, cancelledBy: input.userId, cancelReason: reason })
      .where(and(eq(schema.vatPayments.id, input.id), isNull(schema.vatPayments.cancelledAt)))
      .returning()
      .get();
    await db.insert(schema.payments).values({
      referenceType: VAT_PAYMENT_CANCEL_KIND,
      referenceId: current.id,
      method: current.method,
      amount: current.amount,
      receivedBy: input.userId,
      storeId: current.storeId,
      createdAt: cancelledAt,
    });
    await logAction(db, {
      userId: input.userId,
      action: "cancel_vat_payment",
      entity: "vat_payment",
      entityId: current.id,
      metadata: { amount: current.amount, reason },
    });
    return updated;
  });
}

export interface VatPaymentRow extends VatPayment {
  createdByName: string | null;
  cancelledByName: string | null;
}

/** Tous les versements, annulés compris, du plus récent au plus ancien. */
export async function listVatPayments(db: Database): Promise<VatPaymentRow[]> {
  const rows = await db.select().from(schema.vatPayments).orderBy(desc(schema.vatPayments.paymentDate), desc(schema.vatPayments.id));
  const users = await db.select({ id: schema.users.id, fullName: schema.users.fullName }).from(schema.users);
  const name = new Map(users.map((u) => [u.id, u.fullName] as const));
  return rows.map((r) => ({
    ...r,
    createdByName: r.createdBy != null ? (name.get(r.createdBy) ?? null) : null,
    cancelledByName: r.cancelledBy != null ? (name.get(r.cancelledBy) ?? null) : null,
  }));
}

export interface VatPosition {
  // Depuis l'origine jusqu'à la date : TVA collectée (mêmes pièces que les comptes 443x), versée, et reste dû.
  collected: number;
  paid: number;
  due: number;
}

export async function getVatPosition(db: Database, asOfDate: string): Promise<VatPosition> {
  const end = localDayEndUtc(asOfDate.slice(0, 10));
  const [sales, orders, refunds, payments] = await Promise.all([
    db
      .select({ tax: sql<number>`COALESCE(SUM(${schema.sales.taxTotal}), 0)` })
      .from(schema.sales)
      .where(and(lte(schema.sales.createdAt, end), notInArray(schema.sales.status, ["cancelled", "draft"])))
      .get(),
    db
      .select({ tax: sql<number>`COALESCE(SUM(${schema.serviceOrders.taxTotal}), 0)` })
      .from(schema.serviceOrders)
      .where(and(lte(schema.serviceOrders.createdAt, end), isNull(schema.serviceOrders.cancelledAt)))
      .get(),
    db
      .select({ tax: sql<number>`COALESCE(SUM(${schema.refunds.taxTotal}), 0)` })
      .from(schema.refunds)
      .where(lte(schema.refunds.createdAt, end))
      .get(),
    db
      .select({ type: schema.payments.referenceType, amount: sql<number>`SUM(${schema.payments.amount})` })
      .from(schema.payments)
      .where(and(inArray(schema.payments.referenceType, [VAT_PAYMENT_KIND, VAT_PAYMENT_CANCEL_KIND]), lte(schema.payments.createdAt, end)))
      .groupBy(schema.payments.referenceType),
  ]);
  const collected = roundMoney((sales?.tax ?? 0) + (orders?.tax ?? 0) - (refunds?.tax ?? 0));
  const paid = roundMoney(payments.reduce((sum, p) => sum + (p.type === VAT_PAYMENT_KIND ? Number(p.amount) : -Number(p.amount)), 0));
  return { collected, paid, due: roundMoney(collected - paid) };
}

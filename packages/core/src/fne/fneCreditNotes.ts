import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { logAction } from "../services/AuditService";
import { emitFneQueued } from "./fneEvents";

// Suivi des avoirs FNE par une personne : ceux que la file ne peut pas (ou ne doit pas) envoyer seule.

export type FneCreditNoteStatus = "pending" | "sending" | "certified" | "failed" | "uncertain" | "manual";

export interface FneCreditNote {
  refundId: number;
  saleId: number;
  saleNumber: string;
  invoiceReference: string | null;
  total: number;
  createdAt: string;
  status: FneCreditNoteStatus;
  reference: string | null;
  error: string | null;
}

const columns = {
  refundId: schema.refunds.id,
  saleId: schema.refunds.saleId,
  saleNumber: schema.sales.number,
  invoiceReference: schema.sales.fneReference,
  total: schema.refunds.total,
  createdAt: schema.refunds.createdAt,
  status: schema.refunds.fneStatus,
  reference: schema.refunds.fneReference,
  error: schema.refunds.fneError,
};

/** Avoirs non certifiés, les plus récents d'abord. */
export async function listOpenFneCreditNotes(db: Database): Promise<FneCreditNote[]> {
  const rows = await db
    .select(columns)
    .from(schema.refunds)
    .innerJoin(schema.sales, eq(schema.sales.id, schema.refunds.saleId))
    .where(inArray(schema.refunds.fneStatus, ["pending", "sending", "failed", "uncertain", "manual"]))
    .orderBy(desc(schema.refunds.id));
  return rows as FneCreditNote[];
}

/** État des avoirs des ventes données (historique des ventes). */
export async function listFneCreditNotesBySale(db: Database, saleIds: number[]): Promise<Map<number, FneCreditNote[]>> {
  const result = new Map<number, FneCreditNote[]>();
  for (let start = 0; start < saleIds.length; start += 500) {
    const rows = (await db
      .select(columns)
      .from(schema.refunds)
      .innerJoin(schema.sales, eq(schema.sales.id, schema.refunds.saleId))
      .where(and(inArray(schema.refunds.saleId, saleIds.slice(start, start + 500)), isNotNull(schema.refunds.fneStatus)))) as FneCreditNote[];
    for (const row of rows) result.set(row.saleId, [...(result.get(row.saleId) ?? []), row]);
  }
  return result;
}

async function openCreditNote(db: Database, refundId: number, allowed: FneCreditNoteStatus[]) {
  const refund = await db.select().from(schema.refunds).where(eq(schema.refunds.id, refundId)).get();
  if (!refund || !allowed.includes(refund.fneStatus as FneCreditNoteStatus)) {
    throw new Error(t("coreErrors.fne.creditNoteNotOpen"));
  }
  return refund;
}

/** Renvoyer un avoir. Pour un envoi « incertain », seulement après avoir vérifié sur la FNE qu'il n'existe pas. */
export async function retryFneCreditNote(db: Database, refundId: number, userId: number, actingPermissions: PermissionSet): Promise<void> {
  requirePermission(actingPermissions, "manage_refunds");
  await withTransaction(async () => {
    const refund = await openCreditNote(db, refundId, ["failed", "uncertain", "manual"]);
    await db.update(schema.refunds).set({ fneStatus: "pending", fneError: null }).where(eq(schema.refunds.id, refundId)).run();
    await logAction(db, { userId, action: "retry_fne_credit_note", entity: "refund", entityId: refundId, metadata: { previousStatus: refund.fneStatus } });
  });
  emitFneQueued();
}

/** L'avoir a été établi sur la plateforme FNE : on enregistre son numéro, sans rien envoyer. */
export async function recordFneCreditNoteReference(
  db: Database,
  refundId: number,
  reference: string,
  userId: number,
  actingPermissions: PermissionSet,
): Promise<void> {
  requirePermission(actingPermissions, "manage_refunds");
  const cleaned = reference.trim();
  if (!cleaned) throw new Error(t("coreErrors.fne.referenceRequired"));
  await withTransaction(async () => {
    await openCreditNote(db, refundId, ["pending", "failed", "uncertain", "manual"]);
    await db
      .update(schema.refunds)
      .set({ fneStatus: "certified", fneReference: cleaned, fneError: null, fneCertifiedAt: new Date().toISOString() })
      .where(eq(schema.refunds.id, refundId))
      .run();
    await logAction(db, { userId, action: "record_fne_credit_note", entity: "refund", entityId: refundId, metadata: { reference: cleaned } });
  });
}

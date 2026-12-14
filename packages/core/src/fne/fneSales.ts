import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { desc, eq, inArray } from "drizzle-orm";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { assertMasterOnly } from "../domain/relayGuard";
import { logAction } from "../services/AuditService";
import { emitFneQueued } from "./fneEvents";

// Suivi par une personne des certifications de vente refusées ou « incertaines » (réponse de la DGI perdue).

export interface OpenFneSale {
  saleId: number;
  saleNumber: string;
  total: number;
  createdAt: string;
  status: "failed" | "uncertain";
  error: string | null;
}

/** Ventes refusées ou incertaines, les plus récentes d'abord. */
export async function listOpenFneSales(db: Database): Promise<OpenFneSale[]> {
  const rows = await db
    .select({
      saleId: schema.sales.id,
      saleNumber: schema.sales.number,
      total: schema.sales.total,
      createdAt: schema.sales.createdAt,
      status: schema.sales.fneStatus,
      error: schema.sales.fneError,
    })
    .from(schema.sales)
    .where(inArray(schema.sales.fneStatus, ["failed", "uncertain"]))
    .orderBy(desc(schema.sales.id));
  return rows as OpenFneSale[];
}

async function openSale(db: Database, saleId: number) {
  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, saleId)).get();
  if (!sale || (sale.fneStatus !== "failed" && sale.fneStatus !== "uncertain")) {
    throw new Error(t("coreErrors.fne.saleNotOpen"));
  }
  return sale;
}

/** Renvoyer une facture. Pour un envoi « incertain », seulement après avoir vérifié sur la FNE qu'elle n'existe pas. */
export async function retryFneCertification(db: Database, saleId: number, userId: number, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_settings");
  await withTransaction(async () => {
    const sale = await openSale(db, saleId);
    await db.update(schema.sales).set({ fneStatus: "pending", fneError: null }).where(eq(schema.sales.id, saleId)).run();
    const queued = await db.select({ id: schema.fneQueue.id }).from(schema.fneQueue).where(eq(schema.fneQueue.saleId, saleId)).get();
    if (!queued) await db.insert(schema.fneQueue).values({ saleId }).run();
    await logAction(db, { userId, action: "retry_fne_invoice", entity: "sale", entityId: saleId, metadata: { previousStatus: sale.fneStatus } });
  });
  emitFneQueued();
}

/**
 * La facture existe sur la plateforme FNE : on enregistre son numéro, sans rien envoyer. Les identifiants DGI des
 * lignes restent inconnus : un remboursement ultérieur donnera un avoir à établir à la main.
 */
export async function recordFneSaleReference(
  db: Database,
  saleId: number,
  reference: string,
  userId: number,
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_settings");
  const cleaned = reference.trim();
  if (!cleaned) throw new Error(t("coreErrors.fne.invoiceReferenceRequired"));
  await withTransaction(async () => {
    await openSale(db, saleId);
    await db
      .update(schema.sales)
      .set({ fneStatus: "certified", fneReference: cleaned, fneError: null, fneCertifiedAt: new Date().toISOString() })
      .where(eq(schema.sales.id, saleId))
      .run();
    await db.delete(schema.fneQueue).where(eq(schema.fneQueue.saleId, saleId)).run();
    await logAction(db, { userId, action: "record_fne_invoice", entity: "sale", entityId: saleId, metadata: { reference: cleaned } });
  });
  // Des avoirs attendaient peut-être cette facture.
  emitFneQueued();
}

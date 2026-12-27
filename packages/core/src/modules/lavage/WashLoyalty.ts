import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, gt, inArray, isNotNull, ne } from "drizzle-orm";
import { inChunks } from "../../domain/periodReads";
import { assertMasterOnly } from "../../domain/relayGuard";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { logAction } from "../../services/AuditService";
import { getSettings } from "../../services/SettingsService";

// « Tous les N lavages, un offert. » Le véhicule est reconnu à son immatriculation (à défaut au client). Offert : une
// unité de la prestation la plus chère du ticket. Rien n'est stocké : le compte se relit dans les tickets encaissés
// depuis l'activation du programme (un lavage entièrement remboursé ne compte pas).

/** Immatriculation comparée sans espaces, tirets ni casse. */
export function normalizePlate(plate: string): string {
  return plate.replace(/[\s-]/g, "").toUpperCase();
}

/** Tout l'argent d'une vente a été rendu (une vente à zéro : tous ses articles). */
export async function isFullyRefunded(db: Database, saleId: number): Promise<boolean> {
  const sale = (await db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, saleId)).get())!;
  const refunds = await db.select({ id: schema.refunds.id, total: schema.refunds.total }).from(schema.refunds).where(eq(schema.refunds.saleId, saleId));
  if (sale.total > 1e-6) return refunds.reduce((sum, r) => sum + r.total, 0) >= sale.total - 1e-6;
  if (refunds.length === 0) return false;
  const sold = await db.select({ quantity: schema.saleItems.quantity }).from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId));
  const back = await db.select({ quantity: schema.refundItems.quantity }).from(schema.refundItems).where(inArray(schema.refundItems.refundId, refunds.map((r) => r.id)));
  return back.reduce((sum, r) => sum + r.quantity, 0) >= sold.reduce((sum, r) => sum + r.quantity, 0) - 1e-9;
}

export interface WashLoyalty {
  /** Le programme : un lavage offert tous les `every`. */
  every: number;
  /** Lavages payés depuis le dernier offert. */
  paid: number;
  /** Ce lavage-ci est offert. */
  free: boolean;
}

/** Où en est ce véhicule ; null sans programme, ou s'il n'est pas reconnaissable (ni immatriculation ni client). */
export async function getWashLoyalty(
  db: Database,
  ticket: { id?: number; plate: string | null; customerId: number | null },
): Promise<WashLoyalty | null> {
  const settings = await getSettings(db);
  const every = settings.washFreeEvery;
  if (every < 2) return null;
  const plate = ticket.plate ? normalizePlate(ticket.plate) : "";
  const byPlate = plate.length >= 3;
  if (!byPlate && ticket.customerId == null) return null;
  const rows = await db
    .select({ id: schema.washTickets.id, plate: schema.washTickets.plate, customerId: schema.washTickets.customerId, saleId: schema.washTickets.saleId, free: schema.washTickets.freeAmount })
    .from(schema.washTickets)
    .innerJoin(schema.sales, eq(schema.sales.id, schema.washTickets.saleId))
    .where(and(isNotNull(schema.washTickets.saleId), ne(schema.washTickets.status, "cancelled"), gt(schema.sales.id, settings.washFreeAfterSaleId ?? 0)))
    .orderBy(asc(schema.sales.id));
  const mine = rows.filter(
    (r) => r.id !== ticket.id && (byPlate ? !!r.plate && normalizePlate(r.plate) === plate : !r.plate && r.customerId === ticket.customerId),
  );
  const refunded = new Set(
    (await inChunks(mine.map((r) => r.saleId!), (ids) => db.select({ saleId: schema.refunds.saleId }).from(schema.refunds).where(inArray(schema.refunds.saleId, ids)))).map(
      (r) => r.saleId,
    ),
  );
  let paid = 0;
  for (const row of mine) {
    if (refunded.has(row.saleId!) && (await isFullyRefunded(db, row.saleId!))) continue;
    paid = row.free != null ? 0 : paid + 1;
  }
  return { every, paid, free: paid >= every - 1 };
}

/** La ligne réservée dont une unité est offerte : la plus chère (la première en cas d'égalité). */
export function freeLineIndex(booked: { variantId: number }[], priceOf: (variantId: number) => number): number {
  return booked.reduce((best, line, i) => (priceOf(line.variantId) > priceOf(booked[best]!.variantId) ? i : best), 0);
}

/** Règle le programme (0 = aucun). Le compte repart de l'activation : les anciens lavages n'ouvrent pas de droit. */
export async function setWashLoyalty(db: Database, input: { every: number; userId: number }, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_settings");
  if (!Number.isInteger(input.every) || (input.every !== 0 && (input.every < 2 || input.every > 100))) throw new Error(t("lavage.errors.freeEvery"));
  await withTransaction(async () => {
    const settings = await getSettings(db);
    const last = await db.select({ id: schema.sales.id }).from(schema.sales).orderBy(desc(schema.sales.id)).limit(1).get();
    const since = input.every === 0 ? null : settings.washFreeEvery >= 2 ? settings.washFreeAfterSaleId : (last?.id ?? 0);
    await db.update(schema.businessSettings).set({ washFreeEvery: input.every, washFreeAfterSaleId: since }).where(eq(schema.businessSettings.id, settings.id));
    await logAction(db, { userId: input.userId, action: "set_wash_loyalty", entity: "settings", entityId: settings.id, metadata: { after: input.every } });
  });
}

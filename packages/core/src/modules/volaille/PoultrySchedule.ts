import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, inArray, isNull, lte } from "drizzle-orm";
import { isAlertSeverity, meetsSeverity, type AlertSeverity } from "../../domain/alertChannel";
import { todayISO } from "../../domain/expiry";
import { inChunks } from "../../domain/periodReads";
import type { PermissionSet } from "../../domain/permissions";
import { enqueueAlert } from "../../services/AlertService";
import { logAction } from "../../services/AuditService";
import { checkDay, guard, openFlock } from "./PoultryService";

// Calendrier de vaccination et de soins. L'application n'en propose aucun : chaque ligne est saisie par l'éleveur
// (sur le conseil de son vétérinaire) ; elle rappelle seulement ce qui arrive à échéance.

export type FlockCare = typeof schema.poultrySchedule.$inferSelect;

export async function listCare(db: Database, flockIds: number[]): Promise<FlockCare[]> {
  const rows = await inChunks(flockIds, (ids) =>
    db.select().from(schema.poultrySchedule).where(and(inArray(schema.poultrySchedule.flockId, ids), isNull(schema.poultrySchedule.cancelledAt))),
  );
  return rows.sort((a, b) => a.dueDay.localeCompare(b.dueDay) || a.id - b.id);
}

export async function planFlockCare(
  db: Database,
  input: { flockId: number; name: string; dueDay: string; note?: string; userId?: number },
  actingPermissions: PermissionSet,
): Promise<FlockCare> {
  guard(actingPermissions);
  const name = input.name.trim();
  if (!name) throw new Error(t("volaille.errors.careNameRequired"));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dueDay) || Number.isNaN(Date.parse(input.dueDay))) throw new Error(t("volaille.errors.careDayInvalid"));
  return withTransaction(async () => {
    const { flock } = await openFlock(db, input.flockId);
    if (input.dueDay < flock.arrivalDate) throw new Error(t("volaille.errors.beforeArrival"));
    const care = await db
      .insert(schema.poultrySchedule)
      .values({ flockId: flock.id, name, dueDay: input.dueDay, note: input.note?.trim() || null, createdBy: input.userId })
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "plan_poultry_care", entity: "poultry_flock", entityId: flock.id, metadata: { name, dueDay: input.dueDay } });
    return care;
  });
}

/** Modifie une ligne du calendrier d'une bande ouverte, relue dans la transaction. */
async function changeCare(
  db: Database,
  careId: number,
  values: (care: FlockCare, arrivalDate: string) => Partial<FlockCare>,
  action: "complete_poultry_care" | "reopen_poultry_care" | "cancel_poultry_care",
  userId: number | undefined,
): Promise<void> {
  await withTransaction(async () => {
    const care = await db.select().from(schema.poultrySchedule).where(eq(schema.poultrySchedule.id, careId)).get();
    if (!care || care.cancelledAt) throw new Error(t("volaille.errors.careNotFound"));
    const { flock } = await openFlock(db, care.flockId);
    await db.update(schema.poultrySchedule).set(values(care, flock.arrivalDate)).where(eq(schema.poultrySchedule.id, care.id)).run();
    await logAction(db, { userId, action, entity: "poultry_flock", entityId: flock.id, metadata: { name: care.name, dueDay: care.dueDay } });
  });
}

export async function completeFlockCare(db: Database, input: { careId: number; day: string; userId?: number }, actingPermissions: PermissionSet): Promise<void> {
  guard(actingPermissions);
  await changeCare(
    db,
    input.careId,
    (care, arrivalDate) => {
      if (care.doneDay) throw new Error(t("volaille.errors.careAlreadyDone"));
      checkDay(input.day, arrivalDate);
      return { doneDay: input.day, doneBy: input.userId ?? null };
    },
    "complete_poultry_care",
    input.userId,
  );
}

export async function reopenFlockCare(db: Database, input: { careId: number; userId?: number }, actingPermissions: PermissionSet): Promise<void> {
  guard(actingPermissions);
  await changeCare(db, input.careId, () => ({ doneDay: null, doneBy: null }), "reopen_poultry_care", input.userId);
}

/** Retire un soin prévu (saisi par erreur) ; la ligne reste en base. */
export async function cancelFlockCare(db: Database, input: { careId: number; userId?: number }, actingPermissions: PermissionSet): Promise<void> {
  guard(actingPermissions);
  await changeCare(db, input.careId, () => ({ cancelledAt: new Date().toISOString().replace("T", " ").slice(0, 19) }), "cancel_poultry_care", input.userId);
}

/**
 * Met en file UNE alerte par soin, la veille de son échéance ou dès qu'elle est passée, tant qu'il n'est pas fait.
 * Sur le Maître ou en mode Solo seulement (le calendrier n'est pas répliqué).
 */
export async function collectPoultryCareAlerts(db: Database, options: { minSeverity: AlertSeverity; businessName?: string | null }): Promise<number> {
  const severity: AlertSeverity = "warning";
  if (!isAlertSeverity(options.minSeverity) || !meetsSeverity(severity, options.minSeverity)) return 0;
  const tomorrow = new Date(Date.parse(todayISO()) + 86_400_000).toISOString().slice(0, 10);
  const due = await db
    .select({ care: schema.poultrySchedule, flock: schema.poultryFlocks.name })
    .from(schema.poultrySchedule)
    .innerJoin(schema.poultryFlocks, eq(schema.poultryFlocks.id, schema.poultrySchedule.flockId))
    .where(
      and(
        lte(schema.poultrySchedule.dueDay, tomorrow),
        isNull(schema.poultrySchedule.doneDay),
        isNull(schema.poultrySchedule.cancelledAt),
        isNull(schema.poultryFlocks.closedAt),
      ),
    )
    .orderBy(asc(schema.poultrySchedule.dueDay));
  let queued = 0;
  for (const { care, flock } of due) {
    const [year, month, dayOfMonth] = care.dueDay.split("-");
    const text = t("alerts.event.poultryCare", { flock, name: care.name, date: `${dayOfMonth}/${month}/${year}` });
    const name = options.businessName?.trim();
    if (await enqueueAlert(db, { key: `poultrycare:${care.id}`, severity, text: name ? `[${name}] ${text}` : text })) queued++;
  }
  return queued;
}

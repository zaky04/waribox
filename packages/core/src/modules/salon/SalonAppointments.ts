import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, inArray } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { inChunks } from "../../domain/periodReads";
import { assertMasterOnly } from "../../domain/relayGuard";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { logAction } from "../../services/AuditService";
import { registerSaleExtension } from "../../services/saleExtensions";
import { getStaffOfStore } from "./SalonCommissions";
import { recordSaleCommissions, sellBookedServices, type ServiceCheckoutOptions } from "./serviceCheckout";
import { getSalonServiceVariantIds, listSalonServices, SALON_MODULE_ID } from "./SalonService";

export type AppointmentStatus = "booked" | "arrived" | "done" | "cancelled" | "noshow";

// « done » ne s'obtient qu'en encaissant ; un rendez-vous encaissé ne change plus.
const TRANSITIONS: Record<AppointmentStatus, AppointmentStatus[]> = {
  booked: ["arrived", "cancelled", "noshow"],
  arrived: ["booked", "cancelled", "noshow"],
  cancelled: ["booked"],
  noshow: ["booked"],
  done: [],
};

export function nextStatuses(status: AppointmentStatus): AppointmentStatus[] {
  return TRANSITIONS[status];
}

const isOpen = (status: string) => status === "booked" || status === "arrived";
const nowSql = () => new Date().toISOString().replace("T", " ").slice(0, 19);

export interface AppointmentServiceInput {
  variantId: number;
  quantity: number;
}

export interface SaveAppointmentInput {
  id?: number;
  storeId: number;
  staffId: number;
  /** Jour local « AAAA-MM-JJ » et heure « HH:MM ». */
  day: string;
  startTime: string;
  customerId?: number | null;
  clientName?: string;
  clientPhone?: string;
  note?: string;
  services: AppointmentServiceInput[];
  userId: number;
}

export async function saveAppointment(db: Database, input: SaveAppointmentInput, actingPermissions: PermissionSet): Promise<number> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.day) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.startTime)) throw new Error(t("salon.errors.dateTime"));
  if (input.services.length === 0) throw new Error(t("salon.errors.noService"));
  if (input.services.some((s) => !Number.isInteger(s.quantity) || s.quantity <= 0)) throw new Error(t("salon.errors.quantity"));
  return withTransaction(async () => {
    const staff = await getStaffOfStore(db, input.staffId, input.storeId);
    if (!staff.isActive) throw new Error(t("salon.errors.staffNotFound"));
    const variantIds = [...new Set(input.services.map((s) => s.variantId))];
    if ((await getSalonServiceVariantIds(db, variantIds)).length !== variantIds.length) throw new Error(t("salon.errors.notAService"));
    const values = {
      staffId: staff.id,
      day: input.day,
      startTime: input.startTime,
      customerId: input.customerId ?? null,
      clientName: input.clientName?.trim() || null,
      clientPhone: input.clientPhone?.trim() || null,
      note: input.note?.trim() || null,
    };
    let id = input.id;
    if (id) {
      const existing = await getAppointmentRow(db, id);
      if (existing.storeId !== input.storeId || !isOpen(existing.status)) throw new Error(t("salon.errors.closed"));
      // Déplacé : le client n'a pas été prévenu de la nouvelle heure.
      const moved = existing.day !== input.day || existing.startTime !== input.startTime;
      await db.update(schema.salonAppointments).set({ ...values, ...(moved ? { remindedAt: null } : {}) }).where(eq(schema.salonAppointments.id, id));
      await db.delete(schema.salonAppointmentServices).where(eq(schema.salonAppointmentServices.appointmentId, id));
    } else {
      const row = await db
        .insert(schema.salonAppointments)
        .values({ ...values, storeId: input.storeId, createdBy: input.userId })
        .returning()
        .get();
      id = row.id;
    }
    for (const s of input.services) await db.insert(schema.salonAppointmentServices).values({ appointmentId: id, variantId: s.variantId, quantity: s.quantity });
    return id;
  });
}

async function getAppointmentRow(db: Database, id: number) {
  const row = await db.select().from(schema.salonAppointments).where(eq(schema.salonAppointments.id, id)).get();
  if (!row) throw new Error(t("salon.errors.appointmentNotFound"));
  return row;
}

async function getBookedServices(db: Database, appointmentId: number) {
  return db
    .select()
    .from(schema.salonAppointmentServices)
    .where(eq(schema.salonAppointmentServices.appointmentId, appointmentId))
    .orderBy(asc(schema.salonAppointmentServices.id));
}

export async function setAppointmentStatus(
  db: Database,
  input: { appointmentId: number; status: AppointmentStatus; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await withTransaction(async () => {
    const appointment = await getAppointmentRow(db, input.appointmentId);
    if (!TRANSITIONS[appointment.status as AppointmentStatus].includes(input.status)) throw new Error(t("salon.errors.closed"));
    await db
      .update(schema.salonAppointments)
      .set({ status: input.status, closedAt: isOpen(input.status) ? null : nowSql(), ...(isOpen(input.status) ? {} : { remindedAt: null }) })
      .where(eq(schema.salonAppointments.id, appointment.id));
    await logAction(db, {
      userId: input.userId,
      action: "salon_appointment_status",
      entity: "salon_appointment",
      entityId: appointment.id,
      metadata: { from: appointment.status, to: input.status },
    });
  });
}

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

export type SalonAppointment = typeof schema.salonAppointments.$inferSelect & {
  services: { variantId: number; quantity: number; name: string; price: number; durationMinutes: number }[];
  durationMinutes: number;
  total: number;
  /** Chevauche un autre rendez-vous prévu ou en cours du même employé. */
  overlaps: boolean;
};

/** Rendez-vous d'un jour, par heure. */
export async function listAppointments(db: Database, input: { storeId: number; day: string }): Promise<SalonAppointment[]> {
  const rows = await db
    .select()
    .from(schema.salonAppointments)
    .where(and(eq(schema.salonAppointments.storeId, input.storeId), eq(schema.salonAppointments.day, input.day)))
    .orderBy(asc(schema.salonAppointments.startTime), asc(schema.salonAppointments.id));
  const [lines, catalogue] = await Promise.all([
    inChunks(
      rows.map((r) => r.id),
      (ids) => db.select().from(schema.salonAppointmentServices).where(inArray(schema.salonAppointmentServices.appointmentId, ids)),
    ),
    listSalonServices(db),
  ]);
  const list: SalonAppointment[] = rows.map((row) => {
    const services = lines
      .filter((l) => l.appointmentId === row.id)
      .sort((a, b) => a.id - b.id)
      .map((l) => {
        const service = catalogue.find((c) => c.variantId === l.variantId);
        return {
          variantId: l.variantId,
          quantity: l.quantity,
          name: service?.name ?? `#${l.variantId}`,
          price: service?.price ?? 0,
          durationMinutes: service?.durationMinutes ?? 0,
        };
      });
    return {
      ...row,
      services,
      durationMinutes: services.reduce((sum, s) => sum + s.durationMinutes * s.quantity, 0),
      total: services.reduce((sum, s) => sum + s.price * s.quantity, 0),
      overlaps: false,
    };
  });
  for (const a of list) {
    if (!isOpen(a.status)) continue;
    const start = minutesOf(a.startTime);
    a.overlaps = list.some(
      (b) =>
        b.id !== a.id &&
        b.staffId === a.staffId &&
        isOpen(b.status) &&
        minutesOf(b.startTime) < start + a.durationMinutes &&
        start < minutesOf(b.startTime) + b.durationMinutes,
    );
  }
  return list;
}

export interface AppointmentReminder {
  id: number;
  day: string;
  startTime: string;
  clientName: string | null;
  phone: string;
  services: string[];
}

/**
 * Rendez-vous à rappeler : prévus aujourd'hui (pas encore passés) ou demain, avec un numéro et sans rappel déjà préparé.
 * `now` : l'instant présent (jour et heure locaux).
 */
export async function listAppointmentReminders(db: Database, input: { storeId: number; now?: Date }): Promise<AppointmentReminder[]> {
  const now = input.now ?? new Date();
  const today = todayISO(now);
  const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const tomorrow = todayISO(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const days = await Promise.all([today, tomorrow].map((day) => listAppointments(db, { storeId: input.storeId, day })));
  const due = days.flat().filter((a) => a.status === "booked" && !a.remindedAt && (a.day !== today || a.startTime > time));
  const customers = await inChunks([...new Set(due.map((a) => a.customerId).filter((id): id is number => id != null))], (ids) =>
    db.select().from(schema.customers).where(inArray(schema.customers.id, ids)),
  );
  return due.flatMap((a) => {
    const customer = customers.find((c) => c.id === a.customerId);
    const phone = customer?.phone || a.clientPhone;
    if (!phone) return [];
    return [{ id: a.id, day: a.day, startTime: a.startTime, clientName: customer?.fullName ?? a.clientName, phone, services: a.services.map((s) => s.name) }];
  });
}

/** Note qu'un rappel a été préparé (le message s'ouvre dans WhatsApp : l'envoyer reste un geste de la personne). */
export async function markAppointmentReminded(db: Database, input: { appointmentId: number; userId: number }, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await withTransaction(async () => {
    const appointment = await getAppointmentRow(db, input.appointmentId);
    if (!isOpen(appointment.status)) throw new Error(t("salon.errors.closed"));
    await db.update(schema.salonAppointments).set({ remindedAt: nowSql() }).where(eq(schema.salonAppointments.id, appointment.id));
    await logAction(db, {
      userId: input.userId,
      action: "remind_salon_appointment",
      entity: "salon_appointment",
      entityId: appointment.id,
      metadata: { day: appointment.day },
    });
  });
}

interface SalonSaleData {
  appointmentId?: number;
  /** Employé de chaque ligne de la vente, dans l'ordre (null = pas de commission). */
  staffByLine?: (number | null)[];
}

// Dans la transaction de la vente : clôt le rendez-vous (relu ici : jamais encaissé deux fois) et écrit les commissions.
registerSaleExtension(SALON_MODULE_ID, async ({ db, saleId, storeId, items, data }) => {
  const { appointmentId, staffByLine = [] } = (data ?? {}) as SalonSaleData;
  if (appointmentId != null) {
    const appointment = await getAppointmentRow(db, appointmentId);
    if (appointment.storeId !== storeId || !isOpen(appointment.status)) throw new Error(t("salon.errors.closed"));
    // Le rendez-vous a pu être corrigé depuis que l'écran l'a lu : la vente doit porter ses prestations actuelles.
    const booked = await getBookedServices(db, appointmentId);
    if (!booked.every((b, i) => items[i]?.variantId === b.variantId && items[i]?.quantity === b.quantity)) throw new Error(t("salon.errors.changed"));
    await db
      .update(schema.salonAppointments)
      .set({ status: "done", saleId, closedAt: nowSql() })
      .where(eq(schema.salonAppointments.id, appointmentId));
  }
  await recordSaleCommissions(db, saleId, storeId, staffByLine);
});

export interface CheckoutAppointmentInput extends ServiceCheckoutOptions {
  appointmentId: number;
}

/** Encaisse un rendez-vous : une vente ordinaire qui le clôt et attribue les commissions. */
export async function checkoutAppointment(db: Database, input: CheckoutAppointmentInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const appointment = await getAppointmentRow(db, input.appointmentId);
  if (!isOpen(appointment.status)) throw new Error(t("salon.errors.closed"));
  return sellBookedServices(
    db,
    {
      ...input,
      customerId: input.customerId ?? appointment.customerId,
      storeId: appointment.storeId,
      staffId: appointment.staffId,
      booked: await getBookedServices(db, appointment.id),
      extension: { id: SALON_MODULE_ID, data: { appointmentId: appointment.id } },
    },
    actingPermissions,
  );
}

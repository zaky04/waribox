import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, gte, inArray, lte, or } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { inChunks } from "../../domain/periodReads";
import { assertMasterOnly } from "../../domain/relayGuard";
import { hasPermission, PermissionError, requirePermission, type PermissionSet } from "../../domain/permissions";
import { logAction } from "../../services/AuditService";
import { registerReceiptExtras } from "../../services/receiptExtensions";
import { registerSaleExtension } from "../../services/saleExtensions";
import { getStaffOfStore } from "../salon/SalonCommissions";
import { getSalonServiceVariantIds, listSalonServices } from "../salon/SalonService";
import { recordSaleCommissions, sellBookedServices, type ServiceCheckoutOptions, type ServiceLineInput } from "../salon/serviceCheckout";

// File des véhicules d'un lavage auto. Les prestations, les laveurs (« employés ») et leurs commissions sont ceux du
// module salon : ce service n'ajoute que la file.

export const WASH_MODULE_ID = "lavage";

export type WashStatus = "waiting" | "washing" | "done" | "paid" | "cancelled";

// « paid » ne s'obtient qu'en encaissant ; un véhicule encaissé ne change plus.
const TRANSITIONS: Record<WashStatus, WashStatus[]> = {
  waiting: ["washing", "cancelled"],
  washing: ["done", "waiting", "cancelled"],
  done: ["washing", "cancelled"],
  cancelled: ["waiting"],
  paid: [],
};

export function nextWashStatuses(status: WashStatus): WashStatus[] {
  return TRANSITIONS[status];
}

const OPEN: WashStatus[] = ["waiting", "washing", "done"];
const isOpen = (status: string) => (OPEN as string[]).includes(status);
const nowSql = () => new Date().toISOString().replace("T", " ").slice(0, 19);

/** Immatriculation comparée sans espaces, tirets ni casse. */
export function normalizePlate(plate: string): string {
  return plate.replace(/[\s-]/g, "").toUpperCase();
}

async function getTicketRow(db: Database, id: number) {
  const row = await db.select().from(schema.washTickets).where(eq(schema.washTickets.id, id)).get();
  if (!row) throw new Error(t("lavage.errors.notFound"));
  return row;
}

async function getTicketServices(db: Database, ticketId: number) {
  return db.select().from(schema.washTicketServices).where(eq(schema.washTicketServices.ticketId, ticketId)).orderBy(asc(schema.washTicketServices.id));
}

function quantities(lines: ServiceLineInput[]): Map<number, number> {
  const map = new Map<number, number>();
  for (const l of lines) map.set(l.variantId, (map.get(l.variantId) ?? 0) + l.quantity);
  return map;
}

/** Tout l'argent d'une vente a été rendu. */
async function isFullyRefunded(db: Database, saleId: number): Promise<boolean> {
  const sale = (await db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, saleId)).get())!;
  const refunds = await db.select({ total: schema.refunds.total }).from(schema.refunds).where(eq(schema.refunds.saleId, saleId));
  return refunds.reduce((sum, r) => sum + r.total, 0) >= sale.total - 1e-6;
}

async function activeWasher(db: Database, staffId: number, storeId: number) {
  const staff = await getStaffOfStore(db, staffId, storeId);
  if (!staff.isActive) throw new Error(t("salon.errors.staffNotFound"));
  return staff;
}

export interface SaveWashTicketInput {
  id?: number;
  storeId: number;
  plate?: string;
  vehicle?: string;
  /** Laveur, peut être choisi plus tard (obligatoire pour démarrer le lavage). */
  staffId?: number | null;
  customerId?: number | null;
  clientName?: string;
  clientPhone?: string;
  note?: string;
  services: ServiceLineInput[];
  userId: number;
}

/** Fait entrer un véhicule dans la file, ou corrige son ticket tant qu'il n'est pas encaissé. */
export async function saveWashTicket(db: Database, input: SaveWashTicketInput, actingPermissions: PermissionSet): Promise<number> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const plate = input.plate?.trim().replace(/\s+/g, " ").toUpperCase() || null;
  const vehicle = input.vehicle?.trim() || null;
  if (!plate && !vehicle) throw new Error(t("lavage.errors.vehicle"));
  if (input.services.length === 0) throw new Error(t("salon.errors.noService"));
  if (input.services.some((s) => !Number.isInteger(s.quantity) || s.quantity <= 0)) throw new Error(t("salon.errors.quantity"));
  return withTransaction(async () => {
    const variantIds = [...new Set(input.services.map((s) => s.variantId))];
    if ((await getSalonServiceVariantIds(db, variantIds)).length !== variantIds.length) throw new Error(t("salon.errors.notAService"));
    const existing = input.id ? await getTicketRow(db, input.id) : null;
    if (existing && (existing.storeId !== input.storeId || !isOpen(existing.status))) throw new Error(t("lavage.errors.closed"));
    const staffId = input.staffId ?? null;
    let change: Record<string, unknown> | null = null;
    if (existing) {
      const before = quantities(await getTicketServices(db, existing.id));
      const after = quantities(input.services);
      const servicesChanged = before.size !== after.size || [...before].some(([v, q]) => after.get(v) !== q);
      if (existing.saleId != null && (servicesChanged || staffId !== existing.staffId)) throw new Error(t("lavage.errors.prepaidLocked"));
      // Une fois le lavage commencé, retirer ou remplacer une prestation revient à encaisser moins que le travail fait.
      const reduced = [...before].some(([v, q]) => (after.get(v) ?? 0) < q);
      if (reduced && existing.startedAt != null && !hasPermission(actingPermissions, "approve_actions")) throw new Error(t("lavage.errors.reduceNeedsManager"));
      if (servicesChanged || staffId !== existing.staffId) {
        change = {
          before: { services: [...before], staffId: existing.staffId },
          after: { services: [...after], staffId },
          started: existing.startedAt != null,
        };
      }
    }
    // Un laveur désactivé depuis reste sur le ticket qu'il avait ; on ne peut pas en affecter un nouveau inactif.
    if (staffId != null && staffId !== existing?.staffId) await activeWasher(db, staffId, input.storeId);
    if (staffId == null && existing && existing.status !== "waiting") throw new Error(t("lavage.errors.washer"));
    if (plate) {
      const open = await db
        .select({ id: schema.washTickets.id, plate: schema.washTickets.plate })
        .from(schema.washTickets)
        .where(and(eq(schema.washTickets.storeId, input.storeId), inArray(schema.washTickets.status, OPEN)));
      if (open.some((o) => o.id !== input.id && o.plate && normalizePlate(o.plate) === normalizePlate(plate))) throw new Error(t("lavage.errors.alreadyQueued"));
    }
    const values = {
      plate,
      vehicle,
      staffId,
      customerId: input.customerId ?? null,
      clientName: input.clientName?.trim() || null,
      clientPhone: input.clientPhone?.trim() || null,
      note: input.note?.trim() || null,
    };
    let id = input.id;
    if (id) {
      await db.update(schema.washTickets).set(values).where(eq(schema.washTickets.id, id));
      await db.delete(schema.washTicketServices).where(eq(schema.washTicketServices.ticketId, id));
    } else {
      const day = todayISO();
      const last = await db
        .select({ number: schema.washTickets.number })
        .from(schema.washTickets)
        .where(and(eq(schema.washTickets.storeId, input.storeId), eq(schema.washTickets.day, day)))
        .orderBy(desc(schema.washTickets.number))
        .limit(1)
        .get();
      const row = await db
        .insert(schema.washTickets)
        .values({ ...values, storeId: input.storeId, day, number: (last?.number ?? 0) + 1, createdBy: input.userId })
        .returning()
        .get();
      id = row.id;
    }
    for (const s of input.services) await db.insert(schema.washTicketServices).values({ ticketId: id, variantId: s.variantId, quantity: s.quantity });
    if (change) await logAction(db, { userId: input.userId, action: "wash_ticket_update", entity: "wash_ticket", entityId: id, metadata: change });
    return id;
  });
}

export async function setWashStatus(
  db: Database,
  input: { ticketId: number; status: WashStatus; userId: number; staffId?: number | null; reason?: string },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await withTransaction(async () => {
    const ticket = await getTicketRow(db, input.ticketId);
    if (!TRANSITIONS[ticket.status as WashStatus].includes(input.status)) throw new Error(t("lavage.errors.closed"));
    const staffId = input.staffId ?? ticket.staffId;
    const prepaid = ticket.saleId != null;
    if (prepaid && staffId !== ticket.staffId) throw new Error(t("lavage.errors.prepaidLocked"));
    const reason = input.reason?.trim() || null;
    if (input.status === "cancelled") {
      if (!reason) throw new Error(t("lavage.errors.reason"));
      // Un véhicule déjà lavé, même en partie, ne s'annule pas sans responsable (sinon le lavage n'est jamais encaissé).
      if (ticket.startedAt != null && !hasPermission(actingPermissions, "approve_actions")) throw new PermissionError();
      if (prepaid && !(await isFullyRefunded(db, ticket.saleId!))) throw new Error(t("lavage.errors.prepaidRefund"));
    } else if (ticket.status === "cancelled" && prepaid) {
      throw new Error(t("lavage.errors.closed"));
    }
    if (input.staffId != null && input.staffId !== ticket.staffId) await activeWasher(db, input.staffId, ticket.storeId);
    if ((input.status === "washing" || input.status === "done") && staffId == null) throw new Error(t("lavage.errors.washer"));
    // Payé d'avance : « prêt » clôt le ticket.
    const status: WashStatus = input.status === "done" && prepaid ? "paid" : input.status;
    const now = nowSql();
    await db
      .update(schema.washTickets)
      .set({
        status,
        staffId,
        closedAt: isOpen(status) ? null : now,
        startedAt: ticket.startedAt ?? (status === "washing" || input.status === "done" ? now : null),
        doneAt: input.status === "done" ? now : status === "cancelled" ? ticket.doneAt : null,
        cancelReason: status === "cancelled" ? reason : null,
        cancelledBy: status === "cancelled" ? input.userId : null,
      })
      .where(eq(schema.washTickets.id, ticket.id));
    await logAction(db, {
      userId: input.userId,
      action: "wash_ticket_status",
      entity: "wash_ticket",
      entityId: ticket.id,
      metadata: { from: ticket.status, to: status, ...(reason ? { reason } : {}) },
    });
  });
}

export type WashTicket = typeof schema.washTickets.$inferSelect & {
  services: { variantId: number; quantity: number; name: string; price: number; durationMinutes: number }[];
  total: number;
};

/** La file (véhicules non encaissés, les plus anciens d'abord) puis ce qui a été encaissé ou annulé aujourd'hui. */
export async function listWashTickets(db: Database, storeId: number): Promise<{ queue: WashTicket[]; closedToday: WashTicket[] }> {
  const day = todayISO();
  const rows = await db
    .select()
    .from(schema.washTickets)
    .where(
      and(
        eq(schema.washTickets.storeId, storeId),
        or(
          inArray(schema.washTickets.status, OPEN),
          and(gte(schema.washTickets.closedAt, localDayStartUtc(day)), lte(schema.washTickets.closedAt, localDayEndUtc(day))),
        ),
      ),
    )
    .orderBy(asc(schema.washTickets.id));
  const [lines, catalogue] = await Promise.all([
    inChunks(
      rows.map((r) => r.id),
      (ids) => db.select().from(schema.washTicketServices).where(inArray(schema.washTicketServices.ticketId, ids)),
    ),
    listSalonServices(db),
  ]);
  const tickets: WashTicket[] = rows.map((row) => {
    const services = lines
      .filter((l) => l.ticketId === row.id)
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
    return { ...row, services, total: services.reduce((sum, s) => sum + s.price * s.quantity, 0) };
  });
  return { queue: tickets.filter((x) => isOpen(x.status)), closedToday: tickets.filter((x) => !isOpen(x.status)).reverse() };
}

export interface KnownVehicle {
  vehicle: string | null;
  customerId: number | null;
  clientName: string | null;
  clientPhone: string | null;
  /** Nombre de lavages déjà encaissés. */
  visits: number;
}

/** Ce qu'on sait d'une immatriculation déjà venue, pour préremplir le ticket. */
export async function findKnownVehicle(db: Database, storeId: number, plate: string): Promise<KnownVehicle | null> {
  const wanted = normalizePlate(plate);
  if (wanted.length < 3) return null;
  const rows = await db.select().from(schema.washTickets).where(eq(schema.washTickets.storeId, storeId)).orderBy(desc(schema.washTickets.id));
  const mine = rows.filter((r) => r.plate && normalizePlate(r.plate) === wanted);
  const last = mine[0];
  if (!last) return null;
  return {
    vehicle: last.vehicle,
    customerId: last.customerId,
    clientName: last.clientName,
    clientPhone: last.clientPhone,
    visits: mine.filter((r) => r.status === "paid").length,
  };
}

interface WashSaleData {
  ticketId?: number;
  staffByLine?: (number | null)[];
}

// Dans la transaction de la vente : clôt le ticket (relu ici : jamais encaissé deux fois) et écrit les commissions.
registerSaleExtension(WASH_MODULE_ID, async ({ db, saleId, storeId, items, data }) => {
  const { ticketId, staffByLine = [] } = (data ?? {}) as WashSaleData;
  if (ticketId != null) {
    const ticket = await getTicketRow(db, ticketId);
    if (ticket.storeId !== storeId || !isOpen(ticket.status)) throw new Error(t("lavage.errors.closed"));
    if (ticket.saleId != null) throw new Error(t("lavage.errors.alreadyPaid"));
    // Le ticket a pu être corrigé depuis que l'écran l'a lu : la vente doit porter ses prestations actuelles.
    const booked = await getTicketServices(db, ticketId);
    if (!booked.every((b, i) => items[i]?.variantId === b.variantId && items[i]?.quantity === b.quantity)) throw new Error(t("lavage.errors.changed"));
    if (staffByLine.slice(0, booked.length).some((s) => s !== ticket.staffId)) throw new Error(t("lavage.errors.changed"));
    // Encaissé avant la fin du lavage : le véhicule reste dans la file.
    const closed = ticket.status === "done";
    await db.update(schema.washTickets).set({ status: closed ? "paid" : ticket.status, saleId, closedAt: closed ? nowSql() : null }).where(eq(schema.washTickets.id, ticketId));
  }
  await recordSaleCommissions(db, saleId, storeId, staffByLine);
});

/** Encaisse un véhicule : une vente ordinaire liée à son ticket, qui attribue la commission au laveur. */
export async function checkoutWashTicket(db: Database, input: ServiceCheckoutOptions & { ticketId: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const ticket = await getTicketRow(db, input.ticketId);
  if (!isOpen(ticket.status)) throw new Error(t("lavage.errors.closed"));
  if (ticket.saleId != null) throw new Error(t("lavage.errors.alreadyPaid"));
  if (ticket.staffId == null) throw new Error(t("lavage.errors.washer"));
  return sellBookedServices(
    db,
    {
      ...input,
      customerId: input.customerId ?? ticket.customerId,
      storeId: ticket.storeId,
      staffId: ticket.staffId,
      booked: await getTicketServices(db, ticket.id),
      extension: { id: WASH_MODULE_ID, data: { ticketId: ticket.id } },
    },
    actingPermissions,
  );
}

// L'immatriculation figure sur le ticket de caisse.
registerReceiptExtras(WASH_MODULE_ID, async (db, saleId) => {
  const ticket = await db.select().from(schema.washTickets).where(eq(schema.washTickets.saleId, saleId)).get();
  if (!ticket) return {};
  return { notes: [t("lavage.receipt.vehicle", { vehicle: [ticket.plate, ticket.vehicle].filter(Boolean).join(" · ") })] };
});

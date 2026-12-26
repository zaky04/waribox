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
import { registerGrantedDiscount, registerSaleExtension } from "../../services/saleExtensions";
import { getStaffOfStore } from "../salon/SalonCommissions";
import { getSalonServiceVariantIds, listSalonServices } from "../salon/SalonService";
import {
  recordSaleCommissions,
  sellBookedServices,
  type CommissionShare,
  type LineStaff,
  type ServiceCheckoutOptions,
  type ServiceLineInput,
} from "../salon/serviceCheckout";
import { freeLineIndex, getWashLoyalty, isFullyRefunded, normalizePlate } from "./WashLoyalty";
import { getWashBaseVariants, listWashSizePrices } from "./WashSizes";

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

/** Un laveur du véhicule ; `share` en pourcentage (absent partout = parts égales). */
export interface WashWasher {
  staffId: number;
  share?: number | null;
}

async function getTicketWashers(db: Database, ticketId: number): Promise<{ staffId: number; share: number | null }[]> {
  return db
    .select({ staffId: schema.washTicketWashers.staffId, share: schema.washTicketWashers.share })
    .from(schema.washTicketWashers)
    .where(eq(schema.washTicketWashers.ticketId, ticketId))
    .orderBy(asc(schema.washTicketWashers.id));
}

// Soit personne n'a de part (parts égales), soit chacun la sienne et elles font 100 %.
function cleanWashers(washers: WashWasher[]): { staffId: number; share: number | null }[] {
  if (new Set(washers.map((w) => w.staffId)).size !== washers.length) throw new Error(t("lavage.errors.washerTwice"));
  const shares = washers.map((w) => (washers.length > 1 ? (w.share ?? null) : null));
  if (shares.some((s) => s != null)) {
    const total = shares.reduce<number>((sum, s) => sum + (s ?? 0), 0);
    if (shares.some((s) => s == null || !(s > 0)) || Math.abs(total - 100) > 0.05) throw new Error(t("lavage.errors.shares"));
  }
  return washers.map((w, i) => ({ staffId: w.staffId, share: shares[i]! }));
}

/** Parts entre 0 et 1, pour le calcul des commissions. */
function fractions(washers: { staffId: number; share: number | null }[]): CommissionShare[] {
  return washers.map((w) => ({ staffId: w.staffId, share: w.share == null ? 1 / washers.length : w.share / 100 }));
}

const washerKey = (washers: { staffId: number; share: number | null }[]) => JSON.stringify(washers.map((w) => [w.staffId, w.share]));

async function replaceWashers(db: Database, ticketId: number, washers: { staffId: number; share: number | null }[]) {
  await db.delete(schema.washTicketWashers).where(eq(schema.washTicketWashers.ticketId, ticketId));
  for (const w of washers) await db.insert(schema.washTicketWashers).values({ ticketId, staffId: w.staffId, share: w.share });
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
  /** Plusieurs laveurs se partagent la commission ; l'emporte sur `staffId`. */
  washers?: WashWasher[];
  /** Gabarit du véhicule : chaque prestation prend le tarif de ce gabarit, s'il en a un. */
  sizeId?: number | null;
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
  const washers = cleanWashers(input.washers ?? (input.staffId != null ? [{ staffId: input.staffId }] : []));
  return withTransaction(async () => {
    // Le tarif est choisi ici, d'après le gabarit, pas par l'écran.
    const baseOf = await getWashBaseVariants(db);
    const sizePrices = await listWashSizePrices(db);
    const sizeId = input.sizeId ?? null;
    const services = input.services.map((s) => {
      const base = baseOf.get(s.variantId) ?? s.variantId;
      return { variantId: sizePrices.find((p) => p.serviceVariantId === base && p.sizeId === sizeId)?.variantId ?? base, quantity: s.quantity };
    });
    const variantIds = [...new Set(services.map((s) => s.variantId))];
    if ((await getSalonServiceVariantIds(db, variantIds)).length !== variantIds.length) throw new Error(t("salon.errors.notAService"));
    const existing = input.id ? await getTicketRow(db, input.id) : null;
    if (existing && (existing.storeId !== input.storeId || !isOpen(existing.status))) throw new Error(t("lavage.errors.closed"));
    const staffId = washers[0]?.staffId ?? null;
    let change: Record<string, unknown> | null = null;
    if (existing) {
      const booked = await getTicketServices(db, existing.id);
      const before = quantities(booked);
      const after = quantities(services);
      const servicesChanged = before.size !== after.size || [...before].some(([v, q]) => after.get(v) !== q);
      const oldWashers = await getTicketWashers(db, existing.id);
      const washersChanged = washerKey(oldWashers) !== washerKey(washers);
      if (existing.saleId != null && (servicesChanged || washersChanged)) throw new Error(t("lavage.errors.prepaidLocked"));
      // Une fois le lavage commencé, retirer ou remplacer une prestation revient à encaisser moins que le travail fait.
      // Un gabarit moins cher compte aussi : on compare la prestation de base, puis le montant.
      const perBase = (lines: ServiceLineInput[]) => quantities(lines.map((l) => ({ ...l, variantId: baseOf.get(l.variantId) ?? l.variantId })));
      const [was, now] = [perBase(booked), perBase(services)];
      const catalogue = await listSalonServices(db, { includeRetired: true });
      const amount = (lines: ServiceLineInput[]) => lines.reduce((sum, l) => sum + (catalogue.find((c) => c.variantId === l.variantId)?.price ?? 0) * l.quantity, 0);
      const reduced = [...was].some(([v, q]) => (now.get(v) ?? 0) < q) || (servicesChanged && amount(services) < amount(booked) - 1e-9);
      if (reduced && existing.startedAt != null && !hasPermission(actingPermissions, "approve_actions")) throw new Error(t("lavage.errors.reduceNeedsManager"));
      if (servicesChanged || washersChanged) {
        change = {
          before: { services: [...before], staffId: oldWashers.map((w) => w.staffId) },
          after: { services: [...after], staffId: washers.map((w) => w.staffId) },
          started: existing.startedAt != null,
        };
      }
    }
    // Un laveur désactivé depuis reste sur le ticket qu'il avait ; on ne peut pas en affecter un nouveau inactif.
    const already = existing ? (await getTicketWashers(db, existing.id)).map((w) => w.staffId) : [];
    for (const w of washers) if (!already.includes(w.staffId)) await activeWasher(db, w.staffId, input.storeId);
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
      sizeId,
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
    for (const s of services) await db.insert(schema.washTicketServices).values({ ticketId: id, variantId: s.variantId, quantity: s.quantity });
    await replaceWashers(db, id, washers);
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
    if (input.staffId != null && input.staffId !== ticket.staffId) {
      await activeWasher(db, input.staffId, ticket.storeId);
      await replaceWashers(db, ticket.id, [{ staffId: input.staffId, share: null }]);
    }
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
  washers: { staffId: number; share: number | null }[];
  /** Où en est la fidélité de ce véhicule (tickets à encaisser seulement). */
  loyalty: { every: number; paid: number; free: boolean } | null;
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
  const [lines, washers, catalogue] = await Promise.all([
    inChunks(
      rows.map((r) => r.id),
      (ids) => db.select().from(schema.washTicketServices).where(inArray(schema.washTicketServices.ticketId, ids)),
    ),
    inChunks(
      rows.map((r) => r.id),
      (ids) => db.select().from(schema.washTicketWashers).where(inArray(schema.washTicketWashers.ticketId, ids)),
    ),
    listSalonServices(db, { includeRetired: true }),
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
    const mine = washers
      .filter((w) => w.ticketId === row.id)
      .sort((a, b) => a.id - b.id)
      .map((w) => ({ staffId: w.staffId, share: w.share }));
    return { ...row, services, washers: mine, loyalty: null, total: services.reduce((sum, s) => sum + s.price * s.quantity, 0) };
  });
  for (const ticket of tickets) if (isOpen(ticket.status) && ticket.saleId == null) ticket.loyalty = await getWashLoyalty(db, ticket);
  return { queue: tickets.filter((x) => isOpen(x.status)), closedToday: tickets.filter((x) => !isOpen(x.status)).reverse() };
}

export interface KnownVehicle {
  vehicle: string | null;
  customerId: number | null;
  sizeId: number | null;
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
    sizeId: last.sizeId,
    clientName: last.clientName,
    clientPhone: last.clientPhone,
    visits: mine.filter((r) => r.status === "paid").length,
  };
}

interface WashSaleData {
  ticketId?: number;
  staffByLine?: LineStaff[];
  /** Prestation offerte : sa ligne et sa valeur. */
  free?: { line: number; amount: number };
}

/** Ligne offerte à ce ticket (null = rien), relue d'après le programme : l'écran n'en décide pas. */
async function freeLineOf(db: Database, ticketId: number): Promise<number | null> {
  const ticket = await getTicketRow(db, ticketId);
  if (!(await getWashLoyalty(db, ticket))?.free) return null;
  const catalogue = await listSalonServices(db, { includeRetired: true });
  return freeLineIndex(await getTicketServices(db, ticketId), (v) => catalogue.find((c) => c.variantId === v)?.price ?? 0);
}

// Le lavage offert ne demande pas d'approbation : au plus une unité de la ligne prévue.
registerGrantedDiscount(WASH_MODULE_ID, async (db, data, lines) => {
  const { ticketId } = (data ?? {}) as WashSaleData;
  const free = ticketId == null ? null : await freeLineOf(db, ticketId);
  return lines.map((l, i) => (i === free ? Math.min(l.discount ?? 0, l.unitPrice) : 0));
});

// Dans la transaction de la vente : clôt le ticket (relu ici : jamais encaissé deux fois) et écrit les commissions.
registerSaleExtension(WASH_MODULE_ID, async ({ db, saleId, storeId, items, data }) => {
  const { ticketId, staffByLine = [], free } = (data ?? {}) as WashSaleData;
  const extraBase: number[] = [];
  if (ticketId != null) {
    const ticket = await getTicketRow(db, ticketId);
    if (ticket.storeId !== storeId || !isOpen(ticket.status)) throw new Error(t("lavage.errors.closed"));
    if (ticket.saleId != null) throw new Error(t("lavage.errors.alreadyPaid"));
    // Le ticket a pu être corrigé depuis que l'écran l'a lu : la vente doit porter ses prestations actuelles.
    const booked = await getTicketServices(db, ticketId);
    if (!booked.every((b, i) => items[i]?.variantId === b.variantId && items[i]?.quantity === b.quantity)) throw new Error(t("lavage.errors.changed"));
    const expected = JSON.stringify(fractions(await getTicketWashers(db, ticketId)));
    if (staffByLine.slice(0, booked.length).some((s) => JSON.stringify(s) !== expected)) throw new Error(t("lavage.errors.changed"));
    if ((await freeLineOf(db, ticketId)) !== (free?.line ?? null)) throw new Error(t("lavage.errors.changed"));
    // La commission du lavage offert se calcule comme s'il avait été payé : le travail est le même.
    if (free) extraBase[free.line] = free.amount;
    // Encaissé avant la fin du lavage : le véhicule reste dans la file.
    const closed = ticket.status === "done";
    await db
      .update(schema.washTickets)
      .set({ status: closed ? "paid" : ticket.status, saleId, closedAt: closed ? nowSql() : null, freeAmount: free?.amount ?? null })
      .where(eq(schema.washTickets.id, ticketId));
  }
  await recordSaleCommissions(db, saleId, storeId, staffByLine, extraBase);
});

/** Encaisse un véhicule : une vente ordinaire liée à son ticket, qui partage la commission entre ses laveurs. */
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
      staffId: fractions(await getTicketWashers(db, ticket.id)),
      booked: await getTicketServices(db, ticket.id),
      freeLine: (await freeLineOf(db, ticket.id)) ?? undefined,
      extension: { id: WASH_MODULE_ID, data: { ticketId: ticket.id } },
    },
    actingPermissions,
  );
}

// L'immatriculation figure sur le ticket de caisse.
registerReceiptExtras(WASH_MODULE_ID, async (db, saleId) => {
  const ticket = await db.select().from(schema.washTickets).where(eq(schema.washTickets.saleId, saleId)).get();
  if (!ticket) return {};
  const notes = [t("lavage.receipt.vehicle", { vehicle: [ticket.plate, ticket.vehicle].filter(Boolean).join(" · ") })];
  if (ticket.freeAmount != null) notes.push(t("lavage.receipt.free"));
  return { notes };
});

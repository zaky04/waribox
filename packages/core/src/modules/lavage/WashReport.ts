import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, eq, gte, inArray, isNull, lte, or } from "drizzle-orm";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";

// Bilan d'une journée de lavage, pour le responsable : ce qui est entré, a été lavé, encaissé, annulé, et ce qui est
// lavé sans être payé.

export interface WashReportVehicle {
  id: number;
  day: string;
  number: number;
  plate: string | null;
  vehicle: string | null;
}

export interface WashDayReport {
  entered: number;
  washed: number;
  paidCount: number;
  /** Ventes encaissées ce jour-là, remboursements déduits. */
  paidAmount: number;
  /** Lavés et jamais encaissés, tous jours confondus. */
  unpaid: WashReportVehicle[];
  cancelled: (WashReportVehicle & { reason: string | null; by: string | null; started: boolean })[];
  byWasher: { staffId: number; name: string; washed: number; paidAmount: number }[];
}

export async function getWashDayReport(db: Database, input: { storeId: number; day: string }, actingPermissions: PermissionSet): Promise<WashDayReport> {
  requirePermission(actingPermissions, "approve_actions");
  const from = localDayStartUtc(input.day);
  const to = localDayEndUtc(input.day);
  const inDay = (at: string | null) => at != null && at >= from && at <= to;
  const tickets = schema.washTickets;
  const rows = await db
    .select()
    .from(tickets)
    .where(
      and(
        eq(tickets.storeId, input.storeId),
        or(
          and(gte(tickets.createdAt, from), lte(tickets.createdAt, to)),
          and(gte(tickets.doneAt, from), lte(tickets.doneAt, to)),
          and(gte(tickets.closedAt, from), lte(tickets.closedAt, to)),
          and(eq(tickets.status, "done"), isNull(tickets.saleId)),
        ),
      ),
    );
  const paid = await db
    .select({ saleId: schema.sales.id, total: schema.sales.total, ticketId: tickets.id })
    .from(tickets)
    .innerJoin(schema.sales, eq(schema.sales.id, tickets.saleId))
    .where(and(eq(tickets.storeId, input.storeId), gte(schema.sales.createdAt, from), lte(schema.sales.createdAt, to)));
  const refunds = await inChunks(
    paid.map((p) => p.saleId),
    (ids) => db.select({ saleId: schema.refunds.saleId, total: schema.refunds.total }).from(schema.refunds).where(inArray(schema.refunds.saleId, ids)),
  );
  const net = paid.map((p) => ({ ...p, amount: p.total - refunds.filter((r) => r.saleId === p.saleId).reduce((s, r) => s + r.total, 0) }));
  const [staff, users] = await Promise.all([
    db.select({ id: schema.salonStaff.id, name: schema.salonStaff.name }).from(schema.salonStaff),
    db.select({ id: schema.users.id, name: schema.users.fullName }).from(schema.users),
  ]);
  // Un véhicule à plusieurs laveurs compte pour chacun, et son montant se partage selon leurs parts.
  const washerRows = await inChunks(
    rows.map((r) => r.id).concat(paid.map((p) => p.ticketId)),
    (ids) => db.select().from(schema.washTicketWashers).where(inArray(schema.washTicketWashers.ticketId, ids)),
  );
  const sharesOf = (ticketId: number) => {
    const mine = [...new Map(washerRows.filter((w) => w.ticketId === ticketId).map((w) => [w.staffId, w])).values()];
    return new Map(mine.map((w) => [w.staffId, w.share == null ? 1 / mine.length : w.share / 100]));
  };
  const vehicle = (r: (typeof rows)[number]): WashReportVehicle => ({ id: r.id, day: r.day, number: r.number, plate: r.plate, vehicle: r.vehicle });
  const washed = rows.filter((r) => inDay(r.doneAt) && r.status !== "cancelled");
  const washerIds = [...new Set([...washed.map((w) => w.id), ...net.map((p) => p.ticketId)].flatMap((id) => [...sharesOf(id).keys()]))];
  return {
    entered: rows.filter((r) => inDay(r.createdAt)).length,
    washed: washed.length,
    paidCount: net.filter((p) => p.amount > 1e-6).length,
    paidAmount: net.reduce((s, p) => s + p.amount, 0),
    unpaid: rows.filter((r) => r.status === "done" && r.saleId == null).map(vehicle),
    cancelled: rows
      .filter((r) => r.status === "cancelled" && inDay(r.closedAt))
      .map((r) => ({ ...vehicle(r), reason: r.cancelReason, by: users.find((u) => u.id === r.cancelledBy)?.name ?? null, started: r.startedAt != null })),
    byWasher: washerIds.map((staffId) => ({
      staffId,
      name: staff.find((s) => s.id === staffId)?.name ?? `#${staffId}`,
      washed: washed.filter((w) => sharesOf(w.id).has(staffId)).length,
      paidAmount: net.reduce((s, p) => s + p.amount * (sharesOf(p.ticketId).get(staffId) ?? 0), 0),
    })),
  };
}

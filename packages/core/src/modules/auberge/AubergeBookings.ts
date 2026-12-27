import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { checkApproval, verifyApprovalInput, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { nextDocumentNumber } from "../../services/documentNumber";
import { createSale } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { ensureLocationsForStore } from "../../services/StockService";
import { AUBERGE_BOOKING_DEPOSIT_KIND, AUBERGE_BOOKING_REFUND_KIND, AUBERGE_MODULE_ID, type AubergeSaleData } from "./AubergeExtensions";
import { assertCount, assertMethod, ensureLodgingVariant, getStay, guestValues, openStayOfRoom, type AubergePaymentMethod, type GuestInput, type StayWithItems } from "./AubergeService";
import { assertRoomFree } from "./availability";
import { shiftDay, nightsBetween, touristTaxTotal } from "./billing";

// Réservations à l'avance (nuitées). La chambre est promise de l'arrivée au départ exclu ; l'avance suit le même régime
// que celle d'un séjour (pas du chiffre d'affaires, dette au bilan). Écritures réservées au Maître.

export type RoomBooking = typeof schema.aubergeBookings.$inferSelect;
export type RoomBookingWithRoom = RoomBooking & { roomName: string };

/** Total prévu d'une réservation : nuits au prix convenu, plus la taxe de séjour. */
export const roomBookingTotal = (b: { nights: number; unitPrice: number; touristTax: number; guests: number }) =>
  roundMoney(b.nights * b.unitPrice + touristTaxTotal("night", b.touristTax, b.guests, b.nights));

/** Les réservations en attente (arrivées les plus proches d'abord), puis les 50 dernières terminées. */
export async function listRoomBookings(db: Database, storeId: number): Promise<RoomBookingWithRoom[]> {
  const table = schema.aubergeBookings;
  const [waiting, closed, rooms] = await Promise.all([
    db.select().from(table).where(and(eq(table.storeId, storeId), eq(table.status, "booked"))).orderBy(asc(table.arrivalDay), asc(table.id)),
    db.select().from(table).where(and(eq(table.storeId, storeId), ne(table.status, "booked"))).orderBy(desc(table.id)).limit(50),
    db.select().from(schema.aubergeRooms).where(eq(schema.aubergeRooms.storeId, storeId)),
  ]);
  return [...waiting, ...closed].map((b) => ({ ...b, roomName: rooms.find((r) => r.id === b.roomId)?.name ?? "" }));
}

async function getBooked(db: Database, bookingId: number): Promise<RoomBooking> {
  const booking = await db.select().from(schema.aubergeBookings).where(eq(schema.aubergeBookings.id, bookingId)).get();
  if (!booking || booking.status !== "booked") throw new Error(t("auberge.errors.bookingClosed"));
  return booking;
}

async function bookableRoom(db: Database, roomId: number, storeId: number) {
  const room = await db.select().from(schema.aubergeRooms).where(eq(schema.aubergeRooms.id, roomId)).get();
  if (!room || room.storeId !== storeId || !room.isActive) throw new Error(t("auberge.errors.roomMissing"));
  return room;
}

function assertDay(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || shiftDay(day, 0) !== day) throw new Error(t("auberge.errors.arrivalDay"));
}

async function insertDeposit(db: Database, booking: RoomBooking, amount: number, method: AubergePaymentMethod, userId: number) {
  const deposit = roundMoney(booking.deposit + amount);
  if (deposit > roomBookingTotal(booking)) throw new Error(t("auberge.errors.depositTooHigh"));
  await db.update(schema.aubergeBookings).set({ deposit }).where(eq(schema.aubergeBookings.id, booking.id)).run();
  await db.insert(schema.payments).values({
    referenceType: AUBERGE_BOOKING_DEPOSIT_KIND,
    referenceId: booking.id,
    method,
    amount,
    receivedBy: userId,
    storeId: booking.storeId,
  });
  await logAction(db, { userId, action: "auberge_add_deposit", entity: "auberge_booking", entityId: booking.id, metadata: { number: booking.number, amount } });
}

export interface RoomBookingInput extends GuestInput {
  roomId: number;
  arrivalDay: string;
  nights: number;
  userId: number;
}

export async function createRoomBooking(
  db: Database,
  input: RoomBookingInput & { storeId: number; deposit?: number; method?: AubergePaymentMethod },
  actingPermissions: PermissionSet,
): Promise<RoomBooking> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertDay(input.arrivalDay);
  if (input.arrivalDay < todayISO()) throw new Error(t("auberge.errors.arrivalPast"));
  assertCount(input.nights, "auberge.errors.units");
  const guest = guestValues(input, "night");
  const deposit = roundMoney(input.deposit ?? 0);
  if (deposit !== 0) assertValidAmount(deposit);
  const method = input.method ?? "cash";
  assertMethod(method);
  return withTransaction(async () => {
    const room = await bookableRoom(db, input.roomId, input.storeId);
    if (!(room.nightPrice > 0)) throw new Error(t("auberge.errors.notOffered"));
    await assertRoomFree(db, room.id, input.arrivalDay, shiftDay(input.arrivalDay, input.nights));
    const booking = await db
      .insert(schema.aubergeBookings)
      .values({
        ...guest,
        guestName: guest.guestName!,
        number: await nextDocumentNumber(db, schema.aubergeBookings, "RES"),
        storeId: input.storeId,
        roomId: room.id,
        arrivalDay: input.arrivalDay,
        nights: input.nights,
        unitPrice: room.nightPrice,
        touristTax: (await getSettings(db)).aubergeTouristTax,
        createdBy: input.userId,
      })
      .returning()
      .get();
    await logAction(db, {
      userId: input.userId,
      action: "auberge_book",
      entity: "auberge_booking",
      entityId: booking.id,
      metadata: { number: booking.number, room: room.name, units: booking.nights },
    });
    if (deposit > 0) await insertDeposit(db, booking, deposit, method, input.userId);
    return { ...booking, deposit };
  });
}

/** Changer les dates, la chambre ou le client. Le prix convenu reste. */
export async function updateRoomBooking(db: Database, input: RoomBookingInput & { bookingId: number }, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertDay(input.arrivalDay);
  assertCount(input.nights, "auberge.errors.units");
  const guest = guestValues(input, "night");
  await withTransaction(async () => {
    const booking = await getBooked(db, input.bookingId);
    if (input.arrivalDay !== booking.arrivalDay && input.arrivalDay < todayISO()) throw new Error(t("auberge.errors.arrivalPast"));
    const room = await bookableRoom(db, input.roomId, booking.storeId);
    await assertRoomFree(db, room.id, input.arrivalDay, shiftDay(input.arrivalDay, input.nights), { bookingId: booking.id });
    const next = { ...guest, guestName: guest.guestName!, roomId: room.id, arrivalDay: input.arrivalDay, nights: input.nights };
    if (booking.deposit > roomBookingTotal({ ...booking, ...next })) throw new Error(t("auberge.errors.depositTooHigh"));
    await db.update(schema.aubergeBookings).set(next).where(eq(schema.aubergeBookings.id, booking.id)).run();
    await logAction(db, {
      userId: input.userId,
      action: "auberge_update_booking",
      entity: "auberge_booking",
      entityId: booking.id,
      metadata: { number: booking.number, units: { from: booking.nights, to: input.nights }, roomId: { from: booking.roomId, to: room.id } },
    });
  });
}

export async function addRoomBookingDeposit(
  db: Database,
  input: { bookingId: number; amount: number; method: AubergePaymentMethod; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertMethod(input.method);
  assertValidAmount(input.amount);
  await withTransaction(async () => insertDeposit(db, await getBooked(db, input.bookingId), roundMoney(input.amount), input.method, input.userId));
}

export interface CancelRoomBookingInput {
  bookingId: number;
  /** Obligatoire si une avance a été versée. */
  deposit?: "refund" | "keep";
  refundMethod?: AubergePaymentMethod;
  reason: string;
  userId: number;
  approval?: ApprovalInput;
}

/** Annuler libère les dates. Avec une avance : un responsable choisit de la rendre ou de la conserver. */
export async function cancelRoomBooking(db: Database, input: CancelRoomBookingInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("auberge.errors.reasonRequired"));
  const booking = await getBooked(db, input.bookingId);
  if (booking.deposit > 0) {
    requirePermission(actingPermissions, "approve_actions");
    if (input.deposit !== "refund" && input.deposit !== "keep") throw new Error(t("auberge.errors.depositChoiceRequired"));
  }

  if (booking.deposit > 0 && input.deposit === "keep") {
    // L'avance conservée est une indemnité : vendue sans TVA ni client.
    const lodgingId = await ensureLodgingVariant(db, "night");
    const locations = await ensureLocationsForStore(db, booking.storeId);
    await createSale(
      db,
      {
        userId: input.userId,
        customerId: null,
        saleMode: "form",
        items: [{ variantId: lodgingId, quantity: 1, unitPrice: booking.deposit, taxRate: 0 }],
        paymentMethod: "cash",
        surfaceLocationId: locations.surface_vente,
        storeId: booking.storeId,
        extensions: { [AUBERGE_MODULE_ID]: { bookingId: booking.id, outcome: "kept" } satisfies AubergeSaleData },
      },
      actingPermissions,
    );
  } else {
    const refund = booking.deposit > 0;
    const method = input.refundMethod ?? "cash";
    if (refund) {
      requirePermission(actingPermissions, "manage_refunds");
      assertMethod(method);
    }
    const verifiedApproverId = refund ? await verifyApprovalInput(db, input.userId, input.approval) : null;
    await withTransaction(async () => {
      const current = await getBooked(db, booking.id);
      if (current.deposit > 0) {
        if (!refund) throw new Error(t("auberge.errors.depositChoiceRequired"));
        await checkApproval(db, { kind: "refund", amount: current.deposit, userId: input.userId, actingPermissions, verifiedApproverId });
        await db.insert(schema.payments).values({
          referenceType: AUBERGE_BOOKING_REFUND_KIND,
          referenceId: current.id,
          method,
          amount: current.deposit,
          receivedBy: input.userId,
          storeId: current.storeId,
        });
      }
      await db
        .update(schema.aubergeBookings)
        .set({ status: "cancelled", depositOutcome: refund ? "refunded" : null, closedBy: input.userId, closedAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(schema.aubergeBookings.id, current.id))
        .run();
    });
  }
  await logAction(db, {
    userId: input.userId,
    action: "auberge_cancel_booking",
    entity: "auberge_booking",
    entityId: booking.id,
    metadata: { number: booking.number, reason, deposit: booking.deposit, outcome: booking.deposit > 0 ? input.deposit : null },
  });
}

/** Le client est là : la réservation devient le séjour, au prix convenu, avec son avance. */
export async function checkInRoomBooking(
  db: Database,
  input: { bookingId: number; guestIdNumber?: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<StayWithItems> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const id = await withTransaction(async () => {
    const booking = await getBooked(db, input.bookingId);
    const today = todayISO();
    const end = shiftDay(booking.arrivalDay, booking.nights);
    if (today < booking.arrivalDay) throw new Error(t("auberge.errors.arrivalEarly"));
    if (today >= end) throw new Error(t("auberge.errors.arrivalOver"));
    const room = await bookableRoom(db, booking.roomId, booking.storeId);
    if (await openStayOfRoom(db, room.id)) throw new Error(t("auberge.errors.roomOccupied"));
    // Arrivé en retard : seules les nuits restantes sont prévues.
    const units = nightsBetween(today, end);
    const stay = await db
      .insert(schema.aubergeStays)
      .values({
        number: await nextDocumentNumber(db, schema.aubergeStays, "SEJ"),
        storeId: booking.storeId,
        roomId: room.id,
        kind: "night",
        guestName: booking.guestName,
        guestPhone: booking.guestPhone,
        guestIdNumber: input.guestIdNumber?.trim() || booking.guestIdNumber,
        guests: booking.guests,
        note: booking.note,
        plannedUnits: units,
        unitPrice: booking.unitPrice,
        touristTax: booking.touristTax,
        deposit: booking.deposit,
        createdBy: input.userId,
      })
      .returning()
      .get();
    await db
      .update(schema.aubergeBookings)
      .set({ status: "arrived", stayId: stay.id, closedBy: input.userId, closedAt: sql`CURRENT_TIMESTAMP` })
      .where(eq(schema.aubergeBookings.id, booking.id))
      .run();
    await db.update(schema.aubergeRooms).set({ needsCleaning: false }).where(eq(schema.aubergeRooms.id, room.id)).run();
    await logAction(db, {
      userId: input.userId,
      action: "auberge_check_in",
      entity: "auberge_stay",
      entityId: stay.id,
      metadata: { number: stay.number, room: room.name, kind: "night", units },
    });
    return stay.id;
  });
  return (await getStay(db, id))!;
}

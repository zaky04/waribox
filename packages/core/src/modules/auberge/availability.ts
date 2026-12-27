import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { utcToLocalDay } from "../../domain/localDay";
import { shiftDay } from "./billing";

// Une chambre n'est promise qu'une fois par nuit : réservations en attente et nuitées en cours. Les jours sont locaux,
// la fin est exclue (le jour du départ, la chambre se reloue). Un passage ne bloque pas une nuit.

export const formatDay = (day: string) => day.split("-").reverse().join("/");

/** Refuse [from, to) si la chambre est déjà réservée ou occupée sur une de ces nuits. À appeler dans la transaction. */
export async function assertRoomFree(
  db: Database,
  roomId: number,
  from: string,
  to: string,
  except: { bookingId?: number; stayId?: number } = {},
): Promise<void> {
  if (to <= from) return;
  const bookings = await db
    .select()
    .from(schema.aubergeBookings)
    .where(and(eq(schema.aubergeBookings.roomId, roomId), eq(schema.aubergeBookings.status, "booked")))
    .orderBy(asc(schema.aubergeBookings.arrivalDay));
  const booked = bookings.find((b) => b.id !== except.bookingId && b.arrivalDay < to && shiftDay(b.arrivalDay, b.nights) > from);
  if (booked) {
    throw new Error(t("auberge.errors.booked", { number: booked.number, from: formatDay(booked.arrivalDay), to: formatDay(shiftDay(booked.arrivalDay, booked.nights)) }));
  }
  const stay = await db
    .select()
    .from(schema.aubergeStays)
    .where(and(eq(schema.aubergeStays.roomId, roomId), eq(schema.aubergeStays.status, "open")))
    .get();
  if (!stay || stay.id === except.stayId || stay.kind !== "night") return;
  const arrival = utcToLocalDay(stay.checkInAt);
  const planned = shiftDay(arrival, stay.plannedUnits);
  // Un client qui a dépassé la date prévue tient la chambre jusqu'à aujourd'hui.
  const end = planned > todayISO() ? planned : todayISO();
  if (arrival < to && end > from) throw new Error(t("auberge.errors.stayUntil", { to: formatDay(end) }));
}

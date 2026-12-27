import { schema } from "@gestion-boutique/database";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { todayISO } from "../../domain/expiry";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { buildAccountantExport } from "../../services/AccountantExportService";
import { getBalanceSheet } from "../../services/AccountingService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { updateSettings } from "../../services/SettingsService";
import { getPrepaidAmountForSale } from "../../services/saleExtensions";
import { getJournalTresorerie } from "../../services/SyscohadaService";
import { isLateDeparture, shiftDay } from "./billing";
import { addRoomBookingDeposit, cancelRoomBooking, checkInRoomBooking, createRoomBooking, listRoomBookings, updateRoomBooking } from "./AubergeBookings";
import { checkIn, checkoutStay, convertToNight, exportGuestRegister, getStay, listRooms, saveAubergeSettings, saveRoom, updateStay, type Room } from "./AubergeService";

let device: TestDevice;
let biz: SeededBusiness;
let rooms: Room[];

const today = todayISO();
const range = { from: "2000-01-01", to: today };
const db = () => device.db!;
const admin = () => biz.admin.permissions;
const user = () => biz.admin.id;

const drawer = async () => getExpectedCashAmount(db(), (await db().select().from(schema.cashSessions).get())!);
const liability = async () => (await getBalanceSheet(db(), today)).moduleLiabilities.find((l) => l.id === "auberge")?.amount ?? 0;
const gap = async () => (await getBalanceSheet(db(), today)).equityGap;
const reload = async (id: number) => (await getStay(db(), id))!;
const saleOf = async (saleId: number) => (await db().select().from(schema.sales).where(eq(schema.sales.id, saleId)).get())!;
const booking = async (id: number) => (await db().select().from(schema.aubergeBookings).where(eq(schema.aubergeBookings.id, id)).get())!;
const settings = (checkoutTime: string, lateFee: number, touristTax: number) =>
  saveAubergeSettings(db(), { checkoutTime, lateFee, touristTax, userId: user() }, admin());

const book = (room: Room, inDays: number, nights: number, over: Partial<Parameters<typeof createRoomBooking>[1]> = {}) =>
  createRoomBooking(db(), { storeId: biz.storeId, roomId: room.id, arrivalDay: shiftDay(today, inDays), nights, guestName: "Awa Koné", userId: user(), ...over }, admin());
const walkIn = (room: Room, units: number, kind: "night" | "passage" = "night", guests = 1) =>
  checkIn(db(), { storeId: biz.storeId, roomId: room.id, kind, units, guests, guestName: "Koffi", userId: user() }, admin());
const pay = (stayId: number, units: number, over: Partial<Parameters<typeof checkoutStay>[1]> = {}, permissions = admin()) =>
  checkoutStay(db(), { stayId, units, paymentMethod: "cash", userId: user(), ...over }, permissions);
const arrivedYesterday = (stayId: number) =>
  db().update(schema.aubergeStays).set({ checkInAt: sql`datetime('now', '-1 day')` }).where(eq(schema.aubergeStays.id, stayId)).run();

beforeAll(async () => {
  device = await createDevice("auberge-bookings");
  biz = await seedBusiness(db());
  await updateSettings(db(), { taxEnabled: true, defaultTaxRate: 18 }, admin());
  await openSession(db(), { userId: user(), storeId: biz.storeId, openingAmount: 1000 }, admin());
  rooms = [];
  for (const name of ["1", "2", "3", "4", "5", "6"]) {
    rooms.push(await saveRoom(db(), { storeId: biz.storeId, name, nightPrice: 10000, passagePrice: 3000, passageHours: 3, userId: user() }, admin()));
  }
});

afterAll(async () => {
  await releaseDevices();
});

describe("réservations", () => {
  it("ne promet jamais deux fois la même nuit", async () => {
    const room = rooms[0]!;
    const first = await book(room, 5, 3);
    await expect(book(room, 7, 1)).rejects.toThrow(/RES-/);
    await expect(book(room, 4, 2)).rejects.toThrow(/RES-/);
    await book(room, 8, 1); // le jour du départ, la chambre se reloue
    await book(room, 3, 2);
    await expect(book(room, -1, 1)).rejects.toThrow();
    // Un client de passage dans la nuit : ni nuitée qui empiète, ni prolongation.
    await expect(walkIn(room, 4)).rejects.toThrow(/RES-/);
    const stay = await walkIn(room, 3);
    await expect(updateStay(db(), { stayId: stay.id, units: 4, guestName: "Koffi", userId: user() }, admin())).rejects.toThrow(/RES-/);
    // Ni réservation sur les nuits d'un client présent, ni modification qui chevauche.
    const other = rooms[1]!;
    await walkIn(other, 2);
    await expect(book(other, 1, 1)).rejects.toThrow();
    await expect(updateRoomBooking(db(), { bookingId: first.id, roomId: other.id, arrivalDay: shiftDay(today, 1), nights: 1, guestName: "Awa Koné", userId: user() }, admin())).rejects.toThrow();
    await expect(updateRoomBooking(db(), { bookingId: first.id, roomId: room.id, arrivalDay: shiftDay(today, 8), nights: 1, guestName: "Awa Koné", userId: user() }, admin())).rejects.toThrow(/RES-/);
    expect((await listRooms(db(), biz.storeId)).find((r) => r.id === room.id)!.nextBooking!.arrivalDay).toBe(shiftDay(today, 3));
    await expect(
      saveRoom(db(), { id: room.id, storeId: biz.storeId, name: "1", nightPrice: 10000, passagePrice: 3000, passageHours: 3, isActive: false, userId: user() }, admin()),
    ).rejects.toThrow();
    await pay(stay.id, 3);
  });

  it("garde l'avance comme une dette, puis la déduit à l'arrivée et au départ", async () => {
    const before = { drawer: await drawer(), gap: await gap(), liability: await liability() };
    const reserved = await book(rooms[2]!, 0, 2, { deposit: 4000 });
    await addRoomBookingDeposit(db(), { bookingId: reserved.id, amount: 1000, method: "cash", userId: user() }, admin());
    await expect(addRoomBookingDeposit(db(), { bookingId: reserved.id, amount: 90000, method: "cash", userId: user() }, admin())).rejects.toThrow();
    expect(await drawer()).toBe(before.drawer + 5000);
    expect(await liability()).toBe(before.liability + 5000);
    expect(await gap()).toBeCloseTo(before.gap);

    const stay = await checkInRoomBooking(db(), { bookingId: reserved.id, userId: user() }, admin());
    expect(stay).toMatchObject({ kind: "night", deposit: 5000, plannedUnits: 2, unitPrice: 10000 });
    expect((await booking(reserved.id)).status).toBe("arrived");
    expect(await liability()).toBe(before.liability + 5000);
    await expect(checkInRoomBooking(db(), { bookingId: reserved.id, userId: user() }, admin())).rejects.toThrow();

    await pay(stay.id, 2);
    expect(await drawer()).toBe(before.drawer + 20000);
    expect(await liability()).toBe(before.liability);
    expect(await gap()).toBeCloseTo(before.gap);
    expect(await getPrepaidAmountForSale(db(), (await reload(stay.id)).saleId!)).toBe(5000);
    expect(JSON.stringify(await getJournalTresorerie(db(), range))).toContain(reserved.number);
    expect(JSON.stringify(await buildAccountantExport(db(), range))).toContain(reserved.number);
  });

  it("annule en rendant ou en conservant l'avance, sous contrôle d'un responsable", async () => {
    const cashier = { manage_sales: true };
    const gapBefore = await gap();
    const liabilityBefore = await liability();
    const a = await book(rooms[3]!, 2, 1, { deposit: 3000 });
    await expect(cancelRoomBooking(db(), { bookingId: a.id, reason: "x", deposit: "refund", userId: user() }, cashier)).rejects.toThrow();
    await expect(cancelRoomBooking(db(), { bookingId: a.id, reason: "x", userId: user() }, admin())).rejects.toThrow();
    const beforeRefund = await drawer();
    await cancelRoomBooking(db(), { bookingId: a.id, reason: "empêché", deposit: "refund", userId: user() }, admin());
    expect(await drawer()).toBe(beforeRefund - 3000);

    const b = await book(rooms[3]!, 2, 1, { deposit: 2000 }); // les dates sont libérées
    const cash = await drawer();
    await cancelRoomBooking(db(), { bookingId: b.id, reason: "pas venu", deposit: "keep", userId: user() }, admin());
    expect(await drawer()).toBe(cash);
    expect(await booking(b.id)).toMatchObject({ status: "cancelled", depositOutcome: "kept" });
    expect(await getPrepaidAmountForSale(db(), (await booking(b.id)).saleId!)).toBe(2000);
    expect(await liability()).toBe(liabilityBefore);
    expect(await gap()).toBeCloseTo(gapBefore);
    expect((await listRoomBookings(db(), biz.storeId)).find((r) => r.id === b.id)!.status).toBe("cancelled");
  });

  it("n'ouvre le séjour que le jour venu, et rien sur un appareil relié", async () => {
    const later = await book(rooms[3]!, 10, 1);
    await expect(checkInRoomBooking(db(), { bookingId: later.id, userId: user() }, admin())).rejects.toThrow();
    setRelayDevice(true);
    try {
      await expect(book(rooms[3]!, 20, 1)).rejects.toThrow(MasterOnlyError);
    } finally {
      setRelayDevice(false);
    }
  });
});

describe("passage devenu nuitée", () => {
  it("remplace le passage par la nuit, au prix de la nuit", async () => {
    const stay = await walkIn(rooms[4]!, 1, "passage");
    await book(rooms[4]!, 1, 1);
    await expect(convertToNight(db(), { stayId: stay.id, units: 2, userId: user() }, admin())).rejects.toThrow(/RES-/);
    await convertToNight(db(), { stayId: stay.id, units: 1, userId: user() }, admin());
    expect(await reload(stay.id)).toMatchObject({ kind: "night", unitPrice: 10000, plannedUnits: 1 });
    await expect(convertToNight(db(), { stayId: stay.id, units: 1, userId: user() }, admin())).rejects.toThrow();
    await pay(stay.id, 1);
    expect((await saleOf((await reload(stay.id)).saleId!)).total).toBe(10000);
  });
});

describe("heure de départ et taxe de séjour", () => {
  it("reconnaît un départ tardif à l'heure réglée", () => {
    const at = (h: number) => new Date(2026, 2, 11, h, 0);
    expect(isLateDeparture("night", "2026-03-10 08:00:00", "12:00", at(11))).toBe(false);
    expect(isLateDeparture("night", "2026-03-10 08:00:00", "12:00", at(14))).toBe(true);
    expect(isLateDeparture("night", "2026-03-10 08:00:00", null, at(14))).toBe(false);
    expect(isLateDeparture("passage", "2026-03-10 08:00:00", "12:00", at(14))).toBe(false);
    expect(isLateDeparture("night", "2026-03-11 08:00:00", "12:00", at(14))).toBe(false);
  });

  it("facture le supplément de départ tardif, qu'un responsable seul peut lever", async () => {
    await expect(settings("25:00", 0, 0)).rejects.toThrow();
    await expect(saveAubergeSettings(db(), { checkoutTime: "", lateFee: 1, touristTax: 0, userId: user() }, { manage_sales: true })).rejects.toThrow();
    await settings("00:00", 2000, 0);
    const late = await walkIn(rooms[5]!, 1);
    await arrivedYesterday(late.id);
    const cashier = { manage_sales: true };
    await expect(pay(late.id, 1, { waiveLateFee: true }, cashier)).rejects.toThrow();
    await pay(late.id, 1);
    expect((await saleOf((await reload(late.id)).saleId!)).total).toBe(12000);
    expect((await reload(late.id)).lateFee).toBe(2000);

    const forgiven = await walkIn(rooms[5]!, 1);
    await arrivedYesterday(forgiven.id);
    await pay(forgiven.id, 1, { waiveLateFee: true });
    expect((await saleOf((await reload(forgiven.id)).saleId!)).total).toBe(10000);
    await settings("", 0, 0);
  });

  it("ajoute la taxe par personne et par nuit, sans TVA ni remise, et rien quand elle est à 0", async () => {
    await settings("", 0, 500);
    const stay = await walkIn(rooms[5]!, 2, "night", 3);
    const reserved = await book(rooms[5]!, 30, 1);
    expect(reserved.touristTax).toBe(500);
    await settings("", 0, 900); // figée à l'arrivée
    const gapBefore = await gap();
    await expect(pay(stay.id, 2, { discount: 20001 })).rejects.toThrow();
    await pay(stay.id, 2);
    const sale = await saleOf((await reload(stay.id)).saleId!);
    expect(sale.total).toBe(23000);
    expect(sale.taxTotal).toBeCloseTo((20000 * 18) / 118, 0);
    expect(await gap()).toBeCloseTo(gapBefore);
    expect(JSON.stringify(await buildAccountantExport(db(), range))).toContain("3000");

    await settings("", 0, 0);
    const free = await walkIn(rooms[5]!, 1, "night", 3);
    await pay(free.id, 1);
    expect((await saleOf((await reload(free.id)).saleId!)).total).toBe(10000);
  });
});

describe("registre à exporter", () => {
  it("liste les clients de la période, sous droit d'export", async () => {
    await expect(exportGuestRegister(db(), { storeId: biz.storeId, from: today, to: today, userId: user() }, { manage_sales: true })).rejects.toThrow();
    const sheet = await exportGuestRegister(db(), { storeId: biz.storeId, from: today, to: today, userId: user() }, admin());
    expect(sheet.rows.length).toBeGreaterThan(5);
    expect(Object.values(sheet.rows[0]!)).toContain("Koffi");
    const nothing = await exportGuestRegister(db(), { storeId: biz.storeId, from: "2000-01-01", to: "2000-01-02", userId: user() }, admin());
    expect(nothing.rows).toEqual([]);
  });
});

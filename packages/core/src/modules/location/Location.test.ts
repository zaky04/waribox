import { schema } from "@gestion-boutique/database";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { getActiveSession, getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getReceiptExtras } from "../../services/receiptExtensions";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { getStockLevels, transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { getActivityProfile } from "../activities";
import { peakCommitted } from "./availability";
import { getOutQuantities } from "./LocationExtensions";
import {
  addBookingAdvance,
  cancelBooking,
  closeBooking,
  createBooking,
  departBooking,
  getAvailability,
  listBookings,
  recordReturn,
  resolveRepair,
  saveLocationItem,
  updateBooking,
  type CreateBookingInput,
  type UpdateBookingInput,
} from "./LocationService";

let device: TestDevice;
let biz: SeededBusiness;
let chairs: number;
let customerId: number;

const db = () => device.db!;
const admin = () => biz.admin.permissions;
const owned = async () => (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === chairs).reduce((n, l) => n + l.quantity, 0);
const free = async (from: string, to: string, today = "2026-01-01") =>
  (await getAvailability(db(), { storeId: biz.storeId, from, to, variantIds: [chairs], today })).get(chairs)!.available;

const book = (quantity: number, startDate: string, endDate: string, extra: Partial<CreateBookingInput> = {}) =>
  createBooking(db(), { storeId: biz.storeId, customerId, startDate, endDate, lines: [{ variantId: chairs, quantity }], userId: biz.admin.id, today: "2026-01-01", ...extra }, admin());
const depart = (bookingId: number, caution: number, today: string) =>
  departBooking(db(), { bookingId, caution, paymentMethod: "cash", userId: biz.admin.id, today }, admin());
const view = async (id: number) => {
  const list = await listBookings(db(), biz.storeId, "2026-01-01");
  return [...list.out, ...list.reserved, ...list.done].find((b) => b.id === id)!;
};
const giveBack = async (bookingId: number, good: number, broken: number, missing: number, today: string) => {
  const line = (await view(bookingId)).lines[0]!;
  await recordReturn(db(), { bookingId, lines: [{ lineId: line.lineId, good, broken, missing }], userId: biz.admin.id, today }, admin());
};

beforeAll(async () => {
  device = await createDevice("location");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "location" }, admin());
  const p = await createProduct(db(), { name: "Chaise", purchasePrice: 3000, salePrice: 0, createdBy: biz.admin.id }, admin());
  chairs = p.defaultVariant.id;
  const supplierId = (await createSupplier(db(), { name: "F", createdBy: biz.admin.id }, admin())).id;
  await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId: chairs, quantity: 100, unitCost: 3000 }], paymentMethod: "card", storeId: biz.storeId }, admin());
  await transferStock(db(), { variantId: chairs, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 40, userId: biz.admin.id }, admin());
  await saveLocationItem(db(), { variantId: chairs, dailyRate: 100, cautionPerUnit: 500, replacementPrice: 4000, userId: biz.admin.id }, admin());
  customerId = (await createCustomer(db(), { fullName: "Mariage Koné", createdBy: biz.admin.id }, admin())).id;
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, admin());
});

afterAll(releaseDevices);

describe("location de matériel", () => {
  it("propose l'activité et calcule un pic, pas une somme", () => {
    expect(getActivityProfile("location")?.required).toContain("customers");
    const c = [
      { variantId: 1, from: "2026-02-01", to: "2026-02-02", quantity: 5 },
      { variantId: 1, from: "2026-02-04", to: "2026-02-05", quantity: 7 },
    ];
    expect(peakCommitted(c, 1, "2026-02-01", "2026-02-05")).toBe(7);
  });

  it("réserve par date, refuse la surréservation et encaisse une avance hors chiffre d'affaires", async () => {
    const booking = await book(60, "2026-02-10", "2026-02-12", { advance: 5000 });
    expect(booking.rentalTotal).toBe(60 * 100 * 2);
    expect(await free("2026-02-12", "2026-02-13")).toBe(40);
    expect(await free("2026-02-13", "2026-02-14")).toBe(100);
    await expect(book(41, "2026-02-11", "2026-02-11")).rejects.toThrow();
    expect(await owned()).toBe(100);
    expect((await db().select().from(schema.sales).all()).length).toBe(0);
    expect((await getBalanceSheet(db(), "2099-01-01")).moduleLiabilities.find((l) => l.id === "location")?.amount).toBe(5000);
    await cancelBooking(db(), { bookingId: booking.id, advance: "refund", userId: biz.admin.id }, admin());
    expect(await free("2026-02-11", "2026-02-11")).toBe(100);
  });

  it("sort, revient avec du cassé et du manquant en retard, retient la caution et rend le reste", async () => {
    const cashBefore = await expected();
    const booking = await book(20, "2026-03-01", "2026-03-02", { advance: 1000 });
    await depart(booking.id, 30000, "2026-03-01");
    expect(await owned()).toBe(100); // le matériel reste à nous
    expect((await getOutQuantities(db(), biz.storeId)).get(chairs)).toBe(20);
    expect(await expected()).toBe(cashBefore + 2000 + 30000); // avance + solde + caution
    const sale = (await db().select().from(schema.sales).all()).at(-1)!;
    expect(sale.total).toBe(2000);
    expect((await getReceiptExtras(db(), sale.id)).notes.join(" ")).toContain(booking.number);

    await giveBack(booking.id, 15, 0, 0, "2026-03-02");
    await expect(closeBooking(db(), { bookingId: booking.id, paymentMethod: "cash", userId: biz.admin.id }, admin())).rejects.toThrow();
    await expect(giveBack(booking.id, 6, 0, 0, "2026-03-04")).rejects.toThrow();
    await giveBack(booking.id, 2, 1, 2, "2026-03-04"); // 2 jours de retard
    expect(await owned()).toBe(97);
    expect((await view(booking.id)).charges).toEqual({ penalty: 600, damages: 12000 });

    await closeBooking(db(), { bookingId: booking.id, paymentMethod: "cash", userId: biz.admin.id }, admin());
    const closed = await view(booking.id);
    expect(closed.status).toBe("closed");
    expect(closed.cautionUsed).toBe(12600);
    expect(await expected()).toBe(cashBefore + 2000 + 12600);
    expect((await getBalanceSheet(db(), "2099-01-01")).moduleLiabilities.find((l) => l.id === "location")).toBeUndefined();
    const income = await getIncomeStatement(db(), { from: "2000-01-01", to: "2099-01-01" });
    expect(income.lossesTotal).toBe(9000);
  });

  it("encaisse ce que la caution ne couvre pas ; un rabais sur la casse demande un responsable", async () => {
    const booking = await book(5, "2026-04-01", "2026-04-02");
    await depart(booking.id, 1000, "2026-04-01");
    await giveBack(booking.id, 0, 0, 5, "2026-04-02");
    const cashier = biz.cashier.permissions;
    await expect(
      closeBooking(db(), { bookingId: booking.id, damages: 100, paymentMethod: "cash", userId: biz.cashier.id }, cashier),
    ).rejects.toThrow();
    const before = await expected();
    await closeBooking(db(), { bookingId: booking.id, paymentMethod: "cash", userId: biz.admin.id }, admin());
    expect(await expected()).toBe(before + 19000);
  });

  it("rend toute la caution quand tout revient à l'heure, sans seconde vente", async () => {
    const booking = await book(5, "2026-05-01", "2026-05-02");
    await depart(booking.id, 2500, "2026-05-01");
    await giveBack(booking.id, 5, 0, 0, "2026-05-02");
    const before = await expected();
    const sales = (await db().select().from(schema.sales).all()).length;
    await closeBooking(db(), { bookingId: booking.id, paymentMethod: "cash", userId: biz.admin.id }, admin());
    expect(await expected()).toBe(before - 2500);
    expect((await db().select().from(schema.sales).all()).length).toBe(sales);
  });

  it("garde l'avance d'une réservation annulée, et un matériel dehors ne se vend pas", async () => {
    const booking = await book(5, "2026-06-01", "2026-06-02", { advance: 300 });
    await cancelBooking(db(), { bookingId: booking.id, advance: "keep", userId: biz.admin.id }, admin());
    expect((await db().select().from(schema.locationBookings).where(eq(schema.locationBookings.id, booking.id)).get())!.advanceOutcome).toBe("kept");

    const have = await owned();
    const big = await book(have, "2026-07-01", "2026-07-02");
    await depart(big.id, 0, "2026-07-01");
    await expect(
      createSale(db(), { userId: biz.admin.id, saleMode: "pos", items: [{ variantId: chairs, quantity: 1, unitPrice: 100 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId }, admin()),
    ).rejects.toThrow();
    // En retard, il reste engagé aujourd'hui.
    expect(await free("2026-07-05", "2026-07-05", "2026-07-05")).toBe(0);
  });
});

const update = (bookingId: number, quantity: number, startDate: string, endDate: string, extra: Partial<UpdateBookingInput> = {}) =>
  updateBooking(db(), { bookingId, startDate, endDate, lines: [{ variantId: chairs, quantity }], userId: biz.admin.id, today: "2026-01-01", ...extra }, admin());
const advanceOwed = async (asOf = "2099-01-01") =>
  (await getBalanceSheet(db(), asOf)).moduleLiabilities.find((l) => l.id === "location")?.amount ?? 0;

describe("location : modification et avance après coup", () => {
  it("change dates et quantités en ignorant sa propre réservation, et refuse ce qui n'est pas libre", async () => {
    const have = await free("2027-02-01", "2027-02-03");
    const mine = await book(have, "2027-02-01", "2027-02-03");
    const other = await book(10, "2027-03-01", "2027-03-02");
    await update(mine.id, have - 1, "2027-02-02", "2027-02-05");
    const changed = await view(mine.id);
    expect([changed.startDate, changed.endDate, changed.days, changed.lines[0]!.quantity]).toEqual(["2027-02-02", "2027-02-05", 3, have - 1]);
    expect(changed.rentalTotal).toBe((have - 1) * 100 * 3);
    await expect(update(mine.id, have, "2027-03-01", "2027-03-02")).rejects.toThrow();
    await cancelBooking(db(), { bookingId: other.id, userId: biz.admin.id }, admin());
    await cancelBooking(db(), { bookingId: mine.id, userId: biz.admin.id }, admin());
  });

  it("ajoute une avance sans dépasser le total, et rend le trop-perçu quand le total baisse", async () => {
    const owedBefore = await advanceOwed();
    const cashBefore = await expected();
    const b = await book(10, "2027-04-01", "2027-04-02", { advance: 300 });
    await addBookingAdvance(db(), { bookingId: b.id, amount: 500, method: "cash", userId: biz.admin.id }, admin());
    expect((await view(b.id)).advance).toBe(800);
    await expect(addBookingAdvance(db(), { bookingId: b.id, amount: 201, method: "cash", userId: biz.admin.id }, admin())).rejects.toThrow();
    expect(await advanceOwed()).toBe(owedBefore + 800);

    // Total ramené à 500 : sans mode de restitution, rien ne change.
    await expect(update(b.id, 5, "2027-04-01", "2027-04-02")).rejects.toThrow();
    expect((await view(b.id)).rentalTotal).toBe(1000);
    await update(b.id, 5, "2027-04-01", "2027-04-02", { refundMethod: "cash" });
    expect((await view(b.id)).advance).toBe(500);
    expect(await expected()).toBe(cashBefore + 500);
    expect(await advanceOwed()).toBe(owedBefore + 500);

    // Une avance ajoutée aujourd'hui ne figure pas au bilan d'une date passée.
    await db().update(schema.payments).set({ createdAt: "2025-06-01 10:00:00" }).where(and(eq(schema.payments.referenceId, b.id), eq(schema.payments.referenceType, "location_advance")));
    await db().update(schema.payments).set({ createdAt: "2025-06-01 10:00:00" }).where(and(eq(schema.payments.referenceId, b.id), eq(schema.payments.referenceType, "location_advance_refund")));
    await db().update(schema.locationBookings).set({ createdAt: "2025-06-01 10:00:00" }).where(eq(schema.locationBookings.id, b.id));
    await update(b.id, 8, "2027-04-01", "2027-04-02");
    await addBookingAdvance(db(), { bookingId: b.id, amount: 100, method: "cash", userId: biz.admin.id }, admin());
    expect(await advanceOwed("2025-12-31")).toBe(500);
    expect(await advanceOwed()).toBe(owedBefore + 600);
    await cancelBooking(db(), { bookingId: b.id, advance: "refund", userId: biz.admin.id }, admin());
  });
});

describe("location : livraison, installation et pièce d'identité", () => {
  // Le dernier test ci-dessus laisse tout le parc dehors : on le fait rentrer.
  beforeAll(async () => {
    for (const b of (await listBookings(db(), biz.storeId, "2026-07-05")).out) {
      await giveBack(b.id, b.lines[0]!.outstanding, 0, 0, "2026-07-02");
      await closeBooking(db(), { bookingId: b.id, paymentMethod: "cash", userId: biz.admin.id }, admin());
    }
  });

  it("compte les frais dans le total et les vend au départ, sans écrire la pièce au ticket ni à l'audit", async () => {
    const b = await book(5, "2027-05-01", "2027-05-02", { deliveryFee: 2000, setupFee: 1500, idDocument: "CNI C0099887" });
    expect(b.rentalTotal).toBe(500 + 2000 + 1500);
    expect(b.idDocument).toBe("CNI C0099887");
    const before = await expected();
    await depart(b.id, 0, "2027-05-01");
    expect(await expected()).toBe(before + 4000);
    const sale = (await db().select().from(schema.sales).all()).at(-1)!;
    expect(sale.total).toBe(4000);
    expect((await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id))).map((i) => i.unitPrice).sort((x, y) => x - y)).toEqual([500, 1500, 2000]);
    expect(JSON.stringify(await getReceiptExtras(db(), sale.id))).not.toContain("C0099887");
    expect(JSON.stringify(await db().select().from(schema.auditLog).all())).not.toContain("C0099887");
    await giveBack(b.id, 5, 0, 0, "2027-05-02");
    await closeBooking(db(), { bookingId: b.id, paymentMethod: "cash", userId: biz.admin.id }, admin());
  });
});

describe("location : réparation", () => {
  it("garde au stock ce qui est réparable, sans le proposer, jusqu'à « réparé » ou « irréparable »", async () => {
    const stock = await owned();
    const available = await free("2028-01-01", "2028-01-02");
    const b = await book(10, "2027-06-01", "2027-06-02");
    await depart(b.id, 20000, "2027-06-01");
    const line = (await view(b.id)).lines[0]!;
    await recordReturn(
      db(),
      { bookingId: b.id, lines: [{ lineId: line.lineId, good: 7, broken: 0, missing: 0, repair: 3, repairFee: 2500 }], userId: biz.admin.id, today: "2027-06-02" },
      admin(),
    );
    expect(await owned()).toBe(stock); // rien n'est sorti
    expect((await view(b.id)).charges.damages).toBe(2500);
    await closeBooking(db(), { bookingId: b.id, paymentMethod: "cash", userId: biz.admin.id }, admin());

    expect(await free("2028-01-01", "2028-01-02")).toBe(available - 3);
    await expect(
      createSale(db(), { userId: biz.admin.id, saleMode: "pos", items: [{ variantId: chairs, quantity: stock - 2, unitPrice: 100 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId }, admin()),
    ).rejects.toThrow();

    const repair = (await listBookings(db(), biz.storeId, "2027-06-02")).repairs.find((r) => r.number === b.number)!;
    expect(repair.quantity).toBe(3);
    await resolveRepair(db(), { returnId: repair.returnId, repaired: 2, scrapped: 0, userId: biz.admin.id }, admin());
    expect(await free("2028-01-01", "2028-01-02")).toBe(available - 1);
    await expect(resolveRepair(db(), { returnId: repair.returnId, repaired: 2, scrapped: 0, userId: biz.admin.id }, admin())).rejects.toThrow();
    await resolveRepair(db(), { returnId: repair.returnId, repaired: 0, scrapped: 1, userId: biz.admin.id }, admin());
    expect(await owned()).toBe(stock - 1);
    expect(await free("2028-01-01", "2028-01-02")).toBe(available - 1);
    expect((await listBookings(db(), biz.storeId, "2027-06-02")).repairs).toEqual([]);
  });
});

async function expected(): Promise<number> {
  const amount = await getExpectedCashAmount(db(), (await getActiveSession(db(), biz.admin.id, biz.storeId))!);
  return typeof amount === "number" ? amount : (amount as { expected: number }).expected;
}

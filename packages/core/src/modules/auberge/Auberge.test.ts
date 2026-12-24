import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { todayISO } from "../../domain/expiry";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { buildAccountantExport } from "../../services/AccountantExportService";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSale } from "../../services/SalesService";
import { createSupplier } from "../../services/SuppliersService";
import { getReceiptExtras } from "../../services/receiptExtensions";
import { getCashFlow } from "../../services/ReportsService";
import { getIngredientVariants, getPrepaidAmountForSale } from "../../services/saleExtensions";
import { updateSettings } from "../../services/SettingsService";
import { getStockLevels, transferStock } from "../../services/StockService";
import { getJournalTresorerie } from "../../services/SyscohadaService";
import { elapsedUnits, stayTotal } from "./billing";
import { getOpenNoteQuantities } from "./AubergeExtensions";
import {
  addStayDeposit,
  addStayItem,
  cancelStay,
  checkIn,
  checkoutStay,
  getStay,
  listRooms,
  listStays,
  refundStayDeposit,
  removeStayItem,
  saveRoom,
  updateStay,
  type Room,
} from "./AubergeService";

let device: TestDevice;
let biz: SeededBusiness;
let beerId: number;
let room1: Room;
let room2: Room;

const day = todayISO();
const range = { from: "2000-01-01", to: day };
const db = () => device.db!;
const admin = () => biz.admin.permissions;

const stock = async () =>
  (await getStockLevels(db())).filter((l) => l.variantId === beerId && l.locationId === biz.locations.surface).reduce((s, l) => s + l.quantity, 0);
const cashFlow = async () => (await getCashFlow(db(), range)).byMonth.reduce((sum, m) => sum + m.net, 0);
const drawer = async () => getExpectedCashAmount(db(), (await db().select().from(schema.cashSessions).get())!);
const liability = async () => (await getBalanceSheet(db(), day)).moduleLiabilities.find((l) => l.id === "auberge")?.amount ?? 0;
const gap = async () => (await getBalanceSheet(db(), day)).equityGap;
const reload = async (id: number) => (await getStay(db(), id))!;

const arrive = (roomId: number, over: Partial<Parameters<typeof checkIn>[1]> = {}) =>
  checkIn(db(), { storeId: biz.storeId, roomId, kind: "night", units: 2, guestName: "Awa Koné", userId: biz.admin.id, ...over }, admin());
const drink = (stayId: number, quantity: number) => addStayItem(db(), { stayId, variantId: beerId, quantity, userId: biz.admin.id }, admin());
const pay = (stayId: number, units: number, paymentMethod: "cash" | "credit" = "cash") =>
  checkoutStay(db(), { stayId, units, paymentMethod, userId: biz.admin.id }, admin());
const advance = (stayId: number, amount: number) => addStayDeposit(db(), { stayId, amount, method: "cash", userId: biz.admin.id }, admin());

beforeAll(async () => {
  device = await createDevice("auberge");
  biz = await seedBusiness(db());
  await updateSettings(db(), { taxEnabled: true, defaultTaxRate: 18 }, admin());
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 1000 }, admin());
  const supplierId = (await createSupplier(db(), { name: "Dépôt", createdBy: biz.admin.id }, admin())).id;
  const product = await createProduct(db(), { name: "Bière", purchasePrice: 500, salePrice: 1000, lowStockThreshold: 0, createdBy: biz.admin.id }, admin());
  beerId = product.defaultVariant.id;
  await createPurchase(
    db(),
    { supplierId, items: [{ variantId: beerId, quantity: 20, unitCost: 500 }], amountPaid: 10000, paymentMethod: "cash", storeId: biz.storeId, userId: biz.admin.id },
    admin(),
  );
  await transferStock(db(), { variantId: beerId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 10, userId: biz.admin.id }, admin());
  const room = (name: string) =>
    saveRoom(db(), { storeId: biz.storeId, name, nightPrice: 10000, passagePrice: 3000, passageHours: 3, userId: biz.admin.id }, admin());
  room1 = await room("1");
  room2 = await room("2");
});

afterAll(async () => {
  await releaseDevices();
});

describe("décompte", () => {
  it("compte les nuits en jours et les passages par tranche, avec une tolérance", () => {
    const now = new Date("2026-03-10T12:00:00Z");
    expect(elapsedUnits("night", "2026-03-10 08:00:00", 3, now)).toBe(1);
    expect(elapsedUnits("night", "2026-03-07 20:00:00", 3, now)).toBe(3);
    expect(elapsedUnits("passage", "2026-03-10 09:00:00", 3, now)).toBe(1);
    expect(elapsedUnits("passage", "2026-03-10 08:50:00", 3, now)).toBe(1); // 10 min de dépassement : toléré
    expect(elapsedUnits("passage", "2026-03-10 08:30:00", 3, now)).toBe(2);
    expect(stayTotal(2, 10000, [{ quantity: 3, unitPrice: 1000 }])).toBe(23000);
  });
});

describe("séjour", () => {
  it("refuse une chambre occupée, une nuitée sans nom et une chambre en double", async () => {
    await expect(arrive(room1.id, { guestName: " " })).rejects.toThrow();
    const stay = await arrive(room1.id);
    await expect(arrive(room1.id)).rejects.toThrow();
    await expect(saveRoom(db(), { storeId: biz.storeId, name: "1", nightPrice: 1, passagePrice: 0, passageHours: 3, userId: biz.admin.id }, admin())).rejects.toThrow();
    await expect(updateStay(db(), { stayId: stay.id, units: 1, roomId: room2.id, guestName: "Awa Koné", userId: biz.admin.id }, admin())).resolves.toBeUndefined();
    expect((await reload(stay.id)).roomId).toBe(room2.id);
    expect((await listRooms(db(), biz.storeId)).find((r) => r.id === room1.id)!.needsCleaning).toBe(true);
    await cancelStay(db(), { stayId: stay.id, reason: "erreur", userId: biz.admin.id }, admin());
    expect((await reload(stay.id)).status).toBe("cancelled");
  });

  it("porte les consommations sur la note et ne les sort du stock qu'à l'encaissement, avance déduite", async () => {
    const before = { stock: await stock(), drawer: await drawer(), cash: await cashFlow(), gap: await gap() };
    const stay = await arrive(room1.id);
    await advance(stay.id, 5000);
    await expect(advance(stay.id, 100000)).rejects.toThrow();
    await drink(stay.id, 3);
    await expect(drink(stay.id, 8)).rejects.toThrow(); // 10 en rayon, 3 déjà sur la note
    expect(await stock()).toBe(before.stock);
    expect(await liability()).toBe(5000);
    expect(await drawer()).toBe(before.drawer + 5000);
    expect(await gap()).toBeCloseTo(before.gap);

    await expect(cancelStay(db(), { stayId: stay.id, reason: "x", deposit: "refund", userId: biz.admin.id }, admin())).rejects.toThrow();
    await pay(stay.id, 2);

    expect(await stock()).toBe(before.stock - 3);
    expect(await drawer()).toBe(before.drawer + 23000);
    expect(await cashFlow()).toBe(before.cash + 23000);
    expect(await liability()).toBe(0);
    expect(await gap()).toBeCloseTo(before.gap);
    const done = await reload(stay.id);
    expect(done).toMatchObject({ status: "done", billedUnits: 2, deposit: 5000 });
    const sale = (await db().select().from(schema.sales).where(eq(schema.sales.id, done.saleId!)).get())!;
    expect(sale.total).toBe(23000);
    expect(await getPrepaidAmountForSale(db(), sale.id)).toBe(5000);
    expect((await getReceiptExtras(db(), sale.id)).notes[0]).toContain(done.number);
    expect((await listRooms(db(), biz.storeId)).find((r) => r.id === room1.id)).toMatchObject({ needsCleaning: true, stay: null });
    await expect(pay(stay.id, 2)).rejects.toThrow();
  });

  it("vend un passage, à crédit sur la fiche du client", async () => {
    const stay = await arrive(room1.id, { kind: "passage", units: 1, guestName: undefined });
    await expect(pay(stay.id, 1, "credit")).rejects.toThrow();
    await updateStay(db(), { stayId: stay.id, units: 1, guestName: "Koffi", guestPhone: "0700000000", userId: biz.admin.id }, admin());
    await pay(stay.id, 1, "credit");
    const sale = (await db().select().from(schema.sales).where(eq(schema.sales.id, (await reload(stay.id)).saleId!)).get())!;
    expect(sale).toMatchObject({ total: 3000, paymentStatus: "credit" });
    expect(sale.customerId).not.toBeNull();
  });

  it("annule en rendant ou en conservant l'avance, et exige le choix", async () => {
    const gapBefore = await gap();
    const a = await arrive(room1.id);
    await advance(a.id, 4000);
    await expect(cancelStay(db(), { stayId: a.id, reason: "reparti", userId: biz.admin.id }, admin())).rejects.toThrow();
    const beforeRefund = await drawer();
    await cancelStay(db(), { stayId: a.id, reason: "reparti", deposit: "refund", userId: biz.admin.id }, admin());
    expect(await drawer()).toBe(beforeRefund - 4000);

    const b = await arrive(room1.id);
    await advance(b.id, 2000);
    const cash = await drawer();
    await cancelStay(db(), { stayId: b.id, reason: "pas venu", deposit: "keep", userId: biz.admin.id }, admin());
    expect(await drawer()).toBe(cash);
    expect(await reload(b.id)).toMatchObject({ status: "cancelled", depositOutcome: "kept" });
    expect(await liability()).toBe(0);
    expect(await gap()).toBeCloseTo(gapBefore);
  });

  it("rend le trop-perçu avant d'encaisser une note plus petite que l'avance", async () => {
    const stay = await arrive(room1.id);
    await advance(stay.id, 15000);
    await expect(pay(stay.id, 1)).rejects.toThrow();
    await refundStayDeposit(db(), { stayId: stay.id, amount: 5000, method: "cash", userId: biz.admin.id }, admin());
    await pay(stay.id, 1);
    expect((await reload(stay.id)).status).toBe("done");
  });

  it("réserve le retrait d'une consommation et l'annulation à un responsable", async () => {
    const stay = await arrive(room1.id);
    await drink(stay.id, 1);
    const item = (await reload(stay.id)).items[0]!;
    const cashier = { manage_sales: true };
    await expect(removeStayItem(db(), { itemId: item.id, userId: biz.admin.id }, cashier)).rejects.toThrow();
    await removeStayItem(db(), { itemId: item.id, userId: biz.admin.id }, admin());
    await expect(cancelStay(db(), { stayId: stay.id, reason: "x", userId: biz.admin.id }, cashier)).rejects.toThrow();
    await cancelStay(db(), { stayId: stay.id, reason: "x", userId: biz.admin.id }, admin());
  });

  it("interdit à une autre vente d'emporter ce qui est sur une note", async () => {
    const stay = await arrive(room1.id);
    const free = await stock();
    await drink(stay.id, free - 2);
    const sell = (quantity: number) =>
      createSale(
        db(),
        { userId: biz.admin.id, storeId: biz.storeId, saleMode: "form", items: [{ variantId: beerId, quantity, unitPrice: 1000 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface },
        admin(),
      );
    await expect(sell(3)).rejects.toThrow(/notes de chambre|room bills/);
    expect(await stock()).toBe(free);
    await sell(2);
    expect((await getOpenNoteQuantities(db(), biz.storeId)).get(beerId)).toBe(free - 2);
    await pay(stay.id, 1);
    expect(await stock()).toBe(0);
    expect((await getOpenNoteQuantities(db(), biz.storeId)).size).toBe(0);
  });

  it("affiche au registre le montant remise comprise et cherche dans tous les séjours", async () => {
    const stay = await arrive(room1.id, { guestName: "Ébène Traoré" });
    await checkoutStay(db(), { stayId: stay.id, units: 1, discount: 1500, paymentMethod: "cash", userId: biz.admin.id }, admin());
    await arrive(room2.id, { guestName: "Plus récent" });
    // Hors des séjours affichés sans recherche, retrouvé quand même.
    expect((await listStays(db(), biz.storeId, { limit: 1 })).map((s) => s.guestName)).toEqual(["Plus récent"]);
    const found = await listStays(db(), biz.storeId, { search: "ébène", limit: 1 });
    expect(found).toMatchObject([{ number: stay.number, saleTotal: 8500 }]);
  });

  it("cache les articles d'hébergement de la caisse et alimente comptabilité et registre", async () => {
    expect((await getIngredientVariants(db())).size).toBeGreaterThanOrEqual(2);
    expect((await getIncomeStatement(db(), range)).netIncome).toBeDefined();
    const journal = await getJournalTresorerie(db(), range);
    expect(JSON.stringify(journal)).toContain("SEJ-");
    const file = await buildAccountantExport(db(), range);
    expect(JSON.stringify(file)).toContain("SEJ-");
    expect((await listStays(db(), biz.storeId)).length).toBeGreaterThan(5);
  });

  it("n'écrit rien sur un appareil relié", async () => {
    setRelayDevice(true);
    try {
      await expect(arrive(room1.id)).rejects.toThrow(MasterOnlyError);
    } finally {
      setRelayDevice(false);
    }
  });
});

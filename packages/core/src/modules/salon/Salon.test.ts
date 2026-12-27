import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { PermissionError } from "../../domain/permissions";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { closeSession, getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { getBalanceGenerale, getJournalOperationsDiverses, getJournalTresorerie } from "../../services/SyscohadaService";
import { deleteExpense, updateExpense } from "../../services/ExpensesService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPromotion } from "../../services/PromotionsService";
import { createRefund } from "../../services/RefundsService";
import { getCashFlow } from "../../services/ReportsService";
import { createSale } from "../../services/SalesService";
import { getStockExemptVariants } from "../../services/saleExtensions";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry, getStockLevels } from "../../services/StockService";
import { buildCatalogSnapshot } from "../../sync/snapshot";
import { onSyncEvent, type SyncEvent } from "../../sync/syncEvents";
import { applyRemoteSyncEvent } from "../../sync/applyRemoteEvents";
import { getInitialModuleFlags, getOfferedModules } from "../activities";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import {
  assignServiceStaff,
  cancelCommissionPayout,
  checkoutAppointment,
  commissionFor,
  createSalonService,
  getCommissionStatement,
  listAppointmentReminders,
  listAppointments,
  markAppointmentReminded,
  listCommissionSummaries,
  listSalonServices,
  listSalonStaff,
  listUnassignedServices,
  payCommission,
  saveAppointment,
  saveSalonStaff,
  setAppointmentStatus,
  setCommissionRule,
  updateSalonService,
} from "./index";

let device: TestDevice;
let biz: SeededBusiness;
let haircut: number; // 5 000, 30 min
let braids: number; // 10 000, 120 min
let shampoo: number; // produit à 2 000, avec stock
let awa: number; // 20 % par défaut, 3 000 fixes par tresses
let fatou: number; // 1 000 fixes par prestation

const perms = () => biz.admin.permissions;
const db = () => device.db!;
const day = todayISO();
const period = { from: day, to: day };

const stockOf = async (variantId: number) =>
  (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId).reduce((sum, l) => sum + l.quantity, 0);

const statement = (staffId: number) => getCommissionStatement(db(), { staffId, ...period }, perms());

const book = (staffId: number, startTime: string, services: [number, number][], extra: { id?: number; day?: string } = {}) =>
  saveAppointment(
    db(),
    { storeId: biz.storeId, staffId, day: extra.day ?? day, startTime, id: extra.id, services: services.map(([variantId, quantity]) => ({ variantId, quantity })), userId: biz.admin.id },
    perms(),
  );

const checkout = (appointmentId: number, extra: Partial<Parameters<typeof checkoutAppointment>[1]> = {}) =>
  checkoutAppointment(db(), { appointmentId, userId: biz.admin.id, paymentMethod: "cash", ...extra }, perms());

const itemsOf = (saleId: number) => db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId));

const sell = (variantId: number, quantity: number, unitPrice: number, extra: Partial<Parameters<typeof createSale>[1]> = {}) =>
  createSale(
    db(),
    { userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity, unitPrice }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, ...extra },
    perms(),
  );

const newStaff = async (name: string, commissionKind: "percent" | "amount", commissionValue: number) =>
  (await saveSalonStaff(db(), { storeId: biz.storeId, name, commissionKind, commissionValue, userId: biz.admin.id }, perms())).id;

beforeAll(async () => {
  device = await createDevice("salon");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "salon" }, perms());
  haircut = (await createSalonService(db(), { name: "Coupe", price: 5000, durationMinutes: 30, createdBy: biz.admin.id }, perms())).variantId;
  braids = (await createSalonService(db(), { name: "Tresses", price: 10000, durationMinutes: 120, createdBy: biz.admin.id }, perms())).variantId;
  const p = await createProduct(db(), { name: "Shampoing", purchasePrice: 800, salePrice: 2000, createdBy: biz.admin.id }, perms());
  shampoo = p.defaultVariant.id;
  await addManualStockEntry(db(), { variantId: shampoo, locationId: biz.locations.surface, quantity: 10, note: "départ", userId: biz.admin.id }, perms());
  awa = await newStaff("Awa", "percent", 20);
  fatou = await newStaff("Fatou", "amount", 1000);
  await setCommissionRule(db(), { staffId: awa, variantId: braids, rate: { kind: "amount", value: 3000 }, userId: biz.admin.id }, perms());
});

afterAll(releaseDevices);
afterEach(() => setRelayDevice(false));

describe("activité et prestations", () => {
  it("le salon propose Ventes et Produits, le stock coché d'avance", () => {
    expect(getOfferedModules("salon")).toContain("stock");
    expect(getInitialModuleFlags("salon").stock).toBe(true);
    expect(getInitialModuleFlags("salon").service_orders).toBe(false);
  });

  it("une prestation se vend sans stock, un produit sort du sien", async () => {
    expect([...(await getStockExemptVariants(db(), [haircut, shampoo]))]).toEqual([haircut]);
    await sell(haircut, 1, 5000);
    expect(await stockOf(haircut)).toBe(0);
    await sell(shampoo, 1, 2000);
    expect(await stockOf(shampoo)).toBe(9);
    await expect(sell(shampoo, 50, 2000)).rejects.toThrow();
  });

  it("prix et durée se corrigent ; durée invalide et droit manquant refusés", async () => {
    const extra = (await createSalonService(db(), { name: "Soin", price: 4000, durationMinutes: 20 }, perms())).variantId;
    await updateSalonService(db(), { variantId: extra, name: "Soin profond", price: 4500, durationMinutes: 40, userId: biz.admin.id }, perms());
    expect((await listSalonServices(db())).find((s) => s.variantId === extra)).toMatchObject({ name: "Soin profond", price: 4500, durationMinutes: 40 });
    await expect(createSalonService(db(), { name: "X", price: 1, durationMinutes: 0 }, perms())).rejects.toThrow();
    await expect(createSalonService(db(), { name: "X", price: 1, durationMinutes: 10 }, biz.cashier.permissions)).rejects.toThrow(PermissionError);
  });

  it("employés : nom unique, taux de 0 à 100 %, réservé à qui gère les dépenses", async () => {
    await expect(newStaff("awa", "percent", 10)).rejects.toThrow();
    await expect(newStaff("Trop", "percent", 101)).rejects.toThrow();
    await expect(newStaff("Négatif", "amount", -1)).rejects.toThrow();
    await expect(
      saveSalonStaff(db(), { storeId: biz.storeId, name: "Z", commissionKind: "percent", commissionValue: 1, userId: biz.cashier.id }, biz.cashier.permissions),
    ).rejects.toThrow(PermissionError);
  });

  it("commission : pourcentage du payé ou montant par prestation, arrondie à la devise", () => {
    expect(commissionFor({ kind: "percent", value: 33 }, 1000, 1, 0)).toBe(330);
    expect(commissionFor({ kind: "percent", value: 15 }, 2501, 1, 0)).toBe(375);
    expect(commissionFor({ kind: "amount", value: 750 }, 99999, 3, 0)).toBe(2250);
  });
});

describe("rendez-vous", () => {
  const tomorrow = "2031-05-14";

  it("listés par heure avec durée et total ; le chevauchement du même employé est signalé", async () => {
    const late = await book(awa, "11:00", [[haircut, 1]], { day: tomorrow });
    const early = await book(awa, "09:00", [[braids, 1], [haircut, 1]], { day: tomorrow }); // 09:00 → 11:30
    const other = await book(fatou, "09:00", [[haircut, 1]], { day: tomorrow });
    const list = await listAppointments(db(), { storeId: biz.storeId, day: tomorrow });
    expect(list.map((a) => a.id)).toEqual([early, other, late]);
    expect(list[0]).toMatchObject({ durationMinutes: 150, total: 15000, overlaps: true });
    expect(list.map((a) => a.overlaps)).toEqual([true, false, true]);

    // Déplacé à 11:30 (juste après) : plus de chevauchement.
    await book(awa, "11:30", [[haircut, 1]], { id: late, day: tomorrow });
    expect((await listAppointments(db(), { storeId: biz.storeId, day: tomorrow })).some((a) => a.overlaps)).toBe(false);
  });

  it("refuse une heure invalide, aucune prestation, un produit à la place d'une prestation", async () => {
    await expect(book(awa, "25:00", [[haircut, 1]])).rejects.toThrow();
    await expect(book(awa, "10:00", [])).rejects.toThrow();
    await expect(book(awa, "10:00", [[shampoo, 1]])).rejects.toThrow();
    await expect(book(awa, "10:00", [[haircut, 0]])).rejects.toThrow();
  });

  it("états : arrivé, annulé, repris ; annulé ne s'encaisse pas", async () => {
    const id = await book(fatou, "15:00", [[haircut, 1]], { day: tomorrow });
    const set = (status: Parameters<typeof setAppointmentStatus>[1]["status"]) =>
      setAppointmentStatus(db(), { appointmentId: id, status, userId: biz.admin.id }, perms());
    await set("arrived");
    await set("cancelled");
    await expect(set("arrived")).rejects.toThrow();
    await expect(checkout(id)).rejects.toThrow();
    await expect(book(fatou, "16:00", [[haircut, 1]], { id, day: tomorrow })).rejects.toThrow();
    await expect(set("done")).rejects.toThrow();
    await set("booked");
    await set("noshow");
  });

  it("encaissé une seule fois : la vente clôt le rendez-vous et écrit les commissions des seules prestations", async () => {
    const id = await book(awa, "14:00", [[braids, 1], [haircut, 1]]);
    const sale = await checkout(id, { products: [{ variantId: shampoo, quantity: 1 }] });
    expect(sale.total).toBe(17000);
    const appointment = await db().select().from(schema.salonAppointments).where(eq(schema.salonAppointments.id, id)).get();
    expect(appointment).toMatchObject({ status: "done", saleId: sale.id });
    const entries = await db().select().from(schema.salonCommissionEntries).where(eq(schema.salonCommissionEntries.saleId, sale.id));
    // Tresses : 3 000 fixes (exception) ; coupe : 20 % de 5 000 ; shampoing : rien.
    expect(entries.map((e) => [e.variantId, e.commission])).toEqual([[braids, 3000], [haircut, 1000]]);
    await expect(checkout(id)).rejects.toThrow();
    await expect(setAppointmentStatus(db(), { appointmentId: id, status: "booked", userId: biz.admin.id }, perms())).rejects.toThrow();
  });

  it("la vente relit le rendez-vous : déjà clos ou modifié entre-temps, rien n'est enregistré", async () => {
    const id = await book(awa, "16:00", [[haircut, 1]]);
    const sales = async () => (await db().select().from(schema.sales)).length;
    const before = await sales();
    // Vente qui ne correspond pas aux prestations réservées.
    await expect(sell(braids, 1, 10000, { extensions: { salon: { appointmentId: id, staffByLine: [awa] } } })).rejects.toThrow();
    await setAppointmentStatus(db(), { appointmentId: id, status: "cancelled", userId: biz.admin.id }, perms());
    await expect(sell(haircut, 1, 5000, { extensions: { salon: { appointmentId: id, staffByLine: [awa] } } })).rejects.toThrow();
    expect(await sales()).toBe(before);
  });

  it("une remise sur la facture réduit la base de la commission", async () => {
    const id = await book(awa, "17:00", [[haircut, 2]]);
    const sale = await checkout(id, { discount: 1000 });
    const [entry] = await db().select().from(schema.salonCommissionEntries).where(eq(schema.salonCommissionEntries.saleId, sale.id));
    expect(entry).toMatchObject({ baseAmount: 9000, commission: 1800, quantity: 2 });
  });
});

describe("remboursements et prestations sans employé", () => {
  it("un remboursement reprend la commission au prorata, sans créer de stock", async () => {
    const zoe = await newStaff("Zoé", "percent", 10);
    const sale = await sell(haircut, 4, 5000, { extensions: { salon: { staffByLine: [zoe] } } });
    expect((await statement(zoe)).earned).toBe(2000);
    const [item] = await itemsOf(sale.id);
    const refund = (quantity: number) =>
      createRefund(db(), { saleId: sale.id, userId: biz.admin.id, reason: "insatisfait", method: "cash", items: [{ saleItemId: item!.id, quantity, restock: true }] }, perms());
    await refund(1);
    expect((await statement(zoe)).earned).toBe(1500);
    expect(await stockOf(haircut)).toBe(0);
    await refund(3);
    const after = await statement(zoe);
    expect(after).toMatchObject({ earned: 0, revenue: 0, due: 0 });
    expect(after.lines.map((l) => l.isRefund)).toEqual([false, true, true]);
  });

  it("vendue depuis l'écran Ventes : à attribuer, une seule fois, remboursement déjà fait déduit", async () => {
    const lina = await newStaff("Lina", "percent", 10);
    const sale = await sell(haircut, 2, 5000);
    const [item] = await itemsOf(sale.id);
    await createRefund(db(), { saleId: sale.id, userId: biz.admin.id, reason: "r", method: "cash", items: [{ saleItemId: item!.id, quantity: 1, restock: false }] }, perms());
    const unassigned = () => listUnassignedServices(db(), { storeId: biz.storeId, ...period }, perms());
    expect((await unassigned()).map((u) => u.saleItemId)).toContain(item!.id);
    await assignServiceStaff(db(), { saleItemId: item!.id, staffId: lina, userId: biz.admin.id }, perms());
    expect((await unassigned()).map((u) => u.saleItemId)).not.toContain(item!.id);
    expect((await statement(lina)).earned).toBe(500);
    await expect(assignServiceStaff(db(), { saleItemId: item!.id, staffId: lina, userId: biz.admin.id }, perms())).rejects.toThrow();
    const product = await sell(shampoo, 1, 2000);
    const [productItem] = await itemsOf(product.id);
    await expect(assignServiceStaff(db(), { saleItemId: productItem!.id, staffId: lina, userId: biz.admin.id }, perms())).rejects.toThrow();
  });
});

describe("versement des commissions", () => {
  it("dépense tracée, tiroir et trésorerie ; jamais plus que le dû ; annulation", async () => {
    const mia = await newStaff("Mia", "amount", 2000);
    await sell(haircut, 3, 5000, { extensions: { salon: { staffByLine: [mia] } } });
    const session = await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 20000 }, perms());
    const drawer = () => getExpectedCashAmount(db(), session);
    const before = await drawer();
    const flow = async () => (await getCashFlow(db(), period)).byMonth.reduce((sum, m) => sum + m.cashOut, 0);
    const flowBefore = await flow();
    const expensesBefore = (await getIncomeStatement(db(), period)).expensesTotal;

    const pay = (amount: number, method: "cash" | "mobile_money" = "cash") =>
      payCommission(db(), { staffId: mia, ...period, amount, method, userId: biz.admin.id }, perms());
    await expect(pay(6001)).rejects.toThrow();
    const payout = await pay(4000);
    expect((await statement(mia)).due).toBe(2000);
    expect(await drawer()).toBe(before - 4000);
    expect(await flow()).toBe(flowBefore + 4000);
    // La commission est une charge depuis qu’elle est gagnée : la verser ne change pas le résultat.
    expect((await getIncomeStatement(db(), period)).expensesTotal).toBe(expensesBefore);
    await pay(2000, "mobile_money"); // hors tiroir
    expect(await drawer()).toBe(before - 4000);
    await expect(pay(1)).rejects.toThrow();

    // La dépense du versement ne se corrige pas depuis la page Dépenses.
    await expect(deleteExpense(db(), payout.expenseId, perms(), biz.admin.id)).rejects.toThrow();
    await expect(updateExpense(db(), payout.expenseId, { amount: 1, userId: biz.admin.id }, perms())).rejects.toThrow();

    await expect(cancelCommissionPayout(db(), { payoutId: payout.id, reason: " ", userId: biz.admin.id }, perms())).rejects.toThrow();
    await cancelCommissionPayout(db(), { payoutId: payout.id, reason: "erreur", userId: biz.admin.id }, perms());
    expect((await statement(mia)).due).toBe(4000);
    expect(await drawer()).toBe(before);
    // Annuler un versement non plus : la somme redevient due, la charge reste.
    expect((await getIncomeStatement(db(), period)).expensesTotal).toBe(expensesBefore);
    expect((await statement(mia)).payouts.find((p) => p.id === payout.id)).toMatchObject({ cancelReason: "erreur" });
    await expect(cancelCommissionPayout(db(), { payoutId: payout.id, reason: "encore", userId: biz.admin.id }, perms())).rejects.toThrow();
    await closeSession(db(), { sessionId: session.id, closingAmount: before }, perms());
  });

  it("une période antérieure ne compte ni ne paie les prestations d'après", async () => {
    const nina = await newStaff("Nina", "amount", 500);
    await sell(haircut, 1, 5000, { extensions: { salon: { staffByLine: [nina] } } });
    const past = { from: "2020-01-01", to: "2020-01-31" };
    expect(await getCommissionStatement(db(), { staffId: nina, ...past }, perms())).toMatchObject({ earned: 0, due: 0, lines: [] });
    await expect(payCommission(db(), { staffId: nina, ...past, amount: 500, method: "cash", userId: biz.admin.id }, perms())).rejects.toThrow();
    const summary = await listCommissionSummaries(db(), { storeId: biz.storeId, ...period }, perms());
    expect(summary.find((s) => s.staff.id === nina)).toMatchObject({ earned: 500, due: 500 });
  });

  it("réservé à qui gère les dépenses, et au Maître", async () => {
    const input = { staffId: awa, ...period, amount: 1, method: "cash" as const, userId: biz.cashier.id };
    await expect(payCommission(db(), input, biz.cashier.permissions)).rejects.toThrow(PermissionError);
    await expect(getCommissionStatement(db(), { staffId: awa, ...period }, biz.cashier.permissions)).rejects.toThrow(PermissionError);
    setRelayDevice(true);
    await expect(payCommission(db(), input, perms())).rejects.toThrow(MasterOnlyError);
    await expect(book(awa, "10:00", [[haircut, 1]])).rejects.toThrow(MasterOnlyError);
  });
});

describe("mode réseau", () => {
  it("un appareil relié reçoit les prestations, et sa vente sans mouvement de stock est acceptée", async () => {
    expect((await buildCatalogSnapshot(db())).salonServices!.map((s) => s.variantId)).toContain(haircut);

    const events: SyncEvent[] = [];
    const stop = onSyncEvent((e) => events.push(e));
    try {
      await sell(haircut, 1, 5000);
    } finally {
      stop();
    }
    const event = events.find((e) => e.type === "sale.created")!;
    const payload = event.payload as { sale: { syncId: string; number: string }; items: { syncId: string }[]; payment: { syncId: string }; stockMovements: unknown[] };
    expect(payload.stockMovements).toEqual([]);
    const replay = structuredClone(event);
    const copy = replay.payload as typeof payload;
    replay.eventId = crypto.randomUUID();
    copy.sale.syncId = crypto.randomUUID();
    copy.sale.number = "VTE-RELAIS-1";
    copy.items[0]!.syncId = crypto.randomUUID();
    copy.payment.syncId = crypto.randomUUID();
    const count = async () => (await db().select().from(schema.sales)).length;
    const before = await count();
    await applyRemoteSyncEvent(db(), replay);
    expect(await count()).toBe(before + 1);

    // Un produit avec stock, lui, doit toujours porter son mouvement.
    const bad = structuredClone(replay);
    const badPayload = bad.payload as typeof payload & { items: { variantId: number }[] };
    bad.eventId = crypto.randomUUID();
    badPayload.sale.syncId = crypto.randomUUID();
    badPayload.sale.number = "VTE-RELAIS-2";
    badPayload.items[0]!.syncId = crypto.randomUUID();
    badPayload.items[0]!.variantId = shampoo;
    badPayload.payment.syncId = crypto.randomUUID();
    await expect(applyRemoteSyncEvent(db(), bad)).rejects.toThrow();
  });

  it("deux produits dont un sans son mouvement : refusé", async () => {
    const other = (await createProduct(db(), { name: "Huile", purchasePrice: 500, salePrice: 1500 }, perms())).defaultVariant.id;
    await addManualStockEntry(db(), { variantId: other, locationId: biz.locations.surface, quantity: 5, note: "départ", userId: biz.admin.id }, perms());
    const events: SyncEvent[] = [];
    const stop = onSyncEvent((e) => events.push(e));
    try {
      await createSale(
        db(),
        {
          userId: biz.admin.id,
          saleMode: "pos",
          items: [{ variantId: shampoo, quantity: 1, unitPrice: 2000 }, { variantId: other, quantity: 1, unitPrice: 1500 }],
          paymentMethod: "cash",
          surfaceLocationId: biz.locations.surface,
          storeId: biz.storeId,
        },
        perms(),
      );
    } finally {
      stop();
    }
    const replay = structuredClone(events.find((e) => e.type === "sale.created")!);
    const payload = replay.payload as { sale: { syncId: string; number: string }; items: { syncId: string }[]; payment: { syncId: string }; stockMovements: { syncId: string; variantId: number }[] };
    replay.eventId = crypto.randomUUID();
    payload.sale.syncId = crypto.randomUUID();
    payload.sale.number = "VTE-RELAIS-3";
    for (const row of [...payload.items, payload.payment]) row.syncId = crypto.randomUUID();
    payload.stockMovements = payload.stockMovements.filter((m) => m.variantId !== other).map((m) => ({ ...m, syncId: crypto.randomUUID() }));
    await expect(applyRemoteSyncEvent(db(), replay)).rejects.toThrow();
  });
});

describe("comptabilité des commissions", () => {
  it("charge et dette quand elle est gagnée ; le versement solde la dette ; le bilan reste juste", async () => {
    const state = async () => {
      const balance = await getBalanceSheet(db(), day);
      return {
        gap: balance.equityGap,
        owed: balance.moduleLiabilities.find((l) => l.id === "salon")?.amount ?? 0,
        expenses: (await getIncomeStatement(db(), period)).expensesTotal,
        payable: (await getBalanceGenerale(db(), period)).find((l) => l.compte === "422")?.solde ?? 0,
      };
    };
    const lea = await newStaff("Léa", "amount", 1500);
    const before = await state();
    const sale = await sell(haircut, 1, 5000, { extensions: { salon: { staffByLine: [lea] } } });
    const earned = await state();
    expect(earned).toEqual({ gap: before.gap, owed: before.owed + 1500, expenses: before.expenses + 1500, payable: before.payable - 1500 });
    const payout = await payCommission(db(), { staffId: lea, ...period, amount: 1000, method: "cash", userId: biz.admin.id }, perms());
    expect(await state()).toEqual({ gap: before.gap, owed: before.owed + 500, expenses: earned.expenses, payable: before.payable - 500 });
    // Le versement solde la dette (compte 422) au lieu de passer une seconde fois en charge.
    const cash = (await getJournalTresorerie(db(), period)).filter((l) => l.piece === `DEP-${payout.expenseId}`);
    expect(cash.map((l) => [l.compte === "422", l.debit, l.credit])).toEqual([[true, 1000, 0], [false, 0, 1000]]);
    const entry = (await getJournalOperationsDiverses(db(), period)).filter((l) => l.piece.startsWith("COM-"));
    expect(entry.reduce((sum, l) => sum + l.debit - l.credit, 0)).toBe(0);
    // Remboursement après un versement partiel : la charge est reprise, on a trop versé 1 000.
    const item = (await itemsOf(sale.id))[0]!;
    await createRefund(db(), { saleId: sale.id, userId: biz.admin.id, reason: "essai", method: "cash", items: [{ saleItemId: item.id, quantity: 1, restock: false }] }, perms());
    const refunded = await state();
    expect([refunded.owed - before.owed, refunded.expenses - before.expenses, refunded.gap - before.gap]).toEqual([-1000, 0, 0]);
  });
});

describe("promotions et points à l'encaissement d'un rendez-vous", () => {
  it("applique les promotions cochées et les points comme à la caisse ; la commission porte sur le payé", async () => {
    await updateSettings(db(), { enablePromotions: true, loyaltyPointsRatio: 0.01 }, perms());
    const nina = await newStaff("Odile", "percent", 10);
    const product = (await db().select().from(schema.productVariants).where(eq(schema.productVariants.id, haircut)).get())!.productId;
    const window = { startDate: "2000-01-01", endDate: "2999-12-31" };
    const onService = await createPromotion(db(), { name: "Coupe -20", scope: "product", discountPercent: 20, productIds: [product], ...window }, perms());
    const onInvoice = await createPromotion(db(), { name: "Fête -10", scope: "invoice", discountPercent: 10, ...window }, perms());
    const client = await createCustomer(db(), { fullName: "Aïcha" }, perms());
    await db().update(schema.customers).set({ loyaltyPoints: 30 }).where(eq(schema.customers.id, client.id)).run();

    const appointment = await saveAppointment(
      db(),
      { storeId: biz.storeId, staffId: nina, day, startTime: "07:00", customerId: client.id, services: [{ variantId: haircut, quantity: 1 }], userId: biz.admin.id },
      perms(),
    );
    // Demander plus de points que détenus : refusé, rien n'est encaissé.
    await expect(checkout(appointment, { redeemPoints: 31, promotionIds: [] })).rejects.toThrow("30");

    const sale = await checkout(appointment, { promotionIds: [onService.id, onInvoice.id], redeemPoints: 6 });
    // 5 000 − 20 % = 4 000, − 10 % = 3 600, − 6 points (600) = 3 000.
    expect([sale.subtotal, sale.discount, sale.total]).toEqual([5000, 1000, 3000]);
    expect((await itemsOf(sale.id))[0]).toMatchObject({ discount: 1000, total: 4000 });
    expect((await statement(nina)).lines[0]).toMatchObject({ baseAmount: 3000, commission: 300 });
    // 30 − 6 échangés + 30 gagnés sur 3 000.
    expect((await db().select().from(schema.customers).where(eq(schema.customers.id, client.id)).get())!.loyaltyPoints).toBe(54);
  });

  it("une promotion décochée ne s'applique pas", async () => {
    const nina = (await listSalonStaff(db(), biz.storeId, true)).find((s) => s.name === "Odile")!.id;
    const appointment = await book(nina, "08:00", [[haircut, 1]]);
    const sale = await checkout(appointment);
    expect([sale.discount, sale.total]).toEqual([0, 5000]);
  });
});

describe("rappel de rendez-vous", () => {
  const now = new Date(2031, 8, 10, 12, 0); // 10/09/2031 à 12 h
  const today = "2031-09-10";
  const nextDay = "2031-09-11";
  const due = async () => (await listAppointmentReminders(db(), { storeId: biz.storeId, now })).map((r) => r.id);
  const remind = (appointmentId: number) => markAppointmentReminded(db(), { appointmentId, userId: biz.admin.id }, perms());

  it("liste ceux d'aujourd'hui à venir et de demain avec un numéro, et les retire une fois le rappel préparé", async () => {
    const client = await createCustomer(db(), { fullName: "Mariam", phone: "0700000001" }, perms());
    const appointment = (day: string, startTime: string, extra: Partial<Parameters<typeof saveAppointment>[1]> = {}) =>
      saveAppointment(
        db(),
        { storeId: biz.storeId, staffId: awa, day, startTime, clientName: "Koffi", clientPhone: "0700000002", services: [{ variantId: haircut, quantity: 1 }], userId: biz.admin.id, ...extra },
        perms(),
      );
    await appointment(today, "09:00"); // passé
    const soon = await appointment(today, "15:00");
    const tomorrow = await appointment(nextDay, "09:00", { customerId: client.id, clientName: "", clientPhone: "" });
    await appointment(nextDay, "10:00", { clientPhone: "" }); // sans numéro
    await appointment("2031-09-12", "10:00"); // trop tôt
    expect(await due()).toEqual([soon, tomorrow]);
    expect((await listAppointmentReminders(db(), { storeId: biz.storeId, now }))[1]).toMatchObject({ clientName: "Mariam", phone: "0700000001", services: ["Coupe"] });

    await remind(soon);
    expect(await due()).toEqual([tomorrow]);
    const row = async () => (await db().select().from(schema.salonAppointments).where(eq(schema.salonAppointments.id, soon)).get())!;
    expect((await row()).remindedAt).toBeTruthy();

    // Corrigé sans changer l'heure : le rappel reste ; déplacé : à refaire.
    await appointment(today, "15:00", { id: soon, note: "tresses" });
    expect(await due()).toEqual([tomorrow]);
    await appointment(today, "16:00", { id: soon });
    expect(await due()).toEqual([soon, tomorrow]);

    // Annulé : pas de rappel, ni possible à noter.
    await setAppointmentStatus(db(), { appointmentId: soon, status: "cancelled", userId: biz.admin.id }, perms());
    expect(await due()).toEqual([tomorrow]);
    await expect(remind(soon)).rejects.toThrow();
    await expect(markAppointmentReminded(db(), { appointmentId: tomorrow, userId: biz.admin.id }, {})).rejects.toThrow(PermissionError);
    setRelayDevice(true);
    await expect(remind(tomorrow)).rejects.toThrow(MasterOnlyError);
  });
});

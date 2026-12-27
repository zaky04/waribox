import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { quoteUnitPrices } from "../../services/QuotesService";
import { savePackaging, setWholesalePrice } from "../quincaillerie/QuincaillerieService";
import { cancelDriverDebtMovement, listDriverDebts, repayDriverDebt, writeOffDriverDebt } from "./GrossisteDriverDebts";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { ApprovalRequiredError } from "../../services/ApprovalService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { recordCreditRepayment } from "../../services/CreditsService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { listClientAccounts, saveClientTerms, saveGrossisteSettings, saveRep } from "./GrossisteClients";
import { getCommissionEvents, listRepCommissions, payRepCommission } from "./GrossisteCommissions";
import { closeTruckTour, collectDebtOnTour, createClientOrder, listCollectableDebts, getTruckTourDetail, listArticles, listClientOrders, releaseClientOrder, sellOnTour, startTruckTour } from "./GrossisteTours";

let device: TestDevice;
let biz: SeededBusiness;
let variantId: number;
let customerId: number;
let repId: number;
let session: Awaited<ReturnType<typeof openSession>>;

const perms = () => biz.admin.permissions;
const db = () => device.db!;
const seller = () => ({ ...biz.cashier.permissions, sell_on_credit: true, manage_sales: true });
const sale = (quantity: number, extra: Record<string, unknown> = {}, permissions = perms(), userId = biz.admin.id) =>
  createSale(
    db(),
    { userId, customerId, saleMode: "pos", items: [{ variantId, quantity, unitPrice: 1000 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, ...extra },
    permissions,
  );
const earned = async () => (await getCommissionEvents(db(), { repId })).reduce((sum, e) => sum + e.commission, 0);
const available = async () => (await listArticles(db(), biz.storeId)).find((a) => a.variantId === variantId)!.available;

beforeAll(async () => {
  device = await createDevice("grossiste");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "grossiste" }, perms());
  const product = await createProduct(db(), { name: "Carton d'huile", purchasePrice: 800, salePrice: 1000, createdBy: biz.admin.id }, perms());
  variantId = product.defaultVariant.id;
  const supplier = await createSupplier(db(), { name: "F", createdBy: biz.admin.id }, perms());
  await createPurchase(db(), { userId: biz.admin.id, supplierId: supplier.id, items: [{ variantId, quantity: 200, unitCost: 800 }], paymentMethod: "card", storeId: biz.storeId }, perms());
  await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 200, userId: biz.admin.id }, perms());
  customerId = (await createCustomer(db(), { fullName: "Maquis Awa", createdBy: biz.admin.id }, perms())).id;
  repId = (await saveRep(db(), { storeId: biz.storeId, name: "Koffi", commissionPercent: 10, userId: biz.admin.id }, perms())).id;
  await saveClientTerms(db(), { customerId, repId, paymentTermDays: 15, userId: biz.admin.id }, perms());
  session = await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, perms());
});

afterAll(releaseDevices);

describe("crédit : plafond et retard", () => {
  it("sous le plafond et sans retard, le crédit passe sans approbation ; en retard, il faut un responsable", async () => {
    await updateSettings(db(), { defaultCreditLimit: 100000 }, perms());
    const first = await sale(5, { paymentMethod: "credit", amountPaid: 0 }, seller(), biz.cashier.id);
    expect((await listClientAccounts(db(), customerId))[0]).toMatchObject({ outstanding: 5000, available: 95000, overdue: 0 });
    // L'échéance (délai de 15 jours du client) est posée sur la créance : l'écran Créances et les relances la voient.
    const credit = (await db().select().from(schema.customerCredits).where(eq(schema.customerCredits.saleId, first.id)).get())!;
    expect(credit.dueDate).toBe(new Date(Date.parse(`${todayISO()}T00:00:00Z`) + 15 * 86_400_000).toISOString().slice(0, 10));
    await db().update(schema.customerCredits).set({ createdAt: "2026-01-01 10:00:00", dueDate: "2026-01-16" }).where(eq(schema.customerCredits.saleId, first.id)).run();
    const account = (await listClientAccounts(db(), customerId))[0]!;
    expect(account.overdue).toBe(5000);
    expect(account.daysLate).toBeGreaterThan(0);
    await expect(sale(1, { paymentMethod: "credit", amountPaid: 0 }, seller(), biz.cashier.id)).rejects.toBeInstanceOf(ApprovalRequiredError);
    // Comptant : aucun blocage.
    await sale(1, {}, seller(), biz.cashier.id);
  });
});

describe("commissions", () => {
  it("sur l'encaissé : rien tant que le client n'a pas payé, puis au règlement, reprise au remboursement en argent", async () => {
    // 1 vente comptant de 1000 à 10 % ; la vente à crédit de 5000 ne compte pas encore.
    expect(await earned()).toBe(100);
    const credit = (await db().select().from(schema.customerCredits).where(eq(schema.customerCredits.customerId, customerId)).get())!;
    await recordCreditRepayment(db(), { creditId: credit.id, amount: 2000, method: "cash", userId: biz.admin.id }, perms());
    expect(await earned()).toBe(300);
    const cash = await sale(2);
    expect(await earned()).toBe(500);
    const item = (await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, cash.id)).get())!;
    await createRefund(db(), { saleId: cash.id, userId: biz.admin.id, reason: "abîmé", method: "cash", items: [{ saleItemId: item.id, quantity: 1, restock: true }] }, perms());
    expect(await earned()).toBe(400);
  });

  it("sur la vente : gagnée dès la vente à crédit, sans réécrire les ventes passées", async () => {
    await saveGrossisteSettings(db(), { paymentTermDays: 30, commissionBasis: "sale", userId: biz.admin.id }, perms());
    await sale(3, { paymentMethod: "credit", amountPaid: 0 });
    expect(await earned()).toBe(700);
    await saveGrossisteSettings(db(), { paymentTermDays: 30, commissionBasis: "collected", userId: biz.admin.id }, perms());
    expect(await earned()).toBe(700);
  });

  it("se verse par une dépense, jamais au-delà du dû", async () => {
    await expect(payRepCommission(db(), { repId, amount: 800, method: "cash", userId: biz.admin.id }, perms())).rejects.toThrow();
    await payRepCommission(db(), { repId, amount: 500, method: "cash", userId: biz.admin.id }, perms());
    const [summary] = await listRepCommissions(db(), { storeId: biz.storeId, from: "2026-01-01", to: "2099-01-01" }, perms());
    expect(summary).toMatchObject({ earned: 700, due: 200 });
  });
});

describe("tournée : commandes et vente en route", () => {
  let tourId: number;
  let orderId: number;
  let otherOrderId: number;

  it("charge les commandes et des marchandises en plus", async () => {
    orderId = (await createClientOrder(db(), { storeId: biz.storeId, customerId, items: [{ variantId, quantity: 10 }], userId: biz.admin.id }, perms())).id;
    otherOrderId = (await createClientOrder(db(), { storeId: biz.storeId, customerId, items: [{ variantId, quantity: 4 }], userId: biz.admin.id }, perms())).id;
    const before = await available();
    const tour = await startTruckTour(db(), { storeId: biz.storeId, driverId: biz.manager.id, orderIds: [orderId, otherOrderId], extra: [{ variantId, quantity: 6 }], userId: biz.admin.id }, perms());
    tourId = tour.id;
    expect(tour.loaded).toEqual([{ variantId, quantity: 20 }]);
    expect(await available()).toBe(before - 20);
    expect((await getTruckTourDetail(db(), tourId))!.lines[0]).toMatchObject({ onBoard: 20, free: 6 });
  });

  it("le comptoir ne peut pas vendre ce qui est à bord", async () => {
    const free = await available();
    await expect(sale(free + 1)).rejects.toThrow();
  });

  it("livre une commande en quantité réduite, sans toucher au tiroir", async () => {
    const drawer = await getExpectedCashAmount(db(), session!);
    const sold = await sellOnTour(db(), { tourId, orderId, items: [{ variantId, quantity: 8 }], paymentMethod: "cash", userId: biz.admin.id }, perms());
    expect(sold.total).toBe(8000);
    expect((await listClientOrders(db(), biz.storeId)).find((o) => o.id === orderId)).toMatchObject({ status: "delivered", saleId: sold.id });
    expect(await getExpectedCashAmount(db(), session!)).toEqual(drawer);
    expect((await getTruckTourDetail(db(), tourId))!).toMatchObject({ cashDue: 8000 });
    expect((await getTruckTourDetail(db(), tourId))!.lines[0]).toMatchObject({ onBoard: 12, free: 8 });
  });

  it("vend en route ce qui est libre, pas ce qui est promis", async () => {
    const road = (quantity: number) => sellOnTour(db(), { tourId, items: [{ variantId, quantity }], paymentMethod: "cash", userId: biz.admin.id }, perms());
    await expect(road(9)).rejects.toThrow();
    await road(3);
    expect((await getTruckTourDetail(db(), tourId))!).toMatchObject({ cashDue: 11000 });
  });

  it("clôture : commande à traiter, espèces à remettre, manque tracé", async () => {
    const back = [{ variantId, quantity: 8 }];
    await expect(closeTruckTour(db(), { tourId, returned: back, counted: 11000, userId: biz.admin.id }, perms())).rejects.toThrow();
    await releaseClientOrder(db(), { orderId: otherOrderId, userId: biz.admin.id }, perms());
    await expect(closeTruckTour(db(), { tourId, returned: back, userId: biz.admin.id }, perms())).rejects.toThrow();
    const drawer = await getExpectedCashAmount(db(), session!);
    const closed = await closeTruckTour(db(), { tourId, returned: back, counted: 10500, userId: biz.admin.id }, perms());
    // Chargé 20, vendu 11 : 9 attendues, 8 revenues.
    expect(closed).toMatchObject({ status: "closed", missingUnits: 1 });
    const after = await getExpectedCashAmount(db(), session!);
    expect(after - drawer).toBe(10500);
    const settlement = (await db().select().from(schema.grossisteSettlements).get())!;
    expect(settlement).toMatchObject({ expected: 11000, counted: 10500, difference: -500 });
  });

  it("encaisse une ancienne dette en route : réglée tout de suite, espèces comptées seulement au retour", async () => {
    const trip = await startTruckTour(db(), { storeId: biz.storeId, driverId: biz.admin.id, orderIds: [], extra: [{ variantId, quantity: 1 }], userId: biz.admin.id }, perms());
    const [debt] = await listCollectableDebts(db(), biz.storeId);
    const drawer = await getExpectedCashAmount(db(), session!);
    const collect = (amount: number, method: "cash" | "card" = "cash") => collectDebtOnTour(db(), { tourId: trip.id, creditId: debt!.creditId, amount, method, userId: biz.admin.id }, perms());

    await expect(collect(debt!.remaining + 1)).rejects.toThrow();
    await collect(1000);
    await collect(500, "card");
    // Le livreur est ici aussi le caissier : sans l'exclusion, les 1 000 seraient déjà attendus dans son tiroir.
    expect(await getExpectedCashAmount(db(), session!)).toEqual(drawer);
    expect((await listCollectableDebts(db(), biz.storeId))[0]!.remaining).toBe(debt!.remaining - 1500);
    expect((await getTruckTourDetail(db(), trip.id))!).toMatchObject({ cashDue: 1000 });
    expect((await getTruckTourDetail(db(), trip.id))!.collected).toHaveLength(2);

    await closeTruckTour(db(), { tourId: trip.id, returned: [{ variantId, quantity: 1 }], counted: 1000, userId: biz.admin.id }, perms());
    expect((await getExpectedCashAmount(db(), session!)) - drawer).toBe(1000);
    expect((await getTruckTourDetail(db(), trip.id))!.cashDue).toBe(0);
    await expect(collect(100)).rejects.toThrow();
    expect((await listCollectableDebts(db(), biz.storeId))[0]!.remaining).toBe(debt!.remaining - 1500);
  });
});

describe("manquant du livreur : une dette à son nom", () => {
  const books = async () => {
    const [balance, income] = await Promise.all([getBalanceSheet(db(), "2100-01-01"), getIncomeStatement(db(), { from: "1970-01-01", to: "2100-01-01" })]);
    return { balance, income, owed: balance.moduleAssets.find((a) => a.id === "grossiste-driver-debts")?.amount ?? 0 };
  };
  const debt = async () => (await listDriverDebts(db(), biz.storeId)).find((d) => d.driverId === biz.manager.id)!;
  const base = () => ({ storeId: biz.storeId, driverId: biz.manager.id, userId: biz.admin.id });

  it("naît de la remise incomplète : hors de la trésorerie, à l'actif, sans charge", async () => {
    expect(await debt()).toMatchObject({ balance: 500 });
    const { balance, owed } = await books();
    expect(owed).toBe(500);
    // Sans la sortie de trésorerie, l'argent manquant serait compté deux fois (en caisse et à l'actif).
    expect(balance.equityGap).toBeCloseTo(0, 2);
  });

  it("se rembourse dans le tiroir, jamais au-delà, puis s'abandonne en charge (pas la sienne)", async () => {
    const before = await books();
    const drawer = await getExpectedCashAmount(db(), session!);
    await expect(repayDriverDebt(db(), { ...base(), amount: 501, method: "cash" }, perms())).rejects.toThrow();
    await repayDriverDebt(db(), { ...base(), amount: 200, method: "cash" }, perms());
    expect((await getExpectedCashAmount(db(), session!)) - drawer).toBe(200);
    expect((await debt()).balance).toBe(300);
    const repaid = await books();
    expect(repaid.balance.cash - before.balance.cash).toBeCloseTo(200, 2);
    expect(repaid.balance.equityGap).toBeCloseTo(before.balance.equityGap, 2);

    await expect(writeOffDriverDebt(db(), { ...base(), userId: biz.manager.id, amount: 100, reason: "x" }, perms())).rejects.toThrow();
    await expect(writeOffDriverDebt(db(), { ...base(), amount: 100, reason: " " }, perms())).rejects.toThrow();
    await writeOffDriverDebt(db(), { ...base(), amount: 100, reason: "monnaie perdue" }, perms());
    const lost = await books();
    expect(lost.owed).toBe(200);
    expect(lost.income.netIncome - repaid.income.netIncome).toBeCloseTo(-100, 2);
    expect(lost.balance.equityGap).toBeCloseTo(before.balance.equityGap, 2);
  });

  it("une saisie erronée s'annule avec motif, rien n'est effacé ; le manque, lui, reste", async () => {
    const before = await books();
    const drawer = await getExpectedCashAmount(db(), session!);
    const [writeoff, repayment, shortfall] = (await debt()).movements;
    await cancelDriverDebtMovement(db(), { movementId: repayment!.id, reason: "jamais reçu", userId: biz.admin.id }, perms());
    await cancelDriverDebtMovement(db(), { movementId: writeoff!.id, reason: "à tort", userId: biz.admin.id }, perms());
    await expect(cancelDriverDebtMovement(db(), { movementId: shortfall!.id, reason: "non", userId: biz.admin.id }, perms())).rejects.toThrow();
    expect(await debt()).toMatchObject({ balance: 500 });
    expect((await debt()).movements).toHaveLength(3);
    expect((await getExpectedCashAmount(db(), session!)) - drawer).toBe(-200);
    const after = await books();
    expect(after.income.netIncome - before.income.netIncome).toBeCloseTo(100, 2);
    expect(after.balance.equityGap).toBeCloseTo(before.balance.equityGap, 2);
  });
});

describe("cartons et prix de gros", () => {
  let oil: number;
  let packagingId: number;
  const road = () => ({ paymentMethod: "cash" as const, userId: biz.admin.id });
  const lineOf = async (saleId: number) => db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId));

  beforeAll(async () => {
    const product = await createProduct(db(), { name: "Savon", purchasePrice: 50, salePrice: 100, createdBy: biz.admin.id }, perms());
    oil = product.defaultVariant.id;
    const supplier = await createSupplier(db(), { name: "G", createdBy: biz.admin.id }, perms());
    await createPurchase(db(), { userId: biz.admin.id, supplierId: supplier.id, items: [{ variantId: oil, quantity: 500, unitCost: 50 }], paymentMethod: "card", storeId: biz.storeId }, perms());
    await transferStock(db(), { variantId: oil, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 500, userId: biz.admin.id }, perms());
    packagingId = (await savePackaging(db(), { variantId: oil, name: "Carton", factor: 24, price: 2040, userId: biz.admin.id }, perms())).id;
    await setWholesalePrice(db(), { variantId: oil, minQuantity: 10, unitPrice: 90, userId: biz.admin.id }, perms());
  });

  it("au comptoir et au devis, sans accord d'un responsable", async () => {
    const items = [{ variantId: oil, quantity: 12, unitPrice: 90 }];
    const counter = await createSale(db(), { userId: biz.cashier.id, saleMode: "pos", items, paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId }, seller());
    expect(counter.total).toBe(1080);
    expect(await quoteUnitPrices(db(), [{ variantId: oil, quantity: 24, unitPrice: 100 }], null)).toEqual([85]);
  });

  it("la commande prend le prix du carton et le prix de gros, la livraison les garde", async () => {
    const order = await createClientOrder(
      db(),
      { storeId: biz.storeId, customerId, items: [{ variantId: oil, quantity: 48, packagingId }, { variantId: oil, quantity: 5 }], userId: biz.admin.id },
      perms(),
    );
    // Les 48 bouteilles en carton comptent dans le seuil : les 5 à l'unité passent au prix de gros.
    expect(order.items).toEqual([
      { variantId: oil, quantity: 48, unitPrice: 85, packagingId, pack: { name: "Carton", factor: 24 } },
      { variantId: oil, quantity: 5, unitPrice: 90 },
    ]);
    await expect(createClientOrder(db(), { storeId: biz.storeId, customerId, items: [{ variantId: oil, quantity: 30, packagingId }], userId: biz.admin.id }, perms())).rejects.toThrow();

    const tour = await startTruckTour(db(), { storeId: biz.storeId, driverId: biz.manager.id, orderIds: [order.id], extra: [{ variantId: oil, quantity: 24, packagingId }], userId: biz.admin.id }, perms());
    expect(tour.loaded).toEqual([{ variantId: oil, quantity: 77 }]);
    const sold = await sellOnTour(db(), { tourId: tour.id, orderId: order.id, items: [{ variantId: oil, quantity: 24, packagingId }, { variantId: oil, quantity: 5 }], ...road() }, seller());
    expect(sold.total).toBe(2490);
    expect((await lineOf(sold.id)).map((l) => [l.quantity, l.unitPrice, l.packName])).toEqual([[24, 85, "Carton"], [5, 90, null]]);

    // Vente en route au carton, puis à l'unité sous le seuil : prix catalogue.
    const carton = await sellOnTour(db(), { tourId: tour.id, items: [{ variantId: oil, quantity: 24, packagingId }], ...road() }, seller());
    expect(carton.total).toBe(2040);
    const few = await sellOnTour(db(), { tourId: tour.id, items: [{ variantId: oil, quantity: 2 }], ...road() }, seller());
    expect(few.total).toBe(200);
    await closeTruckTour(db(), { tourId: tour.id, returned: [{ variantId: oil, quantity: 22 }], counted: 4730, userId: biz.admin.id }, perms());
  });

  it("livrer sous le seuil au prix de gros convenu demande un responsable", async () => {
    const order = await createClientOrder(db(), { storeId: biz.storeId, customerId, items: [{ variantId: oil, quantity: 12 }], userId: biz.admin.id }, perms());
    const tour = await startTruckTour(db(), { storeId: biz.storeId, driverId: biz.manager.id, orderIds: [order.id], userId: biz.admin.id }, perms());
    await expect(sellOnTour(db(), { tourId: tour.id, orderId: order.id, items: [{ variantId: oil, quantity: 2 }], ...road() }, seller())).rejects.toBeInstanceOf(ApprovalRequiredError);
  });
});

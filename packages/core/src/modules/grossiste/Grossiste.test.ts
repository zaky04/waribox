import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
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

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { getBalanceSheet } from "../../services/AccountingService";
import { openSession } from "../../services/CashSessionService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { cancelManualDebt, cancelManualDebtPayment, createManualDebt, listManualDebts, payManualDebt } from "./GasManualDebts";
import { getGasResults, previousPeriods } from "./GasResults";
import { searchGas } from "./GasSearch";
import { cancelSellerPayout, listSellerPayouts, listSellers, paySellerCommission, saveSellerTarget } from "./GasSellers";
import { listGasStock, upsertGasProfile } from "./GasService";
import "./GasSaleExtension";

let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
const period = todayISO().slice(0, 7);

beforeAll(async () => {
  device = await createDevice("gaz-pilotage");
  const db = device.db!;
  biz = await seedBusiness(db);
  await updateSettings(db, { sectorType: "gaz" }, biz.admin.permissions);
  const p = await createProduct(db, { name: "Butane 12,5 kg", purchasePrice: 4000, salePrice: 5200, createdBy: biz.admin.id }, biz.admin.permissions);
  productId = p.product.id;
  const supplierId = (await createSupplier(db, { name: "F", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await createPurchase(db, { userId: biz.admin.id, supplierId, items: [{ variantId: p.defaultVariant.id, quantity: 20, unitCost: 4000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
  await transferStock(db, { variantId: p.defaultVariant.id, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 20, userId: biz.admin.id }, biz.admin.permissions);
  await upsertGasProfile(db, { productId, brand: "Oryx", sizeKg: 12.5, depositAmount: 8000, officialPrice: 5200 }, biz.admin.permissions);
  await openSession(db, { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 100000 }, biz.admin.permissions);
  await createSale(
    db,
    { userId: biz.cashier.id, saleMode: "pos", items: [{ variantId: p.defaultVariant.id, quantity: 2, unitPrice: 5200 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
    biz.cashier.permissions,
  );
});

afterAll(releaseDevices);

describe("vendeurs", () => {
  it("calcule l'objectif et la commission, verse au plus le dû, annule sans rien supprimer", async () => {
    const db = device.db!;
    await saveSellerTarget(db, { userId: biz.cashier.id, monthlyTarget: 20800, rate: 10, actorId: biz.admin.id }, biz.admin.permissions);
    const row = async () => (await listSellers(db, { storeId: biz.storeId, period }, biz.admin.permissions)).find((r) => r.userId === biz.cashier.id)!;
    expect(await row()).toMatchObject({ sales: 10400, progress: 50, commission: 1040, due: 1040 });
    const pay = (amount: number) => paySellerCommission(db, { storeId: biz.storeId, userId: biz.cashier.id, period, amount, method: "cash", actorId: biz.admin.id }, biz.admin.permissions);
    await expect(pay(1041)).rejects.toThrow();
    await pay(1040);
    expect((await row()).due).toBe(0);
    const [payout] = await listSellerPayouts(db, { storeId: biz.storeId, period }, biz.admin.permissions);
    await cancelSellerPayout(db, { payoutId: payout!.id, reason: "erreur", actorId: biz.admin.id }, biz.admin.permissions);
    expect((await row()).due).toBe(1040);
    await expect(listSellers(db, { storeId: biz.storeId, period }, biz.cashier.permissions)).rejects.toThrow();
  });
});

describe("dettes saisies à la main", () => {
  it("compte la charge une fois, garde la dette au bilan jusqu'au paiement", async () => {
    const db = device.db!;
    const results = async () => (await getGasResults(db, { storeId: biz.storeId }, biz.admin.permissions)).months.at(-1)!;
    const gap = async () => (await getBalanceSheet(db, todayISO())).equityGap;
    const before = (await results()).netIncome;
    const gapBefore = await gap();
    const debt = await createManualDebt(db, { storeId: biz.storeId, party: "Bailleur", motive: "Loyer", category: "Loyer", amount: 50000, userId: biz.admin.id }, biz.admin.permissions);
    expect((await results()).netIncome).toBe(before - 50000);
    expect(await gap()).toBeCloseTo(gapBefore, 2);
    await payManualDebt(db, { debtId: debt.id, amount: 20000, method: "cash", userId: biz.admin.id }, biz.admin.permissions);
    expect((await results()).netIncome).toBe(before - 50000);
    expect(await gap()).toBeCloseTo(gapBefore, 2);
    let [row] = await listManualDebts(db, biz.storeId, biz.admin.permissions);
    expect(row).toMatchObject({ paid: 20000, due: 30000 });
    await expect(cancelManualDebt(db, { debtId: debt.id, reason: "x", userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
    await cancelManualDebtPayment(db, { paymentId: row!.payments[0]!.id, reason: "erreur", userId: biz.admin.id }, biz.admin.permissions);
    await cancelManualDebt(db, { debtId: debt.id, reason: "saisie en double", userId: biz.admin.id }, biz.admin.permissions);
    [row] = await listManualDebts(db, biz.storeId, biz.admin.permissions);
    expect(row!.due).toBe(0);
    expect((await results()).netIncome).toBe(before);
    expect(await gap()).toBeCloseTo(gapBefore, 2);
  });
});

describe("résultats, recherche et prix officiel", () => {
  it("liste six mois et le seuil d'équilibre", async () => {
    expect(previousPeriods("2026-02", 3)).toEqual(["2025-12", "2026-01", "2026-02"]);
    const results = await getGasResults(device.db!, { storeId: biz.storeId }, biz.admin.permissions);
    expect(results.months).toHaveLength(6);
    expect(results.months.at(-1)).toMatchObject({ revenue: 10400, grossMargin: 2400 });
    expect(results.breakEven.revenueNeeded).toBeNull();
  });

  it("cherche selon les droits", async () => {
    const kinds = async (permissions = biz.admin.permissions) => (await searchGas(device.db!, { storeId: biz.storeId, query: "oryx" }, permissions)).map((h) => h.kind);
    expect(await kinds()).toEqual(["bottle"]);
    expect(await kinds({})).toEqual([]);
    expect(await searchGas(device.db!, { storeId: biz.storeId, query: "o" }, biz.admin.permissions)).toEqual([]);
  });

  it("garde le prix officiel de la fiche", async () => {
    expect((await listGasStock(device.db!, biz.storeId))[0]!.officialPrice).toBe(5200);
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { todayISO } from "../../domain/expiry";
import { setRelayDevice } from "../../domain/relayGuard";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { createExpense } from "../../services/ExpensesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSale } from "../../services/SalesService";
import { getIngredientVariants } from "../../services/saleExtensions";
import { getStockLevels } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { computeFlockIndicators, flockAgeDays } from "./indicators";
import {
  attachExpense,
  cancelOperation,
  closeFlock,
  createFlock,
  listFlocks,
  recordEggs,
  recordFlockInput,
  recordMortality,
  transferBirds,
} from "./PoultryService";

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
let chick: number;
let feed: number;
let egg: number;
let hen: number;
let flockId: number;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const by = () => biz.admin.id;
const day = todayISO();
const mk = async (name: string, salePrice: number, purchasePrice = 0) =>
  (await createProduct(db(), { name, purchasePrice, salePrice, createdBy: by() }, perms())).defaultVariant.id;
const buy = (variantId: number, quantity: number, unitCost: number) =>
  createPurchase(db(), { userId: by(), supplierId, items: [{ variantId, quantity, unitCost }], paymentMethod: "cash", storeId: biz.storeId }, perms());
const flock = async (id = flockId) => (await listFlocks(db(), biz.storeId)).find((f) => f.id === id)!;
const stockOf = async (variantId: number) =>
  (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId).reduce((n, l) => n + l.quantity, 0);
const books = async () => {
  const [balance, income] = await Promise.all([getBalanceSheet(db(), "2100-01-01"), getIncomeStatement(db(), { from: "1970-01-01", to: "2100-01-01" })]);
  return { balance, income, asset: balance.moduleAssets.find((a) => a.id === "volaille")?.amount ?? 0 };
};

beforeAll(async () => {
  device = await createDevice("volaille");
  biz = await seedBusiness(db());
  supplierId = (await createSupplier(db(), { name: "F", createdBy: by() }, perms())).id;
  chick = await mk("Poussin", 0, 500);
  feed = await mk("Aliment", 0, 300);
  egg = await mk("Plateau d'oeufs", 2500);
  hen = await mk("Poule réformée", 2000);
  await buy(chick, 100, 500);
  await buy(feed, 1000, 300);
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("élevage de volailles", () => {
  it("sort les poussins du stock et les porte à l'actif sans toucher au résultat", async () => {
    flockId = (
      await createFlock(db(), { storeId: biz.storeId, name: "B1", kind: "layer", arrivalDate: "2026-01-01", initialCount: 100, chickVariantId: chick, eggVariantId: egg, eggsPerUnit: 30, birdVariantId: hen, userId: by() }, perms())
    ).id;
    expect(await stockOf(chick)).toBe(0);
    const { asset, balance } = await books();
    expect(asset).toBe(50000);
    expect(balance.equityGap).toBeCloseTo(0, 2);
    expect((await getIngredientVariants(db())).has(chick)).toBe(true);
  });

  it("garde l'aliment d'avant la ponte sur les poules et met celui de la ponte dans les œufs", async () => {
    await recordFlockInput(db(), { flockId, type: "feed", variantId: feed, quantity: 200, day: "2026-02-01", userId: by() }, perms());
    await recordMortality(db(), { flockId, heads: 4, day: "2026-02-02", userId: by() }, perms());
    await recordFlockInput(db(), { flockId, type: "feed", variantId: feed, quantity: 10, day, userId: by() }, perms());
    const collected = await recordEggs(db(), { flockId, eggs: 90, broken: 0, day, userId: by() }, perms());
    expect(collected.cost).toBe(3000);
    expect(collected.quantity).toBe(3);
    const { indicators } = await flock();
    expect(indicators.headcount).toBe(96);
    expect(indicators.mortalityPercent).toBe(4);
    expect(indicators.capital).toBe(50000 + 60000);
    expect(indicators.layingRatePercent).toBeCloseTo((90 / 96) * 100, 1);
    expect(indicators.costPerEgg).toBeCloseTo(3000 / 90, 6);
    expect((await books()).balance.equityGap).toBeCloseTo(0, 2);
  });

  it("garde dans le taux de ponte les sujets sortis le jour même du ramassage", () => {
    const entry = (type: string, entryDay: string, heads = 0, eggs = 0) => ({ type, day: entryDay, heads, eggs, broken: 0, quantity: 0, cost: 0 });
    const rate = computeFlockIndicators(100, 0, [entry("mortality", day, 2), entry("eggs", day, 0, 90), entry("birds", day, 10)]).layingRatePercent;
    expect(rate).toBeCloseTo((90 / 98) * 100, 1);
  });

  it("compte le coût réel des œufs vendus", async () => {
    await createSale(db(), { userId: by(), saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash", items: [{ variantId: egg, quantity: 2, unitPrice: 2500 }] }, perms());
    const { income, balance } = await books();
    expect(income.cogs).toBeCloseTo(2000, 2);
    expect(balance.equityGap).toBeCloseTo(0, 2);
  });

  it("refuse ce qui n'est pas possible sans rien écrire", async () => {
    const before = (await flock()).indicators;
    await expect(recordMortality(db(), { flockId, heads: 97, day, userId: by() }, perms())).rejects.toThrow();
    await expect(recordFlockInput(db(), { flockId, type: "feed", variantId: feed, quantity: 791, day, userId: by() }, perms())).rejects.toThrow();
    await expect(recordEggs(db(), { flockId, eggs: 10, broken: 11, day, userId: by() }, perms())).rejects.toThrow();
    await expect(recordMortality(db(), { flockId, heads: 1, day: "2099-01-01", userId: by() }, perms())).rejects.toThrow();
    await expect(closeFlock(db(), { flockId, userId: by() }, perms())).rejects.toThrow();
    setRelayDevice(true);
    await expect(recordMortality(db(), { flockId, heads: 1, day, userId: by() }, perms())).rejects.toThrow();
    setRelayDevice(false);
    expect((await flock()).indicators).toEqual(before);
    expect(await stockOf(feed)).toBe(790);
  });

  it("annule avec un motif, sauf si les œufs sont déjà partis", async () => {
    const extra = await recordFlockInput(db(), { flockId, type: "care", variantId: feed, quantity: 5, day, userId: by() }, perms());
    await cancelOperation(db(), { operationId: extra.id, reason: "erreur", userId: by() }, perms());
    expect(await stockOf(feed)).toBe(790);
    await expect(cancelOperation(db(), { operationId: extra.id, reason: "erreur", userId: by() }, perms())).rejects.toThrow();

    const sold = (await db().select().from((await import("@gestion-boutique/database")).schema.poultryOperations)).find((o) => o.type === "eggs")!;
    await expect(cancelOperation(db(), { operationId: sold.id, reason: "erreur", userId: by() }, perms())).rejects.toThrow();

    const again = await recordEggs(db(), { flockId, eggs: 30, day, userId: by() }, perms());
    await cancelOperation(db(), { operationId: again.id, reason: "erreur", userId: by() }, perms());
    expect(await stockOf(egg)).toBeCloseTo(1, 6);
    expect((await books()).balance.equityGap).toBeCloseTo(0, 2);
  });

  it("répartit le coût au prorata des sujets sortis, puis passe le reste en perte à la clôture", async () => {
    const half = await transferBirds(db(), { flockId, heads: 48, quantity: 48, day, userId: by() }, perms());
    expect(half.cost).toBeCloseTo(55000, 6);
    await recordMortality(db(), { flockId, heads: 48, day, userId: by() }, perms());
    const closed = await closeFlock(db(), { flockId, userId: by() }, perms());
    expect(closed.writtenOffCost).toBeCloseTo(55000, 6);
    const { income, balance, asset } = await books();
    expect(asset).toBe(0);
    expect(income.otherIncomeTotal).toBeCloseTo(-55000, 2);
    expect(balance.equityGap).toBeCloseTo(0, 2);
    await expect(recordMortality(db(), { flockId, heads: 1, day, userId: by() }, perms())).rejects.toThrow();
  });

  it("rattache une dépense au coût complet sans la compter deux fois", async () => {
    const id = (await createFlock(db(), { storeId: biz.storeId, name: "B2", kind: "broiler", arrivalDate: day, initialCount: 50, userId: by() }, perms())).id;
    const expense = await createExpense(db(), { storeId: biz.storeId, category: "Électricité", amount: 4000, paymentMethod: "cash", expenseDate: day, userId: by() }, perms());
    const { balance: before, income: incomeBefore } = await books();
    await attachExpense(db(), { flockId: id, expenseId: expense.id, userId: by() }, perms());
    await expect(attachExpense(db(), { flockId: id, expenseId: expense.id, userId: by() }, perms())).rejects.toThrow();
    const { balance, income } = await books();
    expect(balance).toEqual(before);
    expect(income.netIncome).toBe(incomeBefore.netIncome);
    expect((await flock(id)).indicators.fullCost).toBe(4000);
    await expect(recordEggs(db(), { flockId: id, eggs: 10, day, userId: by() }, perms())).rejects.toThrow();
  });

  it("compte le jour d'arrivée comme le premier jour", () => {
    expect(flockAgeDays("2026-01-01", "2026-01-01")).toBe(1);
    expect(flockAgeDays("2026-01-01", "2026-01-31")).toBe(31);
  });
});

import { schema } from "@gestion-boutique/database";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { todayISO } from "../../domain/expiry";
import { setRelayDevice } from "../../domain/relayGuard";
import { getBalanceSheet } from "../../services/AccountingService";
import { listUnsentAlerts } from "../../services/AlertService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getStockLevels } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { computeFlockIndicators } from "./indicators";
import {
  cancelFlockCare,
  cancelOperation,
  closeFlock,
  collectPoultryCareAlerts,
  completeFlockCare,
  createFlock,
  listFlocks,
  planFlockCare,
  recordEggs,
  recordFlockInput,
  recordMortality,
  recordWeighing,
  reopenFlockCare,
  setEggProducts,
  setFeedWeight,
  transferBirds,
} from "./index";

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
let small: number;
let large: number;
let feedKg: number;
let feedBag: number;
let bird: number;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const by = () => biz.admin.id;
const day = todayISO();
const shift = (days: number) => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
const mk = async (name: string, salePrice: number, unit?: string) =>
  (await createProduct(db(), { name, unit, purchasePrice: 0, salePrice, createdBy: by() }, perms())).defaultVariant.id;
const buy = (variantId: number, quantity: number, unitCost: number) =>
  createPurchase(db(), { userId: by(), supplierId, items: [{ variantId, quantity, unitCost }], paymentMethod: "cash", storeId: biz.storeId }, perms());
const newFlock = async (name: string, extra: Partial<Parameters<typeof createFlock>[1]> = {}) =>
  (await createFlock(db(), { storeId: biz.storeId, name, kind: "broiler", arrivalDate: shift(-30), initialCount: 100, userId: by(), ...extra }, perms())).id;
const view = async (id: number) => (await listFlocks(db(), biz.storeId)).find((f) => f.id === id)!;
const stockOf = async (variantId: number) =>
  (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId).reduce((n, l) => n + l.quantity, 0);
const operations = (flockId: number) =>
  db().select().from(schema.poultryOperations).where(eq(schema.poultryOperations.flockId, flockId)).orderBy(asc(schema.poultryOperations.id));
const gap = async () => (await getBalanceSheet(db(), "2100-01-01")).equityGap;

beforeAll(async () => {
  device = await createDevice("volaille-suivi");
  biz = await seedBusiness(db());
  supplierId = (await createSupplier(db(), { name: "F", createdBy: by() }, perms())).id;
  small = await mk("Oeufs petits", 50);
  large = await mk("Oeufs gros", 100);
  feedKg = await mk("Aliment vrac", 0, "kg");
  feedBag = await mk("Aliment en sac", 0);
  bird = await mk("Poulet", 3000);
  await buy(feedKg, 2000, 300);
  await buy(feedBag, 20, 15000);
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("calibres d'œufs", () => {
  let flockId: number;

  it("répartit le coût du ramassage selon la valeur de vente de chaque calibre", async () => {
    flockId = await newFlock("Pondeuses", { kind: "layer", eggVariantId: small });
    await setEggProducts(db(), { flockId, variantIds: [small, large], userId: by() }, perms());
    expect((await view(flockId)).eggVariantIds).toEqual([small, large]);
    await recordFlockInput(db(), { flockId, type: "feed", variantId: feedKg, quantity: 30, day, userId: by() }, perms());
    // 60 petits à 50 F et 60 gros à 100 F : le coût (9 000 F) suit la valeur, 1/3 et 2/3.
    await recordEggs(db(), { flockId, broken: 4, grades: [{ variantId: small, eggs: 60 }, { variantId: large, eggs: 60 }], day, userId: by() }, perms());
    const eggs = (await operations(flockId)).filter((o) => o.type === "eggs");
    expect(eggs.map((o) => [o.variantId, o.quantity, Math.round(o.cost)])).toEqual([[small, 60, 3000], [large, 60, 6000]]);
    expect(await stockOf(small)).toBe(60);
    expect(await stockOf(large)).toBe(60);
    const { indicators } = await view(flockId);
    expect(indicators.goodEggs).toBe(120);
    expect(indicators.brokenEggs).toBe(4);
    expect(await gap()).toBeCloseTo(0, 2);
  });

  it("annule le ramassage entier, pas un seul calibre", async () => {
    const second = (await operations(flockId)).filter((o) => o.type === "eggs")[1]!;
    await cancelOperation(db(), { operationId: second.id, reason: "erreur", userId: by() }, perms());
    expect(await stockOf(small)).toBe(0);
    expect(await stockOf(large)).toBe(0);
    expect((await view(flockId)).indicators.goodEggs).toBe(0);
    expect(await gap()).toBeCloseTo(0, 2);
  });

  it("répartit au nombre d'œufs quand un calibre n'a pas de prix", async () => {
    const free = await mk("Oeufs sans prix", 0);
    await setEggProducts(db(), { flockId, variantIds: [small, free], userId: by() }, perms());
    await recordEggs(db(), { flockId, grades: [{ variantId: small, eggs: 30 }, { variantId: free, eggs: 90 }], day, userId: by() }, perms());
    const last = (await operations(flockId)).filter((o) => o.type === "eggs" && !o.cancelledAt);
    expect(last.map((o) => Math.round(o.cost))).toEqual([2250, 6750]);
  });

  it("refuse un calibre qui n'est pas de la bande, et un ramassage vide", async () => {
    await expect(recordEggs(db(), { flockId, grades: [{ variantId: bird, eggs: 10 }], day, userId: by() }, perms())).rejects.toThrow();
    await expect(recordEggs(db(), { flockId, grades: [], day, userId: by() }, perms())).rejects.toThrow();
    await expect(setEggProducts(db(), { flockId, variantIds: [], userId: by() }, perms())).rejects.toThrow();
    await expect(setEggProducts(db(), { flockId, variantIds: [small, small], userId: by() }, perms())).rejects.toThrow();
    await expect(setEggProducts(db(), { flockId: await newFlock("Chair"), variantIds: [small], userId: by() }, perms())).rejects.toThrow();
  });
});

describe("calendrier de vaccination et de soins", () => {
  let flockId: number;

  it("liste les soins saisis et signale ceux à faire", async () => {
    flockId = await newFlock("Calendrier");
    const late = await planFlockCare(db(), { flockId, name: "Vaccin A", dueDay: shift(-2), userId: by() }, perms());
    await planFlockCare(db(), { flockId, name: "Vaccin B", dueDay: shift(20), userId: by() }, perms());
    expect((await view(flockId)).care.map((c) => [c.name, c.dueDay, c.doneDay])).toEqual([["Vaccin A", shift(-2), null], ["Vaccin B", shift(20), null]]);
    await completeFlockCare(db(), { careId: late.id, day, userId: by() }, perms());
    expect((await view(flockId)).care[0]!.doneDay).toBe(day);
    await reopenFlockCare(db(), { careId: late.id, userId: by() }, perms());
    expect((await view(flockId)).care[0]!.doneDay).toBeNull();
  });

  it("met une seule alerte par soin à l'échéance, rien pour les soins faits, retirés ou d'une bande clôturée", async () => {
    const soon = await planFlockCare(db(), { flockId, name: "Vermifuge", dueDay: shift(1), userId: by() }, perms());
    const removed = await planFlockCare(db(), { flockId, name: "Retiré", dueDay: day, userId: by() }, perms());
    await cancelFlockCare(db(), { careId: removed.id, userId: by() }, perms());
    const closedId = await newFlock("Finie", { initialCount: 1 });
    await planFlockCare(db(), { flockId: closedId, name: "Jamais", dueDay: day, userId: by() }, perms());
    await recordMortality(db(), { flockId: closedId, heads: 1, day, userId: by() }, perms());
    await closeFlock(db(), { flockId: closedId, userId: by() }, perms());

    expect(await collectPoultryCareAlerts(db(), { minSeverity: "warning" })).toBe(2);
    expect(await collectPoultryCareAlerts(db(), { minSeverity: "warning" })).toBe(0);
    const texts = (await listUnsentAlerts(db())).map((a) => a.text).join("\n");
    expect(texts).toContain("Vaccin A");
    expect(texts).toContain("Vermifuge");
    expect(texts).not.toMatch(/Vaccin B|Retiré|Jamais/);
    await expect(completeFlockCare(db(), { careId: removed.id, day, userId: by() }, perms())).rejects.toThrow();
    await expect(completeFlockCare(db(), { careId: soon.id, day: shift(3), userId: by() }, perms())).rejects.toThrow();
  });

  it("refuse une date avant l'arrivée, un nom vide et l'appareil relié", async () => {
    await expect(planFlockCare(db(), { flockId, name: "X", dueDay: shift(-40), userId: by() }, perms())).rejects.toThrow();
    await expect(planFlockCare(db(), { flockId, name: " ", dueDay: day, userId: by() }, perms())).rejects.toThrow();
    setRelayDevice(true);
    await expect(planFlockCare(db(), { flockId, name: "X", dueDay: day, userId: by() }, perms())).rejects.toThrow();
    setRelayDevice(false);
  });
});

describe("pesées et indice de consommation", () => {
  let flockId: number;

  it("calcule le poids moyen et l'indice de consommation à la dernière pesée", async () => {
    flockId = await newFlock("Pesées", { birdVariantId: bird });
    await recordFlockInput(db(), { flockId, type: "feed", variantId: feedKg, quantity: 300, day: shift(-5), userId: by() }, perms());
    await recordMortality(db(), { flockId, heads: 10, day: shift(-4), userId: by() }, perms());
    const weighing = await recordWeighing(db(), { flockId, sample: 10, totalKg: 20, day: shift(-2), userId: by() }, perms());
    // Aliment donné après la pesée : pas encore compté.
    await recordFlockInput(db(), { flockId, type: "feed", variantId: feedKg, quantity: 50, day, userId: by() }, perms());
    let { indicators } = await view(flockId);
    expect(indicators.averageWeightKg).toBe(2);
    expect(indicators.weighingDay).toBe(shift(-2));
    expect(indicators.conversionRatio).toBeCloseTo(300 / 180, 6);
    await cancelOperation(db(), { operationId: weighing.id, reason: "erreur", userId: by() }, perms());
    indicators = (await view(flockId)).indicators;
    expect(indicators.averageWeightKg).toBeNull();
    expect(indicators.conversionRatio).toBeNull();
  });

  it("ne calcule rien tant que le poids d'un aliment en sac manque", async () => {
    await recordWeighing(db(), { flockId, sample: 10, totalKg: 20, day, userId: by() }, perms());
    const bag = await recordFlockInput(db(), { flockId, type: "feed", variantId: feedBag, quantity: 1, day, userId: by() }, perms());
    expect((await view(flockId)).indicators).toMatchObject({ conversionRatio: null, feedWeightMissing: true });
    await setFeedWeight(db(), { operationId: bag.id, weightKg: 50, userId: by() }, perms());
    const { indicators } = await view(flockId);
    expect(indicators.feedWeightMissing).toBe(false);
    expect(indicators.conversionRatio).toBeCloseTo(400 / 180, 6);
  });

  it("prend le poids vif des sujets sortis, et le bilan final quand tout est sorti", async () => {
    await transferBirds(db(), { flockId, heads: 90, quantity: 90, weightKg: 200, day, userId: by() }, perms());
    expect((await view(flockId)).indicators.conversionRatio).toBeCloseTo(400 / 200, 6);
    expect(await gap()).toBeCloseTo(0, 2);
  });

  it("refuse plus de sujets pesés que de vivants, et un poids nul", async () => {
    const id = await newFlock("Refus", { initialCount: 5 });
    await expect(recordWeighing(db(), { flockId: id, sample: 6, totalKg: 3, day, userId: by() }, perms())).rejects.toThrow();
    await expect(recordWeighing(db(), { flockId: id, sample: 2, totalKg: 0, day, userId: by() }, perms())).rejects.toThrow();
  });

  it("retire le poids des poussins pesés à l'arrivée, et donne l'aliment par œuf des pondeuses", () => {
    const entry = (type: string, entryDay: string, values: Partial<Parameters<typeof computeFlockIndicators>[2][number]>) => ({ type, day: entryDay, heads: 0, eggs: 0, broken: 0, quantity: 0, cost: 0, ...values });
    const broiler = computeFlockIndicators(100, 0, [
      entry("weighing", "2026-01-01", { heads: 10, weightKg: 1 }),
      entry("feed", "2026-01-20", { weightKg: 190 }),
      entry("weighing", "2026-02-01", { heads: 10, weightKg: 20 }),
    ], "2026-01-01");
    expect(broiler.conversionRatio).toBeCloseTo(1, 6);
    const layer = computeFlockIndicators(100, 0, [
      entry("feed", "2026-01-01", { weightKg: 500 }),
      entry("eggs", "2026-02-01", { eggs: 50 }),
      entry("feed", "2026-02-02", { weightKg: 6 }),
      entry("eggs", "2026-02-02", { eggs: 50 }),
    ], "2026-01-01");
    expect(layer.feedPerEggGrams).toBeCloseTo(60, 6);
  });
});

import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { createExpense, deleteExpense, updateExpense } from "../../services/ExpensesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { createSale, listSaleItems, type SaleItemInput } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { savePackaging } from "../quincaillerie/QuincaillerieService";
import { attachExpense, createFlock, listAttachedExpenseIds, listFlockOperations, listFlocks, recordEggs, recordFlockInput } from "./PoultryService";

let device: TestDevice;
let biz: SeededBusiness;
let egg: number;
let feed: number;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const by = () => biz.admin.id;
const day = todayISO();
const mk = async (name: string, salePrice: number) =>
  (await createProduct(db(), { name, purchasePrice: 0, salePrice, createdBy: by() }, perms())).defaultVariant.id;
const flock = async (id: number) => (await listFlocks(db(), biz.storeId)).find((f) => f.id === id)!;
const sell = (items: SaleItemInput[]) =>
  createSale(db(), { userId: by(), saleMode: "pos", items, paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId }, perms());
const layer = async (name: string, eggShelfDays?: number) =>
  (await createFlock(db(), { storeId: biz.storeId, name, kind: "layer", arrivalDate: day, initialCount: 100, eggVariantId: egg, eggShelfDays, userId: by() }, perms())).id;
const feedAndCollect = async (flockId: number, kilos: number, eggs: number) => {
  await recordFlockInput(db(), { flockId, type: "feed", variantId: feed, quantity: kilos, day, userId: by() }, perms());
  return recordEggs(db(), { flockId, eggs, day, userId: by() }, perms());
};

beforeAll(async () => {
  device = await createDevice("volaille-resultats");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "volaille" }, perms());
  egg = await mk("Oeuf", 100);
  feed = await mk("Aliment", 0);
  const supplierId = (await createSupplier(db(), { name: "F", createdBy: by() }, perms())).id;
  await createPurchase(db(), { userId: by(), supplierId, items: [{ variantId: feed, quantity: 1000, unitCost: 300 }], paymentMethod: "cash", storeId: biz.storeId }, perms());
});

afterAll(() => releaseDevices(device));

describe("élevage : plateaux, date limite et résultat par bande", () => {
  let a: number;
  let b: number;

  it("vend au plateau un stock tenu en œufs et date les lots", async () => {
    a = await layer("A", 21);
    await feedAndCollect(a, 10, 90); // 3 000 F d'aliment dans 90 œufs
    const batch = (await db().select().from(schema.stockBatches)).find((x) => x.variantId === egg)!;
    expect(batch.quantity).toBe(90);
    const expected = new Date(Date.parse(day) + 21 * 86_400_000).toISOString().slice(0, 10);
    expect(batch.expiryDate).toBe(expected);

    const tray = await savePackaging(db(), { variantId: egg, name: "Plateau", factor: 30, price: 2500, userId: by() }, perms());
    // 30 œufs à 2 500 / 30 : sous le prix à l'unité, autorisé par le conditionnement.
    await sell([{ variantId: egg, quantity: 30, unitPrice: tray.price / 30, pack: { name: "Plateau", factor: 30 } }]);
    await sell([{ variantId: egg, quantity: 4, unitPrice: 100 }]);

    const { result } = await flock(a);
    expect(result.revenue).toBeCloseTo(2900, 2);
    expect(result.soldCost).toBeCloseTo((3000 / 90) * 34, 2);
    expect(result.unsoldCost).toBeCloseTo((3000 / 90) * 56, 2);
  });

  it("partage une vente entre deux bandes et déduit remises et remboursements", async () => {
    b = await layer("B");
    await feedAndCollect(b, 10, 100);
    // Reste 56 œufs de A (datés, sortis en premier) : 66 œufs en prennent 56 chez A et 10 chez B.
    const sale = await createSale(
      db(),
      { userId: by(), saleMode: "pos", items: [{ variantId: egg, quantity: 66, unitPrice: 100 }], discount: 600, paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
      perms(),
    );
    expect((await flock(a)).result.revenue).toBeCloseTo(2900 + 5600 * (6000 / 6600), 2);
    expect((await flock(b)).result.revenue).toBeCloseTo(1000 * (6000 / 6600), 2);
    expect((await flock(a)).result.unsoldCost).toBeCloseTo(0, 6);

    const [item] = await listSaleItems(db(), sale.id);
    await createRefund(db(), { saleId: sale.id, userId: by(), reason: "cassés", method: "cash", items: [{ saleItemId: item!.id, quantity: 66, restock: true }] }, perms());
    expect((await flock(a)).result.revenue).toBeCloseTo(2900, 2);
    expect((await flock(b)).result.revenue).toBeCloseTo(0, 2);
    expect((await flock(a)).result.unsoldCost).toBeCloseTo((3000 / 90) * 56, 2);
    expect((await flock(b)).result.soldCost).toBeCloseTo(0, 6);
  });

  it("suit les lots à travers un transfert", async () => {
    await transferStock(db(), { variantId: egg, fromLocationId: biz.locations.surface, toLocationId: biz.locations.reserve, quantity: 56, userId: by() }, perms());
    expect((await flock(a)).result.unsoldCost).toBeCloseTo((3000 / 90) * 56, 2);
  });

  it("suit la dépense rattachée quand elle est corrigée ou supprimée", async () => {
    const expense = await createExpense(db(), { storeId: biz.storeId, category: "Électricité", amount: 4000, paymentMethod: "cash", expenseDate: day, userId: by() }, perms());
    const base = (await flock(b)).indicators.fullCost;
    await attachExpense(db(), { flockId: b, expenseId: expense.id, userId: by() }, perms());
    expect(await listAttachedExpenseIds(db())).toEqual([expense.id]);
    await updateExpense(db(), expense.id, { amount: 2500, userId: by() }, perms());
    expect((await flock(b)).indicators.fullCost).toBe(base + 2500);
    await deleteExpense(db(), expense.id, perms(), by());
    expect((await flock(b)).indicators.fullCost).toBe(base);
    const line = (await listFlockOperations(db(), b)).find((o) => o.type === "expense")!;
    expect(line.expenseDeleted).toBe(true);
    expect(line.cost).toBe(0);
  });
});

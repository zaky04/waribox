import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { getBalanceSheet } from "../../services/AccountingService";
import { eventAlertFromAudit } from "../../services/AlertService";
import { openSession } from "../../services/CashSessionService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSale } from "../../services/SalesService";
import { transferStock } from "../../services/StockService";
import { updateSettings } from "../../services/SettingsService";
import { createSupplier } from "../../services/SuppliersService";
import { declareDefective, listDefective, listGasCounts, listGasPark, resolveDefective, submitGasCount } from "./GasParkService";
import { removeGasProfile, upsertGasProfile } from "./GasService";
import "./GasSaleExtension";
import "./GasBalanceSection";

// Parc de bouteilles : défectueuses et comptage du soir à l'aveugle.
let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let variantId: number;
const PHOTO = "data:image/jpeg;base64,AAAA";
const db = () => device.db!;
const day = new Date().toISOString().slice(0, 10);
const park = async () => (await listGasPark(db(), biz.storeId))[0]!;
const declare = (content: "full" | "empty", quantity: number, photo = PHOTO) =>
  declareDefective(db(), { productId, storeId: biz.storeId, content, quantity, photo, userId: biz.admin.id }, biz.admin.permissions);
const resolve = (content: "full" | "empty", quantity: number, outcome: "supplier_exchange" | "cancelled", note?: string) =>
  resolveDefective(db(), { productId, storeId: biz.storeId, content, quantity, outcome, note, userId: biz.admin.id }, biz.admin.permissions);
const count = (full: number, empty: number, defective: number) =>
  submitGasCount(db(), { storeId: biz.storeId, lines: [{ productId, full, empty, defective }], userId: biz.admin.id }, biz.admin.permissions);
const balance = () => getBalanceSheet(db(), day);

beforeAll(async () => {
  device = await createDevice("gaz-parc");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "gaz" }, biz.admin.permissions);
  const p = await createProduct(db(), { name: "Butane 6 kg", purchasePrice: 4000, salePrice: 6500, createdBy: biz.admin.id }, biz.admin.permissions);
  productId = p.product.id;
  variantId = p.defaultVariant.id;
  const supplierId = (await createSupplier(db(), { name: "Dépôt", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await upsertGasProfile(db(), { productId, brand: "Oryx", sizeKg: 6, depositAmount: 10000 }, biz.admin.permissions);
  await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 10, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
  await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 4, userId: biz.admin.id }, biz.admin.permissions);
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, biz.admin.permissions);
  // Deux recharges : 8 pleines, 2 vides.
  await createSale(db(), { userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: 2, unitPrice: 6500 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId }, biz.admin.permissions);
});

afterAll(releaseDevices);

describe("bouteilles défectueuses", () => {
  it("la photo est obligatoire, et on ne déclare pas plus qu'on n'a", async () => {
    await expect(declare("full", 1, "")).rejects.toThrow();
    await expect(declare("full", 9)).rejects.toThrow();
    await expect(declare("empty", 3)).rejects.toThrow();
    expect(await park()).toMatchObject({ full: 8, empty: 2, defective: 0, park: 10 });
  });

  it("une défectueuse sort du vendable sans quitter le parc, et son gaz reste à l'actif", async () => {
    const before = await balance();
    await declare("full", 3); // 2 en surface, 1 en réserve
    await declare("empty", 1);
    expect(await park()).toMatchObject({ full: 5, surface: 0, empty: 1, defective: 4, park: 10 });
    const after = await balance();
    expect(after.equityGap).toBe(before.equityGap);
    expect(after.moduleAssets.find((a) => a.id === "gaz-defective")?.amount).toBe(15000);
    expect(await listDefective(db(), biz.storeId)).toMatchObject([{ content: "full", bottles: 3 }, { content: "empty", bottles: 1 }]);
  });

  it("l'échange chez le fournisseur rend une saine, au même coût", async () => {
    const before = await balance();
    await resolve("full", 2, "supplier_exchange");
    await resolve("empty", 1, "supplier_exchange");
    expect(await park()).toMatchObject({ full: 7, empty: 2, defective: 1, park: 10 });
    const batches = await db().select().from(schema.stockBatches).all();
    expect(batches.at(-1)).toMatchObject({ locationId: biz.locations.reserve, unitCost: 5000 });
    expect((await balance()).equityGap).toBe(before.equityGap);
    await expect(resolve("full", 2, "supplier_exchange")).rejects.toThrow();
    await expect(resolve("full", 1, "cancelled")).rejects.toThrow();
    await resolve("full", 1, "cancelled", "Joint seulement");
    expect((await balance()).moduleAssets.find((a) => a.id === "gaz-defective")).toBeUndefined();
    await expect(removeGasProfile(db(), productId, biz.admin.permissions)).rejects.toThrow();
  });
});

describe("comptage du soir", () => {
  it("compte juste, puis répartition différente, puis manque : rien n'est ajusté, tout est gardé", async () => {
    expect(await count(8, 2, 0)).toMatchObject({ missing: 0, missingValue: 0 });
    expect(await count(7, 3, 0)).toMatchObject({ missing: 0 });
    const gap = await count(8, 0, 0);
    expect(gap).toMatchObject({ missing: 2, missingValue: 20000, lines: [{ expected: { full: 8, empty: 2, defective: 0 }, counted: { full: 8, empty: 0, defective: 0 } }] });
    expect(await park()).toMatchObject({ full: 8, empty: 2 });
    expect((await listGasCounts(db(), biz.storeId)).map((c) => c.missing)).toEqual([2, 0, 0]);
  });

  it("tous les modèles doivent être comptés, en nombres entiers", async () => {
    await expect(submitGasCount(db(), { storeId: biz.storeId, lines: [], userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
    await expect(count(-1, 0, 0)).rejects.toThrow();
    await expect(count(1.5, 0, 0)).rejects.toThrow();
  });

  it("un manque déclenche une alerte", () => {
    const alert = eventAlertFromAudit({ id: 1, userId: null, action: "container_count", metadata: JSON.stringify({ missing: 2, value: 20000 }) }, new Map());
    expect(alert?.severity).toBe("danger");
    expect(eventAlertFromAudit({ id: 2, userId: null, action: "container_count", metadata: JSON.stringify({ missing: 0 }) }, new Map())).toBeNull();
  });
});

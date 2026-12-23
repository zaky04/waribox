import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packTrace } from "../../domain/pack";
import { setRelayDevice } from "../../domain/relayGuard";
import { createProduct, updateVariantBarcode } from "../../services/ProductsService";
import { createPurchase, listPurchaseItems, listPurchasePackLines, receivePurchase } from "../../services/PurchasesService";
import { listPurchaseUnits, toBaseLine, toBaseQuantity } from "../../services/purchaseUnits";
import { createSale, listSaleItems, type SaleItemInput } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry, getStockLevels, transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { applyCatalogSnapshot, buildCatalogSnapshot } from "../../sync/snapshot";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { authorizedUnitPrice, cartLinePrice, isWholePacks, type HardwarePricing } from "./pricing";
import {
  getHardwarePricing,
  removePackaging,
  removeWholesalePrice,
  savePackaging,
  setWholesalePrice,
} from "./QuincaillerieService";

let device: TestDevice;
let biz: SeededBusiness;
let screws: number; // vis : 10 à l'unité, boîte de 100 à 800, gros à 9 dès 50
let cable: number; // au mètre : 500, rouleau de 3 m à 1000 (prix unitaire non rond)

const pricing: HardwarePricing = {
  packagings: [
    { id: 1, variantId: 1, factor: 100, price: 800 },
    { id: 2, variantId: 1, factor: 10, price: 90 },
  ],
  wholesale: [{ variantId: 1, minQuantity: 50, unitPrice: 8.5 }],
};

const stock = async (variantId: number) =>
  (await getStockLevels(device.db!, biz.storeId)).find((l) => l.variantId === variantId && l.locationId === biz.locations.surface)?.quantity ?? 0;

const sell = (items: SaleItemInput[]) =>
  createSale(
    device.db!,
    { userId: biz.cashier.id, saleMode: "pos", items, paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
    biz.cashier.permissions,
  );

beforeAll(async () => {
  device = await createDevice("quincaillerie");
  const db = device.db!;
  biz = await seedBusiness(db);
  await updateSettings(db, { sectorType: "quincaillerie" }, biz.admin.permissions);
  const mk = async (name: string, salePrice: number, unit = "unite") =>
    (await createProduct(db, { name, purchasePrice: 1, salePrice, unit, createdBy: biz.admin.id }, biz.admin.permissions)).defaultVariant.id;
  screws = await mk("Vis", 10);
  cable = await mk("Câble", 500, "mètre");
  const supplierId = (await createSupplier(db, { name: "Grossiste", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await createPurchase(
    db,
    {
      userId: biz.admin.id,
      supplierId,
      items: [
        { variantId: screws, quantity: 1000, unitCost: 5 },
        { variantId: cable, quantity: 30, unitCost: 200 },
      ],
      paymentMethod: "cash",
      storeId: biz.storeId,
    },
    biz.admin.permissions,
  );
  // Les achats entrent en réserve : on remonte tout en surface de vente.
  for (const [variantId, quantity] of [[screws, 1000], [cable, 30]] as const) {
    await transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity, userId: biz.admin.id }, biz.admin.permissions);
  }
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("calcul des prix", () => {
  it("reconnaît un nombre entier de conditionnements", () => {
    expect(isWholePacks(200, 100)).toBe(true);
    expect(isWholePacks(150, 100)).toBe(false);
    expect(isWholePacks(0, 100)).toBe(false);
    expect(isWholePacks(0.3, 0.1)).toBe(true);
  });

  it("autorise le plus petit prix applicable à la ligne", () => {
    expect(authorizedUnitPrice(pricing, { variantId: 1, quantity: 20 }, 20)).toBe(9);
    expect(authorizedUnitPrice(pricing, { variantId: 1, quantity: 100 }, 100)).toBe(8);
    expect(authorizedUnitPrice(pricing, { variantId: 1, quantity: 55 }, 55)).toBe(8.5);
    expect(authorizedUnitPrice(pricing, { variantId: 1, quantity: 5 }, 49)).toBeNull();
    expect(authorizedUnitPrice(pricing, { variantId: 2, quantity: 100 }, 100)).toBeNull();
  });

  it("affiche le prix de gros sur une ligne à l'unité, le prix du carton sur une ligne carton", () => {
    expect(cartLinePrice(pricing, { variantId: 1, quantity: 5, retailPrice: 10 }, 50)).toEqual({ unitPrice: 8.5, wholesale: true });
    expect(cartLinePrice(pricing, { variantId: 1, quantity: 5, retailPrice: 10 }, 49)).toEqual({ unitPrice: 10, wholesale: false });
    expect(cartLinePrice(pricing, { variantId: 1, quantity: 100, packagingId: 1, retailPrice: 10 }, 100)).toEqual({ unitPrice: 8, wholesale: false });
    // Un prix de détail déjà plus bas que le gros reste le prix de détail.
    expect(cartLinePrice(pricing, { variantId: 1, quantity: 60, retailPrice: 8 }, 60)).toEqual({ unitPrice: 8, wholesale: false });
  });
});

describe("réglages", () => {
  it("refuse les valeurs invalides, un code-barres déjà pris et un prix de gros non avantageux", async () => {
    const db = device.db!;
    const perms = biz.admin.permissions;
    await expect(savePackaging(db, { variantId: screws, name: " ", factor: 100, price: 800 }, perms)).rejects.toThrow();
    await expect(savePackaging(db, { variantId: screws, name: "Boîte", factor: 0, price: 800 }, perms)).rejects.toThrow();
    await expect(savePackaging(db, { variantId: screws, name: "Boîte", factor: 100, price: 0 }, perms)).rejects.toThrow();
    await expect(setWholesalePrice(db, { variantId: screws, minQuantity: 0, unitPrice: 9 }, perms)).rejects.toThrow();
    await expect(setWholesalePrice(db, { variantId: screws, minQuantity: 50, unitPrice: 10 }, perms)).rejects.toThrow();
    const first = await savePackaging(db, { variantId: screws, name: "Boîte", factor: 100, price: 800, barcode: "CARTON1" }, perms);
    const taken = t("quincaillerie.errors.barcodeTaken");
    await expect(savePackaging(db, { variantId: cable, name: "Rouleau", factor: 3, price: 1000, barcode: "CARTON1" }, perms)).rejects.toThrow(taken);
    await updateVariantBarcode(db, cable, "CABLE1", perms);
    await expect(savePackaging(db, { variantId: screws, name: "Sachet", factor: 10, price: 90, barcode: "CABLE1" }, perms)).rejects.toThrow(taken);
    // Modifier un conditionnement garde son propre code-barres.
    await savePackaging(db, { id: first.id, variantId: screws, name: "Boîte de 100", factor: 100, price: 800, barcode: "CARTON1" }, perms);
    expect((await getHardwarePricing(db)).packagings).toHaveLength(1);
  });

  it("exige le droit de changer les prix, et le Maître", async () => {
    const db = device.db!;
    const perms = { ...biz.admin.permissions, edit_product_prices: false };
    await expect(savePackaging(db, { variantId: screws, name: "X", factor: 2, price: 15 }, perms)).rejects.toThrow();
    await expect(setWholesalePrice(db, { variantId: screws, minQuantity: 5, unitPrice: 9 }, perms)).rejects.toThrow();
    setRelayDevice(true);
    await expect(savePackaging(db, { variantId: screws, name: "X", factor: 2, price: 15 }, biz.admin.permissions)).rejects.toThrow();
    await expect(setWholesalePrice(db, { variantId: screws, minQuantity: 5, unitPrice: 9 }, biz.admin.permissions)).rejects.toThrow();
    await expect(removePackaging(db, 1, biz.admin.permissions)).rejects.toThrow();
    await expect(removeWholesalePrice(db, screws, biz.admin.permissions)).rejects.toThrow();
    setRelayDevice(false);
  });

  it("remplace le prix de gros d'un produit au lieu d'en ajouter un", async () => {
    const db = device.db!;
    await setWholesalePrice(db, { variantId: screws, minQuantity: 40, unitPrice: 9.5 }, biz.admin.permissions);
    await setWholesalePrice(db, { variantId: screws, minQuantity: 50, unitPrice: 9 }, biz.admin.permissions);
    expect((await getHardwarePricing(db)).wholesale).toMatchObject([{ variantId: screws, minQuantity: 50, unitPrice: 9 }]);
  });
});

describe("vente", () => {
  it("vend un carton au prix du carton et sort les unités du stock, sans approbation", async () => {
    const before = await stock(screws);
    const sale = await sell([{ variantId: screws, quantity: 200, unitPrice: 8 }]);
    expect(sale.total).toBe(1600);
    expect(await stock(screws)).toBe(before - 200);
  });

  it("encaisse exactement le prix d'un conditionnement dont le prix unitaire ne tombe pas juste", async () => {
    await savePackaging(device.db!, { variantId: cable, name: "Coupe 3 m", factor: 3, price: 1000 }, biz.admin.permissions);
    const sale = await sell([{ variantId: cable, quantity: 6, unitPrice: 1000 / 3 }]);
    expect(sale.total).toBe(2000);
  });

  it("accepte le prix de gros quand le total du produit atteint le seuil, même sur plusieurs lignes", async () => {
    const sale = await sell([
      { variantId: screws, quantity: 100, unitPrice: 8 },
      { variantId: screws, quantity: 5, unitPrice: 9 },
    ]);
    expect(sale.total).toBe(845);
  });

  it("refuse sans approbation un prix réduit sous le seuil ou hors conditionnement", async () => {
    await expect(sell([{ variantId: screws, quantity: 49, unitPrice: 9 }])).rejects.toThrow();
    await expect(sell([{ variantId: screws, quantity: 40, unitPrice: 8 }])).rejects.toThrow();
  });

  it("n'autorise rien quand l'activité n'a plus de conditionnements", async () => {
    const db = device.db!;
    await updateSettings(db, { sectorType: "restaurant" }, biz.admin.permissions);
    await expect(sell([{ variantId: screws, quantity: 100, unitPrice: 8 }])).rejects.toThrow();
    await updateSettings(db, { sectorType: "quincaillerie" }, biz.admin.permissions);
  });

  it("contrôle le stock sur le total des lignes d'un même produit", async () => {
    const available = await stock(screws);
    await expect(
      sell([
        { variantId: screws, quantity: available - 5, unitPrice: 10 },
        { variantId: screws, quantity: 10, unitPrice: 10 },
      ]),
    ).rejects.toThrow();
    expect(await stock(screws)).toBe(available);
  });
});

describe("achat au conditionnement", () => {
  const supplier = async () => (await createSupplier(device.db!, { name: `Four ${Math.random()}`, createdBy: biz.admin.id }, biz.admin.permissions)).id;
  const lots = async (variantId: number) => (await device.db!.select().from(schema.stockBatches)).filter((b) => b.variantId === variantId);

  it("convertit N conditionnements en unités de base, coût compris", () => {
    expect(toBaseLine({ quantity: 5, unitCost: 600 }, 100)).toEqual({ quantity: 500, unitCost: 6 });
    expect(toBaseLine({ quantity: 3, unitCost: 2 })).toEqual({ quantity: 3, unitCost: 2 });
    expect(toBaseQuantity(3, 0.1)).toBe(0.3);
  });

  it("ne propose les conditionnements qu'aux activités qui les utilisent", async () => {
    const db = device.db!;
    expect((await listPurchaseUnits(db)).map((u) => u.name)).toContain("Boîte de 100");
    await updateSettings(db, { sectorType: "restaurant" }, biz.admin.permissions);
    expect(await listPurchaseUnits(db)).toEqual([]);
    await updateSettings(db, { sectorType: "quincaillerie" }, biz.admin.permissions);
  });

  it("entre le stock et le coût par lot en unité de base, au total exact des cartons", async () => {
    const db = device.db!;
    const roll = (await listPurchaseUnits(db)).find((u) => u.variantId === cable)!; // contient 3 m
    const purchase = await createPurchase(
      db,
      { userId: biz.admin.id, supplierId: await supplier(), items: [{ variantId: cable, ...toBaseLine({ quantity: 2, unitCost: 1000 }, roll.factor) }], paymentMethod: "cash", storeId: biz.storeId },
      biz.admin.permissions,
    );
    expect(purchase.total).toBe(2000);
    const lot = (await lots(cable)).at(-1)!;
    expect(lot.quantity).toBe(6);
    expect(lot.unitCost).toBeCloseTo(1000 / 3, 6);
    const reserve = (await getStockLevels(db, biz.storeId)).find((l) => l.variantId === cable && l.locationId === biz.locations.reserve)!;
    expect(reserve.quantity).toBe(6);
  });

  it("réception en deux temps : un comptage en cartons entre des unités de base", async () => {
    const db = device.db!;
    await updateSettings(db, { requirePurchaseReceipt: true }, biz.admin.permissions);
    const purchase = await createPurchase(
      db,
      { userId: biz.admin.id, supplierId: await supplier(), items: [{ variantId: screws, ...toBaseLine({ quantity: 2, unitCost: 600 }, 100) }], paymentMethod: "credit", amountPaid: 0, storeId: biz.storeId },
      biz.admin.permissions,
    );
    const [item] = await listPurchaseItems(db, purchase.id);
    const result = await receivePurchase(
      db,
      { purchaseId: purchase.id, userId: biz.admin.id, lines: [{ purchaseItemId: item!.id, receivedQuantity: toBaseQuantity(1, 100) }] },
      biz.admin.permissions,
    );
    expect(result.shortfallValue).toBe(600);
    const lot = (await lots(screws)).at(-1)!;
    expect([lot.quantity, lot.unitCost]).toEqual([100, 6]);
    await updateSettings(db, { requirePurchaseReceipt: false }, biz.admin.permissions);
  });
});

describe("appareil relié", () => {
  it("reçoit les conditionnements et les prix de gros du Maître", async () => {
    const snapshot = await buildCatalogSnapshot(device.db!);
    const master = await getHardwarePricing(device.db!);
    const other = await createDevice("relie");
    await applyCatalogSnapshot(other.db!, snapshot);
    expect(await getHardwarePricing(other.db!)).toEqual(master);
  });
});

describe("trace du conditionnement", () => {
  const saleLines = async (saleId: number) => listSaleItems(device.db!, saleId);
  const carton = { name: "Carton", factor: 100 };

  beforeAll(async () => {
    await updateSettings(device.db!, { requirePurchaseReceipt: false }, biz.admin.permissions);
    await addManualStockEntry(device.db!, { variantId: screws, locationId: biz.locations.surface, quantity: 1000, userId: biz.admin.id, note: "réappro" }, biz.admin.permissions);
  });

  it("relit « 2 × Carton à 800 » et laisse une ligne à l'unité telle quelle", async () => {
    const sale = await sell([
      { variantId: screws, quantity: 200, unitPrice: 8, pack: carton },
      { variantId: screws, quantity: 3, unitPrice: 10 },
    ]);
    const [packed, unit] = await saleLines(sale.id);
    expect(packed).toMatchObject({ quantity: 200, unitPrice: 8, total: 1600, packName: "Carton", packFactor: 100 });
    expect(packTrace(packed!, packed!.unitPrice)).toEqual({ name: "Carton", count: 2, price: 800 });
    expect(unit).toMatchObject({ quantity: 3, packName: null, packFactor: null });
    expect(packTrace(unit!, unit!.unitPrice)).toBeNull();
  });

  it("ignore une trace incomplète ou absurde", () => {
    expect(packTrace({ quantity: 5 }, 10)).toBeNull();
    expect(packTrace({ quantity: 5, packName: "Carton", packFactor: 0 }, 10)).toBeNull();
    expect(packTrace({ quantity: 5, packName: "  ", packFactor: 5 }, 10)).toBeNull();
    expect(packTrace({ quantity: 5, packName: "Carton", packFactor: null }, 10)).toBeNull();
    expect(packTrace({ quantity: 250, packName: "Carton", packFactor: 100 }, 6)).toEqual({ name: "Carton", count: 2.5, price: 600 });
  });

  it("garde le carton d'un achat, direct ou reçu en deux temps, et ne liste que ces lignes", async () => {
    const db = device.db!;
    const supplierId = (await createSupplier(db, { name: "Fournisseur traces", createdBy: biz.admin.id }, biz.admin.permissions)).id;
    const items = [
      { variantId: screws, ...toBaseLine({ quantity: 3, unitCost: 600 }, 100), pack: carton },
      { variantId: cable, quantity: 4, unitCost: 200 },
    ];
    const buy = () => createPurchase(db, { userId: biz.admin.id, supplierId, items, paymentMethod: "cash", storeId: biz.storeId }, biz.admin.permissions);
    const direct = await buy();
    await updateSettings(db, { requirePurchaseReceipt: true }, biz.admin.permissions);
    const twoStep = await buy();
    const ordered = await listPurchaseItems(db, twoStep.id);
    await receivePurchase(
      db,
      { purchaseId: twoStep.id, userId: biz.admin.id, lines: ordered.map((i) => ({ purchaseItemId: i.id, receivedQuantity: i.quantity })) },
      biz.admin.permissions,
    );
    await updateSettings(db, { requirePurchaseReceipt: false }, biz.admin.permissions);

    const traced = await listPurchasePackLines(db, [twoStep.id, direct.id]);
    expect(traced.map((l) => [l.purchaseId, l.variantId])).toEqual([[direct.id, screws], [twoStep.id, screws]]);
    for (const line of traced) expect(packTrace(line, line.unitCost)).toEqual({ name: "Carton", count: 3, price: 600 });
    expect(await listPurchasePackLines(db, [direct.id])).toHaveLength(1);
    expect(await listPurchasePackLines(db, [])).toEqual([]);
  });
});


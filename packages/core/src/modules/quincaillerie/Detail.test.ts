import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCustomer } from "../../services/CustomersService";
import { createProduct, createVariant, updateVariantBarcode } from "../../services/ProductsService";
import { createPromotion } from "../../services/PromotionsService";
import { createPurchase } from "../../services/PurchasesService";
import { listPurchaseUnits } from "../../services/purchaseUnits";
import { createSale, listSaleItems, type SaleItemInput } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry, getStockLevels } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { savePackaging, setWholesalePrice } from "./QuincaillerieService";

// Conditionnements en boutique et en supermarché : lait à 600 la boîte, carton de 48 à 24 000 (500 la boîte).

let device: TestDevice;
let biz: SeededBusiness;
let milk: number;

const today = () => new Date().toISOString().slice(0, 10);
const stock = async (variantId: number) =>
  (await getStockLevels(device.db!, biz.storeId)).find((l) => l.variantId === variantId && l.locationId === biz.locations.surface)?.quantity ?? 0;

const sell = (items: SaleItemInput[], customerId?: number) =>
  createSale(
    device.db!,
    { userId: biz.cashier.id, customerId, saleMode: "pos", items, paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
    biz.cashier.permissions,
  );

const sector = (sectorType: string) => updateSettings(device.db!, { sectorType }, biz.admin.permissions);

beforeAll(async () => {
  device = await createDevice("detail");
  const db = device.db!;
  biz = await seedBusiness(db);
  await sector("supermarche");
  milk = (await createProduct(db, { name: "Lait", purchasePrice: 400, salePrice: 600, createdBy: biz.admin.id }, biz.admin.permissions)).defaultVariant.id;
  await savePackaging(db, { variantId: milk, name: "Carton", factor: 48, price: 24000, barcode: "CARTON-LAIT" }, biz.admin.permissions);
  await addManualStockEntry(db, { variantId: milk, locationId: biz.locations.surface, quantity: 2000, userId: biz.admin.id, note: "stock" }, biz.admin.permissions);
});

afterAll(() => releaseDevices());

describe("boutique et supermarché", () => {
  it.each(["supermarche", "boutique"])("%s : vend un carton sans approbation et sort 48 unités", async (activity) => {
    await sector(activity);
    const before = await stock(milk);
    const sale = await sell([{ variantId: milk, quantity: 48, unitPrice: 500, pack: { name: "Carton", factor: 48 } }]);
    expect(sale.total).toBe(24000);
    expect(await stock(milk)).toBe(before - 48);
    expect((await listSaleItems(device.db!, sale.id))[0]).toMatchObject({ packName: "Carton", packFactor: 48 });
  });

  it("propose le carton à l'achat et entre les unités au stock", async () => {
    await sector("boutique");
    const db = device.db!;
    const unit = (await listPurchaseUnits(db)).find((u) => u.variantId === milk)!;
    expect(unit).toMatchObject({ name: "Carton", factor: 48 });
    const supplierId = (await createSupplier(db, { name: "Grossiste", createdBy: biz.admin.id }, biz.admin.permissions)).id;
    await createPurchase(
      db,
      { userId: biz.admin.id, supplierId, storeId: biz.storeId, paymentMethod: "cash", items: [{ variantId: milk, quantity: 10 * unit.factor, unitCost: 400 }] },
      biz.admin.permissions,
    );
    const reserve = (await getStockLevels(db, biz.storeId)).find((l) => l.variantId === milk && l.locationId === biz.locations.reserve);
    expect(reserve?.quantity).toBe(480);
  });

  it("ignore la marque « professionnel », réservée à la quincaillerie", async () => {
    await sector("boutique");
    await setWholesalePrice(device.db!, { variantId: milk, minQuantity: 100, unitPrice: 480 }, biz.admin.permissions);
    const pro = (await createCustomer(device.db!, { fullName: "Maquis", isProfessional: true }, biz.admin.permissions)).id;
    await expect(sell([{ variantId: milk, quantity: 2, unitPrice: 480 }], pro)).rejects.toThrow();
  });

  it("applique une promotion à un carton même quand le prix de gros est plus bas que le carton", async () => {
    await sector("supermarche");
    const db = device.db!;
    await updateSettings(db, { enablePromotions: true }, biz.admin.permissions);
    const productId = (await db.query.productVariants.findMany()).find((v) => v.id === milk)!.productId;
    await createPromotion(db, { name: "Semaine du lait", scope: "product", discountPercent: 10, startDate: today(), endDate: today(), productIds: [productId] }, biz.admin.permissions);
    // 144 boîtes (seuil de gros dépassé) : la ligne reste au prix du carton (500), moins 10 %.
    const sale = await sell([{ variantId: milk, quantity: 144, unitPrice: 500, discount: 7200, pack: { name: "Carton", factor: 48 } }]);
    expect(sale.total).toBe(64800);
    // Une remise plus forte que la promotion reste refusée.
    await expect(sell([{ variantId: milk, quantity: 144, unitPrice: 500, discount: 14400 }])).rejects.toThrow();
    // Et un prix sous le prix autorisé aussi.
    await expect(sell([{ variantId: milk, quantity: 144, unitPrice: 420 }])).rejects.toThrow();
  });

  it("refuse qu'un produit reprenne le code-barres d'un carton", async () => {
    await sector("supermarche");
    const db = device.db!;
    const perms = biz.admin.permissions;
    const taken = "Ce code-barres est déjà utilisé.";
    await expect(updateVariantBarcode(db, milk, "CARTON-LAIT", perms)).rejects.toThrow(taken);
    await expect(createProduct(db, { name: "Jus", purchasePrice: 1, salePrice: 2, barcode: "CARTON-LAIT", createdBy: biz.admin.id }, perms)).rejects.toThrow(taken);
    const productId = (await db.query.productVariants.findMany()).find((v) => v.id === milk)!.productId;
    await expect(createVariant(db, { productId, attributes: {}, barcode: "CARTON-LAIT" }, perms)).rejects.toThrow(taken);
    // Un refus ne laisse pas de produit à moitié créé.
    expect((await db.query.products.findMany()).map((p) => p.name)).toEqual(["Lait"]);
    await updateVariantBarcode(db, milk, "UNITE-LAIT", perms);
  });
});

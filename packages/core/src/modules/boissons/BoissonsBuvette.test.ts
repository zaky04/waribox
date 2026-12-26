import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { getStockLevels, transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { ADMIN_APPROVAL_PIN, seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import "./BoissonsSaleExtension";
import { getContainerHolding, getEmptyContainerBalance, saveContainer, saveProfile } from "./BoissonsService";
import { addTabLine, cancelTab, cancelTabLine, getOpenTabQuantities, listOpenTabs, openTab, payTab } from "./BoissonsTabs";

// Deux sodas dans le même casier de 12 (consigne 2000) : « cola » 300 la bouteille (400 au frais), 3300 le casier ;
// « orange » 250 la bouteille, casier au prix des bouteilles (3000).
let device: TestDevice;
let biz: SeededBusiness;
let cola: number;
let orange: number;
let colaProduct: number;
let bottleId: number;
let crateId: number;
let customerId: number;
let sellerId: number;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const seller = () => ({ manage_sales: true, sell_on_credit: true });
const holding = async (containerId: number) => getContainerHolding(db(), customerId, containerId);
const empties = async (containerId: number) => getEmptyContainerBalance(db(), containerId, biz.storeId);
const surface = async (variantId: number) =>
  (await getStockLevels(db(), biz.storeId)).find((l) => l.variantId === variantId && l.locationId === biz.locations.surface)?.quantity ?? 0;

async function drink(name: string, price: number) {
  const p = await createProduct(db(), { name, purchasePrice: 150, salePrice: price, createdBy: biz.admin.id }, perms());
  const supplierId = (await createSupplier(db(), { name: `Brasserie ${name}`, createdBy: biz.admin.id }, perms())).id;
  await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId: p.defaultVariant.id, quantity: 500, unitCost: 150 }], paymentMethod: "card", storeId: biz.storeId }, perms());
  await transferStock(db(), { variantId: p.defaultVariant.id, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 500, userId: biz.admin.id }, perms());
  return { productId: p.product.id, variantId: p.defaultVariant.id };
}

/** Un casier panaché : 8 colas + 4 oranges, payé au prorata des prix casier (8×275 + 4×250 = 3200). */
const sellMixed = (parts = [{ variantId: cola, bottles: 8 }, { variantId: orange, bottles: 4 }], crates = 1, cratesReturned = 0) =>
  createSale(
    db(),
    {
      userId: biz.admin.id,
      saleMode: "pos",
      items: parts.map((p) => ({
        variantId: p.variantId,
        quantity: p.bottles,
        unitPrice: p.variantId === cola ? 275 : 250,
        pack: { name: "Casier panaché", factor: 12 },
      })),
      paymentMethod: "cash",
      surfaceLocationId: biz.locations.surface,
      storeId: biz.storeId,
      customerId,
      extensions: {
        boissons: {
          lines: parts.map((p) => ({ variantId: p.variantId, crates: 0, bottlesReturned: 0, cratesReturned: 0 })),
          mixed: [{ crates, cratesReturned, parts }],
        },
      },
    },
    // Un vendeur : aucun droit d'approuver une remise.
    seller(),
  );

beforeAll(async () => {
  device = await createDevice("boissons-buvette");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "boissons", approvalDiscountThreshold: 0 }, perms());
  const a = await drink("Cola", 300);
  const b = await drink("Orange", 250);
  cola = a.variantId;
  colaProduct = a.productId;
  orange = b.variantId;
  bottleId = (await saveContainer(db(), { name: "Bouteille 30 cl", kind: "bottle", depositAmount: 100 }, perms())).id;
  crateId = (await saveContainer(db(), { name: "Casier 12", kind: "crate", depositAmount: 2000 }, perms())).id;
  const profile = { bottleContainerId: bottleId, crateContainerId: crateId, bottlesPerCrate: 12 };
  await saveProfile(db(), { ...profile, productId: a.productId, cratePrice: 3300, coldPrice: 400 }, perms());
  await saveProfile(db(), { ...profile, productId: b.productId, cratePrice: 0 }, perms());
  customerId = (await createCustomer(db(), { fullName: "Awa", createdBy: biz.admin.id }, perms())).id;
  sellerId = biz.cashier.id;
});
afterAll(releaseDevices);

describe("casier panaché", () => {
  it("vendu au prix casier sans approbation ; un seul casier consigné, chaque bouteille consignée", async () => {
    const bottles = (await holding(bottleId)).quantity;
    const crates = (await holding(crateId)).quantity;
    const sale = await sellMixed();
    expect(sale.total).toBe(8 * 275 + 4 * 250);
    expect((await holding(bottleId)).quantity).toBe(bottles + 12);
    expect((await holding(crateId)).quantity).toBe(crates + 1);
  });

  it("refusé s'il ne fait pas des casiers entiers ; le prix casier n'est pas accordé à un demi-casier", async () => {
    await expect(sellMixed([{ variantId: cola, bottles: 8 }], 1)).rejects.toThrow();
    await expect(sellMixed([{ variantId: cola, bottles: 6 }, { variantId: orange, bottles: 4 }])).rejects.toThrow();
  });

  it("remboursé en entier : toutes les bouteilles et le casier sont rendus, rien de plus", async () => {
    const bottles = await holding(bottleId);
    const crates = await holding(crateId);
    const sale = await sellMixed();
    const items = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    // Une boisson après l'autre : le casier ne revient qu'avec la douzième bouteille.
    await createRefund(db(), { saleId: sale.id, items: [{ saleItemId: items[0]!.id, quantity: 8, restock: true }], reason: "retour", method: "cash", userId: biz.admin.id }, perms());
    expect((await holding(crateId)).quantity).toBe(crates.quantity + 1);
    await createRefund(db(), { saleId: sale.id, items: [{ saleItemId: items[1]!.id, quantity: 4, restock: true }], reason: "retour", method: "cash", userId: biz.admin.id }, perms());
    expect(await holding(crateId)).toEqual(crates);
    expect(await holding(bottleId)).toEqual(bottles);
  });
});

describe("prix frais", () => {
  const profileInput = () => ({ productId: colaProduct, bottleContainerId: bottleId, crateContainerId: crateId, bottlesPerCrate: 12, cratePrice: 3300 });

  it("refuse un prix frais sous le prix ambiant, et exige le droit sur les prix pour le changer", async () => {
    await expect(saveProfile(db(), { ...profileInput(), coldPrice: 200 }, perms())).rejects.toThrow("frais");
    await expect(saveProfile(db(), { ...profileInput(), coldPrice: 500 }, { manage_products: true })).rejects.toThrow();
  });

  it("une bouteille servie fraîche est encaissée au prix frais, ambiante au prix du produit", async () => {
    const tab = await openTab(db(), { storeId: biz.storeId, kind: "table", label: "Frais", userId: sellerId }, seller());
    await addTabLine(db(), { tabId: tab.id, variantId: cola, quantity: 1, cold: true, userId: sellerId }, seller());
    await addTabLine(db(), { tabId: tab.id, variantId: cola, quantity: 2, userId: sellerId }, seller());
    const sale = await payTab(db(), { tabId: tab.id, userId: sellerId, paymentMethod: "cash" }, seller());
    expect(sale.total).toBe(400 + 2 * 300);
    const items = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    expect(items.map((i) => [i.unitPrice, i.packName])).toEqual(expect.arrayContaining([[400, "Frais"], [300, null]]));
  });
});

describe("tables et ardoises", () => {
  it("rien ne sort avant l'encaissement ; les bouteilles bues restent en vides, les emportées sont consignées", async () => {
    const stock = await surface(cola);
    const before = await empties(bottleId);
    const held = (await holding(bottleId)).quantity;
    const tab = await openTab(db(), { storeId: biz.storeId, kind: "ardoise", customerId, userId: sellerId }, seller());
    await addTabLine(db(), { tabId: tab.id, variantId: cola, quantity: 5, userId: sellerId }, seller());
    expect(await surface(cola)).toBe(stock);
    expect((await getOpenTabQuantities(db(), biz.storeId)).get(cola)).toBe(5);
    await payTab(db(), { tabId: tab.id, userId: sellerId, paymentMethod: "cash", taken: [{ variantId: cola, bottles: 2 }] }, seller());
    expect(await surface(cola)).toBe(stock - 5);
    expect(await empties(bottleId)).toBe(before + 3);
    expect((await holding(bottleId)).quantity).toBe(held + 2);
    expect(await listOpenTabs(db(), biz.storeId)).toEqual([]);
  });

  it("une seule addition par table, et ce qui est servi ne peut pas être vendu au comptoir", async () => {
    const tab = await openTab(db(), { storeId: biz.storeId, kind: "table", label: "Terrasse", userId: sellerId }, seller());
    await expect(openTab(db(), { storeId: biz.storeId, kind: "table", label: "terrasse ", userId: sellerId }, seller())).rejects.toThrow();
    const stock = await surface(orange);
    await addTabLine(db(), { tabId: tab.id, variantId: orange, quantity: 3, userId: sellerId }, seller());
    await expect(addTabLine(db(), { tabId: tab.id, variantId: orange, quantity: stock, userId: sellerId }, seller())).rejects.toThrow();
    const sellOrange = (quantity: number) =>
      createSale(db(), { userId: biz.admin.id, saleMode: "pos", items: [{ variantId: orange, quantity, unitPrice: 250 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, customerId }, perms());
    await expect(sellOrange(stock - 2)).rejects.toThrow("Orange");
    expect(await surface(orange)).toBe(stock);
    await cancelTab(db(), { tabId: tab.id, reason: "erreur", userId: biz.admin.id }, perms());
  });

  it("annuler exige un motif et un responsable ; la ligne est gardée et journalisée", async () => {
    const tab = await openTab(db(), { storeId: biz.storeId, kind: "table", label: "Comptoir", userId: sellerId }, seller());
    const line = await addTabLine(db(), { tabId: tab.id, variantId: cola, quantity: 3, userId: sellerId }, seller());
    await expect(cancelTabLine(db(), { lineId: line.id, reason: "  ", userId: biz.admin.id }, perms())).rejects.toThrow();
    await expect(cancelTabLine(db(), { lineId: line.id, reason: "erreur", userId: sellerId }, seller())).rejects.toThrow();
    await expect(cancelTab(db(), { tabId: tab.id, reason: "erreur", userId: sellerId }, seller())).rejects.toThrow();
    // Avec le code d'un responsable, le serveur peut annuler.
    await cancelTabLine(db(), { lineId: line.id, quantity: 1, reason: "erreur", userId: sellerId, approval: { approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN } }, seller());
    expect((await listOpenTabs(db(), biz.storeId))[0]!.lines[0]!.quantity).toBe(2);
    await expect(cancelTab(db(), { tabId: tab.id, reason: "", userId: biz.admin.id }, perms())).rejects.toThrow();
    await cancelTab(db(), { tabId: tab.id, reason: "client parti", userId: biz.admin.id }, perms());
    expect(await listOpenTabs(db(), biz.storeId)).toEqual([]);
    const kept = await db().select().from(schema.boissonTabLines).where(eq(schema.boissonTabLines.tabId, tab.id));
    expect(kept.map((l) => [l.quantity, l.cancelReason])).toEqual(expect.arrayContaining([[2, "client parti"], [1, "erreur"]]));
    const logs = (await db().select().from(schema.auditLog)).map((l) => l.action);
    expect(logs).toContain("boisson_tab_line_cancel");
    expect(logs).toContain("boisson_tab_cancel");
  });
});

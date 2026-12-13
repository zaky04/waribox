import { schema } from "@gestion-boutique/database";
import { formatAmountPlain, t } from "@gestion-boutique/i18n";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { PermissionError } from "../../domain/permissions";
import { ApprovalRequiredError } from "../../services/ApprovalService";
import { getReceiptExtras } from "../../services/receiptExtensions";
import { setRelayDevice } from "../../domain/relayGuard";
import { gridLabel, sortSizes } from "../../domain/variantGrid";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createProduct } from "../../services/ProductsService";
import { createPromotion, deletePromotion } from "../../services/PromotionsService";
import { registerRefundExtension } from "../../services/saleExtensions";
import { createSale, type SaleItemInput } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry, getStockLevels, recordMovement } from "../../services/StockService";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { exchangeClothing, ExchangeIncompleteError, quoteClothingExchange } from "./HabillementExchange";
import { addClothingCells, createClothingArticle, listClothingArticles, type ClothingCellInput } from "./HabillementService";

let device: TestDevice;
let biz: SeededBusiness;

// Fait échouer la VRAIE vente d'un échange (pas son essai) : le stock disparaît pendant le remboursement.
let stealDuringRefund: number | null = null;
registerRefundExtension("test-vol", async (ctx) => {
  if (stealDuringRefund == null) return;
  await recordMovement(ctx.db, { variantId: stealDuringRefund, locationId: biz.locations.surface, quantityDelta: -100, movementType: "adjustment", userId: ctx.userId });
});

const db = () => device.db!;

const stock = async (variantId: number) =>
  (await getStockLevels(db(), biz.storeId)).find((l) => l.variantId === variantId && l.locationId === biz.locations.surface)?.quantity ?? 0;

const variantsOf = (productId: number) =>
  db().select().from(schema.productVariants).where(eq(schema.productVariants.productId, productId));

const cellsOf = async (productId: number) =>
  (await listClothingArticles(db(), biz.storeId)).find((a) => a.productId === productId)!.cells;

const variantId = async (productId: number, label: string) => (await cellsOf(productId)).find((c) => c.label === label)!.variantId;

const article = (name: string, salePrice: number, cells: ClothingCellInput[], extra: Partial<Parameters<typeof createClothingArticle>[1]> = {}) =>
  createClothingArticle(
    db(),
    { name, purchasePrice: 1000, salePrice, cells, locationId: biz.locations.surface, userId: biz.admin.id, ...extra },
    biz.admin.permissions,
  );

const sell = (items: SaleItemInput[], extra: Partial<Parameters<typeof createSale>[1]> = {}) =>
  createSale(
    db(),
    { userId: biz.admin.id, saleMode: "pos", items, paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, ...extra },
    biz.admin.permissions,
  );

const saleItem = async (saleId: number) => (await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId)))[0]!;
const counts = async () => ({
  sales: (await db().select().from(schema.sales)).length,
  refunds: (await db().select().from(schema.refunds)).length,
  payments: (await db().select().from(schema.payments)).length,
});

const exchange = async (
  saleId: number,
  newVariantId: number,
  extra: Partial<Parameters<typeof exchangeClothing>[1]> = {},
) =>
  exchangeClothing(
    db(),
    {
      saleId,
      returns: [{ saleItemId: (await saleItem(saleId)).id, quantity: 1, restock: true }],
      newItems: [{ variantId: newVariantId, quantity: 1 }],
      samePrice: true,
      reason: "trop petit",
      method: "cash",
      userId: biz.admin.id,
      storeId: biz.storeId,
      surfaceLocationId: biz.locations.surface,
      ...extra,
    },
    biz.admin.permissions,
  );

beforeAll(async () => {
  device = await createDevice("habillement");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "habillement", enablePromotions: true }, biz.admin.permissions);
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("noms et ordre des tailles", () => {
  it("nomme une case et ignore les autres attributs", () => {
    expect(gridLabel('{"taille":"M","couleur":"Rouge"}')).toBe("M / Rouge");
    expect(gridLabel('{"couleur":"Rouge"}')).toBe("Rouge");
    expect(gridLabel('{"presentation":"Plaquette"}')).toBe("");
    expect(gridLabel("{}")).toBe("");
    expect(gridLabel("pas du json")).toBe("");
  });

  it("range les tailles en lettres puis les pointures", () => {
    expect(sortSizes(["XL", "S", "XXL", "M"])).toEqual(["S", "M", "XL", "XXL"]);
    expect(sortSizes(["42", "38", "40,5", "40"])).toEqual(["38", "40", "40,5", "42"]);
    expect(sortSizes(["TU", "41", "XS"])).toEqual(["XS", "41", "TU"]);
  });
});

describe("article en grille", () => {
  it("crée une variante par case, avec son stock et son code-barres, sans variante orpheline", async () => {
    const product = await article(
      "Chemise",
      5000,
      [
        { size: "M", color: "Rouge", quantity: 3, barcode: "6111" },
        { size: "L", color: "Rouge", quantity: 0 },
        { size: "S", color: "Bleu", quantity: 2 },
      ],
      { generateBarcodes: true },
    );
    const variants = await variantsOf(product.id);
    expect(variants).toHaveLength(3);
    expect(new Set(variants.map((v) => v.barcode)).size).toBe(3);
    expect(variants.every((v) => v.barcode)).toBe(true);
    const listed = (await listClothingArticles(db(), biz.storeId)).find((a) => a.productId === product.id)!;
    expect(listed.sizes).toEqual(["S", "M", "L"]);
    expect(listed.colors).toEqual(["Rouge", "Bleu"]);
    expect(listed.totalQuantity).toBe(5);
    expect(await stock(await variantId(product.id, "M / Rouge"))).toBe(3);
    expect(await stock(await variantId(product.id, "L / Rouge"))).toBe(0);
  });

  it("est tout ou rien : un code-barres déjà pris n'enregistre ni article ni stock", async () => {
    const before = (await db().select().from(schema.products)).length;
    const movements = (await db().select().from(schema.stockMovements)).length;
    await expect(article("Doublon", 1000, [{ size: "M", quantity: 5 }, { size: "L", quantity: 5, barcode: "6111" }])).rejects.toThrow(
      t("habillement.errors.duplicateBarcode", { code: "6111" }),
    );
    expect((await db().select().from(schema.products)).length).toBe(before);
    expect((await db().select().from(schema.stockMovements)).length).toBe(movements);
  });

  it("refuse une case en double, une case sans taille ni couleur, une quantité fractionnaire", async () => {
    await expect(article("A", 1, [{ size: "m" }, { size: "M " }])).rejects.toThrow(t("habillement.errors.duplicateCell", { cell: "M" }));
    await expect(article("A", 1, [{}])).rejects.toThrow(t("habillement.errors.sizeOrColorRequired"));
    await expect(article("A", 1, [{ size: "M", quantity: 1.5 }])).rejects.toThrow(t("habillement.errors.quantityInvalid"));
    await expect(article("A", 1, [{ size: "M", barcode: "77" }, { size: "L", barcode: "77" }])).rejects.toThrow(t("habillement.errors.duplicateBarcode", { code: "77" }));
  });

  it("réservé au Maître et aux droits catalogue + stock", async () => {
    setRelayDevice(true);
    await expect(article("Relais", 1, [{ size: "M" }])).rejects.toThrow();
    setRelayDevice(false);
    // Droit catalogue seul (administrateur : aucune approbation n'entre en jeu) : pas de stock de départ.
    const noStock = { manage_products: true };
    await expect(
      createClothingArticle(db(), { name: "X", purchasePrice: 1, salePrice: 1, cells: [{ size: "M", quantity: 1 }], locationId: biz.locations.surface, userId: biz.admin.id }, noStock),
    ).rejects.toThrow(PermissionError);
    await expect(
      createClothingArticle(db(), { name: "X", purchasePrice: 1, salePrice: 1, cells: [{ size: "M" }], userId: biz.cashier.id }, biz.cashier.permissions),
    ).rejects.toThrow();
  });

  it("l'approbation porte sur la valeur totale, pas case par case", async () => {
    await updateSettings(db(), { approvalStockThreshold: 2500 }, biz.admin.permissions);
    const input = {
      name: "Jean",
      purchasePrice: 1000,
      salePrice: 2000,
      cells: [{ size: "40", quantity: 2 }, { size: "41", quantity: 2 }],
      locationId: biz.locations.surface,
      userId: biz.manager.id,
    };
    await expect(createClothingArticle(db(), input, biz.manager.permissions)).rejects.toThrow();
    expect((await db().select().from(schema.products).where(eq(schema.products.name, "Jean"))).length).toBe(0);
    await updateSettings(db(), { approvalStockThreshold: 0 }, biz.admin.permissions);
  });

  it("complète une grille : nouvelle couleur, stock ajouté, code changé", async () => {
    const product = await article("Pantalon", 8000, [{ size: "40", color: "Noir", quantity: 1, barcode: "P40" }]);
    await addClothingCells(
      db(),
      {
        productId: product.id,
        cells: [{ size: "40", color: "noir", quantity: 4, barcode: "P40B" }, { size: "40", color: "Beige", quantity: 2 }],
        locationId: biz.locations.surface,
        userId: biz.admin.id,
      },
      biz.admin.permissions,
    );
    const cells = await cellsOf(product.id);
    expect(cells.map((c) => [c.label, c.quantity, c.barcode])).toEqual([
      ["40 / Noir", 5, "P40B"],
      ["40 / Beige", 2, null],
    ]);
  });

  it("décline un produit vierge, mais pas un produit qui a déjà du stock", async () => {
    const make = (name: string) => createProduct(db(), { name, purchasePrice: 1, salePrice: 2, createdBy: biz.admin.id }, biz.admin.permissions);
    const empty = await make("Vierge");
    await addClothingCells(db(), { productId: empty.product.id, cells: [{ size: "M" }, { size: "L" }], userId: biz.admin.id }, biz.admin.permissions);
    const variants = await variantsOf(empty.product.id);
    expect(variants).toHaveLength(2);
    expect(variants.map((v) => v.id)).toContain(empty.defaultVariant.id);

    const stocked = await make("Déjà en stock");
    await addManualStockEntry(db(), { variantId: stocked.defaultVariant.id, locationId: biz.locations.surface, quantity: 1, note: "x", userId: biz.admin.id }, biz.admin.permissions);
    await expect(
      addClothingCells(db(), { productId: stocked.product.id, cells: [{ size: "M" }], userId: biz.admin.id }, biz.admin.permissions),
    ).rejects.toThrow(t("habillement.errors.cannotGrid"));
  });
});

describe("échange", () => {
  let shirt: number;
  let jacket: number;
  let m: number;
  let l: number;
  let coat: number;

  beforeAll(async () => {
    shirt = (await article("Polo", 5000, [{ size: "M", quantity: 20 }, { size: "L", quantity: 20 }])).id;
    jacket = (await article("Veste", 12000, [{ size: "M", quantity: 5 }])).id;
    m = await variantId(shirt, "M");
    l = await variantId(shirt, "L");
    coat = await variantId(jacket, "M");
  });

  it("taille contre taille : stock échangé, caisse inchangée, deux écritures", async () => {
    const session = await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, biz.admin.permissions);
    const sale = await sell([{ variantId: m, quantity: 1, unitPrice: 5000 }]);
    const cashBefore = await getExpectedCashAmount(db(), session);
    const before = await counts();
    const [stockM, stockL] = [await stock(m), await stock(l)];

    const result = await exchange(sale.id, l);

    expect(result.difference).toBe(0);
    expect(await stock(m)).toBe(stockM + 1);
    expect(await stock(l)).toBe(stockL - 1);
    expect(await getExpectedCashAmount(db(), session)).toBe(cashBefore);
    expect(await counts()).toEqual({ sales: before.sales + 1, refunds: before.refunds + 1, payments: before.payments + 2 });
    const [log] = await db().select().from(schema.auditLog).where(eq(schema.auditLog.action, "clothing_exchange"));
    expect(JSON.parse(log!.metadata!)).toEqual({ refundId: result.refund.id, originalSaleId: sale.id });
  });

  it("article plus cher : on encaisse la différence ; moins cher : on la rend", async () => {
    const sale = await sell([{ variantId: m, quantity: 1, unitPrice: 5000 }]);
    const up = await exchange(sale.id, coat);
    expect(up.difference).toBe(7000);
    const down = await exchange(up.sale.id, l);
    expect(down.difference).toBe(-7000);
  });

  it("vêtement abîmé : non remis en stock", async () => {
    const sale = await sell([{ variantId: m, quantity: 1, unitPrice: 5000 }]);
    const stockM = await stock(m);
    await exchange(sale.id, l, { returns: [{ saleItemId: (await saleItem(sale.id)).id, quantity: 1, restock: false }] });
    expect(await stock(m)).toBe(stockM);
  });

  it("même article payé en promotion : gardé au prix payé, sinon la différence est demandée", async () => {
    const promo = await createPromotion(db(), { name: "Soldes", scope: "product", discountPercent: 20, startDate: todayISO(), endDate: todayISO(), productIds: [shirt] }, biz.admin.permissions);
    const sale = await sell([{ variantId: m, quantity: 1, unitPrice: 5000, discount: 1000 }]);
    await deletePromotion(db(), promo.id, biz.admin.permissions);
    const request = {
      saleId: sale.id,
      returns: [{ saleItemId: (await saleItem(sale.id)).id, quantity: 1, restock: true }],
      newItems: [{ variantId: l, quantity: 1 }],
    };
    expect((await quoteClothingExchange(db(), { ...request, samePrice: false })).difference).toBe(1000);
    expect((await quoteClothingExchange(db(), { ...request, samePrice: true })).difference).toBe(0);
    // Un autre article ne profite pas de l'ancien prix.
    expect((await quoteClothingExchange(db(), { ...request, newItems: [{ variantId: coat, quantity: 1 }], samePrice: true })).difference).toBe(8000);
    // Deux articles repris pour un seul rendu : un seul au prix payé.
    expect((await quoteClothingExchange(db(), { ...request, newItems: [{ variantId: l, quantity: 2 }], samePrice: true })).newTotal).toBe(9000);
    // Même règle quand les deux sont sur deux lignes (deux tailles).
    expect((await quoteClothingExchange(db(), { ...request, newItems: [{ variantId: l, quantity: 1 }, { variantId: m, quantity: 1 }], samePrice: true })).newTotal).toBe(9000);
    const done = await exchange(sale.id, l);
    expect(done.difference).toBe(0);
    expect(done.sale.total).toBe(4000);
  });

  it("applique la promotion en cours au nouvel article", async () => {
    const sale = await sell([{ variantId: m, quantity: 1, unitPrice: 5000 }]);
    const promo = await createPromotion(db(), { name: "Flash", scope: "product", discountPercent: 10, startDate: todayISO(), endDate: todayISO(), productIds: [jacket] }, biz.admin.permissions);
    const result = await exchange(sale.id, coat);
    await deletePromotion(db(), promo.id, biz.admin.permissions);
    expect(result.sale.total).toBe(10800);
    expect(result.difference).toBe(5800);
  });

  it("nouvel article indisponible : rien n'est remboursé ni remis en stock", async () => {
    const sale = await sell([{ variantId: m, quantity: 1, unitPrice: 5000 }]);
    const before = await counts();
    const stockM = await stock(m);
    await expect(exchange(sale.id, l, { newItems: [{ variantId: l, quantity: 999 }] })).rejects.toThrow(
      t("coreErrors.sales.insufficientStock", { available: await stock(l) }),
    );
    expect(await counts()).toEqual(before);
    expect(await stock(m)).toBe(stockM);
  });

  it("vente à crédit : la dette diminue d'abord, seul le surplus est rendu", async () => {
    const sale = await sell([{ variantId: m, quantity: 1, unitPrice: 5000 }], { newCustomerName: "Awa", amountPaid: 2000 });
    const quote = await quoteClothingExchange(db(), {
      saleId: sale.id,
      returns: [{ saleItemId: (await saleItem(sale.id)).id, quantity: 1, restock: true }],
      newItems: [{ variantId: l, quantity: 1 }],
      samePrice: true,
    });
    expect(quote).toMatchObject({ returnValue: 5000, debtReduced: 3000, cashRefund: 2000, newTotal: 5000, difference: 3000 });
    const result = await exchange(sale.id, l);
    expect(result).toMatchObject({ cashRefunded: 2000, difference: 3000 });
    expect(result.sale.customerId).toBe(sale.customerId);
    const [credit] = await db().select().from(schema.customerCredits).where(eq(schema.customerCredits.saleId, sale.id));
    expect(credit!.remainingBalance).toBe(0);
  });

  it("refuse un article déjà rendu, un motif vide, un ticket d'une autre boutique, un appareil relié", async () => {
    const sale = await sell([{ variantId: m, quantity: 1, unitPrice: 5000 }]);
    await expect(exchange(sale.id, l, { reason: "  " })).rejects.toThrow(t("coreErrors.refunds.reasonRequired"));
    await expect(exchange(sale.id, l, { storeId: biz.storeId + 99 })).rejects.toThrow(t("habillement.errors.otherStore"));
    setRelayDevice(true);
    await expect(exchange(sale.id, l)).rejects.toThrow();
    setRelayDevice(false);
    await exchange(sale.id, l);
    await expect(exchange(sale.id, l)).rejects.toThrow(t("coreErrors.refunds.quantityExceeded", { remaining: 0, requested: 1 }));
  });

  it("vente de remplacement qui échoue après le retour : erreur explicite avec le montant déjà rendu", async () => {
    const sale = await sell([{ variantId: m, quantity: 1, unitPrice: 5000 }]);
    const before = await counts();
    stealDuringRefund = l;
    const failure = await exchange(sale.id, l).catch((err: unknown) => err);
    stealDuringRefund = null;
    expect(failure).toBeInstanceOf(ExchangeIncompleteError);
    expect((failure as ExchangeIncompleteError).cashRefunded).toBe(5000);
    expect(await counts()).toEqual({ sales: before.sales, refunds: before.refunds + 1, payments: before.payments + 1 });
  });
});

describe("prix par taille", () => {
  it("à la création puis en correction : la case a son prix, l'article garde le sien", async () => {
    const product = await article("Robe", 4000, [{ size: "M", color: "Rouge", quantity: 3 }, { size: "XXL", color: "Rouge", quantity: 3 }], { sizePrices: { XXL: 5000, M: 4000 } });
    const price = async (label: string) => (await cellsOf(product.id)).find((c) => c.label === label)!.price;
    expect([await price("M / Rouge"), await price("XXL / Rouge")]).toEqual([4000, 5000]);
    // Un prix égal à celui de l'article n'est pas figé sur la case.
    expect((await variantsOf(product.id)).filter((v) => v.priceOverride != null)).toHaveLength(1);
    expect((await listClothingArticles(db(), biz.storeId)).find((a) => a.productId === product.id)!.sizePrices).toEqual({ XXL: 5000 });

    // La vente au prix de la taille ne demande pas de responsable ; une nouvelle couleur de la même taille le reçoit.
    await addClothingCells(db(), { productId: product.id, cells: [{ size: "XXL", color: "Noir", quantity: 1 }], sizePrices: { XXL: 5500 }, locationId: biz.locations.surface, userId: biz.admin.id }, biz.admin.permissions);
    expect([await price("XXL / Rouge"), await price("XXL / Noir")]).toEqual([5500, 5500]);
    // Effacer le prix : retour à celui de l'article, sans case à envoyer.
    await addClothingCells(db(), { productId: product.id, cells: [], sizePrices: { XXL: null }, userId: biz.admin.id }, biz.admin.permissions);
    expect(await price("XXL / Rouge")).toBe(4000);
    expect((await variantsOf(product.id)).every((v) => v.priceOverride == null)).toBe(true);
  });

  it("changer un prix demande le droit sur les prix et, au-delà du seuil, un responsable", async () => {
    const product = await article("Veste", 9000, [{ size: "M" }]);
    const change = (price: number, permissions = biz.admin.permissions, userId = biz.admin.id) =>
      addClothingCells(db(), { productId: product.id, cells: [], sizePrices: { M: price }, userId }, permissions);
    const variantPrice = async () => (await cellsOf(product.id))[0]!.price;

    await expect(change(9500, { manage_products: true }, biz.cashier.id)).rejects.toThrow(PermissionError);
    await updateSettings(db(), { approvalPriceThreshold: 100 }, biz.admin.permissions);
    await expect(change(9500, { manage_products: true, edit_product_prices: true }, biz.cashier.id)).rejects.toThrow(ApprovalRequiredError);
    expect(await variantPrice()).toBe(9000);
    await updateSettings(db(), { approvalPriceThreshold: null }, biz.admin.permissions);
    await change(9500);
    expect(await variantPrice()).toBe(9500);
  });
});

describe("ticket d'un échange", () => {
  it("la vente de remplacement redit ce qui a été repris et la différence, aussi à la réimpression", async () => {
    const product = await article("Polo", 3000, [{ size: "S", quantity: 5 }, { size: "L", quantity: 5 }], { sizePrices: { L: 3500 } });
    const small = await variantId(product.id, "S");
    const large = await variantId(product.id, "L");
    const sale = await sell([{ variantId: small, quantity: 1, unitPrice: 3000 }]);
    expect((await getReceiptExtras(db(), sale.id)).notes).toEqual([]);
    const result = await exchange(sale.id, large, { samePrice: false });
    expect((await getReceiptExtras(db(), result.sale.id)).notes).toEqual([
      t("habillement.receipt.exchangeOf", { number: sale.number }),
      t("habillement.receipt.returnValue", { amount: formatAmountPlain(3000) }),
      t("habillement.receipt.paidMore", { amount: formatAmountPlain(500) }),
    ]);
  });
});

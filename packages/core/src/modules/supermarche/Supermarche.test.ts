import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setRelayDevice } from "../../domain/relayGuard";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSupplier } from "../../services/SuppliersService";
import { getActiveProductDiscounts } from "../../services/PromotionsService";
import { getStockLevels } from "../../services/StockService";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import {
  applyMarkdown,
  scaleCheckDigit,
  getMarkdownSuggestions,
  getReplenishmentPlan,
  isValidEan13,
  markdownPercentFor,
  parseScaleBarcode,
  removePlu,
  replenish,
  resolveScaleBarcode,
  setPlu,
  setShelfRule,
  listPlu,
} from "./SupermarcheService";

let device: TestDevice;
let biz: SeededBusiness;
let tomatoes: number; // vendu au kg
let milk: number;
let rice: number;
let cashierPerms: Record<string, boolean>;

const label = (plu: number, value: number) => {
  const first12 = `2${String(plu).padStart(5, "0")}${String(value).padStart(6, "0")}`;
  return first12 + scaleCheckDigit(first12);
};
const iso = (offset: number) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const qty = async (variantId: number, locationId: number) =>
  (await getStockLevels(device.db!, biz.storeId)).find((l) => l.variantId === variantId && l.locationId === locationId)?.quantity ?? 0;

beforeAll(async () => {
  device = await createDevice("supermarche");
  const db = device.db!;
  biz = await seedBusiness(db);
  cashierPerms = biz.cashier.permissions as Record<string, boolean>;
  const mk = async (name: string, salePrice: number, unit = "unite") =>
    (await createProduct(db, { name, purchasePrice: 100, salePrice, unit, createdBy: biz.admin.id }, biz.admin.permissions)).defaultVariant.id;
  tomatoes = await mk("Tomates", 1000, "kg");
  milk = await mk("Lait", 500);
  rice = await mk("Riz", 800);
  const supplierId = (await createSupplier(db, { name: "Grossiste", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await createPurchase(
    db,
    {
      userId: biz.admin.id,
      supplierId,
      items: [
        { variantId: milk, quantity: 20, unitCost: 300, expiryDate: iso(2) },
        { variantId: rice, quantity: 30, unitCost: 600 },
      ],
      paymentMethod: "cash",
      storeId: biz.storeId,
    },
    biz.admin.permissions,
  );
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("balance (PLU)", () => {
  it("vérifie le chiffre de contrôle et lit une étiquette", () => {
    const code = label(12, 1250);
    expect(isValidEan13(code)).toBe(true);
    expect(isValidEan13(code.slice(0, 12) + ((Number(code[12]) + 1) % 10))).toBe(false);
    expect(parseScaleBarcode(code)).toEqual({ plu: 12, value: 1250 });
    expect(parseScaleBarcode("3760020507350")).toBeNull(); // code-barres ordinaire
    expect(parseScaleBarcode(label(0, 100))).toBeNull();
  });

  it("transforme une étiquette en ligne de vente au poids, ou au montant", async () => {
    const db = device.db!;
    await setPlu(db, { variantId: tomatoes, plu: 12 }, biz.admin.permissions);
    const byWeight = await resolveScaleBarcode(db, label(12, 1250));
    expect(byWeight).toMatchObject({ variantId: tomatoes, quantity: 1.25, unitPrice: 1000, amount: 1250 });
    const byPrice = await resolveScaleBarcode(db, label(12, 500), "price");
    expect(byPrice).toMatchObject({ quantity: 0.5, amount: 500 });
    expect(await resolveScaleBarcode(db, label(99, 500))).toBeNull(); // PLU inconnu
  });

  it("refuse un PLU déjà pris ou hors plage, et un utilisateur sans droit ; remplace le PLU d'un même produit", async () => {
    const db = device.db!;
    await expect(setPlu(db, { variantId: milk, plu: 12 }, biz.admin.permissions)).rejects.toThrow();
    await expect(setPlu(db, { variantId: milk, plu: 100000 }, biz.admin.permissions)).rejects.toThrow();
    await expect(setPlu(db, { variantId: milk, plu: 5 }, {})).rejects.toThrow();
    await setPlu(db, { variantId: tomatoes, plu: 13 }, biz.admin.permissions);
    expect((await listPlu(db)).map((r) => r.plu)).toEqual([13]);
    await setPlu(db, { variantId: tomatoes, plu: 12 }, biz.admin.permissions);
  });

  it("réglage réservé au Maître", async () => {
    setRelayDevice(true);
    try {
      await expect(setPlu(device.db!, { variantId: milk, plu: 7 }, biz.admin.permissions)).rejects.toThrow();
      await expect(removePlu(device.db!, tomatoes, biz.admin.permissions)).rejects.toThrow();
    } finally {
      setRelayDevice(false);
    }
  });
});

describe("réassort du rayon", () => {
  it("propose de remonter de la réserve ce qui manque, plafonné par la réserve", async () => {
    const db = device.db!;
    await expect(setShelfRule(db, { variantId: rice, minQuantity: 10, targetQuantity: 10 }, biz.admin.permissions)).rejects.toThrow();
    await setShelfRule(db, { variantId: rice, minQuantity: 10, targetQuantity: 25 }, biz.admin.permissions);
    const [line] = await getReplenishmentPlan(db, biz.storeId);
    expect(line).toMatchObject({ variantId: rice, shelfQuantity: 0, reserveAvailable: 30, quantity: 25, short: false });
  });

  it("transfère, puis ne propose plus rien au-dessus du seuil ; signale une réserve insuffisante", async () => {
    const db = device.db!;
    const res = await replenish(db, { storeId: biz.storeId, userId: biz.admin.id }, biz.admin.permissions);
    expect(res.moved).toEqual([{ variantId: rice, quantity: 25 }]);
    expect(await qty(rice, biz.locations.surface)).toBe(25);
    expect(await qty(rice, biz.locations.reserve)).toBe(5);
    expect(await getReplenishmentPlan(db, biz.storeId)).toEqual([]);
    // Les ventes vident le rayon ; la réserve (5) ne suffit plus pour revenir à 25.
    await db.insert(schema.stockMovements).values({ variantId: rice, locationId: biz.locations.surface, quantityDelta: -20, movementType: "sale" });
    const [line] = await getReplenishmentPlan(db, biz.storeId);
    expect(line).toMatchObject({ shelfQuantity: 5, quantity: 5, short: true });
  });

  it("exige le droit de transfert", async () => {
    await expect(replenish(device.db!, { storeId: biz.storeId }, {})).rejects.toThrow();
  });
});

describe("démarque", () => {
  it("paliers de remise selon les jours restants", () => {
    expect(markdownPercentFor(0)).toBe(50);
    expect(markdownPercentFor(1)).toBe(50);
    expect(markdownPercentFor(3)).toBe(30);
    expect(markdownPercentFor(7)).toBe(15);
    expect(markdownPercentFor(8)).toBeNull();
  });

  it("suggère la démarque d'un produit dont tout le stock périme bientôt, puis crée la promotion jusqu'à la péremption", async () => {
    const db = device.db!;
    const [s] = await getMarkdownSuggestions(db, biz.storeId);
    expect(s).toMatchObject({ productName: "Lait", daysLeft: 2, expiringQuantity: 20, totalQuantity: 20, suggestedPercent: 30, canApply: true });
    await expect(applyMarkdown(db, { productId: s!.productId, storeId: biz.storeId }, {})).rejects.toThrow();
    const promo = await applyMarkdown(db, { productId: s!.productId, storeId: biz.storeId, userId: biz.admin.id }, biz.admin.permissions);
    expect(promo).toMatchObject({ scope: "product", discountPercent: 30, endDate: iso(2) });
    expect((await getActiveProductDiscounts(db)).get(s!.productId)?.discountPercent).toBe(30);
    const [again] = await getMarkdownSuggestions(db, biz.storeId);
    expect(again).toMatchObject({ alreadyMarkedDown: true, canApply: false });
    await expect(applyMarkdown(db, { productId: s!.productId, storeId: biz.storeId }, biz.admin.permissions)).rejects.toThrow();
  });

  it("refuse la démarque si des lots frais du même produit seraient bradés avec", async () => {
    const db = device.db!;
    const supplierId = (await createSupplier(db, { name: "Autre", createdBy: biz.admin.id }, biz.admin.permissions)).id;
    const yogurt = (await createProduct(db, { name: "Yaourt", purchasePrice: 100, salePrice: 300, unit: "unite", createdBy: biz.admin.id }, biz.admin.permissions)).defaultVariant.id;
    await createPurchase(
      db,
      {
        userId: biz.admin.id,
        supplierId,
        items: [
          { variantId: yogurt, quantity: 5, unitCost: 100, expiryDate: iso(1) },
          { variantId: yogurt, quantity: 50, unitCost: 100, expiryDate: iso(60) },
        ],
        paymentMethod: "cash",
        storeId: biz.storeId,
      },
      biz.admin.permissions,
    );
    const s = (await getMarkdownSuggestions(db, biz.storeId)).find((x) => x.productName === "Yaourt")!;
    expect(s).toMatchObject({ expiringQuantity: 5, totalQuantity: 55, canApply: false });
    await expect(applyMarkdown(db, { productId: s.productId, storeId: biz.storeId }, biz.admin.permissions)).rejects.toThrow();
  });
});

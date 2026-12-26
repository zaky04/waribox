import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import "../modules/supermarche";
import { listShelfLabelCandidates } from "../modules/supermarche/ShelfLabelsService";
import { createProduct } from "../services/ProductsService";
import { createPromotion, deletePromotion, getActivePromotionsWithProducts, updatePromotion } from "../services/PromotionsService";
import { createSale } from "../services/SalesService";
import { updateSettings } from "../services/SettingsService";
import { addManualStockEntry } from "../services/StockService";
import { createNetwork, type Network } from "../test/twoDevices";

// Une caisse reliée reçoit les promotions et les démarques : elle vend au même prix que le Maître.

let network: Network;
afterEach(() => network?.dispose());

const dates = { startDate: "2000-01-01", endDate: "2999-12-31" };

async function setup() {
  let variantId = 0;
  let productPromoId = 0;
  network = await createNetwork(async (db, biz) => {
    await updateSettings(db, { sectorType: "supermarche", enablePromotions: true }, biz.admin.permissions);
    const yogurt = await createProduct(db, { name: "Yaourt", purchasePrice: 500, salePrice: 1000, createdBy: biz.admin.id }, biz.admin.permissions);
    variantId = yogurt.defaultVariant.id;
    await addManualStockEntry(db, { variantId, locationId: biz.locations.surface, quantity: 10, userId: biz.admin.id, note: "stock" }, biz.admin.permissions);
    const markdown = await createPromotion(db, { name: "Démarque", scope: "product", discountPercent: 30, productIds: [yogurt.product.id], ...dates }, biz.admin.permissions);
    productPromoId = markdown.id;
    await db.insert(schema.supermarketMarkdowns).values({ productId: yogurt.product.id, promotionId: markdown.id, percent: 30, expiryDate: dates.endDate });
    await createPromotion(db, { name: "Fête", scope: "invoice", discountPercent: 10, ...dates }, biz.admin.permissions);
  });
  const relay = await network.addRelay("caisse");
  return { relay, variantId, productPromoId };
}

describe("promotions sur un appareil relié", () => {
  it("vend au prix de la promotion et le Maître accepte la vente", async () => {
    const { relay, variantId } = await setup();
    const { biz } = network;

    const promos = await network.read(relay, (db) => getActivePromotionsWithProducts(db));
    expect(promos.map((p) => [p.name, p.scope, p.discountPercent])).toEqual(
      expect.arrayContaining([["Démarque", "product", 30], ["Fête", "invoice", 10]]),
    );
    expect(await network.read(relay, (db) => listShelfLabelCandidates(db))).toMatchObject([{ markdown: { percent: 30, markdownPrice: 700 } }]);

    // Comme à la caisse : 30 % sur la ligne, puis 10 % sur la facture. Un caissier ne peut remiser que ce que les promotions couvrent.
    await network.on(relay, (db) =>
      createSale(
        db,
        {
          userId: biz.cashier.id,
          saleMode: "pos",
          items: [{ variantId, quantity: 2, unitPrice: 1000, discount: 600 }],
          discount: 140,
          paymentMethod: "cash",
          surfaceLocationId: biz.locations.surface,
          storeId: biz.storeId,
        },
        biz.cashier.permissions,
      ),
    );
    expect(await network.rejected(relay)).toEqual([]);
    const sold = await network.read(network.master, (db) => db.select().from(schema.sales));
    expect(sold).toMatchObject([{ total: 1260 }]);
  });

  it("suit une promotion suspendue puis supprimée sur le Maître", async () => {
    const { relay, productPromoId } = await setup();
    const { biz, master } = network;

    await network.on(master, (db) => updatePromotion(db, productPromoId, { isActive: false }, biz.admin.permissions));
    await network.refresh(relay);
    expect(await network.read(relay, (db) => getActivePromotionsWithProducts(db))).toMatchObject([{ name: "Fête" }]);

    // La suppression retire aussi ses produits : l'appareil relié les a encore au moment où elle arrive.
    await network.on(master, (db) => deletePromotion(db, productPromoId, biz.admin.permissions));
    await network.refresh(relay);
    expect(await network.read(relay, (db) => db.select().from(schema.promotions).where(eq(schema.promotions.id, productPromoId)))).toEqual([]);
    expect(await network.read(relay, (db) => db.select().from(schema.promotionProducts))).toEqual([]);
  });
});

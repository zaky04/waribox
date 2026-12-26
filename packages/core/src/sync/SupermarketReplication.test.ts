import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import "../modules/supermarche";
import { resolveScaleBarcode, scaleCheckDigit, setPlu, setShelfRule, listShelfRules } from "../modules/supermarche/SupermarcheService";
import { createProduct } from "../services/ProductsService";
import { createSale } from "../services/SalesService";
import { updateSettings } from "../services/SettingsService";
import { addManualStockEntry } from "../services/StockService";
import { createNetwork, type Network } from "../test/twoDevices";

// Une caisse reliée lit les étiquettes de la balance (supermarché et boucherie) et vend au poids.

let network: Network;
afterEach(() => network?.dispose());

const label = (plu: number, grams: number) => {
  const first = `2${String(plu).padStart(5, "0")}${String(grams).padStart(6, "0")}`;
  return first + scaleCheckDigit(first);
};

async function setup(sectorType: string) {
  let variantId = 0;
  let otherId = 0;
  network = await createNetwork(async (db, biz) => {
    await updateSettings(db, { sectorType }, biz.admin.permissions);
    const beef = await createProduct(db, { name: "Bœuf", unit: "kg", purchasePrice: 2000, salePrice: 4000, createdBy: biz.admin.id }, biz.admin.permissions);
    const fish = await createProduct(db, { name: "Poisson", unit: "kg", purchasePrice: 1000, salePrice: 2000, createdBy: biz.admin.id }, biz.admin.permissions);
    variantId = beef.defaultVariant.id;
    otherId = fish.defaultVariant.id;
    for (const id of [variantId, otherId]) {
      await addManualStockEntry(db, { variantId: id, locationId: biz.locations.surface, quantity: 10, userId: biz.admin.id, note: "stock" }, biz.admin.permissions);
    }
    await setPlu(db, { variantId, plu: 11 }, biz.admin.permissions);
    await setPlu(db, { variantId: otherId, plu: 22 }, biz.admin.permissions);
    await setShelfRule(db, { variantId, minQuantity: 2, targetQuantity: 8 }, biz.admin.permissions);
  });
  const relay = await network.addRelay("caisse");
  return { relay, variantId, otherId };
}

describe.each(["supermarche", "boucherie"])("balance sur un appareil relié (%s)", (sectorType) => {
  it("lit l'étiquette et le Maître accepte la vente au poids", async () => {
    const { relay, variantId } = await setup(sectorType);
    const { biz } = network;

    const line = await network.on(relay, (db) => resolveScaleBarcode(db, label(11, 452)));
    expect(line).toMatchObject({ variantId, quantity: 0.452, unitPrice: 4000, amount: 1808 });

    await network.on(relay, (db) =>
      createSale(
        db,
        {
          userId: biz.admin.id,
          saleMode: "pos",
          items: [{ variantId: line!.variantId, quantity: line!.quantity, unitPrice: line!.unitPrice }],
          paymentMethod: "cash",
          surfaceLocationId: biz.locations.surface,
          storeId: biz.storeId,
        },
        biz.admin.permissions,
      ),
    );
    expect(await network.rejected(relay)).toEqual([]);
    const sold = await network.read(network.master, (db) => db.select().from(schema.saleItems).where(eq(schema.saleItems.variantId, variantId)));
    expect(sold).toMatchObject([{ quantity: 0.452, total: 1808 }]);
  });
});

describe("réglages tenus par le Maître", () => {
  it("les seuils de rayon arrivent, et un échange de codes PLU aussi", async () => {
    const { relay, variantId, otherId } = await setup("supermarche");
    const { biz, master } = network;
    expect(await network.read(relay, (db) => listShelfRules(db))).toMatchObject([{ variantId, minQuantity: 2, targetQuantity: 8 }]);

    // Deux codes échangés sur le Maître : l'appareil relié suit sans heurter l'unicité.
    await network.on(master, async (db) => {
      await setPlu(db, { variantId, plu: 99 }, biz.admin.permissions);
      await setPlu(db, { variantId: otherId, plu: 11 }, biz.admin.permissions);
      await setPlu(db, { variantId, plu: 22 }, biz.admin.permissions);
    });
    await network.refresh(relay);
    expect(await network.read(relay, (db) => resolveScaleBarcode(db, label(11, 1000)))).toMatchObject({ variantId: otherId });
    expect(await network.read(relay, (db) => resolveScaleBarcode(db, label(22, 1000)))).toMatchObject({ variantId });
  });
});

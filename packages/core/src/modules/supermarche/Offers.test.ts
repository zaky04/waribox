import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import "../../modules/supermarche";
import { offerValue, returnedLineValue } from "../../domain/quantityOffer";
import { createProduct } from "../../services/ProductsService";
import { createRefund } from "../../services/RefundsService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry } from "../../services/StockService";
import { createNetwork, type Network } from "../../test/twoDevices";
import { setQuantityOffer } from "./OffersService";

let network: Network;
afterEach(() => network?.dispose());

async function setup(offer: { payQuantity?: number; groupPrice?: number; endDate?: string } = { payQuantity: 2 }, sectorType = "supermarche") {
  let variantId = 0;
  network = await createNetwork(async (db, biz) => {
    await updateSettings(db, { sectorType }, biz.admin.permissions);
    const soap = await createProduct(db, { name: "Savon", purchasePrice: 200, salePrice: 500, createdBy: biz.admin.id }, biz.admin.permissions);
    variantId = soap.defaultVariant.id;
    await addManualStockEntry(db, { variantId, locationId: biz.locations.surface, quantity: 50, userId: biz.admin.id, note: "stock" }, biz.admin.permissions);
    await setQuantityOffer(db, { variantId, groupQuantity: 3, ...offer }, biz.admin.permissions);
  });
  return { variantId, biz: network.biz, master: network.master };
}

// Le caissier : aucune dérogation, la remise doit être celle de l'offre.
const sale = (variantId: number, quantity: number, discount: number, biz: Network["biz"], userId = biz.cashier.id) => ({
  userId,
  saleMode: "pos" as const,
  items: [{ variantId, quantity, unitPrice: 500, discount }],
  paymentMethod: "cash" as const,
  surfaceLocationId: biz.locations.surface,
  storeId: biz.storeId,
});

describe("calcul de l'offre", () => {
  it("lots complets, reste à l'unité, jamais plus cher qu'un lot de plus", () => {
    const threeForTwo = { quantity: 3, price: 1000 };
    expect([1, 2, 3, 4, 6, 7].map((q) => offerValue(q, 500, threeForTwo))).toEqual([500, 1000, 1000, 1500, 2000, 2500]);
    expect(offerValue(2, 500, { quantity: 3, price: 600 })).toBe(600);
  });

  it("au remboursement, on rend ce qui a été payé moins le prix de ce qui est gardé", () => {
    const line = { quantity: 3, unitPrice: 500, total: 1000, offerQuantity: 3, offerPrice: 1000 };
    expect([1, 2, 3].map((n) => returnedLineValue(line, n))).toEqual([0, 500, 1000]);
  });
});

describe("offre par quantité à la vente", () => {
  it("le caissier vend 3 pour 2 sans approbation, et pas plus de remise que l'offre", async () => {
    const { variantId, biz, master } = await setup();
    await expect(network.on(master, (db) => createSale(db, sale(variantId, 3, 700, biz), biz.cashier.permissions))).rejects.toThrow();
    await expect(network.on(master, (db) => createSale(db, sale(variantId, 2, 500, biz), biz.cashier.permissions))).rejects.toThrow();
    const done = await network.on(master, (db) => createSale(db, sale(variantId, 3, 500, biz), biz.cashier.permissions));
    expect(done.total).toBe(1000);
    const items = await network.read(master, (db) => db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, done.id)));
    expect(items).toMatchObject([{ total: 1000, offerQuantity: 3, offerPrice: 1000 }]);
  });

  it("une offre terminée ou d'une autre activité n'autorise rien", async () => {
    const past = await setup({ payQuantity: 2, endDate: "2000-01-01" });
    await expect(network.on(past.master, (db) => createSale(db, sale(past.variantId, 3, 500, past.biz), past.biz.cashier.permissions))).rejects.toThrow();
    network.dispose();
    const other = await setup({ payQuantity: 2 }, "boutique");
    await expect(network.on(other.master, (db) => createSale(db, sale(other.variantId, 3, 500, other.biz), other.biz.cashier.permissions))).rejects.toThrow();
  });

  it("rembourser : rien pour le premier article, puis le prix réellement payé", async () => {
    const { variantId, biz, master } = await setup();
    const done = await network.on(master, (db) => createSale(db, sale(variantId, 3, 500, biz), biz.cashier.permissions));
    const item = (await network.read(master, (db) => db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, done.id))))[0]!;
    const refund = (quantity: number) =>
      network.on(master, (db) =>
        createRefund(db, { saleId: done.id, items: [{ saleItemId: item.id, quantity, restock: true }], reason: "retour", method: "cash", userId: biz.admin.id }, biz.admin.permissions),
      );
    expect((await refund(1)).total).toBe(0);
    expect((await refund(1)).total).toBe(500);
    expect((await refund(1)).total).toBe(500);
  });

  it("« 3 pour un prix » depuis une caisse reliée : le Maître accepte et garde les termes, le remboursement aussi", async () => {
    const { variantId, biz, master } = await setup({ groupPrice: 1200 });
    const relay = await network.addRelay("caisse");
    const done = await network.on(relay, (db) => createSale(db, sale(variantId, 4, 300, biz, biz.admin.id), biz.admin.permissions));
    expect(done.total).toBe(1700);
    expect(await network.rejected(relay)).toEqual([]);
    const items = await network.read(master, (db) => db.select().from(schema.saleItems));
    expect(items).toMatchObject([{ total: 1700, offerQuantity: 3, offerPrice: 1200 }]);

    const item = (await network.read(relay, (db) => db.select().from(schema.saleItems)))[0]!;
    await network.on(relay, (db) =>
      createRefund(db, { saleId: done.id, items: [{ saleItemId: item.id, quantity: 2, restock: true }], reason: "retour", method: "cash", userId: biz.admin.id }, biz.admin.permissions),
    );
    expect(await network.rejected(relay)).toEqual([]);
    expect(await network.read(master, (db) => db.select().from(schema.refunds))).toMatchObject([{ total: 700 }]);
  });
});

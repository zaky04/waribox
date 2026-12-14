import { schema } from "@gestion-boutique/database";
import { afterEach, describe, expect, it } from "vitest";
import { seedBusiness } from "../test/seed";
import { createDevice, releaseDevices } from "../test/testDb";
import { createProduct } from "./ProductsService";
import { addManualStockEntry, breakDownPack, createBatch, getStockLevels, recordMovement, recordStockLoss, transferStock, writeOffExpiredBatches } from "./StockService";

// Double envoi (double clic, deux onglets) : le stock ne doit sortir qu'une fois, jamais passer sous zéro.
afterEach(() => releaseDevices());

async function setup() {
  const db = (await createDevice("double-submit")).db!;
  const s = await seedBusiness(db);
  const perms = s.admin.permissions;
  const product = await createProduct(db, { name: "P", salePrice: 1000, purchasePrice: 500 }, perms);
  const variantId = product.defaultVariant.id;
  const quantityAt = async (variant: number, location: number) =>
    (await getStockLevels(db)).find((l) => l.variantId === variant && l.locationId === location)?.quantity ?? 0;
  const enter = (locationId: number, quantity: number) => addManualStockEntry(db, { variantId, locationId, quantity, note: "départ", userId: s.admin.id }, perms);
  return { db, s, perms, product, variantId, quantityAt, enter };
}

const settled = async (calls: Promise<unknown>[]) => (await Promise.allSettled(calls)).map((r) => r.status).sort();

describe("double envoi d'une sortie de stock", () => {
  it("transfert : un seul passe", async () => {
    const { db, s, perms, variantId, quantityAt, enter } = await setup();
    await enter(s.locations.reserve, 5);
    const transfer = () => transferStock(db, { variantId, fromLocationId: s.locations.reserve, toLocationId: s.locations.surface, quantity: 5, userId: s.admin.id }, perms);
    expect(await settled([transfer(), transfer()])).toEqual(["fulfilled", "rejected"]);
    expect(await quantityAt(variantId, s.locations.reserve)).toBe(0);
    expect(await quantityAt(variantId, s.locations.surface)).toBe(5);
  });

  it("perte : une seule est enregistrée", async () => {
    const { db, s, perms, variantId, quantityAt, enter } = await setup();
    await enter(s.locations.surface, 5);
    const lose = () => recordStockLoss(db, { variantId, locationId: s.locations.surface, quantity: 5, reason: "damaged", userId: s.admin.id }, perms);
    expect(await settled([lose(), lose()])).toEqual(["fulfilled", "rejected"]);
    expect(await quantityAt(variantId, s.locations.surface)).toBe(0);
  });

  it("rebut des périmés : les lots ne sortent qu'une fois", async () => {
    const { db, s, perms, variantId, quantityAt } = await setup();
    const batch = await createBatch(db, { variantId, locationId: s.locations.surface, quantity: 3, expiryDate: "2020-01-01" });
    await recordMovement(db, { variantId, locationId: s.locations.surface, quantityDelta: 3, movementType: "adjustment", batchId: batch.id });
    const writeOff = () => writeOffExpiredBatches(db, { userId: s.admin.id }, perms);
    expect(await settled([writeOff(), writeOff()])).toEqual(["fulfilled", "rejected"]);
    expect(await quantityAt(variantId, s.locations.surface)).toBe(0);
  });

  it("ouverture d'une boîte : une seule fois", async () => {
    const { db, s, perms, product, variantId, quantityAt, enter } = await setup();
    const child = await db
      .insert(schema.productVariants)
      .values({ productId: product.product.id, sku: "detail", parentVariantId: variantId, unitsPerParent: 10 })
      .returning()
      .get();
    await enter(s.locations.surface, 1);
    const open = () => breakDownPack(db, { parentVariantId: variantId, childVariantId: child.id, locationId: s.locations.surface, quantity: 1, userId: s.admin.id }, perms);
    expect(await settled([open(), open()])).toEqual(["fulfilled", "rejected"]);
    expect(await quantityAt(variantId, s.locations.surface)).toBe(0);
    expect(await quantityAt(child.id, s.locations.surface)).toBe(10);
  });
});

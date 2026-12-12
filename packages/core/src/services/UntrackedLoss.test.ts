import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { createProduct } from "./ProductsService";
import {
  addManualStockEntry,
  getLotTrace,
  getSellableQuantity,
  listExpiredBatches,
  listExpiringBatches,
  recordStockLoss,
  writeOffExpiredBatches,
} from "./StockService";

// Une perte saisie sans lot (invendus, casse…) a bien sorti la marchandise : les lots
// ne doivent plus la compter, et le retrait des périmés ne doit pas la sortir deux fois.

let device: TestDevice;
let biz: SeededBusiness;
const perms = () => biz.admin.permissions;
const past = "2000-01-01";
const soon = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  device = await createDevice("untracked-loss");
  biz = await seedBusiness(device.db!);
});
afterAll(releaseDevices);

async function stocked(name: string, lots: { quantity: number; expiryDate: string; lotNumber: string }[]) {
  const made = await createProduct(device.db!, { name, purchasePrice: 10, salePrice: 100, taxRate: 0, createdBy: biz.admin.id }, perms());
  const variantId = made.defaultVariant.id;
  for (const lot of lots) {
    await addManualStockEntry(device.db!, { variantId, locationId: biz.locations.surface, ...lot, note: "inventaire", userId: biz.admin.id }, perms());
  }
  return variantId;
}
const lose = (variantId: number, quantity: number) =>
  recordStockLoss(device.db!, { variantId, locationId: biz.locations.surface, quantity, reason: "unsold", userId: biz.admin.id }, perms());
const remainders = async (variantId: number) =>
  (await listExpiringBatches(device.db!, 30)).filter((e) => e.variant.id === variantId).map((e) => [e.batch.lotNumber, e.remaining]);

describe("pertes saisies sans lot", () => {
  it("retire la perte du lot qui périme le premier et ne la rebute pas une seconde fois", async () => {
    const db = device.db!;
    const bread = await stocked("Pain", [
      { quantity: 40, expiryDate: past, lotNumber: "HIER" },
      { quantity: 25, expiryDate: soon, lotNumber: "DEMAIN" },
    ]);
    await lose(bread, 30);

    expect(await remainders(bread)).toEqual([
      ["HIER", 10],
      ["DEMAIN", 25],
    ]);
    expect((await listExpiredBatches(db)).filter((e) => e.variant.id === bread).map((e) => e.remaining)).toEqual([10]);
    expect((await getSellableQuantity(db, bread, biz.locations.surface)).sellable).toBe(25);
    expect((await getLotTrace(db, "HIER")).batches.map((b) => b.remaining)).toEqual([10]);

    await writeOffExpiredBatches(db, { userId: biz.admin.id }, perms());
    expect((await getSellableQuantity(db, bread, biz.locations.surface)).total).toBe(25);
    expect(await remainders(bread)).toEqual([["DEMAIN", 25]]);
  });

  it("fait disparaître le lot quand tout est perdu, et déborde sur le suivant", async () => {
    const all = await stocked("Croissant", [{ quantity: 30, expiryDate: past, lotNumber: "C1" }]);
    await lose(all, 30);
    expect(await remainders(all)).toEqual([]);

    const spill = await stocked("Brioche", [
      { quantity: 5, expiryDate: past, lotNumber: "B1" },
      { quantity: 8, expiryDate: soon, lotNumber: "B2" },
    ]);
    await lose(spill, 7);
    expect(await remainders(spill)).toEqual([["B2", 6]]);
  });
});

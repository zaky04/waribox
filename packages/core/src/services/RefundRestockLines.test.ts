import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { createProduct } from "./ProductsService";
import { createRefund } from "./RefundsService";
import { createSale } from "./SalesService";
import { addManualStockEntry } from "./StockService";

// Une vente avec deux lignes du même article (ex. un casier + des bouteilles, un carton + des pièces).
let device: TestDevice;
let biz: SeededBusiness;

beforeAll(async () => {
  device = await createDevice("refund-restock-lines");
  biz = await seedBusiness(device.db!);
});
afterAll(releaseDevices);

const surface = async (variantId: number) =>
  (await device.db!.select().from(schema.stockMovements).all())
    .filter((m) => m.variantId === variantId && m.locationId === biz.locations.surface)
    .reduce((n, m) => n + m.quantityDelta, 0);

async function setup(name: string, lots: number[]) {
  const p = await createProduct(device.db!, { name, purchasePrice: 100, salePrice: 200, createdBy: biz.admin.id }, biz.admin.permissions);
  const variantId = p.defaultVariant.id;
  for (const [i, quantity] of lots.entries()) {
    await addManualStockEntry(device.db!, { variantId, locationId: biz.locations.surface, quantity, lotNumber: `L${i}`, expiryDate: `2030-0${i + 1}-01`, note: "essai", userId: biz.admin.id }, biz.admin.permissions);
  }
  const sale = await createSale(
    device.db!,
    { userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: 12, unitPrice: 200 }, { variantId, quantity: 2, unitPrice: 200 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
    biz.admin.permissions,
  );
  const items = (await device.db!.select().from(schema.saleItems).all()).filter((i) => i.saleId === sale.id);
  const refund = (lines: [number, number][]) =>
    createRefund(device.db!, { saleId: sale.id, userId: biz.admin.id, reason: "retour", method: "cash", items: lines.map(([index, quantity]) => ({ saleItemId: items[index]!.id, quantity, restock: true })) }, biz.admin.permissions);
  return { variantId, refund };
}

const perLot = async (variantId: number) => {
  const movements = (await device.db!.select().from(schema.stockMovements).all()).filter((m) => m.variantId === variantId && m.batchId != null);
  const out = new Map<number, number>();
  for (const m of movements) out.set(m.batchId!, (out.get(m.batchId!) ?? 0) + m.quantityDelta);
  return [...out.values()];
};

describe("remise en stock d'une vente à deux lignes du même article", () => {
  it("tout remboursé d'un coup : le stock revient à l'identique, une seule fois", async () => {
    const { variantId, refund } = await setup("Soda", [50]);
    await refund([[0, 12], [1, 2]]);
    expect(await surface(variantId)).toBe(50);
    expect(await perLot(variantId)).toEqual([50]);
  });

  it("remboursements successifs, chaque lot retrouve ce qui en est sorti", async () => {
    const { variantId, refund } = await setup("Jus", [5, 20]);
    await refund([[1, 2]]);
    expect(await surface(variantId)).toBe(13);
    await refund([[0, 7]]);
    await refund([[0, 5]]);
    expect(await surface(variantId)).toBe(25);
    expect(await perLot(variantId)).toEqual([5, 20]);
  });
});

import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getStockLosses } from "../../services/LossesService";
import { getStockLevels } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { todayISO } from "../../domain/expiry";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { cancelCutting, cutPiece, getPieceYield, listCuttings } from "./ButcherService";

// Un animal sur pied, acheté à la tête, devient carcasse et abats, puis la carcasse se découpe.

let device: TestDevice;
let biz: SeededBusiness;
let sheep: number;
let carcass: number;
let offal: number;
let leg: number;
const db = () => device.db!;
const perms = () => biz.admin.permissions;
const mk = async (name: string, salePrice: number, unit = "kg") =>
  (await createProduct(db(), { name, purchasePrice: 0, salePrice, unit, createdBy: biz.admin.id }, perms())).defaultVariant.id;
const stockOf = async (variantId: number, locationId: number) =>
  (await getStockLevels(db(), biz.storeId)).find((l) => l.variantId === variantId && l.locationId === locationId)?.quantity ?? 0;
const slaughter = (heads: number, outputs: Parameters<typeof cutPiece>[1]["outputs"], liveWeight: number | null = 90) =>
  cutPiece(db(), { sourceVariantId: sheep, storeId: biz.storeId, inputWeight: heads, outputs, userId: biz.admin.id, slaughter: { liveWeight } }, perms());

beforeAll(async () => {
  device = await createDevice("abattage");
  biz = await seedBusiness(db());
  sheep = await mk("Mouton sur pied", 0, "unite");
  carcass = await mk("Carcasse de mouton", 0);
  offal = await mk("Abats", 1500);
  leg = await mk("Gigot", 5000);
  const supplier = (await createSupplier(db(), { name: "Éleveur", createdBy: biz.admin.id }, perms())).id;
  await createPurchase(db(), { userId: biz.admin.id, supplierId: supplier, items: [{ variantId: sheep, quantity: 5, unitCost: 60000 }], paymentMethod: "cash", storeId: biz.storeId }, perms());
});
afterAll(releaseDevices);

describe("abattage", () => {
  it("refuse des têtes non entières, un produit hors kg ou plus lourd que le vif", async () => {
    await expect(slaughter(1.5, [{ variantId: carcass, weight: 20 }])).rejects.toThrow();
    await expect(slaughter(1, [{ variantId: carcass, weight: 95 }])).rejects.toThrow();
    const head = await mk("Tête", 3000, "unite");
    await expect(slaughter(1, [{ variantId: head, weight: 1 }])).rejects.toThrow();
    expect(await stockOf(sheep, biz.locations.reserve)).toBe(5);
  });

  it("passe tout le coût sur la carcasse et les abats, au poids, sans perte ni approbation", async () => {
    const done = await slaughter(2, [
      { variantId: carcass, weight: 40 },
      { variantId: offal, weight: 10, to: "surface_vente" },
    ]);
    expect(done).toMatchObject({ kind: "slaughter", liveWeight: 90, inputWeight: 2, lossWeight: 0, inputCost: 120000 });
    expect(await stockOf(sheep, biz.locations.reserve)).toBe(3);
    expect(await stockOf(carcass, biz.locations.reserve)).toBe(40);
    expect(await stockOf(offal, biz.locations.surface)).toBe(10);
    const batches = await db().select().from(schema.stockBatches).where(eq(schema.stockBatches.variantId, carcass));
    expect(batches[0]!.unitCost).toBe(2400); // 120 000 ÷ 50 kg : la carcasse sans prix porte son coût
    expect((await getStockLosses(db(), { from: todayISO(), to: todayISO() }, biz.storeId)).total).toBe(0);
    expect((await getPieceYield(db(), sheep)).count).toBe(0);
  });

  it("la carcasse se découpe ensuite à son coût, et l'abattage ne s'annule plus", async () => {
    const [made] = await listCuttings(db(), biz.storeId);
    await cutPiece(db(), { sourceVariantId: carcass, storeId: biz.storeId, inputWeight: 10, outputs: [{ variantId: leg, weight: 10 }], userId: biz.admin.id }, perms());
    const [cutting] = await listCuttings(db(), biz.storeId);
    expect(cutting).toMatchObject({ kind: "cutting", inputCost: 24000 });
    await expect(cancelCutting(db(), { cuttingId: made!.id, reason: "erreur", userId: biz.admin.id }, perms())).rejects.toThrow();
  });

  it("un abattage intact s'annule : l'animal revient", async () => {
    const done = await slaughter(1, [{ variantId: offal, weight: 8 }], null);
    await cancelCutting(db(), { cuttingId: done.id, reason: "erreur de saisie", userId: biz.admin.id }, perms());
    expect(await stockOf(sheep, biz.locations.reserve)).toBe(3);
    expect(await stockOf(offal, biz.locations.reserve)).toBe(0);
  });
});

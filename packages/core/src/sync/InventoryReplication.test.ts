import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeStockCount, saveCountedQuantity, startStockCount } from "../services/InventoryService";
import { createProduct } from "../services/ProductsService";
import { createSale } from "../services/SalesService";
import { updateSettings } from "../services/SettingsService";
import { addManualStockEntry, getStockLevels } from "../services/StockService";
import { createNetwork, type Network, type Relay } from "../test/twoDevices";
import { onSyncEvent, type SyncEvent } from "./syncEvents";

let net: Network;
let phone: Relay;
let variantId = 0;
type Db = Parameters<typeof createSale>[0];

const admin = () => net.biz.admin;
const count = async (db: Db, counted: number) => {
  const open = await startStockCount(db, { locationId: net.biz.locations.surface, storeId: net.biz.storeId, userId: admin().id }, admin().permissions);
  await saveCountedQuantity(db, { countId: open.id, variantId, countedQuantity: counted }, admin().permissions);
  return closeStockCount(db, { countId: open.id, userId: admin().id }, admin().permissions);
};
const sell = (db: Db, quantity: number) =>
  createSale(
    db,
    { userId: admin().id, saleMode: "pos", items: [{ variantId, quantity, unitPrice: 1000 }], paymentMethod: "cash", surfaceLocationId: net.biz.locations.surface, storeId: net.biz.storeId },
    admin().permissions,
  );
const stock = (target: Relay | Network["master"]) =>
  net.read(target, async (db) => (await getStockLevels(db)).filter((s) => s.variantId === variantId).reduce((sum, s) => sum + s.quantity, 0));
const counts = (target: Relay | Network["master"]) => net.read(target, (db) => db.select().from(schema.stockCounts));

beforeAll(async () => {
  net = await createNetwork(async (db, biz) => {
    const created = await createProduct(db, { name: "Savon", purchasePrice: 400, salePrice: 1000, createdBy: biz.admin.id }, biz.admin.permissions);
    variantId = created.defaultVariant.id;
    await addManualStockEntry(db, { variantId, locationId: biz.locations.surface, quantity: 20, userId: biz.admin.id, note: "départ" }, biz.admin.permissions);
    await updateSettings(db, { approvalStockThreshold: 1_000_000 }, biz.admin.permissions);
  });
  phone = await net.addRelay("phone");
});

afterAll(() => net.dispose());

describe("inventaires entre appareils", () => {
  it("un inventaire hors connexion, après une vente du même appareil, régularise le Maître une seule fois", async () => {
    await net.setOnline(phone, false);
    await net.on(phone, (db) => sell(db, 2));
    const events: SyncEvent[] = [];
    const off = onSyncEvent((e) => events.push(e));
    await net.on(phone, (db) => count(db, 15));
    off();
    await net.setOnline(phone, true);
    expect(await net.rejected(phone)).toEqual([]);
    expect(await stock(net.master)).toBe(15);
    await net.resend(phone, events.find((e) => e.type === "stockCount.closed")!);
    expect(await stock(net.master)).toBe(15);
    expect((await counts(net.master)).map((c) => c.status)).toEqual(["closed"]);
    await net.refresh(phone);
    expect(await stock(phone)).toBe(15);
  });

  it("si le Maître a vendu entre-temps, l'inventaire est refusé et l'appareil relié se réaligne", async () => {
    await net.setOnline(phone, false);
    // Vente du Maître que l'appareil coupé ne voit pas (rien ne lui est diffusé).
    await net.read(net.master, (db) => sell(db, 3));
    await net.on(phone, (db) => count(db, 10));
    await net.setOnline(phone, true);
    expect((await net.rejected(phone))[0]).toMatch(/Inventaire refusé/);
    expect(await stock(net.master)).toBe(12);
    expect(await stock(phone)).toBe(12);
    expect(await counts(net.master)).toHaveLength(1);
  });
});

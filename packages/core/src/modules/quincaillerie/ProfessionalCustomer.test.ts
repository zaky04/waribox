import { schema } from "@gestion-boutique/database";
import { WsMessage, WsMessageTypes } from "@gestion-boutique/network";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCustomer, listCustomers, updateCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createSale, type SaleItemInput } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry } from "../../services/StockService";
import { createMasterProtocol, type MasterProtocol } from "../../sync/masterProtocol";
import { applyCatalogSnapshot, buildCatalogSnapshot, type CatalogSnapshot } from "../../sync/snapshot";
import { onSyncEvent, type SyncEvent } from "../../sync/syncEvents";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, useDevice, type TestDevice } from "../../test/testDb";
import { authorizedUnitPrice, cartLinePrice, wholesaleUnitPrice, type HardwarePricing } from "./pricing";
import { savePackaging, setWholesalePrice } from "./QuincaillerieService";

// Client professionnel (artisan, revendeur) : prix de gros sans minimum de quantité.

let master: TestDevice;
let worker: TestDevice;
let biz: SeededBusiness;
let protocol: MasterProtocol;
let toWorker: WsMessage[] = [];
let screws: number; // 10 à l'unité, boîte de 100 à 800, gros à 9 dès 50
let pro: number;
let regular: number;

const pricing: HardwarePricing = {
  packagings: [{ id: 1, variantId: 1, factor: 100, price: 950 }],
  wholesale: [{ variantId: 1, minQuantity: 50, unitPrice: 9 }],
};

const saleInput = (items: SaleItemInput[], customerId: number | null) => ({
  userId: biz.cashier.id,
  customerId,
  saleMode: "pos" as const,
  items,
  paymentMethod: "cash" as const,
  surfaceLocationId: biz.locations.surface,
  storeId: biz.storeId,
});
const sell = (items: SaleItemInput[], customerId: number | null) =>
  createSale(master.db!, saleInput(items, customerId), biz.cashier.permissions);
const line = (unitPrice: number, quantity = 40): SaleItemInput[] => [{ variantId: screws, quantity, unitPrice }];
const flagOf = async (id: number) => (await listCustomers(master.db!)).find((c) => c.id === id)!.isProfessional;
const newCustomer = async (fullName: string, isProfessional?: boolean) =>
  (await createCustomer(master.db!, { fullName, isProfessional }, biz.admin.permissions)).id;

beforeAll(async () => {
  master = await createDevice("maitre-pro");
  const db = master.db!;
  biz = await seedBusiness(db);
  await updateSettings(db, { sectorType: "quincaillerie" }, biz.admin.permissions);
  screws = (await createProduct(db, { name: "Vis", purchasePrice: 5, salePrice: 10, createdBy: biz.admin.id }, biz.admin.permissions)).defaultVariant.id;
  await addManualStockEntry(db, { variantId: screws, locationId: biz.locations.surface, quantity: 5000, userId: biz.admin.id, note: "stock" }, biz.admin.permissions);
  await setWholesalePrice(db, { variantId: screws, minQuantity: 50, unitPrice: 9 }, biz.admin.permissions);
  await savePackaging(db, { variantId: screws, name: "Boîte", factor: 100, price: 950 }, biz.admin.permissions);
  pro = await newCustomer("Maçon Koné", true);
  regular = await newCustomer("Passant");
});

afterAll(releaseDevices);

describe("calcul des prix", () => {
  it("donne le prix de gros sans minimum au professionnel seulement", () => {
    expect(wholesaleUnitPrice(pricing, 1, 1, true)).toBe(9);
    expect(wholesaleUnitPrice(pricing, 1, 1, false)).toBeNull();
    expect(wholesaleUnitPrice(pricing, 2, 1, true)).toBeNull();
    expect(authorizedUnitPrice(pricing, { variantId: 1, quantity: 3 }, 3, true)).toBe(9);
    expect(authorizedUnitPrice(pricing, { variantId: 1, quantity: 3 }, 3)).toBeNull();
    expect(cartLinePrice(pricing, { variantId: 1, quantity: 3, retailPrice: 10 }, 3, true)).toEqual({ unitPrice: 9, wholesale: true });
    expect(cartLinePrice(pricing, { variantId: 1, quantity: 3, retailPrice: 10 }, 3)).toEqual({ unitPrice: 10, wholesale: false });
  });

  it("ne change pas le prix d'un carton", () => {
    expect(cartLinePrice(pricing, { variantId: 1, quantity: 100, packagingId: 1, retailPrice: 10 }, 100, true)).toEqual({ unitPrice: 9.5, wholesale: false });
  });
});

describe("contrôle de la vente", () => {
  it("vend au prix de gros à un professionnel, sans approbation ni minimum", async () => {
    expect((await sell(line(9), pro)).total).toBe(360);
  });

  it("le refuse à un autre client et sans client", async () => {
    await expect(sell(line(9), regular)).rejects.toThrow();
    await expect(sell(line(9), null)).rejects.toThrow();
  });

  it("n'autorise pas plus bas que le prix de gros", async () => {
    await expect(sell(line(8), pro)).rejects.toThrow();
  });

  it("n'a aucun effet hors quincaillerie", async () => {
    await updateSettings(master.db!, { sectorType: "boutique" }, biz.admin.permissions);
    await expect(sell(line(9), pro)).rejects.toThrow();
    await updateSettings(master.db!, { sectorType: "quincaillerie" }, biz.admin.permissions);
  });
});

describe("pose de la marque", () => {
  const without = (key: "manage_products" | "edit_product_prices") => ({ ...biz.admin.permissions, [key]: false });

  it("exige les droits de fixation des prix, à la création comme à la modification", async () => {
    const db = master.db!;
    for (const key of ["manage_products", "edit_product_prices"] as const) {
      await expect(createCustomer(db, { fullName: `Refusé ${key}`, isProfessional: true }, without(key))).rejects.toThrow();
      await expect(updateCustomer(db, regular, { isProfessional: true }, without(key))).rejects.toThrow();
      await expect(updateCustomer(db, pro, { isProfessional: false }, without(key))).rejects.toThrow();
    }
    expect((await listCustomers(db)).some((c) => c.fullName.startsWith("Refusé"))).toBe(false);
    expect([await flagOf(pro), await flagOf(regular)]).toEqual([true, false]);
  });

  it("laisse modifier une fiche sans toucher à la marque", async () => {
    const db = master.db!;
    const perms = without("edit_product_prices");
    await updateCustomer(db, pro, { phone: "0701", isProfessional: true }, perms);
    await updateCustomer(db, pro, { phone: "0702" }, perms);
    expect(await flagOf(pro)).toBe(true);
  });

  it("se retire, et le journal garde l'ancien état", async () => {
    const db = master.db!;
    const id = await newCustomer("Éphémère", true);
    await updateCustomer(db, id, { isProfessional: false, createdBy: biz.admin.id }, biz.admin.permissions);
    expect(await flagOf(id)).toBe(false);
    await expect(sell(line(9), id)).rejects.toThrow();
    const entry = await db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.action, "update_customer"), eq(schema.auditLog.entityId, id)))
      .get();
    expect(JSON.stringify(entry!.metadata)).toContain("isProfessional");
  });
});

describe("appareil relié", () => {
  const sendToMaster = async (event: SyncEvent) => {
    useDevice(master);
    toWorker = [];
    const message = new WsMessage({ type: WsMessageTypes.sync, payload: { event } });
    await protocol.handleMessage("c1", message.encode());
    await protocol.idle();
    return toWorker.find((m) => m.correlationId === message.correlationId)!;
  };

  /** Vente faite sur l'appareil relié (hors ligne) par le caissier : renvoie son événement. */
  const workerSale = async (items: SaleItemInput[], customerName: string) => {
    useDevice(worker);
    const customer = (await listCustomers(worker.db!)).find((c) => c.fullName === customerName)!;
    const events: SyncEvent[] = [];
    const off = onSyncEvent((e) => events.push(e));
    try {
      await createSale(worker.db!, saleInput(items, customer.id), biz.cashier.permissions);
    } finally {
      off();
    }
    return events.find((e) => e.type === "sale.created")!;
  };

  beforeAll(async () => {
    useDevice(master);
    protocol = createMasterProtocol({
      db: master.db!,
      masterId: "m",
      masterName: "Maître",
      send: (_id, m) => {
        toWorker.push(m);
      },
    });
    await protocol.handleMessage("c1", new WsMessage({ type: WsMessageTypes.hello, payload: { deviceId: "tel", deviceName: "Tel" } }).encode());
    await protocol.idle();
    const snapshot = toWorker.find((m) => m.type === WsMessageTypes.snapshotResponse)!.payload.snapshot as CatalogSnapshot;
    worker = await createDevice("relie-pro");
    await applyCatalogSnapshot(worker.db!, snapshot);
  });

  it("reçoit la marque, puis son retrait", async () => {
    const flags = async () => new Map((await listCustomers(worker.db!)).map((c) => [c.fullName, c.isProfessional]));
    useDevice(worker);
    expect((await flags()).get("Maçon Koné")).toBe(true);
    expect((await flags()).get("Passant")).toBe(false);

    const refresh = async (isProfessional: boolean) => {
      useDevice(master);
      await updateCustomer(master.db!, regular, { isProfessional }, biz.admin.permissions);
      const snapshot = await buildCatalogSnapshot(master.db!);
      useDevice(worker);
      await applyCatalogSnapshot(worker.db!, snapshot);
      return (await flags()).get("Passant");
    };
    expect(await refresh(true)).toBe(true);
    expect(await refresh(false)).toBe(false);
  });

  it("sa vente au prix de gros à un professionnel est acceptée par le Maître", async () => {
    const event = await workerSale(line(9), "Maçon Koné");
    expect((await sendToMaster(event)).type).toBe(WsMessageTypes.syncAck);
  });

  it("le Maître juge sur SA fiche : marque retirée entre-temps, la vente est refusée", async () => {
    const event = await workerSale(line(9), "Maçon Koné");
    useDevice(master);
    await updateCustomer(master.db!, pro, { isProfessional: false }, biz.admin.permissions);
    const before = (await master.db!.select().from(schema.sales)).length;
    expect((await sendToMaster(event)).type).not.toBe(WsMessageTypes.syncAck);
    expect((await master.db!.select().from(schema.sales)).length).toBe(before);
  });
});

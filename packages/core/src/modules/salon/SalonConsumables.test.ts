import { schema } from "@gestion-boutique/database";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { PermissionError } from "../../domain/permissions";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { createProduct } from "../../services/ProductsService";
import { createRefund } from "../../services/RefundsService";
import { getMarginsSummary, getProductMarginsBreakdown } from "../../services/ReportsService";
import { createSale } from "../../services/SalesService";
import { getIngredientVariants } from "../../services/saleExtensions";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry, getStockLevels } from "../../services/StockService";
import { applyRemoteSyncEvent } from "../../sync/applyRemoteEvents";
import { onSyncEvent, type SyncEvent } from "../../sync/syncEvents";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { createSalonService, listServiceProducts, setServiceProducts } from "./index";

let device: TestDevice;
let biz: SeededBusiness;
let coloring: number; // prestation à 10 000
let dye: number; // teinture : achat 2 000, sans prix de vente
let oil: number; // huile : achat 500, vendue 1 500

const perms = () => biz.admin.permissions;
const db = () => device.db!;

const stock = async (variantId: number, locationId: number) =>
  (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId && l.locationId === locationId).reduce((s, l) => s + l.quantity, 0);

const sell = (variantId: number, quantity: number, unitPrice: number) =>
  createSale(
    db(),
    { userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity, unitPrice }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
    perms(),
  );

const setSheet = (items: [number, number][], service = coloring) =>
  setServiceProducts(db(), { serviceVariantId: service, items: items.map(([variantId, quantity]) => ({ variantId, quantity })), userId: biz.admin.id }, perms());

const consumed = async (saleId: number) =>
  (
    await db()
      .select()
      .from(schema.stockMovements)
      .where(and(eq(schema.stockMovements.referenceType, "salon_consumption"), eq(schema.stockMovements.referenceId, saleId)))
  ).map((m) => [m.variantId, m.locationId, m.quantityDelta]);

const newProduct = async (name: string, purchasePrice: number, salePrice: number) =>
  (await createProduct(db(), { name, purchasePrice, salePrice, createdBy: biz.admin.id }, perms())).defaultVariant.id;

const enter = (variantId: number, locationId: number, quantity: number) =>
  addManualStockEntry(db(), { variantId, locationId, quantity, note: "départ", userId: biz.admin.id }, perms());

beforeAll(async () => {
  device = await createDevice("salon-conso");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "salon" }, perms());
  coloring = (await createSalonService(db(), { name: "Coloration", price: 10000, durationMinutes: 60, createdBy: biz.admin.id }, perms())).variantId;
  dye = await newProduct("Teinture", 2000, 0);
  oil = await newProduct("Huile", 500, 1500);
  await enter(dye, biz.locations.reserve, 1);
  await enter(dye, biz.locations.surface, 10);
  await enter(oil, biz.locations.surface, 10);
});

afterAll(releaseDevices);
afterEach(() => setRelayDevice(false));

describe("produits consommés par une prestation", () => {
  it("la fiche se remplace ; quantité, doublon, prestation consommée, droit et Maître sont contrôlés", async () => {
    await setSheet([[dye, 1], [oil, 0.5]]);
    await setSheet([[dye, 2], [oil, 0.5]]);
    expect((await listServiceProducts(db())).map((l) => [l.serviceVariantId, l.variantId, l.quantity])).toEqual([
      [coloring, dye, 2],
      [coloring, oil, 0.5],
    ]);
    await expect(setSheet([[dye, 0]])).rejects.toThrow();
    await expect(setSheet([[dye, 1], [dye, 1]])).rejects.toThrow();
    await expect(setSheet([[coloring, 1]])).rejects.toThrow();
    await expect(setSheet([[dye, 1]], oil)).rejects.toThrow();
    await expect(setServiceProducts(db(), { serviceVariantId: coloring, items: [], userId: biz.cashier.id }, biz.cashier.permissions)).rejects.toThrow(PermissionError);
    setRelayDevice(true);
    await expect(setSheet([])).rejects.toThrow(MasterOnlyError);
    // Aucun refus n'a touché à la fiche.
    setRelayDevice(false);
    expect((await listServiceProducts(db())).length).toBe(2);
    expect((await getIngredientVariants(db())).has(dye)).toBe(true);
  });

  it("chaque vente sort les produits (réserve puis surface) et leur coût entre dans la marge de la prestation", async () => {
    const day = todayISO();
    const range = { from: day, to: day };
    const sale = await sell(coloring, 2, 10000);
    // Teinture : 4 (1 en réserve, 3 en surface) ; huile : 1.
    expect((await consumed(sale.id)).sort()).toEqual(
      [
        [dye, biz.locations.reserve, -1],
        [dye, biz.locations.surface, -3],
        [oil, biz.locations.surface, -1],
      ].sort(),
    );
    expect(await stock(dye, biz.locations.surface)).toBe(7);
    // Coût : 4 × 2 000 + 1 × 500.
    expect(await getMarginsSummary(db(), range)).toMatchObject({ revenue: 20000, cost: 8500, margin: 11500 });
    expect((await getProductMarginsBreakdown(db(), range)).find((p) => p.name === "Coloration")).toMatchObject({ cost: 8500 });

    // Remboursée : la prestation a été faite, les produits ne reviennent pas et leur coût reste.
    const line = (await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id)))[0]!;
    await createRefund(db(), { saleId: sale.id, userId: biz.admin.id, items: [{ saleItemId: line.id, quantity: 2, restock: false }], method: "cash", reason: "test", surfaceLocationId: biz.locations.surface }, perms());
    expect(await stock(dye, biz.locations.surface)).toBe(7);
    expect((await getMarginsSummary(db(), range)).cost).toBe(8500);
  });

  it("un manque ne bloque pas l'encaissement : le solde devient négatif", async () => {
    await setSheet([[dye, 20]]);
    await sell(coloring, 1, 10000);
    expect((await stock(dye, biz.locations.reserve)) + (await stock(dye, biz.locations.surface))).toBe(-13);
  });

  it("vente d'un appareil relié : rien sur place, le Maître sort les produits en l'appliquant", async () => {
    await setSheet([[oil, 1]]);
    const events: SyncEvent[] = [];
    const stop = onSyncEvent((e) => events.push(e));
    const before = await stock(oil, biz.locations.surface);
    setRelayDevice(true);
    try {
      const local = await sell(coloring, 1, 10000);
      expect(await consumed(local.id)).toEqual([]);
    } finally {
      setRelayDevice(false);
      stop();
    }
    const replay = structuredClone(events.find((e) => e.type === "sale.created")!);
    const payload = replay.payload as { sale: { syncId: string; number: string }; items: { syncId: string }[]; payment: { syncId: string } };
    replay.eventId = crypto.randomUUID();
    payload.sale.syncId = crypto.randomUUID();
    payload.sale.number = "VTE-RELAIS-9";
    payload.items[0]!.syncId = crypto.randomUUID();
    payload.payment.syncId = crypto.randomUUID();
    await applyRemoteSyncEvent(db(), replay, "worker");
    expect(await stock(oil, biz.locations.surface)).toBe(before - 1);
    // Rejouée (même événement) : pas de seconde sortie.
    await applyRemoteSyncEvent(db(), replay, "worker");
    expect(await stock(oil, biz.locations.surface)).toBe(before - 1);
  });
});

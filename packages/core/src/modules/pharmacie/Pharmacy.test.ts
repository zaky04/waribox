import { schema } from "@gestion-boutique/database";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRefund } from "../../services/RefundsService";
import { createProduct, createVariant } from "../../services/ProductsService";
import { createSale, type CreateSaleInput } from "../../services/SalesService";
import { createBatch, recordMovement } from "../../services/StockService";
import { applyRemoteSyncEvent } from "../../sync/applyRemoteEvents";
import { onSyncEvent, type SaleCreatedEventPayload, type SyncEvent } from "../../sync/syncEvents";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, useDevice, type TestDevice } from "../../test/testDb";
import { findEquivalents, listPrescriptionRegister, prescriptionProblem, searchByMolecule } from "./PharmacyService";

let device: TestDevice;
let shop: SeededBusiness;

beforeEach(async () => {
  device = await createDevice("pharmacie");
  shop = await seedBusiness(device.db!);
});
afterEach(() => {
  vi.useRealTimers();
  releaseDevices();
});

const db = () => device.db!;
const perms = () => shop.admin.permissions;

async function drug(name: string, extra: Partial<Parameters<typeof createProduct>[1]> = {}, shelf = 10, reserve = 0) {
  const { product, defaultVariant: variant } = await createProduct(db(), { name, unit: "boîte", purchasePrice: 500, salePrice: 1000, ...extra }, perms());
  await stock(variant.id, shelf, reserve);
  return { product, variant };
}

async function stock(variantId: number, shelf: number, reserve: number, expiryDate?: string) {
  for (const [locationId, quantity] of [[shop.locations.surface, shelf], [shop.locations.reserve, reserve]] as const) {
    if (quantity <= 0) continue;
    const batch = await createBatch(db(), { variantId, locationId, expiryDate, quantity });
    await recordMovement(db(), { variantId, locationId, quantityDelta: quantity, movementType: "adjustment", batchId: batch.id });
  }
}

function sell(variantId: number, extra: Partial<CreateSaleInput> = {}, price = 1000) {
  return createSale(
    db(),
    {
      userId: shop.admin.id,
      saleMode: "pos",
      items: [{ variantId, quantity: 2, unitPrice: price }],
      paymentMethod: "cash",
      surfaceLocationId: shop.locations.surface,
      storeId: shop.storeId,
      ...extra,
    },
    perms(),
  );
}

const ORDONNANCE = { prescriber: " Dr Koné ", patientName: "Awa Traoré", prescriptionDate: "2026-01-15" };
const EVER = { from: "2000-01-01", to: "2100-01-01" };
const count = async (table: string) => Number((await db().all<[number]>(sql.raw(`SELECT COUNT(*) FROM ${table}`)))[0]![0]);

describe("ordonnance complète", () => {
  it("exige prescripteur, patient et date ; la référence reste facultative", () => {
    const full = { prescriber: "Dr K", patientName: "Awa", prescriptionDate: "2026-03-01" };
    expect(prescriptionProblem(full, "2026-03-01")).toBeNull();
    for (const key of ["prescriber", "patientName", "prescriptionDate"] as const) {
      expect(prescriptionProblem({ ...full, [key]: "  " }, "2026-03-01")).toBe("missing");
    }
  });

  it("refuse une date future ou impossible", () => {
    const base = { prescriber: "Dr K", patientName: "Awa" };
    expect(prescriptionProblem({ ...base, prescriptionDate: "2026-03-02" }, "2026-03-01")).toBe("date");
    expect(prescriptionProblem({ ...base, prescriptionDate: "2026-02-30" }, "2026-03-01")).toBe("date");
    expect(prescriptionProblem({ ...base, prescriptionDate: "01/03/2026" }, "2026-03-01")).toBe("date");
  });
});

describe("vente d'un produit sur ordonnance", () => {
  it("est refusée en entier sans ordonnance : ni vente, ni paiement, ni sortie de stock", async () => {
    const amox = await drug("Amoxicilline", { requiresPrescription: true });
    const movements = await count("stock_movements");
    await expect(sell(amox.variant.id, { prescriber: "Dr K" })).rejects.toThrow(/prescripteur, le patient/);
    await expect(sell(amox.variant.id, { ...ORDONNANCE, prescriptionDate: "2999-01-01" })).rejects.toThrow(/date d'ordonnance/i);
    expect(await count("sales")).toBe(0);
    expect(await count("payments")).toBe(0);
    expect(await count("stock_movements")).toBe(movements);
  });

  it("enregistre l'ordonnance sur la vente, sans le nom du patient dans le journal d'audit", async () => {
    const amox = await drug("Amoxicilline", { requiresPrescription: true });
    const sale = await sell(amox.variant.id, ORDONNANCE);
    expect(sale).toMatchObject({ prescriber: "Dr Koné", patientName: "Awa Traoré", prescriptionDate: "2026-01-15", prescriptionRef: null });
    const audit = await db().select().from(schema.auditLog);
    const metadata = audit.find((a) => a.action === "create_sale")!.metadata!;
    expect(metadata).toContain("Dr Koné");
    expect(metadata).not.toContain("Awa");
  });

  it("ne demande rien pour un produit libre", async () => {
    const para = await drug("Paracétamol libre");
    await sell(para.variant.id);
    expect(await count("sales")).toBe(1);
  });

  it("garde l'ordonnance quand la vente arrive d'un appareil relié", async () => {
    const amox = await drug("Amoxicilline", { requiresPrescription: true });
    const events: SyncEvent[] = [];
    const off = onSyncEvent((e) => events.push(e));
    await sell(amox.variant.id, ORDONNANCE);
    off();

    const master = await createDevice("maitre");
    const other = await seedBusiness(master.db!);
    const { product } = await createProduct(master.db!, { name: "Amoxicilline", unit: "boîte", purchasePrice: 500, salePrice: 1000, requiresPrescription: true }, other.admin.permissions);
    expect(product.id).toBe(amox.product.id);
    // Le Maître reçoit la vente telle que l'appareil l'a émise (ses propres identifiants valent ici les mêmes).
    const event = events.find((e) => e.type === "sale.created")!;
    // Sans les lots : le Maître de ce test n'a pas ceux de l'appareil, et ce n'est pas le sujet ici.
    const payload = event.payload as SaleCreatedEventPayload;
    const stockMovements = payload.stockMovements.map((m) => ({ ...m, batchSyncId: null }));
    await applyRemoteSyncEvent(useDevice(master), { ...event, payload: { ...payload, stockMovements } });
    const received = await master.db!.select().from(schema.sales).get();
    expect(received).toMatchObject({ patientName: "Awa Traoré", prescriptionDate: "2026-01-15", prescriber: "Dr Koné" });
  });
});

describe("registre des ordonnances", () => {
  it("liste les ventes sur ordonnance, avec les retours, la plus récente d'abord", async () => {
    const amox = await drug("Amoxicilline", { requiresPrescription: true });
    const libre = await drug("Sérum");
    const first = await sell(amox.variant.id, ORDONNANCE);
    await sell(libre.variant.id);
    const second = await sell(amox.variant.id, { ...ORDONNANCE, patientName: "Bakary Coulibaly", prescriptionRef: "ORD-7" });
    const line = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, first.id)).get();
    await createRefund(db(), { saleId: first.id, userId: shop.admin.id, reason: "erreur", method: "cash", items: [{ saleItemId: line!.id, quantity: 1, restock: false }] }, perms());

    const entries = await listPrescriptionRegister(db(), EVER, perms());
    expect(entries.map((e) => e.saleId)).toEqual([second.id, first.id]);
    expect(entries[1]).toMatchObject({ patientName: "Awa Traoré", sellerName: "Admin", lines: [{ name: "Amoxicilline", quantity: 2, returned: 1 }] });
    expect(entries[0]).toMatchObject({ reference: "ORD-7", lines: [{ returned: 0 }] });

    const found = async (search: string) => (await listPrescriptionRegister(db(), { ...EVER, search }, perms())).map((e) => e.saleId);
    expect(await found("traore")).toEqual([first.id]);
    expect(await found("ord-7")).toEqual([second.id]);
    expect(await found("kone")).toEqual([second.id, first.id]);
    expect(await found(second.number)).toEqual([second.id]);
  });

  it("filtre par jour local et par boutique", async () => {
    const amox = await drug("Amoxicilline", { requiresPrescription: true });
    const old = await sell(amox.variant.id, ORDONNANCE);
    await db().update(schema.sales).set({ createdAt: "2026-02-10 12:00:00" }).where(eq(schema.sales.id, old.id));
    const ids = async (from: string, to: string, storeId?: number) =>
      (await listPrescriptionRegister(db(), { from, to, storeId }, perms())).map((e) => e.saleId);
    expect(await ids("2026-02-10", "2026-02-10")).toEqual([old.id]);
    expect(await ids("2026-02-11", "2026-02-28")).toEqual([]);
    expect(await ids("2026-02-01", "2026-02-09")).toEqual([]);
    expect(await ids("2026-02-10", "2026-02-10", shop.storeId)).toEqual([old.id]);
    expect(await ids("2026-02-10", "2026-02-10", shop.storeId + 1)).toEqual([]);
  });

  it("est réservé à qui peut vendre", async () => {
    await expect(listPrescriptionRegister(db(), EVER, {})).rejects.toThrow();
  });
});

describe("molécule et équivalents", () => {
  const para = { dci: "Paracétamol", dosage: "500 mg" };

  it("ne propose que la même DCI et le même dosage, avec le stock vendable par emplacement", async () => {
    const source = await drug("Doliprane", para, 0);
    const reserveOnly = await drug("Efferalgan", { ...para, salePrice: 800 }, 0, 4);
    const onShelf = await drug("Panadol", { dci: "paracetamol", dosage: "500mg", salePrice: 1500 }, 3, 2);
    const none = await drug("Générique", { ...para, salePrice: 300 }, 0);
    await drug("Doliprane fort", { dci: "Paracétamol", dosage: "1000 mg" });
    await drug("Ibuprofène", { dci: "Ibuprofène", dosage: "500 mg" });
    await drug("Sans fiche");

    const found = await findEquivalents(db(), source.product.id, shop.locations.surface, shop.storeId);
    expect(found.map((f) => f.product.id)).toEqual([onShelf.product.id, reserveOnly.product.id, none.product.id]);
    expect(found[0]!.offers).toMatchObject([{ variantId: onShelf.variant.id, shelfStock: 3, otherStock: 2, price: 1500 }]);
    expect(found[1]!.offers).toMatchObject([{ shelfStock: 0, otherStock: 4 }]);
  });

  it("ne compte pas un lot périmé", async () => {
    const source = await drug("Doliprane", para, 0);
    const other = await drug("Panadol", para, 0);
    await stock(other.variant.id, 5, 0, "2000-01-01");
    await stock(other.variant.id, 2, 0, "2999-01-01");
    const [entry] = await findEquivalents(db(), source.product.id, shop.locations.surface, shop.storeId);
    expect(entry!.offers[0]!.shelfStock).toBe(2);
  });

  it("donne une offre par présentation, sans mélanger boîtes et plaquettes", async () => {
    const source = await drug("Doliprane", para, 0);
    const other = await drug("Panadol", para, 2);
    const strip = await createVariant(db(), { productId: other.product.id, parentVariantId: other.variant.id, unitsPerParent: 10, attributes: { presentation: "Plaquette" }, priceOverride: 150 }, perms());
    await stock(strip.id, 7, 0);
    const [entry] = await findEquivalents(db(), source.product.id, shop.locations.surface, shop.storeId);
    expect(entry!.offers).toMatchObject([
      { variantId: other.variant.id, presentation: null, shelfStock: 2, price: 1000 },
      { variantId: strip.id, presentation: "Plaquette", shelfStock: 7, price: 150 },
    ]);
  });

  it("cherche par molécule, sans accents, à partir de trois lettres", async () => {
    const a = await drug("Doliprane", para);
    await drug("Ibuprofène", { dci: "Ibuprofène", dosage: "200 mg" });
    const search = async (q: string) => (await searchByMolecule(db(), q, shop.locations.surface, shop.storeId)).map((m) => m.product.id);
    expect(await search("paracet")).toEqual([a.product.id]);
    expect(await search("PARACÉTAMOL")).toEqual([a.product.id]);
    expect(await search("pa")).toEqual([]);
    expect(await search("Doliprane")).toEqual([]);
  });
});

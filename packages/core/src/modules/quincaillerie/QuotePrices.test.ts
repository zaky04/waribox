import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convertQuoteToSale, createQuote, listQuoteItems } from "../../services/QuotesService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { listPurchaseUnits } from "../../services/purchaseUnits";
import { computeUnauthorizedDiscountForItems, listSaleItems } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry } from "../../services/StockService";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { setWholesalePrice, savePackaging } from "./QuincaillerieService";

// Devis en quincaillerie : mêmes prix que la vente (prix de gros, client professionnel, conditionnement), et conversion
// en vente sans responsable tant que la règle autorise les prix du devis.

let master: TestDevice;
let biz: SeededBusiness;
let screws: number; // 10 à l'unité ; gros à 9 dès 50 ; boîte de 100 à 950
let pro: number;
let regular: number;

const quote = (items: { quantity: number; unitPrice?: number }[], customerId: number | null) =>
  createQuote(
    master.db!,
    {
      customerId,
      items: items.map((i) => ({ variantId: screws, quantity: i.quantity, unitPrice: i.unitPrice ?? 10 })),
      createdBy: biz.admin.id,
      storeId: biz.storeId,
    },
    biz.admin.permissions,
  );

beforeAll(async () => {
  master = await createDevice("maitre-devis");
  const db = master.db!;
  biz = await seedBusiness(db);
  await updateSettings(db, { sectorType: "quincaillerie" }, biz.admin.permissions);
  screws = (await createProduct(db, { name: "Vis", purchasePrice: 5, salePrice: 10, createdBy: biz.admin.id }, biz.admin.permissions)).defaultVariant.id;
  await addManualStockEntry(db, { variantId: screws, locationId: biz.locations.surface, quantity: 5000, userId: biz.admin.id, note: "stock" }, biz.admin.permissions);
  await setWholesalePrice(db, { variantId: screws, minQuantity: 50, unitPrice: 9 }, biz.admin.permissions);
  await savePackaging(db, { variantId: screws, name: "Boîte", factor: 100, price: 950 }, biz.admin.permissions);
  pro = (await createCustomer(db, { fullName: "Maçon Koné", isProfessional: true }, biz.admin.permissions)).id;
  regular = (await createCustomer(db, { fullName: "Passant" }, biz.admin.permissions)).id;
});

afterAll(releaseDevices);

describe("prix du devis", () => {
  it("applique le prix de gros au client professionnel, sans minimum", async () => {
    const q = await quote([{ quantity: 3 }], pro);
    expect((await listQuoteItems(master.db!, q.id))[0]!.unitPrice).toBe(9);
    expect(q.total).toBe(27);
  });

  it("garde le prix de détail au passant sous le seuil, et applique le gros dès le seuil", async () => {
    const below = await quote([{ quantity: 40 }], regular);
    expect(below.total).toBe(400);
    const above = await quote([{ quantity: 50 }], regular);
    expect(above.total).toBe(450);
  });

  it("applique le prix de la boîte pour une quantité entière de boîtes", async () => {
    // 100 unités = une boîte à 950, soit 9,5 l'unité : moins que le détail (10), plus que le gros (9, seuil 50 atteint).
    const q = await quote([{ quantity: 100 }], regular);
    expect(q.total).toBe(900);
  });

  it("ne va jamais au-dessus du prix demandé", async () => {
    const q = await quote([{ quantity: 3, unitPrice: 8 }], pro);
    expect((await listQuoteItems(master.db!, q.id))[0]!.unitPrice).toBe(8);
  });
});

describe("conversion du devis en vente", () => {
  it("garde les prix du devis et ne demande pas de responsable", async () => {
    const q = await quote([{ quantity: 3 }], pro);
    const items = await listQuoteItems(master.db!, q.id);
    expect(await computeUnauthorizedDiscountForItems(master.db!, { enablePromotions: false }, items.map((i) => ({ variantId: i.variantId, quantity: i.quantity, unitPrice: i.unitPrice })), 0, pro)).toBe(0);
    const sale = await convertQuoteToSale(
      master.db!,
      q.id,
      { surfaceLocationId: biz.locations.surface, paymentMethod: "cash", userId: biz.cashier.id, storeId: biz.storeId },
      biz.cashier.permissions,
    );
    expect(sale.total).toBe(27);
    const row = await master.db!.select().from(schema.quotes).where(eq(schema.quotes.id, q.id)).get();
    expect(row!.status).toBe("converted");
  });
});

describe("devis au carton", () => {
  it("garde la trace du carton jusqu'à la vente, au prix du carton et sans responsable", async () => {
    const db = master.db!;
    const unit = (await listPurchaseUnits(db)).find((u) => u.variantId === screws)!;
    expect(unit).toMatchObject({ name: "Boîte", factor: 100, price: 950 });

    const q = await createQuote(
      db,
      {
        customerId: null,
        items: [{ variantId: screws, quantity: 200, unitPrice: unit.price! / unit.factor, pack: { name: unit.name, factor: unit.factor } }],
        createdBy: biz.admin.id,
        storeId: biz.storeId,
      },
      biz.admin.permissions,
    );
    expect((await listQuoteItems(db, q.id))[0]).toMatchObject({ packName: "Boîte", packFactor: 100 });

    const sale = await convertQuoteToSale(
      db,
      q.id,
      { surfaceLocationId: biz.locations.surface, paymentMethod: "cash", userId: biz.cashier.id, storeId: biz.storeId },
      biz.cashier.permissions,
    );
    expect((await listSaleItems(db, sale.id))[0]).toMatchObject({ quantity: 200, packName: "Boîte", packFactor: 100 });
  });
});

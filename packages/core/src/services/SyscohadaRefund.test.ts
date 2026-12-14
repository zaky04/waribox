import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyCatalogSnapshot, buildCatalogSnapshot } from "../sync/snapshot";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { createCustomer } from "./CustomersService";
import { createProduct } from "./ProductsService";
import { createRefund } from "./RefundsService";
import { createSale } from "./SalesService";
import { updateSettings } from "./SettingsService";
import { addManualStockEntry } from "./StockService";
import { getJournalVentes } from "./SyscohadaService";

let device: TestDevice;
let shop: SeededBusiness;
let variantId: number;
let customerId: number;

const db = () => device.db!;

beforeEach(async () => {
  device = await createDevice("avoir");
  shop = await seedBusiness(db());
  const p = await createProduct(db(), { name: "P", purchasePrice: 100, salePrice: 1000, createdBy: shop.admin.id }, shop.admin.permissions);
  variantId = p.defaultVariant.id;
  await addManualStockEntry(db(), { variantId, locationId: shop.locations.surface, quantity: 10, note: "départ", userId: shop.admin.id }, shop.admin.permissions);
  customerId = (await createCustomer(db(), { fullName: "Awa", createdBy: shop.admin.id }, shop.admin.permissions)).id;
});
afterEach(releaseDevices);

/** Vente de 4 000 (4 × 1 000) payée à hauteur de `amountPaid`, puis remboursée de `quantity` articles : lignes de l'avoir. */
async function creditNoteLines(amountPaid: number, quantity: number) {
  const sale = await createSale(
    db(),
    { userId: shop.admin.id, customerId, saleMode: "pos", items: [{ variantId, quantity: 4, unitPrice: 1000 }], paymentMethod: "cash", amountPaid, surfaceLocationId: shop.locations.surface, storeId: shop.storeId },
    shop.admin.permissions,
  );
  const item = (await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id)))[0]!;
  await createRefund(db(), { saleId: sale.id, userId: shop.admin.id, method: "cash", reason: "retour", items: [{ saleItemId: item.id, quantity, restock: true }] }, shop.admin.permissions);
  const settings = (await db().select().from(schema.businessSettings))[0]!;
  const lines = await getJournalVentes(db(), { from: "2000-01-01", to: "2100-01-01" });
  const credit = (compte: string) => lines.filter((l) => l.piece === `AV-${sale.number}` && l.compte === compte).reduce((s, l) => s + l.credit, 0);
  return {
    caisse: credit(settings.syscohadaAccountCaisse),
    clients: credit(settings.syscohadaAccountClients),
    ecart: lines.reduce((s, l) => s + l.debit - l.credit, 0),
  };
}

describe("journal des ventes : avoir d'une vente à crédit", () => {
  it("rien n'a été payé : la créance est annulée, rien ne sort de la caisse", async () => {
    expect(await creditNoteLines(0, 4)).toEqual({ caisse: 0, clients: 4000, ecart: 0 });
  });

  it("payée en partie : la caisse ne rend que le surplus de la créance", async () => {
    expect(await creditNoteLines(1000, 4)).toEqual({ caisse: 1000, clients: 3000, ecart: 0 });
  });

  it("payée comptant : tout sort de la caisse, comme avant", async () => {
    expect(await creditNoteLines(4000, 1)).toEqual({ caisse: 1000, clients: 0, ecart: 0 });
  });
});

describe("clé FNE et appareil relié", () => {
  it("l'appareil relié ne garde aucune clé, même reçue par le passé", async () => {
    await updateSettings(db(), { fneApiKey: "CLE-DU-MAITRE" }, shop.admin.permissions);
    const snapshot = await buildCatalogSnapshot(db());
    await db().update(schema.businessSettings).set({ fneApiKey: "ANCIENNE-CLE" }).run();
    await applyCatalogSnapshot(db(), snapshot);
    expect((await db().select().from(schema.businessSettings))[0]!.fneApiKey).toBeNull();
  });
});

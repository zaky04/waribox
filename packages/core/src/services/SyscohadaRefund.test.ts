import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyCatalogSnapshot, buildCatalogSnapshot } from "../sync/snapshot";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { recordCreditRepayment } from "./CreditsService";
import { createCustomer } from "./CustomersService";
import { createProduct } from "./ProductsService";
import { createRefund } from "./RefundsService";
import { createSale } from "./SalesService";
import { updateSettings } from "./SettingsService";
import { addManualStockEntry } from "./StockService";
import { getJournalTresorerie, getJournalVentes, type SyscohadaJournalLine } from "./SyscohadaService";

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

/** Vente de 4 000 (4 × 1 000) au client, payée en espèces à hauteur de `amountPaid`. */
const sell = (amountPaid: number) =>
  createSale(
    db(),
    { userId: shop.admin.id, customerId, saleMode: "pos", items: [{ variantId, quantity: 4, unitPrice: 1000 }], paymentMethod: "cash", amountPaid, surfaceLocationId: shop.locations.surface, storeId: shop.storeId },
    shop.admin.permissions,
  );

async function giveBack(saleId: number, quantity: number, method: "cash" | "card" = "cash") {
  const item = (await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId)))[0]!;
  return createRefund(db(), { saleId, userId: shop.admin.id, method, reason: "retour", items: [{ saleItemId: item.id, quantity, restock: true }] }, shop.admin.permissions);
}

const EVER = { from: "2000-01-01", to: "2100-01-01" };
const accounts = async () => (await db().select().from(schema.businessSettings))[0]!;
const solde = (lines: SyscohadaJournalLine[], compte: string) => lines.filter((l) => l.compte === compte).reduce((s, l) => s + l.debit - l.credit, 0);

/** Lignes créditrices de l'avoir de la vente, par compte de contrepartie. */
async function creditNote(saleNumber: string) {
  const settings = await accounts();
  const lines = await getJournalVentes(db(), EVER);
  const credit = (compte: string) => lines.filter((l) => l.piece === `AV-${saleNumber}` && l.compte === compte).reduce((s, l) => s + l.credit, 0);
  return {
    caisse: credit(settings.syscohadaAccountCaisse),
    banque: credit(settings.syscohadaAccountBanque),
    clients: credit(settings.syscohadaAccountClients),
    ecart: lines.reduce((s, l) => s + l.debit - l.credit, 0),
  };
}

async function creditNoteLines(amountPaid: number, quantity: number, method: "cash" | "card" = "cash") {
  const sale = await sell(amountPaid);
  await giveBack(sale.id, quantity, method);
  return creditNote(sale.number);
}

describe("journal des ventes : avoir d'une vente à crédit", () => {
  it("rien n'a été payé : la créance est annulée, rien ne sort de la caisse", async () => {
    expect(await creditNoteLines(0, 4)).toEqual({ caisse: 0, banque: 0, clients: 4000, ecart: 0 });
  });

  it("payée en partie : la caisse ne rend que le surplus de la créance", async () => {
    expect(await creditNoteLines(1000, 4)).toEqual({ caisse: 1000, banque: 0, clients: 3000, ecart: 0 });
  });

  it("payée comptant : tout sort de la caisse, comme avant", async () => {
    expect(await creditNoteLines(4000, 1)).toEqual({ caisse: 1000, banque: 0, clients: 0, ecart: 0 });
  });

  it("le surplus rendu par carte sort de la banque, pas de la caisse", async () => {
    expect(await creditNoteLines(1000, 4, "card")).toEqual({ caisse: 0, banque: 1000, clients: 3000, ecart: 0 });
  });

  it("réglée après coup puis rendue : le compte Clients se solde, la trésorerie ne recompte pas l'avoir", async () => {
    const sale = await sell(0);
    const credit = (await db().select().from(schema.customerCredits))[0]!;
    await recordCreditRepayment(db(), { creditId: credit.id, amount: 1500, userId: shop.admin.id }, shop.admin.permissions);
    await giveBack(sale.id, 4);
    expect(await creditNote(sale.number)).toEqual({ caisse: 1500, banque: 0, clients: 2500, ecart: 0 });

    const settings = await accounts();
    const tresorerie = await getJournalTresorerie(db(), EVER);
    expect(tresorerie.map((l) => l.piece)).toEqual([`REG-C${credit.id}`, `REG-C${credit.id}`]);
    const all = [...(await getJournalVentes(db(), EVER)), ...tresorerie];
    expect(solde(all, settings.syscohadaAccountClients)).toBe(0);
    expect(solde(all, settings.syscohadaAccountCaisse)).toBe(0);
  });

  it("ancien avoir rendu en entier en espèces, créance restée due : la caisse garde la sortie réelle", async () => {
    const sale = await sell(1000);
    const refund = await giveBack(sale.id, 4);
    // Avant octobre 2026, createRefund écrivait un paiement du total sans toucher à la créance.
    await db().update(schema.payments).set({ amount: 4000 }).where(eq(schema.payments.referenceType, "refund"));
    expect(refund.total).toBe(4000);
    expect(await creditNote(sale.number)).toEqual({ caisse: 4000, banque: 0, clients: 0, ecart: 0 });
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

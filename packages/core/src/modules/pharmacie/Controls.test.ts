import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, createVariant, updateProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { createSale, type CreateSaleInput } from "../../services/SalesService";
import { getRestockOffByDefaultVariants } from "../../services/saleExtensions";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry, createBatch, getExpiryRequiredVariants, recordMovement } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { seedBusiness, ADMIN_APPROVAL_PIN, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { listControlledRegister } from "./ControlledRegister";
import { getPrescriptionHistory } from "./PharmacyService";

let device: TestDevice;
let shop: SeededBusiness;

const db = () => device.db!;
const perms = () => shop.admin.permissions;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-10T12:00:00Z"));
  device = await createDevice("pharmacie");
  shop = await seedBusiness(device.db!);
  await sector("pharmacie");
});
afterEach(() => {
  vi.useRealTimers();
  releaseDevices();
});

const sector = (sectorType: string) => updateSettings(db(), { sectorType }, perms());

async function drug(name: string, extra: Partial<Parameters<typeof createProduct>[1]> = {}, quantity = 50, expiryDate?: string) {
  const { product, defaultVariant: variant } = await createProduct(db(), { name, unit: "boîte", purchasePrice: 500, salePrice: 1000, ...extra }, perms());
  if (quantity > 0) await stock(variant.id, quantity, expiryDate);
  return { product, variant };
}

async function stock(variantId: number, quantity: number, expiryDate?: string) {
  const batch = await createBatch(db(), { variantId, locationId: shop.locations.surface, expiryDate, quantity });
  await recordMovement(db(), { variantId, locationId: shop.locations.surface, quantityDelta: quantity, movementType: "adjustment", batchId: batch.id });
}

function sell(variantId: number, quantity = 1, extra: Partial<CreateSaleInput> = {}, prescribedQuantity?: number, price = 1000) {
  return createSale(
    db(),
    {
      userId: shop.admin.id,
      saleMode: "pos",
      items: [{ variantId, quantity, unitPrice: price, prescribedQuantity }],
      paymentMethod: "cash",
      surfaceLocationId: shop.locations.surface,
      storeId: shop.storeId,
      ...extra,
    },
    perms(),
  );
}

const RX = { prescriber: "Dr Koné", patientName: "Awa Traoré", prescriptionDate: "2026-03-01" };
// Vente d'un caissier, approuvée par le propriétaire (on ne s'approuve pas soi-même).
const bossApproval = () => ({ userId: shop.cashier.id, expiredOverride: true, approval: { approverId: shop.admin.id, pin: ADMIN_APPROVAL_PIN } });
const salesCount = async () => (await db().select().from(schema.sales)).length;

describe("lot périmé", () => {
  it("ne se vend pas en pharmacie, même avec le code d'un responsable", async () => {
    const sirop = await drug("Sirop", {}, 3, "2026-03-01");
    const override = bossApproval();
    await expect(sell(sirop.variant.id, 1, override)).rejects.toThrow(/ne se vend pas en pharmacie/);
    expect(await salesCount()).toBe(0);
  });

  it("garde la dérogation d'un responsable dans les autres activités", async () => {
    await sector("boutique");
    const sirop = await drug("Yaourt", {}, 3, "2026-03-01");
    await sell(sirop.variant.id, 1, bossApproval());
    expect(await salesCount()).toBe(1);
  });
});

describe("remise en stock au remboursement", () => {
  it("est décochée par défaut pour un médicament, pas pour la parapharmacie ni ailleurs", async () => {
    const med = await drug("Doliprane");
    const soap = await drug("Savon", { notMedicine: true });
    const rx = await drug("Amoxicilline", { notMedicine: true, requiresPrescription: true });
    const ids = [med.variant.id, soap.variant.id, rx.variant.id];
    expect([...(await getRestockOffByDefaultVariants(db(), ids))].sort()).toEqual([med.variant.id, rx.variant.id].sort());
    await sector("boutique");
    expect((await getRestockOffByDefaultVariants(db(), ids)).size).toBe(0);
  });
});

describe("date de péremption à la réception", () => {
  const buy = async (variantId: number, expiryDate?: string) => {
    const supplierId = (await createSupplier(db(), { name: "Grossiste", createdBy: shop.admin.id }, perms())).id;
    return createPurchase(db(), { userId: shop.admin.id, supplierId, storeId: shop.storeId, paymentMethod: "cash", items: [{ variantId, quantity: 5, unitCost: 500, expiryDate }] }, perms());
  };
  const enter = (variantId: number, expiryDate?: string) =>
    addManualStockEntry(db(), { variantId, locationId: shop.locations.surface, quantity: 5, expiryDate, note: "arrivage", userId: shop.admin.id }, perms());

  it("est obligatoire pour un médicament, même si la fiche n'est pas cochée « suivi en péremption »", async () => {
    const med = await drug("Doliprane", {}, 0);
    await expect(buy(med.variant.id)).rejects.toThrow(/péremption obligatoire/);
    await expect(enter(med.variant.id)).rejects.toThrow(/péremption obligatoire/);
    expect((await getExpiryRequiredVariants(db(), [med.variant.id])).has(med.variant.id)).toBe(true);
    await buy(med.variant.id, "2027-01-01");
    await enter(med.variant.id, "2027-01-01");
  });

  it("ne l'est pas pour la parapharmacie ni dans une autre activité", async () => {
    const soap = await drug("Savon", { notMedicine: true }, 0);
    await buy(soap.variant.id);
    await enter(soap.variant.id);
    await sector("boutique");
    const article = await drug("Riz", {}, 0);
    await enter(article.variant.id);
  });
});

describe("validité et réutilisation d'une ordonnance", () => {
  const amox = () => drug("Amoxicilline", { requiresPrescription: true });

  it("refuse une ordonnance plus ancienne que la durée saisie, et ne contrôle rien sans durée", async () => {
    const med = await amox();
    const old = { ...RX, prescriptionDate: "2025-01-01" };
    await sell(med.variant.id, 1, old);
    await updateSettings(db(), { pharmacyPrescriptionValidityDays: 9 }, perms());
    await sell(med.variant.id, 1, { ...RX, patientName: "Autre" });
    await updateSettings(db(), { pharmacyPrescriptionValidityDays: 8 }, perms());
    await expect(sell(med.variant.id, 1, { ...RX, patientName: "Encore" })).rejects.toThrow(/trop ancienne/);
    expect(await salesCount()).toBe(2);
  });

  it("exige la quantité prescrite pour servir une seconde fois, et ne la laisse pas dépasser", async () => {
    const med = await amox();
    await sell(med.variant.id, 2, RX);
    // Même ordonnance, écrite autrement.
    const again = { ...RX, prescriber: "dr kone", patientName: "AWA TRAORE" };
    await expect(sell(med.variant.id, 1, again)).rejects.toThrow(/déjà servie/);
    await expect(sell(med.variant.id, 2, again, 3)).rejects.toThrow(/dépasse l'ordonnance/);
    await sell(med.variant.id, 1, again, 4);
    // La quantité enregistrée fait foi : en taper une plus grande ne rouvre pas l'ordonnance.
    await expect(sell(med.variant.id, 2, again, 10)).rejects.toThrow(/déjà enregistrée/);
    await sell(med.variant.id, 1, again);
    await expect(sell(med.variant.id, 1, again)).rejects.toThrow(/dépasse l'ordonnance/);
    expect(await getPrescriptionHistory(db(), RX, [med.product.id])).toMatchObject([{ delivered: 4, prescribed: 4 }]);
  });

  it("refuse dès la première vente plus que la quantité saisie", async () => {
    const med = await amox();
    await expect(sell(med.variant.id, 3, RX, 2)).rejects.toThrow(/dépasse l'ordonnance/);
    expect(await salesCount()).toBe(0);
  });

  it("compte les plaquettes en fraction de boîte et déduit les retours", async () => {
    const med = await amox();
    const strip = await createVariant(db(), { productId: med.product.id, parentVariantId: med.variant.id, unitsPerParent: 10, attributes: { presentation: "Plaquette" }, priceOverride: 100 }, perms());
    await stock(strip.id, 40);
    const first = await sell(med.variant.id, 1, RX, 2);
    await sell(strip.id, 10, RX, undefined, 100);
    await expect(sell(strip.id, 1, RX, undefined, 100)).rejects.toThrow(/dépasse/);
    const line = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, first.id)).get();
    await createRefund(db(), { saleId: first.id, userId: shop.admin.id, reason: "erreur", method: "cash", items: [{ saleItemId: line!.id, quantity: 1, restock: false }] }, perms());
    await sell(strip.id, 10, RX, undefined, 100);
    await expect(sell(strip.id, 1, RX, undefined, 100)).rejects.toThrow(/dépasse/);
  });

  it("distingue deux références, et ne touche pas aux autres produits ni aux autres activités", async () => {
    const med = await amox();
    const other = await drug("Autre antibiotique", { requiresPrescription: true });
    await sell(med.variant.id, 1, { ...RX, prescriptionRef: "A" });
    await sell(med.variant.id, 1, { ...RX, prescriptionRef: "B" });
    await sell(other.variant.id, 1, { ...RX, prescriptionRef: "A" });
    await sector("boutique");
    await sell(med.variant.id, 1, { ...RX, prescriptionRef: "A" });
    expect(await salesCount()).toBe(4);
  });
});

describe("registre des stupéfiants", () => {
  const range = { from: "2000-01-01", to: "2100-01-01" };

  it("liste les entrées et les sorties des seuls produits inscrits, avec le solde", async () => {
    const morphine = await drug("Produit inscrit", { isControlled: true, requiresPrescription: true }, 0);
    await drug("Libre");
    await addManualStockEntry(db(), { variantId: morphine.variant.id, locationId: shop.locations.surface, quantity: 10, expiryDate: "2027-01-01", lotNumber: "L1", note: "arrivage", userId: shop.admin.id }, perms());
    const sale = await sell(morphine.variant.id, 3, RX);

    const [entry, ...rest] = await listControlledRegister(db(), range, perms());
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ name: "Produit inscrit", openingBalance: 0, closingBalance: 7, stillControlled: true });
    expect(entry!.rows).toMatchObject([
      { kind: "manual", quantity: 10, balance: 10, lotNumber: "L1", note: "arrivage", userName: "Admin" },
      { kind: "sale", quantity: -3, balance: 7, document: sale.number, patientName: "Awa Traoré", prescriber: "Dr Koné" },
    ]);

    const later = await listControlledRegister(db(), { from: "2099-01-01", to: "2099-12-31" }, perms());
    expect(later).toMatchObject([{ openingBalance: 7, closingBalance: 7, rows: [] }]);
  });

  it("garde l'historique d'un produit retiré du registre, et reste réservé à qui peut vendre", async () => {
    const med = await drug("Retiré", { isControlled: true }, 4);
    await updateProduct(db(), med.product.id, { isControlled: false }, perms());
    expect(await listControlledRegister(db(), range, perms())).toMatchObject([{ stillControlled: false, closingBalance: 4 }]);
    await expect(listControlledRegister(db(), range, {})).rejects.toThrow();
  });
});

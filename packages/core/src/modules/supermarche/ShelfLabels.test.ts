import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createProduct, updateProduct, updateVariantBarcode } from "../../services/ProductsService";
import { createPromotion } from "../../services/PromotionsService";
import {
  getProductPriceChangesSince,
  listShelfLabelCandidates,
  markdownPriceFor,
  shelfLabelName,
} from "./ShelfLabelsService";

let device: TestDevice;
let biz: SeededBusiness;
let riz: number;
let lait: number;
let yaourt: number;
let laitVariant: number;
let rizVariant: number;
let yaourtVariant: number;

const iso = (offset: number) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

beforeAll(async () => {
  device = await createDevice("shelf-labels");
  const db = device.db!;
  biz = await seedBusiness(db);
  const mk = async (name: string, salePrice: number) => {
    const p = await createProduct(db, { name, purchasePrice: 100, salePrice, unit: "unite", createdBy: biz.admin.id }, biz.admin.permissions);
    return { productId: p.product.id, variantId: p.defaultVariant.id };
  };
  const r = await mk("Riz", 800);
  const l = await mk("Lait", 500);
  const y = await mk("Yaourt", 300);
  riz = r.productId;
  rizVariant = r.variantId;
  lait = l.productId;
  laitVariant = l.variantId;
  yaourt = y.productId;
  yaourtVariant = y.variantId;
  await updateVariantBarcode(db, laitVariant, "3001234567893", biz.admin.permissions);
});

afterAll(() => releaseDevices());

describe("Étiquettes de rayon : données", () => {
  it("prix TTC du produit, code-barres seulement s'il existe", async () => {
    const rows = await listShelfLabelCandidates(device.db!, { today: iso(0) });
    const lait1 = rows.find((r) => r.variantId === laitVariant)!;
    const riz1 = rows.find((r) => r.variantId === rizVariant)!;
    expect(lait1).toMatchObject({ price: 500, barcode: "3001234567893", markdown: null, changed: false });
    expect(riz1).toMatchObject({ price: 800, barcode: null, markdown: null });
  });

  it("un prix propre à la variante (priceOverride) remplace le prix du produit", async () => {
    const db = device.db!;
    await db.update(schema.productVariants).set({ priceOverride: 900 }).where(eq(schema.productVariants.id, rizVariant));
    const rows = await listShelfLabelCandidates(db, { today: iso(0) });
    expect(rows.find((r) => r.variantId === rizVariant)!.price).toBe(900);
    await db.update(schema.productVariants).set({ priceOverride: null }).where(eq(schema.productVariants.id, rizVariant));
  });

  it("une démarque active donne le prix barré et le prix démarqué ; une démarque expirée n'en donne pas", async () => {
    const db = device.db!;
    const promo = await createPromotion(
      db,
      { name: "Démarque Yaourt", scope: "product", discountPercent: 30, startDate: iso(-1), endDate: iso(2), productIds: [yaourt] },
      biz.admin.permissions,
    );
    await db.insert(schema.supermarketMarkdowns).values({ productId: yaourt, promotionId: promo.id, percent: 30, expiryDate: iso(2) });
    const expired = await createPromotion(
      db,
      { name: "Vieille démarque", scope: "product", discountPercent: 50, startDate: iso(-10), endDate: iso(-5), productIds: [riz] },
      biz.admin.permissions,
    );
    await db.insert(schema.supermarketMarkdowns).values({ productId: riz, promotionId: expired.id, percent: 50, expiryDate: iso(-5) });

    const rows = await listShelfLabelCandidates(db, { today: iso(0) });
    expect(rows.find((r) => r.variantId === yaourtVariant)!.markdown).toEqual({
      percent: 30,
      markdownPrice: 210,
      promotionName: "Démarque Yaourt",
    });
    expect(rows.find((r) => r.variantId === rizVariant)!.markdown).toBeNull();
  });

  it("prix changé depuis une date : seul un changement de prix de vente compte", async () => {
    const db = device.db!;
    // Changement de nom seul : ne doit PAS être signalé comme changement de prix.
    await updateProduct(db, riz, { name: "Riz long", updatedBy: biz.admin.id }, biz.admin.permissions);
    // Changement de prix de vente : signalé.
    await updateProduct(db, lait, { salePrice: 550, updatedBy: biz.admin.id }, biz.admin.permissions);

    const changes = await getProductPriceChangesSince(db, iso(0));
    expect([...changes.keys()]).toEqual([lait]);
    expect(changes.get(lait)).toBe(iso(0));

    const rows = await listShelfLabelCandidates(db, { today: iso(0), changedSince: iso(0) });
    expect(rows.filter((r) => r.changed).map((r) => r.variantId)).toEqual([laitVariant]);
    expect(rows.find((r) => r.variantId === laitVariant)).toMatchObject({ price: 550, changed: true, changedOn: iso(0) });

    // Depuis demain : aucun changement n'est dans la période.
    const later = await listShelfLabelCandidates(db, { today: iso(0), changedSince: iso(1) });
    expect(later.some((r) => r.changed)).toBe(false);
  });

  it("sans date demandée, rien n'est marqué comme modifié", async () => {
    const rows = await listShelfLabelCandidates(device.db!, { today: iso(0) });
    expect(rows.some((r) => r.changed)).toBe(false);
  });

  it("une variante désactivée n'est pas proposée", async () => {
    const db = device.db!;
    await db.update(schema.productVariants).set({ isActive: false }).where(eq(schema.productVariants.id, yaourtVariant));
    const rows = await listShelfLabelCandidates(db, { today: iso(0) });
    expect(rows.some((r) => r.variantId === yaourtVariant)).toBe(false);
    await db.update(schema.productVariants).set({ isActive: true }).where(eq(schema.productVariants.id, yaourtVariant));
  });
});

describe("Étiquettes de rayon : calculs purs", () => {
  it("prix démarqué arrondi au centime (roundMoney)", () => {
    expect(markdownPriceFor(1000, 30)).toBe(700);
    expect(markdownPriceFor(333, 50)).toBe(166.5);
  });

  it("nom de variante : attributs ajoutés, repli sur le nom du produit", () => {
    expect(shelfLabelName("Riz", null)).toBe("Riz");
    expect(shelfLabelName("Riz", '{"taille":"1 kg","vide":""}')).toBe("Riz (1 kg)");
    expect(shelfLabelName("Riz", "pas du json")).toBe("Riz");
  });
});

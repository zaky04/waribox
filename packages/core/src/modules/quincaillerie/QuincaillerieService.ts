import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, eq, ne } from "drizzle-orm";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { registerBarcodeCheck } from "../../services/barcodeExtensions";
import { registerPurchaseUnits } from "../../services/purchaseUnits";
import { registerPriceRule } from "../../services/saleExtensions";
import { getSettings } from "../../services/SettingsService";
import { authorizedUnitPrice, hasPackagings, totalsByVariant, type HardwarePricing } from "./pricing";

// Module « Quincaillerie », ouvert aussi à la boutique et au supermarché (`hasPackagings`) : conditionnements (carton, paquet, rouleau) et prix de gros à partir d'une quantité, sur un
// stock unique tenu en unité de base. Vendre un carton = vendre `factor` unités de la variante à `price / factor`.
// Réglages réservés au Maître (tables incluses dans l'instantané). Fixer un prix sous le catalogue est une décision de
// prix : droit `edit_product_prices` et, au-delà du seuil, approbation (comme un changement de prix de produit).

export type Packaging = typeof schema.quincailleriePackagings.$inferSelect;
export type Wholesale = typeof schema.quincaillerieWholesale.$inferSelect;

export async function getHardwarePricing(db: Database): Promise<{ packagings: Packaging[]; wholesale: Wholesale[] }> {
  const [packagings, wholesale] = await Promise.all([
    db.select().from(schema.quincailleriePackagings),
    db.select().from(schema.quincaillerieWholesale),
  ]);
  return { packagings, wholesale };
}

// Contrôle de la vente : sans cette règle, un prix sous le catalogue exigerait un responsable. Seulement pour une
// activité à conditionnements : des prix laissés par une activité précédente n'autorisent rien.
registerPriceRule("quincaillerie", async (db, lines, { customerId }) => {
  const { sectorType } = await getSettings(db);
  if (!hasPackagings(sectorType)) return lines.map(() => null);
  const pricing: HardwarePricing = await getHardwarePricing(db);
  const totals = totalsByVariant(lines);
  // La marque « professionnel » n'a d'effet qu'en quincaillerie (la seule à la proposer sur la fiche et à la caisse).
  const customer =
    sectorType !== "quincaillerie" || customerId == null
      ? undefined
      : await db.select({ isProfessional: schema.customers.isProfessional }).from(schema.customers).where(eq(schema.customers.id, customerId)).get();
  const professional = customer?.isProfessional ?? false;
  return lines.map((line) => authorizedUnitPrice(pricing, line, totals.get(line.variantId)!, professional));
});

// Les mêmes conditionnements servent à saisir les achats (« 5 cartons »), convertis en unités de base par la page Achats.
registerPurchaseUnits("quincaillerie", async (db) => {
  if (!hasPackagings((await getSettings(db)).sectorType)) return [];
  const rows = await db.select().from(schema.quincailleriePackagings);
  return rows.map(({ id, variantId, name, factor, price }) => ({ id, variantId, name, factor, price }));
});

// Un produit ne doit pas reprendre le code-barres d'un carton : la caisse lit d'abord les produits et vendrait une
// pièce au lieu du carton.
registerBarcodeCheck("quincaillerie", async (db, barcode) => {
  if (!hasPackagings((await getSettings(db)).sectorType)) return;
  const pack = await db.select().from(schema.quincailleriePackagings).where(eq(schema.quincailleriePackagings.barcode, barcode)).get();
  if (pack) throw new Error(t("quincaillerie.errors.barcodeTaken"));
});

async function catalogPrice(db: Database, variantId: number): Promise<number> {
  const row = await db
    .select({ override: schema.productVariants.priceOverride, salePrice: schema.products.salePrice })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.productVariants.id, variantId))
    .get();
  if (!row) throw new Error(t("quincaillerie.errors.productNotFound"));
  return row.override ?? row.salePrice;
}

function requirePriceRights(permissions: PermissionSet) {
  requirePermission(permissions, "manage_products");
  requirePermission(permissions, "edit_product_prices");
}

export interface PackagingInput {
  /** Présent = modification. */
  id?: number;
  variantId: number;
  name: string;
  /** Unités de base contenues. */
  factor: number;
  /** Prix TTC du conditionnement entier. */
  price: number;
  barcode?: string | null;
  userId?: number;
  approval?: ApprovalInput;
}

export async function savePackaging(db: Database, input: PackagingInput, actingPermissions: PermissionSet): Promise<Packaging> {
  assertMasterOnly("catalog");
  requirePriceRights(actingPermissions);
  const name = input.name.trim();
  if (!name) throw new Error(t("quincaillerie.errors.nameRequired"));
  if (!(Number.isFinite(input.factor) && input.factor > 0)) throw new Error(t("quincaillerie.errors.factorInvalid"));
  if (!(Number.isFinite(input.price) && input.price > 0)) throw new Error(t("quincaillerie.errors.priceInvalid"));
  const barcode = input.barcode?.trim() || null;
  const reduction = (await catalogPrice(db, input.variantId)) * input.factor - input.price;
  // Approbation hors transaction (un PIN faux doit laisser son compteur d'essais).
  const approvedBy =
    reduction > 0.01
      ? await requireApproval(db, { kind: "price", amount: reduction, userId: input.userId, actingPermissions, approval: input.approval })
      : null;
  return withTransaction(async () => {
    if (barcode) {
      const onVariant = await db.select().from(schema.productVariants).where(eq(schema.productVariants.barcode, barcode)).get();
      const onPack = await db
        .select()
        .from(schema.quincailleriePackagings)
        .where(
          input.id == null
            ? eq(schema.quincailleriePackagings.barcode, barcode)
            : and(eq(schema.quincailleriePackagings.barcode, barcode), ne(schema.quincailleriePackagings.id, input.id)),
        )
        .get();
      if (onVariant || onPack) throw new Error(t("quincaillerie.errors.barcodeTaken"));
    }
    const values = { variantId: input.variantId, name, factor: input.factor, price: input.price, barcode };
    const saved =
      input.id == null
        ? await db.insert(schema.quincailleriePackagings).values(values).returning().get()
        : await db.update(schema.quincailleriePackagings).set(values).where(eq(schema.quincailleriePackagings.id, input.id)).returning().get();
    if (!saved) throw new Error(t("quincaillerie.errors.packagingNotFound"));
    await logAction(db, {
      userId: input.userId,
      action: "quincaillerie_packaging",
      entity: "product_variant",
      entityId: input.variantId,
      metadata: { name, factor: input.factor, price: input.price, ...(approvedBy != null ? { approvedBy } : {}) },
    });
    return saved;
  });
}

export async function removePackaging(db: Database, id: number, actingPermissions: PermissionSet, userId?: number) {
  assertMasterOnly("catalog");
  requirePriceRights(actingPermissions);
  await db.delete(schema.quincailleriePackagings).where(eq(schema.quincailleriePackagings.id, id));
  await logAction(db, { userId, action: "quincaillerie_packaging_removed", entity: "packaging", entityId: id });
}

export interface WholesaleInput {
  variantId: number;
  /** Quantité (unités de base) à partir de laquelle le prix de gros s'applique. */
  minQuantity: number;
  unitPrice: number;
  userId?: number;
  approval?: ApprovalInput;
}

export async function setWholesalePrice(db: Database, input: WholesaleInput, actingPermissions: PermissionSet): Promise<Wholesale> {
  assertMasterOnly("catalog");
  requirePriceRights(actingPermissions);
  if (!(Number.isFinite(input.minQuantity) && input.minQuantity > 0)) throw new Error(t("quincaillerie.errors.minQuantityInvalid"));
  if (!(Number.isFinite(input.unitPrice) && input.unitPrice > 0)) throw new Error(t("quincaillerie.errors.priceInvalid"));
  const retail = await catalogPrice(db, input.variantId);
  if (input.unitPrice >= retail) throw new Error(t("quincaillerie.errors.wholesaleNotLower"));
  const approvedBy = await requireApproval(db, {
    kind: "price",
    amount: retail - input.unitPrice,
    userId: input.userId,
    actingPermissions,
    approval: input.approval,
  });
  return withTransaction(async () => {
    const values = { variantId: input.variantId, minQuantity: input.minQuantity, unitPrice: input.unitPrice };
    const saved = await db
      .insert(schema.quincaillerieWholesale)
      .values(values)
      .onConflictDoUpdate({ target: schema.quincaillerieWholesale.variantId, set: values })
      .returning()
      .get();
    await logAction(db, {
      userId: input.userId,
      action: "quincaillerie_wholesale",
      entity: "product_variant",
      entityId: input.variantId,
      metadata: { minQuantity: input.minQuantity, unitPrice: input.unitPrice, ...(approvedBy != null ? { approvedBy } : {}) },
    });
    return saved;
  });
}

export async function removeWholesalePrice(db: Database, variantId: number, actingPermissions: PermissionSet, userId?: number) {
  assertMasterOnly("catalog");
  requirePriceRights(actingPermissions);
  await db.delete(schema.quincaillerieWholesale).where(eq(schema.quincaillerieWholesale.variantId, variantId));
  await logAction(db, { userId, action: "quincaillerie_wholesale_removed", entity: "product_variant", entityId: variantId });
}

import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { eq, inArray } from "drizzle-orm";
import { sortSizes, readGridAttributes, gridLabel } from "../../domain/variantGrid";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount, assertValidTaxRate } from "../../domain/validation";
import { logAction } from "../../services/AuditService";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { ensureVariantBarcode } from "../../services/ProductsService";
import { getStockLevels, recordMovement } from "../../services/StockService";

// Module « Habillement / chaussures » : un article = un produit du catalogue dont chaque case (taille × couleur) est une
// variante ordinaire — stock, code-barres, achats, vente et rapports restent ceux du cœur. La première case réutilise la
// variante de base du produit (pas de variante orpheline sans taille). Écritures réservées au Maître.

export const HABILLEMENT_MODULE_ID = "habillement";

export interface ClothingCellInput {
  size?: string;
  color?: string;
  barcode?: string;
  /** Stock de départ, ou quantité ajoutée pour une case existante. */
  quantity?: number;
}

export interface CreateClothingArticleInput {
  name: string;
  categoryId?: number;
  purchasePrice: number;
  salePrice: number;
  taxRate?: number;
  lowStockThreshold?: number;
  cells: ClothingCellInput[];
  /** Emplacement du stock de départ (obligatoire si une quantité est saisie). */
  locationId?: number;
  /** Générer un code-barres interne pour les cases qui n'en ont pas. */
  generateBarcodes?: boolean;
  /** Prix TTC propres à une taille (toutes couleurs) ; null = prix de l'article. */
  sizePrices?: SizePrices;
  userId: number;
  approval?: ApprovalInput;
}

export type SizePrices = Record<string, number | null>;

export interface AddClothingCellsInput {
  productId: number;
  cells: ClothingCellInput[];
  locationId?: number;
  generateBarcodes?: boolean;
  sizePrices?: SizePrices;
  userId: number;
  approval?: ApprovalInput;
}

interface CleanCell {
  size: string;
  color: string;
  barcode: string;
  quantity: number;
}

const cellKey = (size: string | undefined, color: string | undefined) =>
  `${(size ?? "").trim().toLowerCase()}|${(color ?? "").trim().toLowerCase()}`;

const sizeKey = (size: string | undefined) => (size ?? "").trim().toLowerCase();

function cleanSizePrices(prices: SizePrices | undefined): Map<string, number | null> {
  const out = new Map<string, number | null>();
  for (const [size, price] of Object.entries(prices ?? {})) {
    if (price !== null) assertValidAmount(price, { allowZero: true });
    out.set(sizeKey(size), price);
  }
  return out;
}

// Écrit le prix de chaque taille sur ses cases. Un prix égal à celui de l'article n'est pas gardé : la case suivra
// les changements de prix de l'article.
async function writeSizePrices(db: Database, productId: number, salePrice: number, prices: Map<string, number | null>) {
  if (prices.size === 0) return;
  const variants = await db.select().from(schema.productVariants).where(eq(schema.productVariants.productId, productId));
  for (const variant of variants) {
    const size = readGridAttributes(variant.attributes).taille;
    if (size === undefined || !prices.has(sizeKey(size))) continue;
    const price = prices.get(sizeKey(size))!;
    const override = price === null || Math.abs(price - salePrice) < 0.001 ? null : price;
    if (override === variant.priceOverride) continue;
    await db.update(schema.productVariants).set({ priceOverride: override }).where(eq(schema.productVariants.id, variant.id)).run();
  }
}

// Plus grand écart de prix qu'une saisie par taille applique à un article existant (cases nouvelles comprises).
async function sizePriceChange(db: Database, productId: number, salePrice: number, prices: Map<string, number | null>, cells: CleanCell[]) {
  if (prices.size === 0) return 0;
  const variants = await db.select().from(schema.productVariants).where(eq(schema.productVariants.productId, productId));
  const current = variants.map((v) => ({ size: readGridAttributes(v.attributes).taille, price: v.priceOverride ?? salePrice }));
  const added = cells.map((c) => ({ size: c.size || undefined, price: salePrice }));
  return [...current, ...added].reduce(
    (max, { size, price }) => (size === undefined || !prices.has(sizeKey(size)) ? max : Math.max(max, Math.abs((prices.get(sizeKey(size)) ?? salePrice) - price))),
    0,
  );
}

function cleanCells(cells: ClothingCellInput[], pricesOnly = false): CleanCell[] {
  const out = cells.map((c) => ({
    size: (c.size ?? "").trim(),
    color: (c.color ?? "").trim(),
    barcode: (c.barcode ?? "").trim(),
    quantity: c.quantity ?? 0,
  }));
  if (out.length === 0 && !pricesOnly) throw new Error(t("habillement.errors.cellRequired"));
  const seen = new Set<string>();
  const barcodes = new Set<string>();
  for (const c of out) {
    if (!c.size && !c.color) throw new Error(t("habillement.errors.sizeOrColorRequired"));
    if (!Number.isInteger(c.quantity) || c.quantity < 0) throw new Error(t("habillement.errors.quantityInvalid"));
    const key = cellKey(c.size, c.color);
    if (seen.has(key)) throw new Error(t("habillement.errors.duplicateCell", { cell: [c.size, c.color].filter(Boolean).join(" / ") }));
    seen.add(key);
    if (c.barcode) {
      if (barcodes.has(c.barcode)) throw new Error(t("habillement.errors.duplicateBarcode", { code: c.barcode }));
      barcodes.add(c.barcode);
    }
  }
  return out;
}

async function assertBarcodesFree(db: Database, cells: CleanCell[]) {
  const codes = cells.map((c) => c.barcode).filter(Boolean);
  if (codes.length === 0) return;
  const taken = await db
    .select({ barcode: schema.productVariants.barcode })
    .from(schema.productVariants)
    .where(inArray(schema.productVariants.barcode, codes))
    .get();
  if (taken) throw new Error(t("habillement.errors.duplicateBarcode", { code: taken.barcode }));
}

const attributesOf = (cell: CleanCell) =>
  JSON.stringify({ ...(cell.size ? { taille: cell.size } : {}), ...(cell.color ? { couleur: cell.color } : {}) });

// Stock de départ : une entrée manuelle, donc droit dédié et approbation sur la valeur TOTALE (découper par case ne doit
// pas permettre de passer sous le seuil). Vérifié avant la transaction (le compteur d'essais du PIN doit survivre).
async function approveStockEntry(
  db: Database,
  input: { userId: number; locationId?: number; approval?: ApprovalInput },
  cells: CleanCell[],
  purchasePrice: number,
  actingPermissions: PermissionSet,
): Promise<number | null> {
  const units = cells.reduce((sum, c) => sum + c.quantity, 0);
  if (units === 0) return null;
  requirePermission(actingPermissions, "manage_stock");
  if (input.locationId == null) throw new Error(t("habillement.errors.locationRequired"));
  return requireApproval(db, { kind: "stock", amount: units * purchasePrice, userId: input.userId, actingPermissions, approval: input.approval });
}

async function writeCell(
  db: Database,
  cell: CleanCell,
  variantId: number,
  input: { locationId?: number; generateBarcodes?: boolean; userId: number },
  approvedBy: number | null,
) {
  if (cell.quantity > 0) {
    await recordMovement(db, {
      variantId,
      locationId: input.locationId!,
      quantityDelta: cell.quantity,
      movementType: "adjustment",
      referenceType: "manual",
      userId: input.userId,
      note: t("habillement.stockNote"),
      approvedBy: approvedBy ?? undefined,
    });
  }
  if (!cell.barcode && input.generateBarcodes) await ensureVariantBarcode(db, variantId);
}

/** Article et toute sa grille, d'un seul tenant : tout ou rien. */
export async function createClothingArticle(db: Database, input: CreateClothingArticleInput, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const name = input.name.trim();
  if (!name) throw new Error(t("habillement.errors.nameRequired"));
  assertValidAmount(input.purchasePrice, { allowZero: true });
  assertValidAmount(input.salePrice, { allowZero: true });
  assertValidTaxRate(input.taxRate);
  const cells = cleanCells(input.cells);
  // À la création, le prix par taille se fixe comme le prix de l'article lui-même (aucun prix antérieur à protéger).
  const prices = cleanSizePrices(input.sizePrices);
  const approvedBy = await approveStockEntry(db, input, cells, input.purchasePrice, actingPermissions);

  return withTransaction(async () => {
    await assertBarcodesFree(db, cells);
    const product = await db
      .insert(schema.products)
      .values({
        name,
        categoryId: input.categoryId ?? null,
        hasVariants: true,
        attributeSchema: JSON.stringify([{ key: "taille" }, { key: "couleur" }]),
        purchasePrice: input.purchasePrice,
        salePrice: input.salePrice,
        taxRate: input.taxRate ?? null,
        lowStockThreshold: input.lowStockThreshold ?? 5,
      })
      .returning()
      .get();
    for (const cell of cells) {
      const variant = await db
        .insert(schema.productVariants)
        .values({ productId: product.id, attributes: attributesOf(cell), barcode: cell.barcode || null })
        .returning()
        .get();
      await writeCell(db, cell, variant.id, input, approvedBy);
    }
    await writeSizePrices(db, product.id, input.salePrice, prices);
    await logAction(db, {
      userId: input.userId,
      action: "create_product",
      entity: "product",
      entityId: product.id,
      metadata: { name, salePrice: input.salePrice, cells: cells.length, approvedBy },
    });
    return product;
  });
}

/**
 * Complète la grille d'un article : nouvelles tailles ou couleurs, et quantités ajoutées aux cases existantes. Sert aussi à
 * décliner un produit resté sans taille, tant qu'il n'a ni mouvement de stock ni vente.
 */
export async function addClothingCells(db: Database, input: AddClothingCellsInput, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const prices = cleanSizePrices(input.sizePrices);
  const cells = cleanCells(input.cells, prices.size > 0);
  const product = await db.select().from(schema.products).where(eq(schema.products.id, input.productId)).get();
  if (!product) throw new Error(t("coreErrors.products.notFound"));
  const approvedBy = await approveStockEntry(db, input, cells, product.purchasePrice, actingPermissions);
  // Changer le prix d'un article existant : mêmes droit et seuil que sur la page Produits.
  const priceChange = await sizePriceChange(db, product.id, product.salePrice, prices, cells);
  let priceApprovedBy: number | null = null;
  if (priceChange > 0.001) {
    requirePermission(actingPermissions, "edit_product_prices");
    priceApprovedBy = await requireApproval(db, { kind: "price", amount: priceChange, userId: input.userId, actingPermissions, approval: input.approval });
  }

  return withTransaction(async () => {
    const variants = await db.select().from(schema.productVariants).where(eq(schema.productVariants.productId, input.productId));
    const byKey = new Map<string, (typeof variants)[number]>();
    for (const v of variants) {
      const a = readGridAttributes(v.attributes);
      if (a.taille || a.couleur) byKey.set(cellKey(a.taille, a.couleur), v);
    }
    // Produit sans grille : sa variante de base devient la première case, si rien ne s'y rattache encore.
    let spare: (typeof variants)[number] | undefined;
    if (byKey.size === 0) {
      const base = variants.find((v) => v.parentVariantId == null);
      const used =
        base &&
        ((await db.select({ id: schema.stockMovements.id }).from(schema.stockMovements).where(eq(schema.stockMovements.variantId, base.id)).get()) ||
          (await db.select({ id: schema.saleItems.id }).from(schema.saleItems).where(eq(schema.saleItems.variantId, base.id)).get()));
      if (!base || used || variants.length > 1) throw new Error(t("habillement.errors.cannotGrid"));
      spare = base;
      await db.update(schema.products).set({ hasVariants: true }).where(eq(schema.products.id, input.productId)).run();
    }
    const fresh = cells.filter((c) => !byKey.has(cellKey(c.size, c.color)));
    // Codes nouveaux ou changés seulement : une case garde le sien sans se heurter à elle-même.
    await assertBarcodesFree(db, cells.filter((c) => c.barcode && c.barcode !== byKey.get(cellKey(c.size, c.color))?.barcode));

    for (const cell of cells) {
      const existing = byKey.get(cellKey(cell.size, cell.color));
      if (existing) {
        // Un code saisi remplace celui de la case ; vide, elle garde le sien.
        if (cell.barcode && cell.barcode !== existing.barcode) {
          await db.update(schema.productVariants).set({ barcode: cell.barcode }).where(eq(schema.productVariants.id, existing.id)).run();
        }
        await writeCell(db, { ...cell, barcode: cell.barcode || (existing.barcode ?? "") }, existing.id, input, approvedBy);
        continue;
      }
      let variantId: number;
      if (spare) {
        variantId = spare.id;
        await db
          .update(schema.productVariants)
          .set({ attributes: attributesOf(cell), barcode: cell.barcode || spare.barcode })
          .where(eq(schema.productVariants.id, spare.id))
          .run();
        cell.barcode ||= spare.barcode ?? "";
        spare = undefined;
      } else {
        variantId = (
          await db
            .insert(schema.productVariants)
            .values({ productId: input.productId, attributes: attributesOf(cell), barcode: cell.barcode || null })
            .returning()
            .get()
        ).id;
      }
      await writeCell(db, cell, variantId, input, approvedBy);
    }
    await writeSizePrices(db, input.productId, product.salePrice, prices);
    await logAction(db, {
      userId: input.userId,
      action: "update_product",
      entity: "product",
      entityId: input.productId,
      metadata: {
        name: product.name,
        addedCells: fresh.length,
        units: cells.reduce((s, c) => s + c.quantity, 0),
        approvedBy,
        ...(priceChange > 0.001 ? { sizePrices: Object.fromEntries(prices), priceApprovedBy } : {}),
      },
    });
  });
}

export interface ClothingGridCell {
  variantId: number;
  size: string;
  color: string;
  label: string;
  barcode: string | null;
  price: number;
  quantity: number;
}

export interface ClothingArticle {
  productId: number;
  name: string;
  salePrice: number;
  sizes: string[];
  colors: string[];
  /** Tailles dont le prix diffère de celui de l'article. */
  sizePrices: Record<string, number>;
  cells: ClothingGridCell[];
  totalQuantity: number;
}

/** Articles en grille (au moins une variante avec taille ou couleur), stock de la boutique donnée. */
export async function listClothingArticles(db: Database, storeId?: number): Promise<ClothingArticle[]> {
  const [products, variants, levels] = await Promise.all([
    db.select().from(schema.products),
    db.select().from(schema.productVariants),
    getStockLevels(db, storeId),
  ]);
  const stock = new Map<number, number>();
  for (const l of levels) stock.set(l.variantId, (stock.get(l.variantId) ?? 0) + l.quantity);
  const out: ClothingArticle[] = [];
  for (const product of products) {
    if (!product.isActive) continue;
    const cells = variants
      .filter((v) => v.productId === product.id && v.isActive && gridLabel(v.attributes))
      .sort((a, b) => a.id - b.id)
      .map((v) => {
        const a = readGridAttributes(v.attributes);
        return {
          variantId: v.id,
          size: a.taille ?? "",
          color: a.couleur ?? "",
          label: gridLabel(v.attributes),
          barcode: v.barcode,
          price: v.priceOverride ?? product.salePrice,
          quantity: stock.get(v.id) ?? 0,
        };
      });
    if (cells.length === 0) continue;
    out.push({
      productId: product.id,
      name: product.name,
      salePrice: product.salePrice,
      sizes: sortSizes([...new Set(cells.map((c) => c.size))]),
      colors: [...new Set(cells.map((c) => c.color))],
      sizePrices: Object.fromEntries(cells.filter((c) => c.size && c.price !== product.salePrice).map((c) => [c.size, c.price])),
      cells,
      totalQuantity: cells.reduce((sum, c) => sum + c.quantity, 0),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

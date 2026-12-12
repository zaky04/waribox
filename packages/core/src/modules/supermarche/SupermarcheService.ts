import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { eq } from "drizzle-orm";
import { daysUntilExpiry, todayISO } from "../../domain/expiry";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { createPromotion } from "../../services/PromotionsService";
import {
  ensureLocationsForStore,
  getBatchRemainingMap,
  getSellableQuantity,
  getStockLevels,
  listExpiringBatches,
  transferStock,
} from "../../services/StockService";

// Module « Supermarché » — trois outils propres au métier, le stock restant celui de WariBox :
//  1. Balance : codes PLU et lecture des étiquettes code-barres de la balance (vente au poids).
//  2. Réassort : seuils par produit en rayon, remontée de la réserve vers la surface de vente.
//  3. Démarque : produits à péremption proche, remise suggérée par palier, lancée comme une promotion.
// Les réglages (PLU, seuils, démarques) sont réservés au Maître (assertMasterOnly) ; un transfert de réassort, lui,
// est un transfert de stock ordinaire (répliqué). `replenish` enchaîne des transferts qui ouvrent chacun leur
// transaction (non réentrante) : ne pas l'appeler depuis une transaction.

// ---------------------------------------------------------------------------
// 1. Balance
// ---------------------------------------------------------------------------

export type ScaleMode = "weight" | "price";

export interface ScaleLabel {
  plu: number;
  /** Poids en grammes (mode « weight ») ou montant (mode « price »), tel qu'imprimé sur l'étiquette. */
  value: number;
}

/** Chiffre de contrôle EAN-13 : vrai si les 13 chiffres sont cohérents. */
export function isValidEan13(code: string): boolean {
  if (!/^\d{13}$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(code[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10 === Number(code[12]);
}

/** Chiffre de contrôle à ajouter aux 12 premiers chiffres (utile pour les tests et pour imprimer des étiquettes). */
export function scaleCheckDigit(first12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  return String((10 - (sum % 10)) % 10);
}

/**
 * Lit une étiquette de balance EAN-13 « 2 PPPPP VVVVVV C » (préfixe 2, PLU sur 5 chiffres, poids en grammes ou montant
 * sur 6 chiffres, chiffre de contrôle). Renvoie null si le code n'a pas cette forme : l'appelant le traite alors
 * comme un code-barres de produit ordinaire.
 */
export function parseScaleBarcode(code: string): ScaleLabel | null {
  const clean = code.trim();
  if (!clean.startsWith("2") || !isValidEan13(clean)) return null;
  const plu = Number(clean.slice(1, 6));
  if (plu <= 0) return null;
  return { plu, value: Number(clean.slice(6, 12)) };
}

export interface ScaleLine {
  variantId: number;
  productId: number;
  productName: string;
  /** Quantité dans l'unité du produit (kg). */
  quantity: number;
  unitPrice: number;
  amount: number;
}

/**
 * Traduit une étiquette de balance en ligne de vente. Renvoie null si ce n'est pas une étiquette, ou si son PLU
 * n'est associé à aucun produit (le caissier verra alors « code inconnu »).
 */
export async function resolveScaleBarcode(db: Database, code: string, mode: ScaleMode = "weight"): Promise<ScaleLine | null> {
  const label = parseScaleBarcode(code);
  if (!label) return null;
  const link = await db.select().from(schema.supermarketPlu).where(eq(schema.supermarketPlu.plu, label.plu)).get();
  if (!link) return null;
  const variant = await db.select().from(schema.productVariants).where(eq(schema.productVariants.id, link.variantId)).get();
  if (!variant) return null;
  const product = await db.select().from(schema.products).where(eq(schema.products.id, variant.productId)).get();
  if (!product) return null;
  const unitPrice = variant.priceOverride ?? product.salePrice;
  let quantity: number;
  let amount: number;
  if (mode === "weight") {
    quantity = label.value / 1000;
    amount = roundMoney(quantity * unitPrice);
  } else {
    if (!(unitPrice > 0)) return null;
    amount = label.value;
    quantity = Math.round((amount / unitPrice) * 1000) / 1000;
  }
  if (!(quantity > 0)) return null;
  return { variantId: variant.id, productId: product.id, productName: product.name, quantity, unitPrice, amount };
}

export async function setPlu(db: Database, input: { variantId: number; plu: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  if (!(Number.isInteger(input.plu) && input.plu >= 1 && input.plu <= 99999)) throw new Error(t("supermarche.errors.pluRange"));
  return withTransaction(async () => {
    const variant = await db.select().from(schema.productVariants).where(eq(schema.productVariants.id, input.variantId)).get();
    if (!variant) throw new Error(t("supermarche.errors.productNotFound"));
    const taken = await db.select().from(schema.supermarketPlu).where(eq(schema.supermarketPlu.plu, input.plu)).get();
    if (taken && taken.variantId !== input.variantId) throw new Error(t("supermarche.errors.pluTaken"));
    const existing = await db.select().from(schema.supermarketPlu).where(eq(schema.supermarketPlu.variantId, input.variantId)).get();
    if (existing) {
      return db.update(schema.supermarketPlu).set({ plu: input.plu }).where(eq(schema.supermarketPlu.id, existing.id)).returning().get();
    }
    return db.insert(schema.supermarketPlu).values({ variantId: input.variantId, plu: input.plu }).returning().get();
  });
}

export async function removePlu(db: Database, variantId: number, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  await db.delete(schema.supermarketPlu).where(eq(schema.supermarketPlu.variantId, variantId));
}

export interface PluRow {
  variantId: number;
  plu: number;
  productName: string;
  unit: string;
  unitPrice: number;
}

export async function listPlu(db: Database): Promise<PluRow[]> {
  const [links, variants, products] = await Promise.all([
    db.select().from(schema.supermarketPlu),
    db.select().from(schema.productVariants),
    db.select().from(schema.products),
  ]);
  return links
    .map((l) => {
      const v = variants.find((x) => x.id === l.variantId);
      const p = v && products.find((x) => x.id === v.productId);
      return v && p ? { variantId: v.id, plu: l.plu, productName: p.name, unit: p.unit, unitPrice: v.priceOverride ?? p.salePrice } : null;
    })
    .filter((r): r is PluRow => r !== null)
    .sort((a, b) => a.plu - b.plu);
}

// ---------------------------------------------------------------------------
// 2. Réassort du rayon
// ---------------------------------------------------------------------------

export interface ShelfRuleInput {
  variantId: number;
  /** Sous ce niveau à la surface de vente, on réassortit. */
  minQuantity: number;
  /** Niveau visé après réassort. */
  targetQuantity: number;
}

export async function setShelfRule(db: Database, input: ShelfRuleInput, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_stock");
  if (!(Number.isFinite(input.minQuantity) && input.minQuantity >= 0)) throw new Error(t("supermarche.errors.minInvalid"));
  if (!(Number.isFinite(input.targetQuantity) && input.targetQuantity > input.minQuantity)) throw new Error(t("supermarche.errors.targetInvalid"));
  return withTransaction(async () => {
    const variant = await db.select().from(schema.productVariants).where(eq(schema.productVariants.id, input.variantId)).get();
    if (!variant) throw new Error(t("supermarche.errors.productNotFound"));
    const existing = await db.select().from(schema.supermarketShelfRules).where(eq(schema.supermarketShelfRules.variantId, input.variantId)).get();
    if (existing) {
      return db
        .update(schema.supermarketShelfRules)
        .set({ minQuantity: input.minQuantity, targetQuantity: input.targetQuantity })
        .where(eq(schema.supermarketShelfRules.id, existing.id))
        .returning()
        .get();
    }
    return db
      .insert(schema.supermarketShelfRules)
      .values({ variantId: input.variantId, minQuantity: input.minQuantity, targetQuantity: input.targetQuantity })
      .returning()
      .get();
  });
}

export async function removeShelfRule(db: Database, variantId: number, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_stock");
  await db.delete(schema.supermarketShelfRules).where(eq(schema.supermarketShelfRules.variantId, variantId));
}

export interface ShelfRuleRow {
  variantId: number;
  productName: string;
  minQuantity: number;
  targetQuantity: number;
}

export async function listShelfRules(db: Database): Promise<ShelfRuleRow[]> {
  const [rules, variants, products] = await Promise.all([
    db.select().from(schema.supermarketShelfRules),
    db.select().from(schema.productVariants),
    db.select().from(schema.products),
  ]);
  return rules
    .map((r) => {
      const v = variants.find((x) => x.id === r.variantId);
      const p = v && products.find((x) => x.id === v.productId);
      return p ? { variantId: r.variantId, productName: p.name, minQuantity: r.minQuantity, targetQuantity: r.targetQuantity } : null;
    })
    .filter((r): r is ShelfRuleRow => r !== null)
    .sort((a, b) => a.productName.localeCompare(b.productName));
}

export interface ReplenishmentLine {
  variantId: number;
  productName: string;
  shelfQuantity: number;
  minQuantity: number;
  targetQuantity: number;
  /** Disponible (non périmé) en réserve. */
  reserveAvailable: number;
  /** À remonter : écart au niveau visé, plafonné par la réserve. */
  quantity: number;
  /** La réserve ne suffit pas à atteindre le niveau visé. */
  short: boolean;
}

/** Produits sous leur seuil en rayon, avec la quantité à remonter de la réserve. Ne modifie rien. */
export async function getReplenishmentPlan(db: Database, storeId: number): Promise<ReplenishmentLine[]> {
  const locs = await ensureLocationsForStore(db, storeId);
  const [rules, levels] = await Promise.all([listShelfRules(db), getStockLevels(db, storeId)]);
  const today = todayISO();
  const lines: ReplenishmentLine[] = [];
  for (const rule of rules) {
    const shelf = levels.find((l) => l.variantId === rule.variantId && l.locationId === locs.surface_vente)?.quantity ?? 0;
    if (shelf >= rule.minQuantity) continue;
    const reserve = await getSellableQuantity(db, rule.variantId, locs.reserve, today);
    const need = rule.targetQuantity - shelf;
    const quantity = Math.max(0, Math.min(need, reserve.sellable));
    lines.push({
      variantId: rule.variantId,
      productName: rule.productName,
      shelfQuantity: shelf,
      minQuantity: rule.minQuantity,
      targetQuantity: rule.targetQuantity,
      reserveAvailable: reserve.sellable,
      quantity,
      short: reserve.sellable < need,
    });
  }
  return lines.sort((a, b) => a.productName.localeCompare(b.productName));
}

export interface ReplenishResult {
  moved: Array<{ variantId: number; quantity: number }>;
}

/**
 * Remonte de la réserve vers la surface de vente les quantités données (par défaut : tout le plan). Un transfert
 * ordinaire par ligne (lots FEFO et coûts conservés) ; si l'une échoue, les précédentes restent faites.
 */
export async function replenish(
  db: Database,
  input: { storeId: number; lines?: Array<{ variantId: number; quantity: number }>; userId?: number },
  actingPermissions: PermissionSet,
): Promise<ReplenishResult> {
  requirePermission(actingPermissions, "transfer_stock");
  const locs = await ensureLocationsForStore(db, input.storeId);
  const lines = input.lines ?? (await getReplenishmentPlan(db, input.storeId)).map((l) => ({ variantId: l.variantId, quantity: l.quantity }));
  const moved: ReplenishResult["moved"] = [];
  for (const line of lines) {
    if (!(line.quantity > 0)) continue;
    await transferStock(
      db,
      { variantId: line.variantId, fromLocationId: locs.reserve, toLocationId: locs.surface_vente, quantity: line.quantity, userId: input.userId },
      actingPermissions,
    );
    moved.push({ variantId: line.variantId, quantity: line.quantity });
  }
  return { moved };
}

// ---------------------------------------------------------------------------
// 3. Démarque des produits à péremption proche
// ---------------------------------------------------------------------------

export interface MarkdownTier {
  /** S'applique quand il reste au plus ce nombre de jours (0 = périme aujourd'hui). */
  maxDays: number;
  percent: number;
}

export const DEFAULT_MARKDOWN_TIERS: readonly MarkdownTier[] = [
  { maxDays: 1, percent: 50 },
  { maxDays: 3, percent: 30 },
  { maxDays: 7, percent: 15 },
];

/** Remise suggérée selon les jours restants ; null si aucun palier ne s'applique. */
export function markdownPercentFor(daysLeft: number, tiers: readonly MarkdownTier[] = DEFAULT_MARKDOWN_TIERS): number | null {
  const sorted = [...tiers].sort((a, b) => a.maxDays - b.maxDays);
  return sorted.find((tier) => daysLeft <= tier.maxDays)?.percent ?? null;
}

export interface MarkdownSuggestion {
  productId: number;
  productName: string;
  /** Péremption la plus proche (AAAA-MM-JJ) et jours restants. */
  expiryDate: string;
  daysLeft: number;
  /** Quantité en stock qui périme dans la fenêtre, et stock total du produit dans la boutique. */
  expiringQuantity: number;
  totalQuantity: number;
  suggestedPercent: number;
  unitPrice: number;
  /** Une remise est déjà en cours sur ce produit. */
  alreadyMarkedDown: boolean;
  /**
   * Vrai si TOUT le stock du produit périme dans la fenêtre. La remise est une promotion de produit (elle vaut pour
   * tous ses lots) : on ne la lance que dans ce cas, sinon on bradrait aussi les lots frais.
   */
  canApply: boolean;
}

export async function getMarkdownSuggestions(
  db: Database,
  storeId: number,
  options: { withinDays?: number; tiers?: readonly MarkdownTier[]; today?: string } = {},
): Promise<MarkdownSuggestion[]> {
  const today = options.today ?? todayISO();
  const within = options.withinDays ?? 7;
  const expiring = (await listExpiringBatches(db, within, storeId)).filter((e) => e.batch.expiryDate && e.batch.expiryDate >= today);
  if (expiring.length === 0) return [];
  const remaining = await getBatchRemainingMap(db, expiring.map((e) => e.batch.id));
  const [levels, variants, products, promos, links] = await Promise.all([
    getStockLevels(db, storeId),
    db.select().from(schema.productVariants),
    db.select().from(schema.products),
    db.select().from(schema.promotions),
    db.select().from(schema.promotionProducts),
  ]);
  const byProduct = new Map<number, { expiryDate: string; quantity: number }>();
  for (const { batch, variant } of expiring) {
    const qty = remaining.get(batch.id) ?? 0;
    const cur = byProduct.get(variant.productId);
    const expiry = batch.expiryDate!;
    byProduct.set(variant.productId, {
      expiryDate: cur && cur.expiryDate < expiry ? cur.expiryDate : expiry,
      quantity: (cur?.quantity ?? 0) + qty,
    });
  }
  const out: MarkdownSuggestion[] = [];
  for (const [productId, info] of byProduct) {
    const product = products.find((p) => p.id === productId);
    if (!product) continue;
    const variantIds = new Set(variants.filter((v) => v.productId === productId).map((v) => v.id));
    const total = levels.filter((l) => variantIds.has(l.variantId)).reduce((n, l) => n + l.quantity, 0);
    const daysLeft = daysUntilExpiry(info.expiryDate, today);
    const percent = markdownPercentFor(daysLeft, options.tiers);
    if (percent === null) continue;
    const marked = links.some((l) => l.productId === productId && promos.some((p) => p.id === l.promotionId && p.isActive && p.startDate <= today && today <= p.endDate));
    out.push({
      productId,
      productName: product.name,
      expiryDate: info.expiryDate,
      daysLeft,
      expiringQuantity: info.quantity,
      totalQuantity: total,
      suggestedPercent: percent,
      unitPrice: product.salePrice,
      alreadyMarkedDown: marked,
      canApply: !marked && info.quantity >= total - 1e-9,
    });
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft || a.productName.localeCompare(b.productName));
}

/**
 * Lance la démarque d'un produit : une promotion de produit d'aujourd'hui jusqu'à sa péremption. Refusée tant que
 * des lots frais du même produit seraient bradés avec (voir `canApply`).
 */
export async function applyMarkdown(
  db: Database,
  input: { productId: number; storeId: number; percent?: number; userId?: number; today?: string },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_promotions");
  const today = input.today ?? todayISO();
  const suggestion = (await getMarkdownSuggestions(db, input.storeId, { today })).find((s) => s.productId === input.productId);
  if (!suggestion) throw new Error(t("supermarche.errors.notExpiring"));
  if (suggestion.alreadyMarkedDown) throw new Error(t("supermarche.errors.alreadyMarkedDown"));
  if (!suggestion.canApply) throw new Error(t("supermarche.errors.freshStockMixed"));
  const percent = input.percent ?? suggestion.suggestedPercent;
  if (!(percent > 0 && percent <= 90)) throw new Error(t("supermarche.errors.percentRange"));
  const promotion = await createPromotion(
    db,
    {
      name: t("supermarche.markdown.promoName", { product: suggestion.productName }),
      scope: "product",
      discountPercent: percent,
      startDate: today,
      endDate: suggestion.expiryDate,
      productIds: [input.productId],
    },
    actingPermissions,
  );
  await db.insert(schema.supermarketMarkdowns).values({ productId: input.productId, promotionId: promotion.id, percent, expiryDate: suggestion.expiryDate });
  await logAction(db, { userId: input.userId, action: "supermarket_markdown", entity: "promotion", entityId: promotion.id, metadata: { productId: input.productId, percent } });
  return promotion;
}

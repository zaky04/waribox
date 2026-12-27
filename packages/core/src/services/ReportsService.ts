import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import { listAllVariants, listProducts } from "./ProductsService";
import { listSales } from "./SalesService";
import { localDayEndUtc, localDayStartUtc, utcToLocalDay } from "../domain/localDay";
import { getPaymentKind } from "../domain/paymentKinds";
import { byId, inChunks } from "../domain/periodReads";
import { getExtraSaleCosts } from "./saleExtensions";
import { invoiceDiscountFactor, roundMoney } from "../domain/money";
import { apportionTax } from "../domain/tax";

export interface DateRange {
  from: string;
  to: string;
}

function normalizeRange(range: DateRange): DateRange {
  const from = range.from.length === 10 ? localDayStartUtc(range.from) : range.from;
  const to = range.to.length === 10 ? localDayEndUtc(range.to) : range.to;
  return { from, to };
}

function dayKey(createdAt: string): string {
  return utcToLocalDay(createdAt);
}

function monthKey(createdAt: string): string {
  return utcToLocalDay(createdAt).slice(0, 7);
}

type SaleRow = typeof schema.sales.$inferSelect;
type SaleItemRow = typeof schema.saleItems.$inferSelect;

// Ligne remboursée, rattachée à sa vente d'origine. Les remboursements sont
// imputés à la DATE DU REMBOURSEMENT (comme une note de crédit : ils viennent en
// déduction de la période où ils sont faits, même si la vente est plus
// ancienne) — même règle que le rapport TVA (getTaxSummary).
export interface RefundLine {
  refundDate: string;
  quantity: number;
  total: number;
  restocked: boolean;
  sale: SaleRow;
  saleItem: SaleItemRow;
  // TVA contenue dans `total` (part de la TVA enregistrée sur le remboursement).
  tax?: number;
}

// Ce dont les rapports de ventes/marges ont besoin pour une période, lu par la base
// (index sur created_at) au lieu de relire tout l'historique puis filtrer en
// JavaScript : les ventes de la période, leurs lignes, et les lignes remboursées
// DANS la période (même si la vente d'origine est plus ancienne).
interface PeriodData {
  salesInRange: Map<number, SaleRow>;
  items: SaleItemRow[]; // lignes des ventes de la période
  refundLines: RefundLine[]; // remboursements de la période (boutique déjà filtrée)
  // Quantité vendue par (vente, variante) — pour les ventes de la période ET celles remboursées.
  qtyBySaleVariant: Map<string, number>;
  saleIds: number[]; // toutes les ventes concernées (période + remboursées)
  // Part payée d'une ligne des ventes de la période (remise sur la facture répartie).
  paidFactor: (saleId: number) => number;
  // TVA contenue dans une ligne des ventes de la période : sa part de la TVA enregistrée sur la vente.
  taxOfItem: (itemId: number) => number;
}

async function loadPeriodData(db: Database, range: DateRange, storeId?: number): Promise<PeriodData> {
  const conditions = [gte(schema.sales.createdAt, range.from), lte(schema.sales.createdAt, range.to)];
  if (storeId) conditions.push(eq(schema.sales.storeId, storeId));
  const periodSales = await db.select().from(schema.sales).where(and(...conditions));
  const salesInRange = new Map(periodSales.map((x) => [x.id, x] as const));
  const periodSaleIds = periodSales.map((x) => x.id);
  const items = await inChunks(periodSaleIds, (ids) => db.select().from(schema.saleItems).where(inArray(schema.saleItems.saleId, ids)));
  items.sort((a, b) => a.id - b.id); // même ordre qu'avant (utile quand deux produits sont à égalité)

  // Remboursements de la période → leurs lignes → les lignes de vente et ventes d'origine.
  const refunds = await db
    .select()
    .from(schema.refunds)
    .where(and(gte(schema.refunds.createdAt, range.from), lte(schema.refunds.createdAt, range.to)));
  const refundById = new Map(refunds.map((r) => [r.id, r] as const));
  const refundItems = await inChunks([...refundById.keys()], (ids) => db.select().from(schema.refundItems).where(inArray(schema.refundItems.refundId, ids)));
  const refundedItems = await inChunks([...new Set(refundItems.map((ri) => ri.saleItemId))], (ids) => db.select().from(schema.saleItems).where(inArray(schema.saleItems.id, ids)));
  const refundedItemById = new Map(refundedItems.map((i) => [i.id, i] as const));
  const refundedSaleIds = [...new Set(refundedItems.map((i) => i.saleId))];
  const refundedSales = await inChunks(refundedSaleIds, (ids) => db.select().from(schema.sales).where(inArray(schema.sales.id, ids)));
  const refundedSaleById = new Map(refundedSales.map((x) => [x.id, x] as const));
  // Toutes les lignes de ces ventes (pour répartir le coût au prorata des quantités).
  const missingSaleIds = refundedSaleIds.filter((id) => !salesInRange.has(id));
  const otherItems = await inChunks(missingSaleIds, (ids) => db.select().from(schema.saleItems).where(inArray(schema.saleItems.saleId, ids)));

  // La TVA de chaque remboursement répartie sur ses lignes.
  const itemsOfRefund = new Map<number, typeof refundItems>();
  for (const ri of refundItems) itemsOfRefund.set(ri.refundId, [...(itemsOfRefund.get(ri.refundId) ?? []), ri]);
  const refundTax = new Map<number, number>();
  for (const [refundId, lines] of itemsOfRefund) {
    const shares = apportionTax(refundById.get(refundId)?.taxTotal ?? 0, lines);
    lines.forEach((line, index) => refundTax.set(line.id, shares[index]!));
  }

  const refundLines: RefundLine[] = [];
  for (const ri of refundItems) {
    const refund = refundById.get(ri.refundId);
    const saleItem = refundedItemById.get(ri.saleItemId);
    const sale = saleItem ? refundedSaleById.get(saleItem.saleId) : undefined;
    if (!refund || !saleItem || !sale) continue;
    if (storeId && sale.storeId !== storeId) continue;
    refundLines.push({ refundDate: refund.createdAt, quantity: ri.quantity, total: ri.total, restocked: ri.restocked, sale, saleItem, tax: refundTax.get(ri.id) });
  }

  const itemsTotal = new Map<number, number>();
  for (const i of items) itemsTotal.set(i.saleId, (itemsTotal.get(i.saleId) ?? 0) + i.total);

  const itemsOfSale = new Map<number, SaleItemRow[]>();
  for (const i of items) itemsOfSale.set(i.saleId, [...(itemsOfSale.get(i.saleId) ?? []), i]);
  const itemTax = new Map<number, number>();
  for (const [saleId, lines] of itemsOfSale) {
    const shares = apportionTax(salesInRange.get(saleId)?.taxTotal ?? 0, lines);
    lines.forEach((line, index) => itemTax.set(line.id, shares[index]!));
  }

  return {
    salesInRange,
    paidFactor: (saleId) => invoiceDiscountFactor(salesInRange.get(saleId)?.discount ?? 0, itemsTotal.get(saleId) ?? 0),
    taxOfItem: (itemId) => itemTax.get(itemId) ?? 0,
    items,
    refundLines,
    qtyBySaleVariant: totalQuantityBySaleVariant([...items, ...otherItems]),
    saleIds: [...new Set([...periodSaleIds, ...refundedSaleIds])],
  };
}

export interface SalesSummary {
  totalRevenue: number;
  saleCount: number;
  averageBasket: number;
  byDay: { date: string; total: number }[];
}

// `userId` restreint aux ventes de ce caissier précis (voir DashboardPage —
// carte "Mes ventes") — indépendant de `storeId`, les deux se combinent.
export async function getSalesSummary(
  db: Database,
  range: DateRange,
  storeId?: number,
  userId?: number,
): Promise<SalesSummary> {
  const normalized = normalizeRange(range);
  // Filtré par la base (index sur created_at) : avant, TOUTES les ventes étaient
  // relues puis filtrées en JavaScript — trois fois à chaque visite de l'Accueil.
  const conditions = [gte(schema.sales.createdAt, normalized.from), lte(schema.sales.createdAt, normalized.to)];
  if (storeId) conditions.push(eq(schema.sales.storeId, storeId));
  if (userId) conditions.push(eq(schema.sales.userId, userId));
  const sales = await db.select().from(schema.sales).where(and(...conditions));

  let totalRevenue = sales.reduce((sum, s) => sum + s.total, 0);
  const saleCount = sales.length;

  const byDayMap = new Map<string, number>();
  for (const sale of sales) {
    const key = dayKey(sale.createdAt);
    byDayMap.set(key, (byDayMap.get(key) ?? 0) + sale.total);
  }

  // Chiffre d'affaires NET : on déduit les remboursements faits dans la période
  // (sur les ventes de ce magasin / ce vendeur), à la date du remboursement.
  const refunds = await db
    .select()
    .from(schema.refunds)
    .where(and(gte(schema.refunds.createdAt, normalized.from), lte(schema.refunds.createdAt, normalized.to)));
  const refundedSales = refunds.length > 0 ? await db.select().from(schema.sales).where(inArray(schema.sales.id, [...new Set(refunds.map((r) => r.saleId))])) : [];
  const saleById = new Map(refundedSales.map((x) => [x.id, x] as const));
  for (const refund of refunds) {
    const sale = saleById.get(refund.saleId);
    if (!sale) continue;
    if (storeId && sale.storeId !== storeId) continue;
    if (userId && sale.userId !== userId) continue;
    totalRevenue -= refund.total;
    const key = dayKey(refund.createdAt);
    byDayMap.set(key, (byDayMap.get(key) ?? 0) - refund.total);
  }
  const averageBasket = saleCount > 0 ? totalRevenue / saleCount : 0;
  const byDay = Array.from(byDayMap.entries())
    .map(([date, total]) => ({ date, total }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return { totalRevenue, saleCount, averageBasket, byDay };
}

export interface TopProduct {
  productId: number;
  name: string;
  quantity: number;
  revenue: number;
}

export async function getTopProducts(
  db: Database,
  range: DateRange,
  limit = 10,
  storeId?: number,
): Promise<TopProduct[]> {
  const normalized = normalizeRange(range);
  const [data, variants, products] = await Promise.all([loadPeriodData(db, normalized, storeId), listAllVariants(db), listProducts(db)]);
  const productOfVariant = productByVariantId(variants, products);

  const byProduct = new Map<number, { name: string; quantity: number; revenue: number }>();
  for (const item of data.items) {
    const product = productOfVariant.get(item.variantId);
    if (!product) continue;
    const existing = byProduct.get(product.id) ?? { name: product.name, quantity: 0, revenue: 0 };
    existing.quantity += item.quantity;
    existing.revenue += item.total * data.paidFactor(item.saleId);
    byProduct.set(product.id, existing);
  }
  // Net des remboursements de la période (quantités et revenu).
  for (const line of data.refundLines) {
    const product = productOfVariant.get(line.saleItem.variantId);
    if (!product) continue;
    const existing = byProduct.get(product.id) ?? { name: product.name, quantity: 0, revenue: 0 };
    existing.quantity -= line.quantity;
    existing.revenue -= line.total;
    byProduct.set(product.id, existing);
  }

  return Array.from(byProduct.entries())
    .map(([productId, v]) => ({ productId, ...v }))
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, limit);
}

type ProductRow = Awaited<ReturnType<typeof listProducts>>[number];
function productByVariantId(
  variants: Awaited<ReturnType<typeof listAllVariants>>,
  products: ProductRow[],
): Map<number, ProductRow> {
  const productById = new Map(products.map((p) => [p.id, p] as const));
  const map = new Map<number, ProductRow>();
  for (const v of variants) {
    const p = productById.get(v.productId);
    if (p) map.set(v.id, p);
  }
  return map;
}

export interface MarginsSummary {
  revenue: number;
  cost: number;
  margin: number;
  marginRate: number;
  byDay: { date: string; margin: number }[];
}

// Coût réel des marchandises vendues, calculé à partir des mouvements de
// stock liés à chaque vente et du coût du lot d'où ils proviennent
// (stock_batches.unitCost, renseigné par PurchasesService.createPurchase à
// l'achat) — plutôt que products.purchasePrice *actuel*, qui peut avoir
// changé depuis la vente. Repli sur ce prix actuel quand le mouvement n'a
// pas de lot connu ou que le lot n'a pas de coût renseigné (entrée de stock
// manuelle sans coût, ou vente antérieure à cette fonctionnalité — voir le
// commentaire sur stock_batches.unitCost).
//
// Regroupé par (vente, variante), pas directement par ligne de vente : les
// mouvements de stock ne référencent que la vente et la variante, pas la
// ligne exacte — si une même variante apparaît sur plusieurs lignes d'une
// même vente (rare), le coût du groupe est réparti au prorata des quantités
// via allocateCostByQuantityShare.
async function getCostOfGoodsSoldBySaleAndVariant(
  db: Database,
  saleIds: number[],
  variants: Awaited<ReturnType<typeof listAllVariants>>,
  products: Awaited<ReturnType<typeof listProducts>>,
): Promise<Map<string, number>> {
  // Seuls les mouvements des ventes de la période (et des ventes remboursées) sont lus.
  const movements = await inChunks(saleIds, (ids) =>
    db
      .select()
      .from(schema.stockMovements)
      .where(and(eq(schema.stockMovements.movementType, "sale"), eq(schema.stockMovements.referenceType, "sale"), inArray(schema.stockMovements.referenceId, ids))),
  );
  const batchIds = [...new Set(movements.map((m) => m.batchId).filter((id): id is number => id != null))];
  const batches = await inChunks(batchIds, (ids) => db.select().from(schema.stockBatches).where(inArray(schema.stockBatches.id, ids)));

  const batchCostById = new Map(batches.map((b) => [b.id, b.unitCost]));
  const purchasePriceByVariantId = new Map(
    [...productByVariantId(variants, products)].map(([variantId, p]) => [variantId, p.purchasePrice] as const),
  );

  const costBySaleVariant = new Map<string, number>();
  for (const m of movements) {
    if (m.referenceId == null) continue;
    const batchCost = m.batchId != null ? batchCostById.get(m.batchId) : undefined;
    const unitCost = batchCost ?? purchasePriceByVariantId.get(m.variantId) ?? 0;
    const key = `${m.referenceId}:${m.variantId}`;
    costBySaleVariant.set(key, (costBySaleVariant.get(key) ?? 0) + -m.quantityDelta * unitCost);
  }
  for (const extra of await getExtraSaleCosts(db, saleIds)) {
    const key = `${extra.saleId}:${extra.variantId}`;
    costBySaleVariant.set(key, (costBySaleVariant.get(key) ?? 0) + extra.cost);
  }
  return costBySaleVariant;
}

function totalQuantityBySaleVariant(
  items: { saleId: number; variantId: number; quantity: number }[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of items) {
    const key = `${item.saleId}:${item.variantId}`;
    map.set(key, (map.get(key) ?? 0) + item.quantity);
  }
  return map;
}

// Répartit le coût total d'un groupe (vente, variante) au prorata de la
// quantité d'une ligne de vente précise dans ce groupe — voir le commentaire
// sur getCostOfGoodsSoldBySaleAndVariant pour pourquoi ce prorata est
// nécessaire. `totalQuantity <= 0` ne devrait pas arriver (une ligne de
// vente implique forcément une quantité positive dans le groupe), géré par
// prudence plutôt que de diviser par zéro.
export function allocateCostByQuantityShare(
  totalCost: number,
  itemQuantity: number,
  totalQuantity: number,
): number {
  if (totalQuantity <= 0) return 0;
  return totalCost * (itemQuantity / totalQuantity);
}

// Coût de revient à annuler pour une ligne remboursée : seulement si l'article
// est revenu en stock vendable (sinon la marchandise est perdue, son coût reste
// une charge). Proportionnel à la quantité remboursée de la ligne d'origine.
export function refundedCost(
  line: RefundLine,
  costBySaleVariant: Map<string, number>,
  qtyBySaleVariant: Map<string, number>,
): number {
  if (!line.restocked || line.saleItem.quantity <= 0) return 0;
  const key = `${line.saleItem.saleId}:${line.saleItem.variantId}`;
  const itemCost = allocateCostByQuantityShare(
    costBySaleVariant.get(key) ?? 0,
    line.saleItem.quantity,
    qtyBySaleVariant.get(key) ?? line.saleItem.quantity,
  );
  return itemCost * (line.quantity / line.saleItem.quantity);
}

// Les marges sont HORS TAXE : revenu moins la TVA qu'il contient (la TVA est due à l'État, ce n'est pas un gain).
export async function getMarginsSummary(db: Database, range: DateRange, storeId?: number): Promise<MarginsSummary> {
  return (await computeMargins(db, range, storeId)).summary;
}

// `revenueTtc` (mêmes lignes, taxe comprise, plus les frais de livraison) sert au compte de résultat, qui retire la TVA
// déclarée de la période. Les frais ne sont pas dans les marges : ils ne portent sur aucun produit.
export async function computeMargins(
  db: Database,
  range: DateRange,
  storeId?: number,
): Promise<{ summary: MarginsSummary; revenueTtc: number }> {
  const normalized = normalizeRange(range);
  const [data, variants, products] = await Promise.all([loadPeriodData(db, normalized, storeId), listAllVariants(db), listProducts(db)]);
  const costBySaleVariant = await getCostOfGoodsSoldBySaleAndVariant(db, data.saleIds, variants, products);

  let revenue = 0;
  let revenueTtc = 0;
  let cost = 0;
  const byDayMap = new Map<string, number>();

  for (const item of data.items) {
    const sale = data.salesInRange.get(item.saleId);
    if (!sale) continue;

    const key = `${item.saleId}:${item.variantId}`;
    const itemPaid = (item.quantity * item.unitPrice - item.discount) * data.paidFactor(item.saleId);
    const itemRevenue = itemPaid - data.taxOfItem(item.id);
    const itemCost = allocateCostByQuantityShare(
      costBySaleVariant.get(key) ?? 0,
      item.quantity,
      data.qtyBySaleVariant.get(key) ?? item.quantity,
    );
    const itemMargin = itemRevenue - itemCost;

    revenueTtc += itemPaid;
    revenue += itemRevenue;
    cost += itemCost;

    const dayKeyValue = dayKey(sale.createdAt);
    byDayMap.set(dayKeyValue, (byDayMap.get(dayKeyValue) ?? 0) + itemMargin);
  }

  // Ce qu'une vente encaisse en plus de ses lignes (frais de livraison) : total - (lignes - remise).
  const linesTotal = new Map<number, number>();
  for (const item of data.items) linesTotal.set(item.saleId, (linesTotal.get(item.saleId) ?? 0) + item.total);
  for (const sale of data.salesInRange.values()) {
    const merchandise = roundMoney(Math.max(0, (linesTotal.get(sale.id) ?? 0) - sale.discount));
    revenueTtc += Math.max(0, roundMoney(sale.total - merchandise));
  }

  // Net des remboursements de la période : revenu et coût des articles remis en stock.
  for (const line of data.refundLines) {
    const lineCost = refundedCost(line, costBySaleVariant, data.qtyBySaleVariant);
    const lineRevenue = line.total - (line.tax ?? 0);
    revenueTtc -= line.total;
    revenue -= lineRevenue;
    cost -= lineCost;
    const key = dayKey(line.refundDate);
    byDayMap.set(key, (byDayMap.get(key) ?? 0) - (lineRevenue - lineCost));
  }

  const margin = revenue - cost;
  const marginRate = revenue > 0 ? (margin / revenue) * 100 : 0;
  const byDay = Array.from(byDayMap.entries())
    .map(([date, margin]) => ({ date, margin }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return { summary: { revenue, cost, margin, marginRate, byDay }, revenueTtc };
}

export interface ProductMarginBreakdown {
  productId: number;
  name: string;
  quantity: number;
  revenue: number;
  cost: number;
  margin: number;
  marginRate: number; // marge / revenu de CE produit, en %
  marginShare: number; // part de CE produit dans la marge totale, en %
  cumulativeShare: number; // part cumulée jusqu'à ce produit inclus (triés par marge décroissante), en %
  abcClass: "A" | "B" | "C";
}

// Analyse ABC (Pareto) appliquée à la marge plutôt qu'au chiffre d'affaires —
// identifie les produits qui contribuent le plus au PROFIT réel, pas
// seulement au volume de vente (un produit très vendu mais peu marginé peut
// être classé C ici alors qu'il serait en tête d'un classement par revenu).
// Classe A = jusqu'à 80% de la marge cumulée, B = jusqu'à 95%, C = le reste.
// Si la marge totale est nulle ou négative, la notion de "part de la marge"
// perd son sens : tous les produits sont alors classés C par défaut.
export async function getProductMarginsBreakdown(
  db: Database,
  range: DateRange,
  storeId?: number,
): Promise<ProductMarginBreakdown[]> {
  const normalized = normalizeRange(range);
  const [data, variants, products] = await Promise.all([loadPeriodData(db, normalized, storeId), listAllVariants(db), listProducts(db)]);
  const costBySaleVariant = await getCostOfGoodsSoldBySaleAndVariant(db, data.saleIds, variants, products);
  const productOfVariant = productByVariantId(variants, products);

  const byProduct = new Map<
    number,
    { name: string; quantity: number; revenue: number; cost: number }
  >();
  for (const item of data.items) {
    const product = productOfVariant.get(item.variantId);
    if (!product) continue;

    const key = `${item.saleId}:${item.variantId}`;
    const itemRevenue = (item.quantity * item.unitPrice - item.discount) * data.paidFactor(item.saleId) - data.taxOfItem(item.id);
    const itemCost = allocateCostByQuantityShare(
      costBySaleVariant.get(key) ?? 0,
      item.quantity,
      data.qtyBySaleVariant.get(key) ?? item.quantity,
    );

    const existing = byProduct.get(product.id) ?? {
      name: product.name,
      quantity: 0,
      revenue: 0,
      cost: 0,
    };
    existing.quantity += item.quantity;
    existing.revenue += itemRevenue;
    existing.cost += itemCost;
    byProduct.set(product.id, existing);
  }

  // Net des remboursements de la période.
  for (const line of data.refundLines) {
    const product = productOfVariant.get(line.saleItem.variantId);
    if (!product) continue;
    const existing = byProduct.get(product.id) ?? { name: product.name, quantity: 0, revenue: 0, cost: 0 };
    existing.quantity -= line.quantity;
    existing.revenue -= line.total - (line.tax ?? 0);
    existing.cost -= refundedCost(line, costBySaleVariant, data.qtyBySaleVariant);
    byProduct.set(product.id, existing);
  }

  const withMargin = Array.from(byProduct.entries())
    .map(([productId, v]) => ({
      productId,
      name: v.name,
      quantity: v.quantity,
      revenue: v.revenue,
      cost: v.cost,
      margin: v.revenue - v.cost,
      marginRate: v.revenue > 0 ? ((v.revenue - v.cost) / v.revenue) * 100 : 0,
    }))
    .sort((a, b) => b.margin - a.margin);

  const totalMargin = withMargin.reduce((sum, p) => sum + p.margin, 0);

  let cumulative = 0;
  return withMargin.map((p) => {
    const marginShare = totalMargin > 0 ? (p.margin / totalMargin) * 100 : 0;
    // Classé selon le cumul AVANT ce produit (pas après) : sinon un seul
    // produit dominant (ou celui qui fait franchir le seuil) atterrirait à
    // tort en C simplement parce que son propre cumul dépasse 80/95% — la
    // convention Pareto standard classe plutôt le produit qui FAIT franchir
    // le seuil dans la classe qu'il complète.
    const cumulativeBefore = cumulative;
    cumulative += marginShare;
    const abcClass: "A" | "B" | "C" =
      totalMargin <= 0 ? "C" : cumulativeBefore < 80 ? "A" : cumulativeBefore < 95 ? "B" : "C";
    return { ...p, marginShare, cumulativeShare: cumulative, abcClass };
  });
}

export interface TaxCollectedSummary {
  totalTaxCollected: number;
  salesTaxTotal: number;
  // TVA des tickets de service non annulés (pressing) : ils ne passent pas par `sales`.
  serviceTaxTotal: number;
  refundsTaxTotal: number;
  taxableRevenue: number;
  byDay: { date: string; taxCollected: number }[];
}

// TVA nette collectée sur la période : la TVA des ventes (déjà extraite du
// prix TTC dans sales.taxTotal, voir SalesService) et des tickets de service, moins la TVA rendue via
// les remboursements — jamais additionnée au prix, cf. le modèle TVA du
// module Paramètres.
export async function getTaxCollected(
  db: Database,
  range: DateRange,
  storeId?: number,
): Promise<TaxCollectedSummary> {
  const normalized = normalizeRange(range);
  // Filtré par la base (index sur created_at) : avant, toutes les ventes et tous les remboursements étaient relus.
  const saleConditions = [gte(schema.sales.createdAt, normalized.from), lte(schema.sales.createdAt, normalized.to)];
  if (storeId) saleConditions.push(eq(schema.sales.storeId, storeId));
  // Mêmes pièces que le bilan (getVatPosition) : un ticket compte à son dépôt, un ticket annulé ne compte pas.
  const ticketConditions = [isNull(schema.serviceOrders.cancelledAt), gte(schema.serviceOrders.createdAt, normalized.from), lte(schema.serviceOrders.createdAt, normalized.to)];
  if (storeId) ticketConditions.push(eq(schema.serviceOrders.storeId, storeId));
  const [salesInRange, ticketsInRange, refundsInPeriod] = await Promise.all([
    db.select().from(schema.sales).where(and(...saleConditions)),
    db.select().from(schema.serviceOrders).where(and(...ticketConditions)),
    db
      .select()
      .from(schema.refunds)
      .where(and(gte(schema.refunds.createdAt, normalized.from), lte(schema.refunds.createdAt, normalized.to))),
  ]);
  // Un remboursement n'a pas de storeId propre — on remonte à la vente
  // d'origine, dont il hérite forcément la boutique (voir RefundsService).
  let refundsInRange = refundsInPeriod;
  if (storeId) {
    const originals = await inChunks([...new Set(refundsInPeriod.map((r) => r.saleId))], (ids) =>
      db.select({ id: schema.sales.id, storeId: schema.sales.storeId }).from(schema.sales).where(inArray(schema.sales.id, ids)),
    );
    const storeBySale = new Map(originals.map((x) => [x.id, x.storeId] as const));
    refundsInRange = refundsInPeriod.filter((r) => storeBySale.get(r.saleId) === storeId);
  }

  const salesTaxTotal = salesInRange.reduce((sum, s) => sum + s.taxTotal, 0);
  const refundsTaxTotal = refundsInRange.reduce((sum, r) => sum + r.taxTotal, 0);
  const serviceTaxTotal = ticketsInRange.reduce((sum, o) => sum + o.taxTotal, 0);
  const taxableRevenue =
    salesInRange.reduce((sum, s) => sum + s.total, 0) +
    ticketsInRange.reduce((sum, o) => sum + o.total, 0) -
    refundsInRange.reduce((sum, r) => sum + r.total, 0);

  const byDayMap = new Map<string, number>();
  for (const sale of [...salesInRange, ...ticketsInRange]) {
    const key = dayKey(sale.createdAt);
    byDayMap.set(key, (byDayMap.get(key) ?? 0) + sale.taxTotal);
  }
  for (const refund of refundsInRange) {
    const key = dayKey(refund.createdAt);
    byDayMap.set(key, (byDayMap.get(key) ?? 0) - refund.taxTotal);
  }
  const byDay = Array.from(byDayMap.entries())
    .map(([date, taxCollected]) => ({ date, taxCollected }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    totalTaxCollected: salesTaxTotal + serviceTaxTotal - refundsTaxTotal,
    salesTaxTotal,
    serviceTaxTotal,
    refundsTaxTotal,
    taxableRevenue,
    byDay,
  };
}

export interface CashFlowByMonth {
  month: string;
  cashIn: number;
  cashOut: number;
  net: number;
}

export interface CashFlow {
  byMonth: CashFlowByMonth[];
}

// La trésorerie combine les 5 sources de mouvement d'argent réel : le
// paiement initial d'une vente/d'un achat/d'une dépense (table payments), et
// les remboursements différés de créances/dettes (tables dédiées, jamais
// répercutés dans payments — voir CreditsService/DebtsService).
export async function getCashFlow(db: Database, range: DateRange, storeId?: number): Promise<CashFlow> {
  const normalized = normalizeRange(range);
  // Seuls les mouvements de la période sont lus (index sur la date), remis dans l'ordre de saisie.
  const paymentConditions = [gte(schema.payments.createdAt, normalized.from), lte(schema.payments.createdAt, normalized.to)];
  if (storeId) paymentConditions.push(eq(schema.payments.storeId, storeId));
  const [payments, creditRepayments, debtPayments] = await Promise.all([
    db.select().from(schema.payments).where(and(...paymentConditions)).then(byId),
    db
      .select()
      .from(schema.creditRepayments)
      .where(and(gte(schema.creditRepayments.paidAt, normalized.from), lte(schema.creditRepayments.paidAt, normalized.to)))
      .then(byId),
    db
      .select()
      .from(schema.supplierDebtPayments)
      .where(and(gte(schema.supplierDebtPayments.paidAt, normalized.from), lte(schema.supplierDebtPayments.paidAt, normalized.to)))
      .then(byId),
  ]);
  // Les créances/dettes d'origine ne servent qu'à connaître la boutique.
  const [credits, debts] = storeId
    ? await Promise.all([
        inChunks([...new Set(creditRepayments.map((r) => r.creditId))], (ids) =>
          db.select().from(schema.customerCredits).where(inArray(schema.customerCredits.id, ids)),
        ),
        inChunks([...new Set(debtPayments.map((d) => d.debtId))], (ids) =>
          db.select().from(schema.supplierDebts).where(inArray(schema.supplierDebts.id, ids)),
        ),
      ])
    : [[], []];
  const creditsById = new Map(credits.map((c) => [c.id, c] as const));
  const debtsById = new Map(debts.map((d) => [d.id, d] as const));

  const byMonthMap = new Map<string, { cashIn: number; cashOut: number }>();

  const bump = (createdAt: string, cashIn: number, cashOut: number) => {
    const key = monthKey(createdAt);
    const existing = byMonthMap.get(key) ?? { cashIn: 0, cashOut: 0 };
    existing.cashIn += cashIn;
    existing.cashOut += cashOut;
    byMonthMap.set(key, existing);
  };

  for (const p of payments) {
    if (p.referenceType === "sale") bump(p.createdAt, p.amount, 0);
    else if (p.referenceType === "service_order") bump(p.createdAt, p.amount, 0);
    else if (p.referenceType === "purchase") bump(p.createdAt, 0, p.amount);
    else if (p.referenceType === "expense") bump(p.createdAt, 0, p.amount);
    // Remboursement client : argent rendu, donc sortie de trésorerie (déjà déduit
    // du tiroir-caisse par CashSessionService, mais absent de ce flux avant).
    else if (p.referenceType === "refund") bump(p.createdAt, 0, p.amount);
    // Types déclarés par un module (consigne…) : de l'argent réel qui entre/sort sans être du chiffre d'affaires.
    else {
      const flow = getPaymentKind(p.referenceType)?.cashFlow;
      if (flow === "in") bump(p.createdAt, p.amount, 0);
      else if (flow === "out") bump(p.createdAt, 0, p.amount);
    }
  }
  // Remboursements de créances/dettes : pas de storeId propre, hérité de la
  // créance/dette d'origine (voir CreditsService/DebtsService).
  for (const r of creditRepayments) {
    if (storeId && creditsById.get(r.creditId)?.storeId !== storeId) continue;
    bump(r.paidAt, r.amount, 0);
  }
  for (const d of debtPayments) {
    if (storeId && debtsById.get(d.debtId)?.storeId !== storeId) continue;
    bump(d.paidAt, 0, d.amount);
  }

  const byMonth = Array.from(byMonthMap.entries())
    .map(([month, v]) => ({ month, cashIn: v.cashIn, cashOut: v.cashOut, net: v.cashIn - v.cashOut }))
    .sort((a, b) => a.month.localeCompare(b.month));

  return { byMonth };
}

export interface CashFlowProjectionYear {
  year: number;
  projectedIn: number;
  projectedOut: number;
  projectedNet: number;
  cumulative: number;
}

export interface CashFlowProjection {
  years: number;
  growthRate: number;
  byYear: CashFlowProjectionYear[];
}

export interface ProjectCashFlowInput {
  years: number;
  growthRate: number;
  storeId?: number;
}

// Extrapolation linéaire : moyenne mensuelle réelle des 12 derniers mois,
// projetée avec un taux de croissance annuel composé fourni par l'utilisateur.
export async function projectCashFlow(
  db: Database,
  input: ProjectCashFlowInput,
): Promise<CashFlowProjection> {
  const now = new Date();
  const twelveMonthsAgo = new Date(now);
  twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);

  const { byMonth } = await getCashFlow(
    db,
    {
      from: twelveMonthsAgo.toISOString().slice(0, 10),
      to: now.toISOString().slice(0, 10),
    },
    input.storeId,
  );

  const monthsWithData = byMonth.length || 1;
  const avgIn = byMonth.reduce((sum, m) => sum + m.cashIn, 0) / monthsWithData;
  const avgOut = byMonth.reduce((sum, m) => sum + m.cashOut, 0) / monthsWithData;

  const growthFactor = 1 + input.growthRate / 100;
  let cumulative = 0;
  const byYear: CashFlowProjectionYear[] = [];

  for (let year = 1; year <= input.years; year++) {
    const factor = Math.pow(growthFactor, year - 1);
    const projectedIn = avgIn * 12 * factor;
    const projectedOut = avgOut * 12 * factor;
    const projectedNet = projectedIn - projectedOut;
    cumulative += projectedNet;
    byYear.push({ year, projectedIn, projectedOut, projectedNet, cumulative });
  }

  return { years: input.years, growthRate: input.growthRate, byYear };
}

// Calcul des prix de la quincaillerie : fonctions pures, partagées par l'écran de vente et par le contrôle de la vente
// (createSale), pour que les deux ne puissent pas diverger. Les quantités sont toujours en unité de base.

export interface PackagingPrice {
  id: number;
  variantId: number;
  factor: number;
  price: number;
}

export interface WholesalePrice {
  variantId: number;
  minQuantity: number;
  unitPrice: number;
}

export interface HardwarePricing {
  packagings: PackagingPrice[];
  wholesale: WholesalePrice[];
}

export interface PricedQuantity {
  variantId: number;
  quantity: number;
}

const EPSILON = 1e-6;

/** Vrai si `quantity` est un nombre entier (≥ 1) de conditionnements de `factor` unités. */
export function isWholePacks(quantity: number, factor: number): boolean {
  const packs = quantity / factor;
  return Math.round(packs) >= 1 && Math.abs(packs - Math.round(packs)) < EPSILON;
}

/** Quantité totale de chaque variante dans une liste de lignes. */
export function totalsByVariant(lines: PricedQuantity[]): Map<number, number> {
  const totals = new Map<number, number>();
  for (const line of lines) totals.set(line.variantId, (totals.get(line.variantId) ?? 0) + line.quantity);
  return totals;
}

/** Prix de gros atteint pour cette variante (quantité totale de la vente), sinon null. */
export function wholesaleUnitPrice(pricing: HardwarePricing, variantId: number, totalQuantity: number): number | null {
  const rule = pricing.wholesale.find((w) => w.variantId === variantId);
  return rule && totalQuantity >= rule.minQuantity - EPSILON ? rule.unitPrice : null;
}

/**
 * Plus petit prix unitaire qu'une ligne a le droit d'avoir sans approbation : prix de gros (seuil atteint sur le total
 * de la vente) ou prix d'un conditionnement dont la ligne contient un nombre entier. null = aucune règle.
 */
export function authorizedUnitPrice(pricing: HardwarePricing, line: PricedQuantity, totalQuantity: number): number | null {
  const prices = pricing.packagings
    .filter((p) => p.variantId === line.variantId && isWholePacks(line.quantity, p.factor))
    .map((p) => p.price / p.factor);
  const wholesale = wholesaleUnitPrice(pricing, line.variantId, totalQuantity);
  if (wholesale !== null) prices.push(wholesale);
  return prices.length ? Math.min(...prices) : null;
}

export interface CartLinePrice {
  unitPrice: number;
  wholesale: boolean;
}

/**
 * Prix à afficher pour une ligne du panier : une ligne « conditionnement » a le prix de son conditionnement ; une ligne
 * à l'unité garde son prix de détail, ou le prix de gros (s'il est plus bas) quand le seuil est atteint.
 */
export function cartLinePrice(
  pricing: HardwarePricing,
  line: PricedQuantity & { packagingId?: number; retailPrice: number },
  totalQuantity: number,
): CartLinePrice {
  if (line.packagingId != null) {
    const pack = pricing.packagings.find((p) => p.id === line.packagingId);
    if (pack) return { unitPrice: pack.price / pack.factor, wholesale: false };
  }
  const wholesale = wholesaleUnitPrice(pricing, line.variantId, totalQuantity);
  return wholesale !== null && wholesale < line.retailPrice
    ? { unitPrice: wholesale, wholesale: true }
    : { unitPrice: line.retailPrice, wholesale: false };
}

import { roundMoney } from "./money";

// Offre par quantité (« 3 pour 2 », « 3 pour 1 000 F ») : un lot de `quantity` unités vaut `price`. Fonctions pures,
// partagées par l'écran de vente, le contrôle de la vente et le remboursement, pour qu'ils ne puissent pas diverger.

export interface QuantityOfferTerms {
  /** Unités par lot. */
  quantity: number;
  /** Prix TTC d'un lot entier. */
  price: number;
}

/**
 * Prix de `quantity` unités avec l'offre : les lots complets au prix du lot, le reste à l'unité, sans jamais dépasser un
 * lot de plus ni le prix sans offre. Cette valeur ne baisse jamais quand la quantité monte.
 */
export function offerValue(quantity: number, unitPrice: number, offer: QuantityOfferTerms): number {
  if (!(quantity > 0)) return 0;
  const lots = Math.floor(quantity / offer.quantity + 1e-9);
  const rest = Math.max(0, quantity - lots * offer.quantity);
  return roundMoney(
    Math.min(quantity * unitPrice, lots * offer.price + rest * unitPrice, Math.ceil(quantity / offer.quantity - 1e-9) * offer.price),
  );
}

/** Ce que l'offre fait économiser sur `quantity` unités. */
export function offerSaving(quantity: number, unitPrice: number, offer: QuantityOfferTerms): number {
  return Math.max(0, roundMoney(quantity * unitPrice - offerValue(quantity, unitPrice, offer)));
}

export interface SoldLine {
  quantity: number;
  unitPrice: number;
  total: number;
  offerQuantity?: number | null;
  offerPrice?: number | null;
}

/**
 * Part du total d'une ligne vendue que représentent `returned` unités rendues (cumul des retours). Sans offre : au
 * prorata. Avec une offre : ce qui a été payé moins le prix, à cette offre, de ce que le client garde — rendre un article
 * d'un « 3 pour 2 » ne rend rien, les deux gardés valant ce qui a été payé.
 */
export function returnedLineValue(line: SoldLine, returned: number): number {
  if (returned <= 0) return 0;
  if (line.offerQuantity == null || line.offerPrice == null) return (line.total * returned) / line.quantity;
  const kept = Math.max(0, line.quantity - returned);
  const keptValue = offerValue(kept, line.unitPrice, { quantity: line.offerQuantity, price: line.offerPrice });
  return Math.max(0, roundMoney(line.total - keptValue));
}

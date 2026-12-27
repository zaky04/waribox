// Prix d'une bouteille pour un client : prix négocié avec lui, sinon prix de gros (à partir d'un nombre de bouteilles
// du même modèle, ou tout de suite pour un client professionnel), sinon prix du catalogue. Pur : l'écran et la vente
// calculent avec la même fonction.

export interface GasPriceModel {
  productId: number;
  salePrice: number;
  /** 0 = pas de prix de gros. */
  wholesalePrice?: number;
  /** 0 = pas de seuil de quantité (le gros reste réservé aux clients professionnels). */
  wholesaleMinQty?: number;
}

export interface GasCustomerPricing {
  professional?: boolean;
  /** Prix négociés du client, par produit. */
  negotiated?: Map<number, number>;
}

export type GasPriceTier = "custom" | "wholesale" | "retail";

export function gasUnitPrice(model: GasPriceModel, bottles: number, pricing: GasCustomerPricing = {}): { price: number; tier: GasPriceTier } {
  const custom = pricing.negotiated?.get(model.productId);
  if (custom !== undefined) return { price: custom, tier: "custom" };
  const wholesale = model.wholesalePrice ?? 0;
  const minQty = model.wholesaleMinQty ?? 0;
  if (wholesale > 0 && wholesale < model.salePrice && (pricing.professional || (minQty > 0 && bottles >= minQty))) {
    return { price: wholesale, tier: "wholesale" };
  }
  return { price: model.salePrice, tier: "retail" };
}

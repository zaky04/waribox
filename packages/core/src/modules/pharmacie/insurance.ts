import { invoiceDiscountFactor } from "../../domain/money";

// Calculs du tiers payant, partagés entre l'écran (aperçu) et le service (qui fait foi). L'application ne décide d'aucun
// droit : le pharmacien choisit l'organisme et le taux.

const roundTo = (value: number, decimals: number) => Math.round((value + Number.EPSILON) * 10 ** decimals) / 10 ** decimals;

/** Part de l'assureur : le taux appliqué au prix de vente des seuls produits pris en charge, après la remise sur la facture. */
export function computeInsurerShare(input: {
  lines: { variantId: number; total: number }[];
  insurable: ReadonlySet<number>;
  discount: number;
  rate: number;
  decimals: number;
}): { base: number; share: number } {
  const itemsTotal = input.lines.reduce((sum, l) => sum + l.total, 0);
  const covered = input.lines.filter((l) => input.insurable.has(l.variantId)).reduce((sum, l) => sum + l.total, 0);
  const base = roundTo(covered * invoiceDiscountFactor(input.discount, itemsTotal), input.decimals);
  return { base, share: roundTo((base * input.rate) / 100, input.decimals) };
}

/**
 * Ce qui, dans un remboursement, revient à l'organisme plutôt qu'au patient, au prorata de sa part dans la vente.
 * La portion d'un rejet réclamé au patient lui appartient désormais (elle reste dans le remboursement du client) ;
 * `lost` = portion d'un rejet passé en perte, qui est reprise.
 */
export function planInsuranceRefund(input: {
  refundTotal: number;
  saleTotal: number;
  share: number;
  rejectedToPatient: number;
  rejectedToLoss: number;
  alreadyReturned: number;
  alreadyLost: number;
  everythingReturned: boolean;
  decimals: number;
}): { amount: number; lost: number } {
  const carried = roundTo(input.share - input.rejectedToPatient, input.decimals);
  const left = roundTo(carried - input.alreadyReturned, input.decimals);
  if (carried <= 0 || left <= 0 || input.saleTotal <= 0) return { amount: 0, lost: 0 };
  const prorata = input.everythingReturned ? left : Math.min(left, roundTo((input.refundTotal * carried) / input.saleTotal, input.decimals));
  const amount = Math.min(prorata, input.refundTotal);
  if (amount <= 0) return { amount: 0, lost: 0 };
  const lossLeft = Math.max(0, roundTo(input.rejectedToLoss - input.alreadyLost, input.decimals));
  const lost = input.everythingReturned
    ? Math.min(lossLeft, amount)
    : Math.min(lossLeft, amount, roundTo((amount * input.rejectedToLoss) / carried, input.decimals));
  return { amount, lost };
}

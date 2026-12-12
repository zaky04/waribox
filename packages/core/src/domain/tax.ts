// TVA contenue dans des prix TTC (logique pure, partagée par la vente, l'écran d'encaissement, le remboursement et la
// revalidation d'une vente reçue d'un appareil relié).
import { invoiceDiscountFactor, roundMoney } from "./money";

export interface TaxedLine {
  // Montant TTC de la ligne, remise de ligne déduite.
  total: number;
  taxRate: number;
}

// Extrait la TVA incluse dans un montant TTC : HT = TTC / (1 + taux/100), TVA = TTC - HT — ne jamais utiliser
// montant * taux/100, qui ajouterait la taxe au lieu de l'extraire.
export function computeTaxAmount(grossTtc: number, taxRate: number): number {
  if (taxRate <= 0) return 0;
  return grossTtc * (taxRate / (100 + taxRate));
}

// TVA d'une vente, calculée APRÈS la remise sur la facture (remise de caisse, points de fidélité) : la remise se répartit
// sur les lignes au prorata, chaque ligne gardant son taux. Le résultat est arrondi au centime, si bien que
// hors taxe + TVA = total payé, sans reste.
export function saleTaxTotal(lines: TaxedLine[], discount: number): number {
  const factor = invoiceDiscountFactor(discount, lines.reduce((sum, l) => sum + l.total, 0));
  return roundMoney(lines.reduce((sum, l) => sum + computeTaxAmount(l.total, l.taxRate), 0) * factor);
}

// Répartit la TVA ENREGISTRÉE d'une vente (ou d'un remboursement) entre ses lignes, au prorata de la TVA contenue dans
// chacune. La somme vaut toujours `taxTotal` : on part de ce qui a été enregistré et non d'un recalcul, ce qui garde
// cohérentes les ventes antérieures (TVA calculée avant la remise sur la facture) comme les nouvelles. Si aucune ligne ne
// porte de taux, la TVA enregistrée se répartit selon les montants.
export function apportionTax(taxTotal: number, lines: TaxedLine[]): number[] {
  const byTax = lines.map((l) => computeTaxAmount(l.total, l.taxRate));
  const taxSum = byTax.reduce((sum, w) => sum + w, 0);
  const weights = taxSum > 0 ? byTax : lines.map((l) => l.total);
  const sum = taxSum > 0 ? taxSum : lines.reduce((s, l) => s + l.total, 0);
  return weights.map((w) => (sum > 0 ? (taxTotal * w) / sum : 0));
}

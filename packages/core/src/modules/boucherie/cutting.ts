// Calculs purs de la découpe (boucherie / poissonnerie).

export interface CutValue {
  weight: number;
  salePrice: number;
}

/**
 * Répartit le coût des morceaux au prorata de leur valeur de vente (poids × prix). Un morceau sans prix (os donnés,
 * déchets gardés en stock) ne porte aucun coût ; si AUCUN morceau n'a de prix, répartition au poids.
 * Renvoie le coût par unité de poids de chaque morceau, non arrondi : la somme poids × coût redonne le total.
 */
export function allocateCuttingCost(outputs: CutValue[], cost: number): number[] {
  const byValue = outputs.map((o) => o.weight * o.salePrice);
  const totalValue = byValue.reduce((n, v) => n + v, 0);
  const shares = totalValue > 0 ? byValue : outputs.map((o) => o.weight);
  const total = shares.reduce((n, v) => n + v, 0);
  return outputs.map((o, i) => (total > 0 && o.weight > 0 ? (cost * shares[i]!) / total / o.weight : 0));
}

// Trace d'un conditionnement (carton, rouleau…) sur une ligne de vente ou d'achat. La ligne reste en unité de base
// (quantité et prix unitaire : stock, coûts et rapports inchangés) ; on garde seulement le nom et la contenance du
// conditionnement AU MOMENT de l'opération, pour réafficher « 2 × Carton » même s'il est renommé ou supprimé depuis.
// Aucun calcul métier n'en dépend. Le cœur ne connaît aucun métier.

export interface PackInput {
  name: string;
  /** Unités de base contenues. */
  factor: number;
}

/** Colonnes à enregistrer ; toute trace incomplète ou absurde est ignorée (ligne « à l'unité »). */
export function packColumns(name: string | null | undefined, factor: number | null | undefined) {
  const packName = name?.trim();
  return packName && typeof factor === "number" && Number.isFinite(factor) && factor > 0
    ? { packName, packFactor: factor }
    : { packName: null, packFactor: null };
}

export interface PackTrace {
  name: string;
  /** Nombre de conditionnements. */
  count: number;
  /** Prix (ou coût) d'un conditionnement entier. */
  price: number;
}

/** Relit une ligne enregistrée ; null pour une ligne à l'unité (dont toutes les anciennes lignes). */
export function packTrace(
  line: { quantity: number; packName?: string | null; packFactor?: number | null },
  unitAmount: number,
): PackTrace | null {
  const { packName, packFactor } = packColumns(line.packName, line.packFactor);
  if (packName === null) return null;
  return { name: packName, count: Math.round((line.quantity / packFactor) * 1000) / 1000, price: unitAmount * packFactor };
}

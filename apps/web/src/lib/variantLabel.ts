// Nom lisible d'une variante (règles dans le cœur, voir domain/variantGrid.ts).
import { gridLabel } from "@gestion-boutique/core";

import { variantDisplayName, variantFullName, variantPresentation } from "@gestion-boutique/core";

export { variantDisplayName, variantFullName, variantPresentation };

interface VariantLike {
  attributes: string | null;
  parentVariantId?: number | null;
}

type CellLike = VariantLike & { id: number; productId: number };

/** Produit décliné en tailles / couleurs : il se choisit case par case. */
export function isGridProduct(variants: CellLike[], productId: number): boolean {
  return variants.some((v) => v.productId === productId && !!gridLabel(v.attributes));
}

/** Liste de choix d'articles (achats, devis) : « <id> » pour un produit, « v:<id> » pour chaque case d'une grille. */
export function productOptions(products: { id: number; name: string }[], variants: CellLike[]) {
  return products.flatMap((p) =>
    isGridProduct(variants, p.id)
      ? variants.filter((v) => v.productId === p.id).map((v) => ({ value: `v:${v.id}`, label: variantDisplayName(v, p.name) }))
      : [{ value: String(p.id), label: p.name }],
  );
}

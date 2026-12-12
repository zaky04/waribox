// Nom lisible d'une variante. Les variantes ordinaires gardent leurs attributs
// JSON affichés tels quels (comportement historique) ; une présentation détaillée
// d'une boîte (pack Pharmacie, `parentVariantId` renseigné) s'affiche « Produit
// (Plaquette) ».
import { gridLabel } from "@gestion-boutique/core";

interface VariantLike {
  attributes: string | null;
  parentVariantId?: number | null;
}

export function variantPresentation(variant: VariantLike): string {
  try {
    return (JSON.parse(variant.attributes ?? "{}") as { presentation?: string }).presentation ?? "";
  } catch {
    return "";
  }
}

export function variantFullName(variant: VariantLike, productName: string): string {
  if (variant.parentVariantId != null) {
    const presentation = variantPresentation(variant);
    return presentation ? `${productName} (${presentation})` : productName;
  }
  // Taille / couleur : « Chemise (M / Rouge) » ; les autres attributs gardent leur forme historique.
  const grid = gridLabel(variant.attributes);
  if (grid) return `${productName} (${grid})`;
  const attrs = variant.attributes && variant.attributes !== "{}" ? ` (${variant.attributes})` : "";
  return `${productName}${attrs}`;
}

// Nom porté sur la vente et son ticket : la case taille/couleur ou la présentation détaillée sont précisées.
export function variantDisplayName(variant: VariantLike, productName: string): string {
  return variant.parentVariantId == null && !gridLabel(variant.attributes) ? productName : variantFullName(variant, productName);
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

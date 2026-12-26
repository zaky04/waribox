// Variantes déclinées en taille et/ou couleur : `product_variants.attributes` = { "taille": "M", "couleur": "Rouge" }.
// Lecture neutre (aucun métier) : la caisse, les achats et les listes de stock s'en servent pour nommer la bonne case.

export interface GridAttributes {
  taille?: string;
  couleur?: string;
}

export function readGridAttributes(attributes: string | null | undefined): GridAttributes {
  try {
    const raw = JSON.parse(attributes ?? "{}") as { taille?: unknown; couleur?: unknown };
    const out: GridAttributes = {};
    if (typeof raw.taille === "string" && raw.taille) out.taille = raw.taille;
    if (typeof raw.couleur === "string" && raw.couleur) out.couleur = raw.couleur;
    return out;
  } catch {
    return {};
  }
}

/** « M / Rouge », ou "" pour une variante sans taille ni couleur. */
export function gridLabel(attributes: string | null | undefined): string {
  const { taille, couleur } = readGridAttributes(attributes);
  return [taille, couleur].filter(Boolean).join(" / ");
}

interface VariantLike {
  attributes: string | null;
  parentVariantId?: number | null;
}

/** Gabarit d'une variante de tarif (lavage auto), ou "". */
export function sizeLabel(attributes: string | null | undefined): string {
  try {
    const { gabarit } = JSON.parse(attributes ?? "{}") as { gabarit?: unknown };
    return typeof gabarit === "string" ? gabarit : "";
  } catch {
    return "";
  }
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
  const grid = gridLabel(variant.attributes) || sizeLabel(variant.attributes);
  if (grid) return `${productName} (${grid})`;
  const attrs = variant.attributes && variant.attributes !== "{}" ? ` (${variant.attributes})` : "";
  return `${productName}${attrs}`;
}

// Nom porté sur la vente, son ticket et la facture certifiée : la case taille/couleur ou la présentation sont précisées.
export function variantDisplayName(variant: VariantLike, productName: string): string {
  return variant.parentVariantId == null && !gridLabel(variant.attributes) && !sizeLabel(variant.attributes) ? productName : variantFullName(variant, productName);
}

const LETTER_SIZES = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL", "4XL", "5XL"];

/** Tailles dans l'ordre du métier : lettres (XS…XXL), puis nombres (pointures, tours de taille), le reste inchangé. */
export function sortSizes(sizes: string[]): string[] {
  const rank = (s: string): [number, number] => {
    const letter = LETTER_SIZES.indexOf(s.trim().toUpperCase().replace(/^2XL$/, "XXL").replace(/^3XL$/, "XXXL"));
    if (letter >= 0) return [0, letter];
    const n = Number(s.trim().replace(",", "."));
    return Number.isFinite(n) ? [1, n] : [2, 0];
  };
  return [...sizes].sort((a, b) => {
    const [ga, va] = rank(a);
    const [gb, vb] = rank(b);
    return ga - gb || va - vb;
  });
}

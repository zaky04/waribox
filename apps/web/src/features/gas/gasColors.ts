// Couleur de reconnaissance d'une marque : celle choisie sur la page Bouteilles, sinon une couleur stable tirée du nom,
// pour que deux marques ne se confondent pas même sans réglage.
const PALETTE = ["#c0392b", "#1f6fb2", "#2e8b57", "#d68910", "#7d3c98", "#117a8b", "#a0522d", "#566573"];

export function gasBrandColor(brand: string, color?: string | null): string {
  if (color) return color;
  let hash = 0;
  for (const ch of brand.trim().toLowerCase()) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[hash % PALETTE.length]!;
}

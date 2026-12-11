import type { schema } from "@gestion-boutique/database";
import { primaryButtonStyle } from "../../components/sharedStyles";

export type Variant = typeof schema.productVariants.$inferSelect;
export type Product = typeof schema.products.$inferSelect;

export const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
export const errorStyle = { color: "var(--color-danger, #b00020)" } as const;
export const okStyle = { color: "var(--color-success, #1b7f3b)" } as const;

/** Nom affichable d'une variante : nom du produit, suivi de l'attribut éventuel. */
export function variantLabel(v: Variant, products: Product[]): string {
  const name = products.find((p) => p.id === v.productId)?.name ?? `#${v.id}`;
  if (!v.attributes) return name;
  try {
    const values = Object.values(JSON.parse(v.attributes) as Record<string, unknown>).filter(Boolean);
    return values.length ? `${name} (${values.join(", ")})` : name;
  } catch {
    return name;
  }
}

import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { registerIngredientSource, registerStockExemption } from "../../services/saleExtensions";
import { getSettings } from "../../services/SettingsService";

// Deux articles internes, sans stock ni prix catalogue : la livraison par camion et l'avance gardée après annulation.

export type InternalVariantKey = "materiauxDeliveryVariantId" | "materiauxDepositVariantId";

async function internalVariants(db: Database): Promise<number[]> {
  const row = await db
    .select({ a: schema.businessSettings.materiauxDeliveryVariantId, b: schema.businessSettings.materiauxDepositVariantId })
    .from(schema.businessSettings)
    .get();
  return [row?.a, row?.b].filter((id): id is number => id != null);
}

registerStockExemption("materiaux", async (db, variantIds) => (await internalVariants(db)).filter((id) => variantIds.includes(id)));
// Sans prix de vente : pas dans la grille de la caisse (même règle que les matières premières).
registerIngredientSource("materiaux", internalVariants);

/** À appeler dans une transaction : crée l'article à sa première utilisation. */
export async function ensureInternalVariant(db: Database, key: InternalVariantKey, name: string): Promise<number> {
  const settings = await getSettings(db);
  const existing = settings[key];
  if (existing != null) return existing;
  const product = await db
    .insert(schema.products)
    .values({ name, unit: "unite", purchasePrice: 0, salePrice: 0, lowStockThreshold: 0, isActive: false })
    .returning()
    .get();
  const variant = await db.insert(schema.productVariants).values({ productId: product.id, attributes: "{}" }).returning().get();
  await db.update(schema.businessSettings).set({ [key]: variant.id }).where(eq(schema.businessSettings.id, settings.id)).run();
  return variant.id;
}

/** TVA de l'article interne (la sienne si elle a été réglée, sinon le taux par défaut ; 0 sans TVA). */
export async function internalSaleTaxRate(db: Database, variantId: number): Promise<number> {
  const settings = await getSettings(db);
  if (!settings.taxEnabled) return 0;
  const product = await db
    .select({ taxRate: schema.products.taxRate })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.productVariants.id, variantId))
    .get();
  return product?.taxRate ?? settings.defaultTaxRate ?? 0;
}

import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { productVariants, products } from "./products";

// Module « Supermarché » (voir packages/core/src/modules/supermarche). Le stock reste celui de WariBox ; ces
// tables ne portent que le réglage propre au métier.

// Code balance (PLU) d'un produit vendu au poids : lu dans l'étiquette code-barres imprimée par la balance.
export const supermarketPlu = sqliteTable("supermarket_plu", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  variantId: integer("variant_id")
    .notNull()
    .unique()
    .references(() => productVariants.id),
  plu: integer("plu").notNull().unique(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Seuils de réassort d'un produit en rayon : sous `min_quantity` à la surface de vente, on remonte de la réserve
// jusqu'à `target_quantity`.
export const supermarketShelfRules = sqliteTable("supermarket_shelf_rules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  variantId: integer("variant_id")
    .notNull()
    .unique()
    .references(() => productVariants.id),
  minQuantity: real("min_quantity").notNull(),
  targetQuantity: real("target_quantity").notNull(),
});

// Démarque lancée sur des produits à péremption proche : garde le lien avec la promotion créée.
export const supermarketMarkdowns = sqliteTable("supermarket_markdowns", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  promotionId: integer("promotion_id").notNull(),
  percent: real("percent").notNull(),
  expiryDate: text("expiry_date").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Offre par quantité d'un produit : `group_quantity` unités pour le prix de `pay_quantity` unités, ou pour
// `group_price`. Dates facultatives (incluses).
export const supermarketOffers = sqliteTable("supermarket_offers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  variantId: integer("variant_id")
    .notNull()
    .unique()
    .references(() => productVariants.id),
  groupQuantity: integer("group_quantity").notNull(),
  payQuantity: integer("pay_quantity"),
  groupPrice: real("group_price"),
  startDate: text("start_date"),
  endDate: text("end_date"),
});

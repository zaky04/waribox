import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { productVariants } from "./products";

// Module « Quincaillerie » (voir packages/core/src/modules/quincaillerie). Le stock reste celui de WariBox, tenu en
// unité de base (pièce, mètre, kg) ; ces tables ne portent que des prix de vente.

// Conditionnement vendu (carton, paquet, rouleau) : `factor` unités de base pour le prix `price` (TTC, le carton entier).
export const quincailleriePackagings = sqliteTable("quincaillerie_packagings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  name: text("name").notNull(),
  factor: real("factor").notNull(),
  price: real("price").notNull(),
  barcode: text("barcode").unique(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Prix de gros : à partir de `min_quantity` unités de base dans la même vente, chaque unité vaut `unit_price`.
export const quincaillerieWholesale = sqliteTable("quincaillerie_wholesale", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  variantId: integer("variant_id")
    .notNull()
    .unique()
    .references(() => productVariants.id),
  minQuantity: real("min_quantity").notNull(),
  unitPrice: real("unit_price").notNull(),
});

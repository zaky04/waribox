import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { productVariants } from "./products";
import { stores } from "./stores";
import { users } from "./users";

// Module « Boulangerie » (voir packages/core/src/modules/bakery). Le stock reste celui de WariBox : une production
// SORT les ingrédients et ENTRE le produit fini via stock_movements/stock_batches (le lot porte le coût de revient).
// Ces tables ne portent que la recette et l'historique des fournées.

// Recette d'un produit fini (une seule par variante produite) : une fournée donne `yield_quantity` pièces.
export const bakeryRecipes = sqliteTable("bakery_recipes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  outputVariantId: integer("output_variant_id")
    .notNull()
    .unique()
    .references(() => productVariants.id),
  name: text("name").notNull(),
  // Pièces obtenues pour UNE fournée (quantités des ingrédients exprimées par fournée).
  yieldQuantity: real("yield_quantity").notNull(),
  // Durée de vente du produit fini, en jours (NULL = pas de péremption suivie ; 0 = à vendre le jour même).
  shelfLifeDays: integer("shelf_life_days"),
  notes: text("notes"),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  // Produit intermédiaire (pâte, crème…) : non vendu, entre en RÉSERVE et sert d'ingrédient à d'autres recettes.
  isIntermediate: integer("is_intermediate", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const bakeryRecipeItems = sqliteTable("bakery_recipe_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  recipeId: integer("recipe_id")
    .notNull()
    .references(() => bakeryRecipes.id),
  ingredientVariantId: integer("ingredient_variant_id")
    .notNull()
    .references(() => productVariants.id),
  // Quantité pour UNE fournée, dans l'unité du produit ingrédient (kg, litre, unité…).
  quantity: real("quantity").notNull(),
});

// Une fournée : « planned » (à faire) puis « done » (faite : stock mis à jour) ou « cancelled ».
export const bakeryProductions = sqliteTable("bakery_productions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  recipeId: integer("recipe_id")
    .notNull()
    .references(() => bakeryRecipes.id),
  // Nombre de fournées (peut être fractionnaire : une demi-fournée).
  batches: real("batches").notNull().default(1),
  plannedQuantity: real("planned_quantity").notNull(),
  producedQuantity: real("produced_quantity"),
  status: text("status").notNull().default("planned"), // 'planned' | 'done' | 'cancelled'
  plannedFor: text("planned_for"), // jour local AAAA-MM-JJ
  // Coût réel des ingrédients consommés (lots FEFO réellement sortis) et coût de revient par pièce produite.
  ingredientCost: real("ingredient_cost"),
  unitCost: real("unit_cost"),
  stockBatchId: integer("stock_batch_id"),
  // Fournée d'un intermédiaire déclenchée automatiquement par la fournée parente (NULL = fournée demandée).
  parentProductionId: integer("parent_production_id"),
  note: text("note"),
  createdBy: integer("created_by").references(() => users.id),
  doneBy: integer("done_by").references(() => users.id),
  doneAt: text("done_at"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

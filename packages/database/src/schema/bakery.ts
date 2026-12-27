import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { customers } from "./customers";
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

// Autres tailles d'une recette : la même pâte donne `yield_quantity` pièces de cette variante par fournée (à la place
// des pièces du produit principal). Une variante n'est produite que par UNE recette ou UNE taille.
export const bakeryRecipeSizes = sqliteTable("bakery_recipe_sizes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  recipeId: integer("recipe_id")
    .notNull()
    .references(() => bakeryRecipes.id),
  outputVariantId: integer("output_variant_id")
    .notNull()
    .unique()
    .references(() => productVariants.id),
  yieldQuantity: real("yield_quantity").notNull(),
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
  // Produit fabriqué : le principal ou une autre taille (NULL = fournées d'avant les tailles : le principal).
  outputVariantId: integer("output_variant_id"),
  // Fournée d'un intermédiaire déclenchée automatiquement par la fournée parente (NULL = fournée demandée).
  parentProductionId: integer("parent_production_id"),
  note: text("note"),
  // Fournée FAITE annulée (erreur de saisie) : stock repris, ligne gardée avec son motif.
  cancelledAt: text("cancelled_at"),
  cancelledBy: integer("cancelled_by"),
  cancelReason: text("cancel_reason"),
  createdBy: integer("created_by").references(() => users.id),
  doneBy: integer("done_by").references(() => users.id),
  doneAt: text("done_at"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Commandes spéciales (gâteaux…). L'acompte est de l'argent encaissé qui n'est pas encore du chiffre d'affaires : la
// vente n'existe qu'à la remise (ou quand l'acompte est conservé après annulation).
export const bakeryOrders = sqliteTable("bakery_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  number: text("number").notNull().unique(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  customerId: integer("customer_id")
    .notNull()
    .references(() => customers.id),
  // Copie du nom : les identifiants de clients diffèrent d'un appareil à l'autre (fusion par syncId).
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone"),
  description: text("description").notNull(),
  pickupDate: text("pickup_date").notNull(), // jour local AAAA-MM-JJ
  pickupTime: text("pickup_time").notNull(), // HH:MM
  price: real("price").notNull(), // TTC
  deposit: real("deposit").notNull().default(0),
  depositMethod: text("deposit_method"),
  status: text("status").notNull().default("pending"), // 'pending' | 'delivered' | 'cancelled'
  // Sort de l'acompte à l'annulation : 'refunded' | 'kept' (NULL sinon).
  depositOutcome: text("deposit_outcome"),
  saleId: integer("sale_id"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedBy: integer("closed_by").references(() => users.id),
  // Motif obligatoire d'une annulation (NULL : commande en attente, remise, ou annulée avant la migration 95).
  cancelReason: text("cancel_reason"),
  closedAt: text("closed_at"),
});

// Ce qu'une commande spéciale consomme : sorti du stock à la remise (son coût entre dans les marges).
export const bakeryOrderItems = sqliteTable("bakery_order_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: integer("order_id").notNull(),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  quantity: real("quantity").notNull(),
});

// Revendeur / dépôt de pain : un client du cœur avec sa commission (remise sur le prix public) et, au besoin, un prix
// convenu par produit. Ses livraisons sont des ventes ordinaires (à crédit), ses invendus des remboursements.
export const bakeryResellers = sqliteTable("bakery_resellers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  customerId: integer("customer_id")
    .notNull()
    .unique()
    .references(() => customers.id),
  discountPercent: real("discount_percent").notNull().default(0),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const bakeryResellerPrices = sqliteTable("bakery_reseller_prices", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  resellerId: integer("reseller_id").notNull(),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  price: real("price").notNull(),
});

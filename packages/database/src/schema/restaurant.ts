import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text, unique, primaryKey } from "drizzle-orm/sqlite-core";
import { productVariants } from "./products";

// Module « Restaurant » (voir packages/core/src/modules/restaurant). Un plat est une variante de produit ordinaire ;
// ces tables ne portent que sa fiche technique et les commandes par table.

// Fiche technique : ingrédients pour UNE portion de plat. Un plat qui a une fiche n'a pas de stock propre : ses
// ingrédients sortent du stock à l'encaissement.
export const restaurantDishItems = sqliteTable(
  "restaurant_dish_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    dishVariantId: integer("dish_variant_id")
      .notNull()
      .references(() => productVariants.id),
    ingredientVariantId: integer("ingredient_variant_id")
      .notNull()
      .references(() => productVariants.id),
    quantity: real("quantity").notNull(),
  },
  (t) => [unique().on(t.dishVariantId, t.ingredientVariantId)],
);

// Sous-fiche (« préparation » : sauce, pâte…) : la fiche de cette variante, dans restaurant_dish_items, donne les
// ingrédients pour `yield_quantity` unités (et non pour une portion). Elle entre dans les fiches des plats et n'a pas de
// stock : à la vente, ses propres ingrédients sortent.
export const restaurantPreparations = sqliteTable("restaurant_preparations", {
  variantId: integer("variant_id")
    .primaryKey()
    .references(() => productVariants.id),
  yieldQuantity: real("yield_quantity").notNull(),
});

// Table de la salle (plan) : les commandes la désignent par son nom, la saisie libre reste possible.
export const restaurantTables = sqliteTable(
  "restaurant_tables",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    storeId: integer("store_id").notNull(),
    name: text("name").notNull(),
    zone: text("zone"),
  },
  (t) => [unique().on(t.storeId, t.name)],
);

// Commande d'une table : « open » (en cours) → « paid » (encaissée, `sale_id` renseigné), « cancelled » ou « merged »
// (lignes passées à `merged_into_id`). Une addition partagée clôt chaque part dans sa propre commande « paid ».
export const restaurantOrders = sqliteTable("restaurant_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  tableLabel: text("table_label").notNull(),
  status: text("status").notNull().default("open"),
  saleId: integer("sale_id"),
  mergedIntoId: integer("merged_into_id"),
  // Addition en parts égales : parts encore à encaisser (NULL = pas de partage en cours).
  sharesLeft: integer("shares_left"),
  createdBy: integer("created_by"),
  // Serveur chargé de la table (celui qui l'ouvre, changeable).
  serverId: integer("server_id"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedAt: text("closed_at"),
});

// Plat ou boisson signalé « indisponible » dans une boutique : on ne peut plus l'ajouter à une commande.
export const restaurantUnavailable = sqliteTable(
  "restaurant_unavailable",
  {
    storeId: integer("store_id").notNull(),
    variantId: integer("variant_id")
      .notNull()
      .references(() => productVariants.id),
    markedBy: integer("marked_by"),
    createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (t) => [primaryKey({ columns: [t.storeId, t.variantId] })],
);

// Menu (formule à prix fixe) : sa fiche peut contenir des plats et des boissons, pas seulement des ingrédients.
export const restaurantMenus = sqliteTable("restaurant_menus", {
  variantId: integer("variant_id")
    .primaryKey()
    .references(() => productVariants.id),
});

// Accompagnements proposés avec un plat : des articles du catalogue, à leur prix (0 = offert).
export const restaurantDishOptions = sqliteTable(
  "restaurant_dish_options",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    dishVariantId: integer("dish_variant_id")
      .notNull()
      .references(() => productVariants.id),
    optionVariantId: integer("option_variant_id")
      .notNull()
      .references(() => productVariants.id),
  },
  (t) => [unique().on(t.dishVariantId, t.optionVariantId)],
);

// `sent_at` : posé quand la ligne part en cuisine (ticket cuisine) ; une ligne partie ne se retire plus.
export const restaurantOrderLines = sqliteTable("restaurant_order_lines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: integer("order_id")
    .notNull()
    .references(() => restaurantOrders.id),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  quantity: real("quantity").notNull(),
  note: text("note"),
  sentAt: text("sent_at"),
});

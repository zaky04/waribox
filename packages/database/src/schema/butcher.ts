import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { productVariants } from "./products";
import { stores } from "./stores";
import { users } from "./users";

// Module « Boucherie / poissonnerie » (voir packages/core/src/modules/boucherie). Le stock reste celui de WariBox ; ces
// tables gardent l'historique des découpes (pièce pesée → morceaux pesés).
export const butcherCuttings = sqliteTable("butcher_cuttings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  sourceVariantId: integer("source_variant_id")
    .notNull()
    .references(() => productVariants.id),
  // Poids prélevé sur la pièce et perte de découpe, dans l'unité du produit (kg).
  inputWeight: real("input_weight").notNull(),
  lossWeight: real("loss_weight").notNull().default(0),
  // Coût des lots sortis : total, et part passée en perte (le reste est réparti entre les morceaux).
  inputCost: real("input_cost").notNull(),
  lossCost: real("loss_cost").notNull().default(0),
  note: text("note"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  // Découpe annulée : la ligne reste, les mouvements sont inversés.
  cancelledAt: text("cancelled_at"),
  cancelledBy: integer("cancelled_by").references(() => users.id),
  cancelReason: text("cancel_reason"),
  // 'cutting' (découpe) ou 'slaughter' (abattage d'un animal) ; poids vif en kg si connu.
  kind: text("kind").notNull().default("cutting"),
  liveWeight: real("live_weight"),
});

// Perte de découpe habituelle d'une pièce (% de son poids) : remplace la tolérance générale pour cette pièce.
export const butcherPieceYields = sqliteTable("butcher_piece_yields", {
  variantId: integer("variant_id")
    .primaryKey()
    .references(() => productVariants.id),
  lossPercent: real("loss_percent").notNull(),
});

export const butcherCuttingOutputs = sqliteTable("butcher_cutting_outputs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  cuttingId: integer("cutting_id")
    .notNull()
    .references(() => butcherCuttings.id),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  weight: real("weight").notNull(),
  // Prix de vente au moment de la découpe : c'est la clé de répartition du coût.
  salePrice: real("sale_price").notNull(),
  unitCost: real("unit_cost").notNull(),
  shelfLifeDays: integer("shelf_life_days"),
  expiryDate: text("expiry_date"),
  stockBatchId: integer("stock_batch_id"),
});

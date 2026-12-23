import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Élevage de volailles. Une bande = un lot d'oiseaux arrivés ensemble ; son effectif, son coût et ses résultats se
// recalculent depuis le carnet (`poultry_operations`), jamais stockés.
export const poultryFlocks = sqliteTable("poultry_flocks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  name: text("name").notNull(),
  // 'broiler' (chair) | 'layer' (pondeuses).
  kind: text("kind").notNull(),
  breed: text("breed"),
  building: text("building"),
  arrivalDate: text("arrival_date").notNull(),
  initialCount: integer("initial_count").notNull(),
  // Produit qui reçoit les œufs, et nombre d'œufs dans une unité vendue (30 = plateau).
  eggVariantId: integer("egg_variant_id"),
  eggsPerUnit: integer("eggs_per_unit").notNull().default(1),
  // Jours pendant lesquels les œufs se gardent (null = sans date limite).
  eggShelfDays: integer("egg_shelf_days"),
  // Produit qui reçoit les volailles sorties pour la vente.
  birdVariantId: integer("bird_variant_id"),
  closedAt: text("closed_at"),
  closeNote: text("close_note"),
  // Coût resté sur la bande à sa clôture, passé en perte.
  writtenOffCost: real("written_off_cost").notNull().default(0),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const poultryOperations = sqliteTable("poultry_operations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  flockId: integer("flock_id").notNull(),
  // 'chicks' | 'feed' | 'care' | 'mortality' | 'eggs' | 'birds' | 'expense'.
  type: text("type").notNull(),
  day: text("day").notNull(),
  // Sujets morts ou sortis.
  heads: integer("heads").notNull().default(0),
  eggs: integer("eggs").notNull().default(0),
  broken: integer("broken").notNull().default(0),
  variantId: integer("variant_id"),
  // Quantité de stock sortie (intrants) ou entrée (œufs, volailles), dans l'unité du produit.
  quantity: real("quantity").notNull().default(0),
  // Intrants : coût apporté à la bande. Œufs et volailles : coût emporté vers le stock. Dépense : montant rattaché.
  cost: real("cost").notNull().default(0),
  stockBatchId: integer("stock_batch_id"),
  expenseId: integer("expense_id"),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
});

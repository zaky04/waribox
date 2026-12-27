import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Dépôt-vente fournisseur (boutique) : marchandise confiée, payée une fois vendue, invendus rendus. Tables tenues par
// le Maître seul. Ni le reste en stock ni ce qui est dû ne sont stockés : ils se recalculent depuis les lots.

export const consignmentDeposits = sqliteTable("consignment_deposits", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  supplierId: integer("supplier_id").notNull(),
  storeId: integer("store_id").notNull(),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

/** Un article d'un dépôt. Ses lots (transferts compris) portent le numéro de lot `DV-<id>`. */
export const consignmentLines = sqliteTable("consignment_lines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  depositId: integer("deposit_id").notNull(),
  variantId: integer("variant_id").notNull(),
  quantity: real("quantity").notNull(),
  unitCost: real("unit_cost").notNull(), // ce qui est dû au déposant par unité vendue
});

/** Invendus rendus au déposant. */
export const consignmentReturns = sqliteTable("consignment_returns", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  lineId: integer("line_id").notNull(),
  quantity: real("quantity").notNull(),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

/** Règlement d'un déposant. Annulé = motif, rien n'est supprimé. */
export const consignmentPayments = sqliteTable("consignment_payments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  supplierId: integer("supplier_id").notNull(),
  storeId: integer("store_id").notNull(),
  amount: real("amount").notNull(),
  method: text("method").notNull(),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledBy: integer("cancelled_by"),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
});

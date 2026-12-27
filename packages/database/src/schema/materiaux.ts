import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Matériaux de construction : ce qui est vendu mais pas encore enlevé. Pas de clé étrangère vers les clients ni les
// ventes (comme le garage) ; tables tenues par le Maître seul.

/** Une ligne de vente dont une partie s'enlève plus tard. La quantité restante n'est jamais stockée. */
export const materiauxHolds = sqliteTable("materiaux_holds", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  saleId: integer("sale_id").notNull(),
  saleItemId: integer("sale_item_id").notNull(),
  variantId: integer("variant_id").notNull(),
  customerId: integer("customer_id").notNull(),
  quantity: real("quantity").notNull(), // à enlever après la vente
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

/** Un enlèvement (un passage du client ou de son chauffeur). Annulé = motif, rien n'est supprimé. */
export const materiauxPickups = sqliteTable("materiaux_pickups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  saleId: integer("sale_id").notNull(),
  takerName: text("taker_name"),
  vehicle: text("vehicle"),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledBy: integer("cancelled_by"),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  /** Frais de camion de ce passage (0 = aucun) et la vente qui les a encaissés. */
  deliveryFee: real("delivery_fee").notNull().default(0),
  deliverySaleId: integer("delivery_sale_id"),
});

export const materiauxPickupLines = sqliteTable("materiaux_pickup_lines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  pickupId: integer("pickup_id").notNull(),
  holdId: integer("hold_id").notNull(),
  quantity: real("quantity").notNull(),
});

/** Quantité jamais enlevée que le remboursement a annulée. */
export const materiauxReleases = sqliteTable("materiaux_releases", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  holdId: integer("hold_id").notNull(),
  refundId: integer("refund_id").notNull(),
  quantity: real("quantity").notNull(),
});

/** Commande client avant arrivage : rien ne touche au stock tant qu'elle n'est pas servie. */
export const materiauxOrders = sqliteTable("materiaux_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  number: text("number").notNull(),
  storeId: integer("store_id").notNull(),
  customerId: integer("customer_id").notNull(),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone"),
  expectedDate: text("expected_date"),
  note: text("note"),
  status: text("status", { enum: ["pending", "served", "cancelled"] }).notNull().default("pending"),
  total: real("total").notNull(),
  deposit: real("deposit").notNull().default(0),
  depositMethod: text("deposit_method"),
  depositOutcome: text("deposit_outcome", { enum: ["refunded", "kept"] }),
  saleId: integer("sale_id"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedBy: integer("closed_by"),
  closedAt: text("closed_at"),
});

export const materiauxOrderLines = sqliteTable("materiaux_order_lines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: integer("order_id").notNull(),
  variantId: integer("variant_id").notNull(),
  quantity: real("quantity").notNull(),
  unitPrice: real("unit_price").notNull(),
});

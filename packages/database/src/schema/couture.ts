import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { productVariants } from "./products";
import { stores } from "./stores";
import { users } from "./users";

// Module « Couture / tailleur » (voir packages/core/src/modules/couture).

// Mesures d'un client, une fiche par personne habillée (« » = le client lui-même).
export const coutureMeasurements = sqliteTable("couture_measurements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  customerId: integer("customer_id").notNull(),
  person: text("person").notNull().default(""),
  valuesJson: text("values_json").notNull(), // [{ name, value }]
  notes: text("notes"),
  updatedBy: integer("updated_by").references(() => users.id),
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const coutureTailors = sqliteTable("couture_tailors", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  name: text("name").notNull(),
  phone: text("phone"),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// « open » → « delivered » ou « cancelled ». `deposit` = acompte encaissé, pas du chiffre d'affaires.
export const coutureOrders = sqliteTable("couture_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  number: text("number").notNull().unique(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  customerId: integer("customer_id").notNull(),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone"),
  promisedDate: text("promised_date").notNull(), // jour local
  fittingDate: text("fitting_date"), // rendez-vous d'essayage, jour local
  readyAt: text("ready_at"), // depuis quand tout est prêt (UTC), vidé si une pièce recule
  remindedAt: text("reminded_at"), // dernier message de relance préparé (UTC)
  notes: text("notes"),
  status: text("status").notNull().default("open"),
  deposit: real("deposit").notNull().default(0),
  depositOutcome: text("deposit_outcome"), // 'refunded' | 'kept'
  depositApplied: real("deposit_applied").notNull().default(0), // part de l'acompte déjà imputée sur des livraisons
  saleId: integer("sale_id"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedBy: integer("closed_by").references(() => users.id),
  closedAt: text("closed_at"),
});

// Une ligne = un vêtement à confectionner (`garment`) ou du tissu / des fournitures du stock (`fabric`).
export const coutureOrderItems = sqliteTable("couture_order_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: integer("order_id")
    .notNull()
    .references(() => coutureOrders.id),
  kind: text("kind").notNull(),
  variantId: integer("variant_id").references(() => productVariants.id), // tissu seulement
  label: text("label").notNull(),
  quantity: real("quantity").notNull(),
  unitPrice: real("unit_price").notNull(), // TTC
  person: text("person"),
  measurements: text("measurements"), // copie des mesures au moment de la commande
  customerFabric: text("customer_fabric"), // tissu apporté par le client
  modelImage: text("model_image"),
  tailorId: integer("tailor_id").references(() => coutureTailors.id),
  pieceRate: real("piece_rate").notNull().default(0), // paie du tailleur par pièce
  stage: text("stage"), // vêtement : to_cut | sewing | fitting | alterations | ready
  deliveredQuantity: real("delivered_quantity").notNull().default(0),
  cutAt: text("cut_at"), // posé quand la pièce quitte « à couper », jamais effacé
});

// Une livraison = une vente ordinaire ; elle porte la part d'acompte imputée. L'acompte conservé après annulation en est une.
export const coutureDeliveries = sqliteTable("couture_deliveries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: integer("order_id")
    .notNull()
    .references(() => coutureOrders.id),
  saleId: integer("sale_id").notNull().unique(),
  depositApplied: real("deposit_applied").notNull().default(0),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const coutureDeliveryItems = sqliteTable("couture_delivery_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  deliveryId: integer("delivery_id")
    .notNull()
    .references(() => coutureDeliveries.id),
  itemId: integer("item_id").notNull(),
  quantity: real("quantity").notNull(),
});

// Grand livre de la paie à la pièce : une reprise est une ligne négative, rien n'est supprimé.
export const coutureTailorEntries = sqliteTable("couture_tailor_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  tailorId: integer("tailor_id")
    .notNull()
    .references(() => coutureTailors.id),
  orderId: integer("order_id").notNull(),
  itemId: integer("item_id").notNull(),
  label: text("label").notNull(),
  amount: real("amount").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const coutureTailorPayouts = sqliteTable("couture_tailor_payouts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  tailorId: integer("tailor_id")
    .notNull()
    .references(() => coutureTailors.id),
  amount: real("amount").notNull(),
  method: text("method").notNull(),
  kind: text("kind").notNull().default("wage"), // 'wage' | 'advance'
  expenseId: integer("expense_id").notNull(),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelledBy: integer("cancelled_by").references(() => users.id),
  cancelReason: text("cancel_reason"),
});

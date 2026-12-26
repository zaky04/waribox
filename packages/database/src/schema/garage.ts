import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { productVariants } from "./products";
import { stores } from "./stores";
import { users } from "./users";

// Module « Garage / mécanique » (voir packages/core/src/modules/garage). `customer_id` sans clé étrangère : un appareil
// relié numérote ses clients autrement que le Maître ; le nom et le téléphone sont donc recopiés sur la ligne.
export const garageVehicles = sqliteTable("garage_vehicles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  customerId: integer("customer_id").notNull(),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone"),
  plate: text("plate").notNull(),
  // Immatriculation réduite à ses lettres et chiffres : « AB-123 » et « ab 123 » désignent le même véhicule.
  plateKey: text("plate_key").notNull().unique(),
  model: text("model").notNull(),
  mileage: integer("mileage"),
  notes: text("notes"),
  // Rappel d'entretien : date (jour local) et quoi faire ; `reminded_at` = dernier message préparé (rien n'est envoyé seul).
  nextServiceDate: text("next_service_date"),
  nextServiceNote: text("next_service_note"),
  remindedAt: text("reminded_at"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Ordre de réparation : « quote » (devis) → « accepted » → « in_progress » → « done » → « invoiced », ou « cancelled ».
// Les pièces ne sortent du stock qu'à la facturation (la vente). `deposit` = acompte encaissé, pas du chiffre d'affaires.
export const garageOrders = sqliteTable("garage_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  number: text("number").notNull().unique(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  vehicleId: integer("vehicle_id")
    .notNull()
    .references(() => garageVehicles.id),
  customerId: integer("customer_id").notNull(),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone"),
  description: text("description").notNull(),
  mileage: integer("mileage"),
  status: text("status").notNull().default("quote"),
  deposit: real("deposit").notNull().default(0),
  depositOutcome: text("deposit_outcome"), // 'refunded' | 'kept'
  saleId: integer("sale_id"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedBy: integer("closed_by").references(() => users.id),
  closedAt: text("closed_at"),
  // Début des travaux, jamais effacé : ensuite retirer ou baisser une ligne demande un responsable et un motif.
  startedAt: text("started_at"),
  cancelReason: text("cancel_reason"),
  // Mécanicien (employé `salon_staff`), sans clé étrangère : ces employés ne sont pas dans l'instantané réseau.
  mechanicId: integer("mechanic_id"),
  // Garantie fixée à la facturation (0 = aucune) ; `warranty_km` limite en kilomètres parcourus depuis la réception.
  warrantyMonths: integer("warranty_months").notNull().default(0),
  warrantyKm: integer("warranty_km"),
  warrantyUntil: text("warranty_until"),
});

export const garageOrderLines = sqliteTable("garage_order_lines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: integer("order_id")
    .notNull()
    .references(() => garageOrders.id),
  kind: text("kind").notNull(), // 'part' | 'labor'
  variantId: integer("variant_id").references(() => productVariants.id), // NULL pour la main-d'œuvre
  label: text("label").notNull(),
  quantity: real("quantity").notNull(),
  unitPrice: real("unit_price").notNull(), // TTC
  // Pièce à prendre en réserve plutôt qu'en surface de vente.
  fromReserve: integer("from_reserve", { mode: "boolean" }).notNull().default(false),
});

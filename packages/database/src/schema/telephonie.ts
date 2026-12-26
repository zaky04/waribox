import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { customers } from "./customers";
import { products, productVariants } from "./products";
import { stores } from "./stores";
import { users } from "./users";

// Module « Téléphonie / électronique » (voir packages/core/src/modules/telephonie). Le stock reste celui de WariBox
// (stock_movements) : ces tables ne disent que QUELS appareils (numéro de série / IMEI) composent ce stock, à qui
// chacun a été vendu, et les réparations confiées à l'atelier.

export const telephonieProfiles = sqliteTable("telephonie_profiles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  productId: integer("product_id")
    .notNull()
    .unique()
    .references(() => products.id),
  // Suivi à l'unité : chaque pièce vendue doit porter son numéro de série / IMEI.
  trackSerial: integer("track_serial", { mode: "boolean" }).notNull().default(false),
  // Durée de garantie en mois (0 = pas de garantie).
  warrantyMonths: integer("warranty_months").notNull().default(0),
});

export const telephonieUnits = sqliteTable("telephonie_units", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  // Normalisé (majuscules, sans espaces ni tirets) : un appareil n'existe qu'une fois.
  serial: text("serial").notNull().unique(),
  // Second IMEI d'un appareil double SIM (saisi « IMEI1 + IMEI2 ») ; NULL sinon.
  serial2: text("serial2"),
  status: text("status").notNull().default("in_stock"), // 'in_stock' | 'sold' | 'removed'
  purchaseId: integer("purchase_id"),
  note: text("note"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Une ligne par vente d'un appareil : un appareil rendu puis revendu garde toute son histoire.
export const telephonieUnitSales = sqliteTable("telephonie_unit_sales", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  unitId: integer("unit_id")
    .notNull()
    .references(() => telephonieUnits.id),
  saleId: integer("sale_id").notNull(),
  // Figées à la vente : changer la durée d'un produit ne change pas les garanties déjà données.
  warrantyMonths: integer("warranty_months").notNull().default(0),
  warrantyEnd: text("warranty_end"), // jour local AAAA-MM-JJ, inclus
  refundId: integer("refund_id"), // renseigné quand l'appareil a été repris
  boughtBackAt: text("bought_back_at"), // renseigné quand la boutique a racheté l'appareil au client
  variantId: integer("variant_id"), // article vendu, gardé quand le rachat range l'appareil sous un autre
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Atelier de réparation. L'acompte est de l'argent encaissé qui n'est pas encore du chiffre d'affaires : la vente
// n'existe qu'à la remise (ou quand l'acompte est conservé après annulation).
export const telephonieRepairs = sqliteTable("telephonie_repairs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  number: text("number").notNull().unique(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  customerId: integer("customer_id")
    .notNull()
    .references(() => customers.id),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone"),
  device: text("device").notNull(),
  serial: text("serial"),
  problem: text("problem").notNull(),
  // État et accessoires à la réception (rayures, coque, chargeur…).
  intakeNotes: text("intake_notes"),
  quote: real("quote"), // TTC ; NULL = pas encore chiffré
  deposit: real("deposit").notNull().default(0),
  depositMethod: text("deposit_method"), // mode du dernier acompte
  status: text("status").notNull().default("received"), // 'received' | 'quoted' | 'repairing' | 'ready' | 'delivered' | 'cancelled'
  depositOutcome: text("deposit_outcome"), // 'refunded' | 'kept'
  saleId: integer("sale_id"),
  cancelReason: text("cancel_reason"),
  // Posé au passage à « prêt » : sert aux relances des appareils non retirés.
  readyAt: text("ready_at"),
  remindedAt: text("reminded_at"),
  warrantyDays: integer("warranty_days").notNull().default(0), // 0 = réparation sans garantie
  warrantyEnd: text("warranty_end"), // jour local, inclus, posé à la remise
  warrantyOfId: integer("warranty_of_id"), // retour sous garantie d'une réparation
  technicianId: integer("technician_id"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedBy: integer("closed_by").references(() => users.id),
  closedAt: text("closed_at"),
});

// Pièces détachées d'une réparation : comprises dans le devis, sorties du stock à la remise (seul leur coût compte).
export const telephonieRepairParts = sqliteTable("telephonie_repair_parts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  repairId: integer("repair_id")
    .notNull()
    .references(() => telephonieRepairs.id),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  quantity: real("quantity").notNull(),
});

// Rachat d'un appareil d'occasion à un particulier : la marchandise entre par un achat ordinaire, cette ligne garde qui
// l'a vendue. Avec `method` « trade_in », la valeur reste due jusqu'à être déduite d'une vente (ou payée).
export const telephonieBuybacks = sqliteTable("telephonie_buybacks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  number: text("number").notNull().unique(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  serial: text("serial").notNull(),
  serial2: text("serial2"),
  sellerName: text("seller_name").notNull(),
  sellerPhone: text("seller_phone"),
  sellerIdType: text("seller_id_type"),
  sellerIdNumber: text("seller_id_number").notNull(),
  conditionNotes: text("condition_notes"),
  price: real("price").notNull(),
  method: text("method").notNull(), // 'cash' | 'mobile_money' | 'card' | 'trade_in'
  purchaseId: integer("purchase_id").notNull(),
  saleId: integer("sale_id"), // vente dont la reprise a été déduite
  closedAt: text("closed_at"), // reprise déduite ou payée
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const telephonieTechnicians = sqliteTable("telephonie_technicians", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  name: text("name").notNull(),
  phone: text("phone"),
  commissionPercent: real("commission_percent").notNull().default(0),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Grand livre : une ligne à la remise, une ligne négative au remboursement.
export const telephonieCommissionEntries = sqliteTable("telephonie_commission_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  technicianId: integer("technician_id").notNull(),
  repairId: integer("repair_id").notNull(),
  saleId: integer("sale_id").notNull(),
  refundId: integer("refund_id"),
  baseAmount: real("base_amount").notNull(),
  commission: real("commission").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const telephonieCommissionPayouts = sqliteTable("telephonie_commission_payouts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  technicianId: integer("technician_id").notNull(),
  amount: real("amount").notNull(),
  method: text("method").notNull(),
  expenseId: integer("expense_id").notNull(),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelledBy: integer("cancelled_by"),
  cancelReason: text("cancel_reason"),
});

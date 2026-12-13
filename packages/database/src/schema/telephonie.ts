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

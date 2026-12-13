import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { customers } from "./customers";
import { products } from "./products";
import { stores } from "./stores";
import { suppliers } from "./suppliers";
import { users } from "./users";

// Module « Dépôt de boissons / buvette » (voir packages/core/src/modules/boissons). Le stock de boissons PLEINES reste
// celui de WariBox, tenu en bouteilles ; ces tables ne portent que les emballages consignés.

// Type d'emballage consigné, partagé par plusieurs boissons (ex. « bouteille 30 cl Coca », « casier 24 »).
export const boissonContainers = sqliteTable("boisson_containers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  kind: text("kind").notNull(), // 'bottle' | 'crate'
  depositAmount: real("deposit_amount").notNull().default(0),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Fiche emballages d'un produit : quel type de bouteille et de casier il utilise, et la vente au casier.
export const boissonProfiles = sqliteTable("boisson_profiles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  productId: integer("product_id")
    .notNull()
    .unique()
    .references(() => products.id),
  bottleContainerId: integer("bottle_container_id").references(() => boissonContainers.id),
  crateContainerId: integer("crate_container_id").references(() => boissonContainers.id),
  bottlesPerCrate: integer("bottles_per_crate").notNull().default(0), // 0 = pas de vente au casier
  cratePrice: real("crate_price").notNull().default(0), // prix TTC du casier de boisson, 0 = prix unitaire × contenance
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Grand livre des emballages VIDES en magasin (jamais de solde stocké : SUM(quantity_delta)).
export const boissonEmptyMovements = sqliteTable("boisson_empty_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  containerId: integer("container_id")
    .notNull()
    .references(() => boissonContainers.id),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  quantityDelta: integer("quantity_delta").notNull(),
  // 'exchange' | 'exchange_return' | 'customer_return' | 'supplier_return' | 'adjustment'
  movementType: text("movement_type").notNull(),
  referenceType: text("reference_type"),
  referenceId: integer("reference_id"),
  note: text("note"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Grand livre des consignes : emballages que des clients détiennent contre une consigne versée.
export const boissonDepositMovements = sqliteTable("boisson_deposit_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  customerId: integer("customer_id")
    .notNull()
    .references(() => customers.id),
  containerId: integer("container_id")
    .notNull()
    .references(() => boissonContainers.id),
  quantityDelta: integer("quantity_delta").notNull(),
  amountDelta: real("amount_delta").notNull(),
  // 'deposit_sale' | 'deposit_return' | 'deposit_refund'
  movementType: text("movement_type").notNull(),
  referenceType: text("reference_type"),
  referenceId: integer("reference_id"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Grand livre des consignes VERSÉES aux fournisseurs : payées à part à la réception, récupérées quand on rend les vides.
export const boissonSupplierDeposits = sqliteTable("boisson_supplier_deposit_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  supplierId: integer("supplier_id")
    .notNull()
    .references(() => suppliers.id),
  containerId: integer("container_id")
    .notNull()
    .references(() => boissonContainers.id),
  quantityDelta: integer("quantity_delta").notNull(),
  amountDelta: real("amount_delta").notNull(),
  // 'deposit_paid' | 'deposit_recovered'
  movementType: text("movement_type").notNull(),
  referenceType: text("reference_type"),
  referenceId: integer("reference_id"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

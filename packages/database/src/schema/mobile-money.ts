import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { stores } from "./stores";
import { users } from "./users";

// Module « Mobile Money » (voir packages/core/src/modules/mobilemoney). L'application ENREGISTRE les opérations faites
// sur le téléphone de l'opérateur ; elle ne déplace aucun argent. Un compte = le solde électronique d'un opérateur
// dans une boutique. Ce solde n'est jamais stocké : c'est la somme des opérations (moins celles annulées).
export const mobileMoneyOperators = sqliteTable("mobile_money_operators", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  name: text("name").notNull(),
  kind: text("kind").notNull().default("money"), // 'money' (argent électronique) | 'airtime' (crédit et forfaits)
  lowBalanceThreshold: real("low_balance_threshold").notNull().default(0),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const mobileMoneyOperations = sqliteTable("mobile_money_operations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  operatorId: integer("operator_id")
    .notNull()
    .references(() => mobileMoneyOperators.id),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  type: text("type").notNull(), // 'deposit' | 'withdrawal' | 'supply' | 'cashout' | 'commission' | 'opening' | 'count' | 'airtime_sale'
  amount: real("amount").notNull(),
  fee: real("fee").notNull().default(0), // frais payés par le client en espèces
  floatDelta: real("float_delta").notNull(),
  // Effet sur la valeur du compte au coût : égal à floatDelta pour l'argent ; pour le crédit, ce qu'il a coûté.
  valueDelta: real("value_delta").notNull().default(0),
  customerName: text("customer_name"),
  idDocument: text("id_document"), // type et numéro ; jamais à l'audit, sur un ticket ni dans les exports
  method: text("method"), // NULL = aucun argent ne bouge hors du solde électronique
  phone: text("phone"),
  reference: text("reference"),
  note: text("note"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledBy: integer("cancelled_by").references(() => users.id),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
});

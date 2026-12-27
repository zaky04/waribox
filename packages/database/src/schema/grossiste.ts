import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";

// Module « Grossiste / demi-gros » (voir packages/core/src/modules/grossiste). Le stock, les ventes et les créances
// restent ceux du cœur ; ces tables portent les commerciaux, les commandes, les tournées et les commissions.

export const grossisteReps = sqliteTable(
  "grossiste_reps",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    storeId: integer("store_id").notNull(),
    name: text("name").notNull(),
    phone: text("phone"),
    commissionPercent: real("commission_percent").notNull().default(0),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [unique().on(t.storeId, t.name)],
);

// Conditions d'un client : son commercial et son délai de paiement (NULL = délai des réglages).
export const grossisteClients = sqliteTable("grossiste_clients", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  customerId: integer("customer_id").notNull().unique(),
  repId: integer("rep_id"),
  paymentTermDays: integer("payment_term_days"),
});

// Une ligne par vente attribuée à un commercial ou faite en tournée. Le taux et la règle de commission sont figés.
export const grossisteSales = sqliteTable("grossiste_sales", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  saleId: integer("sale_id").notNull().unique(),
  storeId: integer("store_id").notNull(),
  repId: integer("rep_id"),
  commissionPercent: real("commission_percent").notNull().default(0),
  commissionBasis: text("commission_basis").notNull().default("collected"),
  tourId: integer("tour_id"),
  // Espèces encaissées par le livreur, à remettre à la caisse.
  driverCash: real("driver_cash").notNull().default(0),
  settlementId: integer("settlement_id"),
});

// Commande : « pending » → « delivered » (vente créée) ou « cancelled ». `items` = JSON [{variantId, quantity, unitPrice}].
export const grossisteOrders = sqliteTable("grossiste_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  customerId: integer("customer_id").notNull(),
  repId: integer("rep_id"),
  items: text("items").notNull(),
  status: text("status").notNull().default("pending"),
  tourId: integer("tour_id"),
  saleId: integer("sale_id"),
  note: text("note"),
  cancelReason: text("cancel_reason"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedAt: text("closed_at"),
});

// Tournée : les marchandises chargées RESTENT dans le stock de la surface jusqu'à leur vente. `loaded` = JSON
// [{variantId, quantity}], `closing` = JSON [{variantId, expected, returned}] (returned null = abandon).
export const grossisteTours = sqliteTable("grossiste_tours", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  driverId: integer("driver_id").notNull(),
  loaded: text("loaded").notNull(),
  closing: text("closing"),
  missingUnits: real("missing_units").notNull().default(0),
  status: text("status").notNull().default("open"),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedBy: integer("closed_by"),
  closedAt: text("closed_at"),
});

export const grossisteSettlements = sqliteTable("grossiste_settlements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  driverId: integer("driver_id").notNull(),
  expected: real("expected").notNull(),
  counted: real("counted").notNull(),
  difference: real("difference").notNull(),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Commission versée : toujours adossée à une dépense, qui porte la trésorerie et le tiroir-caisse.
export const grossisteCommissionPayouts = sqliteTable("grossiste_commission_payouts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  repId: integer("rep_id").notNull(),
  amount: real("amount").notNull(),
  method: text("method").notNull(),
  expenseId: integer("expense_id").notNull(),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
});

// Ancienne dette encaissée pendant une tournée : le règlement est celui du cœur, ceci dit qui détient les espèces.
export const grossisteTourRepayments = sqliteTable("grossiste_tour_repayments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tourId: integer("tour_id").notNull(),
  repaymentId: integer("repayment_id").notNull().unique(),
  driverCash: real("driver_cash").notNull().default(0),
  settlementId: integer("settlement_id"),
});

// Dette d'un livreur : « shortfall » (manque à une remise), « repayment » (il rembourse) ou « writeoff » (passé en
// perte). Le solde se recalcule ; une annulation garde la ligne avec son motif.
export const grossisteDriverDebts = sqliteTable("grossiste_driver_debts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  driverId: integer("driver_id").notNull(),
  kind: text("kind").notNull(),
  amount: real("amount").notNull(),
  method: text("method"),
  settlementId: integer("settlement_id"),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelledBy: integer("cancelled_by"),
  cancelReason: text("cancel_reason"),
});

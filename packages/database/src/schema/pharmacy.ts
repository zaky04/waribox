import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Pharmacie : assurance / tiers payant. L'organisme est un PAYEUR, pas un client. Écritures réservées au Maître
// (tables hors instantané réseau).
export const pharmacyInsurers = sqliteTable("pharmacy_insurers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  contact: text("contact"),
  // Taux de prise en charge proposé à la vente (%), corrigeable à chaque vente.
  coverageRate: real("coverage_rate").notNull(),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
});

// Exceptions au défaut « pris en charge = produit sur ordonnance ».
export const pharmacyInsurableProducts = sqliteTable("pharmacy_insurable_products", {
  productId: integer("product_id").primaryKey(),
  insurable: integer("insurable", { mode: "boolean" }).notNull(),
});

export const insuranceClaims = sqliteTable("insurance_claims", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  saleId: integer("sale_id").notNull(),
  insurerId: integer("insurer_id").notNull(),
  storeId: integer("store_id"),
  userId: integer("user_id").notNull(),
  memberNumber: text("member_number").notNull(),
  patientName: text("patient_name").notNull(),
  // Taux et montants figés à la vente.
  rate: real("rate").notNull(),
  baseAmount: real("base_amount").notNull(),
  amount: real("amount").notNull(),
  invoicedAt: text("invoiced_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
});

// Part d'un remboursement qui revient à l'organisme ; `lostAmount` = portion qui avait été passée en perte (rejet).
export const insuranceClaimRefunds = sqliteTable("insurance_claim_refunds", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  claimId: integer("claim_id").notNull(),
  refundId: integer("refund_id").notNull(),
  amount: real("amount").notNull(),
  lostAmount: real("lost_amount").notNull().default(0),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
});

export const insuranceRejections = sqliteTable("insurance_rejections", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  claimId: integer("claim_id").notNull(),
  amount: real("amount").notNull(),
  mode: text("mode").notNull(), // "patient" | "loss"
  reason: text("reason").notNull(),
  creditId: integer("credit_id"),
  userId: integer("user_id").notNull(),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
});

export const insurancePayments = sqliteTable("insurance_payments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  insurerId: integer("insurer_id").notNull(),
  storeId: integer("store_id"),
  method: text("method").notNull(),
  amount: real("amount").notNull(),
  paidAt: text("paid_at").notNull(),
  note: text("note"),
  userId: integer("user_id").notNull(),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  cancelledAt: text("cancelled_at"),
  cancelledBy: integer("cancelled_by"),
  cancelReason: text("cancel_reason"),
});

export const insurancePaymentLines = sqliteTable("insurance_payment_lines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  paymentId: integer("payment_id").notNull(),
  claimId: integer("claim_id").notNull(),
  amount: real("amount").notNull(),
});

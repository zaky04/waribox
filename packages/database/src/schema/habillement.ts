import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Habillement : avoirs (bons d'achat) rendus au client à la place de l'argent. Le solde n'est jamais stocké : montant
// de l'avoir moins ses utilisations. Sans clé étrangère vers les ventes ni les clients : tables du Maître seulement.
export const clothingVouchers = sqliteTable("clothing_vouchers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  number: text("number").notNull().unique(),
  storeId: integer("store_id").notNull(),
  customerId: integer("customer_id"),
  refundId: integer("refund_id").notNull(),
  /** Vente remboursée. */
  saleId: integer("sale_id").notNull(),
  amount: real("amount").notNull(),
  /** Part de cet avoir qui rend ce que la vente remboursée avait payé avec un avoir. */
  fromVoucher: real("from_voucher").notNull().default(0),
  createdBy: integer("created_by").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const clothingVoucherUses = sqliteTable("clothing_voucher_uses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  voucherId: integer("voucher_id").notNull(),
  saleId: integer("sale_id").notNull(),
  amount: real("amount").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Argent pris par le propriétaire pour lui-même : ni charge ni chiffre d'affaires. L'argent passe par `payments`
// (référence « owner_withdrawal »). Une erreur de saisie s'annule avec un motif, rien n'est effacé.
export const ownerWithdrawals = sqliteTable("owner_withdrawals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  amount: real("amount").notNull(),
  method: text("method").notNull(),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelledBy: integer("cancelled_by"),
  cancelReason: text("cancel_reason"),
});

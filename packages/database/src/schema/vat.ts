import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { stores } from "./stores";
import { users } from "./users";

// Versements de TVA à l'État. Ni une dépense ni une charge : ils éteignent la « TVA due » (collectée pour
// l'État). L'argent passe par `payments` (référence « vat_payment »). Une erreur de saisie s'annule sans rien
// effacer : la ligne reste, avec qui, quand et pourquoi, et une écriture inverse.
export const vatPayments = sqliteTable("vat_payments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Jours locaux « AAAA-MM-JJ » : date du versement et période déclarée.
  paymentDate: text("payment_date").notNull(),
  periodFrom: text("period_from").notNull(),
  periodTo: text("period_to").notNull(),
  amount: real("amount").notNull(),
  method: text("method").notNull(),
  note: text("note"),
  storeId: integer("store_id").references(() => stores.id),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelledBy: integer("cancelled_by").references(() => users.id),
  cancelReason: text("cancel_reason"),
});

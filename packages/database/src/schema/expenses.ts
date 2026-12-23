import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { stores } from "./stores";
import { users } from "./users";

// Dépenses/charges non liées à un achat de marchandise (loyer, salaires,
// électricité...) — nécessaires pour que le compte de résultat simplifié
// reflète les charges réelles de l'entreprise, pas seulement le coût des
// marchandises vendues (voir AccountingService.getIncomeStatement). Chaque
// dépense a aussi une ligne miroir dans `payments` (referenceType: "expense")
// pour que getCashFlow n'ait pas besoin d'un chemin de calcul séparé — voir
// ExpensesService.
export const expenses = sqliteTable("expenses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Voir CLAUDE.md, mode réseau Phase 2 — même rôle que sales.syncId.
  syncId: text("sync_id"),
  category: text("category").notNull(), // texte libre ; suggestions via EXPENSE_CATEGORIES (datalist UI)
  amount: real("amount").notNull(),
  // Date à laquelle la dépense s'applique (ex: loyer de juillet payé le 3
  // août) — distincte de createdAt (horodatage de saisie). Toujours une date
  // pure "YYYY-MM-DD" (10 caractères).
  expenseDate: text("expense_date").notNull(),
  note: text("note"),
  paymentMethod: text("payment_method"), // 'cash' | 'card' | 'mobile_money' | 'bank_transfer' | 'other' | null
  userId: integer("user_id").references(() => users.id),
  // Photo du justificatif (vignette, voir cleanProductImage), exigée au-delà d'un seuil pour un dépôt de gaz. Locale.
  receiptImage: text("receipt_image"),
  storeId: integer("store_id").references(() => stores.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  // Dépôt de gaz : une dépense ne se supprime pas, elle s'annule. La ligne reste, et une ligne inverse (montant
  // négatif, `reversesExpenseId`) datée du jour de l'annulation porte l'effet contraire.
  cancelledAt: text("cancelled_at"),
  cancelledBy: integer("cancelled_by"),
  cancelReason: text("cancel_reason"),
  reversesExpenseId: integer("reverses_expense_id"),
});

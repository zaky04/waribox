import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Location de matériel. Le matériel reste dans le stock du cœur (il nous appartient même dehors) : ces tables disent ce
// qui est réservé, sorti et revenu. Pas de clé étrangère vers les clients ni les ventes ; tenues par le Maître seul.

/** Fiche d'un article loué (une par variante). */
export const locationItems = sqliteTable("location_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  variantId: integer("variant_id").notNull().unique(),
  dailyRate: real("daily_rate").notNull(),
  cautionPerUnit: real("caution_per_unit").notNull().default(0),
  replacementPrice: real("replacement_price").notNull().default(0),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
});

export const locationBookings = sqliteTable("location_bookings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  number: text("number").notNull(),
  storeId: integer("store_id").notNull(),
  customerId: integer("customer_id").notNull(),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone"),
  startDate: text("start_date").notNull(), // jour local de sortie prévu
  endDate: text("end_date").notNull(), // jour local de retour prévu
  days: integer("days").notNull(), // jours facturés
  status: text("status", { enum: ["reserved", "out", "closed", "cancelled"] }).notNull().default("reserved"),
  rentalTotal: real("rental_total").notNull(),
  advance: real("advance").notNull().default(0),
  advanceMethod: text("advance_method"),
  advanceOutcome: text("advance_outcome"), // 'refunded' | 'kept' après annulation
  caution: real("caution").notNull().default(0), // encaissée au départ
  cautionMethod: text("caution_method"),
  cautionUsed: real("caution_used").notNull().default(0), // retenue à la clôture
  penalty: real("penalty").notNull().default(0),
  damages: real("damages").notNull().default(0),
  rentalSaleId: integer("rental_sale_id"),
  chargesSaleId: integer("charges_sale_id"),
  note: text("note"),
  deliveryFee: real("delivery_fee").notNull().default(0), // compris dans rentalTotal
  setupFee: real("setup_fee").notNull().default(0), // installation, comprise dans rentalTotal
  idDocument: text("id_document"), // facultative : sur le contrat seulement, jamais sur le ticket ni à l'audit
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  departedAt: text("departed_at"),
  closedBy: integer("closed_by"),
  closedAt: text("closed_at"),
});

export const locationBookingLines = sqliteTable("location_booking_lines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  bookingId: integer("booking_id").notNull(),
  variantId: integer("variant_id").notNull(),
  quantity: real("quantity").notNull(),
  dailyRate: real("daily_rate").notNull(), // figé à la réservation
  replacementPrice: real("replacement_price").notNull().default(0),
});

/** Un retour, partiel ou complet. Ce qui n'est déclaré nulle part est encore dehors. */
export const locationReturns = sqliteTable("location_returns", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  bookingId: integer("booking_id").notNull(),
  lineId: integer("line_id").notNull(),
  good: real("good").notNull().default(0),
  broken: real("broken").notNull().default(0),
  missing: real("missing").notNull().default(0),
  repair: real("repair").notNull().default(0), // abîmé mais réparable : reste au stock, indisponible
  repairFee: real("repair_fee").notNull().default(0), // réparation facturée au client à la clôture
  lateDays: integer("late_days").notNull().default(0),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

/** Sortie d'atelier d'un matériel en réparation : réparé (de nouveau disponible) ou irréparable (perte). */
export const locationRepairOutcomes = sqliteTable("location_repair_outcomes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  returnId: integer("return_id").notNull(),
  repaired: real("repaired").notNull().default(0),
  scrapped: real("scrapped").notNull().default(0),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

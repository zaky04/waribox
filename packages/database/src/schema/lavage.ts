import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";
import { productVariants } from "./products";
import { salonStaff } from "./salon";

// Module « Lavage auto » (voir packages/core/src/modules/lavage). Les prestations, les laveurs et les commissions sont
// ceux des tables `salon_*` : seule la file des véhicules est propre à ce métier.

// Véhicule dans la file : « waiting » (en attente) → « washing » (en lavage) → « done » (prêt) → « paid » (encaissé,
// `sale_id` renseigné) ; ou « cancelled ». Un véhicule payé d'avance porte `sale_id` et reste dans la file jusqu'à
// « prêt », où il passe à « paid ». `started_at` (premier démarrage) n'est jamais effacé. `day` est local et `number` le rang d'arrivée du jour dans la boutique.
export const washTickets = sqliteTable("wash_tickets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  day: text("day").notNull(),
  number: integer("number").notNull(),
  plate: text("plate"),
  vehicle: text("vehicle"),
  staffId: integer("staff_id").references(() => salonStaff.id),
  customerId: integer("customer_id"),
  clientName: text("client_name"),
  clientPhone: text("client_phone"),
  status: text("status").notNull().default("waiting"),
  note: text("note"),
  saleId: integer("sale_id"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedAt: text("closed_at"),
  startedAt: text("started_at"),
  doneAt: text("done_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
  sizeId: integer("size_id").references(() => washSizes.id),
  // Lavage offert (fidélité) : ce qui a été offert, écrit à l'encaissement. NULL = lavage payant.
  freeAmount: real("free_amount"),
});

// Laveurs d'un véhicule. `share` en pourcentage de la prestation ; NULL = parts égales. `wash_tickets.staff_id` garde le
// premier d'entre eux.
export const washTicketWashers = sqliteTable(
  "wash_ticket_washers",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    ticketId: integer("ticket_id")
      .notNull()
      .references(() => washTickets.id),
    staffId: integer("staff_id")
      .notNull()
      .references(() => salonStaff.id),
    share: real("share"),
  },
  (t) => [unique().on(t.ticketId, t.staffId)],
);

// Gabarits de véhicule (moto, berline, 4×4…).
export const washSizes = sqliteTable("wash_sizes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
});

// Prix d'une prestation pour un gabarit : une variante à part (`variant_id`) de la prestation de base, avec son prix.
export const washSizePrices = sqliteTable(
  "wash_size_prices",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    serviceVariantId: integer("service_variant_id")
      .notNull()
      .references(() => productVariants.id),
    sizeId: integer("size_id")
      .notNull()
      .references(() => washSizes.id),
    variantId: integer("variant_id")
      .notNull()
      .unique()
      .references(() => productVariants.id),
  },
  (t) => [unique().on(t.serviceVariantId, t.sizeId)],
);

export const washTicketServices = sqliteTable("wash_ticket_services", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ticketId: integer("ticket_id")
    .notNull()
    .references(() => washTickets.id),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  quantity: real("quantity").notNull().default(1),
});

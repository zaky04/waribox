import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";
import { productVariants } from "./products";
import { stores } from "./stores";
import { users } from "./users";

// Module « Auberge / petit hôtel » (voir packages/core/src/modules/auberge). Une chambre a un prix à la nuit et un prix au
// passage (0 = non proposé) ; un séjour ouvert est la « note » du client, à laquelle s'ajoutent ses consommations.
export const aubergeRooms = sqliteTable(
  "auberge_rooms",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    storeId: integer("store_id")
      .notNull()
      .references(() => stores.id),
    name: text("name").notNull(), // numéro ou nom de la chambre
    roomType: text("room_type"),
    nightPrice: real("night_price").notNull().default(0), // TTC
    passagePrice: real("passage_price").notNull().default(0), // TTC
    passageHours: integer("passage_hours").notNull().default(3),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    needsCleaning: integer("needs_cleaning", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [unique().on(t.storeId, t.name)],
);

// Séjour : « open » → « done » (encaissé, `sale_id`) ou « cancelled ». Le prix est figé à l'arrivée ; `check_in_at` est
// en UTC. `deposit` = avance encaissée, pas du chiffre d'affaires. `planned_units` = nuits ou passages prévus.
export const aubergeStays = sqliteTable("auberge_stays", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  number: text("number").notNull().unique(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  roomId: integer("room_id")
    .notNull()
    .references(() => aubergeRooms.id),
  kind: text("kind").notNull(), // 'night' | 'passage'
  guestName: text("guest_name"),
  guestPhone: text("guest_phone"),
  guestIdNumber: text("guest_id_number"), // pièce d'identité relevée ; jamais sur un ticket ni au journal d'audit
  guests: integer("guests").notNull().default(1),
  plannedUnits: integer("planned_units").notNull().default(1),
  billedUnits: integer("billed_units"),
  unitPrice: real("unit_price").notNull(), // TTC
  deposit: real("deposit").notNull().default(0),
  depositOutcome: text("deposit_outcome"), // 'refunded' | 'kept'
  status: text("status").notNull().default("open"),
  touristTax: real("tourist_tax").notNull().default(0), // par personne et par nuit, figée à l'arrivée ; 0 = aucune
  lateFee: real("late_fee").notNull().default(0), // supplément de départ tardif facturé
  note: text("note"),
  saleId: integer("sale_id"),
  createdBy: integer("created_by").references(() => users.id),
  checkInAt: text("check_in_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedBy: integer("closed_by").references(() => users.id),
  closedAt: text("closed_at"),
});

// Réservation à l'avance (nuitées) : « booked » → « arrived » (devenue le séjour `stay_id`) ou « cancelled ». Les jours
// sont des jours LOCAUX (AAAA-MM-JJ) ; la chambre est prise de l'arrivée au départ exclu.
export const aubergeBookings = sqliteTable("auberge_bookings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  number: text("number").notNull().unique(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  roomId: integer("room_id")
    .notNull()
    .references(() => aubergeRooms.id),
  arrivalDay: text("arrival_day").notNull(),
  nights: integer("nights").notNull(),
  guestName: text("guest_name").notNull(),
  guestPhone: text("guest_phone"),
  guestIdNumber: text("guest_id_number"),
  guests: integer("guests").notNull().default(1),
  unitPrice: real("unit_price").notNull(), // TTC, figé à la réservation
  touristTax: real("tourist_tax").notNull().default(0),
  deposit: real("deposit").notNull().default(0),
  depositOutcome: text("deposit_outcome"), // 'refunded' | 'kept'
  status: text("status").notNull().default("booked"),
  note: text("note"),
  stayId: integer("stay_id").references(() => aubergeStays.id),
  saleId: integer("sale_id"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedBy: integer("closed_by").references(() => users.id),
  closedAt: text("closed_at"),
});

// Consommations portées sur la note : prix figé à l'ajout ; le stock ne sort qu'à l'encaissement (la vente).
export const aubergeStayItems = sqliteTable("auberge_stay_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  stayId: integer("stay_id")
    .notNull()
    .references(() => aubergeStays.id),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  label: text("label").notNull(),
  quantity: real("quantity").notNull(),
  unitPrice: real("unit_price").notNull(), // TTC
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

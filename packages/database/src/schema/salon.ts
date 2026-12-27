import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";
import { productVariants } from "./products";

// Module « Salon de coiffure / beauté » (voir packages/core/src/modules/salon). Une prestation est un produit ordinaire
// (nom, prix) ; ces tables ne portent que sa durée, les employés, les rendez-vous et les commissions.

// Prestation : la variante vendue n'a pas de stock.
export const salonServices = sqliteTable("salon_services", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  variantId: integer("variant_id")
    .notNull()
    .unique()
    .references(() => productVariants.id),
  durationMinutes: integer("duration_minutes").notNull(),
});

// Produit consommé par une prestation : quantité par prestation réalisée, dans l'unité du produit.
export const salonServiceProducts = sqliteTable(
  "salon_service_products",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    serviceVariantId: integer("service_variant_id")
      .notNull()
      .references(() => productVariants.id),
    productVariantId: integer("product_variant_id")
      .notNull()
      .references(() => productVariants.id),
    quantity: real("quantity").notNull(),
  },
  (t) => [unique().on(t.serviceVariantId, t.productVariantId)],
);

// Employé qui réalise les prestations (pas forcément un utilisateur de l'application). Sa commission par défaut est un
// pourcentage du prix payé (`percent`) ou un montant par prestation (`amount`).
export const salonStaff = sqliteTable(
  "salon_staff",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    storeId: integer("store_id").notNull(),
    name: text("name").notNull(),
    commissionKind: text("commission_kind").notNull().default("percent"),
    commissionValue: real("commission_value").notNull().default(0),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [unique().on(t.storeId, t.name)],
);

// Exception à la commission par défaut : pour un employé et une prestation.
export const salonCommissionRules = sqliteTable(
  "salon_commission_rules",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    staffId: integer("staff_id")
      .notNull()
      .references(() => salonStaff.id),
    variantId: integer("variant_id")
      .notNull()
      .references(() => productVariants.id),
    kind: text("kind").notNull(),
    value: real("value").notNull(),
  },
  (t) => [unique().on(t.staffId, t.variantId)],
);

// Rendez-vous : « booked » (prévu) → « arrived » (client là) → « done » (encaissé, `sale_id` renseigné) ; ou
// « cancelled » / « noshow » (annulé / absent). `day` et `start_time` sont locaux.
export const salonAppointments = sqliteTable("salon_appointments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  staffId: integer("staff_id")
    .notNull()
    .references(() => salonStaff.id),
  customerId: integer("customer_id"),
  clientName: text("client_name"),
  clientPhone: text("client_phone"),
  day: text("day").notNull(),
  startTime: text("start_time").notNull(),
  status: text("status").notNull().default("booked"),
  note: text("note"),
  saleId: integer("sale_id"),
  // Dernier rappel préparé (rien n'est envoyé seul) ; effacé si le rendez-vous est déplacé.
  remindedAt: text("reminded_at"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedAt: text("closed_at"),
});

export const salonAppointmentServices = sqliteTable("salon_appointment_services", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  appointmentId: integer("appointment_id")
    .notNull()
    .references(() => salonAppointments.id),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  quantity: real("quantity").notNull().default(1),
});

// Grand livre des commissions : une ligne par prestation vendue et attribuée (taux figé à ce moment), une ligne négative
// par remboursement (`refund_id`). Jamais modifié.
export const salonCommissionEntries = sqliteTable("salon_commission_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  staffId: integer("staff_id")
    .notNull()
    .references(() => salonStaff.id),
  saleId: integer("sale_id").notNull(),
  saleItemId: integer("sale_item_id").notNull(),
  variantId: integer("variant_id").notNull(),
  refundId: integer("refund_id"),
  quantity: real("quantity").notNull(),
  baseAmount: real("base_amount").notNull(),
  commission: real("commission").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Commission versée : toujours adossée à une dépense (`expense_id`), qui porte la trésorerie et le tiroir-caisse.
// Annulée = la dépense est supprimée, la ligne reste avec son motif.
export const salonCommissionPayouts = sqliteTable("salon_commission_payouts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  staffId: integer("staff_id")
    .notNull()
    .references(() => salonStaff.id),
  periodFrom: text("period_from").notNull(),
  periodTo: text("period_to").notNull(),
  amount: real("amount").notNull(),
  method: text("method").notNull(),
  expenseId: integer("expense_id").notNull(),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
});

import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { customers } from "./customers";
import { productVariants } from "./products";
import { stores } from "./stores";
import { users } from "./users";

export const sales = sqliteTable("sales", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Identité universelle indépendante de l'id local auto-incrémenté — voir
  // CLAUDE.md, mode réseau Phase 2 : c'est elle qui circule dans les
  // événements de synchronisation entre appareils, jamais l'id brut (deux
  // appareils ont chacun leurs propres compteurs, sans rapport entre eux).
  // NULL pour toute ligne créée avant l'introduction du mode réseau.
  syncId: text("sync_id").$defaultFn(() => crypto.randomUUID()),
  number: text("number").notNull().unique(), // ex: VTE-2026-000123
  customerId: integer("customer_id").references(() => customers.id),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id),
  // Nullable au niveau colonne (ajoutée par migration, rétro-remplie vers la
  // boutique par défaut) — toujours renseigné pour toute vente créée après
  // l'introduction du multi-boutique.
  storeId: integer("store_id").references(() => stores.id),
  saleMode: text("sale_mode").notNull(), // 'pos' | 'form'
  status: text("status").notNull().default("completed"), // 'draft' | 'completed' | 'cancelled' | 'refunded'
  subtotal: real("subtotal").notNull(),
  discount: real("discount").notNull().default(0),
  taxTotal: real("tax_total").notNull().default(0),
  total: real("total").notNull(),
  paymentStatus: text("payment_status").notNull().default("paid"), // 'paid' | 'partial' | 'credit'
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  // Statut de certification FNE (Facture Normalisée Électronique, Côte
  // d'Ivoire — voir CLAUDE.md) — NULL tant que la FNE n'a jamais été activée
  // pour cette vente, jamais un faux "en attente". Voir packages/core/src/fne/.
  fneStatus: text("fne_status"), // 'pending' | 'sending' | 'certified' | 'failed' | 'uncertain'
  fneReference: text("fne_reference"), // numéro de facture normé renvoyé par la DGI
  fneNcc: text("fne_ncc"),
  fneQrToken: text("fne_qr_token"),
  fneBalanceSticker: integer("fne_balance_sticker"),
  fneError: text("fne_error"),
  fneCertifiedAt: text("fne_certified_at"),
  // Identifiant DGI de la facture certifiée (`invoice.id`) : exigé par l'appel d'avoir.
  fneInvoiceId: text("fne_invoice_id"),
  // Ordonnance (pack Pharmacie) : référence et prescripteur, enregistrés quand la
  // vente contient un produit délivré sur ordonnance.
  prescriptionRef: text("prescription_ref"),
  prescriber: text("prescriber"),
  patientName: text("patient_name"),
  prescriptionDate: text("prescription_date"), // AAAA-MM-JJ
});

export const saleItems = sqliteTable("sale_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Voir le commentaire sur sales.syncId.
  syncId: text("sync_id").$defaultFn(() => crypto.randomUUID()),
  saleId: integer("sale_id")
    .notNull()
    .references(() => sales.id),
  variantId: integer("variant_id")
    .notNull()
    .references(() => productVariants.id),
  quantity: real("quantity").notNull(),
  unitPrice: real("unit_price").notNull(),
  discount: real("discount").notNull().default(0),
  taxRate: real("tax_rate").notNull().default(0),
  total: real("total").notNull(),
  // Ligne vendue en conditionnement (voir core domain/pack.ts) : `quantity` et `unitPrice` restent en unité de base.
  packName: text("pack_name"),
  packFactor: real("pack_factor"),
  // Pharmacie : quantité totale prescrite (unité de la ligne), saisie par le vendeur. NULL = non précisée.
  prescribedQuantity: real("prescribed_quantity"),
  // Offre par quantité appliquée (« 3 pour 2 ») : unités et prix d'un lot au moment de la vente. NULL = sans offre.
  offerQuantity: real("offer_quantity"),
  offerPrice: real("offer_price"),
  // Identifiant DGI de la ligne sur la facture certifiée (`invoice.items[].id`), exigé par l'appel d'avoir.
  fneItemId: text("fne_item_id"),
});

export const payments = sqliteTable("payments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Voir le commentaire sur sales.syncId.
  syncId: text("sync_id").$defaultFn(() => crypto.randomUUID()),
  referenceType: text("reference_type").notNull(), // 'sale' | 'purchase' | 'credit_repayment' | 'debt_payment'
  referenceId: integer("reference_id").notNull(),
  method: text("method").notNull(), // 'cash' | 'card' | 'mobile_money' | 'credit'
  amount: real("amount").notNull(),
  receivedBy: integer("received_by").references(() => users.id),
  // Renseigné pour les paiements de vente/achat/remboursement (ceux qui ont
  // une boutique d'origine) — sert à borner le calcul de l'écart de caisse
  // par boutique (voir CashSessionService.getExpectedCashAmount). Laissé nul
  // pour les autres types de référence (dépense, remboursement de créance...).
  storeId: integer("store_id").references(() => stores.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

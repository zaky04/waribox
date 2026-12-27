import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";
import { customers } from "./customers";
import { products } from "./products";
import { stores } from "./stores";
import { suppliers } from "./suppliers";
import { users } from "./users";

// Module « Dépôt de gaz » (voir packages/core/src/modules/gas). Le stock de bouteilles PLEINES reste celui de
// WariBox (stock_movements) ; ces tables ne portent que ce qui est propre au gaz.

// Fiche gaz d'un produit existant : marque, contenance et consigne par bouteille.
export const gasProfiles = sqliteTable("gas_profiles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  productId: integer("product_id")
    .notNull()
    .unique()
    .references(() => products.id),
  brand: text("brand").notNull().default(""),
  sizeKg: real("size_kg").notNull().default(0),
  depositAmount: real("deposit_amount").notNull().default(0),
  // Troc entre marques, quand c'est CE modèle que le client rend vide : supplément par bouteille, ou refus.
  trocSurcharge: real("troc_surcharge").notNull().default(0),
  trocRefused: integer("troc_refused", { mode: "boolean" }).notNull().default(false),
  color: text("color"),
  wholesalePrice: real("wholesale_price").notNull().default(0),
  wholesaleMinQty: integer("wholesale_min_qty").notNull().default(0),
  officialPrice: real("official_price").notNull().default(0),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Grand livre des bouteilles VIDES en magasin (jamais de solde stocké : SUM(quantity_delta)).
export const gasEmptyMovements = sqliteTable("gas_empty_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  quantityDelta: integer("quantity_delta").notNull(),
  // 'exchange' | 'troc' | 'exchange_return' | 'customer_return' | 'loan_return' | 'supplier_return' | 'adjustment'
  movementType: text("movement_type").notNull(),
  referenceType: text("reference_type"),
  referenceId: integer("reference_id"),
  note: text("note"),
  // Troc : productId est le modèle de la vide reçue, swapProductId celui de la pleine vendue contre elle ;
  // swapFee le supplément facturé (compris dans le prix de la vente).
  swapProductId: integer("swap_product_id").references(() => products.id),
  swapFee: real("swap_fee").notNull().default(0),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Grand livre des bouteilles PRÊTÉES : parties sans vide ni consigne, dues par le client jusqu'au retour.
export const gasLoanMovements = sqliteTable("gas_loan_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  customerId: integer("customer_id")
    .notNull()
    .references(() => customers.id),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  bottlesDelta: integer("bottles_delta").notNull(),
  // 'loan_sale' | 'returned' | 'paid' (perdue ou gardée : devient consignée) | 'refund'
  movementType: text("movement_type").notNull(),
  referenceType: text("reference_type"),
  referenceId: integer("reference_id"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Grand livre des consignes : bouteilles que des clients détiennent contre une consigne versée.
export const gasDepositMovements = sqliteTable("gas_deposit_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  customerId: integer("customer_id")
    .notNull()
    .references(() => customers.id),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  bottlesDelta: integer("bottles_delta").notNull(),
  amountDelta: real("amount_delta").notNull(),
  // 'deposit_sale' | 'bottle_returned' | 'adjustment'
  movementType: text("movement_type").notNull(),
  referenceType: text("reference_type"),
  referenceId: integer("reference_id"),
  note: text("note"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Livraison de gaz à domicile. Aucun stock n'est bougé tant que la livraison n'est pas validée (« réservé »).
export const gasDeliveries = sqliteTable("gas_deliveries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  customerId: integer("customer_id")
    .notNull()
    .references(() => customers.id),
  address: text("address"),
  area: text("area"),
  slot: text("slot").notNull().default("any"), // 'any' | 'morning' | 'afternoon' | 'evening'
  note: text("note"),
  // 'pending' | 'delivering' (en cours de validation) | 'delivered' | 'failed' | 'cancelled'
  status: text("status").notNull().default("pending"),
  mode: text("mode").notNull(), // 'exchange' | 'deposit'
  paymentMethod: text("payment_method").notNull().default("cash"),
  driverId: integer("driver_id").references(() => users.id),
  // JSON : [{ productId, variantId, quantity }]
  items: text("items").notNull(),
  saleId: integer("sale_id"),
  // Espèces que le livreur doit remettre à la caisse (gaz payé en espèces + consigne).
  collectedCash: real("collected_cash").notNull().default(0),
  // Frais de livraison facultatifs (0 = aucun) : compris dans la vente, recette, jamais une consigne.
  deliveryFee: real("delivery_fee").notNull().default(0),
  // Acompte encaissé à la commande (0 = aucun) et son moyen : déduit de la vente, rendu si la commande n'aboutit pas.
  advance: real("advance").notNull().default(0),
  advanceMethod: text("advance_method"),
  deliveredAt: text("delivered_at"),
  settlementId: integer("settlement_id"),
  // Tournée (gas_tours) dont cette commande fait partie : ses bouteilles sont déjà sur le véhicule.
  tourId: integer("tour_id"),
  failedReason: text("failed_reason"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Remise des espèces d'un livreur à la caisse : attendu, compté, écart.
export const gasDriverSettlements = sqliteTable("gas_driver_settlements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  driverId: integer("driver_id")
    .notNull()
    .references(() => users.id),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  expected: real("expected").notNull(),
  counted: real("counted").notNull(),
  difference: real("difference").notNull(),
  deliveriesCount: integer("deliveries_count").notNull(),
  note: text("note"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Grand livre des consignes VERSÉES aux fournisseurs : payées à part pour les bouteilles neuves, récupérées quand
// les vides repartent définitivement.
export const gasSupplierDeposits = sqliteTable("gas_supplier_deposit_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  supplierId: integer("supplier_id")
    .notNull()
    .references(() => suppliers.id),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  bottlesDelta: integer("bottles_delta").notNull(),
  amountDelta: real("amount_delta").notNull(),
  // 'deposit_paid' | 'deposit_recovered'
  movementType: text("movement_type").notNull(),
  referenceType: text("reference_type"),
  referenceId: integer("reference_id"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Bouteilles défectueuses (fuite, valve) : à part du stock vendable jusqu'à leur échange. cost_delta = coût du gaz
// d'une pleine.
export const gasDefectiveMovements = sqliteTable("gas_defective_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  content: text("content").notNull(), // 'full' | 'empty'
  quantityDelta: integer("quantity_delta").notNull(),
  costDelta: real("cost_delta").notNull().default(0),
  movementType: text("movement_type").notNull(), // 'declared' | 'supplier_exchange' | 'cancelled'
  photo: text("photo"),
  note: text("note"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Comptage du soir : ce qui était attendu et ce qui a été compté, figés (jamais modifiés).
export const gasCounts = sqliteTable("gas_counts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  lines: text("lines").notNull(), // JSON : GasCountLine[]
  missing: integer("missing").notNull().default(0),
  missingValue: real("missing_value").notNull().default(0),
  note: text("note"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Tournée d'un livreur : bouteilles pleines chargées (JSON [{ productId, variantId, quantity }]), PIN du livreur au
// départ et au retour, puis bilan de clôture (attendu / compté, par modèle). Une seule tournée ouverte par livreur.
export const gasTours = sqliteTable("gas_tours", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id),
  driverId: integer("driver_id")
    .notNull()
    .references(() => users.id),
  status: text("status").notNull().default("open"), // 'open' | 'closed'
  loaded: text("loaded").notNull(),
  // JSON : [{ productId, expectedFull, fullReturned, expectedEmpty, emptiesReturned }] (rempli à la clôture)
  closing: text("closing"),
  gapFull: integer("gap_full").notNull().default(0),
  gapEmpty: integer("gap_empty").notNull().default(0),
  settlementId: integer("settlement_id"),
  departPinAt: text("depart_pin_at").notNull(),
  returnPinAt: text("return_pin_at"),
  note: text("note"),
  createdBy: integer("created_by").references(() => users.id),
  closedBy: integer("closed_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  closedAt: text("closed_at"),
});

// Barème de commission d'un livreur : montant par bouteille livrée + % des frais de livraison (0 = rien).
export const gasDriverRates = sqliteTable("gas_driver_rates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  driverId: integer("driver_id")
    .notNull()
    .unique()
    .references(() => users.id),
  perBottle: real("per_bottle").notNull().default(0),
  feePercent: real("fee_percent").notNull().default(0),
});

// Grand livre des commissions gagnées par les livreurs : une ligne par livraison validée, une ligne négative par
// remboursement (taux figé). Jamais modifié.
export const gasDriverCommissionEntries = sqliteTable("gas_driver_commission_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  driverId: integer("driver_id")
    .notNull()
    .references(() => users.id),
  deliveryId: integer("delivery_id").notNull(),
  saleId: integer("sale_id").notNull(),
  refundId: integer("refund_id"),
  bottles: integer("bottles").notNull(),
  bottleCommission: real("bottle_commission").notNull(),
  feeCommission: real("fee_commission").notNull(),
  commission: real("commission").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Commission versée : adossée à une dépense (trésorerie et tiroir). Annulée = dépense supprimée, ligne gardée.
export const gasDriverCommissionPayouts = sqliteTable("gas_driver_commission_payouts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  driverId: integer("driver_id")
    .notNull()
    .references(() => users.id),
  amount: real("amount").notNull(),
  method: text("method").notNull(),
  expenseId: integer("expense_id").notNull(),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
});

// Paiement mobile d'une vente de gaz : opérateur et référence de la transaction (4 à 6 derniers caractères du SMS), pour
// le pointage du soir sur le téléphone marchand. Une ligne par vente payée en mobile money.
export const gasMobilePayments = sqliteTable("gas_mobile_payments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  saleId: integer("sale_id").notNull(),
  operator: text("operator").notNull(), // 'wave' | 'orange' | 'mtn'
  reference: text("reference").notNull(),
  amount: real("amount").notNull(),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Comptes mobiles (migration 98) : compte d'un paiement « mobile money » (hors vente, déjà dans gas_mobile_payments),
// solde constaté (point de départ, avec les derniers paiements qu'il couvre) et passages compte ↔ tiroir.
export const gasMobileChannels = sqliteTable("gas_mobile_channels", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  source: text("source").notNull(), // 'payment' | 'credit_repayment' | 'debt_payment'
  sourceId: integer("source_id").notNull(),
  operator: text("operator").notNull(),
  reference: text("reference"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const gasMobileBalances = sqliteTable("gas_mobile_balances", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  operator: text("operator").notNull(),
  amount: real("amount").notNull(),
  computed: real("computed").notNull(),
  afterPaymentId: integer("after_payment_id").notNull(),
  afterRepaymentId: integer("after_repayment_id").notNull(),
  afterDebtPaymentId: integer("after_debt_payment_id").notNull(),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const gasMobileTransfers = sqliteTable("gas_mobile_transfers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  operator: text("operator").notNull(),
  kind: text("kind").notNull(), // 'to_cash' | 'from_cash'
  amount: real("amount").notNull(),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
});

// Versements du tiroir vers le coffre ou la banque (et retraits). Ce n'est pas une charge. Annuler ne supprime rien.
export const gasVaultMovements = sqliteTable("gas_vault_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  kind: text("kind").notNull(), // 'deposit' (tiroir -> coffre) | 'withdrawal' (coffre -> tiroir)
  destination: text("destination").notNull(), // 'vault' | 'bank'
  amount: real("amount").notNull(),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
});

// Paie d'un dépôt de gaz (migration 75). Un employé n'est pas forcément un utilisateur (gardien) : `userId` ne sert qu'à
// retrouver ses commissions de livraison. Données sensibles, hors instantané réseau (Maître seulement).
export const gasPayrollStaff = sqliteTable("gas_payroll_staff", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  name: text("name").notNull(),
  job: text("job"),
  userId: integer("user_id"),
  baseSalary: real("base_salary").notNull().default(0),
  active: integer("active").notNull().default(1),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Avance sur salaire : sortie d'argent immédiate (dépense « Salaires »), reprise sur la fiche de paie du mois.
export const gasPayrollAdvances = sqliteTable("gas_payroll_advances", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  staffId: integer("staff_id").notNull(),
  amount: real("amount").notNull(),
  method: text("method").notNull(),
  expenseId: integer("expense_id").notNull(),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
});

// Prime saisie à la main pour un mois (« AAAA-MM »), avec son motif.
export const gasPayrollBonuses = sqliteTable("gas_payroll_bonuses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  staffId: integer("staff_id").notNull(),
  period: text("period").notNull(),
  amount: real("amount").notNull(),
  reason: text("reason").notNull(),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
});

// Retenue : proposée depuis un comptage avec manque (`countId`, jamais plus que la valeur du manque) ou libre avec motif.
// Elle attend dans le « reste à retenir » et se déduit des fiches de paie, par tranches.
export const gasPayrollDeductions = sqliteTable("gas_payroll_deductions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  staffId: integer("staff_id").notNull(),
  countId: integer("count_id"),
  amount: real("amount").notNull(),
  reason: text("reason").notNull(),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
});

// Fiche de paie payée : chiffres figés. Net = base + primes - avances - retenues appliquées (jamais négatif).
export const gasPayrollSlips = sqliteTable("gas_payroll_slips", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  staffId: integer("staff_id").notNull(),
  period: text("period").notNull(),
  baseSalary: real("base_salary").notNull(),
  bonuses: real("bonuses").notNull(),
  advances: real("advances").notNull(),
  deductions: real("deductions").notNull(),
  net: real("net").notNull(),
  method: text("method").notNull(),
  expenseId: integer("expense_id"), // NULL quand le net est nul (tout a été avancé)
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
});

// Charges fixes mensuelles saisies pour la provision (loyer, électricité, eau...). Les salaires de base s'y ajoutent.
export const gasFixedCharges = sqliteTable("gas_fixed_charges", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  label: text("label").notNull(),
  monthlyAmount: real("monthly_amount").notNull(),
  active: integer("active").notNull().default(1),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Lot 5 (migration 76). Validation humaine d'un contrôle : « jour » AAAA-MM-JJ, « semaine » = le lundi AAAA-MM-JJ, « mois »
// AAAA-MM. Une ligne par (boutique, niveau, période), jamais modifiée ni supprimée ; `flags` = écarts relevés à la validation.
export const gasAuditSignoffs = sqliteTable("gas_audit_signoffs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  level: text("level").notNull(), // 'daily' | 'weekly' | 'monthly'
  periodKey: text("period_key").notNull(),
  flags: integer("flags").notNull().default(0),
  note: text("note"),
  signedBy: integer("signed_by"),
  signedAt: text("signed_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  // Journée rouverte par le propriétaire : la validation ne verrouille plus rien jusqu'à la suivante.
  reopenedAt: text("reopened_at"),
  reopenedBy: integer("reopened_by"),
  reopenReason: text("reopen_reason"),
});

// Détail d'une clôture de caisse au dépôt de gaz : billets comptés et total reçu par opérateur mobile.
export const gasCashClosings = sqliteTable("gas_cash_closings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").notNull(),
  storeId: integer("store_id").notNull(),
  /** JSON { "10000": 3, ... } ; null = seul le total a été saisi. */
  denominations: text("denominations"),
  waveCounted: real("wave_counted").notNull(),
  waveExpected: real("wave_expected").notNull(),
  orangeCounted: real("orange_counted").notNull(),
  orangeExpected: real("orange_expected").notNull(),
  mtnCounted: real("mtn_counted").notNull(),
  mtnExpected: real("mtn_expected").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Relance « faite » d'un prêt de bouteilles : met la relance en veille pour la durée du délai. Rien n'est envoyé au client.
export const gasLoanReminders = sqliteTable("gas_loan_reminders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  customerId: integer("customer_id").notNull(),
  productId: integer("product_id").notNull(),
  note: text("note"),
  handledBy: integer("handled_by"),
  handledAt: text("handled_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Prix négocié avec un client pour un modèle : prioritaire sur le prix de gros et le catalogue.
export const gasCustomerPrices = sqliteTable(
  "gas_customer_prices",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    customerId: integer("customer_id").notNull(),
    productId: integer("product_id").notNull(),
    price: real("price").notNull(),
    updatedBy: integer("updated_by"),
  },
  (table) => [unique().on(table.customerId, table.productId)],
);

// Relance d'un client (dette ou consigne ancienne) et date de paiement promise. Rien n'est envoyé par l'application.
export const gasCustomerReminders = sqliteTable("gas_customer_reminders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  customerId: integer("customer_id").notNull(),
  channel: text("channel").notNull(), // 'whatsapp' | 'sms' | 'call' | 'visit'
  promisedDate: text("promised_date"),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

// Objectif mensuel et taux de commission d'un vendeur.
export const gasSellerTargets = sqliteTable("gas_seller_targets", {
  userId: integer("user_id").primaryKey(),
  monthlyTarget: real("monthly_target").notNull().default(0),
  rate: real("rate").notNull().default(0),
});

export const gasSellerPayouts = sqliteTable("gas_seller_payouts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  userId: integer("user_id").notNull(),
  period: text("period").notNull(),
  amount: real("amount").notNull(),
  method: text("method").notNull(),
  expenseId: integer("expense_id").notNull(),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
  cancelledBy: integer("cancelled_by"),
});

// Dettes saisies à la main : charge comptée à la saisie, soldée par des dépenses.
export const gasManualDebts = sqliteTable("gas_manual_debts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  storeId: integer("store_id").notNull(),
  party: text("party").notNull(),
  motive: text("motive").notNull(),
  category: text("category").notNull(),
  amount: real("amount").notNull(),
  dueDate: text("due_date"),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
});

export const gasManualDebtPayments = sqliteTable("gas_manual_debt_payments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  debtId: integer("debt_id").notNull(),
  amount: real("amount").notNull(),
  method: text("method").notNull(),
  expenseId: integer("expense_id").notNull(),
  createdBy: integer("created_by"),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  cancelledAt: text("cancelled_at"),
  cancelReason: text("cancel_reason"),
});

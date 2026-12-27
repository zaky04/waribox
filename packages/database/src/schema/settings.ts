import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const businessSettings = sqliteTable("business_settings", {
  id: integer("id").primaryKey({ autoIncrement: true }), // singleton, always id = 1
  businessName: text("business_name"),
  sectorType: text("sector_type"), // 'boutique' | 'supermarche' | 'restaurant' | 'librairie' | ...
  saleInterfaceMode: text("sale_interface_mode").notNull().default("pos"), // 'pos' | 'form'
  currency: text("currency").notNull().default("XOF"),
  defaultTaxRate: real("default_tax_rate").notNull().default(0),
  // Interrupteur global — quand désactivé, aucune TVA n'est calculée ni
  // affichée nulle part (prix affichés = prix payés), quel que soit le taux
  // configuré ci-dessus. Les prix saisis (produits, lignes de vente) sont
  // toujours TTC — le taux sert à extraire la part de TVA pour l'affichage
  // sur les reçus/devis, pas à l'ajouter au prix.
  taxEnabled: integer("tax_enabled", { mode: "boolean" }).notNull().default(false),
  loyaltyPointsRatio: real("loyalty_points_ratio").notNull().default(0),
  // Paliers de fidélité (Bronze = palier de base, sans seuil) — un client
  // atteint Argent/Or quand son cumul à vie (lifetimeLoyaltyPoints) dépasse
  // ces seuils, et gagne alors ses points au taux ci-dessus multiplié par le
  // multiplicateur du palier (voir LoyaltyService.computeTier/earnPoints).
  loyaltyTierSilverThreshold: real("loyalty_tier_silver_threshold").notNull().default(5000),
  loyaltyTierGoldThreshold: real("loyalty_tier_gold_threshold").notNull().default(20000),
  loyaltyTierSilverMultiplier: real("loyalty_tier_silver_multiplier").notNull().default(1.25),
  loyaltyTierGoldMultiplier: real("loyalty_tier_gold_multiplier").notNull().default(1.5),
  backupFrequency: text("backup_frequency").notNull().default("weekly"),
  googleDriveClientId: text("google_drive_client_id"),
  logoDataUrl: text("logo_data_url"),
  address: text("address"),
  phone: text("phone"),
  email: text("email"),
  // Article interne (sans stock) sous lequel les commandes spéciales de la boulangerie sont vendues.
  bakeryOrderVariantId: integer("bakery_order_variant_id"),
  materiauxDeliveryVariantId: integer("materiaux_delivery_variant_id"),
  materiauxDepositVariantId: integer("materiaux_deposit_variant_id"),
  // Article interne (sans stock) sous lequel les réparations de l'atelier téléphonie sont vendues.
  telephonieRepairVariantId: integer("telephonie_repair_variant_id"),
  telephonieBuybackSupplierId: integer("telephonie_buyback_supplier_id"),
  // Article interne (sans stock) sous lequel le garage facture la main-d'œuvre.
  garageLaborVariantId: integer("garage_labor_variant_id"),
  // Article interne (sans stock) sous lequel l'atelier de couture vend la confection.
  coutureLaborVariantId: integer("couture_labor_variant_id"),
  // Auberge : articles internes sans stock sous lesquels nuitées et passages sont vendus.
  aubergeNightVariantId: integer("auberge_night_variant_id"),
  aubergePassageVariantId: integer("auberge_passage_variant_id"),
  // Départ (heure locale « HH:MM », NULL = pas d'heure), supplément de départ tardif et taxe de séjour par personne et
  // par nuit (0 = aucun) ; articles internes sous lesquels le supplément et la taxe sont facturés.
  aubergeCheckoutTime: text("auberge_checkout_time"),
  aubergeLateFee: real("auberge_late_fee").notNull().default(0),
  aubergeTouristTax: real("auberge_tourist_tax").notNull().default(0),
  aubergeLateVariantId: integer("auberge_late_variant_id"),
  aubergeTaxVariantId: integer("auberge_tax_variant_id"),
  // Indicatif pays (ex: "225") utilisé pour compléter les numéros locaux des
  // clients lors de la génération d'un lien wa.me (voir lib/whatsapp.ts).
  // Lavage auto : tous les N lavages un offert (0 = non), à compter des ventes qui suivent `washFreeAfterSaleId`.
  washFreeEvery: integer("wash_free_every").notNull().default(0),
  washFreeAfterSaleId: integer("wash_free_after_sale_id"),
  whatsappCountryCode: text("whatsapp_country_code"),
  // Pays du commerce (ISO) : indicatif ajouté aux numéros enregistrés en format national.
  country: text("country"),
  // Numéro (gérant/propriétaire) à notifier par WhatsApp en cas de rupture de
  // stock — distinct de `phone` (coordonnées de l'entreprise affichées sur
  // les reçus) : celui-ci n'a de sens que comme destinataire d'alerte interne.
  lowStockAlertPhone: text("low_stock_alert_phone"),
  // Largeur du ticket en caractères (Font A) — 32 = 58mm, 48 = 80mm, ou une
  // valeur personnalisée pour du matériel non standard.
  receiptColumns: integer("receipt_columns").notNull().default(32),
  enableServiceOrders: integer("enable_service_orders", { mode: "boolean" }).notNull().default(false),
  // Modules du quotidien (onglets Clients, Devis, Dépenses, Contrôles) : actifs par défaut, un client existant ne perd rien.
  enableCustomers: integer("enable_customers", { mode: "boolean" }).notNull().default(true),
  enableQuotes: integer("enable_quotes", { mode: "boolean" }).notNull().default(true),
  enableExpenses: integer("enable_expenses", { mode: "boolean" }).notNull().default(true),
  enableControls: integer("enable_controls", { mode: "boolean" }).notNull().default(true),
  // Module Mobile Money (dépôts et retraits) : facultatif, coupé par défaut.
  enableMobileMoney: integer("enable_mobile_money", { mode: "boolean" }).notNull().default(false),
  mobileMoneyRequireIdentity: integer("mobile_money_require_identity", { mode: "boolean" }).notNull().default(false),
  mobileMoneyLowCashThreshold: real("mobile_money_low_cash_threshold").notNull().default(0), // 0 = pas d'alerte
  printPromisedDateOnTicket: integer("print_promised_date_on_ticket", { mode: "boolean" })
    .notNull()
    .default(true),
  // Secret distinct des comptes utilisateurs — protège les actions de
  // maintenance (installation d'une mise à jour) indépendamment du mot de
  // passe Admin du client.
  maintenanceCodeHash: text("maintenance_code_hash"),
  // Même anti-brute-force que users.failedAttempts/lockedUntil (voir
  // AuthService) — le code de maintenance est un secret à part entière, il
  // mérite la même protection contre les essais répétés.
  maintenanceCodeFailedAttempts: integer("maintenance_code_failed_attempts").notNull().default(0),
  maintenanceCodeLockedUntil: text("maintenance_code_locked_until"),
  // Code du mode focus (plein écran) : un troisième secret, distinct du code de
  // maintenance et des PIN, qui sert uniquement à quitter le plein écran sur PC
  // et tablette. Même anti-brute-force, écrit seulement par FocusCodeService.
  focusCodeHash: text("focus_code_hash"),
  focusCodeFailedAttempts: integer("focus_code_failed_attempts").notNull().default(0),
  focusCodeLockedUntil: text("focus_code_locked_until"),
  // Verrouille automatiquement la session (retour à l'écran PIN) après ce
  // délai d'inactivité — 0 désactive la fonctionnalité.
  autoLockMinutes: integer("auto_lock_minutes").notNull().default(0),
  // Modules optionnels choisis à l'installation (écran ModuleSetupScreen),
  // modifiables ensuite dans Paramètres. Défaut true pour ne rien changer
  // aux installations déjà déployées lors d'une mise à jour — seule la toute
  // première ligne business_settings (vraie installation neuve) force
  // modulesConfigured à false pour déclencher l'assistant (voir SettingsService).
  enableSales: integer("enable_sales", { mode: "boolean" }).notNull().default(true),
  enableProducts: integer("enable_products", { mode: "boolean" }).notNull().default(true),
  enableStock: integer("enable_stock", { mode: "boolean" }).notNull().default(true),
  enableSuppliers: integer("enable_suppliers", { mode: "boolean" }).notNull().default(true),
  enablePurchases: integer("enable_purchases", { mode: "boolean" }).notNull().default(true),
  modulesConfigured: integer("modules_configured", { mode: "boolean" }).notNull().default(true),
  // Affiche/masque le sélecteur de boutique et la gestion des succursales —
  // la table stores et le storeId sur stockLocations/sales/cashSessions/
  // payments existent toujours en base, même désactivé (voir stores.ts).
  multiStoreEnabled: integer("multi_store_enabled", { mode: "boolean" }).notNull().default(false),
  // Affiche/masque l'onglet Export SYSCOHADA dans Comptabilité — désactivé
  // par défaut (comme multiStoreEnabled), tous les commerces n'ayant pas
  // besoin d'un export comptable normé.
  enableSyscohada: integer("enable_syscohada", { mode: "boolean" }).notNull().default(false),
  // Numéros de compte SYSCOHADA modifiables — le référentiel est révisé de
  // temps à autre par l'OHADA, ces codes ne doivent donc jamais être figés
  // dans le code (voir SyscohadaService, qui les lit systématiquement depuis
  // ces colonnes plutôt que de les coder en dur). L'intitulé de chaque
  // compte-rôle reste fixe (défini dans SyscohadaService) : seul le NUMÉRO
  // de compte change d'une révision à l'autre, jamais son rôle comptable.
  syscohadaAccountClients: text("syscohada_account_clients").notNull().default("411"),
  syscohadaAccountFournisseurs: text("syscohada_account_fournisseurs").notNull().default("401"),
  syscohadaAccountTvaVentes: text("syscohada_account_tva_ventes").notNull().default("4431"),
  syscohadaAccountTvaServices: text("syscohada_account_tva_services").notNull().default("4432"),
  syscohadaAccountTvaAchats: text("syscohada_account_tva_achats").notNull().default("4452"),
  syscohadaAccountBanque: text("syscohada_account_banque").notNull().default("512"),
  syscohadaAccountCaisse: text("syscohada_account_caisse").notNull().default("571"),
  syscohadaAccountMobileMoney: text("syscohada_account_mobile_money").notNull().default("5715"),
  syscohadaAccountAchats: text("syscohada_account_achats").notNull().default("601"),
  syscohadaAccountVentes: text("syscohada_account_ventes").notNull().default("701"),
  syscohadaAccountServices: text("syscohada_account_services").notNull().default("706"),
  syscohadaAccountPertes: text("syscohada_account_pertes").notNull().default("658"),
  syscohadaAccountVariationStocks: text("syscohada_account_variation_stocks").notNull().default("6031"),
  // Compte débité par les versements de TVA à l'État.
  syscohadaAccountTvaDue: text("syscohada_account_tva_due").notNull().default("4441"),
  // Pharmacie, tiers payant : créance sur les organismes, et perte d'un rejet non réclamé au patient.
  syscohadaAccountAssureurs: text("syscohada_account_assureurs").notNull().default("4112"),
  syscohadaAccountPertesCreances: text("syscohada_account_pertes_creances").notNull().default("651"),
  // Repli utilisé par SyscohadaService.resolveExpenseAccount quand une
  // catégorie de dépense (texte libre, voir expenses.ts) n'a pas de
  // correspondance dans syscohadaExpenseAccounts.
  syscohadaDefaultExpenseAccountCode: text("syscohada_default_expense_account_code").notNull().default("628"),
  syscohadaDefaultExpenseAccountLabel: text("syscohada_default_expense_account_label")
    .notNull()
    .default("Autres charges externes"),
  // Affiche/masque l'onglet Promotions et l'application automatique des
  // remises programmées aux ventes — désactivé par défaut (même convention
  // que multiStoreEnabled/enableSyscohada).
  enablePromotions: integer("enable_promotions", { mode: "boolean" }).notNull().default(false),
  // Facture Normalisée Électronique (Côte d'Ivoire, DGI) — voir CLAUDE.md.
  // Coquille activable : reste false tant que le commerçant n'a pas obtenu
  // un accès DGI et saisi une vraie clé API. fneApiKey stockée en clair,
  // même convention que googleDriveClientId/maintenanceCodeHash ci-dessus.
  fneEnabled: integer("fne_enabled", { mode: "boolean" }).notNull().default(false),
  fneEnvironment: text("fne_environment").notNull().default("test"), // 'test' | 'prod'
  fneApiKey: text("fne_api_key"),
  // Fournie par la DGI à la validation du compte production — l'URL de test
  // est une constante en dur côté code (voir packages/core/src/fne/fneTypes.ts),
  // pas besoin de la stocker.
  fneApiBaseUrl: text("fne_api_base_url"),
  // Identifiants attribués par la DGI à l'inscription — sans rapport avec
  // les stores/stockLocations internes de WariBox.
  fneEstablishment: text("fne_establishment"),
  fnePointOfSale: text("fne_point_of_sale"),
  // Apparence (voir Paramètres → Apparence) — couleur d'accent et forme des
  // coins, indépendantes de `sectorType` ci-dessus (qui ne pilote plus que
  // l'icône/libellé de l'onglet "Produits", voir Nav.tsx). `null` = thème
  // par défaut (valeurs de :root dans index.css), une valeur explicite
  // écrase l'accent partout où l'app utilise déjà var(--color-accent)/
  // var(--gradient-accent)/etc. (voir apps/web/src/lib/appearance.ts).
  appearanceAccentColor: text("appearance_accent_color"),
  appearanceBackground: text("appearance_background"), // null (papier) | 'white' | 'grey' — thème clair seulement
  appearanceFont: text("appearance_font"), // null (Familjen Grotesk) | 'system' | 'serif'
  appearanceShape: text("appearance_shape"), // 'rounded' (défaut) | 'square'
  // --- Contrôles de gestion (voir CLAUDE.md, journal du 2026-09-25) ---
  // Seuils au-dessus desquels une action exige l'approbation d'un responsable
  // (code PIN d'un utilisateur ayant la permission approve_actions). NULL =
  // pas de contrôle ; 0 = toute action de ce type exige une approbation. Un
  // plafond propre à l'utilisateur (users.limit*) prime sur ces valeurs.
  approvalRefundThreshold: real("approval_refund_threshold"),
  approvalStockThreshold: real("approval_stock_threshold").default(0), // valeur au coût d'une entrée (manuelle, achat) ou sortie (perte) — 0 par défaut
  approvalCreditThreshold: real("approval_credit_threshold"),
  // Remise hors promotion programmée (ou prix de vente sous le catalogue),
  // dépense, ajustement manuel de points : 0 par défaut = tout exige une
  // approbation ; NULL = pas de contrôle.
  approvalDiscountThreshold: real("approval_discount_threshold").default(0),
  approvalExpenseThreshold: real("approval_expense_threshold").default(0),
  // Dépôt de gaz : une dépense au-dessus de ce montant exige la photo du justificatif (0 = jamais).
  gasExpensePhotoThreshold: real("gas_expense_photo_threshold").notNull().default(0),
  // Dépôt de gaz : une avance sur salaire ne dépasse pas ce % du salaire de base sans responsable.
  gasAdvanceMaxPercent: real("gas_advance_max_percent").notNull().default(50),
  // Dépôt de gaz, audits : carburant maximal par bouteille livrée, jours de stock au-delà desquels une marque est lente,
  // heures avant la relance d'une bouteille prêtée.
  gasFuelMaxPerBottle: real("gas_fuel_max_per_bottle").notNull().default(150),
  gasSlowStockDays: real("gas_slow_stock_days").notNull().default(30),
  // Grossiste : délai de paiement d'un client (jours) et règle des commissions ('collected' | 'sale').
  grossistePaymentTermDays: integer("grossiste_payment_term_days").notNull().default(30),
  grossisteCommissionBasis: text("grossiste_commission_basis").notNull().default("collected"),
  gasLoanReminderHours: real("gas_loan_reminder_hours").notNull().default(48),
  approvalPointsThreshold: real("approval_points_threshold").default(0),
  // Modification d'un ticket encaissé, annulation, retour arrière d'un retrait (0 par défaut).
  approvalTicketThreshold: real("approval_ticket_threshold").default(0),
  // Changement de prix d'un produit (écart le plus grand entre ancien et nouveau prix)
  // et paiement d'une dette fournisseur : 0 par défaut = tout doit être approuvé.
  approvalPriceThreshold: real("approval_price_threshold").default(0),
  approvalPaymentThreshold: real("approval_payment_threshold").default(0),
  // Comment se fait l'approbation d'un domaine : 'pin' (le responsable saisit son
  // code sur le moment) ou 'later' (la demande attend la validation du propriétaire).
  approvalModeStock: text("approval_mode_stock").notNull().default("pin"),
  approvalModeExpense: text("approval_mode_expense").notNull().default("pin"),
  approvalModePoints: text("approval_mode_points").notNull().default("pin"),
  // Un ticket « prêt » non retiré depuis ce nombre de jours est signalé.
  staleTicketDays: integer("stale_ticket_days").notNull().default(30),
  // Pressing : majoration du service express (% ajouté au ticket ; 0 = pas d'express proposé) et nombre de
  // jours après lesquels un vêtement « prêt » non retiré est à relancer.
  expressSurchargePercent: real("express_surcharge_percent").notNull().default(0),
  serviceReminderDays: integer("service_reminder_days").notNull().default(3),
  // Boucherie : part d’une pièce (en %) qu’une découpe peut perdre (os, parures) sans l’approbation d’un responsable.
  butcherLossTolerancePercent: real("butcher_loss_tolerance_percent").notNull().default(10),
  // Pharmacie : âge maximal (jours) d'une ordonnance servie, fixé par le pharmacien. 0 = pas de contrôle.
  pharmacyPrescriptionValidityDays: integer("pharmacy_prescription_validity_days").notNull().default(0),
  /** Habillement : au-delà de ce nombre de jours, un retour ou un échange exige un responsable (0 = pas de limite). */
  exchangeDelayDays: integer("exchange_delay_days").notNull().default(0),
  // Location de matériel : pénalité de retard en % du tarif du jour, et articles internes sous lesquels la location,
  // la pénalité et la casse sont vendues.
  locationLatePercent: real("location_late_percent").notNull().default(100),
  locationRentalVariantId: integer("location_rental_variant_id"),
  locationPenaltyVariantId: integer("location_penalty_variant_id"),
  locationDamageVariantId: integer("location_damage_variant_id"),
  locationDeliveryVariantId: integer("location_delivery_variant_id"),
  locationSetupVariantId: integer("location_setup_variant_id"),
  // Seuils de signalement du tableau de bord Contrôles (en %).
  alertRefundPercent: real("alert_refund_percent").notNull().default(5),
  alertLossPercent: real("alert_loss_percent").notNull().default(2),
  alertDiscountPercent: real("alert_discount_percent").notNull().default(5),
  // Écart de caisse (|compté - attendu|) à partir duquel une clôture est
  // signalée. NULL = tout écart non nul est signalé.
  cashVarianceThreshold: real("cash_variance_threshold"),
  // Hausse de prix d'achat (en %, vs dernier coût connu) signalée à la saisie
  // d'un achat. 0 = désactivé.
  priceAlertPercent: real("price_alert_percent").notNull().default(10),
  // Achats en deux temps : la facture fournisseur est saisie, le stock n'entre
  // qu'à la réception contrôlée (quantités comptées).
  requirePurchaseReceipt: integer("require_purchase_receipt", { mode: "boolean" }).notNull().default(false),
  // Plafond de crédit par défaut d'un client (NULL/0 = illimité).
  defaultCreditLimit: real("default_credit_limit"),
  // Une demande d'approbation en attente depuis plus de N heures est signalée.
  approvalPendingAlertHours: integer("approval_pending_alert_hours").notNull().default(48),
  // Dernier « contrôle effectué » du propriétaire (repère pour ne revoir que le neuf).
  controlsReviewedAt: text("controls_reviewed_at"),
  controlsReviewedBy: integer("controls_reviewed_by"),
  // Alertes au patron (voir AlertService) : adresse appelée avec le texte (`{text}`), gravité minimale envoyée
  // ('info' | 'warning' | 'danger') et heure « HH:MM » du résumé du jour (NULL = pas de résumé programmé).
  alertChannelUrl: text("alert_channel_url"),
  alertMinSeverity: text("alert_min_severity").notNull().default("warning"),
  dailySummaryTime: text("daily_summary_time"),
});

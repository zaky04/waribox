import { drizzle, type SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import { BOOTSTRAP_SQL } from "./bootstrap-sql";
import * as schema from "./schema";

interface WorkerResponse {
  id?: number;
  type?: string;
  resultRows?: unknown[][];
  bytes?: Uint8Array;
  probe?: { integrity: string; counts: Record<string, number | null> };
  error?: string;
}

let workerPromise: Promise<Worker> | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (v: WorkerResponse) => void; reject: (e: Error) => void }>();

// db-worker.js (copié tel quel par apps/web/vite.config.ts, non bundlé par
// Vite/Rollup) fait tourner sqlite-wasm avec le VFS OPFS SAH-pool dans un seul
// worker — pas de worker imbriqué comme l'ancien VFS OPFS classique, qui
// échouait sous le protocole interne de Tauri (WebView2) même avec
// crossOriginIsolated à true. Voir packages/database/src/sahpool-worker.js.
function getWorker(): Promise<Worker> {
  if (!workerPromise) {
    workerPromise = new Promise((resolve) => {
      const worker = new Worker("/db-worker.js", { type: "module" });
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const data = event.data;
        if (data.type === "ready") {
          resolve(worker);
          return;
        }
        if (data.id === undefined) return;
        const handler = pending.get(data.id);
        if (!handler) return;
        pending.delete(data.id);
        if (data.error) handler.reject(new Error(data.error));
        else handler.resolve(data);
      };
    });
  }
  return workerPromise;
}

export type { WorkerResponse };

// Remplace le worker SQLite du navigateur par un autre moteur — réservé aux
// tests (voir packages/core/src/test/testDb.ts, qui branche `node:sqlite`) :
// le reste du code (bootstrap, migrations, withTransaction, drizzle) passe
// alors par ce moteur sans la moindre modification. `null` revient au worker.
export type DatabaseBackend = (type: string, payload: Record<string, unknown>) => Promise<WorkerResponse>;

let backendOverride: DatabaseBackend | null = null;
const DEFAULT_BACKEND_KEY = {};
const bootstrapByBackend = new WeakMap<object, Promise<void>>();

export function setDatabaseBackend(backend: DatabaseBackend | null): void {
  backendOverride = backend;
  // Les transactions en file appartenaient à l'ancien moteur.
  txLock = Promise.resolve();
}

async function callWorker(type: string, payload: Record<string, unknown> = {}): Promise<WorkerResponse> {
  if (backendOverride) return backendOverride(type, payload);
  const worker = await getWorker();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, type, ...payload });
  });
}

// Exécute le bootstrap + les migrations une seule fois par moteur (singleton),
// peu importe le nombre d'appels à createDatabase()/exportDatabaseFile().
function ensureBootstrapped(): Promise<void> {
  const key: object = backendOverride ?? DEFAULT_BACKEND_KEY;
  let bootstrapPromise = bootstrapByBackend.get(key);
  if (!bootstrapPromise) {
    bootstrapPromise = (async () => {
      for (const statement of BOOTSTRAP_SQL) {
        await callWorker("exec", { sql: statement });
      }

      // Legacy Phase 0, gelé — ne plus jamais ajouter d'entrée ici (voir
      // MIGRATIONS ci-dessous pour toute nouvelle évolution de schéma).
      // Conservé tel quel, avec son avalage d'erreur, car on ne sait pas si
      // une base déjà déployée avant l'introduction de `__migrations` a déjà
      // ces colonnes ou non — sans ce filet, une installation existante
      // planterait ici sur "duplicate column".
      for (const statement of MIGRATION_SQL) {
        try {
          await callWorker("exec", { sql: statement });
        } catch {
          // colonne déjà présente (installation existante) — ignoré.
        }
      }

      await runMigrations();

      // Les clés étrangères sont actives (voir sahpool-worker.js) mais n'étaient pas appliquées avant : une base
      // existante peut contenir d'anciennes lignes orphelines. Elles restent lisibles ; on le signale dans la
      // console pour le support, sans jamais bloquer le démarrage.
      try {
        const check = await callWorker("exec", { sql: "PRAGMA foreign_key_check" });
        const orphans = check.resultRows?.length ?? 0;
        if (orphans > 0) console.warn(`[base] ${orphans} ligne(s) orpheline(s) héritée(s) d'avant l'activation des clés étrangères`);
      } catch {
        // diagnostic seulement
      }
    })();
    bootstrapByBackend.set(key, bootstrapPromise);
  }
  return bootstrapPromise;
}

// Phase 1 : chaque migration ne s'exécute qu'une seule fois (suivie dans
// `__migrations`, créée par BOOTSTRAP_SQL), dans sa propre transaction, sans
// avaler d'erreur — contrairement à MIGRATION_SQL ci-dessus, une vraie erreur
// (faute de frappe SQL, contrainte violée...) remonte et bloque le
// démarrage au lieu d'être silencieusement ignorée. Toute nouvelle évolution
// de schéma doit être ajoutée ICI, jamais dans MIGRATION_SQL.
export interface Migration {
  id: number;
  statements: string[];
}

// Donne un identifiant universel (forme UUID v4) aux lignes qui n'en ont pas.
function backfillSyncId(table: string): string {
  return `UPDATE ${table} SET sync_id = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE sync_id IS NULL`;
}

export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    statements: ["ALTER TABLE stock_batches ADD COLUMN unit_cost REAL"],
  },
  {
    id: 2,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN maintenance_code_failed_attempts INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN maintenance_code_locked_until TEXT",
    ],
  },
  // Mode réseau Phase 2 (voir CLAUDE.md) : `sync_id` identifie une ligne
  // indépendamment de l'id local auto-incrémenté (propre à chaque appareil,
  // sans rapport entre eux) — c'est lui qui circule dans les événements de
  // réplication entre Master et Workers. Index unique partiel (WHERE sync_id
  // IS NOT NULL) : les lignes déjà existantes avant cette migration restent
  // à NULL, jamais concernées par la contrainte d'unicité. `__sync_log`/
  // `__sync_outbox`/`__sync_state` : voir packages/database/src/schema/sync.ts.
  {
    id: 3,
    statements: [
      "ALTER TABLE sales ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_sales_sync_id ON sales(sync_id) WHERE sync_id IS NOT NULL",
      "ALTER TABLE sale_items ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_sale_items_sync_id ON sale_items(sync_id) WHERE sync_id IS NOT NULL",
      "ALTER TABLE payments ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_payments_sync_id ON payments(sync_id) WHERE sync_id IS NOT NULL",
      "ALTER TABLE stock_movements ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_stock_movements_sync_id ON stock_movements(sync_id) WHERE sync_id IS NOT NULL",
      "ALTER TABLE stock_batches ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_stock_batches_sync_id ON stock_batches(sync_id) WHERE sync_id IS NOT NULL",
      "ALTER TABLE customer_credits ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_customer_credits_sync_id ON customer_credits(sync_id) WHERE sync_id IS NOT NULL",
      "ALTER TABLE loyalty_transactions ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_loyalty_transactions_sync_id ON loyalty_transactions(sync_id) WHERE sync_id IS NOT NULL",
      "ALTER TABLE customers ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_customers_sync_id ON customers(sync_id) WHERE sync_id IS NOT NULL",
      "ALTER TABLE expenses ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_expenses_sync_id ON expenses(sync_id) WHERE sync_id IS NOT NULL",
      `CREATE TABLE __sync_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        origin_device_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE __sync_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        sent_at TEXT
      )`,
      `CREATE TABLE __sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
    ],
  },
  // FNE (Facture Normalisée Électronique, Côte d'Ivoire) — voir CLAUDE.md.
  // Coquille de colonnes/table, désactivée par défaut (fne_enabled = 0) —
  // aucun effet tant que le commerçant n'a pas saisi une vraie clé API dans
  // Paramètres.
  {
    id: 4,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN fne_enabled INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN fne_environment TEXT NOT NULL DEFAULT 'test'",
      "ALTER TABLE business_settings ADD COLUMN fne_api_key TEXT",
      "ALTER TABLE business_settings ADD COLUMN fne_api_base_url TEXT",
      "ALTER TABLE business_settings ADD COLUMN fne_establishment TEXT",
      "ALTER TABLE business_settings ADD COLUMN fne_point_of_sale TEXT",
      "ALTER TABLE sales ADD COLUMN fne_status TEXT",
      "ALTER TABLE sales ADD COLUMN fne_reference TEXT",
      "ALTER TABLE sales ADD COLUMN fne_ncc TEXT",
      "ALTER TABLE sales ADD COLUMN fne_qr_token TEXT",
      "ALTER TABLE sales ADD COLUMN fne_balance_sticker INTEGER",
      "ALTER TABLE sales ADD COLUMN fne_error TEXT",
      "ALTER TABLE sales ADD COLUMN fne_certified_at TEXT",
      `CREATE TABLE __fne_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sale_id INTEGER NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    ],
  },
  // Apparence (voir Paramètres → Apparence, CLAUDE.md journal du 2026-09-20)
  // — couleur d'accent et forme des coins personnalisables, indépendantes du
  // secteur d'activité (qui ne pilote plus que l'icône/libellé "Produits").
  {
    id: 5,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN appearance_accent_color TEXT",
      "ALTER TABLE business_settings ADD COLUMN appearance_shape TEXT",
    ],
  },
  // Fond de page et police d'interface personnalisables (Paramètres → Apparence).
  {
    id: 6,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN appearance_background TEXT",
      "ALTER TABLE business_settings ADD COLUMN appearance_font TEXT",
    ],
  },
  // Contrôles de gestion (approbations, inventaire, chaîne d'audit, achats en
  // deux temps, plafonds de crédit...) — voir CLAUDE.md, journal du 2026-09-25.
  // Tous les seuils sont NULL/0 par défaut : aucun comportement ne change tant
  // que le propriétaire n'active pas un contrôle.
  {
    id: 7,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN approval_refund_threshold REAL",
      "ALTER TABLE business_settings ADD COLUMN approval_stock_threshold REAL",
      "ALTER TABLE business_settings ADD COLUMN approval_credit_threshold REAL",
      "ALTER TABLE business_settings ADD COLUMN cash_variance_threshold REAL",
      "ALTER TABLE business_settings ADD COLUMN price_alert_percent REAL NOT NULL DEFAULT 10",
      "ALTER TABLE business_settings ADD COLUMN require_purchase_receipt INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN default_credit_limit REAL",
      "ALTER TABLE users ADD COLUMN limit_refund REAL",
      "ALTER TABLE users ADD COLUMN limit_stock REAL",
      "ALTER TABLE users ADD COLUMN limit_credit REAL",
      "ALTER TABLE audit_log ADD COLUMN prev_hash TEXT",
      "ALTER TABLE audit_log ADD COLUMN hash TEXT",
      "ALTER TABLE customers ADD COLUMN credit_limit REAL",
      "ALTER TABLE customer_credits ADD COLUMN approved_by INTEGER",
      "ALTER TABLE credit_repayments ADD COLUMN received_by INTEGER",
      "ALTER TABLE credit_repayments ADD COLUMN store_id INTEGER",
      "ALTER TABLE refunds ADD COLUMN approved_by INTEGER",
      "ALTER TABLE purchases ADD COLUMN invoice_reference TEXT",
      "ALTER TABLE purchases ADD COLUMN received_at TEXT",
      "ALTER TABLE purchases ADD COLUMN received_by INTEGER",
      "ALTER TABLE purchase_items ADD COLUMN received_quantity REAL",
      "ALTER TABLE purchase_items ADD COLUMN previous_unit_cost REAL",
      "ALTER TABLE purchase_items ADD COLUMN price_alert INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE supplier_debt_payments ADD COLUMN paid_by INTEGER",
      "ALTER TABLE stock_movements ADD COLUMN note TEXT",
      "ALTER TABLE stock_movements ADD COLUMN approved_by INTEGER",
      `CREATE TABLE stock_counts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER,
        location_id INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        started_by INTEGER NOT NULL,
        closed_by INTEGER,
        approved_by INTEGER,
        note TEXT,
        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_at TEXT
      )`,
      `CREATE TABLE stock_count_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        count_id INTEGER NOT NULL,
        variant_id INTEGER NOT NULL,
        system_quantity REAL NOT NULL,
        counted_quantity REAL,
        unit_cost REAL
      )`,
    ],
  },
  // Droits particuliers par utilisateur (par-dessus le rôle).
  {
    id: 8,
    statements: ["ALTER TABLE users ADD COLUMN permission_overrides TEXT"],
  },
  // Approbation des remises hors promotion, des dépenses et des ajustements de
  // points (seuil 0 par défaut : tout exige l'approbation d'un responsable tant
  // que le propriétaire n'a pas relevé le seuil), plafonds personnels, et seuils
  // d'alerte du tableau de bord Contrôles.
  {
    id: 9,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN approval_discount_threshold REAL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN approval_expense_threshold REAL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN approval_points_threshold REAL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN alert_refund_percent REAL NOT NULL DEFAULT 5",
      "ALTER TABLE business_settings ADD COLUMN alert_loss_percent REAL NOT NULL DEFAULT 2",
      "ALTER TABLE business_settings ADD COLUMN alert_discount_percent REAL NOT NULL DEFAULT 5",
      "ALTER TABLE users ADD COLUMN limit_discount REAL",
      "ALTER TABLE users ADD COLUMN limit_expense REAL",
      "ALTER TABLE users ADD COLUMN limit_points REAL",
    ],
  },
  // Entrées (manuelles, achats) et sorties (pertes, casse, péremption, vol) de
  // stock : approbation d'un responsable par défaut (seuil 0). Le seuil vide
  // (aucun contrôle) était le défaut ; le propriétaire peut le remettre à vide.
  {
    id: 10,
    statements: ["UPDATE business_settings SET approval_stock_threshold = 0 WHERE approval_stock_threshold IS NULL"],
  },
  // Contrôles des tickets de service : approbation des modifications/annulations
  // (seuil 0 par défaut), tarifs de services FACULTATIFS (le propriétaire les
  // définit s'il le souhaite, sinon la saisie reste manuelle), annulation
  // formelle d'un ticket, seuil « prêt mais jamais retiré ».
  {
    id: 11,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN approval_ticket_threshold REAL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN stale_ticket_days INTEGER NOT NULL DEFAULT 30",
      "ALTER TABLE users ADD COLUMN limit_ticket REAL",
      "ALTER TABLE service_orders ADD COLUMN cancelled_at TEXT",
      "ALTER TABLE service_orders ADD COLUMN cancel_reason TEXT",
      "ALTER TABLE service_orders ADD COLUMN cancelled_by INTEGER",
      "ALTER TABLE service_order_items ADD COLUMN tariff_price REAL",
      `CREATE TABLE service_tariffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        price REAL NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    ],
  },
  // File des demandes d'approbation + mode par domaine (PIN sur le moment, ou
  // validation ultérieure par le propriétaire — sur l'appareil ou à distance).
  {
    id: 12,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN approval_mode_stock TEXT NOT NULL DEFAULT 'pin'",
      "ALTER TABLE business_settings ADD COLUMN approval_mode_expense TEXT NOT NULL DEFAULT 'pin'",
      "ALTER TABLE business_settings ADD COLUMN approval_mode_points TEXT NOT NULL DEFAULT 'pin'",
      `CREATE TABLE approval_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sync_id TEXT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        amount REAL NOT NULL DEFAULT 0,
        requested_by INTEGER,
        store_id INTEGER,
        summary TEXT NOT NULL,
        payload TEXT,
        decided_by INTEGER,
        decided_at TEXT,
        decision_note TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_requests_sync_id ON approval_requests(sync_id) WHERE sync_id IS NOT NULL",
    ],
  },
  // Plafond d'approbation par personne, alerte de demande en attente, et repère
  // « contrôle effectué » du propriétaire.
  {
    id: 13,
    statements: [
      "ALTER TABLE users ADD COLUMN limit_approve REAL",
      "ALTER TABLE business_settings ADD COLUMN approval_pending_alert_hours INTEGER NOT NULL DEFAULT 48",
      "ALTER TABLE business_settings ADD COLUMN controls_reviewed_at TEXT",
      "ALTER TABLE business_settings ADD COLUMN controls_reviewed_by INTEGER",
    ],
  },
  // Approbation des changements de prix produit et des paiements fournisseurs.
  {
    id: 14,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN approval_price_threshold REAL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN approval_payment_threshold REAL DEFAULT 0",
    ],
  },
  // Le demandeur est prévenu quand sa demande a été tranchée.
  {
    id: 15,
    statements: ["ALTER TABLE approval_requests ADD COLUMN decision_seen INTEGER NOT NULL DEFAULT 1"],
  },
  // Pays du commerce (indicatif téléphonique des numéros nationaux).
  {
    id: 16,
    statements: ["ALTER TABLE business_settings ADD COLUMN country TEXT"],
  },
  // Pack Pharmacie : fiche médicament (DCI, dosage, forme, laboratoire, sur
  // ordonnance), ordonnance enregistrée avec la vente, et lien boîte → plaquette
  // entre variantes d'un même produit (action « Détailler »).
  {
    id: 17,
    statements: [
      "ALTER TABLE products ADD COLUMN dci TEXT",
      "ALTER TABLE products ADD COLUMN dosage TEXT",
      "ALTER TABLE products ADD COLUMN dosage_form TEXT",
      "ALTER TABLE products ADD COLUMN laboratory TEXT",
      "ALTER TABLE products ADD COLUMN requires_prescription INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE sales ADD COLUMN prescription_ref TEXT",
      "ALTER TABLE sales ADD COLUMN prescriber TEXT",
      "ALTER TABLE product_variants ADD COLUMN parent_variant_id INTEGER",
      "ALTER TABLE product_variants ADD COLUMN units_per_parent REAL",
    ],
  },
  // Événement refusé par le Maître : il reste visible dans la file de l'appareil
  // relié (avec la raison) au lieu d'être renvoyé indéfiniment sans qu'on le sache.
  {
    id: 18,
    statements: ["ALTER TABLE __sync_outbox ADD COLUMN rejected_at TEXT", "ALTER TABLE __sync_outbox ADD COLUMN reject_reason TEXT"],
  },
  // Mode focus (code dédié pour quitter le plein écran) et PIN d'approbation
  // séparé du PIN de déverrouillage. Les comptes existants gardent leur PIN
  // actuel comme PIN d'approbation (copie) pour que les responsables puissent
  // continuer d'approuver ; ils le changent ensuite dans Utilisateurs.
  {
    id: 19,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN focus_code_hash TEXT",
      "ALTER TABLE business_settings ADD COLUMN focus_code_failed_attempts INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN focus_code_locked_until TEXT",
      "ALTER TABLE users ADD COLUMN approval_pin_hash TEXT",
      "ALTER TABLE users ADD COLUMN approval_failed_attempts INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE users ADD COLUMN approval_locked_until TEXT",
      "UPDATE users SET approval_pin_hash = pin_hash WHERE pin_hash IS NOT NULL",
    ],
  },
  // Index de lecture : jusqu'ici la base n'en avait AUCUN (hors contraintes UNIQUE).
  // Chaque requête filtrée par date, par boutique ou par référence parcourait donc
  // toute la table — de plus en plus lent au fil des années de ventes.
  {
    id: 20,
    statements: [
      "CREATE INDEX IF NOT EXISTS idx_sales_created_at ON sales(created_at)",
      "CREATE INDEX IF NOT EXISTS idx_sales_store_created ON sales(store_id, created_at)",
      "CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON sale_items(sale_id)",
      "CREATE INDEX IF NOT EXISTS idx_payments_reference ON payments(reference_type, reference_id)",
      "CREATE INDEX IF NOT EXISTS idx_payments_created_at ON payments(created_at)",
      "CREATE INDEX IF NOT EXISTS idx_stock_movements_variant_location ON stock_movements(variant_id, location_id)",
      "CREATE INDEX IF NOT EXISTS idx_stock_movements_reference ON stock_movements(reference_type, reference_id)",
      "CREATE INDEX IF NOT EXISTS idx_stock_movements_batch ON stock_movements(batch_id)",
      "CREATE INDEX IF NOT EXISTS idx_refunds_created_at ON refunds(created_at)",
      "CREATE INDEX IF NOT EXISTS idx_refund_items_refund ON refund_items(refund_id)",
      "CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON audit_log(created_at)",
      "CREATE INDEX IF NOT EXISTS idx_customer_credits_sale ON customer_credits(sale_id)",
    ],
  },
  // Identité universelle (sync_id) des clients et des lots créés AVANT le mode réseau
  // (migration 3) : sans elle, une vente à un tel client partait sans client (la créance
  // s'évaporait côté récepteur) et un mouvement de stock partait sans son lot (FEFO et coût
  // perdus). Les nouvelles lignes reçoivent déjà un sync_id à la création.
  {
    id: 21,
    statements: [
      "UPDATE customers SET sync_id = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE sync_id IS NULL",
      "UPDATE stock_batches SET sync_id = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE sync_id IS NULL",
    ],
  },
  // Seuil d'approbation des remboursements : c'était le seul geste sortant (avec le crédit) sans contrôle par
  // défaut, alors que remise, dépense, stock, points, ticket, prix et paiement sont à 0 (tout contrôlé). Un
  // remboursement en espèces est une sortie d'argent comme une dépense : il suit la même règle. Le seuil de
  // crédit reste vide VOLONTAIREMENT — les ventes à crédit sont routinières et déjà bornées par le plafond de
  // crédit du client. Un propriétaire peut vider ou relever ce seuil (Configuration → Contrôles de gestion).
  {
    id: 22,
    statements: ["UPDATE business_settings SET approval_refund_threshold = 0 WHERE approval_refund_threshold IS NULL"],
  },
  // Caisse simplifiée : vignette produit et verrouillage d'un employé sur l'écran simplifié.
  {
    id: 23,
    statements: [
      "ALTER TABLE products ADD COLUMN image_data_url TEXT",
      "ALTER TABLE users ADD COLUMN simple_cash_only INTEGER NOT NULL DEFAULT 0",
    ],
  },
  // Alertes proactives au patron : réglages, file/historique et repères (tables d'infrastructure `__`).
  {
    id: 24,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN alert_channel_url TEXT",
      "ALTER TABLE business_settings ADD COLUMN alert_min_severity TEXT NOT NULL DEFAULT 'warning'",
      "ALTER TABLE business_settings ADD COLUMN daily_summary_time TEXT",
      `CREATE TABLE IF NOT EXISTS __alert_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL,
        severity TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        sent_at TEXT,
        channel TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      )`,
      "CREATE INDEX IF NOT EXISTS idx_alert_outbox_key ON __alert_outbox(key)",
      "CREATE TABLE IF NOT EXISTS __alert_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
      `CREATE TABLE IF NOT EXISTS __credit_reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        credit_id INTEGER NOT NULL,
        step INTEGER NOT NULL,
        channel TEXT,
        sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_reminders ON __credit_reminders(credit_id, step)",
    ],
  },
  // Module « Dépôt de gaz » : fiche gaz d'un produit, bouteilles vides en magasin, consignes détenues par les clients.
  {
    id: 25,
    statements: [
      `CREATE TABLE gas_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL UNIQUE REFERENCES products(id),
        brand TEXT NOT NULL DEFAULT '',
        size_kg REAL NOT NULL DEFAULT 0,
        deposit_amount REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE gas_empty_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id),
        store_id INTEGER NOT NULL REFERENCES stores(id),
        quantity_delta INTEGER NOT NULL,
        movement_type TEXT NOT NULL,
        reference_type TEXT,
        reference_id INTEGER,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_gas_empty_product_store ON gas_empty_movements(product_id, store_id)",
      `CREATE TABLE gas_deposit_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        product_id INTEGER NOT NULL REFERENCES products(id),
        bottles_delta INTEGER NOT NULL,
        amount_delta REAL NOT NULL,
        movement_type TEXT NOT NULL,
        reference_type TEXT,
        reference_id INTEGER,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_gas_deposit_customer ON gas_deposit_movements(customer_id)",
    ],
  },
  // Module « Dépôt de gaz » : livraisons à domicile et remise des espèces des livreurs.
  {
    id: 26,
    statements: [
      `CREATE TABLE gas_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        address TEXT,
        area TEXT,
        slot TEXT NOT NULL DEFAULT 'any',
        note TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        mode TEXT NOT NULL,
        payment_method TEXT NOT NULL DEFAULT 'cash',
        driver_id INTEGER REFERENCES users(id),
        items TEXT NOT NULL,
        sale_id INTEGER,
        collected_cash REAL NOT NULL DEFAULT 0,
        delivered_at TEXT,
        settlement_id INTEGER,
        failed_reason TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_gas_deliveries_status ON gas_deliveries(status)",
      `CREATE TABLE gas_driver_settlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        driver_id INTEGER NOT NULL REFERENCES users(id),
        store_id INTEGER NOT NULL REFERENCES stores(id),
        expected REAL NOT NULL,
        counted REAL NOT NULL,
        difference REAL NOT NULL,
        deliveries_count INTEGER NOT NULL,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    ],
  },
  // Module « Pressing » : pièces repérées (code + état à la réception), express, tarif au kilo, relances.
  {
    id: 27,
    statements: [
      "ALTER TABLE service_order_items ADD COLUMN tag_code TEXT",
      "ALTER TABLE service_order_items ADD COLUMN condition_notes TEXT",
      "ALTER TABLE service_order_items ADD COLUMN ready_at TEXT",
      "ALTER TABLE service_orders ADD COLUMN express_percent REAL NOT NULL DEFAULT 0",
      "ALTER TABLE service_tariffs ADD COLUMN unit TEXT NOT NULL DEFAULT 'piece'",
      "ALTER TABLE business_settings ADD COLUMN express_surcharge_percent REAL NOT NULL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN service_reminder_days INTEGER NOT NULL DEFAULT 3",
      "CREATE INDEX idx_service_order_items_tag ON service_order_items(tag_code)",
    ],
  },
  // Module « Boulangerie » : recettes, ingrédients et fournées.
  {
    id: 28,
    statements: [
      `CREATE TABLE bakery_recipes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        output_variant_id INTEGER NOT NULL UNIQUE REFERENCES product_variants(id),
        name TEXT NOT NULL,
        yield_quantity REAL NOT NULL,
        shelf_life_days INTEGER,
        notes TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE bakery_recipe_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recipe_id INTEGER NOT NULL REFERENCES bakery_recipes(id),
        ingredient_variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        quantity REAL NOT NULL
      )`,
      "CREATE INDEX idx_bakery_recipe_items_recipe ON bakery_recipe_items(recipe_id)",
      `CREATE TABLE bakery_productions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        recipe_id INTEGER NOT NULL REFERENCES bakery_recipes(id),
        batches REAL NOT NULL DEFAULT 1,
        planned_quantity REAL NOT NULL,
        produced_quantity REAL,
        status TEXT NOT NULL DEFAULT 'planned',
        planned_for TEXT,
        ingredient_cost REAL,
        unit_cost REAL,
        stock_batch_id INTEGER,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        done_by INTEGER REFERENCES users(id),
        done_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_bakery_productions_status ON bakery_productions(status, planned_for)",
    ],
  },
  // Interrupteurs des modules du quotidien : tous actifs pour les bases existantes.
  {
    id: 29,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN enable_customers INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE business_settings ADD COLUMN enable_quotes INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE business_settings ADD COLUMN enable_expenses INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE business_settings ADD COLUMN enable_controls INTEGER NOT NULL DEFAULT 1",
    ],
  },
  // Boulangerie : sous-recettes (produits intermédiaires) et fournées déclenchées par une fournée parente.
  {
    id: 30,
    statements: [
      "ALTER TABLE bakery_recipes ADD COLUMN is_intermediate INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE bakery_productions ADD COLUMN parent_production_id INTEGER",
    ],
  },
  // Supermarché : codes balance (PLU), seuils de réassort en rayon, démarques.
  {
    id: 31,
    statements: [
      `CREATE TABLE supermarket_plu (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        variant_id INTEGER NOT NULL UNIQUE REFERENCES product_variants(id),
        plu INTEGER NOT NULL UNIQUE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE supermarket_shelf_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        variant_id INTEGER NOT NULL UNIQUE REFERENCES product_variants(id),
        min_quantity REAL NOT NULL,
        target_quantity REAL NOT NULL
      )`,
      `CREATE TABLE supermarket_markdowns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id),
        promotion_id INTEGER NOT NULL,
        percent REAL NOT NULL,
        expiry_date TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    ],
  },
  // Restaurant : fiches techniques des plats (ingrédients par portion) et commandes par table.
  {
    id: 32,
    statements: [
      `CREATE TABLE restaurant_dish_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dish_variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        ingredient_variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        quantity REAL NOT NULL,
        UNIQUE (dish_variant_id, ingredient_variant_id)
      )`,
      `CREATE TABLE restaurant_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        table_label TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        sale_id INTEGER,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_at TEXT
      )`,
      `CREATE TABLE restaurant_order_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES restaurant_orders(id),
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        quantity REAL NOT NULL,
        note TEXT,
        sent_at TEXT
      )`,
      "CREATE INDEX idx_restaurant_orders_status ON restaurant_orders(store_id, status)",
    ],
  },
  // Quincaillerie : conditionnements (carton, paquet, rouleau) et prix de gros, sur le stock en unité de base.
  {
    id: 33,
    statements: [
      `CREATE TABLE quincaillerie_packagings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        name TEXT NOT NULL,
        factor REAL NOT NULL,
        price REAL NOT NULL,
        barcode TEXT UNIQUE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE quincaillerie_wholesale (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        variant_id INTEGER NOT NULL UNIQUE REFERENCES product_variants(id),
        min_quantity REAL NOT NULL,
        unit_price REAL NOT NULL
      )`,
    ],
  },
  // Dettes fournisseurs : mode de paiement du règlement (NULL = ancien règlement, mode inconnu).
  { id: 34, statements: ["ALTER TABLE supplier_debt_payments ADD COLUMN method TEXT"] },
  // Index des lectures par période du journal SYSCOHADA et des rapports comptables.
  {
    id: 35,
    statements: [
      "CREATE INDEX IF NOT EXISTS idx_purchases_created_at ON purchases(created_at)",
      "CREATE INDEX IF NOT EXISTS idx_service_orders_created_at ON service_orders(created_at)",
      "CREATE INDEX IF NOT EXISTS idx_credit_repayments_paid_at ON credit_repayments(paid_at)",
      "CREATE INDEX IF NOT EXISTS idx_supplier_debt_payments_paid_at ON supplier_debt_payments(paid_at)",
      "CREATE INDEX IF NOT EXISTS idx_supplier_debts_purchase ON supplier_debts(purchase_id)",
      "CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expense_date)",
    ],
  },
  // Trace du conditionnement (carton, rouleau…) sur les lignes de vente et d'achat (NULL = à l'unité).
  {
    id: 36,
    statements: [
      "ALTER TABLE sale_items ADD COLUMN pack_name TEXT",
      "ALTER TABLE sale_items ADD COLUMN pack_factor REAL",
      "ALTER TABLE purchase_items ADD COLUMN pack_name TEXT",
      "ALTER TABLE purchase_items ADD COLUMN pack_factor REAL",
    ],
  },
  // Comptes SYSCOHADA des pertes de stock (journal des opérations diverses).
  {
    id: 37,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN syscohada_account_pertes TEXT NOT NULL DEFAULT '658'",
      "ALTER TABLE business_settings ADD COLUMN syscohada_account_variation_stocks TEXT NOT NULL DEFAULT '6031'",
    ],
  },
  // Versements de TVA à l'État.
  {
    id: 38,
    statements: [
      `CREATE TABLE vat_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payment_date TEXT NOT NULL,
        period_from TEXT NOT NULL,
        period_to TEXT NOT NULL,
        amount REAL NOT NULL,
        method TEXT NOT NULL,
        note TEXT,
        store_id INTEGER REFERENCES stores(id),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancelled_by INTEGER REFERENCES users(id),
        cancel_reason TEXT
      )`,
      "CREATE INDEX idx_vat_payments_date ON vat_payments(payment_date)",
      "ALTER TABLE business_settings ADD COLUMN syscohada_account_tva_due TEXT NOT NULL DEFAULT '4441'",
    ],
  },
  // Client professionnel : en quincaillerie, prix de gros sans minimum de quantité.
  { id: 39, statements: ["ALTER TABLE customers ADD COLUMN is_professional INTEGER NOT NULL DEFAULT 0"] },
  // Frais de livraison facultatifs (module gaz) : encaissés avec la vente, recette ; 0 pour les anciennes commandes.
  { id: 40, statements: ["ALTER TABLE gas_deliveries ADD COLUMN delivery_fee REAL NOT NULL DEFAULT 0"] },
  // Pièces perdues ou abîmées (pressing) : déclaration, description, date et dédommagement facultatif.
  {
    id: 43,
    statements: [
      `CREATE TABLE service_order_incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        service_order_id INTEGER NOT NULL REFERENCES service_orders(id),
        service_order_item_id INTEGER NOT NULL REFERENCES service_order_items(id),
        kind TEXT NOT NULL,
        description TEXT NOT NULL,
        incident_date TEXT NOT NULL,
        compensation REAL NOT NULL DEFAULT 0,
        compensation_method TEXT,
        store_id INTEGER REFERENCES stores(id),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_service_order_incidents_item ON service_order_incidents(service_order_item_id)",
    ],
  },
  // Dépôt de boissons : types d'emballages consignés, fiches produits, vides en magasin et consignes clients.
  {
    id: 44,
    statements: [
      `CREATE TABLE boisson_containers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        deposit_amount REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE boisson_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL UNIQUE REFERENCES products(id),
        bottle_container_id INTEGER REFERENCES boisson_containers(id),
        crate_container_id INTEGER REFERENCES boisson_containers(id),
        bottles_per_crate INTEGER NOT NULL DEFAULT 0,
        crate_price REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE boisson_empty_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        container_id INTEGER NOT NULL REFERENCES boisson_containers(id),
        store_id INTEGER NOT NULL REFERENCES stores(id),
        quantity_delta INTEGER NOT NULL,
        movement_type TEXT NOT NULL,
        reference_type TEXT,
        reference_id INTEGER,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE boisson_deposit_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        container_id INTEGER NOT NULL REFERENCES boisson_containers(id),
        quantity_delta INTEGER NOT NULL,
        amount_delta REAL NOT NULL,
        movement_type TEXT NOT NULL,
        reference_type TEXT,
        reference_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_boisson_empty_container ON boisson_empty_movements(container_id, store_id)",
      "CREATE INDEX idx_boisson_empty_reference ON boisson_empty_movements(reference_type, reference_id)",
      "CREATE INDEX idx_boisson_deposit_customer ON boisson_deposit_movements(customer_id)",
      "CREATE INDEX idx_boisson_deposit_reference ON boisson_deposit_movements(reference_type, reference_id)",
    ],
  },
  // Boulangerie : commandes spéciales (40 à 44 réservés à d'autres chantiers en cours).
  {
    id: 45,
    statements: [
      `CREATE TABLE bakery_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        number TEXT NOT NULL UNIQUE,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        customer_name TEXT NOT NULL,
        customer_phone TEXT,
        description TEXT NOT NULL,
        pickup_date TEXT NOT NULL,
        pickup_time TEXT NOT NULL,
        price REAL NOT NULL,
        deposit REAL NOT NULL DEFAULT 0,
        deposit_method TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        deposit_outcome TEXT,
        sale_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT
      )`,
      "CREATE INDEX idx_bakery_orders_pickup ON bakery_orders(store_id, status, pickup_date)",
      "ALTER TABLE business_settings ADD COLUMN bakery_order_variant_id INTEGER",
    ],
  },
  // Pharmacie : patient et date de l'ordonnance (prescripteur et référence existaient déjà).
  { id: 46, statements: ["ALTER TABLE sales ADD COLUMN patient_name TEXT", "ALTER TABLE sales ADD COLUMN prescription_date TEXT"] },
  // Restaurant : tables définies (nom, zone), fusion de commandes et addition en parts égales.
  {
    id: 47,
    statements: [
      `CREATE TABLE restaurant_tables (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        name TEXT NOT NULL,
        zone TEXT,
        UNIQUE (store_id, name)
      )`,
      "ALTER TABLE restaurant_orders ADD COLUMN merged_into_id INTEGER",
      "ALTER TABLE restaurant_orders ADD COLUMN shares_left INTEGER",
    ],
  },
  // Téléphonie / électronique : fiches (suivi à l'IMEI, garantie), appareils à l'unité, ventes par appareil, atelier.
  {
    id: 48,
    statements: [
      `CREATE TABLE telephonie_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL UNIQUE REFERENCES products(id),
        track_serial INTEGER NOT NULL DEFAULT 0,
        warranty_months INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE telephonie_units (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        serial TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'in_stock',
        purchase_id INTEGER,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_telephonie_units_variant ON telephonie_units(variant_id, status)",
      `CREATE TABLE telephonie_unit_sales (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        unit_id INTEGER NOT NULL REFERENCES telephonie_units(id),
        sale_id INTEGER NOT NULL,
        warranty_months INTEGER NOT NULL DEFAULT 0,
        warranty_end TEXT,
        refund_id INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_telephonie_unit_sales_sale ON telephonie_unit_sales(sale_id)",
      "CREATE INDEX idx_telephonie_unit_sales_unit ON telephonie_unit_sales(unit_id)",
      `CREATE TABLE telephonie_repairs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        number TEXT NOT NULL UNIQUE,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        customer_name TEXT NOT NULL,
        customer_phone TEXT,
        device TEXT NOT NULL,
        serial TEXT,
        problem TEXT NOT NULL,
        intake_notes TEXT,
        quote REAL,
        deposit REAL NOT NULL DEFAULT 0,
        deposit_method TEXT,
        status TEXT NOT NULL DEFAULT 'received',
        deposit_outcome TEXT,
        sale_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT
      )`,
      "CREATE INDEX idx_telephonie_repairs_store ON telephonie_repairs(store_id, status)",
      "ALTER TABLE business_settings ADD COLUMN telephonie_repair_variant_id INTEGER",
    ],
  },
  // Salon de coiffure / beauté : prestations, employés, rendez-vous et commissions.
  {
    id: 49,
    statements: [
      `CREATE TABLE salon_services (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        variant_id INTEGER NOT NULL UNIQUE REFERENCES product_variants(id),
        duration_minutes INTEGER NOT NULL
      )`,
      `CREATE TABLE salon_staff (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        name TEXT NOT NULL,
        commission_kind TEXT NOT NULL DEFAULT 'percent',
        commission_value REAL NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE (store_id, name)
      )`,
      `CREATE TABLE salon_commission_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        staff_id INTEGER NOT NULL REFERENCES salon_staff(id),
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        kind TEXT NOT NULL,
        value REAL NOT NULL,
        UNIQUE (staff_id, variant_id)
      )`,
      `CREATE TABLE salon_appointments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        staff_id INTEGER NOT NULL REFERENCES salon_staff(id),
        customer_id INTEGER REFERENCES customers(id),
        client_name TEXT,
        client_phone TEXT,
        day TEXT NOT NULL,
        start_time TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'booked',
        note TEXT,
        sale_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_at TEXT
      )`,
      `CREATE TABLE salon_appointment_services (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        appointment_id INTEGER NOT NULL REFERENCES salon_appointments(id),
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        quantity REAL NOT NULL DEFAULT 1
      )`,
      `CREATE TABLE salon_commission_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        staff_id INTEGER NOT NULL REFERENCES salon_staff(id),
        sale_id INTEGER NOT NULL REFERENCES sales(id),
        sale_item_id INTEGER NOT NULL REFERENCES sale_items(id),
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        refund_id INTEGER REFERENCES refunds(id),
        quantity REAL NOT NULL,
        base_amount REAL NOT NULL,
        commission REAL NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE salon_commission_payouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        staff_id INTEGER NOT NULL REFERENCES salon_staff(id),
        period_from TEXT NOT NULL,
        period_to TEXT NOT NULL,
        amount REAL NOT NULL,
        method TEXT NOT NULL,
        expense_id INTEGER NOT NULL,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancel_reason TEXT,
        cancelled_by INTEGER REFERENCES users(id)
      )`,
      "CREATE INDEX idx_salon_appointments_day ON salon_appointments(store_id, day)",
      "CREATE INDEX idx_salon_appointment_services ON salon_appointment_services(appointment_id)",
      "CREATE INDEX idx_salon_entries_staff ON salon_commission_entries(staff_id, created_at)",
      "CREATE INDEX idx_salon_entries_item ON salon_commission_entries(sale_item_id)",
    ],
  },
  // Boucherie / poissonnerie : découpes (48, 49 et 51 réservés à d'autres chantiers en cours).
  {
    id: 50,
    statements: [
      `CREATE TABLE butcher_cuttings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        source_variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        input_weight REAL NOT NULL,
        loss_weight REAL NOT NULL DEFAULT 0,
        input_cost REAL NOT NULL,
        loss_cost REAL NOT NULL DEFAULT 0,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE butcher_cutting_outputs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cutting_id INTEGER NOT NULL REFERENCES butcher_cuttings(id),
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        weight REAL NOT NULL,
        sale_price REAL NOT NULL,
        unit_cost REAL NOT NULL,
        shelf_life_days INTEGER,
        expiry_date TEXT,
        stock_batch_id INTEGER
      )`,
      "CREATE INDEX idx_butcher_outputs_cutting ON butcher_cutting_outputs(cutting_id)",
    ],
  },
  // Garage : véhicules, ordres de réparation et leurs lignes (48 à 50 réservés à d'autres chantiers en cours).
  {
    id: 51,
    statements: [
      `CREATE TABLE garage_vehicles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        customer_name TEXT NOT NULL,
        customer_phone TEXT,
        plate TEXT NOT NULL,
        plate_key TEXT NOT NULL UNIQUE,
        model TEXT NOT NULL,
        mileage INTEGER,
        notes TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE garage_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        number TEXT NOT NULL UNIQUE,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        vehicle_id INTEGER NOT NULL REFERENCES garage_vehicles(id),
        customer_id INTEGER NOT NULL,
        customer_name TEXT NOT NULL,
        customer_phone TEXT,
        description TEXT NOT NULL,
        mileage INTEGER,
        status TEXT NOT NULL DEFAULT 'quote',
        deposit REAL NOT NULL DEFAULT 0,
        deposit_outcome TEXT,
        sale_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT
      )`,
      `CREATE TABLE garage_order_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES garage_orders(id),
        kind TEXT NOT NULL,
        variant_id INTEGER REFERENCES product_variants(id),
        label TEXT NOT NULL,
        quantity REAL NOT NULL,
        unit_price REAL NOT NULL
      )`,
      "CREATE INDEX idx_garage_orders_store ON garage_orders(store_id, status)",
      "CREATE INDEX idx_garage_orders_vehicle ON garage_orders(vehicle_id)",
      "CREATE INDEX idx_garage_order_lines_order ON garage_order_lines(order_id)",
      "ALTER TABLE business_settings ADD COLUMN garage_labor_variant_id INTEGER",
    ],
  },
  // Boucherie : perte de découpe tolérée sans approbation (en % du poids de la pièce).
  { id: 52, statements: ["ALTER TABLE business_settings ADD COLUMN butcher_loss_tolerance_percent REAL NOT NULL DEFAULT 10"] },
  // Restaurant : sous-fiches (préparations dont la fiche produit plusieurs unités).
  {
    id: 53,
    statements: [
      `CREATE TABLE restaurant_preparations (
        variant_id INTEGER PRIMARY KEY REFERENCES product_variants(id),
        yield_quantity REAL NOT NULL
      )`,
    ],
  },
  // Boulangerie : plusieurs tailles par recette (rendement propre à chacune).
  {
    id: 54,
    statements: [
      `CREATE TABLE bakery_recipe_sizes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recipe_id INTEGER NOT NULL REFERENCES bakery_recipes(id),
        output_variant_id INTEGER NOT NULL UNIQUE REFERENCES product_variants(id),
        yield_quantity REAL NOT NULL
      )`,
      "ALTER TABLE bakery_productions ADD COLUMN output_variant_id INTEGER",
    ],
  },
  // Boucherie : annulation d'une découpe et perte habituelle propre à chaque pièce.
  {
    id: 55,
    statements: [
      "ALTER TABLE butcher_cuttings ADD COLUMN cancelled_at TEXT",
      "ALTER TABLE butcher_cuttings ADD COLUMN cancelled_by INTEGER REFERENCES users(id)",
      "ALTER TABLE butcher_cuttings ADD COLUMN cancel_reason TEXT",
      `CREATE TABLE butcher_piece_yields (
        variant_id INTEGER PRIMARY KEY REFERENCES product_variants(id),
        loss_percent REAL NOT NULL
      )`,
    ],
  },
  // Pharmacie : assurance / tiers payant (organismes, produits pris en charge, créances, règlements, rejets).
  {
    id: 56,
    statements: [
      `CREATE TABLE pharmacy_insurers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        contact TEXT,
        coverage_rate REAL NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE pharmacy_insurable_products (
        product_id INTEGER PRIMARY KEY REFERENCES products(id),
        insurable INTEGER NOT NULL
      )`,
      `CREATE TABLE insurance_claims (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sale_id INTEGER NOT NULL UNIQUE REFERENCES sales(id),
        insurer_id INTEGER NOT NULL REFERENCES pharmacy_insurers(id),
        store_id INTEGER,
        user_id INTEGER NOT NULL REFERENCES users(id),
        member_number TEXT NOT NULL,
        patient_name TEXT NOT NULL,
        rate REAL NOT NULL,
        base_amount REAL NOT NULL,
        amount REAL NOT NULL,
        invoiced_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      "CREATE INDEX idx_insurance_claims_insurer ON insurance_claims(insurer_id)",
      "CREATE INDEX idx_insurance_claims_created ON insurance_claims(created_at)",
      `CREATE TABLE insurance_claim_refunds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        claim_id INTEGER NOT NULL REFERENCES insurance_claims(id),
        refund_id INTEGER NOT NULL REFERENCES refunds(id),
        amount REAL NOT NULL,
        lost_amount REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE insurance_rejections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        claim_id INTEGER NOT NULL REFERENCES insurance_claims(id),
        amount REAL NOT NULL,
        mode TEXT NOT NULL,
        reason TEXT NOT NULL,
        credit_id INTEGER REFERENCES customer_credits(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE insurance_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        insurer_id INTEGER NOT NULL REFERENCES pharmacy_insurers(id),
        store_id INTEGER,
        method TEXT NOT NULL,
        amount REAL NOT NULL,
        paid_at TEXT NOT NULL,
        note TEXT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        cancelled_at TEXT,
        cancelled_by INTEGER REFERENCES users(id),
        cancel_reason TEXT
      )`,
      `CREATE TABLE insurance_payment_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payment_id INTEGER NOT NULL REFERENCES insurance_payments(id),
        claim_id INTEGER NOT NULL REFERENCES insurance_claims(id),
        amount REAL NOT NULL
      )`,
      "ALTER TABLE business_settings ADD COLUMN syscohada_account_assureurs TEXT NOT NULL DEFAULT '4112'",
      "ALTER TABLE business_settings ADD COLUMN syscohada_account_pertes_creances TEXT NOT NULL DEFAULT '651'",
    ],
  },
  // Garage : pièce prise en réserve.
  { id: 57, statements: ["ALTER TABLE garage_order_lines ADD COLUMN from_reserve INTEGER NOT NULL DEFAULT 0"] },
  // Boissons : consignes d'emballages versées aux fournisseurs (grand livre).
  {
    id: 58,
    statements: [
      `CREATE TABLE boisson_supplier_deposit_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
        container_id INTEGER NOT NULL REFERENCES boisson_containers(id),
        quantity_delta INTEGER NOT NULL,
        amount_delta REAL NOT NULL,
        movement_type TEXT NOT NULL,
        reference_type TEXT,
        reference_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_boisson_supplier_deposit ON boisson_supplier_deposit_movements(supplier_id, container_id)",
    ],
  },
  // Téléphonie : second IMEI d'un appareil à deux cartes SIM.
  {
    id: 59,
    statements: [
      "ALTER TABLE telephonie_units ADD COLUMN serial2 TEXT",
      "CREATE UNIQUE INDEX idx_telephonie_units_serial2 ON telephonie_units(serial2)",
    ],
  },
  // Téléphonie : pièces détachées prévues sur une réparation, sorties du stock à la remise.
  {
    id: 60,
    statements: [
      `CREATE TABLE telephonie_repair_parts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repair_id INTEGER NOT NULL REFERENCES telephonie_repairs(id),
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        quantity REAL NOT NULL
      )`,
      "CREATE INDEX idx_telephonie_repair_parts ON telephonie_repair_parts(repair_id)",
    ],
  },
  // Devis : trace du conditionnement choisi (carton, rouleau…), comme sur les ventes et les achats.
  {
    id: 61,
    statements: ["ALTER TABLE quote_items ADD COLUMN pack_name TEXT", "ALTER TABLE quote_items ADD COLUMN pack_factor REAL"],
  },
  // Mode réseau : identité universelle des documents échangés entre Maître et appareils reliés (voir docs/REPLICATION.md),
  // y compris pour les lignes écrites avant.
  {
    id: 62,
    statements: [
      ...["refunds", "refund_items", "credit_repayments", "supplier_debts", "supplier_debt_payments"].flatMap((table) => [
        `ALTER TABLE ${table} ADD COLUMN sync_id TEXT`,
        `CREATE UNIQUE INDEX idx_${table}_sync_id ON ${table}(sync_id) WHERE sync_id IS NOT NULL`,
      ]),
      ...["sales", "sale_items", "payments", "customer_credits", "refunds", "refund_items", "credit_repayments", "supplier_debts", "supplier_debt_payments"].map(backfillSyncId),
    ],
  },
  {
    id: 63,
    statements: [
      "ALTER TABLE cash_sessions ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_cash_sessions_sync_id ON cash_sessions(sync_id) WHERE sync_id IS NOT NULL",
      backfillSyncId("cash_sessions"),
    ],
  },
  {
    // Mode réseau : achats et réceptions partagés entre appareils.
    id: 64,
    statements: [
      "ALTER TABLE purchases ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_purchases_sync_id ON purchases(sync_id) WHERE sync_id IS NOT NULL",
      backfillSyncId("purchases"),
      "ALTER TABLE purchase_items ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_purchase_items_sync_id ON purchase_items(sync_id) WHERE sync_id IS NOT NULL",
      backfillSyncId("purchase_items"),
    ],
  },
  {
    // Mode réseau : tickets de service partagés entre appareils.
    id: 65,
    statements: [
      "ALTER TABLE service_orders ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_service_orders_sync_id ON service_orders(sync_id) WHERE sync_id IS NOT NULL",
      backfillSyncId("service_orders"),
      "ALTER TABLE service_order_items ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_service_order_items_sync_id ON service_order_items(sync_id) WHERE sync_id IS NOT NULL",
      backfillSyncId("service_order_items"),
    ],
  },
  {
    // Mode réseau : inventaires d'un appareil relié envoyés au Maître.
    id: 66,
    statements: [
      "ALTER TABLE stock_counts ADD COLUMN sync_id TEXT",
      "CREATE UNIQUE INDEX idx_stock_counts_sync_id ON stock_counts(sync_id) WHERE sync_id IS NOT NULL",
      backfillSyncId("stock_counts"),
    ],
  },
  {
    // Avoir FNE au remboursement : la DGI désigne la facture et ses lignes par ses propres identifiants (réponse de
    // certification), à conserver ; l'état de l'avoir vit sur le remboursement.
    id: 67,
    statements: [
      "ALTER TABLE sales ADD COLUMN fne_invoice_id TEXT",
      "ALTER TABLE sale_items ADD COLUMN fne_item_id TEXT",
      "ALTER TABLE refunds ADD COLUMN fne_status TEXT",
      "ALTER TABLE refunds ADD COLUMN fne_reference TEXT",
      "ALTER TABLE refunds ADD COLUMN fne_qr_token TEXT",
      "ALTER TABLE refunds ADD COLUMN fne_balance_sticker INTEGER",
      "ALTER TABLE refunds ADD COLUMN fne_error TEXT",
      "ALTER TABLE refunds ADD COLUMN fne_certified_at TEXT",
    ],
  },
  {
    // FNE : NCC du client (facture B2B). Les ventes restées « failed » ont pu perdre la réponse de la DGI (l'ancien
    // code ne distinguait pas un refus) : elles attendent désormais une décision, pour ne jamais certifier deux fois.
    id: 68,
    statements: ["ALTER TABLE customers ADD COLUMN ncc TEXT", "UPDATE sales SET fne_status = 'uncertain' WHERE fne_status = 'failed'"],
  },
  // Mobile Money : comptes par opérateur et opérations.
  {
    id: 69,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN enable_mobile_money INTEGER NOT NULL DEFAULT 0",
      `CREATE TABLE mobile_money_operators (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        name TEXT NOT NULL,
        low_balance_threshold REAL NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE mobile_money_operations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operator_id INTEGER NOT NULL REFERENCES mobile_money_operators(id),
        store_id INTEGER NOT NULL REFERENCES stores(id),
        type TEXT NOT NULL,
        amount REAL NOT NULL,
        fee REAL NOT NULL DEFAULT 0,
        float_delta REAL NOT NULL,
        method TEXT,
        phone TEXT,
        reference TEXT,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_by INTEGER REFERENCES users(id),
        cancelled_at TEXT,
        cancel_reason TEXT
      )`,
      "CREATE INDEX idx_mobile_money_operations_operator ON mobile_money_operations(operator_id)",
      "CREATE INDEX idx_mobile_money_operations_date ON mobile_money_operations(created_at)",
    ],
  },
  // Gaz : consignes de bouteilles versées aux fournisseurs (grand livre).
  {
    id: 70,
    statements: [
      `CREATE TABLE gas_supplier_deposit_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
        product_id INTEGER NOT NULL REFERENCES products(id),
        bottles_delta INTEGER NOT NULL,
        amount_delta REAL NOT NULL,
        movement_type TEXT NOT NULL,
        reference_type TEXT,
        reference_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_gas_supplier_deposit ON gas_supplier_deposit_movements(supplier_id, product_id)",
    ],
  },
  {
    id: 71,
    statements: [
      `CREATE TABLE gas_defective_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id),
        store_id INTEGER NOT NULL REFERENCES stores(id),
        content TEXT NOT NULL,
        quantity_delta INTEGER NOT NULL,
        cost_delta REAL NOT NULL DEFAULT 0,
        movement_type TEXT NOT NULL,
        photo TEXT,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_gas_defective ON gas_defective_movements(store_id, product_id)",
      `CREATE TABLE gas_counts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        lines TEXT NOT NULL,
        missing INTEGER NOT NULL DEFAULT 0,
        missing_value REAL NOT NULL DEFAULT 0,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    ],
  },
  // Gaz : troc entre marques (supplément, modèle refusé) et bouteilles prêtées.
  {
    id: 72,
    statements: [
      "ALTER TABLE gas_profiles ADD COLUMN troc_surcharge REAL NOT NULL DEFAULT 0",
      "ALTER TABLE gas_profiles ADD COLUMN troc_refused INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE gas_empty_movements ADD COLUMN swap_product_id INTEGER REFERENCES products(id)",
      "ALTER TABLE gas_empty_movements ADD COLUMN swap_fee REAL NOT NULL DEFAULT 0",
      `CREATE TABLE gas_loan_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        product_id INTEGER NOT NULL REFERENCES products(id),
        bottles_delta INTEGER NOT NULL,
        movement_type TEXT NOT NULL,
        reference_type TEXT,
        reference_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_gas_loan_customer ON gas_loan_movements(customer_id, product_id)",
    ],
  },
  // Gaz : tournées des livreurs (chargement, retour, PIN), barème et commissions des livreurs.
  {
    id: 73,
    statements: [
      "ALTER TABLE gas_deliveries ADD COLUMN tour_id INTEGER",
      `CREATE TABLE gas_tours (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        driver_id INTEGER NOT NULL REFERENCES users(id),
        status TEXT NOT NULL DEFAULT 'open',
        loaded TEXT NOT NULL,
        closing TEXT,
        gap_full INTEGER NOT NULL DEFAULT 0,
        gap_empty INTEGER NOT NULL DEFAULT 0,
        settlement_id INTEGER,
        depart_pin_at TEXT NOT NULL,
        return_pin_at TEXT,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        closed_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_at TEXT
      )`,
      "CREATE INDEX idx_gas_tours_driver ON gas_tours(driver_id, status)",
      "CREATE INDEX idx_gas_deliveries_tour ON gas_deliveries(tour_id)",
      `CREATE TABLE gas_driver_rates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        driver_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
        per_bottle REAL NOT NULL DEFAULT 0,
        fee_percent REAL NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE gas_driver_commission_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        driver_id INTEGER NOT NULL REFERENCES users(id),
        delivery_id INTEGER NOT NULL,
        sale_id INTEGER NOT NULL,
        refund_id INTEGER,
        bottles INTEGER NOT NULL,
        bottle_commission REAL NOT NULL,
        fee_commission REAL NOT NULL,
        commission REAL NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_gas_commission_driver ON gas_driver_commission_entries(driver_id)",
      `CREATE TABLE gas_driver_commission_payouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        driver_id INTEGER NOT NULL REFERENCES users(id),
        amount REAL NOT NULL,
        method TEXT NOT NULL,
        expense_id INTEGER NOT NULL,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancel_reason TEXT,
        cancelled_by INTEGER
      )`,
    ],
  },
  // Gaz : opérateur et référence des paiements mobiles, coffre / banque, photo du justificatif des dépenses.
  {
    id: 74,
    statements: [
      "ALTER TABLE expenses ADD COLUMN receipt_image TEXT",
      "ALTER TABLE business_settings ADD COLUMN gas_expense_photo_threshold REAL NOT NULL DEFAULT 0",
      `CREATE TABLE gas_mobile_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        sale_id INTEGER NOT NULL,
        operator TEXT NOT NULL,
        reference TEXT NOT NULL,
        amount REAL NOT NULL,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_gas_mobile_payments_sale ON gas_mobile_payments(sale_id)",
      `CREATE TABLE gas_vault_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        destination TEXT NOT NULL,
        amount REAL NOT NULL,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancel_reason TEXT,
        cancelled_by INTEGER
      )`,
    ],
  },
  {
    id: 75,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN gas_advance_max_percent REAL NOT NULL DEFAULT 50",
      `CREATE TABLE gas_payroll_staff (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        job TEXT,
        user_id INTEGER,
        base_salary REAL NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE gas_payroll_advances (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        staff_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        method TEXT NOT NULL,
        expense_id INTEGER NOT NULL,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancel_reason TEXT,
        cancelled_by INTEGER
      )`,
      `CREATE TABLE gas_payroll_bonuses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        staff_id INTEGER NOT NULL,
        period TEXT NOT NULL,
        amount REAL NOT NULL,
        reason TEXT NOT NULL,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancel_reason TEXT,
        cancelled_by INTEGER
      )`,
      `CREATE TABLE gas_payroll_deductions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        staff_id INTEGER NOT NULL,
        count_id INTEGER,
        amount REAL NOT NULL,
        reason TEXT NOT NULL,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancel_reason TEXT,
        cancelled_by INTEGER
      )`,
      `CREATE TABLE gas_payroll_slips (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        staff_id INTEGER NOT NULL,
        period TEXT NOT NULL,
        base_salary REAL NOT NULL,
        bonuses REAL NOT NULL,
        advances REAL NOT NULL,
        deductions REAL NOT NULL,
        net REAL NOT NULL,
        method TEXT NOT NULL,
        expense_id INTEGER,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancel_reason TEXT,
        cancelled_by INTEGER
      )`,
      `CREATE TABLE gas_fixed_charges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        label TEXT NOT NULL,
        monthly_amount REAL NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_gas_payroll_advances_staff ON gas_payroll_advances(staff_id)",
      "CREATE INDEX idx_gas_payroll_slips_staff ON gas_payroll_slips(staff_id, period)",
    ],
  },
  {
    // Lot 5 gaz : contrôles quotidiens / hebdomadaires / mensuels (validation humaine) et relance des bouteilles prêtées.
    id: 76,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN gas_fuel_max_per_bottle REAL NOT NULL DEFAULT 150",
      "ALTER TABLE business_settings ADD COLUMN gas_slow_stock_days REAL NOT NULL DEFAULT 30",
      "ALTER TABLE business_settings ADD COLUMN gas_loan_reminder_hours REAL NOT NULL DEFAULT 48",
      `CREATE TABLE gas_audit_signoffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        level TEXT NOT NULL,
        period_key TEXT NOT NULL,
        flags INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        signed_by INTEGER,
        signed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE UNIQUE INDEX idx_gas_audit_signoffs_period ON gas_audit_signoffs(store_id, level, period_key)",
      `CREATE TABLE gas_loan_reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        product_id INTEGER NOT NULL,
        note TEXT,
        handled_by INTEGER,
        handled_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_gas_loan_reminders_loan ON gas_loan_reminders(customer_id, product_id)",
    ],
  },
  {
    // Matériaux de construction : vendu mais pas encore enlevé (reste à livrer), enlèvements en plusieurs fois.
    id: 77,
    statements: [
      `CREATE TABLE materiaux_holds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        sale_id INTEGER NOT NULL,
        sale_item_id INTEGER NOT NULL,
        variant_id INTEGER NOT NULL,
        customer_id INTEGER NOT NULL,
        quantity REAL NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_materiaux_holds_sale ON materiaux_holds(sale_id)",
      `CREATE TABLE materiaux_pickups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        sale_id INTEGER NOT NULL,
        taker_name TEXT,
        vehicle TEXT,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_by INTEGER,
        cancelled_at TEXT,
        cancel_reason TEXT
      )`,
      "CREATE INDEX idx_materiaux_pickups_sale ON materiaux_pickups(sale_id)",
      `CREATE TABLE materiaux_pickup_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pickup_id INTEGER NOT NULL,
        hold_id INTEGER NOT NULL,
        quantity REAL NOT NULL
      )`,
      "CREATE INDEX idx_materiaux_pickup_lines_hold ON materiaux_pickup_lines(hold_id)",
      `CREATE TABLE materiaux_releases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hold_id INTEGER NOT NULL,
        refund_id INTEGER NOT NULL,
        quantity REAL NOT NULL
      )`,
      "CREATE INDEX idx_materiaux_releases_hold ON materiaux_releases(hold_id)",
    ],
  },
  {
    // Location de matériel : fiches, réservations datées, caution, retours (manquants / cassés), pénalité de retard.
    id: 78,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN location_late_percent REAL NOT NULL DEFAULT 100",
      "ALTER TABLE business_settings ADD COLUMN location_rental_variant_id INTEGER",
      "ALTER TABLE business_settings ADD COLUMN location_penalty_variant_id INTEGER",
      "ALTER TABLE business_settings ADD COLUMN location_damage_variant_id INTEGER",
      `CREATE TABLE location_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        variant_id INTEGER NOT NULL UNIQUE,
        daily_rate REAL NOT NULL,
        caution_per_unit REAL NOT NULL DEFAULT 0,
        replacement_price REAL NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1
      )`,
      `CREATE TABLE location_bookings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        number TEXT NOT NULL,
        store_id INTEGER NOT NULL,
        customer_id INTEGER NOT NULL,
        customer_name TEXT NOT NULL,
        customer_phone TEXT,
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        days INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'reserved',
        rental_total REAL NOT NULL,
        advance REAL NOT NULL DEFAULT 0,
        advance_method TEXT,
        advance_outcome TEXT,
        caution REAL NOT NULL DEFAULT 0,
        caution_method TEXT,
        caution_used REAL NOT NULL DEFAULT 0,
        penalty REAL NOT NULL DEFAULT 0,
        damages REAL NOT NULL DEFAULT 0,
        rental_sale_id INTEGER,
        charges_sale_id INTEGER,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        departed_at TEXT,
        closed_by INTEGER,
        closed_at TEXT
      )`,
      "CREATE INDEX idx_location_bookings_status ON location_bookings(store_id, status)",
      `CREATE TABLE location_booking_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        booking_id INTEGER NOT NULL,
        variant_id INTEGER NOT NULL,
        quantity REAL NOT NULL,
        daily_rate REAL NOT NULL,
        replacement_price REAL NOT NULL DEFAULT 0
      )`,
      "CREATE INDEX idx_location_booking_lines_booking ON location_booking_lines(booking_id)",
      `CREATE TABLE location_returns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        booking_id INTEGER NOT NULL,
        line_id INTEGER NOT NULL,
        good REAL NOT NULL DEFAULT 0,
        broken REAL NOT NULL DEFAULT 0,
        missing REAL NOT NULL DEFAULT 0,
        late_days INTEGER NOT NULL DEFAULT 0,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_location_returns_booking ON location_returns(booking_id)",
    ],
  },
  {
    // Auberge / petit hôtel : chambres, séjours (nuits ou passages) et consommations portées sur la note.
    id: 79,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN auberge_night_variant_id INTEGER",
      "ALTER TABLE business_settings ADD COLUMN auberge_passage_variant_id INTEGER",
      `CREATE TABLE auberge_rooms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        name TEXT NOT NULL,
        room_type TEXT,
        night_price REAL NOT NULL DEFAULT 0,
        passage_price REAL NOT NULL DEFAULT 0,
        passage_hours INTEGER NOT NULL DEFAULT 3,
        is_active INTEGER NOT NULL DEFAULT 1,
        needs_cleaning INTEGER NOT NULL DEFAULT 0,
        UNIQUE (store_id, name)
      )`,
      `CREATE TABLE auberge_stays (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        number TEXT NOT NULL UNIQUE,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        room_id INTEGER NOT NULL REFERENCES auberge_rooms(id),
        kind TEXT NOT NULL,
        guest_name TEXT,
        guest_phone TEXT,
        guest_id_number TEXT,
        guests INTEGER NOT NULL DEFAULT 1,
        planned_units INTEGER NOT NULL DEFAULT 1,
        billed_units INTEGER,
        unit_price REAL NOT NULL,
        deposit REAL NOT NULL DEFAULT 0,
        deposit_outcome TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        note TEXT,
        sale_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        check_in_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT
      )`,
      "CREATE UNIQUE INDEX idx_auberge_stays_open_room ON auberge_stays(room_id) WHERE status = 'open'",
      "CREATE INDEX idx_auberge_stays_closed ON auberge_stays(store_id, closed_at)",
      `CREATE TABLE auberge_stay_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        stay_id INTEGER NOT NULL REFERENCES auberge_stays(id),
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        label TEXT NOT NULL,
        quantity REAL NOT NULL,
        unit_price REAL NOT NULL,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_auberge_stay_items_stay ON auberge_stay_items(stay_id)",
    ],
  },
  // Lavage auto : file des véhicules.
  {
    id: 80,
    statements: [
      `CREATE TABLE wash_tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        day TEXT NOT NULL,
        number INTEGER NOT NULL,
        plate TEXT,
        vehicle TEXT,
        staff_id INTEGER REFERENCES salon_staff(id),
        customer_id INTEGER REFERENCES customers(id),
        client_name TEXT,
        client_phone TEXT,
        status TEXT NOT NULL DEFAULT 'waiting',
        note TEXT,
        sale_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_at TEXT
      )`,
      `CREATE TABLE wash_ticket_services (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id INTEGER NOT NULL REFERENCES wash_tickets(id),
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        quantity REAL NOT NULL DEFAULT 1
      )`,
      "CREATE INDEX idx_wash_tickets_store ON wash_tickets(store_id, status)",
      "CREATE INDEX idx_wash_tickets_day ON wash_tickets(store_id, day)",
      "CREATE INDEX idx_wash_ticket_services ON wash_ticket_services(ticket_id)",
    ],
  },
  {
    // Grossiste / demi-gros : commerciaux, conditions clients, commandes, tournées, commissions.
    id: 81,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN grossiste_payment_term_days INTEGER NOT NULL DEFAULT 30",
      "ALTER TABLE business_settings ADD COLUMN grossiste_commission_basis TEXT NOT NULL DEFAULT 'collected'",
      `CREATE TABLE grossiste_reps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        phone TEXT,
        commission_percent REAL NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE (store_id, name)
      )`,
      `CREATE TABLE grossiste_clients (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL UNIQUE,
        rep_id INTEGER,
        payment_term_days INTEGER
      )`,
      `CREATE TABLE grossiste_sales (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sale_id INTEGER NOT NULL UNIQUE,
        store_id INTEGER NOT NULL,
        rep_id INTEGER,
        commission_percent REAL NOT NULL DEFAULT 0,
        commission_basis TEXT NOT NULL DEFAULT 'collected',
        tour_id INTEGER,
        driver_cash REAL NOT NULL DEFAULT 0,
        settlement_id INTEGER
      )`,
      "CREATE INDEX idx_grossiste_sales_tour ON grossiste_sales(tour_id)",
      "CREATE INDEX idx_grossiste_sales_rep ON grossiste_sales(rep_id)",
      `CREATE TABLE grossiste_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        customer_id INTEGER NOT NULL,
        rep_id INTEGER,
        items TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        tour_id INTEGER,
        sale_id INTEGER,
        note TEXT,
        cancel_reason TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_at TEXT
      )`,
      "CREATE INDEX idx_grossiste_orders_status ON grossiste_orders(store_id, status)",
      `CREATE TABLE grossiste_tours (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        driver_id INTEGER NOT NULL,
        loaded TEXT NOT NULL,
        closing TEXT,
        missing_units REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open',
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_by INTEGER,
        closed_at TEXT
      )`,
      `CREATE TABLE grossiste_settlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        driver_id INTEGER NOT NULL,
        expected REAL NOT NULL,
        counted REAL NOT NULL,
        difference REAL NOT NULL,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE grossiste_commission_payouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        rep_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        method TEXT NOT NULL,
        expense_id INTEGER NOT NULL,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancel_reason TEXT,
        cancelled_by INTEGER
      )`,
    ],
  },
  {
    // Élevage de volailles : les bandes et leur carnet (aliment, soins, mortalité, ponte, sorties).
    id: 82,
    statements: [
      `CREATE TABLE poultry_flocks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        breed TEXT,
        building TEXT,
        arrival_date TEXT NOT NULL,
        initial_count INTEGER NOT NULL,
        egg_variant_id INTEGER,
        eggs_per_unit INTEGER NOT NULL DEFAULT 1,
        egg_shelf_days INTEGER,
        bird_variant_id INTEGER,
        closed_at TEXT,
        close_note TEXT,
        written_off_cost REAL NOT NULL DEFAULT 0,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE poultry_operations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        flock_id INTEGER NOT NULL,
        type TEXT NOT NULL,
        day TEXT NOT NULL,
        heads INTEGER NOT NULL DEFAULT 0,
        eggs INTEGER NOT NULL DEFAULT 0,
        broken INTEGER NOT NULL DEFAULT 0,
        variant_id INTEGER,
        quantity REAL NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0,
        stock_batch_id INTEGER,
        expense_id INTEGER,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancel_reason TEXT,
        cancelled_by INTEGER
      )`,
      "CREATE INDEX idx_poultry_operations_flock ON poultry_operations(flock_id)",
    ],
  },
  {
    // Gaz, contrôle de l'argent : retraits du propriétaire, réouverture d'une journée validée, détail de clôture de caisse.
    id: 83,
    statements: [
      `CREATE TABLE owner_withdrawals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        method TEXT NOT NULL,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancelled_by INTEGER,
        cancel_reason TEXT
      )`,
      "CREATE INDEX idx_owner_withdrawals_date ON owner_withdrawals(created_at)",
      "ALTER TABLE gas_audit_signoffs ADD COLUMN reopened_at TEXT",
      "ALTER TABLE gas_audit_signoffs ADD COLUMN reopened_by INTEGER",
      "ALTER TABLE gas_audit_signoffs ADD COLUMN reopen_reason TEXT",
      `CREATE TABLE gas_cash_closings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL,
        store_id INTEGER NOT NULL,
        denominations TEXT,
        wave_counted REAL NOT NULL,
        wave_expected REAL NOT NULL,
        orange_counted REAL NOT NULL,
        orange_expected REAL NOT NULL,
        mtn_counted REAL NOT NULL,
        mtn_expected REAL NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE UNIQUE INDEX idx_gas_cash_closings_session ON gas_cash_closings(session_id)",
    ],
  },
  // Lavage auto : contrôles d'argent (heures de début et de fin, motif d'annulation).
  {
    id: 84,
    statements: [
      "ALTER TABLE wash_tickets ADD COLUMN started_at TEXT",
      "ALTER TABLE wash_tickets ADD COLUMN done_at TEXT",
      "ALTER TABLE wash_tickets ADD COLUMN cancel_reason TEXT",
      "ALTER TABLE wash_tickets ADD COLUMN cancelled_by INTEGER",
      "UPDATE wash_tickets SET started_at = COALESCE(closed_at, created_at) WHERE status IN ('washing', 'done', 'paid')",
      "UPDATE wash_tickets SET done_at = COALESCE(closed_at, created_at) WHERE status IN ('done', 'paid')",
    ],
  },
  {
    // Couture / tailleur.
    id: 85,
    statements: [
      `CREATE TABLE couture_measurements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        person TEXT NOT NULL DEFAULT '',
        values_json TEXT NOT NULL,
        notes TEXT,
        updated_by INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (customer_id, person)
      )`,
      `CREATE TABLE couture_tailors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        name TEXT NOT NULL,
        phone TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE couture_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        number TEXT NOT NULL UNIQUE,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        customer_id INTEGER NOT NULL,
        customer_name TEXT NOT NULL,
        customer_phone TEXT,
        promised_date TEXT NOT NULL,
        notes TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        deposit REAL NOT NULL DEFAULT 0,
        deposit_outcome TEXT,
        sale_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT
      )`,
      `CREATE TABLE couture_order_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES couture_orders(id),
        kind TEXT NOT NULL,
        variant_id INTEGER REFERENCES product_variants(id),
        label TEXT NOT NULL,
        quantity REAL NOT NULL,
        unit_price REAL NOT NULL,
        person TEXT,
        measurements TEXT,
        customer_fabric TEXT,
        model_image TEXT,
        tailor_id INTEGER REFERENCES couture_tailors(id),
        piece_rate REAL NOT NULL DEFAULT 0,
        stage TEXT
      )`,
      `CREATE TABLE couture_tailor_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        tailor_id INTEGER NOT NULL REFERENCES couture_tailors(id),
        order_id INTEGER NOT NULL,
        item_id INTEGER NOT NULL,
        label TEXT NOT NULL,
        amount REAL NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE couture_tailor_payouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        tailor_id INTEGER NOT NULL REFERENCES couture_tailors(id),
        amount REAL NOT NULL,
        method TEXT NOT NULL,
        expense_id INTEGER NOT NULL,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancelled_by INTEGER REFERENCES users(id),
        cancel_reason TEXT
      )`,
      "CREATE INDEX idx_couture_orders_store ON couture_orders(store_id, status)",
      "CREATE INDEX idx_couture_items_order ON couture_order_items(order_id)",
      "CREATE INDEX idx_couture_entries_tailor ON couture_tailor_entries(tailor_id)",
      "ALTER TABLE business_settings ADD COLUMN couture_labor_variant_id INTEGER",
    ],
  },
  {
    // Couture : rendez-vous d'essayage et suivi des commandes prêtes non retirées.
    id: 86,
    statements: [
      "ALTER TABLE couture_orders ADD COLUMN fitting_date TEXT",
      "ALTER TABLE couture_orders ADD COLUMN ready_at TEXT",
      "ALTER TABLE couture_orders ADD COLUMN reminded_at TEXT",
    ],
  },
  {
    // Gaz : annulation d'une dépense par contre-passation (rien n'est supprimé).
    id: 87,
    statements: [
      "ALTER TABLE expenses ADD COLUMN cancelled_at TEXT",
      "ALTER TABLE expenses ADD COLUMN cancelled_by INTEGER",
      "ALTER TABLE expenses ADD COLUMN cancel_reason TEXT",
      "ALTER TABLE expenses ADD COLUMN reverses_expense_id INTEGER",
    ],
  },
  {
    // Grossiste : anciennes dettes encaissées pendant une tournée.
    id: 88,
    statements: [
      `CREATE TABLE grossiste_tour_repayments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tour_id INTEGER NOT NULL,
        repayment_id INTEGER NOT NULL UNIQUE,
        driver_cash REAL NOT NULL DEFAULT 0,
        settlement_id INTEGER
      )`,
      "CREATE INDEX idx_grossiste_tour_repayments_tour ON grossiste_tour_repayments(tour_id)",
    ],
  },
  {
    // Points des tickets de service : enregistrés comme ceux d'une vente de même numéro (raison 'purchase'). Ils prennent
    // la raison 'service_order' ; les points repris à tort en remboursant la vente de même numéro sont rendus.
    id: 89,
    statements: [
      // Écrits dans la même transaction que le journal « ticket créé » : l'heure les désigne, même rejoués par le Maître.
      // Une vente de même numéro faite au même moment : le montant départage (points ≈ total du ticket × taux).
      `UPDATE loyalty_transactions SET reason = 'service_order' WHERE id IN (
        SELECT (SELECT lt.id FROM loyalty_transactions lt
                WHERE lt.reason = 'purchase' AND lt.reference_id = a.entity_id
                  AND ABS(strftime('%s', lt.created_at) - strftime('%s', a.created_at)) <= 5
                ORDER BY (lt.customer_id = o.customer_id) DESC,
                  ABS(lt.points_delta - o.total * COALESCE((SELECT loyalty_points_ratio FROM business_settings WHERE id = 1), 0)),
                  ABS(strftime('%s', lt.created_at) - strftime('%s', a.created_at)), lt.id LIMIT 1)
        FROM audit_log a JOIN service_orders o ON o.id = a.entity_id WHERE a.action = 'create_service_order')`,
      // Sans ligne de journal : un ticket de ce client porte ce numéro et aucune de ses ventes.
      `UPDATE loyalty_transactions SET reason = 'service_order'
        WHERE reason = 'purchase'
          AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.id = loyalty_transactions.reference_id AND s.customer_id = loyalty_transactions.customer_id)
          AND EXISTS (SELECT 1 FROM service_orders o WHERE o.id = loyalty_transactions.reference_id AND o.customer_id = loyalty_transactions.customer_id)`,
      // Trop repris = repris − (points de la vente × part remboursée).
      `CREATE TABLE __loyalty_fix AS
        SELECT lt.customer_id AS customer_id, lt.reference_id AS sale_id, ROUND(
          -SUM(CASE WHEN lt.reason = 'refund_reversal' THEN lt.points_delta ELSE 0 END)
          - SUM(CASE WHEN lt.reason = 'purchase' THEN lt.points_delta ELSE 0 END)
            * MIN(1.0, (SELECT COALESCE(SUM(r.total), 0) FROM refunds r WHERE r.sale_id = lt.reference_id)
                       / (SELECT s.total FROM sales s WHERE s.id = lt.reference_id)), 2) AS points
        FROM loyalty_transactions lt
        WHERE EXISTS (SELECT 1 FROM loyalty_transactions t WHERE t.reason = 'service_order' AND t.customer_id = lt.customer_id AND t.reference_id = lt.reference_id)
          AND EXISTS (SELECT 1 FROM loyalty_transactions v WHERE v.reason = 'refund_reversal' AND v.customer_id = lt.customer_id AND v.reference_id = lt.reference_id)
          AND EXISTS (SELECT 1 FROM sales s WHERE s.id = lt.reference_id AND s.customer_id = lt.customer_id AND s.total > 0)
        GROUP BY lt.customer_id, lt.reference_id`,
      "DELETE FROM __loyalty_fix WHERE points IS NULL OR points <= 0.01",
      // Ligne positive 'refund_reversal' : le prochain remboursement de la vente repart du bon « déjà repris ».
      `INSERT INTO loyalty_transactions (sync_id, customer_id, points_delta, reason, reference_id)
        SELECT lower(hex(randomblob(16))), customer_id, points, 'refund_reversal', sale_id FROM __loyalty_fix`,
      // Solde : on rend le trop repris sans dépasser ce que donne le grand livre (la reprise avait pu être bornée à 0).
      `UPDATE customers SET
          loyalty_points = MAX(loyalty_points, MIN(
            loyalty_points + (SELECT SUM(points) FROM __loyalty_fix f WHERE f.customer_id = customers.id),
            (SELECT COALESCE(SUM(points_delta), 0) FROM loyalty_transactions l WHERE l.customer_id = customers.id))),
          lifetime_loyalty_points = lifetime_loyalty_points + (SELECT SUM(points) FROM __loyalty_fix f WHERE f.customer_id = customers.id)
        WHERE id IN (SELECT customer_id FROM __loyalty_fix)`,
      "DROP TABLE __loyalty_fix",
      // Tickets déjà annulés : leurs points n'avaient pas été repris.
      `CREATE TABLE __loyalty_cancel AS
        SELECT lt.customer_id AS customer_id, lt.reference_id AS order_id, SUM(lt.points_delta) AS points
        FROM loyalty_transactions lt JOIN service_orders o ON o.id = lt.reference_id
        WHERE lt.reason = 'service_order' AND o.cancelled_at IS NOT NULL
        GROUP BY lt.customer_id, lt.reference_id`,
      `INSERT INTO loyalty_transactions (sync_id, customer_id, points_delta, reason, reference_id)
        SELECT lower(hex(randomblob(16))), customer_id, -points, 'service_order_cancel', order_id FROM __loyalty_cancel`,
      `UPDATE customers SET
          loyalty_points = MAX(0, loyalty_points - (SELECT SUM(points) FROM __loyalty_cancel c WHERE c.customer_id = customers.id)),
          lifetime_loyalty_points = MAX(0, lifetime_loyalty_points - (SELECT SUM(points) FROM __loyalty_cancel c WHERE c.customer_id = customers.id))
        WHERE id IN (SELECT customer_id FROM __loyalty_cancel)`,
      "DROP TABLE __loyalty_cancel",
    ],
  },
  {
    // Restaurant : serveur de la commande, plats signalés indisponibles.
    id: 92,
    statements: [
      "ALTER TABLE restaurant_orders ADD COLUMN server_id INTEGER",
      `CREATE TABLE restaurant_unavailable (
        store_id INTEGER NOT NULL,
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        marked_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (store_id, variant_id)
      )`,
    ],
  },
  {
    // Restaurant : menus (fiches composées de plats et de boissons).
    id: 93,
    statements: [
      `CREATE TABLE restaurant_menus (
        variant_id INTEGER PRIMARY KEY REFERENCES product_variants(id)
      )`,
    ],
  },
  {
    // Restaurant : accompagnements proposés avec un plat.
    id: 94,
    statements: [
      `CREATE TABLE restaurant_dish_options (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dish_variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        option_variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        UNIQUE (dish_variant_id, option_variant_id)
      )`,
    ],
  },
  {
    // Boulangerie : annulation d'une fournée faite, motif d'annulation d'une commande.
    id: 95,
    statements: [
      "ALTER TABLE bakery_productions ADD COLUMN cancelled_at TEXT",
      "ALTER TABLE bakery_productions ADD COLUMN cancelled_by INTEGER",
      "ALTER TABLE bakery_productions ADD COLUMN cancel_reason TEXT",
      "ALTER TABLE bakery_orders ADD COLUMN cancel_reason TEXT",
    ],
  },
  {
    // Boulangerie : ce que consomme une commande spéciale.
    id: 96,
    statements: [
      `CREATE TABLE bakery_order_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL,
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        quantity REAL NOT NULL
      )`,
      "CREATE INDEX idx_bakery_order_items_order ON bakery_order_items(order_id)",
    ],
  },
  {
    // Boulangerie : revendeurs et dépôts de pain.
    id: 97,
    statements: [
      `CREATE TABLE bakery_resellers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id),
        discount_percent REAL NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE bakery_reseller_prices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reseller_id INTEGER NOT NULL,
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        price REAL NOT NULL
      )`,
      "CREATE UNIQUE INDEX idx_bakery_reseller_prices ON bakery_reseller_prices(reseller_id, variant_id)",
    ],
  },
  {
    // Gaz : comptes mobiles (Wave, Orange Money, MTN) avec un solde. Le compte de chaque paiement mobile, le solde
    // constaté par une personne (point de départ) et les passages entre un compte mobile et le tiroir.
    id: 98,
    statements: [
      `CREATE TABLE gas_mobile_channels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        source_id INTEGER NOT NULL,
        operator TEXT NOT NULL,
        reference TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(source, source_id)
      )`,
      `CREATE TABLE gas_mobile_balances (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        operator TEXT NOT NULL,
        amount REAL NOT NULL,
        computed REAL NOT NULL,
        after_payment_id INTEGER NOT NULL,
        after_repayment_id INTEGER NOT NULL,
        after_debt_payment_id INTEGER NOT NULL,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE gas_mobile_transfers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        operator TEXT NOT NULL,
        kind TEXT NOT NULL,
        amount REAL NOT NULL,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancel_reason TEXT,
        cancelled_by INTEGER
      )`,
    ],
  },
  {
    // Gaz : couleur de reconnaissance d'une marque, sur les tuiles de vente.
    id: 99,
    statements: [`ALTER TABLE gas_profiles ADD COLUMN color TEXT`],
  },
  {
    // Gaz, clients : prix de gros par modèle, prix négociés, relances avec date promise.
    id: 100,
    statements: [
      `ALTER TABLE gas_profiles ADD COLUMN wholesale_price REAL NOT NULL DEFAULT 0`,
      `ALTER TABLE gas_profiles ADD COLUMN wholesale_min_qty INTEGER NOT NULL DEFAULT 0`,
      `CREATE TABLE gas_customer_prices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        product_id INTEGER NOT NULL,
        price REAL NOT NULL,
        updated_by INTEGER,
        UNIQUE(customer_id, product_id)
      )`,
      `CREATE TABLE gas_customer_reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        channel TEXT NOT NULL,
        promised_date TEXT,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_gas_customer_reminders_customer ON gas_customer_reminders(customer_id)",
    ],
  },
  {
    // Pharmacie : produit qui n'est pas un médicament, produits inscrits au registre des stupéfiants, validité des
    // ordonnances et quantité totale prescrite (tout est saisi par le pharmacien, rien n'est prédéfini).
    id: 101,
    statements: [
      "ALTER TABLE products ADD COLUMN not_medicine INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE products ADD COLUMN is_controlled INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE products ADD COLUMN controlled_since TEXT",
      "ALTER TABLE sale_items ADD COLUMN prescribed_quantity REAL",
      "ALTER TABLE business_settings ADD COLUMN pharmacy_prescription_validity_days INTEGER NOT NULL DEFAULT 0",
    ],
  },
  {
    // Supermarché : offres par quantité (« 3 pour 2 », « N pour un prix ») et trace sur la ligne vendue.
    id: 104,
    statements: [
      `CREATE TABLE supermarket_offers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        variant_id INTEGER NOT NULL UNIQUE REFERENCES product_variants(id),
        group_quantity INTEGER NOT NULL,
        pay_quantity INTEGER,
        group_price REAL,
        start_date TEXT,
        end_date TEXT
      )`,
      "ALTER TABLE sale_items ADD COLUMN offer_quantity REAL",
      "ALTER TABLE sale_items ADD COLUMN offer_price REAL",
    ],
  },
  {
    // Boucherie : abattage d'un animal sur pied (mêmes tables que la découpe).
    id: 105,
    statements: [
      "ALTER TABLE butcher_cuttings ADD COLUMN kind TEXT NOT NULL DEFAULT 'cutting'",
      "ALTER TABLE butcher_cuttings ADD COLUMN live_weight REAL",
    ],
  },
  {
    // Grossiste : ce qu'un livreur doit après une remise incomplète. Les manques déjà constatés sont repris, avec la
    // ligne de trésorerie qui retire de la caisse l'argent qui n'y est jamais entré.
    id: 107,
    statements: [
      `CREATE TABLE grossiste_driver_debts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        driver_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        amount REAL NOT NULL,
        method TEXT,
        settlement_id INTEGER,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancelled_by INTEGER,
        cancel_reason TEXT
      )`,
      "CREATE INDEX idx_grossiste_driver_debts_driver ON grossiste_driver_debts(store_id, driver_id)",
      `INSERT INTO grossiste_driver_debts (store_id, driver_id, kind, amount, settlement_id, created_by, created_at)
        SELECT store_id, driver_id, 'shortfall', ROUND(-difference, 2), id, created_by, created_at
        FROM grossiste_settlements WHERE difference < -0.005`,
      `INSERT INTO payments (sync_id, reference_type, reference_id, method, amount, received_by, store_id, created_at)
        SELECT lower(hex(randomblob(16))), 'grossiste_driver_shortfall', id, 'cash', amount, created_by, store_id, created_at
        FROM grossiste_driver_debts`,
    ],
  },
  {
    id: 110,
    statements: [
      "ALTER TABLE garage_orders ADD COLUMN started_at TEXT",
      "ALTER TABLE garage_orders ADD COLUMN cancel_reason TEXT",
      // Un ordre déjà en cours ou terminé a commencé : ses retraits de lignes demandent aussi un responsable.
      "UPDATE garage_orders SET started_at = created_at WHERE status IN ('in_progress', 'done')",
    ],
  },
  { id: 111, statements: ["ALTER TABLE garage_orders ADD COLUMN mechanic_id INTEGER"] },
  {
    id: 112,
    statements: [
      "ALTER TABLE garage_orders ADD COLUMN warranty_months INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE garage_orders ADD COLUMN warranty_km INTEGER",
      "ALTER TABLE garage_orders ADD COLUMN warranty_until TEXT",
      "ALTER TABLE garage_vehicles ADD COLUMN next_service_date TEXT",
      "ALTER TABLE garage_vehicles ADD COLUMN next_service_note TEXT",
      "ALTER TABLE garage_vehicles ADD COLUMN reminded_at TEXT",
    ],
  },
  {
    // Téléphonie : atelier (motif d'annulation, relances, garantie de la réparation).
    id: 113,
    statements: [
      "ALTER TABLE telephonie_repairs ADD COLUMN cancel_reason TEXT",
      "ALTER TABLE telephonie_repairs ADD COLUMN ready_at TEXT",
      "ALTER TABLE telephonie_repairs ADD COLUMN reminded_at TEXT",
      "ALTER TABLE telephonie_repairs ADD COLUMN warranty_days INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE telephonie_repairs ADD COLUMN warranty_end TEXT",
      "ALTER TABLE telephonie_repairs ADD COLUMN warranty_of_id INTEGER",
      "ALTER TABLE telephonie_repairs ADD COLUMN technician_id INTEGER",
      "UPDATE telephonie_repairs SET ready_at = CURRENT_TIMESTAMP WHERE status = 'ready'",
    ],
  },
  {
    // Téléphonie : rachat et reprise d'appareils d'occasion.
    id: 114,
    statements: [
      `CREATE TABLE telephonie_buybacks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        number TEXT NOT NULL UNIQUE,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        serial TEXT NOT NULL,
        serial2 TEXT,
        seller_name TEXT NOT NULL,
        seller_phone TEXT,
        seller_id_type TEXT,
        seller_id_number TEXT NOT NULL,
        condition_notes TEXT,
        price REAL NOT NULL,
        method TEXT NOT NULL,
        purchase_id INTEGER NOT NULL,
        sale_id INTEGER,
        closed_at TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_telephonie_buybacks_store ON telephonie_buybacks(store_id, created_at)",
      "ALTER TABLE telephonie_unit_sales ADD COLUMN bought_back_at TEXT",
      "ALTER TABLE telephonie_unit_sales ADD COLUMN variant_id INTEGER",
      "ALTER TABLE business_settings ADD COLUMN telephonie_buyback_supplier_id INTEGER",
    ],
  },
  {
    // Téléphonie : techniciens et commissions.
    id: 115,
    statements: [
      `CREATE TABLE telephonie_technicians (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        name TEXT NOT NULL,
        phone TEXT,
        commission_percent REAL NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE telephonie_commission_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        technician_id INTEGER NOT NULL,
        repair_id INTEGER NOT NULL,
        sale_id INTEGER NOT NULL,
        refund_id INTEGER,
        base_amount REAL NOT NULL,
        commission REAL NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE telephonie_commission_payouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL,
        technician_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        method TEXT NOT NULL,
        expense_id INTEGER NOT NULL,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancelled_by INTEGER,
        cancel_reason TEXT
      )`,
      "CREATE INDEX idx_telephonie_commission_entries ON telephonie_commission_entries(technician_id)",
    ],
  },
  {
    // Location : frais de livraison et d'installation (compris dans le total), pièce d'identité du client (facultative,
    // imprimée sur le seul contrat) et articles internes des deux frais.
    id: 116,
    statements: [
      "ALTER TABLE location_bookings ADD COLUMN delivery_fee REAL NOT NULL DEFAULT 0",
      "ALTER TABLE location_bookings ADD COLUMN setup_fee REAL NOT NULL DEFAULT 0",
      "ALTER TABLE location_bookings ADD COLUMN id_document TEXT",
      "ALTER TABLE business_settings ADD COLUMN location_delivery_variant_id INTEGER",
      "ALTER TABLE business_settings ADD COLUMN location_setup_variant_id INTEGER",
    ],
  },
  {
    // Location : matériel abîmé mais réparable, gardé au stock (indisponible) jusqu'à « réparé » ou « irréparable ».
    id: 117,
    statements: [
      "ALTER TABLE location_returns ADD COLUMN repair REAL NOT NULL DEFAULT 0",
      "ALTER TABLE location_returns ADD COLUMN repair_fee REAL NOT NULL DEFAULT 0",
      `CREATE TABLE location_repair_outcomes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        return_id INTEGER NOT NULL,
        repaired REAL NOT NULL DEFAULT 0,
        scrapped REAL NOT NULL DEFAULT 0,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_location_repair_outcomes_return ON location_repair_outcomes(return_id)",
    ],
  },
  {
    // Mobile Money : identité du client, crédit téléphonique et forfaits (au coût), alerte de caisse basse.
    id: 119,
    statements: [
      "ALTER TABLE mobile_money_operators ADD COLUMN kind TEXT NOT NULL DEFAULT 'money'",
      "ALTER TABLE mobile_money_operations ADD COLUMN value_delta REAL NOT NULL DEFAULT 0",
      "UPDATE mobile_money_operations SET value_delta = float_delta",
      "ALTER TABLE mobile_money_operations ADD COLUMN customer_name TEXT",
      "ALTER TABLE mobile_money_operations ADD COLUMN id_document TEXT",
      "ALTER TABLE business_settings ADD COLUMN mobile_money_require_identity INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN mobile_money_low_cash_threshold REAL NOT NULL DEFAULT 0",
    ],
  },
  {
    // Dépôt-vente fournisseur : la marchandise confiée et ses articles.
    id: 122,
    statements: [
      `CREATE TABLE consignment_deposits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_id INTEGER NOT NULL,
        store_id INTEGER NOT NULL,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE consignment_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        deposit_id INTEGER NOT NULL,
        variant_id INTEGER NOT NULL,
        quantity REAL NOT NULL,
        unit_cost REAL NOT NULL
      )`,
      "CREATE INDEX idx_consignment_lines_deposit ON consignment_lines(deposit_id)",
    ],
  },
  {
    // Invendus rendus au déposant.
    id: 123,
    statements: [
      `CREATE TABLE consignment_returns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        line_id INTEGER NOT NULL,
        quantity REAL NOT NULL,
        note TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_consignment_returns_line ON consignment_returns(line_id)",
    ],
  },
  {
    // Règlements des déposants.
    id: 124,
    statements: [
      `CREATE TABLE consignment_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_id INTEGER NOT NULL,
        store_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        method TEXT NOT NULL,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_by INTEGER,
        cancelled_at TEXT,
        cancel_reason TEXT
      )`,
    ],
  },
  // 89 à 124 : réservés à d'autres branches.
  {
    // Volailles : plusieurs calibres d'œufs par bande ; un ramassage = une saisie par calibre, liées par `group_id`.
    id: 125,
    statements: [
      `CREATE TABLE poultry_egg_products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        flock_id INTEGER NOT NULL,
        variant_id INTEGER NOT NULL,
        UNIQUE (flock_id, variant_id)
      )`,
      "ALTER TABLE poultry_operations ADD COLUMN group_id INTEGER",
    ],
  },
  {
    // Volailles : calendrier de vaccination et de soins, saisi par l'éleveur.
    id: 126,
    statements: [
      `CREATE TABLE poultry_schedule (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        flock_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        due_day TEXT NOT NULL,
        note TEXT,
        done_day TEXT,
        done_by INTEGER,
        cancelled_at TEXT,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_poultry_schedule_flock ON poultry_schedule(flock_id)",
    ],
  },
  {
    // Volailles : poids en kg (aliment, pesées, sorties) pour l'indice de consommation.
    id: 127,
    statements: [
      "ALTER TABLE poultry_operations ADD COLUMN weight_kg REAL",
      `UPDATE poultry_operations SET weight_kg = quantity WHERE type IN ('feed', 'birds') AND variant_id IN (
        SELECT v.id FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.unit = 'kg')`,
    ],
  },
  {
    // Boissons : prix d'une bouteille fraîche (le prix du produit reste le prix ambiant).
    id: 128,
    statements: ["ALTER TABLE boisson_profiles ADD COLUMN cold_price REAL NOT NULL DEFAULT 0"],
  },
  {
    // Buvette : additions par table et ardoises.
    id: 129,
    statements: [
      `CREATE TABLE boisson_tabs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        customer_id INTEGER REFERENCES customers(id),
        status TEXT NOT NULL DEFAULT 'open',
        sale_id INTEGER,
        cancel_reason TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT
      )`,
      `CREATE TABLE boisson_tab_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tab_id INTEGER NOT NULL REFERENCES boisson_tabs(id),
        variant_id INTEGER NOT NULL,
        quantity INTEGER NOT NULL,
        cold INTEGER NOT NULL DEFAULT 0,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT,
        cancelled_by INTEGER REFERENCES users(id),
        cancel_reason TEXT
      )`,
      "CREATE INDEX idx_boisson_tabs_store ON boisson_tabs(store_id, status)",
      "CREATE INDEX idx_boisson_tab_lines_tab ON boisson_tab_lines(tab_id)",
    ],
  },
  {
    // Habillement : avoirs (bons d'achat) et leurs utilisations. 89 à 130 : réservés à d'autres branches.
    id: 131,
    statements: [
      `CREATE TABLE clothing_vouchers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        number TEXT NOT NULL UNIQUE,
        store_id INTEGER NOT NULL,
        customer_id INTEGER,
        refund_id INTEGER NOT NULL,
        sale_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        from_voucher REAL NOT NULL DEFAULT 0,
        created_by INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_clothing_vouchers_sale ON clothing_vouchers(sale_id)",
      `CREATE TABLE clothing_voucher_uses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        voucher_id INTEGER NOT NULL,
        sale_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      "CREATE INDEX idx_clothing_voucher_uses_voucher ON clothing_voucher_uses(voucher_id)",
      "CREATE INDEX idx_clothing_voucher_uses_sale ON clothing_voucher_uses(sale_id)",
    ],
  },
  {
    // Habillement : délai d'échange / de retour en jours (0 = pas de limite).
    id: 132,
    statements: ["ALTER TABLE business_settings ADD COLUMN exchange_delay_days INTEGER NOT NULL DEFAULT 0"],
  },
  {
    // Salon et lavage : produits consommés par prestation.
    id: 134,
    statements: [
      `CREATE TABLE salon_service_products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        service_variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        product_variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        quantity REAL NOT NULL,
        UNIQUE(service_variant_id, product_variant_id)
      )`,
    ],
  },
  {
    // Salon : rappel de rendez-vous préparé.
    id: 135,
    statements: ["ALTER TABLE salon_appointments ADD COLUMN reminded_at TEXT"],
  },
  {
    // Lavage : plusieurs laveurs par véhicule. `share` en pourcentage, NULL = parts égales.
    id: 137,
    statements: [
      `CREATE TABLE wash_ticket_washers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id INTEGER NOT NULL REFERENCES wash_tickets(id),
        staff_id INTEGER NOT NULL REFERENCES salon_staff(id),
        share REAL,
        UNIQUE(ticket_id, staff_id)
      )`,
      "INSERT INTO wash_ticket_washers (ticket_id, staff_id) SELECT id, staff_id FROM wash_tickets WHERE staff_id IS NOT NULL",
    ],
  },
  {
    // Lavage : tarifs par gabarit (une variante de la prestation par gabarit).
    id: 138,
    statements: [
      `CREATE TABLE wash_sizes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        is_active INTEGER NOT NULL DEFAULT 1
      )`,
      `CREATE TABLE wash_size_prices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        service_variant_id INTEGER NOT NULL REFERENCES product_variants(id),
        size_id INTEGER NOT NULL REFERENCES wash_sizes(id),
        variant_id INTEGER NOT NULL UNIQUE REFERENCES product_variants(id),
        UNIQUE(service_variant_id, size_id)
      )`,
      "ALTER TABLE wash_tickets ADD COLUMN size_id INTEGER REFERENCES wash_sizes(id)",
    ],
  },
  {
    // Lavage : Nᵉ lavage offert (0 = pas de programme).
    id: 139,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN wash_free_every INTEGER NOT NULL DEFAULT 0",
      // Dernière vente avant l'activation : les lavages plus anciens n'ouvrent pas de droit.
      "ALTER TABLE business_settings ADD COLUMN wash_free_after_sale_id INTEGER",
      "ALTER TABLE wash_tickets ADD COLUMN free_amount REAL",
    ],
  },
  {
    // Gaz, livraisons : acompte à la commande. Numéro au-delà de ceux des branches des autres métiers.
    id: 140,
    statements: [
      `ALTER TABLE gas_deliveries ADD COLUMN advance REAL NOT NULL DEFAULT 0`,
      `ALTER TABLE gas_deliveries ADD COLUMN advance_method TEXT`,
    ],
  },
  {
    // Gaz, pilotage : prix officiel, objectifs et commissions des vendeurs, dettes saisies à la main.
    id: 141,
    statements: [
      `ALTER TABLE gas_profiles ADD COLUMN official_price REAL NOT NULL DEFAULT 0`,
      `CREATE TABLE gas_seller_targets (user_id INTEGER PRIMARY KEY, monthly_target REAL NOT NULL DEFAULT 0, rate REAL NOT NULL DEFAULT 0)`,
      `CREATE TABLE gas_seller_payouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, store_id INTEGER NOT NULL, user_id INTEGER NOT NULL, period TEXT NOT NULL,
        amount REAL NOT NULL, method TEXT NOT NULL, expense_id INTEGER NOT NULL, created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, cancelled_at TEXT, cancel_reason TEXT, cancelled_by INTEGER
      )`,
      `CREATE TABLE gas_manual_debts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, store_id INTEGER NOT NULL, party TEXT NOT NULL, motive TEXT NOT NULL,
        category TEXT NOT NULL, amount REAL NOT NULL, due_date TEXT, created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, cancelled_at TEXT, cancel_reason TEXT
      )`,
      `CREATE TABLE gas_manual_debt_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT, debt_id INTEGER NOT NULL, amount REAL NOT NULL, method TEXT NOT NULL,
        expense_id INTEGER NOT NULL, created_by INTEGER, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cancelled_at TEXT, cancel_reason TEXT
      )`,
    ],
  },
  {
    // Couture : livraisons partielles (une vente par livraison) et tissu coupé.
    id: 142,
    statements: [
      "ALTER TABLE couture_orders ADD COLUMN deposit_applied REAL NOT NULL DEFAULT 0",
      "ALTER TABLE couture_order_items ADD COLUMN delivered_quantity REAL NOT NULL DEFAULT 0",
      "ALTER TABLE couture_order_items ADD COLUMN cut_at TEXT",
      `CREATE TABLE couture_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES couture_orders(id),
        sale_id INTEGER NOT NULL UNIQUE,
        deposit_applied REAL NOT NULL DEFAULT 0,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE couture_delivery_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id INTEGER NOT NULL REFERENCES couture_deliveries(id),
        item_id INTEGER NOT NULL,
        quantity REAL NOT NULL
      )`,
      "CREATE INDEX idx_couture_deliveries_order ON couture_deliveries(order_id)",
      "CREATE INDEX idx_couture_delivery_items ON couture_delivery_items(delivery_id)",
      // Les commandes déjà vendues (livrées, ou acompte conservé) deviennent une livraison unique.
      `INSERT INTO couture_deliveries (order_id, sale_id, deposit_applied, created_by, created_at)
        SELECT id, sale_id, deposit, closed_by, COALESCE(closed_at, created_at) FROM couture_orders WHERE sale_id IS NOT NULL`,
      `INSERT INTO couture_delivery_items (delivery_id, item_id, quantity)
        SELECT d.id, i.id, i.quantity FROM couture_deliveries d
        JOIN couture_orders o ON o.id = d.order_id AND o.status = 'delivered'
        JOIN couture_order_items i ON i.order_id = o.id`,
      "UPDATE couture_orders SET deposit_applied = deposit WHERE sale_id IS NOT NULL",
      "UPDATE couture_order_items SET delivered_quantity = quantity WHERE order_id IN (SELECT id FROM couture_orders WHERE status = 'delivered')",
      "UPDATE couture_order_items SET cut_at = CURRENT_TIMESTAMP WHERE kind = 'garment' AND stage <> 'to_cut'",
    ],
  },
  {
    // Auberge : heure de départ, supplément de départ tardif et taxe de séjour (0 = aucune).
    id: 143,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN auberge_checkout_time TEXT",
      "ALTER TABLE business_settings ADD COLUMN auberge_late_fee REAL NOT NULL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN auberge_tourist_tax REAL NOT NULL DEFAULT 0",
      "ALTER TABLE business_settings ADD COLUMN auberge_late_variant_id INTEGER",
      "ALTER TABLE business_settings ADD COLUMN auberge_tax_variant_id INTEGER",
      "ALTER TABLE auberge_stays ADD COLUMN tourist_tax REAL NOT NULL DEFAULT 0",
      "ALTER TABLE auberge_stays ADD COLUMN late_fee REAL NOT NULL DEFAULT 0",
    ],
  },
  {
    // Auberge : réservations à l'avance (nuitées), avec avance.
    id: 144,
    statements: [
      `CREATE TABLE auberge_bookings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        number TEXT NOT NULL UNIQUE,
        store_id INTEGER NOT NULL REFERENCES stores(id),
        room_id INTEGER NOT NULL REFERENCES auberge_rooms(id),
        arrival_day TEXT NOT NULL,
        nights INTEGER NOT NULL,
        guest_name TEXT NOT NULL,
        guest_phone TEXT,
        guest_id_number TEXT,
        guests INTEGER NOT NULL DEFAULT 1,
        unit_price REAL NOT NULL,
        tourist_tax REAL NOT NULL DEFAULT 0,
        deposit REAL NOT NULL DEFAULT 0,
        deposit_outcome TEXT,
        status TEXT NOT NULL DEFAULT 'booked',
        note TEXT,
        stay_id INTEGER REFERENCES auberge_stays(id),
        sale_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT
      )`,
      "CREATE INDEX idx_auberge_bookings_room ON auberge_bookings(room_id, status)",
    ],
  },
  {
    // Couture : avances aux tailleurs, retenues sur leur paie à la pièce.
    id: 145,
    statements: ["ALTER TABLE couture_tailor_payouts ADD COLUMN kind TEXT NOT NULL DEFAULT 'wage'"],
  },
  // 89 à 145 : réservés à d'autres branches.
  {
    // Matériaux : frais de camion facturés à un passage (une vente à part, liée à l'enlèvement).
    id: 146,
    statements: [
      "ALTER TABLE materiaux_pickups ADD COLUMN delivery_fee REAL NOT NULL DEFAULT 0",
      "ALTER TABLE materiaux_pickups ADD COLUMN delivery_sale_id INTEGER",
      "ALTER TABLE business_settings ADD COLUMN materiaux_delivery_variant_id INTEGER",
    ],
  },
  {
    // Matériaux : commandes clients avant arrivage, avec avance.
    id: 147,
    statements: [
      "ALTER TABLE business_settings ADD COLUMN materiaux_deposit_variant_id INTEGER",
      `CREATE TABLE materiaux_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        number TEXT NOT NULL,
        store_id INTEGER NOT NULL,
        customer_id INTEGER NOT NULL,
        customer_name TEXT NOT NULL,
        customer_phone TEXT,
        expected_date TEXT,
        note TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        total REAL NOT NULL,
        deposit REAL NOT NULL DEFAULT 0,
        deposit_method TEXT,
        deposit_outcome TEXT,
        sale_id INTEGER,
        created_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_by INTEGER,
        closed_at TEXT
      )`,
      "CREATE INDEX idx_materiaux_orders_status ON materiaux_orders(store_id, status)",
      `CREATE TABLE materiaux_order_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL,
        variant_id INTEGER NOT NULL,
        quantity REAL NOT NULL,
        unit_price REAL NOT NULL
      )`,
      "CREATE INDEX idx_materiaux_order_lines_order ON materiaux_order_lines(order_id)",
    ],
  },
];

async function runMigrations(): Promise<void> {
  const appliedResponse = await callWorker("exec", { sql: "SELECT id FROM __migrations" });
  const applied = new Set((appliedResponse.resultRows ?? []).map((row) => Number(row[0])));

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue;

    await callWorker("exec", { sql: "BEGIN IMMEDIATE" });
    try {
      for (const statement of migration.statements) {
        await callWorker("exec", { sql: statement });
      }
      await callWorker("exec", { sql: "INSERT INTO __migrations (id) VALUES (?)", bind: [migration.id] });
      await callWorker("exec", { sql: "COMMIT" });
    } catch (err) {
      try {
        await callWorker("exec", { sql: "ROLLBACK" });
      } catch {
        // Connexion déjà dans un état anormal — l'erreur d'origine prime.
      }
      throw err;
    }
  }
}

export const MIGRATION_SQL: string[] = [
  "ALTER TABLE business_settings ADD COLUMN google_drive_client_id TEXT",
  "ALTER TABLE business_settings ADD COLUMN logo_data_url TEXT",
  "ALTER TABLE business_settings ADD COLUMN address TEXT",
  "ALTER TABLE business_settings ADD COLUMN phone TEXT",
  "ALTER TABLE business_settings ADD COLUMN email TEXT",
  "ALTER TABLE business_settings ADD COLUMN receipt_columns INTEGER NOT NULL DEFAULT 32",
  "ALTER TABLE business_settings ADD COLUMN enable_service_orders INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE business_settings ADD COLUMN print_promised_date_on_ticket INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE customer_credits ADD COLUMN service_order_id INTEGER REFERENCES service_orders(id)",
  "ALTER TABLE business_settings ADD COLUMN maintenance_code_hash TEXT",
  "ALTER TABLE business_settings ADD COLUMN enable_sales INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE business_settings ADD COLUMN enable_products INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE business_settings ADD COLUMN enable_stock INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE business_settings ADD COLUMN enable_suppliers INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE business_settings ADD COLUMN enable_purchases INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE business_settings ADD COLUMN modules_configured INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE users ADD COLUMN username TEXT",
  "ALTER TABLE business_settings ADD COLUMN whatsapp_country_code TEXT",
  "ALTER TABLE users ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE users ADD COLUMN locked_until TEXT",
  "ALTER TABLE business_settings ADD COLUMN auto_lock_minutes INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE business_settings ADD COLUMN tax_enabled INTEGER NOT NULL DEFAULT 0",
  // Multi-boutique : une boutique par défaut existe toujours, même
  // désactivé (voir stores.ts) — créée ici avant les backfills ci-dessous,
  // qui en ont besoin pour rattacher les lignes déjà existantes.
  "INSERT INTO stores (name, is_active) SELECT 'Boutique principale', 1 WHERE NOT EXISTS (SELECT 1 FROM stores)",
  "ALTER TABLE stock_locations ADD COLUMN store_id INTEGER REFERENCES stores(id)",
  "UPDATE stock_locations SET store_id = (SELECT id FROM stores ORDER BY id LIMIT 1) WHERE store_id IS NULL",
  "ALTER TABLE sales ADD COLUMN store_id INTEGER REFERENCES stores(id)",
  "UPDATE sales SET store_id = (SELECT id FROM stores ORDER BY id LIMIT 1) WHERE store_id IS NULL",
  "ALTER TABLE cash_sessions ADD COLUMN store_id INTEGER REFERENCES stores(id)",
  "UPDATE cash_sessions SET store_id = (SELECT id FROM stores ORDER BY id LIMIT 1) WHERE store_id IS NULL",
  "ALTER TABLE payments ADD COLUMN store_id INTEGER REFERENCES stores(id)",
  "ALTER TABLE business_settings ADD COLUMN multi_store_enabled INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE users ADD COLUMN store_id INTEGER REFERENCES stores(id)",
  // Indépendance totale des boutiques : achats, dettes fournisseurs, créances
  // clients, dépenses, devis et tickets de service sont eux aussi rattachés à
  // une boutique — rétro-remplis vers la boutique par défaut pour les lignes
  // déjà existantes, exactement comme stock_locations/sales plus haut.
  "ALTER TABLE purchases ADD COLUMN store_id INTEGER REFERENCES stores(id)",
  "UPDATE purchases SET store_id = (SELECT id FROM stores ORDER BY id LIMIT 1) WHERE store_id IS NULL",
  "ALTER TABLE supplier_debts ADD COLUMN store_id INTEGER REFERENCES stores(id)",
  "UPDATE supplier_debts SET store_id = (SELECT id FROM stores ORDER BY id LIMIT 1) WHERE store_id IS NULL",
  "ALTER TABLE customer_credits ADD COLUMN store_id INTEGER REFERENCES stores(id)",
  "UPDATE customer_credits SET store_id = (SELECT id FROM stores ORDER BY id LIMIT 1) WHERE store_id IS NULL",
  "ALTER TABLE expenses ADD COLUMN store_id INTEGER REFERENCES stores(id)",
  "UPDATE expenses SET store_id = (SELECT id FROM stores ORDER BY id LIMIT 1) WHERE store_id IS NULL",
  "ALTER TABLE quotes ADD COLUMN store_id INTEGER REFERENCES stores(id)",
  "UPDATE quotes SET store_id = (SELECT id FROM stores ORDER BY id LIMIT 1) WHERE store_id IS NULL",
  "ALTER TABLE service_orders ADD COLUMN store_id INTEGER REFERENCES stores(id)",
  "UPDATE service_orders SET store_id = (SELECT id FROM stores ORDER BY id LIMIT 1) WHERE store_id IS NULL",
  // Paliers de fidélité : le cumul à vie est rétro-rempli depuis l'historique
  // des transactions de type "purchase" (jamais "redemption", qui ne doit
  // pas faire redescendre un palier déjà acquis) — précis, pas approximatif.
  "ALTER TABLE customers ADD COLUMN lifetime_loyalty_points REAL NOT NULL DEFAULT 0",
  `UPDATE customers SET lifetime_loyalty_points = COALESCE((SELECT SUM(points_delta) FROM loyalty_transactions WHERE loyalty_transactions.customer_id = customers.id AND reason = 'purchase'), 0) WHERE lifetime_loyalty_points = 0`,
  "ALTER TABLE business_settings ADD COLUMN loyalty_tier_silver_threshold REAL NOT NULL DEFAULT 5000",
  "ALTER TABLE business_settings ADD COLUMN loyalty_tier_gold_threshold REAL NOT NULL DEFAULT 20000",
  "ALTER TABLE business_settings ADD COLUMN loyalty_tier_silver_multiplier REAL NOT NULL DEFAULT 1.25",
  "ALTER TABLE business_settings ADD COLUMN loyalty_tier_gold_multiplier REAL NOT NULL DEFAULT 1.5",
  // Export SYSCOHADA : désactivé par défaut, numéros de compte modifiables
  // (voir le commentaire sur ces colonnes dans schema/settings.ts) puisque le
  // référentiel OHADA est révisé de temps à autre.
  "ALTER TABLE business_settings ADD COLUMN enable_syscohada INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE business_settings ADD COLUMN syscohada_account_clients TEXT NOT NULL DEFAULT '411'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_account_fournisseurs TEXT NOT NULL DEFAULT '401'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_account_tva_ventes TEXT NOT NULL DEFAULT '4431'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_account_tva_services TEXT NOT NULL DEFAULT '4432'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_account_tva_achats TEXT NOT NULL DEFAULT '4452'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_account_banque TEXT NOT NULL DEFAULT '512'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_account_caisse TEXT NOT NULL DEFAULT '571'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_account_mobile_money TEXT NOT NULL DEFAULT '5715'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_account_achats TEXT NOT NULL DEFAULT '601'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_account_ventes TEXT NOT NULL DEFAULT '701'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_account_services TEXT NOT NULL DEFAULT '706'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_default_expense_account_code TEXT NOT NULL DEFAULT '628'",
  "ALTER TABLE business_settings ADD COLUMN syscohada_default_expense_account_label TEXT NOT NULL DEFAULT 'Autres charges externes'",
  "ALTER TABLE business_settings ADD COLUMN low_stock_alert_phone TEXT",
  // Comptes de charge par défaut, un par catégorie suggérée (EXPENSE_CATEGORIES)
  // — idempotent via UNIQUE(category) + OR IGNORE, donc sûr à rejouer à
  // chaque lancement, y compris sur une base déjà migrée.
  `INSERT OR IGNORE INTO syscohada_expense_accounts (category, account_code, account_label) VALUES
    ('Loyer', '613', 'Locations'),
    ('Salaires', '661', 'Rémunérations directes versées au personnel'),
    ('Électricité', '605', 'Autres achats (eau, électricité)'),
    ('Eau', '605', 'Autres achats (eau, électricité)'),
    ('Transport', '611', 'Transports'),
    ('Fournitures', '604', 'Achats stockés de fournitures'),
    ('Entretien', '615', 'Entretien, réparations et maintenance'),
    ('Assurance', '616', 'Primes d''assurance'),
    ('Impôts/Taxes', '641', 'Impôts et taxes directs'),
    ('Autre', '628', 'Autres charges externes')`,
  "ALTER TABLE business_settings ADD COLUMN enable_promotions INTEGER NOT NULL DEFAULT 0",
];

// Sérialise les transactions entre elles : une seule connexion SQLite
// partagée (voir getWorker ci-dessus), donc une transaction imbriquée dans
// une autre échouerait ("cannot start a transaction within a transaction").
// Ce verrou fait la queue plutôt que d'échouer.
let txLock: Promise<void> = Promise.resolve();

// Vraie atomicité malgré `drizzle-orm/sqlite-proxy` (qui n'a pas de support
// de transaction natif) : la connexion SQLite est unique et les messages du
// worker sont traités séquentiellement (voir sahpool-worker.js), donc BEGIN/
// COMMIT/ROLLBACK envoyés directement via callWorker encadrent correctement
// tous les appels drizzle passés dans `fn` — ceux-ci empruntent le même canal.
// `fn` doit englober toute la séquence lecture-validation-écriture d'une
// opération métier (pas seulement les écritures), sinon une deuxième
// opération pourrait s'intercaler entre la validation et l'écriture de la
// première (ex : double-vente de la dernière unité en stock).
export async function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    await callWorker("exec", { sql: "BEGIN IMMEDIATE" });
    try {
      const result = await fn();
      await callWorker("exec", { sql: "COMMIT" });
      return result;
    } catch (err) {
      try {
        await callWorker("exec", { sql: "ROLLBACK" });
      } catch {
        // La connexion est déjà dans un état anormal (ex: worker perdu) —
        // l'erreur d'origine est plus utile au demandeur que celle-ci.
      }
      throw err;
    }
  };

  const scheduled = txLock.then(run, run);
  txLock = scheduled.then(
    () => undefined,
    () => undefined,
  );
  return scheduled;
}

export type Database = SqliteRemoteDatabase<typeof schema>;

export async function createDatabase(_filename = "gestion-boutique.sqlite3"): Promise<Database> {
  await ensureBootstrapped();

  return drizzle(async (sql, params, method) => {
    const response = await callWorker("exec", { sql, bind: params });
    const rows: unknown[][] = response.resultRows ?? [];

    if (method === "get") {
      // Doit rester `undefined` (pas `[]`) quand aucune ligne n'est trouvée,
      // sinon drizzle mappe un tableau vide en objet aux champs undefined
      // au lieu de renvoyer `undefined` pour .get(). Le type `AsyncRemoteCallback`
      // ne l'exprime pas, d'où le cast.
      return { rows: rows[0] as unknown[] };
    }
    return { rows };
  }, { schema });
}

// Exporte le fichier SQLite complet (bytes bruts) depuis OPFS — réutilise le
// même worker singleton que createDatabase().
export async function exportDatabaseFile(
  filename = "gestion-boutique.sqlite3",
): Promise<{ bytes: Uint8Array; filename: string }> {
  await ensureBootstrapped();
  const response = await callWorker("export");
  return { bytes: response.bytes as Uint8Array, filename };
}

// Test de restauration : ouvre `bytes` (un fichier de sauvegarde SQLite en clair) dans une base séparée, en
// mémoire, et renvoie son contrôle d'intégrité et le nombre de lignes des tables essentielles. La vraie base
// n'est jamais touchée.
export async function probeDatabaseFile(bytes: Uint8Array): Promise<{ integrity: string; counts: Record<string, number | null> }> {
  await ensureBootstrapped();
  const response = await callWorker("verify", { bytes });
  return response.probe as { integrity: string; counts: Record<string, number | null> };
}

// Remplace intégralement le contenu de la base OPFS par les octets fournis
// (ex : restauration d'une sauvegarde). Le worker ferme sa connexion interne
// avant d'écrire — après l'appel, il faut recharger la page pour repartir
// d'une connexion propre (createDatabase() rouvrirait sinon un état déjà
// périmé côté drizzle-orm).
export async function importDatabaseFile(bytes: Uint8Array): Promise<void> {
  await ensureBootstrapped();
  await callWorker("import", { bytes });
}

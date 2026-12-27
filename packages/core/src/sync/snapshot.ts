import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { eq, getTableName, inArray, is, sql } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { REMOTE_PIN_HASH } from "../auth/pin";
import { DEVICE_LOCAL_SETTINGS } from "../domain/relayGuard";
import { applyDocuments, buildDocuments, type Documents } from "./documents";
import { getCatalogHashes, setCatalogHashes } from "./syncStore";

// État que le Maître transmet à un appareil relié — voir CLAUDE.md, mode réseau.
//
// Le Maître FAIT FOI pour le catalogue (produits, prix, utilisateurs, réglages, clients...) et pour
// le niveau de stock. Un appareil relié ne le modifie pas (voir catalogGuard.ts) ; il le reçoit :
//  - en entier à la toute première connexion ;
//  - ensuite par rafraîchissements : seules les tables dont l'empreinte a changé sont renvoyées.
//
// Deux familles de tables :
//  - tables « d'identifiants du Maître » (produits, variantes, utilisateurs, rôles, boutiques,
//    emplacements, catégories, fournisseurs, réglages) : seul le Maître y écrit, les identifiants
//    locaux sont recopiés tels quels et la table est remplacée en bloc ;
//  - tables « fusionnées par syncId » (clients, lots) : un appareil relié en crée aussi (client de
//    passage saisi à la caisse, lot d'une entrée de stock), avec ses propres identifiants locaux.
//    On les fusionne par identité universelle (sync_id) sans jamais toucher aux identifiants
//    locaux déjà référencés par ses ventes.
//
// Le stock n'est jamais « copié » : il se déduit des mouvements. Pour que l'appareil relié voie le
// même niveau que le Maître (achats, remboursements, inventaires faits sur le Maître, historique
// d'avant l'appairage), le Maître envoie ses soldes et l'appareil enregistre des mouvements de
// correction (« rebase ») pour combler l'écart — son historique reste intact.
export interface StockBalance {
  variantId: number;
  locationId: number;
  /** Identité universelle du lot (jamais l'identifiant local), ou null si le mouvement n'a pas de lot. */
  batchSyncId: string | null;
  quantity: number;
}

export interface CatalogSnapshot {
  categories?: Array<typeof schema.categories.$inferSelect>;
  products?: Array<typeof schema.products.$inferSelect>;
  productVariants?: Array<typeof schema.productVariants.$inferSelect>;
  stores?: Array<typeof schema.stores.$inferSelect>;
  stockLocations?: Array<typeof schema.stockLocations.$inferSelect>;
  suppliers?: Array<typeof schema.suppliers.$inferSelect>;
  // Promotions et démarques : sans elles, une caisse reliée vendrait au plein tarif.
  promotions?: Array<typeof schema.promotions.$inferSelect>;
  promotionProducts?: Array<typeof schema.promotionProducts.$inferSelect>;
  supermarketMarkdowns?: Array<typeof schema.supermarketMarkdowns.$inferSelect>;
  // Prix de vente propres à la quincaillerie : sans eux, un appareil relié refuserait le prix de gros ou le carton.
  quincailleriePackagings?: Array<typeof schema.quincailleriePackagings.$inferSelect>;
  quincaillerieWholesale?: Array<typeof schema.quincaillerieWholesale.$inferSelect>;
  // Emballages consignés des boissons : le prix du casier en dépend (règle de prix).
  boissonContainers?: Array<typeof schema.boissonContainers.$inferSelect>;
  boissonProfiles?: Array<typeof schema.boissonProfiles.$inferSelect>;
  bakeryOrders?: Array<typeof schema.bakeryOrders.$inferSelect>;
  // Produits suivis à l'IMEI : un appareil relié doit le savoir pour refuser de les vendre (les IMEI restent au Maître).
  telephonieProfiles?: Array<typeof schema.telephonieProfiles.$inferSelect>;
  // Prestations d'un salon : sans elles, un appareil relié croirait qu'elles ont un stock (vide) et ne les vendrait pas.
  salonServices?: Array<typeof schema.salonServices.$inferSelect>;
  // Balance et réassort : sans eux, une caisse reliée ne lit pas les étiquettes (supermarché, boucherie).
  supermarketPlu?: Array<typeof schema.supermarketPlu.$inferSelect>;
  supermarketShelfRules?: Array<typeof schema.supermarketShelfRules.$inferSelect>;
  // Offres par quantité : sans elles, la caisse reliée vendrait au prix plein.
  supermarketOffers?: Array<typeof schema.supermarketOffers.$inferSelect>;
  garageVehicles?: Array<typeof schema.garageVehicles.$inferSelect>;
  garageOrders?: Array<typeof schema.garageOrders.$inferSelect>;
  garageOrderLines?: Array<typeof schema.garageOrderLines.$inferSelect>;
  roles?: Array<typeof schema.roles.$inferSelect>;
  users?: Array<typeof schema.users.$inferSelect>;
  /** Fusionnés par syncId. */
  serviceTariffs?: Array<typeof schema.serviceTariffs.$inferSelect>;
  customers?: Array<typeof schema.customers.$inferSelect>;
  stockBatches?: Array<typeof schema.stockBatches.$inferSelect>;
  // Demandes d'approbation encore en attente au moment du premier appairage : un téléphone
  // de propriétaire qui rejoint le réseau doit voir ce qui attend sa décision.
  approvalRequests?: Array<typeof schema.approvalRequests.$inferSelect>;
  // Le code de maintenance protège une action desktop-only (installer une mise à jour) sans
  // rapport avec ce qu'un appareil relié a besoin de faire : il ne quitte jamais le Maître.
  // Les hash de PIN sont remplacés par un marqueur (voir buildCatalogSnapshot).
  businessSettings?: Omit<typeof schema.businessSettings.$inferSelect, "maintenanceCodeHash" | "maintenanceCodeFailedAttempts" | "maintenanceCodeLockedUntil" | "fneApiKey" | "alertChannelUrl">;
  /** Documents (ventes récentes, créances, dettes…) : voir documents.ts. */
  documents?: Documents;
  /** Soldes de stock du Maître à `asOfSeq` — l'appareil relié s'y aligne. */
  stockBalances?: StockBalance[];
  /** Empreinte de chaque table transmise (l'appareil les garde pour ne redemander que ce qui change). */
  hashes: Record<string, string>;
}

/** Tables remplacées en bloc, dans l'ordre d'application. */
const REPLACED_TABLES = ["roles", "stores", "users", "categories", "products", "productVariants", "promotions", "promotionProducts", "supermarketMarkdowns", "stockLocations", "suppliers", "quincailleriePackagings", "quincaillerieWholesale", "boissonContainers", "boissonProfiles", "bakeryOrders", "telephonieProfiles", "salonServices", "supermarketPlu", "supermarketShelfRules", "supermarketOffers", "garageVehicles", "garageOrders", "garageOrderLines", "serviceTariffs"] as const;
// Tables que rien ne référence : réécrites en bloc. Elles sont vidées AVANT d'aligner les autres, car certaines pointent
// vers elles (une promotion supprimée chez le Maître a encore ses produits ici), et un échange de codes PLU entre deux
// lignes heurterait l'unicité ligne à ligne.
const REWRITTEN_TABLES: ReadonlySet<string> = new Set(["promotionProducts", "supermarketMarkdowns", "supermarketPlu", "supermarketShelfRules", "supermarketOffers"]);
const MERGED_TABLES = ["stockBatches", "customers"] as const;
type ReplacedTable = (typeof REPLACED_TABLES)[number];


async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function byIdentity<T extends { id?: number; syncId?: string | null }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => (a.id ?? 0) - (b.id ?? 0) || String(a.syncId ?? "").localeCompare(String(b.syncId ?? "")));
}

export async function computeStockBalances(db: Database): Promise<StockBalance[]> {
  const grouped = await db
    .select({
      variantId: schema.stockMovements.variantId,
      locationId: schema.stockMovements.locationId,
      batchId: schema.stockMovements.batchId,
      quantity: sql<number>`sum(${schema.stockMovements.quantityDelta})`,
    })
    .from(schema.stockMovements)
    .groupBy(schema.stockMovements.variantId, schema.stockMovements.locationId, schema.stockMovements.batchId);
  const batchIds = [...new Set(grouped.map((g) => g.batchId).filter((id): id is number => id != null))];
  const syncIdByBatch = new Map<number, string | null>();
  for (let i = 0; i < batchIds.length; i += 500) {
    const rows = await db
      .select({ id: schema.stockBatches.id, syncId: schema.stockBatches.syncId })
      .from(schema.stockBatches)
      .where(inArray(schema.stockBatches.id, batchIds.slice(i, i + 500)));
    for (const r of rows) syncIdByBatch.set(r.id, r.syncId);
  }
  return grouped
    .map((g) => ({ variantId: g.variantId, locationId: g.locationId, batchSyncId: g.batchId == null ? null : (syncIdByBatch.get(g.batchId) ?? null), quantity: Number(g.quantity) }))
    .filter((b) => Math.abs(b.quantity) > 1e-9);
}

export interface BuildSnapshotOptions {
  /**
   * Empreintes que l'appareil possède déjà : les tables identiques ne sont pas renvoyées.
   * Absent = tout est envoyé (premier appairage).
   */
  knownHashes?: Record<string, string>;
  /** Premier appairage : joindre aussi les demandes d'approbation en attente. */
  includePending?: boolean;
  /** Joindre les soldes de stock (toujours au premier appairage, à chaque rafraîchissement ensuite). */
  includeStock?: boolean;
  /** Comptes dont l'appareil ne doit pas recevoir les empreintes (voir deviceAccess.ts). */
  blockedUserIds?: Set<number>;
}

/** Construit l'état à transmettre — appelé côté Maître. */
export async function buildCatalogSnapshot(db: Database, options: BuildSnapshotOptions = {}): Promise<CatalogSnapshot> {
  const known = options.knownHashes ?? {};
  const settingsRows = await db.select().from(schema.businessSettings);
  const businessSettings = settingsRows[0]
    ? (() => {
        // La clé FNE ne quitte pas le Maître : lui seul certifie. L'adresse d'alerte contient un secret.
        const { maintenanceCodeHash, maintenanceCodeFailedAttempts, maintenanceCodeLockedUntil, fneApiKey, alertChannelUrl, ...rest } = settingsRows[0]!;
        return rest;
      })()
    : undefined;

  const tables: Record<string, unknown[]> = {
    roles: byIdentity(await db.select().from(schema.roles)),
    stores: byIdentity(await db.select().from(schema.stores)),
    // Le hash du PIN (qui valide les approbations) ne quitte jamais le Maître : l'appareil relié reçoit
    // un marqueur et fait vérifier le PIN par le Maître (voir auth/pin.ts). Les compteurs d'essais n'ont
    // pas à être copiés non plus.
    users: byIdentity(await db.select().from(schema.users)).map((u) => ({
      ...u,
      // Personne non autorisée sur cet appareil : son nom reste (historique), sans moyen de s'y connecter.
      passwordHash: options.blockedUserIds?.has(u.id) ? null : u.passwordHash,
      pinHash: u.pinHash && !options.blockedUserIds?.has(u.id) ? REMOTE_PIN_HASH : null,
      approvalPinHash: u.approvalPinHash ? REMOTE_PIN_HASH : null,
      failedAttempts: 0,
      lockedUntil: null,
      approvalFailedAttempts: 0,
      approvalLockedUntil: null,
    })),
    categories: byIdentity(await db.select().from(schema.categories)),
    products: byIdentity(await db.select().from(schema.products)),
    productVariants: byIdentity(await db.select().from(schema.productVariants)),
    promotions: byIdentity(await db.select().from(schema.promotions)),
    promotionProducts: byIdentity(await db.select().from(schema.promotionProducts)),
    supermarketMarkdowns: byIdentity(await db.select().from(schema.supermarketMarkdowns)),
    stockLocations: byIdentity(await db.select().from(schema.stockLocations)),
    suppliers: byIdentity(await db.select().from(schema.suppliers)),
    serviceTariffs: byIdentity(await db.select().from(schema.serviceTariffs)),
    quincailleriePackagings: byIdentity(await db.select().from(schema.quincailleriePackagings)),
    quincaillerieWholesale: byIdentity(await db.select().from(schema.quincaillerieWholesale)),
    boissonContainers: byIdentity(await db.select().from(schema.boissonContainers)),
    boissonProfiles: byIdentity(await db.select().from(schema.boissonProfiles)),
    bakeryOrders: byIdentity(await db.select().from(schema.bakeryOrders)),
    telephonieProfiles: byIdentity(await db.select().from(schema.telephonieProfiles)),
    salonServices: byIdentity(await db.select().from(schema.salonServices)),
    supermarketPlu: byIdentity(await db.select().from(schema.supermarketPlu)),
    supermarketShelfRules: byIdentity(await db.select().from(schema.supermarketShelfRules)),
    supermarketOffers: byIdentity(await db.select().from(schema.supermarketOffers)),
    garageVehicles: byIdentity(await db.select().from(schema.garageVehicles)),
    garageOrders: byIdentity(await db.select().from(schema.garageOrders)),
    garageOrderLines: byIdentity(await db.select().from(schema.garageOrderLines)),
    stockBatches: byIdentity(await db.select().from(schema.stockBatches)),
    customers: byIdentity(await db.select().from(schema.customers)),
    businessSettings: businessSettings ? [businessSettings] : [],
  };

  const hashes: Record<string, string> = {};
  const snapshot: CatalogSnapshot = { hashes };
  for (const [name, rows] of Object.entries(tables)) {
    const hash = await sha256Hex(JSON.stringify(rows));
    hashes[name] = hash;
    if (known[name] === hash) continue; // l'appareil a déjà exactement cette version
    if (name === "businessSettings") snapshot.businessSettings = businessSettings;
    else (snapshot as unknown as Record<string, unknown>)[name] = rows;
  }
  // Documents : un seul bloc, renvoyé entier dès qu'il a changé. Les ventes récentes ne partent qu'une fois par appareil.
  const documents = await buildDocuments(db);
  hashes.documents = await sha256Hex(JSON.stringify(documents));
  hashes.salesHistory = "1";
  if (known.salesHistory !== "1") snapshot.documents = await buildDocuments(db, { history: true });
  else if (known.documents !== hashes.documents) snapshot.documents = documents;
  if (options.includePending) {
    const pending = await db.select().from(schema.approvalRequests).where(eq(schema.approvalRequests.status, "pending"));
    snapshot.approvalRequests = pending.filter((r) => r.syncId);
  }
  if (options.includeStock) snapshot.stockBalances = await computeStockBalances(db);
  return snapshot;
}

/**
 * Efface les données métier de CET appareil avant d'y installer l'état complet d'un Maître : un appareil qui avait
 * un historique Solo (ou venait d'un autre réseau) n'a pas les mêmes identifiants que ce Maître — les mélanger
 * rattacherait d'anciennes ventes à d'autres produits, et les clés étrangères refuseraient de supprimer un utilisateur
 * encore référencé. Sont conservés : l'infrastructure de synchronisation (`__*`), l'historique des sauvegardes, et
 * la ligne de réglages (dont les réglages propres à l'appareil, voir DEVICE_LOCAL_SETTINGS).
 * À appeler dans une transaction : les contrôles de clés étrangères sont reportés à sa validation.
 */
export async function resetBusinessData(db: Database): Promise<void> {
  await db.run(sql`PRAGMA defer_foreign_keys = ON`);
  const keep = new Set(["business_settings", "backups"]);
  for (const value of Object.values(schema)) {
    if (!is(value, SQLiteTable)) continue;
    const name = getTableName(value);
    if (name.startsWith("__") || keep.has(name)) continue;
    await db.delete(value).run();
  }
}

async function replaceAll(db: Database, table: Parameters<Database["delete"]>[0], rows: Record<string, unknown>[]): Promise<void> {
  await db.delete(table).run();
  for (const row of rows) await db.insert(table).values(row).run();
}

type IdTable = { id: unknown } & Parameters<Database["delete"]>[0];

/**
 * Aligne une table « d'identifiants du Maître » sur ses lignes : mise à jour/ajout par identifiant, puis
 * suppression de ce que le Maître n'a plus. Pas de `DELETE` global suivi de réinsertions : ce serait à la
 * fois lent et refusé dès que des lignes d'autres tables y font référence.
 */
async function syncById(db: Database, table: IdTable, rows: Record<string, unknown>[]): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const t = table as any;
  const existing = (await db.select({ id: t.id }).from(t)) as { id: number }[];
  const incoming = new Set(rows.map((r) => r.id as number));
  const stale = existing.map((e) => e.id).filter((id) => !incoming.has(id));
  for (let i = 0; i < stale.length; i += 500) await db.delete(t).where(inArray(t.id, stale.slice(i, i + 500))).run();
  for (const row of rows) await db.insert(t).values(row).onConflictDoUpdate({ target: t.id, set: row }).run();
}

const TABLE_OBJECTS: Record<ReplacedTable, Parameters<Database["delete"]>[0]> = {
  roles: schema.roles,
  stores: schema.stores,
  users: schema.users,
  categories: schema.categories,
  products: schema.products,
  productVariants: schema.productVariants,
  promotions: schema.promotions,
  promotionProducts: schema.promotionProducts,
  supermarketMarkdowns: schema.supermarketMarkdowns,
  stockLocations: schema.stockLocations,
  suppliers: schema.suppliers,
  serviceTariffs: schema.serviceTariffs,
  quincailleriePackagings: schema.quincailleriePackagings,
  quincaillerieWholesale: schema.quincaillerieWholesale,
  boissonContainers: schema.boissonContainers,
  boissonProfiles: schema.boissonProfiles,
  bakeryOrders: schema.bakeryOrders,
  telephonieProfiles: schema.telephonieProfiles,
  salonServices: schema.salonServices,
  supermarketPlu: schema.supermarketPlu,
  supermarketShelfRules: schema.supermarketShelfRules,
  supermarketOffers: schema.supermarketOffers,
  garageVehicles: schema.garageVehicles,
  garageOrders: schema.garageOrders,
  garageOrderLines: schema.garageOrderLines,
};

/** Clients : fusion par syncId. Les identifiants locaux déjà utilisés par les ventes de l'appareil ne changent pas. */
async function mergeCustomers(db: Database, rows: Array<typeof schema.customers.$inferSelect>): Promise<void> {
  const existing = await db.select({ id: schema.customers.id, syncId: schema.customers.syncId }).from(schema.customers);
  const idBySync = new Map(existing.filter((c) => c.syncId).map((c) => [c.syncId!, c.id] as const));
  for (const { id: _id, ...row } of rows) {
    if (!row.syncId) continue; // sans identité universelle, impossible à rapprocher : ignoré (la migration 21 en donne une à tous)
    const localId = idBySync.get(row.syncId);
    if (localId != null) await db.update(schema.customers).set(row).where(eq(schema.customers.id, localId)).run();
    else await db.insert(schema.customers).values(row).run();
  }
}

/** Lots : fusion par syncId, comme les clients. */
async function mergeBatches(db: Database, rows: Array<typeof schema.stockBatches.$inferSelect>): Promise<void> {
  const existing = await db.select({ id: schema.stockBatches.id, syncId: schema.stockBatches.syncId }).from(schema.stockBatches);
  const idBySync = new Map(existing.filter((b) => b.syncId).map((b) => [b.syncId!, b.id] as const));
  for (const { id: _id, ...row } of rows) {
    if (!row.syncId) continue;
    const localId = idBySync.get(row.syncId);
    if (localId != null) await db.update(schema.stockBatches).set(row).where(eq(schema.stockBatches.id, localId)).run();
    else await db.insert(schema.stockBatches).values(row).run();
  }
}

/**
 * Alignement du stock : pour chaque (variante, emplacement, lot), un mouvement de correction égal à
 * l'écart entre le solde du Maître et le solde local. L'historique local n'est pas touché ; si tout
 * concorde déjà, rien n'est écrit. Les lots doivent déjà avoir été fusionnés.
 */
export async function rebaseStock(db: Database, masterBalances: StockBalance[]): Promise<number> {
  const local = await computeStockBalances(db);
  const key = (b: { variantId: number; locationId: number; batchSyncId: string | null }) => `${b.variantId}:${b.locationId}:${b.batchSyncId ?? ""}`;
  const localByKey = new Map(local.map((b) => [key(b), b.quantity] as const));
  const masterKeys = new Set(masterBalances.map(key));
  const wanted: StockBalance[] = [
    ...masterBalances.map((b) => ({ ...b, quantity: b.quantity - (localByKey.get(key(b)) ?? 0) })),
    ...local.filter((b) => !masterKeys.has(key(b))).map((b) => ({ ...b, quantity: -b.quantity })),
  ].filter((d) => Math.abs(d.quantity) > 1e-9);
  if (wanted.length === 0) return 0;

  const batches = await db.select({ id: schema.stockBatches.id, syncId: schema.stockBatches.syncId }).from(schema.stockBatches);
  const batchIdBySync = new Map(batches.filter((b) => b.syncId).map((b) => [b.syncId!, b.id] as const));
  for (const d of wanted) {
    if (d.batchSyncId != null && !batchIdBySync.has(d.batchSyncId)) continue; // lot inconnu ici : sera aligné au prochain tour
    await db
      .insert(schema.stockMovements)
      .values({
        variantId: d.variantId,
        locationId: d.locationId,
        batchId: d.batchSyncId == null ? null : batchIdBySync.get(d.batchSyncId)!,
        quantityDelta: d.quantity,
        movementType: "rebase",
        referenceType: "snapshot",
        note: null,
      })
      .run();
  }
  return wanted.length;
}

/**
 * Applique l'état reçu à la base locale — côté appareil relié, dans une transaction ouverte par l'appelant.
 * Les tables absentes de l'instantané (inchangées) ne sont pas touchées.
 */
export async function applyCatalogSnapshot(db: Database, snapshot: CatalogSnapshot): Promise<void> {
  // Ordre logique (boutique avant emplacement, produit avant variante...) — les clés étrangères SQLite
  // ne sont pas activées dans ce projet, mais cet ordre évite un état intermédiaire incohérent.
  for (const name of [...REPLACED_TABLES].reverse()) {
    if (REWRITTEN_TABLES.has(name) && snapshot[name]) await db.delete(TABLE_OBJECTS[name]).run();
  }
  for (const name of REPLACED_TABLES) {
    const rows = snapshot[name];
    if (!rows) continue;
    if (REWRITTEN_TABLES.has(name)) await replaceAll(db, TABLE_OBJECTS[name], rows as Record<string, unknown>[]);
    else await syncById(db, TABLE_OBJECTS[name] as IdTable, rows as Record<string, unknown>[]);
  }
  if (snapshot.stockBatches) await mergeBatches(db, snapshot.stockBatches);
  if (snapshot.customers) await mergeCustomers(db, snapshot.customers);
  if (snapshot.documents) await applyDocuments(db, snapshot.documents);
  if (snapshot.approvalRequests) {
    await replaceAll(db, schema.approvalRequests, snapshot.approvalRequests.map(({ id: _id, ...rest }) => rest));
  }
  if (snapshot.businessSettings) {
    const current = (await db.select().from(schema.businessSettings))[0] as Record<string, unknown> | undefined;
    const incoming: Record<string, unknown> = { ...snapshot.businessSettings };
    // Un rafraîchissement ne reprend pas les réglages propres à cet appareil (sauvegardes, imprimante).
    if (current) for (const k of DEVICE_LOCAL_SETTINGS) incoming[k] = current[k];
    // Une clé FNE reçue par le passé est effacée de l'appareil relié, même si le Maître l'envoie encore.
    incoming.fneApiKey = null;
    await syncById(db, schema.businessSettings as IdTable, [incoming]);
  }
  if (snapshot.stockBalances) await rebaseStock(db, snapshot.stockBalances);

  await setCatalogHashes(db, { ...(await getCatalogHashes(db)), ...snapshot.hashes });
}

export const SNAPSHOT_TABLE_NAMES: readonly string[] = [...REPLACED_TABLES, ...MERGED_TABLES, "businessSettings"];

/**
 * Appareil relié REVOQUÉ par le Maître (perdu, volé) : efface toutes les données métier reçues et la file d'envoi, et
 * oublie le Maître. Les réglages propres à l'appareil et les sauvegardes sont gardés. Appelée dès que l'appareil
 * apprend sa révocation ; un appareil volé qui ne se reconnecte jamais garde ses données (le chiffrement de la base au
 * repos reste à faire).
 */
export async function wipeRelayedDevice(db: Database): Promise<void> {
  await withTransaction(async () => {
    await resetBusinessData(db);
    await db.delete(schema.syncOutbox).run();
    await db.delete(schema.syncState).run();
  });
}

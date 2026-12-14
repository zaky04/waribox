import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, asc, desc, eq, gt, isNotNull, isNull } from "drizzle-orm";
import type { SyncEvent } from "./syncEvents";
import { resetDeviceSecret } from "./deviceAccess";

// Accès aux tables d'infrastructure du mode réseau (__sync_log/__sync_outbox/
// __sync_state, voir packages/database/src/schema/sync.ts) — centralisé ici
// pour que apps/web (qui orchestre le réseau) n'ait jamais à écrire de
// requête drizzle brute sur ces tables, même patron que le reste de
// packages/core vis-à-vis de l'UI.

export interface StoredSyncEvent {
  seq: number;
  event: SyncEvent;
}

/** Master uniquement : ajoute un événement accepté au journal faisant autorité, lui assigne son `seq`. */
export async function appendToSyncLog(db: Database, event: SyncEvent, originDeviceId: string): Promise<number> {
  const row = await db
    .insert(schema.syncLog)
    .values({ eventType: event.type, payloadJson: JSON.stringify(event), originDeviceId })
    .returning()
    .get();
  return row.seq;
}

/** Master uniquement : tout événement postérieur à `sinceSeq` (0 = tout l'historique) — pour le rattrapage d'un Worker qui se reconnecte. */
export async function listSyncLogSince(db: Database, sinceSeq: number): Promise<StoredSyncEvent[]> {
  const rows = await db.select().from(schema.syncLog).where(gt(schema.syncLog.seq, sinceSeq)).orderBy(asc(schema.syncLog.seq));
  return rows.map((row) => ({ seq: row.seq, event: JSON.parse(row.payloadJson) as SyncEvent }));
}

/** Master uniquement : le plus haut `seq` connu, 0 si le journal est vide. */
export async function getMaxSyncSeq(db: Database): Promise<number> {
  // Une seule ligne : le journal grossit sans fin, le relire en entier à chaque
  // connexion d'un appareil le ralentirait de plus en plus.
  const row = await db.select({ seq: schema.syncLog.seq }).from(schema.syncLog).orderBy(desc(schema.syncLog.seq)).limit(1).get();
  return row?.seq ?? 0;
}

/** Worker uniquement : met en file un événement créé localement, en attente d'envoi au Master. */
export async function enqueueOutbox(db: Database, event: SyncEvent): Promise<number> {
  const row = await db.insert(schema.syncOutbox).values({ eventJson: JSON.stringify(event) }).returning().get();
  return row.id;
}

/** Worker uniquement : tout ce qui n'a pas encore été confirmé reçu par le Master (voir markOutboxSent). */
export async function listPendingOutbox(db: Database): Promise<Array<{ id: number; event: SyncEvent }>> {
  const rows = await db
    .select()
    .from(schema.syncOutbox)
    .where(and(isNull(schema.syncOutbox.sentAt), isNull(schema.syncOutbox.rejectedAt)))
    .orderBy(asc(schema.syncOutbox.id));
  return rows.map((row) => ({ id: row.id, event: JSON.parse(row.eventJson) as SyncEvent }));
}

export interface RejectedOutboxEntry {
  id: number;
  event: SyncEvent;
  reason: string;
  rejectedAt: string;
}

/** Worker uniquement : le Maître a refusé cet événement — on ne le renvoie plus tout seul, on le garde visible. */
export async function markOutboxRejected(db: Database, id: number, reason: string): Promise<void> {
  const rejectedAt = new Date().toISOString().replace("T", " ").slice(0, 19);
  await db.update(schema.syncOutbox).set({ rejectedAt, rejectReason: reason }).where(eq(schema.syncOutbox.id, id)).run();
}

/** Worker uniquement : les événements refusés par le Maître, à montrer à l'utilisateur. */
export async function listRejectedOutbox(db: Database): Promise<RejectedOutboxEntry[]> {
  const rows = await db
    .select()
    .from(schema.syncOutbox)
    .where(isNotNull(schema.syncOutbox.rejectedAt))
    .orderBy(asc(schema.syncOutbox.id));
  return rows.map((row) => ({
    id: row.id,
    event: JSON.parse(row.eventJson) as SyncEvent,
    reason: row.rejectReason ?? "",
    rejectedAt: row.rejectedAt!,
  }));
}

/** Worker uniquement : remet un événement refusé dans la file (après correction côté Maître). */
export async function retryRejectedOutbox(db: Database, id?: number): Promise<void> {
  const cond = id != null ? and(isNotNull(schema.syncOutbox.rejectedAt), eq(schema.syncOutbox.id, id)) : isNotNull(schema.syncOutbox.rejectedAt);
  await db.update(schema.syncOutbox).set({ rejectedAt: null, rejectReason: null }).where(cond).run();
}

/** Worker uniquement : abandonne définitivement un événement refusé. */
export async function discardRejectedOutbox(db: Database, id: number): Promise<void> {
  await db.delete(schema.syncOutbox).where(and(eq(schema.syncOutbox.id, id), isNotNull(schema.syncOutbox.rejectedAt))).run();
}

/** Worker uniquement : à appeler seulement après un `syncAck` confirmé — jamais au simple envoi. */
export async function markOutboxSent(db: Database, id: number): Promise<void> {
  await db.delete(schema.syncOutbox).where(eq(schema.syncOutbox.id, id)).run();
}

const LAST_APPLIED_SEQ_KEY = "lastAppliedSeq";

/** Worker uniquement : `null` = jamais synchronisé (déclenche la demande d'instantané, voir snapshot.ts). */
export async function getLastAppliedSeq(db: Database): Promise<number | null> {
  const row = await db.select().from(schema.syncState).where(eq(schema.syncState.key, LAST_APPLIED_SEQ_KEY)).get();
  return row ? Number(row.value) : null;
}

/** Worker uniquement : avance le repère de progression après application réussie d'un lot d'événements. */
export async function setLastAppliedSeq(db: Database, seq: number): Promise<void> {
  const existing = await db.select().from(schema.syncState).where(eq(schema.syncState.key, LAST_APPLIED_SEQ_KEY)).get();
  if (existing) {
    await db.update(schema.syncState).set({ value: String(seq) }).where(eq(schema.syncState.key, LAST_APPLIED_SEQ_KEY)).run();
  } else {
    await db.insert(schema.syncState).values({ key: LAST_APPLIED_SEQ_KEY, value: String(seq) }).run();
  }
}

const CATALOG_HASHES_KEY = "catalogHashes";

/** Appareil relié : empreintes des tables reçues du Maître (vide = rien reçu encore). */
export async function getCatalogHashes(db: Database): Promise<Record<string, string>> {
  const row = await db.select().from(schema.syncState).where(eq(schema.syncState.key, CATALOG_HASHES_KEY)).get();
  if (!row) return {};
  try {
    return JSON.parse(row.value) as Record<string, string>;
  } catch {
    return {};
  }
}

export async function setCatalogHashes(db: Database, hashes: Record<string, string>): Promise<void> {
  const value = JSON.stringify(hashes);
  const existing = await db.select().from(schema.syncState).where(eq(schema.syncState.key, CATALOG_HASHES_KEY)).get();
  if (existing) await db.update(schema.syncState).set({ value }).where(eq(schema.syncState.key, CATALOG_HASHES_KEY)).run();
  else await db.insert(schema.syncState).values({ key: CATALOG_HASHES_KEY, value }).run();
}

const PAIRED_MASTER_KEY = "pairedMasterId";

/** Appareil relié : identité du Maître dont l'état a été reçu en dernier (null = jamais relié). */
export async function getPairedMasterId(db: Database): Promise<string | null> {
  const row = await db.select().from(schema.syncState).where(eq(schema.syncState.key, PAIRED_MASTER_KEY)).get();
  return row ? row.value : null;
}

export async function setPairedMasterId(db: Database, masterId: string): Promise<void> {
  const existing = await db.select().from(schema.syncState).where(eq(schema.syncState.key, PAIRED_MASTER_KEY)).get();
  if (existing) await db.update(schema.syncState).set({ value: masterId }).where(eq(schema.syncState.key, PAIRED_MASTER_KEY)).run();
  else await db.insert(schema.syncState).values({ key: PAIRED_MASTER_KEY, value: masterId }).run();
}

/**
 * Numéro de progression à annoncer à CE Maître dans `hello`. Un numéro n'a de sens que pour le Maître qui l'a
 * attribué : s'il s'agit d'un autre, l'appareil se présente comme « jamais synchronisé » (null) et reçoit l'état
 * complet. Un appareil relié avant l'existence de cette identité (progression connue, Maître inconnu) est supposé
 * relié à ce Maître-ci.
 */
export async function getHelloSeq(db: Database, masterId: string): Promise<number | null> {
  const last = await getLastAppliedSeq(db);
  // Ancienne saisie manuelle : le Maître n'avait pas d'identité connue (« manual »). On suppose le même Maître.
  if (masterId === "manual") return last;
  const paired = await getPairedMasterId(db);
  if (paired === null) {
    if (last === null) return null;
    await setPairedMasterId(db, masterId);
    return last;
  }
  return paired === masterId ? last : null;
}

/** Vide la file d'envoi (événements créés pour un autre Maître : ils n'y seraient jamais acceptés). */
export async function clearOutbox(db: Database): Promise<void> {
  await db.delete(schema.syncOutbox).run();
}

// --- appareils révoqués (Maître) ---
// Un appareil relié perdu ou volé : le patron le révoque depuis l'écran du Maître. Il ne peut plus se reconnecter, et
// l'efface de ses propres données dès qu'il reprend contact (voir wipeRelayedDevice). La liste reste sur le Maître.

const REVOKED_KEY = "revokedDevices";

export interface RevokedDevice {
  deviceId: string;
  name: string;
  revokedAt: string;
}

async function readRevoked(db: Database): Promise<Record<string, { name: string; revokedAt: string }>> {
  const row = await db.select().from(schema.syncState).where(eq(schema.syncState.key, REVOKED_KEY)).get();
  if (!row) return {};
  try {
    return JSON.parse(row.value) as Record<string, { name: string; revokedAt: string }>;
  } catch {
    return {};
  }
}

async function writeRevoked(db: Database, value: Record<string, { name: string; revokedAt: string }>): Promise<void> {
  const json = JSON.stringify(value);
  const existing = await db.select().from(schema.syncState).where(eq(schema.syncState.key, REVOKED_KEY)).get();
  if (existing) await db.update(schema.syncState).set({ value: json }).where(eq(schema.syncState.key, REVOKED_KEY)).run();
  else await db.insert(schema.syncState).values({ key: REVOKED_KEY, value: json }).run();
}

export async function listRevokedDevices(db: Database): Promise<RevokedDevice[]> {
  return Object.entries(await readRevoked(db)).map(([deviceId, v]) => ({ deviceId, ...v }));
}

export async function isDeviceRevoked(db: Database, deviceId: string): Promise<boolean> {
  return deviceId in (await readRevoked(db));
}

export async function revokeDevice(db: Database, deviceId: string, name: string): Promise<void> {
  const all = await readRevoked(db);
  all[deviceId] = { name, revokedAt: new Date().toISOString().replace("T", " ").slice(0, 19) };
  await writeRevoked(db, all);
}

/** Autorise de nouveau un appareil révoqué (il devra se relier de nouveau : ses données ont été effacées). */
export async function unrevokeDevice(db: Database, deviceId: string): Promise<void> {
  // Un appareil ré-autorisé a été effacé entre-temps : il repart avec un nouveau secret.
  await resetDeviceSecret(db, deviceId);
  const all = await readRevoked(db);
  delete all[deviceId];
  await writeRevoked(db, all);
}

// --- appareils déjà reliés (Maître) ---
// Mémorisés à chaque connexion, pour pouvoir révoquer un appareil perdu qui n'est plus connecté.

const KNOWN_KEY = "knownDevices";

export interface KnownDevice {
  deviceId: string;
  name: string;
  lastSeenAt: string;
}

export async function listKnownDevices(db: Database): Promise<KnownDevice[]> {
  const row = await db.select().from(schema.syncState).where(eq(schema.syncState.key, KNOWN_KEY)).get();
  if (!row) return [];
  try {
    const all = JSON.parse(row.value) as Record<string, { name: string; lastSeenAt: string }>;
    return Object.entries(all).map(([deviceId, v]) => ({ deviceId, ...v }));
  } catch {
    return [];
  }
}

export async function rememberDevice(db: Database, deviceId: string, name: string): Promise<void> {
  const all = Object.fromEntries((await listKnownDevices(db)).map(({ deviceId: id, ...v }) => [id, v]));
  all[deviceId] = { name, lastSeenAt: new Date().toISOString().replace("T", " ").slice(0, 19) };
  const value = JSON.stringify(all);
  const existing = await db.select().from(schema.syncState).where(eq(schema.syncState.key, KNOWN_KEY)).get();
  if (existing) await db.update(schema.syncState).set({ value }).where(eq(schema.syncState.key, KNOWN_KEY)).run();
  else await db.insert(schema.syncState).values({ key: KNOWN_KEY, value }).run();
}


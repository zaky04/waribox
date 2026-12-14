import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { computeHelloProof, randomNonceHex } from "@gestion-boutique/network";
import { eq } from "drizzle-orm";
import { loadActorPermissions } from "./workerApproval";
import type { SyncEvent } from "./syncEvents";

// Côté Maître : QUI se sert de chaque appareil relié, et la preuve que c'est bien cet appareil.
//  - Un appareil n'agit que pour les personnes autorisées sur lui, et ne reçoit que leurs empreintes de mot de passe.
//    Par défaut : tout le monde sauf les comptes qui administrent (utilisateurs, réglages, journal d'audit).
//    Seuls les choix qui s'écartent de ce défaut sont enregistrés : un nouvel employé est donc autorisé d'office.
//  - L'identifiant d'un appareil circule en clair : le Maître lui remet un secret à sa première connexion, que
//    l'appareil doit ensuite prouver. Sans cela, un téléphone pourrait se présenter sous l'identifiant d'un autre.

const USERS_KEY = "deviceUsers";
const SECRETS_KEY = "deviceSecrets";

async function readMap<T>(db: Database, key: string): Promise<Record<string, T>> {
  const row = await db.select().from(schema.syncState).where(eq(schema.syncState.key, key)).get();
  if (!row) return {};
  try {
    return JSON.parse(row.value) as Record<string, T>;
  } catch {
    return {};
  }
}

async function writeMap(db: Database, key: string, map: object): Promise<void> {
  const value = JSON.stringify(map);
  const existing = await db.select().from(schema.syncState).where(eq(schema.syncState.key, key)).get();
  if (existing) await db.update(schema.syncState).set({ value }).where(eq(schema.syncState.key, key)).run();
  else await db.insert(schema.syncState).values({ key, value }).run();
}

export interface DeviceUser {
  userId: number;
  fullName: string;
  roleName: string;
  /** Compte qui administre : non autorisé sur un appareil relié tant qu'on ne le coche pas. */
  sensitive: boolean;
  allowed: boolean;
}

export async function listDeviceUsers(db: Database, deviceId: string): Promise<DeviceUser[]> {
  const chosen = (await readMap<Record<string, boolean>>(db, USERS_KEY))[deviceId] ?? {};
  const rows = await db
    .select({ id: schema.users.id, fullName: schema.users.fullName, roleName: schema.roles.name })
    .from(schema.users)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.users.roleId))
    .orderBy(schema.users.fullName);
  const result: DeviceUser[] = [];
  for (const u of rows) {
    const permissions = await loadActorPermissions(db, u.id);
    const sensitive = !!(permissions.manage_users || permissions.manage_settings || permissions.view_audit_logs);
    result.push({ userId: u.id, fullName: u.fullName, roleName: u.roleName, sensitive, allowed: chosen[u.id] ?? !sensitive });
  }
  return result;
}

export async function blockedUserIds(db: Database, deviceId: string): Promise<Set<number>> {
  return new Set((await listDeviceUsers(db, deviceId)).filter((u) => !u.allowed).map((u) => u.userId));
}

export async function setDeviceUserAllowed(db: Database, deviceId: string, userId: number, allowed: boolean): Promise<void> {
  const all = await readMap<Record<string, boolean>>(db, USERS_KEY);
  all[deviceId] = { ...all[deviceId], [userId]: allowed };
  await writeMap(db, USERS_KEY, all);
}

const ACTOR_KEYS = new Set(["actorId", "userId", "requestedBy", "startedBy", "closedBy", "decidedBy"]);

/** Toutes les personnes au nom de qui cet événement agit (y compris dans la demande jointe à une approbation). */
export function eventUserIds(event: SyncEvent): number[] {
  const ids = new Set<number>();
  const walk = (value: unknown, key: string) => {
    if (typeof value === "number") {
      if (ACTOR_KEYS.has(key)) ids.add(value);
    } else if (typeof value === "string" && key === "payload") {
      try {
        walk(JSON.parse(value), "");
      } catch {
        // contenu libre : rien à contrôler
      }
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) walk(v, k);
    }
  };
  walk({ actorId: event.actorId, payload: event.payload }, "");
  return [...ids];
}

interface DeviceSecret {
  secret: string;
  /** L'appareil a déjà prouvé qu'il le détient : la preuve est désormais exigée. */
  confirmed: boolean;
}

/**
 * À chaque connexion. `issue` : secret à remettre à l'appareil (sur le canal chiffré). `ok: false` : cet appareil ne
 * détient pas le secret attendu pour cet identifiant.
 */
export async function checkDeviceSecret(
  db: Database,
  deviceId: string,
  hello: { serverNonce?: string; cnonce?: unknown; deviceProof?: unknown },
): Promise<{ ok: boolean; issue?: string }> {
  const all = await readMap<DeviceSecret>(db, SECRETS_KEY);
  const entry = all[deviceId];
  if (entry && hello.serverNonce && typeof hello.cnonce === "string" && typeof hello.deviceProof === "string") {
    if ((await computeHelloProof(entry.secret, hello.serverNonce, hello.cnonce, deviceId)) === hello.deviceProof) {
      if (!entry.confirmed) await writeMap(db, SECRETS_KEY, { ...all, [deviceId]: { ...entry, confirmed: true } });
      return { ok: true };
    }
  }
  if (entry?.confirmed) return { ok: false };
  // Jamais prouvé (première connexion, ou version de l'appli qui ne le gère pas) : (re)remis.
  const secret = entry?.secret ?? randomNonceHex(16);
  if (!entry) await writeMap(db, SECRETS_KEY, { ...all, [deviceId]: { secret, confirmed: false } });
  return { ok: true, issue: secret };
}

/** Appareil réinstallé, ou Maître restauré : un nouveau secret sera remis à la prochaine connexion. */
export async function resetDeviceSecret(db: Database, deviceId: string): Promise<void> {
  const all = await readMap<DeviceSecret>(db, SECRETS_KEY);
  delete all[deviceId];
  await writeMap(db, SECRETS_KEY, all);
}

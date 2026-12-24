import {
  createMasterProtocol,
  listDeviceUsers,
  listKnownDevices,
  listRevokedDevices,
  onSyncEvent,
  resetDeviceSecret,
  unrevokeDevice,
  type ConnectedWorker,
  type KnownDevice,
  type RevokedDevice,
} from "@gestion-boutique/core";
import type { Database } from "@gestion-boutique/database";
import {
  FrameChannel,
  MasterPairingPayload,
  findHelloToken,
  newPairingToken,
  rotatePairingToken,
  type PairingCredentials,
  type WsMessage,
} from "@gestion-boutique/network";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

export type { ConnectedWorker };

type MasterEvent =
  | { kind: "connected"; connectionId: string; nonce: string }
  | { kind: "message"; connectionId: string; raw: string }
  | { kind: "disconnected"; connectionId: string };

// Le jeton de pairage est gardé d'un lancement à l'autre : les appareils déjà reliés
// peuvent se reconnecter après un redémarrage du Maître sans repasser par le QR.
const TOKEN_STORAGE_KEY = "waribox-master-token";
const RETIRED_STORAGE_KEY = "waribox-master-retired-tokens";
export const MASTER_RUNNING_KEY = "waribox-master-running";

function getMasterToken(): string {
  try {
    const stored = localStorage.getItem(TOKEN_STORAGE_KEY);
    if (stored && /^[0-9a-f]{32}$/.test(stored)) return stored;
    const created = newPairingToken();
    localStorage.setItem(TOKEN_STORAGE_KEY, created);
    return created;
  } catch {
    return newPairingToken();
  }
}

function getCredentials(): PairingCredentials {
  const token = getMasterToken();
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(RETIRED_STORAGE_KEY) ?? "[]");
    return { token, retiredTokens: Array.isArray(stored) ? stored.filter((v): v is string => typeof v === "string") : [] };
  } catch {
    return { token, retiredTokens: [] };
  }
}

// Une connexion : la nonce du défi (donnée par le serveur Rust à l'ouverture), puis le canal chiffré une fois le hello
// reçu. Les messages d'une connexion sont traités l'un après l'autre (`queue`) : le premier crée le canal, les suivants
// l'utilisent.
interface MasterConnection {
  nonce: string;
  channel: FrameChannel | null;
  queue: Promise<unknown>;
}

/**
 * Pilote le serveur Master : démarrage/arrêt du serveur Rust, poignée de main
 * avec chaque Worker, et depuis la Phase 2 (voir CLAUDE.md) la réplication
 * des ventes/mouvements de stock/dépenses — le Master fait autorité sur
 * `__sync_log` (assigne le `seq` de chaque événement accepté, qu'il vienne
 * d'un Worker ou de ce PC lui-même) et répond à la demande d'instantané
 * initial du catalogue d'un Worker jamais synchronisé.
 */
export function useMasterServer(db: Database, masterId: string, masterName: string) {
  const { t } = useTranslation();
  const [running, setRunning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [pairingPayload, setPairingPayload] = useState<MasterPairingPayload | null>(null);
  const [workers, setWorkers] = useState<ConnectedWorker[]>([]);
  const [revoked, setRevoked] = useState<RevokedDevice[]>([]);
  const [known, setKnown] = useState<KnownDevice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [renewed, setRenewed] = useState(false);
  const unlistenRef = useRef<UnlistenFn | null>(null);
  const startingRef = useRef(false);
  const unsubscribeSyncRef = useRef<(() => void) | null>(null);
  const connectionsRef = useRef<Map<string, MasterConnection>>(new Map());
  // Tout le protocole (poignée de main, synchronisation, vérification de PIN,
  // décisions d'approbation) vit dans packages/core : ici on ne fait que le
  // brancher sur le serveur Rust et sur l'état React.
  const protocol = useMemo(
    () =>
      createMasterProtocol({
        db,
        masterId,
        masterName,
        // Tout ce qui part vers un appareil relié est chiffré avec la clé de SA connexion.
        send: async (connectionId: string, message: WsMessage) => {
          const channel = connectionsRef.current.get(connectionId)?.channel;
          if (!channel) return;
          await invoke("network_send_to_worker", { connectionId, raw: await channel.seal(message.encode()) });
        },
        onWorkersChanged: setWorkers,
      }),
    [db, masterId, masterName],
  );
  const protocolRef = useRef(protocol);
  protocolRef.current = protocol;

  const handleEvent = useCallback((evt: MasterEvent) => {
    const connections = connectionsRef.current;
    if (evt.kind === "connected") {
      connections.set(evt.connectionId, { nonce: evt.nonce, channel: null, queue: Promise.resolve() });
    } else if (evt.kind === "disconnected") {
      connections.delete(evt.connectionId);
      protocolRef.current.handleDisconnect(evt.connectionId);
    } else if (evt.kind === "message") {
      const connection = connections.get(evt.connectionId);
      if (!connection) return;
      const drop = () => {
        // Trame invalide : on coupe cette connexion, sans rien traiter.
        connections.delete(evt.connectionId);
        void invoke("network_close_connection", { connectionId: evt.connectionId }).catch(() => undefined);
        protocolRef.current.handleDisconnect(evt.connectionId);
      };
      connection.queue = connection.queue.then(async () => {
        if (connections.get(evt.connectionId) !== connection) return;
        try {
          if (!connection.channel) {
            // Le tout premier message est le hello (le serveur Rust en a déjà vérifié la preuve) : sa nonce sert à
            // dériver la clé de cette connexion.
            const hello = JSON.parse(evt.raw) as { payload?: { cnonce?: unknown } };
            if (typeof hello.payload?.cnonce !== "string") throw new Error("hello sans nonce");
            // Un appareil révoqué peut encore se présenter avec un ancien code : la connexion est alors chiffrée avec lui.
            const token = await findHelloToken(evt.raw, connection.nonce, getCredentials());
            if (!token) throw new Error("hello sans code connu");
            connection.channel = await FrameChannel.create(token, connection.nonce, hello.payload.cnonce, "master");
            await protocolRef.current.handleMessage(evt.connectionId, evt.raw, { serverNonce: connection.nonce });
          } else {
            await protocolRef.current.handleMessage(evt.connectionId, await connection.channel.open(evt.raw));
          }
        } catch (err) {
          console.warn("[réseau] trame refusée, connexion coupée", err);
          drop();
        }
      });
    }
  }, []);

  const handleEventRef = useRef(handleEvent);
  handleEventRef.current = handleEvent;

  const refreshRevoked = useCallback(async () => setRevoked(await listRevokedDevices(db)), [db]);
  useEffect(() => {
    void refreshRevoked();
  }, [refreshRevoked]);
  // Relu à chaque connexion ou départ d'un appareil.
  useEffect(() => {
    void listKnownDevices(db).then(setKnown);
  }, [db, workers]);
  const offline = known.filter(
    (d) => !workers.some((w) => w.deviceId === d.deviceId) && !revoked.some((r) => r.deviceId === d.deviceId),
  );

  // Donne au serveur Rust le code actuel, les anciens et les appareils révoqués. Un code différent coupe toutes les
  // connexions.
  const pushCredentials = useCallback(
    async (credentials: PairingCredentials) => {
      const revokedIds = (await listRevokedDevices(db)).map((d) => d.deviceId);
      await invoke("network_set_credentials", { ...credentials, revokedIds });
    },
    [db],
  );

  // Nouveau code de jumelage : l'ancien ne donne plus accès à rien, tous les appareils à garder rescannent le QR.
  const renewToken = useCallback(async () => {
    setError(null);
    try {
      const next = rotatePairingToken(getCredentials());
      await pushCredentials(next);
      localStorage.setItem(RETIRED_STORAGE_KEY, JSON.stringify(next.retiredTokens));
      localStorage.setItem(TOKEN_STORAGE_KEY, next.token);
      connectionsRef.current.clear();
      protocolRef.current.reset();
      setPairingPayload((current) => (current ? new MasterPairingPayload({ ...current, token: next.token }) : current));
      setRenewed(true);
    } catch {
      setError(t("network.master.errors.renewFailed"));
    }
  }, [pushCredentials, t]);

  // Révoque un appareil perdu ou volé : il apprend sa révocation (et s'efface), puis le code de jumelage change (il le
  // connaît), ce qui coupe toutes les connexions.
  const revokeWorker = useCallback(
    async (deviceId: string) => {
      const connectionIds = await protocolRef.current.revokeDevice(deviceId);
      await refreshRevoked();
      // Laisse le temps au message de révocation de partir avant de couper.
      await new Promise((resolve) => setTimeout(resolve, 400));
      for (const connectionId of connectionIds) void invoke("network_close_connection", { connectionId }).catch(() => undefined);
      connectionIds.forEach((id) => connectionsRef.current.delete(id));
      await renewToken();
    },
    [refreshRevoked, renewToken],
  );

  const allowDeviceAgain = useCallback(
    async (deviceId: string) => {
      await unrevokeDevice(db, deviceId);
      await refreshRevoked();
      await pushCredentials(getCredentials()).catch(() => undefined);
    },
    [db, pushCredentials, refreshRevoked],
  );

  const deviceUsers = useCallback((deviceId: string) => listDeviceUsers(db, deviceId), [db]);
  const setDeviceUser = useCallback((deviceId: string, userId: number, allowed: boolean) => protocolRef.current.setDeviceUser(deviceId, userId, allowed), []);
  const resetIdentity = useCallback((deviceId: string) => resetDeviceSecret(db, deviceId), [db]);

  const stop = useCallback(async () => {
    await invoke("network_stop_master").catch(() => undefined);
    unlistenRef.current?.();
    unlistenRef.current = null;
    unsubscribeSyncRef.current?.();
    unsubscribeSyncRef.current = null;
    try {
      localStorage.removeItem(MASTER_RUNNING_KEY);
    } catch {
      // ignoré
    }
    setRunning(false);
    setRenewed(false);
    setPairingPayload(null);
    connectionsRef.current.clear();
    protocolRef.current.reset();
  }, []);

  const start = useCallback(async () => {
    // Un seul écouteur des trames, quoi qu'il arrive : avec deux, chaque hello serait traité deux fois et la seconde
    // lecture (trame « non chiffrée ») couperait la connexion de tous les appareils.
    if (startingRef.current || unlistenRef.current) return;
    startingRef.current = true;
    setError(null);
    setStarting(true);
    try {
      // Enregistré AVANT de démarrer le serveur Rust : celui-ci commence à accepter
      // des connexions dès le retour de `network_start_master`, et un événement Tauri
      // émis avant qu'un `listen()` existe côté JS est perdu (pas de rejeu). Un Worker
      // qui se connecterait dans cette fenêtre (ex. reconnexion automatique très
      // rapide après un redémarrage du Maître) verrait sinon son `hello` jamais
      // traité — silencieux jusqu'au délai d'attente du Worker.
      const unlisten = await listen<MasterEvent>("network:master-event", (event) => {
        handleEventRef.current(event.payload);
      });
      unlistenRef.current = unlisten;

      const token = getMasterToken();
      // Port fixe (pas 0/OS) : nécessaire pour que le balayage réseau côté
      // Worker (lanScan.ts) sache sur quel port sonder chaque adresse — voir
      // CLAUDE.md, mode réseau Phase 1b. Source de vérité côté Rust.
      const defaultPort = await invoke<number>("network_default_port");
      const port = await invoke<number>("network_start_master", {
        port: defaultPort,
        token,
        masterId,
        masterName,
      });
      await pushCredentials(getCredentials());
      const host = await invoke<string>("network_local_ip");

      // Ce PC (Master) peut lui-même créer des ventes/mouvements/dépenses —
      // chaque événement local devient directement autorité (pas d'aller-
      // retour réseau nécessaire) et se diffuse à tous les Workers connectés.
      unsubscribeSyncRef.current = onSyncEvent((event) => {
        void protocolRef.current.broadcastLocalEvent(event);
      });

      setPairingPayload(new MasterPairingPayload({ masterId, masterName, host, port, token }));
      protocolRef.current.reset();
      setRunning(true);
      try {
        localStorage.setItem(MASTER_RUNNING_KEY, "1");
      } catch {
        // ignoré
      }
    } catch (err) {
      // Le listener a pu être enregistré avant qu'un `invoke` suivant n'échoue
      // (ex. port déjà utilisé) — pas de serveur fantôme dans ce cas.
      unlistenRef.current?.();
      unlistenRef.current = null;
      setError(err instanceof Error ? err.message : t("network.master.errors.startFailed"));
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }, [masterId, masterName, pushCredentials, t]);

  // Tant que le serveur tourne : vérifie chaque minute si le catalogue a changé sur ce PC
  // (produit, prix, client, utilisateur...) et prévient les appareils reliés, qui redemandent leur état.
  useEffect(() => {
    if (!running) return;
    void protocolRef.current.checkCatalogChanged();
    const timer = setInterval(() => void protocolRef.current.checkCatalogChanged(), 60_000);
    return () => clearInterval(timer);
  }, [running]);

  // Arrête le serveur Rust si le composant qui pilote cet écran est démonté
  // pendant qu'il tourne (navigation ailleurs) — évite un serveur fantôme
  // qui continue d'écouter sans plus aucun écran pour en montrer l'état.
  useEffect(() => {
    return () => {
      unlistenRef.current?.();
      unlistenRef.current = null;
      unsubscribeSyncRef.current?.();
    };
  }, []);

  return { running, starting, pairingPayload, workers, offline, revoked, error, renewed, start, stop, renewToken, revokeWorker, allowDeviceAgain, deviceUsers, setDeviceUser, resetIdentity };
}

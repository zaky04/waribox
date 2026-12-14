import type { Database } from "@gestion-boutique/database";
import { WsMessage, WsMessageTypes } from "@gestion-boutique/network";
import { isRelayDevice, setRelayDevice } from "../domain/relayGuard";
import { setDeviceUserAllowed } from "../sync/deviceAccess";
import { createMasterProtocol, type MasterProtocol } from "../sync/masterProtocol";
import { onSyncEvent, type SyncEvent } from "../sync/syncEvents";
import { enqueueOutbox, listPendingOutbox, listRejectedOutbox, markOutboxRejected, markOutboxSent } from "../sync/syncStore";
import { createWorkerSync, type WorkerSync } from "../sync/workerSync";
import { seedBusiness, type SeededBusiness } from "./seed";
import { createDevice, releaseDevices, useDevice, type TestDevice } from "./testDb";

// Un Maître et des appareils reliés complets (vraies bases SQLite, vrai protocole des deux côtés), reliés par un
// « réseau » en mémoire qu'on peut couper. `on(appareil, action)` exécute une action comme le ferait l'application :
// sur un appareil relié la garde « lecture seule » est active et ses événements passent par la file d'envoi.

export interface Relay {
  device: TestDevice;
  sync: WorkerSync;
  db: Database;
}

export async function createNetwork(seed?: (db: Database, biz: SeededBusiness) => Promise<void>) {
  const master = await createDevice("master");
  const biz = await seedBusiness(master.db!);
  await seed?.(master.db!, biz);

  const inbox = new Map<string, WsMessage[]>(); // trames en route vers chaque appareil relié
  const toMaster: Array<{ connection: string; message: WsMessage }> = [];
  const relays = new Map<string, Relay & { online: boolean; pending: Map<string, number> }>();
  const protocol: MasterProtocol = createMasterProtocol({
    db: master.db!,
    masterId: "m1",
    masterName: "Maître",
    send: (connection, message) => {
      inbox.get(connection)?.push(message);
    },
  });

  async function pump() {
    for (let turn = 0; turn < 30; turn++) {
      let moved = false;
      while (toMaster.length > 0) {
        const { connection, message } = toMaster.shift()!;
        useDevice(master);
        setRelayDevice(false);
        await protocol.handleMessage(connection, message.encode());
        await protocol.idle();
        moved = true;
      }
      for (const [connection, queue] of inbox) {
        const relay = relays.get(connection)!;
        while (queue.length > 0) {
          const message = queue.shift()!;
          useDevice(relay.device);
          setRelayDevice(true);
          const outboxId = relay.pending.get(message.correlationId);
          if (message.type === WsMessageTypes.syncAck) {
            if (outboxId != null) await markOutboxSent(relay.db, outboxId);
            await relay.sync.noteAck(message.payload.seq);
          } else if (message.type === WsMessageTypes.syncRejected) {
            if (outboxId != null) await markOutboxRejected(relay.db, outboxId, String(message.payload.reason));
            relay.sync.noteRejected();
          } else {
            relay.sync.handleMessage(message);
          }
          await relay.sync.idle();
          moved = true;
        }
      }
      if (!moved) break;
    }
    setRelayDevice(false);
  }

  /** Envoie tout ce qui attend dans la file de l'appareil (comme à la reconnexion). */
  async function flush(connection: string) {
    const relay = relays.get(connection)!;
    useDevice(relay.device);
    for (const { id, event } of await listPendingOutbox(relay.db)) {
      const message = new WsMessage({ type: WsMessageTypes.sync, payload: { event } });
      relay.pending.set(message.correlationId, id);
      toMaster.push({ connection, message });
    }
  }

  async function addRelay(connection: string): Promise<Relay> {
    const device = await createDevice(connection);
    const sync = createWorkerSync({
      db: device.db!,
      send: (message) => {
        if (!relays.get(connection)!.online) return false;
        toMaster.push({ connection, message });
        return true;
      },
    });
    const relay = { device, sync, db: device.db!, online: true, pending: new Map<string, number>() };
    relays.set(connection, relay);
    // Les parcours agissent souvent au nom de l'Admin : il est coché sur chaque appareil, comme le ferait un patron.
    useDevice(master);
    await setDeviceUserAllowed(master.db!, connection, biz.admin.id, true);
    inbox.set(connection, []);
    toMaster.push({ connection, message: new WsMessage({ type: WsMessageTypes.hello, payload: { deviceId: connection, deviceName: connection } }) });
    await pump();
    return relay;
  }

  /** Exécute une action sur le Maître ou sur un appareil relié, puis laisse circuler ce qui peut circuler. */
  async function on<T>(target: TestDevice | Relay, run: (db: Database) => Promise<T>): Promise<T> {
    const entry = [...relays.entries()].find(([, r]) => r === target);
    const device = entry ? entry[1].device : (target as TestDevice);
    useDevice(device);
    setRelayDevice(!!entry);
    const events: SyncEvent[] = [];
    const off = onSyncEvent((e) => events.push(e));
    let result: T;
    try {
      result = await run(device.db!);
    } finally {
      off();
      if (entry) {
        for (const event of events) {
          entry[1].sync.noteLocalEvent(event);
          await enqueueOutbox(entry[1].db, event);
        }
        await entry[1].sync.idle();
      }
      setRelayDevice(false);
    }
    if (entry) {
      if (entry[1].online) await flush(entry[0]);
    } else {
      for (const event of events) {
        useDevice(master);
        await protocol.broadcastLocalEvent(event);
      }
    }
    await pump();
    return result;
  }

  /** Lit un appareil (le rend actif) sans rien envoyer. */
  async function read<T>(target: TestDevice | Relay, run: (db: Database) => Promise<T>): Promise<T> {
    const device = "device" in target ? target.device : target;
    useDevice(device);
    return run(device.db!);
  }

  const connectionOf = (relay: Relay) => [...relays.entries()].find(([, r]) => r === relay)![0];

  /** Coupe ou rétablit le réseau d'un appareil ; au retour, la file d'envoi part. */
  async function setOnline(relay: Relay, online: boolean) {
    const connection = connectionOf(relay);
    relays.get(connection)!.online = online;
    if (!online) return;
    await flush(connection);
    await pump();
    await refresh(relay);
  }

  /** Le Maître signale ce qui a changé et l'appareil relié redemande son état (ce que font les minuteries). */
  async function refresh(relay: Relay) {
    useDevice(master);
    setRelayDevice(false);
    await protocol.checkCatalogChanged();
    await pump();
    useDevice(relay.device);
    setRelayDevice(true);
    await relay.sync.requestRefresh();
    await pump();
  }

  async function rejected(relay: Relay): Promise<string[]> {
    useDevice(relay.device);
    return (await listRejectedOutbox(relay.db)).map((r) => r.reason);
  }

  /** Renvoie au Maître un événement déjà envoyé (accusé perdu). */
  async function resend(relay: Relay, event: SyncEvent) {
    toMaster.push({ connection: connectionOf(relay), message: new WsMessage({ type: WsMessageTypes.sync, payload: { event } }) });
    await pump();
  }

  function dispose() {
    if (isRelayDevice()) setRelayDevice(false);
    releaseDevices();
  }

  return { master, biz, protocol, addRelay, on, read, refresh, setOnline, rejected, resend, dispose };
}

export type Network = Awaited<ReturnType<typeof createNetwork>>;

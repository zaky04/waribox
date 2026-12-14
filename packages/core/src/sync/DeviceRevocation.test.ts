import { schema } from "@gestion-boutique/database";
import { WsMessage, WsMessageTypes } from "@gestion-boutique/network";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProduct } from "../services/ProductsService";
import { getSettings } from "../services/SettingsService";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, useDevice, type TestDevice } from "../test/testDb";
import { createMasterProtocol } from "./masterProtocol";
import { wipeRelayedDevice } from "./snapshot";
import { enqueueOutbox, getLastAppliedSeq, isDeviceRevoked, listKnownDevices, listPendingOutbox, listRevokedDevices, setLastAppliedSeq, setPairedMasterId, unrevokeDevice } from "./syncStore";

// Appareil perdu ou volé : le Maître le révoque ; il ne peut plus se connecter et s'efface dès qu'il reprend contact.

describe("révocation d'un appareil relié", () => {
  let master: TestDevice;
  let biz: SeededBusiness;
  const sent: Array<{ connectionId: string; message: WsMessage }> = [];

  beforeAll(async () => {
    master = await createDevice("revoke-master");
    biz = await seedBusiness(master.db!);
  });
  afterAll(releaseDevices);

  const protocol = () => createMasterProtocol({ db: master.db!, masterId: "m1", masterName: "Maître", send: (connectionId, message) => void sent.push({ connectionId, message }) });
  const hello = (deviceId: string) => new WsMessage({ type: WsMessageTypes.hello, payload: { deviceId, deviceName: `Tel ${deviceId}` } }).encode();

  it("un appareil connecté est informé, retiré, et ne peut plus se reconnecter", async () => {
    useDevice(master);
    sent.length = 0;
    const p = protocol();
    await p.handleMessage("c1", hello("tel-volé"));
    await p.handleMessage("c2", hello("tel-ok"));
    await p.idle();
    expect(p.getWorkers().map((w) => w.deviceId).sort()).toEqual(["tel-ok", "tel-volé"]);
    sent.length = 0;

    const closed = await p.revokeDevice("tel-volé");
    expect(closed).toEqual(["c1"]);
    expect(p.getWorkers().map((w) => w.deviceId)).toEqual(["tel-ok"]);
    const notice = sent.find((s) => s.connectionId === "c1")!.message;
    expect(notice.type).toBe(WsMessageTypes.disconnect);
    expect(notice.payload.revoked).toBe(true);
    expect(sent.some((s) => s.connectionId === "c2")).toBe(false); // l'autre appareil n'est pas touché
    expect(await isDeviceRevoked(master.db!, "tel-volé")).toBe(true);
    expect((await listRevokedDevices(master.db!)).map((d) => [d.deviceId, d.name])).toEqual([["tel-volé", "Tel tel-volé"]]);

    // Reconnexion : refusée, avec le signal de révocation, et sans aucune donnée envoyée.
    sent.length = 0;
    await p.handleMessage("c3", hello("tel-volé"));
    await p.idle();
    expect(sent.length).toBe(1);
    expect(sent[0]!.message.type).toBe(WsMessageTypes.helloAck);
    expect(sent[0]!.message.payload).toMatchObject({ accepted: false, revoked: true });
    expect(p.getWorkers().map((w) => w.deviceId)).toEqual(["tel-ok"]);
  });

  it("l'autre appareil se connecte normalement, la révocation survit à un redémarrage du protocole", async () => {
    useDevice(master);
    sent.length = 0;
    const fresh = protocol(); // nouvelle instance : la liste vient de la base
    await fresh.handleMessage("c9", hello("tel-ok"));
    await fresh.idle();
    expect(sent[0]!.message.payload.accepted).toBe(true);
    sent.length = 0;
    await fresh.handleMessage("c10", hello("tel-volé"));
    await fresh.idle();
    expect(sent[0]!.message.payload.accepted).toBe(false);
  });

  it("révoquer un appareil inconnu ou hors ligne le bloque quand même ; on peut le ré-autoriser", async () => {
    useDevice(master);
    const p = protocol();
    expect(await p.revokeDevice("tel-jamais-vu")).toEqual([]);
    expect(await isDeviceRevoked(master.db!, "tel-jamais-vu")).toBe(true);
    await unrevokeDevice(master.db!, "tel-jamais-vu");
    expect(await isDeviceRevoked(master.db!, "tel-jamais-vu")).toBe(false);
    sent.length = 0;
    await p.handleMessage("c20", hello("tel-jamais-vu"));
    await p.idle();
    expect(sent[0]!.message.payload.accepted).toBe(true);
  });

  it("un appareil qui n'est plus connecté reste connu et peut être révoqué sous son nom", async () => {
    useDevice(master);
    const p = protocol();
    await p.handleMessage("c25", hello("tel-perdu"));
    await p.handleMessage("c26", new WsMessage({ type: WsMessageTypes.hello, payload: { deviceId: "tel-sonde", deviceName: "s", probe: true } }).encode());
    await p.idle();
    p.handleDisconnect("c25");
    const known = (await listKnownDevices(master.db!)).map((d) => d.deviceId);
    expect(known).toContain("tel-perdu");
    expect(known).not.toContain("tel-sonde"); // une sonde n'est pas un appareil relié

    expect(await p.revokeDevice("tel-perdu")).toEqual([]);
    expect((await listRevokedDevices(master.db!)).find((d) => d.deviceId === "tel-perdu")?.name).toBe("Tel tel-perdu");
    sent.length = 0;
    await p.handleMessage("c27", hello("tel-perdu"));
    await p.idle();
    expect(sent[0]!.message.payload).toMatchObject({ accepted: false, revoked: true });
  });

  it("la sonde d'un appareil révoqué est aussi refusée (il n'apprend rien sur le Maître)", async () => {
    useDevice(master);
    sent.length = 0;
    const p = protocol();
    await p.handleMessage("c30", new WsMessage({ type: WsMessageTypes.hello, payload: { deviceId: "tel-volé", deviceName: "x", probe: true } }).encode());
    await p.idle();
    expect(sent[0]!.message.payload.accepted).toBe(false);
  });

  it("l'appareil révoqué efface ses données, sa file d'envoi et son appairage, mais garde ses réglages", async () => {
    const stolen = await createDevice("revoke-stolen");
    const sbiz = await seedBusiness(stolen.db!);
    await createProduct(stolen.db!, { name: "Produit confidentiel", purchasePrice: 1, salePrice: 2, createdBy: sbiz.admin.id }, sbiz.admin.permissions);
    await enqueueOutbox(stolen.db!, { eventId: "e1", type: "expense.created", createdAt: new Date().toISOString(), payload: {} } as never);
    await setPairedMasterId(stolen.db!, "m1");
    await setLastAppliedSeq(stolen.db!, 42);
    await getSettings(stolen.db!); // crée la ligne de réglages
    await stolen.db!.update(schema.businessSettings).set({ backupFrequency: "weekly" }).run();
    expect((await stolen.db!.select().from(schema.products)).length).toBe(1);

    await wipeRelayedDevice(stolen.db!);

    expect(await stolen.db!.select().from(schema.products)).toEqual([]);
    expect(await stolen.db!.select().from(schema.users)).toEqual([]);
    expect(await listPendingOutbox(stolen.db!)).toEqual([]);
    expect(await getLastAppliedSeq(stolen.db!)).toBeNull();
    expect((await stolen.db!.select().from(schema.businessSettings))[0]?.backupFrequency).toBe("weekly");
  });
});

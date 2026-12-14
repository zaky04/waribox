import { schema } from "@gestion-boutique/database";
import { computeHelloProof, WsMessage, WsMessageTypes } from "@gestion-boutique/network";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, useDevice, type TestDevice } from "../test/testDb";
import { eventUserIds, listDeviceUsers, resetDeviceSecret, setDeviceUserAllowed } from "./deviceAccess";
import { createMasterProtocol } from "./masterProtocol";
import { buildSyncEvent } from "./syncEvents";

// Un appareil relié n'agit que pour les personnes autorisées sur lui, ne reçoit que leurs empreintes, et ne peut
// pas se présenter sous l'identifiant d'un autre.

describe("personnes autorisées sur un appareil relié", () => {
  let master: TestDevice;
  let biz: SeededBusiness;
  const sent: Array<{ connectionId: string; message: WsMessage }> = [];
  const nonce = "aa".repeat(16);
  const cnonce = "bb".repeat(16);

  beforeAll(async () => {
    master = await createDevice("device-access");
    biz = await seedBusiness(master.db!);
  });
  afterAll(releaseDevices);

  const protocol = () => createMasterProtocol({ db: master.db!, masterId: "m1", masterName: "Maître", send: (connectionId, message) => void sent.push({ connectionId, message }) });
  const hello = (deviceId: string, extra: Record<string, unknown> = {}) =>
    new WsMessage({ type: WsMessageTypes.hello, payload: { deviceId, deviceName: deviceId, ...extra } }).encode();
  const lastOf = (type: string) => sent.filter((s) => s.message.type === type).at(-1)!.message;

  it("par défaut : les comptes d'administration sont exclus, les autres autorisés", async () => {
    useDevice(master);
    const users = await listDeviceUsers(master.db!, "tel-1");
    expect(users.some((u) => u.sensitive)).toBe(true);
    expect(users.some((u) => !u.sensitive)).toBe(true);
    expect(users.every((u) => u.allowed === !u.sensitive)).toBe(true);
  });

  it("l'instantané ne porte que les empreintes des personnes autorisées, et suit les cases cochées", async () => {
    useDevice(master);
    const users = await listDeviceUsers(master.db!, "tel-1");
    const admin = users.find((u) => u.sensitive)!;
    await master.db!.update(schema.users).set({ passwordHash: "h", pinHash: "p" }).run();
    const p = protocol();
    sent.length = 0;
    await p.handleMessage("c1", hello("tel-1"));
    await p.idle();
    const received = () => (lastOf(WsMessageTypes.snapshotResponse).payload.snapshot as { users: Array<{ id: number; passwordHash: string | null; pinHash: string | null }> }).users;
    for (const u of users) {
      const row = received().find((r) => r.id === u.userId)!;
      expect(row.passwordHash).toBe(u.allowed ? "h" : null);
      expect(row.pinHash === null).toBe(!u.allowed);
    }

    sent.length = 0;
    await p.setDeviceUser("tel-1", admin.userId, true);
    expect(sent.map((s) => s.message.type)).toEqual([WsMessageTypes.catalogChanged]);
    await p.handleMessage("c1", new WsMessage({ type: WsMessageTypes.snapshotRequest, payload: { knownHashes: {} } }).encode());
    await p.idle();
    expect(received().find((r) => r.id === admin.userId)!.passwordHash).toBe("h");
    await setDeviceUserAllowed(master.db!, "tel-1", admin.userId, false);
  });

  it("un événement au nom d'une personne non autorisée est refusé, et son PIN de session n'est pas défié", async () => {
    useDevice(master);
    const users = await listDeviceUsers(master.db!, "tel-2");
    const admin = users.find((u) => u.sensitive)!;
    const seller = users.find((u) => !u.sensitive)!;
    const p = protocol();
    await p.handleMessage("c2", hello("tel-2"));
    const send = async (userId: number, actorId?: number) => {
      sent.length = 0;
      const event = buildSyncEvent("expense.created", { expense: { syncId: `e-${userId}-${actorId ?? 0}`, userId } }, { actorId });
      await p.handleMessage("c2", new WsMessage({ type: WsMessageTypes.sync, payload: { event } }).encode());
      await p.idle();
      return String(sent.find((s) => s.message.type === WsMessageTypes.syncRejected)?.message.payload.reason ?? "");
    };
    const refused = /n'est pas autorisée|is not allowed/;
    expect(await send(admin.userId)).toMatch(refused);
    expect(await send(seller.userId, admin.userId)).toMatch(refused);
    expect(await send(seller.userId)).not.toMatch(refused);

    sent.length = 0;
    await p.handleMessage("c2", new WsMessage({ type: WsMessageTypes.pinChallenge, payload: { approverId: admin.userId } }).encode());
    await p.idle();
    expect(lastOf(WsMessageTypes.pinChallengeResult).payload).toMatchObject({ ok: false });
    expect(String(lastOf(WsMessageTypes.pinChallengeResult).payload.error)).toMatch(refused);
  });

  it("contrôle aussi la demande jointe à une approbation", () => {
    const event = buildSyncEvent("approvalRequest.created", { request: { requestedBy: 2, payload: JSON.stringify({ input: { userId: 1 } }) } });
    expect(eventUserIds(event).sort()).toEqual([1, 2]);
  });

  it("un identifiant déjà confirmé exige le secret de l'appareil, jusqu'à réinitialisation", async () => {
    useDevice(master);
    const p = protocol();
    const connect = async (connectionId: string, deviceProof?: string) => {
      sent.length = 0;
      await p.handleMessage(connectionId, hello("tel-patron", { cnonce, ...(deviceProof ? { deviceProof } : {}) }), { serverNonce: nonce });
      await p.idle();
      return lastOf(WsMessageTypes.helloAck).payload;
    };
    const secret = (await connect("a")).deviceSecret as string;
    expect(secret).toMatch(/^[0-9a-f]{32}$/);
    // Tant que rien n'est prouvé, le même secret est remis (ancienne version de l'appli).
    expect((await connect("b")).deviceSecret).toBe(secret);
    const proof = await computeHelloProof(secret, nonce, cnonce, "tel-patron");
    expect(await connect("c", proof)).toMatchObject({ accepted: true });
    expect(lastOf(WsMessageTypes.helloAck).payload.deviceSecret).toBeUndefined();
    // Un autre téléphone qui emprunte cet identifiant : refusé, sans secret ni accès.
    expect(await connect("d")).toMatchObject({ accepted: false });
    expect(await connect("e", "faux")).toMatchObject({ accepted: false });
    expect(p.getWorkers().some((w) => w.connectionId === "d" || w.connectionId === "e")).toBe(false);
    await resetDeviceSecret(master.db!, "tel-patron");
    expect(await connect("f")).toMatchObject({ accepted: true });
  });

  it("un nouvel employé est autorisé d'office", async () => {
    useDevice(master);
    const seller = (await listDeviceUsers(master.db!, "tel-1")).find((u) => !u.sensitive)!;
    const row = await master.db!.select().from(schema.users).where(eq(schema.users.id, seller.userId)).get();
    const { id: _id, syncId: _sync, ...copy } = row! as typeof row & { syncId?: string };
    const created = await master.db!.insert(schema.users).values({ ...copy!, username: "nouveau", email: null, fullName: "Nouveau" }).returning({ id: schema.users.id }).get();
    expect((await listDeviceUsers(master.db!, "tel-1")).find((u) => u.userId === created!.id)!.allowed).toBe(true);
    expect(biz).toBeTruthy();
  });
});

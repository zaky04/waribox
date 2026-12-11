import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { computeHelloProof, FrameChannel, randomNonceHex } from "./frameCrypto";
import { SecureSocket } from "./secureSocket";

// Test de bout en bout : un faux Maître WebSocket (Node, RFC 6455 minimal) qui joue le rôle du serveur Rust — défi,
// vérification de la preuve, canal chiffré — contre le VRAI SecureSocket de l'appareil relié.

const TOKEN = "0123456789abcdef0123456789abcdef";
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(text: string): Buffer {
  const payload = Buffer.from(text);
  const n = payload.length;
  const header = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 127]), Buffer.alloc(4), Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])]);
  return Buffer.concat([header, payload]);
}

// Lit les trames texte (masquées) envoyées par le client.
function readFrames(state: { buf: Buffer }, chunk: Buffer, onText: (t: string) => void, onClose: () => void): void {
  state.buf = Buffer.concat([state.buf, chunk]);
  for (;;) {
    const b = state.buf;
    if (b.length < 2) return;
    const opcode = b[0]! & 0x0f;
    let len = b[1]! & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (b.length < 4) return;
      len = b.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (b.length < 10) return;
      len = b.readUInt32BE(6);
      offset = 10;
    }
    if (b.length < offset + 4 + len) return;
    const mask = b.subarray(offset, offset + 4);
    const data = Buffer.from(b.subarray(offset + 4, offset + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ mask[i % 4]!;
    state.buf = b.subarray(offset + 4 + len);
    if (opcode === 8) return onClose();
    if (opcode === 1) onText(data.toString("utf8"));
  }
}

interface FakeMaster {
  url: string;
  received: string[]; // messages en clair reçus (après déchiffrement)
  rawFrames: string[]; // trames telles qu'elles circulent
  closed: Promise<void>;
  server: Server;
}

/** `mode` : « honest » (jeton correct) ; « wrong-token » (ne connaît pas le jeton) ; « plaintext » (répond en clair). */
async function startMaster(mode: "honest" | "wrong-token" | "plaintext" = "honest"): Promise<FakeMaster> {
  const received: string[] = [];
  const rawFrames: string[] = [];
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  const server = createServer();
  server.on("upgrade", (req, socket: Duplex) => {
    const key = req.headers["sec-websocket-key"] as string;
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash("sha1").update(key + GUID).digest("base64")}\r\n\r\n`);
    const serverNonce = randomNonceHex();
    socket.write(frame(JSON.stringify({ type: "challenge", payload: { nonce: serverNonce, protocolVersion: 2 } })));
    const state = { buf: Buffer.alloc(0) };
    let channel: FrameChannel | null = null;
    let queue: Promise<unknown> = Promise.resolve();
    socket.on("close", () => resolveClosed());
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) =>
      readFrames(
        state,
        chunk,
        (text) => {
          rawFrames.push(text);
          queue = queue.then(async () => {
            try {
              if (!channel) {
                const hello = JSON.parse(text) as { type: string; payload: { deviceId: string; cnonce: string; proof: string; token?: string } };
                // Le serveur Rust recalcule la preuve : même formule.
                const expected = await computeHelloProof(TOKEN, serverNonce, hello.payload.cnonce, hello.payload.deviceId);
                if (hello.type !== "hello" || hello.payload.proof !== expected || hello.payload.token !== undefined) return void socket.destroy();
                received.push(text);
                if (mode === "plaintext") return void socket.write(frame(JSON.stringify({ type: "helloAck", payload: { accepted: true } })));
                channel = await FrameChannel.create(mode === "wrong-token" ? "0".repeat(32) : TOKEN, serverNonce, hello.payload.cnonce, "master");
                socket.write(frame(await channel.seal(JSON.stringify({ type: "helloAck", payload: { accepted: true, masterName: "Maître test" } }))));
              } else {
                const plain = await channel.open(text);
                received.push(plain);
                socket.write(frame(await channel.seal(JSON.stringify({ type: "echo", payload: { of: JSON.parse(plain).type } }))));
              }
            } catch {
              socket.destroy();
            }
          });
        },
        () => socket.end(),
      ),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `ws://127.0.0.1:${port}`, received, rawFrames, closed, server };
}

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function connect(url: string, token = TOKEN) {
  const socket = new SecureSocket(url, token);
  const messages: string[] = [];
  const errors: string[] = [];
  let closed = false;
  socket.onopen = () => socket.send(JSON.stringify({ type: "hello", payload: { deviceId: "tel-1", deviceName: "Tablette", token, protocolVersion: 1 } }));
  socket.onmessage = (e) => messages.push(e.data);
  socket.onerror = (r) => errors.push(r ?? "erreur");
  socket.onclose = () => (closed = true);
  const waitFor = async (cond: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 15));
    return cond();
  };
  return { socket, messages, errors, isClosed: () => closed, waitFor };
}

describe("appareil relié ↔ Maître chiffré (bout en bout)", () => {
  it("poignée de main, réponse chiffrée du Maître, échanges dans les deux sens", async () => {
    const master = await startMaster();
    servers.push(master.server);
    const c = connect(master.url);
    expect(await c.waitFor(() => c.messages.length === 1)).toBe(true);
    expect(JSON.parse(c.messages[0]!)).toEqual({ type: "helloAck", payload: { accepted: true, masterName: "Maître test" } });

    c.socket.send(JSON.stringify({ type: "sync", payload: { montant: 1234.5, nom: "Café ✓" } }));
    c.socket.send(JSON.stringify({ type: "ping", payload: {} }));
    expect(await c.waitFor(() => c.messages.length === 3)).toBe(true);
    expect(c.messages.slice(1).map((m) => JSON.parse(m).payload.of)).toEqual(["sync", "ping"]); // dans l'ordre
    expect(master.received.slice(1).map((m) => JSON.parse(m).type)).toEqual(["sync", "ping"]);
    expect(JSON.parse(master.received[1]!).payload.nom).toBe("Café ✓");
    c.socket.close();
  });

  it("le jeton ne circule jamais ; le hello porte une preuve, le reste est chiffré", async () => {
    const master = await startMaster();
    servers.push(master.server);
    const c = connect(master.url);
    await c.waitFor(() => c.messages.length === 1);
    c.socket.send(JSON.stringify({ type: "sync", payload: { secret: "donnees-commerciales-secretes" } }));
    await c.waitFor(() => c.messages.length === 2);
    const wire = master.rawFrames.join("\n");
    expect(wire).not.toContain(TOKEN);
    expect(wire).not.toContain("donnees-commerciales-secretes");
    const hello = JSON.parse(master.rawFrames[0]!);
    expect(hello.payload.token).toBeUndefined();
    expect(hello.payload.proof).toMatch(/^[0-9a-f]{64}$/);
    expect(hello.payload.protocolVersion).toBe(2);
    expect(JSON.parse(master.rawFrames[1]!).type).toBe("enc");
    c.socket.close();
  });

  it("un mauvais jeton est refusé par le Maître (preuve incorrecte), sans rien révéler", async () => {
    const master = await startMaster();
    servers.push(master.server);
    const c = connect(master.url, "f".repeat(32));
    await master.closed;
    expect(c.messages).toEqual([]);
    expect(master.received).toEqual([]);
  });

  it("un faux Maître qui ne connaît pas le jeton est détecté : sa réponse ne se déchiffre pas", async () => {
    const master = await startMaster("wrong-token");
    servers.push(master.server);
    const c = connect(master.url);
    expect(await c.waitFor(() => c.errors.length > 0)).toBe(true);
    expect(c.messages).toEqual([]); // rien n'est remonté à l'application
    expect(await c.waitFor(() => c.isClosed())).toBe(true);
  });

  it("un Maître qui répond en clair (ancien protocole ou interposé) est refusé", async () => {
    const master = await startMaster("plaintext");
    servers.push(master.server);
    const c = connect(master.url);
    expect(await c.waitFor(() => c.errors.length > 0)).toBe(true);
    expect(c.messages).toEqual([]);
  });

  it("le premier message doit être le hello", async () => {
    const master = await startMaster();
    servers.push(master.server);
    const socket = new SecureSocket(master.url, TOKEN);
    const errors: string[] = [];
    socket.onerror = (r) => errors.push(r ?? "");
    socket.onopen = () => socket.send(JSON.stringify({ type: "sync", payload: {} }));
    const end = Date.now() + 3000;
    while (errors.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 15));
    expect(errors.length).toBeGreaterThan(0);
    expect(master.received).toEqual([]);
  });
});

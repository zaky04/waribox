import { describe, expect, it } from "vitest";
import { computeHelloProof, FrameChannel, FrameError, hasFrameCrypto, hmacSha256Hex, randomNonceHex } from "./frameCrypto";

const TOKEN = "0123456789abcdef0123456789abcdef";
const SN = "aa".repeat(16);
const CN = "bb".repeat(16);

async function pair(token = TOKEN) {
  return { master: await FrameChannel.create(token, SN, CN, "master"), worker: await FrameChannel.create(token, SN, CN, "worker") };
}

describe("preuve du jeton", () => {
  it("HMAC-SHA256 conforme au vecteur de test RFC 4231 (le serveur Rust vérifie le même)", async () => {
    expect(await hmacSha256Hex("Jefe", "what do ya want for nothing?")).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  });

  it("dépend du jeton, des deux nonces et de l'appareil", async () => {
    const base = await computeHelloProof(TOKEN, SN, CN, "tel-1");
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await computeHelloProof(TOKEN, SN, CN, "tel-1")).toBe(base);
    expect(await computeHelloProof("autre-jeton", SN, CN, "tel-1")).not.toBe(base);
    expect(await computeHelloProof(TOKEN, "cc".repeat(16), CN, "tel-1")).not.toBe(base);
    expect(await computeHelloProof(TOKEN, SN, "cc".repeat(16), "tel-1")).not.toBe(base);
    expect(await computeHelloProof(TOKEN, SN, CN, "tel-2")).not.toBe(base);
  });

  it("le jeton n'apparaît jamais dans la preuve", async () => {
    expect(await computeHelloProof(TOKEN, SN, CN, "tel-1")).not.toContain(TOKEN);
  });
});

describe("canal chiffré", () => {
  it("WebCrypto est disponible dans l'environnement de test, les nonces sont aléatoires", () => {
    expect(hasFrameCrypto()).toBe(true);
    expect(randomNonceHex()).toMatch(/^[0-9a-f]{32}$/);
    expect(randomNonceHex()).not.toBe(randomNonceHex());
  });

  it("aller-retour dans les deux sens, accents et JSON compris", async () => {
    const { master, worker } = await pair();
    const hello = JSON.stringify({ type: "helloAck", payload: { nom: "Café « Chez Awa » ✓" } });
    expect(await worker.open(await master.seal(hello))).toBe(hello);
    const event = JSON.stringify({ type: "sync", payload: { montant: 1234.5 } });
    expect(await master.open(await worker.seal(event))).toBe(event);
  });

  it("la trame ne contient ni le texte clair ni le jeton", async () => {
    const { master } = await pair();
    const frame = await master.seal("secret-business-data");
    expect(frame).not.toContain("secret-business-data");
    expect(frame).not.toContain(TOKEN);
    expect(JSON.parse(frame).type).toBe("enc");
  });

  it("une trame modifiée est refusée", async () => {
    const { master, worker } = await pair();
    const frame = JSON.parse(await master.seal("bonjour"));
    const bytes = Uint8Array.from(atob(frame.payload.d), (c) => c.charCodeAt(0));
    bytes[0] = bytes[0]! ^ 1;
    frame.payload.d = btoa(String.fromCharCode(...bytes));
    await expect(worker.open(JSON.stringify(frame))).rejects.toBeInstanceOf(FrameError);
  });

  it("une trame rejouée, ou arrivée dans le désordre, est refusée", async () => {
    const { master, worker } = await pair();
    const first = await master.seal("un");
    const second = await master.seal("deux");
    const third = await master.seal("trois");
    await expect(worker.open(second)).rejects.toBeInstanceOf(FrameError); // saute la première
    expect(await worker.open(first)).toBe("un");
    await expect(worker.open(first)).rejects.toBeInstanceOf(FrameError); // rejeu
    expect(await worker.open(second)).toBe("deux");
    expect(await worker.open(third)).toBe("trois");
  });

  it("une trame renvoyée dans le mauvais sens est refusée (pas de réflexion)", async () => {
    const { master, worker } = await pair();
    const fromMaster = await master.seal("réponse");
    await expect(master.open(fromMaster)).rejects.toBeInstanceOf(FrameError);
    void worker;
  });

  it("un mauvais jeton ou de mauvaises nonces ne peuvent rien lire", async () => {
    const { master } = await pair();
    const frame = await master.seal("secret");
    const wrongToken = await FrameChannel.create("0".repeat(32), SN, CN, "worker");
    await expect(wrongToken.open(frame)).rejects.toBeInstanceOf(FrameError);
    const wrongNonce = await FrameChannel.create(TOKEN, "cc".repeat(16), CN, "worker");
    await expect(wrongNonce.open(frame)).rejects.toBeInstanceOf(FrameError);
  });

  it("du texte non chiffré ou illisible est refusé", async () => {
    const { worker } = await pair();
    await expect(worker.open('{"type":"helloAck","payload":{"accepted":true}}')).rejects.toBeInstanceOf(FrameError);
    await expect(worker.open("pas du json")).rejects.toBeInstanceOf(FrameError);
    await expect(worker.open('{"type":"enc","payload":{"c":0,"d":"!!!"}}')).rejects.toBeInstanceOf(FrameError);
  });

  it("des envois simultanés restent dans l'ordre et se rouvrent tous", async () => {
    const { master, worker } = await pair();
    const frames = await Promise.all(Array.from({ length: 30 }, (_, i) => master.seal(`message ${i}`)));
    const opened: string[] = [];
    for (const f of frames) opened.push(await worker.open(f));
    expect(opened).toEqual(Array.from({ length: 30 }, (_, i) => `message ${i}`));
  });

  it("après un échec, le canal reste utilisable pour la trame suivante attendue", async () => {
    const { master, worker } = await pair();
    const first = await master.seal("un");
    await expect(worker.open("pas du json")).rejects.toBeInstanceOf(FrameError);
    expect(await worker.open(first)).toBe("un");
  });

  it("gros message (instantané) : plusieurs centaines de Ko", async () => {
    const { master, worker } = await pair();
    const big = JSON.stringify({ rows: Array.from({ length: 5000 }, (_, i) => ({ id: i, name: `Produit ${i} é`, price: i * 1.5 })) });
    expect(big.length).toBeGreaterThan(200_000);
    expect(await worker.open(await master.seal(big))).toBe(big);
  });
});

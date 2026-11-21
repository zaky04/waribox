// Chiffrement des échanges du mode réseau (protocole version 2).
//
// Le canal est un WebSocket `ws://` en clair : un navigateur ne peut pas valider un certificat TLS auto-signé. Le
// SECRET est donc le jeton de pairage (128 bits aléatoires, vu par QR) et il ne circule plus jamais sur le réseau :
//   1. le Maître envoie un défi (`challenge` : nonce aléatoire) dès l'ouverture ;
//   2. l'appareil relié répond par un `hello` portant sa propre nonce et une PREUVE, HMAC-SHA256(jeton, défi…) — le
//      serveur Rust la recalcule ; un enregistrement du hello ne se rejoue pas (nonce du Maître à usage unique) ;
//   3. les deux côtés dérivent une clé de session (HKDF-SHA256 du jeton, salée par les deux nonces) ; TOUT le reste
//      — y compris la réponse du Maître — circule chiffré et authentifié (AES-256-GCM), avec un compteur par sens :
//      une trame rejouée, retardée, réordonnée ou modifiée est refusée, et la réponse chiffrée du Maître prouve qu'il
//      connaît le jeton (un faux Maître ne peut pas la produire).
// Le serveur Rust ne lit que le tout premier message (hello) ; il relaie le reste tel quel, donc chiffré.

export const FRAME_PROTOCOL_VERSION = 2;

export class FrameError extends Error {}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new FrameError("WebCrypto indisponible (contexte non sécurisé)");
  return s;
}

/** Le chiffrement est utilisable ici (WebCrypto n'existe que dans un contexte sécurisé : https ou localhost). */
export function hasFrameCrypto(): boolean {
  return !!globalThis.crypto?.subtle;
}

export function randomNonceHex(bytes = 16): string {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  if (!/^([0-9a-f]{2})+$/i.test(hex)) throw new FrameError("nonce invalide");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    throw new FrameError("base64 invalide");
  }
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** HMAC-SHA256 en hexadécimal (clé et message en texte UTF-8). */
export async function hmacSha256Hex(key: string, data: string): Promise<string> {
  const k = await subtle().importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(new Uint8Array(await subtle().sign("HMAC", k, encoder.encode(data))));
}

/** Preuve de connaissance du jeton, envoyée dans le hello à la place du jeton. Le serveur Rust la recalcule à l'identique. */
export function computeHelloProof(token: string, serverNonce: string, clientNonce: string, deviceId: string): Promise<string> {
  return hmacSha256Hex(token, `waribox-hello|${serverNonce}|${clientNonce}|${deviceId}`);
}

export type FrameRole = "master" | "worker";

// Octet de sens : un même compteur ne produit jamais le même IV dans les deux sens.
const DIR_TO_MASTER = 1;
const DIR_TO_WORKER = 2;

/** Canal chiffré d'une connexion (un par appareil relié côté Maître, un seul côté appareil relié). */
export class FrameChannel {
  private sendCounter = 0;
  private receiveCounter = 0;
  private sendChain: Promise<unknown> = Promise.resolve();
  private receiveChain: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly key: CryptoKey,
    private readonly salt: Uint8Array,
    private readonly role: FrameRole,
  ) {}

  static async create(token: string, serverNonce: string, clientNonce: string, role: FrameRole): Promise<FrameChannel> {
    const salt = new Uint8Array([...fromHex(serverNonce), ...fromHex(clientNonce)]);
    const base = await subtle().importKey("raw", encoder.encode(token), "HKDF", false, ["deriveKey"]);
    const key = await subtle().deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("waribox-v2 frames") },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    return new FrameChannel(key, salt, role);
  }

  private sendDirection(): number {
    return this.role === "worker" ? DIR_TO_MASTER : DIR_TO_WORKER;
  }

  private params(direction: number, counter: number): AesGcmParams {
    const iv = new Uint8Array(12);
    iv[0] = direction;
    new DataView(iv.buffer).setBigUint64(4, BigInt(counter));
    return { name: "AES-GCM", iv, additionalData: new Uint8Array([...this.salt, direction]) };
  }

  /** Chiffre un message ; renvoie la trame à envoyer. Les appels sont sérialisés : l'ordre d'appel est l'ordre des compteurs. */
  seal(plaintext: string): Promise<string> {
    const run = async () => {
      const counter = this.sendCounter++;
      const data = new Uint8Array(await subtle().encrypt(this.params(this.sendDirection(), counter), this.key, encoder.encode(plaintext)));
      return JSON.stringify({ type: "enc", payload: { c: counter, d: toBase64(data) } });
    };
    const result = this.sendChain.then(run, run);
    this.sendChain = result.catch(() => undefined);
    return result;
  }

  /** Déchiffre une trame reçue ; lève FrameError si elle est altérée, rejouée, hors d'ordre ou d'un mauvais sens. */
  open(raw: string): Promise<string> {
    const run = async () => {
      let envelope: { type?: unknown; payload?: { c?: unknown; d?: unknown } };
      try {
        envelope = JSON.parse(raw);
      } catch {
        throw new FrameError("trame illisible");
      }
      const counter = envelope.payload?.c;
      const data = envelope.payload?.d;
      if (envelope.type !== "enc" || typeof counter !== "number" || typeof data !== "string") throw new FrameError("trame non chiffrée");
      if (counter !== this.receiveCounter) throw new FrameError("compteur inattendu (trame rejouée ou perdue)");
      const direction = this.role === "worker" ? DIR_TO_WORKER : DIR_TO_MASTER;
      let plain: ArrayBuffer;
      try {
        plain = await subtle().decrypt(this.params(direction, counter), this.key, fromBase64(data));
      } catch {
        throw new FrameError("trame altérée ou clé incorrecte");
      }
      this.receiveCounter++;
      return decoder.decode(plain);
    };
    const result = this.receiveChain.then(run, run);
    this.receiveChain = result.catch(() => undefined);
    return result;
  }
}

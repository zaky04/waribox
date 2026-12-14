import { computeHelloProof, FrameChannel, hasFrameCrypto, randomNonceHex } from "./frameCrypto";

// WebSocket qui parle le protocole chiffré (version 2, voir frameCrypto.ts) tout en
// ayant la même forme qu'un WebSocket pour le code qui l'utilise (`readyState`, `send(texte)`, `onopen`, `onmessage`,
// `onclose`, `close()`). Ce que l'appelant envoie et reçoit est le texte clair d'un message ; ici :
//  - `onopen` n'est appelé qu'une fois le DÉFI du Maître reçu (c'est le moment d'envoyer le hello) ;
//  - le premier `send` doit être le hello : le jeton en est retiré et remplacé par une preuve liée au défi ;
//  - tout le reste est chiffré à l'envoi et déchiffré à la réception ; une trame invalide coupe la connexion.
export class SecureSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((reason?: string) => void) | null = null;

  private readonly ws: WebSocket;
  private serverNonce: string | null = null;
  private channel: FrameChannel | null = null;
  private outgoing: Promise<unknown> = Promise.resolve();

  constructor(url: string, private readonly token: string) {
    if (!hasFrameCrypto()) throw new Error("no-crypto");
    this.ws = new WebSocket(url);
    this.ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      if (this.serverNonce === null) {
        // Le tout premier message du Maître doit être son défi.
        try {
          const v = JSON.parse(event.data) as { type?: string; payload?: { nonce?: unknown } };
          const nonce = v.payload?.nonce;
          if (v.type !== "challenge" || typeof nonce !== "string" || !/^[0-9a-f]{32}$/.test(nonce)) throw new Error("défi invalide");
          this.serverNonce = nonce;
        } catch {
          this.fail("protocole non reconnu");
          return;
        }
        this.onopen?.();
        return;
      }
      if (!this.channel) {
        this.fail("trame avant le hello");
        return;
      }
      const channel = this.channel;
      void channel
        .open(event.data)
        .then((text) => this.onmessage?.({ data: text }))
        .catch(() => this.fail("trame invalide"));
    };
    this.ws.onclose = () => this.onclose?.();
    this.ws.onerror = () => this.onerror?.();
  }

  /** Comme un WebSocket : CONNECTING (0) tant que le défi n'est pas arrivé, puis l'état réel. */
  get readyState(): number {
    return this.serverNonce === null && this.ws.readyState === WebSocket.OPEN ? WebSocket.CONNECTING : this.ws.readyState;
  }

  send(text: string): void {
    this.outgoing = this.outgoing.then(() => this.sendNow(text)).catch(() => this.fail("envoi impossible"));
  }

  close(): void {
    this.ws.close();
  }

  private fail(reason: string): void {
    this.onerror?.(reason);
    this.ws.close();
  }

  private async sendNow(text: string): Promise<void> {
    if (this.ws.readyState !== WebSocket.OPEN || this.serverNonce === null) return;
    if (this.channel === null) {
      // Premier message : le hello, en clair mais SANS le jeton.
      const hello = JSON.parse(text) as { type: string; payload?: Record<string, unknown> };
      if (hello.type !== "hello" || typeof hello.payload?.deviceId !== "string") throw new Error("le premier message doit être le hello");
      // Ni le jeton ni le secret de l'appareil ne partent : seulement des preuves liées au défi.
      const { token: _removed, deviceSecret, ...rest } = hello.payload;
      const clientNonce = randomNonceHex();
      const proof = await computeHelloProof(this.token, this.serverNonce, clientNonce, hello.payload.deviceId);
      this.channel = await FrameChannel.create(this.token, this.serverNonce, clientNonce, "worker");
      const deviceProof =
        typeof deviceSecret === "string" ? await computeHelloProof(deviceSecret, this.serverNonce, clientNonce, hello.payload.deviceId) : undefined;
      this.ws.send(JSON.stringify({ ...hello, payload: { ...rest, protocolVersion: 2, cnonce: clientNonce, proof, ...(deviceProof ? { deviceProof } : {}) } }));
      return;
    }
    this.ws.send(await this.channel.seal(text));
  }
}

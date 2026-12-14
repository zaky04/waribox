import { computeHelloProof, randomNonceHex } from "../protocol/frameCrypto";

// Code de jumelage du Maître : le code actuel, et les anciens gardés UNIQUEMENT pour prévenir un appareil révoqué
// (le serveur Rust n'accepte un ancien code que de sa part, voir `hello_accepted`).

export interface PairingCredentials {
  token: string;
  retiredTokens: string[];
}

export const MAX_RETIRED_TOKENS = 5;

export function newPairingToken(): string {
  return randomNonceHex(16);
}

export function rotatePairingToken(current: PairingCredentials): PairingCredentials {
  return { token: newPairingToken(), retiredTokens: [current.token, ...current.retiredTokens].slice(0, MAX_RETIRED_TOKENS) };
}

/** Code avec lequel ce hello a été signé (actuel ou ancien) : c'est lui qui chiffre la connexion. `null` si aucun. */
export async function findHelloToken(rawHello: string, serverNonce: string, credentials: PairingCredentials): Promise<string | null> {
  const payload = (JSON.parse(rawHello) as { payload?: { deviceId?: unknown; cnonce?: unknown; proof?: unknown } }).payload;
  const { deviceId, cnonce, proof } = payload ?? {};
  if (typeof deviceId !== "string" || typeof cnonce !== "string" || typeof proof !== "string") return null;
  for (const token of [credentials.token, ...credentials.retiredTokens]) {
    if ((await computeHelloProof(token, serverNonce, cnonce, deviceId)) === proof) return token;
  }
  return null;
}

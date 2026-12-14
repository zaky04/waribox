import { describe, expect, it } from "vitest";
import { computeHelloProof } from "../protocol/frameCrypto";
import { findHelloToken, MAX_RETIRED_TOKENS, newPairingToken, rotatePairingToken } from "./pairingCredentials";

const serverNonce = "aa".repeat(16);
const cnonce = "bb".repeat(16);
const hello = async (token: string) =>
  JSON.stringify({ type: "hello", payload: { deviceId: "tel-1", cnonce, proof: await computeHelloProof(token, serverNonce, cnonce, "tel-1") } });

describe("code de jumelage", () => {
  it("un nouveau code remplace l'ancien, gardé à part", () => {
    const first = { token: newPairingToken(), retiredTokens: [] };
    const second = rotatePairingToken(first);
    expect(second.token).toMatch(/^[0-9a-f]{32}$/);
    expect(second.token).not.toBe(first.token);
    expect(second.retiredTokens).toEqual([first.token]);

    let current = second;
    for (let i = 0; i < 10; i++) current = rotatePairingToken(current);
    expect(current.retiredTokens).toHaveLength(MAX_RETIRED_TOKENS);
    expect(current.retiredTokens).not.toContain(current.token);
  });

  it("retrouve le code qui a signé un hello, actuel ou ancien", async () => {
    const before = { token: newPairingToken(), retiredTokens: [] };
    const after = rotatePairingToken(before);
    expect(await findHelloToken(await hello(after.token), serverNonce, after)).toBe(after.token);
    expect(await findHelloToken(await hello(before.token), serverNonce, after)).toBe(before.token);
    expect(await findHelloToken(await hello(newPairingToken()), serverNonce, after)).toBeNull();
    expect(await findHelloToken('{"type":"hello"}', serverNonce, after)).toBeNull();
  });
});

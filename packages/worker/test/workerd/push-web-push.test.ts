/// <reference types="@cloudflare/vitest-plugin/types" />
import { describe, expect, test } from "vitest";

import { importVapidKeys, postPush } from "../../src/push/web-push";

const base64url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
};

const vapidKeys = async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  return importVapidKeys({
    privateJwk: (await crypto.subtle.exportKey(
      "jwk",
      pair.privateKey
    )) as JsonWebKey,
    publicKey: base64url(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer
      )
    ),
  });
};

describe("Web Push fetch options in workerd", () => {
  // workerd rejects `redirect: "error"` with a TypeError before any request is made; this test
  // uses the real fetch so that regression cannot hide behind a stub.
  test("an unreachable endpoint fails with a network error, not a fetch option TypeError", async () => {
    let failure: unknown;
    try {
      await postPush(
        { keys: null, url: "https://127.0.0.1:1/push" },
        { "@type": "PushVerification", verificationCode: "code" },
        await vapidKeys(),
        "mailto:ops@example.test"
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(TypeError);
    expect(String(failure)).not.toMatch(/redirect/iu);
  });
});

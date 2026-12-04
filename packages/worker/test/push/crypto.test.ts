import { describe, expect, test } from "vitest";

import { base64url, decodeBase64url } from "../../src/encoding";
import { encrypt } from "../../src/push/crypto";

const encoder = new TextEncoder();

describe("Web Push encryption", () => {
  test("reproduces the RFC 8291 Appendix A ciphertext byte for byte", async () => {
    const plaintext = Uint8Array.from(
      encoder.encode("When I grow up, I want to be a watermelon")
    );
    const uaPublicKey = decodeBase64url(
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
    );
    const authSecret = decodeBase64url("BTBZMqHH6r4Tts7J_aSIgg");
    const applicationServerPublicKey = decodeBase64url(
      "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"
    );
    const applicationServerPrivateKey = await crypto.subtle.importKey(
      "jwk",
      {
        crv: "P-256",
        d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
        kty: "EC",
        x: base64url(Uint8Array.from(applicationServerPublicKey.slice(1, 33))),
        y: base64url(Uint8Array.from(applicationServerPublicKey.slice(33, 65))),
      },
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"]
    );

    const encrypted = await encrypt(
      plaintext,
      uaPublicKey,
      authSecret,
      applicationServerPrivateKey,
      applicationServerPublicKey,
      decodeBase64url("DGv6ra1nlYgDCS1FRnbzlw")
    );

    expect(base64url(encrypted)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
    );
  });

  test("enforces the 4096-byte Web Push body boundary", async () => {
    const keyPair = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"]
    )) as CryptoKeyPair;
    const publicKey = new Uint8Array(
      (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer
    );
    const authSecret = new Uint8Array(16);
    const salt = new Uint8Array(16);

    await expect(
      encrypt(
        new Uint8Array(3993),
        publicKey,
        authSecret,
        keyPair.privateKey,
        publicKey,
        salt
      )
    ).resolves.toHaveLength(4096);

    await expect(
      encrypt(
        new Uint8Array(3994),
        publicKey,
        authSecret,
        keyPair.privateKey,
        publicKey,
        salt
      )
    ).rejects.toThrow("exceeds 3993 bytes");
  });
});

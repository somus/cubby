// Web Push encryption (RFC 8291) and VAPID signing on Workers WebCrypto, with no npm crypto. Verified
// on a deployed Worker, 2026-10-13: RFC 8291 Appendix A reproduces byte for byte (P-256 ECDH and
// HKDF-SHA256 `deriveBits`, AES-128-GCM); ES256 `sign` returns the raw 64-byte r||s that JWS needs,
// with no DER conversion; `exportKey("raw")` gives the 65-byte point. P-256 public keys import as
// raw, jwk or spki for ECDH and as raw for ECDSA; private keys round-trip as jwk and pkcs8. An
// exported ECDH JWK imports as an ECDSA key only once its `key_ops` is stripped. The whole suite
// takes under 1 ms of CPU.
import { concatBytes } from "@cubby/mime";

const encoder = new TextEncoder();

/** The most JSON one aes128gcm record carries in a 4096-byte Web Push message (RFC 8291 §4). */
export const MAX_WEB_PUSH_PLAINTEXT_BYTES = 3993;
const P256_PUBLIC_KEY_BYTES = 65;
const AUTH_SECRET_BYTES = 16;
const SALT_BYTES = 16;

const utf8 = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(encoder.encode(value));

// workers-types currently spells the standard ECDH `public` member as `$public`.
const ecdhParameters = (publicKey: CryptoKey): SubtleCryptoDeriveKeyAlgorithm =>
  ({
    name: "ECDH",
    public: publicKey,
  }) as unknown as SubtleCryptoDeriveKeyAlgorithm;

const deriveHkdf = async (
  salt: Uint8Array<ArrayBuffer>,
  inputKeyMaterial: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  length: number
): Promise<Uint8Array<ArrayBuffer>> => {
  const key = await crypto.subtle.importKey(
    "raw",
    inputKeyMaterial,
    "HKDF",
    false,
    ["deriveBits"]
  );
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { hash: "SHA-256", info, name: "HKDF", salt },
      key,
      length * 8
    )
  );
};

const assertPublicKey = (key: Uint8Array<ArrayBuffer>, name: string): void => {
  if (key.byteLength !== P256_PUBLIC_KEY_BYTES || key[0] !== 4) {
    throw new TypeError(`${name} must be a 65-byte uncompressed P-256 key`);
  }
};

/** RFC 8291 and RFC 8188 aes128gcm encoding, restricted to one Web Push record. */
export const encrypt = async (
  plaintext: Uint8Array<ArrayBuffer>,
  uaPubRaw: Uint8Array<ArrayBuffer>,
  authSecret: Uint8Array<ArrayBuffer>,
  asPriv: CryptoKey,
  asPubRaw: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> => {
  if (plaintext.byteLength > MAX_WEB_PUSH_PLAINTEXT_BYTES) {
    throw new RangeError(
      `Web Push plaintext exceeds ${MAX_WEB_PUSH_PLAINTEXT_BYTES} bytes`
    );
  }
  assertPublicKey(uaPubRaw, "User agent public key");
  assertPublicKey(asPubRaw, "Application server public key");
  if (authSecret.byteLength !== AUTH_SECRET_BYTES) {
    throw new TypeError("Web Push auth secret must be 16 bytes");
  }
  if (salt.byteLength !== SALT_BYTES) {
    throw new TypeError("Web Push salt must be 16 bytes");
  }

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    uaPubRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(ecdhParameters(uaPublicKey), asPriv, 256)
  );
  const keyInfo = concatBytes([utf8("WebPush: info\0"), uaPubRaw, asPubRaw]);
  const inputKeyMaterial = await deriveHkdf(
    authSecret,
    sharedSecret,
    keyInfo,
    32
  );
  const contentEncryptionKey = await deriveHkdf(
    salt,
    inputKeyMaterial,
    utf8("Content-Encoding: aes128gcm\0"),
    16
  );
  const nonce = await deriveHkdf(
    salt,
    inputKeyMaterial,
    utf8("Content-Encoding: nonce\0"),
    12
  );
  const padded = concatBytes([plaintext, new Uint8Array([2])]);
  const aesKey = await crypto.subtle.importKey(
    "raw",
    contentEncryptionKey,
    "AES-GCM",
    false,
    ["encrypt"]
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ iv: nonce, name: "AES-GCM" }, aesKey, padded)
  );
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, 4096);
  return concatBytes([
    salt,
    recordSize,
    new Uint8Array([asPubRaw.byteLength]),
    asPubRaw,
    ciphertext,
  ]);
};

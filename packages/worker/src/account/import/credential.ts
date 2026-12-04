// The pull import's stored password: sealed with AES-GCM under a key derived from `BACKUP_KEY` and
// bound to its Account and Import, kept in the Account's own storage (never in env, which a live
// Durable Object does not see change), and deleted when the Import ends or after 7 days. It is
// never logged, and leaves the Account only sealed: the import queue's consumer reads it with the
// `credential` step and opens it with `BACKUP_KEY` for the login (ADR 0051). No client is ever
// given it.

import { base64url, fromBase64url } from "../../encoding";

const VERSION = "v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * A key of its own for import credentials, derived with HKDF from the 256-bit `BACKUP_KEY`, so a
 * sealed password and a backup frame never share a key.
 */
const credentialKey = async (secret: string): Promise<CryptoKey> => {
  const raw = fromBase64url(secret.trim().replace(/[=]+$/u, ""));
  if (raw.length !== 32) {
    throw new Error("BACKUP_KEY must be a base64-encoded 256-bit key");
  }
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      hash: "SHA-256",
      info: encoder.encode("cubby import credential v1"),
      name: "HKDF",
      salt: new Uint8Array(32),
    },
    base,
    { length: 256, name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
};

const bound = (accountId: string, importId: string): Uint8Array =>
  encoder.encode(`${accountId}|${importId}`);

/** `v1.<iv>.<ciphertext>`, base64url. */
export const sealPassword = async (
  secret: string,
  accountId: string,
  importId: string,
  password: string
): Promise<string> => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    {
      additionalData: bound(accountId, importId),
      iv,
      name: "AES-GCM",
    },
    await credentialKey(secret),
    encoder.encode(password)
  );
  return [VERSION, base64url(iv), base64url(new Uint8Array(sealed))].join(".");
};

/** The password `sealPassword` sealed for this Account and Import; throws on any other input. */
export const openPassword = async (
  secret: string,
  accountId: string,
  importId: string,
  sealed: string
): Promise<string> => {
  const [version, iv, body] = sealed.split(".");
  if (version !== VERSION || iv === undefined || body === undefined) {
    throw new Error("unknown credential format");
  }
  const plain = await crypto.subtle.decrypt(
    {
      additionalData: bound(accountId, importId),
      iv: fromBase64url(iv),
      name: "AES-GCM",
    },
    await credentialKey(secret),
    fromBase64url(body)
  );
  return decoder.decode(plain);
};

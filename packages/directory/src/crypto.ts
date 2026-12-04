// The async half of credential handling.
// WebCrypto digests are async, and a Durable Object transaction must not await. The Directory DO
// therefore generates and hashes secrets here, before it enters a DirectoryStore transaction, and
// the store only ever sees hashes.
import { base32, randomBytes } from "./ids";

const APP_PASSWORD_BYTES = 20;
const SESSION_TOKEN_BYTES = 32;
const WS_TICKET_BYTES = 16;
const GROUP = 8;

const encoder = new TextEncoder();

/** Lowercase hex SHA-256 of the UTF-8 encoding of `text`. */
export const sha256Hex = async (text: string): Promise<string> => {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(text))
  );
  let hex = "";
  for (const byte of digest) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
};

/**
 * The canonical form of a presented secret: lowercase with group separators and spaces removed, so
 * a User may type an app password as shown, in capitals or without dashes.
 */
export const canonicalSecret = (secret: string): string =>
  secret.replaceAll(/[\s-]/gu, "").toLowerCase();

/** The lookup key the Directory stores for a presented app password or session token. */
export const hashSecret = (secret: string): Promise<string> =>
  sha256Hex(canonicalSecret(secret));

/**
 * The fingerprint an Idempotency-Key is bound to: method, path and the SHA-256 of the body. A replay
 * with the same key and a different fingerprint is refused.
 */
export const idempotencyFingerprint = async (
  method: string,
  path: string,
  body: string
): Promise<string> =>
  `${method.toUpperCase()} ${path} ${await sha256Hex(body)}`;

export interface IssuedSecret {
  /** Shown to the holder once; never stored. */
  secret: string;
  /** SHA-256 hex of the canonical secret; what the Directory stores. */
  hash: string;
}

/** 20 random bytes as 32 base32 characters in four groups of eight, with its hash. */
export const newAppPassword = async (): Promise<IssuedSecret> => {
  const raw = base32(randomBytes(APP_PASSWORD_BYTES));
  const groups: string[] = [];
  for (let i = 0; i < raw.length; i += GROUP) {
    groups.push(raw.slice(i, i + GROUP));
  }
  return { hash: await sha256Hex(raw), secret: groups.join("-") };
};

/** 32 random bytes as base32, with its hash. */
export const newSessionToken = async (): Promise<IssuedSecret> => {
  const secret = base32(randomBytes(SESSION_TOKEN_BYTES));
  return { hash: await sha256Hex(secret), secret };
};

/** A single-use 128-bit WebSocket ticket. Stored as issued: it lives 60 s and is deleted on use. */
export const newWsTicket = (): string => base32(randomBytes(WS_TICKET_BYTES));

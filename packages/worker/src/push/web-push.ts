import { base64url, decodeBase64url } from "../encoding";
import { withTimeout } from "../timeout";
import { encrypt } from "./crypto";

const encoder = new TextEncoder();
const FETCH_TIMEOUT_MS = 10_000;
const JSON_BODY_LIMIT = 4096;

const utf8 = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(encoder.encode(value));

export interface PushTarget {
  url: string;
  keys: { p256dh: string; auth: string } | null;
}

export interface VapidKeys {
  publicKey: string;
  privateJwk: JsonWebKey;
}

interface VapidSigningKeys {
  publicKey: string;
  privateKey: CryptoKey;
}

const jsonBytes = (value: unknown): Uint8Array<ArrayBuffer> => {
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError("Web Push payload must be JSON serializable");
  }
  return utf8(json);
};

/** Imports the server key once for a batch; JWT claims and signatures remain per request. */
export const importVapidKeys = async (
  vapid: VapidKeys
): Promise<VapidSigningKeys> => {
  const publicKey = decodeBase64url(vapid.publicKey);
  if (publicKey.byteLength !== 65 || publicKey[0] !== 4) {
    throw new TypeError(
      "VAPID public key must be a 65-byte uncompressed P-256 key"
    );
  }
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    vapid.privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  return { privateKey, publicKey: vapid.publicKey };
};

const createVapidAuthorization = async (
  audience: string,
  vapid: VapidSigningKeys,
  subject: string
): Promise<string> => {
  const header = base64url(utf8(JSON.stringify({ alg: "ES256", typ: "JWT" })));
  const claims = base64url(
    utf8(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
        sub: subject,
      })
    )
  );
  const signingInput = utf8(`${header}.${claims}`);
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { hash: "SHA-256", name: "ECDSA" },
      vapid.privateKey,
      signingInput
    )
  );
  return `vapid t=${header}.${claims}.${base64url(signature)}, k=${vapid.publicKey}`;
};

/** Performs one Web Push POST. Retry and subscription lifecycle policy belongs to the Push hub. */
export const postPush = async (
  target: PushTarget,
  payload: unknown,
  vapid: VapidSigningKeys,
  subject: string,
  urgency?: string
): Promise<{ status: number }> => {
  const url = new URL(target.url);
  if (url.protocol !== "https:") {
    throw new TypeError("Web Push endpoint must use HTTPS");
  }

  const headers = new Headers({
    Authorization: await createVapidAuthorization(url.origin, vapid, subject),
    TTL: "86400",
  });
  // RFC 8030 §5.3; an EmailPush takes its EmailPushConfig's (draft-ietf-jmap-emailpush-03 §4).
  if (urgency !== undefined) {
    headers.set("Urgency", urgency);
  }
  const serialized = jsonBytes(payload);
  let body: Uint8Array<ArrayBuffer>;
  if (target.keys === null) {
    if (serialized.byteLength > JSON_BODY_LIMIT) {
      throw new RangeError(
        `Unencrypted push payload exceeds ${JSON_BODY_LIMIT} bytes`
      );
    }
    body = serialized;
    headers.set("Content-Type", "application/json");
  } else {
    const uaPublicKey = decodeBase64url(target.keys.p256dh);
    const authSecret = decodeBase64url(target.keys.auth);
    const applicationServerKeys = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"]
    )) as CryptoKeyPair;
    const applicationServerPublicKey = new Uint8Array(
      (await crypto.subtle.exportKey(
        "raw",
        applicationServerKeys.publicKey
      )) as ArrayBuffer
    );
    const salt = crypto.getRandomValues(new Uint8Array(16));
    body = await encrypt(
      serialized,
      uaPublicKey,
      authSecret,
      applicationServerKeys.privateKey,
      applicationServerPublicKey,
      salt
    );
    headers.set("Content-Encoding", "aes128gcm");
    headers.set("Content-Type", "application/octet-stream");
  }

  const response = await withTimeout(FETCH_TIMEOUT_MS, (signal) =>
    fetch(url, {
      body,
      headers,
      method: "POST",
      // workerd rejects `redirect: "error"`. With "manual" a 3xx is returned as-is and the hub
      // treats every non-2xx status as a failed post; redirects are never followed.
      redirect: "manual",
      signal,
    })
  );
  await response.body?.cancel();
  return { status: response.status };
};

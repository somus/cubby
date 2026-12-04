// The capability a cross-Account COPY or MOVE carries from the source to the target (ADR 0040):
// the source Account, having checked the caller reads the Mailbox, signs which of its messages
// the caller may copy, for a minute; the target checks it before it reads any of them from R2.
// The key is derived with HKDF from the internal marker, which every Account object holds.
import { hex, sha256Base32 } from "../encoding";

/** How long a capability holds: one `copyIn` call's preparation, with room to spare. */
const CAPABILITY_MS = 60_000;

/** What the source signed: its message hashes, sorted and unique, until `expires`. */
export interface CopyCapability {
  hashes: string[];
  expires: number;
  mac: string;
}

/** Who and what a capability is for. */
interface CapabilityScope {
  sourceAccountId: string;
  mailboxId: string;
  userId: string | null;
}

const encoder = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();

/** The HMAC key of `marker`, derived once per isolate. */
const keyOf = (marker: string): Promise<CryptoKey> => {
  let key = keys.get(marker);
  if (key === undefined) {
    key = (async () => {
      const base = await crypto.subtle.importKey(
        "raw",
        encoder.encode(marker),
        "HKDF",
        false,
        ["deriveKey"]
      );
      return crypto.subtle.deriveKey(
        {
          hash: "SHA-256",
          info: encoder.encode("cubby imap copy capability v1"),
          name: "HKDF",
          salt: new Uint8Array(),
        },
        base,
        { hash: "SHA-256", name: "HMAC" },
        false,
        ["sign", "verify"]
      );
    })();
    keys.set(marker, key);
  }
  return key;
};

/** The bytes a capability's MAC covers. */
const signed = async (
  scope: CapabilityScope,
  hashes: readonly string[],
  expires: number
): Promise<Uint8Array> =>
  encoder.encode(
    [
      scope.sourceAccountId,
      scope.mailboxId,
      scope.userId ?? "",
      String(expires),
      await sha256Base32(encoder.encode(hashes.join("\n"))),
    ].join("\n")
  );

/** The source's capability over `hashes` for the caller in `scope`. */
export const issueCapability = async (
  marker: string,
  scope: CapabilityScope,
  hashes: readonly string[],
  now: number
): Promise<CopyCapability> => {
  const sorted = [...new Set(hashes)].toSorted();
  const expires = now + CAPABILITY_MS;
  const mac = await crypto.subtle.sign(
    "HMAC",
    await keyOf(marker),
    await signed(scope, sorted, expires)
  );
  return { expires, hashes: sorted, mac: hex(mac) };
};

/**
 * Whether `capability` lets the caller in `scope` copy every one of `hashes`: its MAC checks out,
 * it has not expired, and it names each hash.
 */
export const capabilityAllows = async (
  marker: string,
  scope: CapabilityScope,
  capability: CopyCapability | undefined,
  hashes: readonly string[],
  now: number
): Promise<boolean> => {
  if (
    capability === undefined ||
    capability.expires < now ||
    !/^[0-9a-f]{64}$/u.test(capability.mac)
  ) {
    return false;
  }
  const named = new Set(capability.hashes);
  if (!hashes.every((hash) => named.has(hash))) {
    return false;
  }
  const mac = new Uint8Array(
    capability.mac.match(/../gu)?.map((pair) => Number.parseInt(pair, 16)) ?? []
  );
  return crypto.subtle.verify(
    "HMAC",
    await keyOf(marker),
    mac,
    await signed(scope, capability.hashes, capability.expires)
  );
};

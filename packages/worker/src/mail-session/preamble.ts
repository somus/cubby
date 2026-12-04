// The line a service-binding caller of the `connect()` handler sends before any IMAP or SMTP byte:
// a binding carries no client address or transport security, so the caller asserts them here
// beside `IMAP_PREAMBLE_SECRET`, a secret of its own that no client holds, one for both protocols.
// Its own module, so the bridge Worker bundles nothing else of Cubby.

/** What a trusted caller asserts of the connection it forwards. */
export interface Forwarded {
  secure: boolean;
  remoteAddress: string | null;
  source: "binding" | "bridge";
  /** When the TLS relay's certificate expires, in epoch ms, as the relay reports it; else null. */
  certExpiresAt: number | null;
}

/** The line's first word, as the IMAP bridge first sent it; SMTP's connections carry it too. */
const PREAMBLE = "CUBBY-IMAP";

const encoder = new TextEncoder();

/**
 * Whether two secrets are equal, in time that does not depend on where they differ: both are
 * hashed first, so `timingSafeEqual` compares equal lengths. An empty expected secret matches
 * nothing.
 */
export const sameSecret = async (
  given: string,
  expected: string | undefined
): Promise<boolean> => {
  if (!expected) {
    return false;
  }
  const [a, b] = await Promise.all(
    [given, expected].map((value) =>
      crypto.subtle.digest("SHA-256", encoder.encode(value))
    )
  );
  return crypto.subtle.timingSafeEqual(a as ArrayBuffer, b as ArrayBuffer);
};

const IPV4 =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;

/**
 * The address as an IPv4 or IPv6 literal, else null: anything else would share a rate-limit key
 * with other connections (`user` the IP-less keys, `""` everyone).
 */
export const ipAddress = (value: unknown): string | null => {
  if (typeof value !== "string" || value.length > 45) {
    return null;
  }
  if (IPV4.test(value)) {
    return value;
  }
  return value.includes(":") &&
    /^[\d.:a-f]+$/iu.test(value) &&
    URL.canParse(`http://[${value}]/`)
    ? value.toLowerCase()
    : null;
};

export const preamble = (secret: string, forwarded: Forwarded): string =>
  `${PREAMBLE} ${secret} ${JSON.stringify(forwarded)}\r\n`;

/** The forwarded facts of a preamble line (without its line break); null when it is not one. */
export const parsePreamble = async (
  line: string,
  secret: string | undefined
): Promise<Forwarded | null> => {
  const [word, given, ...rest] = line.split(" ");
  if (word !== PREAMBLE || !(await sameSecret(given ?? "", secret))) {
    return null;
  }
  try {
    const value = JSON.parse(rest.join(" ")) as Partial<Forwarded>;
    return typeof value.secure === "boolean" &&
      (value.source === "binding" || value.source === "bridge")
      ? {
          certExpiresAt: Number.isSafeInteger(value.certExpiresAt)
            ? (value.certExpiresAt as number)
            : null,
          remoteAddress: ipAddress(value.remoteAddress),
          secure: value.secure,
          source: value.source,
        }
      : null;
  } catch {
    return null;
  }
};

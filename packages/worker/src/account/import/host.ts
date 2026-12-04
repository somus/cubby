// Which hosts the pull import may connect to. Workers `connect()` itself refuses private and
// Cloudflare addresses in production; this check refuses them by name or literal before anything is
// stored, so a client learns at once, and holds where the platform's block does not (local workerd
// allows private addresses). A name is not resolved here: what it resolves to is left to the
// platform's block.
import type { Env } from "../../env";

type Range = readonly [string, number];

/** Not routable on the internet: RFC 6890 special-purpose blocks, multicast and reserved. */
const PRIVATE_V4: readonly Range[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

/** Cloudflare's published ranges (https://www.cloudflare.com/ips-v4, read 2026-10-15). */
const CLOUDFLARE_V4: readonly Range[] = [
  ["173.245.48.0", 20],
  ["103.21.244.0", 22],
  ["103.22.200.0", 22],
  ["103.31.4.0", 22],
  ["141.101.64.0", 18],
  ["108.162.192.0", 18],
  ["190.93.240.0", 20],
  ["188.114.96.0", 20],
  ["197.234.240.0", 22],
  ["198.41.128.0", 17],
  ["162.158.0.0", 15],
  ["104.16.0.0", 13],
  ["104.24.0.0", 14],
  ["172.64.0.0", 13],
  ["131.0.72.0", 22],
];

/**
 * Not routable, or reaching IPv4 by a route the check cannot follow: IPv4-compatible (`::/96`,
 * unspecified and loopback with it), local-use NAT64, discard, Teredo, documentation, 6to4, unique
 * local, link-local, site-local and multicast.
 */
const PRIVATE_V6: readonly Range[] = [
  ["::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 32],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
];

/** Cloudflare's published ranges (https://www.cloudflare.com/ips-v6, read 2026-10-15). */
const CLOUDFLARE_V6: readonly Range[] = [
  ["2400:cb00::", 32],
  ["2606:4700::", 32],
  ["2803:f800::", 32],
  ["2405:b500::", 32],
  ["2405:8100::", 32],
  ["2a06:98c0::", 29],
  ["2c0f:f248::", 32],
];

/** Names that never leave the local network (RFC 6761, RFC 8375 and common private suffixes). */
const PRIVATE_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "intranet",
  "home.arpa",
  "lan",
  "corp",
];

const V4 =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/u;
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/u;

/** Addresses are compared as numbers; a prefix is the quotient by 2 to the power of the host bits. */
const prefixOf = (value: bigint, hostBits: number): bigint =>
  value / 2n ** BigInt(hostBits);

const V4_SPACE = 2n ** 32n;

const v4Number = (address: string): bigint =>
  address
    .split(".")
    .reduce((value, part) => value * 256n + BigInt(Number(part)), 0n);

const groupsOf = (part: string | undefined): string[] =>
  part === undefined || part === "" ? [] : part.split(":");

/** An IPv6 literal with a dotted IPv4 tail rewritten as two hex groups; null for a bad tail. */
const withoutDottedTail = (address: string): string | null => {
  const dotted = /^(?<head>.*:)(?<v4>\d+\.[\d.]+)$/u.exec(address)?.groups;
  if (dotted?.head === undefined || dotted.v4 === undefined) {
    return address;
  }
  if (!V4.test(dotted.v4)) {
    return null;
  }
  const v4 = Number(v4Number(dotted.v4));
  return `${dotted.head}${Math.floor(v4 / 65_536).toString(16)}:${(v4 % 65_536).toString(16)}`;
};

/** An IPv6 literal's eight groups, with a dotted IPv4 tail as two; null when it is not one. */
const v6Groups = (address: string): string[] | null => {
  const text = withoutDottedTail(address);
  const halves = text?.split("::") ?? [];
  const head = groupsOf(halves[0]);
  const rest = groupsOf(halves[1]);
  const missing = 8 - head.length - rest.length;
  const valid =
    halves.length === 2 ? missing >= 0 : halves.length === 1 && missing === 0;
  return valid
    ? [...head, ...Array.from({ length: missing }, () => "0"), ...rest]
    : null;
};

/** The 128-bit value of an IPv6 literal, or null when it is not one. */
const v6Number = (address: string): bigint | null => {
  const groups = v6Groups(address);
  return groups?.every((group) => /^[0-9a-f]{1,4}$/u.test(group))
    ? groups.reduce(
        (total, group) => total * 65_536n + BigInt(Number.parseInt(group, 16)),
        0n
      )
    : null;
};

/** The top 96 bits of IPv4-mapped and of NAT64 (RFC 6052) addresses. */
const MAPPED = prefixOf(v6Number("::ffff:0.0.0.0") ?? 0n, 32);
const NAT64 = prefixOf(v6Number("64:ff9b::") ?? 0n, 32);

const inRanges = (
  value: bigint,
  bits: number,
  ranges: readonly Range[],
  parse: (address: string) => bigint | null
): boolean =>
  ranges.some(([base, prefix]) => {
    const start = parse(base);
    return (
      start !== null &&
      prefixOf(value, bits - prefix) === prefixOf(start, bits - prefix)
    );
  });

/** Why the pull may not connect to an IPv4 literal, or null. */
const refuseV4 = (value: bigint, allowPrivate: boolean): string | null => {
  if (inRanges(value, 32, CLOUDFLARE_V4, v4Number)) {
    return "Cloudflare's own addresses are refused";
  }
  return !allowPrivate && inRanges(value, 32, PRIVATE_V4, v4Number)
    ? "private, loopback and link-local addresses are refused"
    : null;
};

/** Why the pull may not connect to an IPv6 literal, or null. */
const refuseV6 = (bare: string, allowPrivate: boolean): string | null => {
  const value = v6Number(bare);
  if (value === null) {
    return "not a valid IPv6 address";
  }
  // An IPv4-mapped (::ffff:a.b.c.d) or NAT64 (64:ff9b::a.b.c.d) address reaches its IPv4 address.
  const upper = prefixOf(value, 32);
  if (upper === MAPPED || upper === NAT64) {
    return refuseV4(value % V4_SPACE, allowPrivate);
  }
  if (inRanges(value, 128, CLOUDFLARE_V6, v6Number)) {
    return "Cloudflare's own addresses are refused";
  }
  return !allowPrivate && inRanges(value, 128, PRIVATE_V6, v6Number)
    ? "private, loopback and link-local addresses are refused"
    : null;
};

const isLocalName = (name: string): boolean =>
  PRIVATE_SUFFIXES.some(
    (suffix) => name === suffix || name.endsWith(`.${suffix}`)
  );

/** Why the pull may not connect to a host name, or null. */
const refuseName = (name: string, allowPrivate: boolean): string | null => {
  const labels = name.split(".");
  const valid =
    name.length <= 253 &&
    labels.every((label) => LABEL.test(label)) &&
    (allowPrivate || labels.length >= 2) &&
    !/^\d+$/u.test(labels.at(-1) ?? "");
  if (!valid) {
    return "the host must be a DNS name or an IP address";
  }
  return !allowPrivate && isLocalName(name)
    ? "names on the local network are refused"
    : null;
};

/**
 * Why the pull may not connect to `host`, or null when it may. `host` is lowercased with no trailing
 * dot. A name must be a DNS name under a public-looking suffix; an address must be a canonical IPv4
 * dotted quad or an IPv6 literal, so a decimal or hex spelling of a private address is refused too.
 * `allowPrivate` is the test-only escape (`importPrivateHostsAllowed`); Cloudflare's own ranges are
 * refused even then.
 */
export const refuseImportHost = (
  host: string,
  allowPrivate: boolean
): string | null => {
  const bare =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (V4.test(bare)) {
    return refuseV4(v4Number(bare), allowPrivate);
  }
  return bare.includes(":")
    ? refuseV6(bare, allowPrivate)
    : refuseName(bare, allowPrivate);
};

/**
 * The test-only escape: a `wrangler dev` started with `IMPORT_ALLOW_PRIVATE_HOSTS=1` may pull from a
 * private host (the Dovecot fixture on 127.0.0.1). It holds only in the `dev` environment, so a
 * deployed Worker never honours it.
 */
export const importPrivateHostsAllowed = (
  env: Pick<Env, "ENVIRONMENT" | "IMPORT_ALLOW_PRIVATE_HOSTS">
): boolean =>
  env.ENVIRONMENT === "dev" && env.IMPORT_ALLOW_PRIVATE_HOSTS === "1";

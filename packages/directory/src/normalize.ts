// Address and Domain normalization.
import { InvalidArguments, Result } from "@cubby/result";

export interface NormalizedAddress {
  /** `local@domain`, the Address primary key. */
  address: string;
  localPart: string;
  /** Punycode hostname. */
  domain: string;
}

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/u;
// RFC 5322 dot-atom text; quoted local parts are not accepted.
const LOCAL =
  /^[a-z0-9!#$%&'*/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*/=?^_`{|}~-]+)*$/u;
const MAX_LOCAL = 64;
const MAX_DOMAIN = 253;

const invalid = (description: string) =>
  Result.err(new InvalidArguments({ description }));

/** Lowercases a hostname and converts IDN labels to punycode. */
export const normalizeDomain = (
  input: string
): Result<string, InvalidArguments> => {
  const trimmed = input.trim().replace(/\.$/u, "");
  if (trimmed === "" || /[\s/?#@:\\%[\]]/u.test(trimmed)) {
    return invalid(`not a hostname: ${input}`);
  }
  let hostname: string;
  try {
    // WHATWG URL parsing lowercases and applies IDNA (punycode) in Workers and Node alike.
    ({ hostname } = new URL(`http://${trimmed}`));
  } catch {
    return invalid(`not a hostname: ${input}`);
  }
  const labels = hostname.split(".");
  // An all-digit last label is an IPv4 literal (URL parsing has already canonicalized forms such as
  // 0x7f.1); no top-level domain is numeric. IPv6 literals never get here: ':' and brackets are refused.
  if (/^\d+$/u.test(labels.at(-1) ?? "")) {
    return invalid(`IP literals are not hostnames: ${input}`);
  }
  if (
    hostname.length > MAX_DOMAIN ||
    labels.length < 2 ||
    !labels.every((label) => LABEL.test(label))
  ) {
    return invalid(`not a hostname: ${input}`);
  }
  return Result.ok(hostname);
};

/**
 * Normalizes `local@domain`: lowercases both parts, converts the domain to punycode and rejects
 * non-ASCII local parts (SMTPUTF8 is not supported). With `stripTag` a `+tag` is removed, for lookups
 * of envelope recipients and login names; without it a `+` is refused, so no stored Address has one.
 */
export const normalizeAddress = (
  input: string,
  options: { stripTag?: boolean } = {}
): Result<NormalizedAddress, InvalidArguments> => {
  const at = input.lastIndexOf("@");
  if (at <= 0) {
    return invalid(`not an address: ${input}`);
  }
  const rawLocal = input.slice(0, at).trim();
  // oxlint-disable-next-line no-control-regex -- the check is for anything outside printable ASCII
  if (/[^!-~]/u.test(rawLocal)) {
    return invalid(`local part must be ASCII: ${input}`);
  }
  const plus = rawLocal.indexOf("+");
  if (plus !== -1 && options.stripTag !== true) {
    return invalid(`an Address cannot contain "+": ${input}`);
  }
  const localPart = (
    plus === -1 ? rawLocal : rawLocal.slice(0, plus)
  ).toLowerCase();
  if (localPart.length > MAX_LOCAL || !LOCAL.test(localPart)) {
    return invalid(`not an address: ${input}`);
  }
  const domain = normalizeDomain(input.slice(at + 1));
  if (domain.isErr()) {
    return invalid(`not an address: ${input}`);
  }
  return Result.ok({
    address: `${localPart}@${domain.value}`,
    domain: domain.value,
    localPart,
  });
};

/**
 * The Basic login name rule, shared by the Worker edge and the Directory: any Address of the User's
 * Personal Account, normalized with its `+tag` stripped, so `alice+phone@example.com` logs in as
 * `alice@example.com`.
 */
export const normalizeLoginName = (
  input: string
): Result<NormalizedAddress, InvalidArguments> =>
  normalizeAddress(input, { stripTag: true });

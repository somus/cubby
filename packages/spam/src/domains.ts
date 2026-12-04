import { parse } from "tldts";

import { decodeLabel, encodeLabel } from "./punycode";

const ACE_PREFIX = "xn--";
const NON_ASCII = /[^\p{ASCII}]/u;

// Full stops UTS #46 maps to "." (U+FF0E and U+FF61 also fold to these under NFKC).
const IDEOGRAPHIC_DOTS = /[。．｡]/gu;

/**
 * The UTS #46 mapping that matters here: NFKC (full-width and compatibility forms),
 * ideographic full stops as label separators, lowercase, no trailing dot.
 */
const clean = (domain: string): string =>
  domain
    .normalize("NFKC")
    .replaceAll(IDEOGRAPHIC_DOTS, ".")
    .trim()
    .toLowerCase()
    .replace(/\.+$/u, "");

/** Lowercase ASCII form with IDN labels as `xn--`; what DNS and the stores use. */
export const asciiDomain = (domain: string): string =>
  clean(domain)
    .split(".")
    .map((label) =>
      NON_ASCII.test(label) ? `${ACE_PREFIX}${encodeLabel(label)}` : label
    )
    .join(".");

/** Lowercase Unicode form with `xn--` labels decoded; what look-alike checks compare. */
export const unicodeDomain = (domain: string): string =>
  clean(domain)
    .split(".")
    .map((label) =>
      label.startsWith(ACE_PREFIX)
        ? (decodeLabel(label.slice(ACE_PREFIX.length)) ?? label)
        : label
    )
    .join(".");

/** The domain part of an address, in ASCII form; null when there is none. */
export const addressDomain = (address: string): string | null => {
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) {
    return null;
  }
  return asciiDomain(address.slice(at + 1));
};

/** Local part of an address, lowercased; null when there is no `@`. */
export const addressLocal = (address: string): string | null => {
  const at = address.lastIndexOf("@");
  return at <= 0 ? null : address.slice(0, at).toLowerCase();
};

/**
 * The registrable domain (one label under a Public Suffix List ICANN suffix), in ASCII
 * form; null for IP addresses and names that cannot be registered. With `privateDomains`, the
 * list's private suffixes count too, so a tenant of a hosting platform is its own organization.
 */
export const registrableDomain = (
  host: string,
  { privateDomains = false } = {}
): string | null => {
  const result = parse(asciiDomain(host), {
    allowPrivateDomains: privateDomains,
  });
  const listed =
    result.isIcann === true || (privateDomains && result.isPrivate === true);
  return result.isIp === true || !listed ? null : result.domain;
};

/** True when both names share a registrable domain (relaxed DMARC-style alignment). */
export const sameOrganization = (a: string, b: string): boolean => {
  const ra = registrableDomain(a);
  return ra !== null && ra === registrableDomain(b);
};

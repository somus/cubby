import { addressDomain, unicodeDomain } from "../domains";
import { DEFAULT_WEIGHTS, NO_SIGNAL } from "../weights";
import type { SignalResult, SpamWeights } from "../weights";

/**
 * Free-mail providers: a contact at one of these says nothing about other senders
 * there, so they never match at domain level. Exact addresses still match.
 */
export const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  "163.com",
  "aol.com",
  "fastmail.com",
  "gmail.com",
  "gmx.com",
  "gmx.de",
  "googlemail.com",
  "hey.com",
  "hotmail.com",
  "icloud.com",
  "live.com",
  "mail.ru",
  "me.com",
  "msn.com",
  "outlook.com",
  "proton.me",
  "protonmail.com",
  "qq.com",
  "yahoo.com",
  "yandex.com",
  "ymail.com",
  "zoho.com",
]);

/**
 * Read access to the Account's `contacts` table (address, domain, lastSeen, source).
 * Keys are lowercase; domains are passed in ASCII form and, for IDNs, also in Unicode.
 */
export interface ContactsReader {
  /** True when an address or a domain appears in `contacts`. */
  has: (addressOrDomain: string) => boolean;
  /** Look-alike candidates for this From domain; must include it if it is itself known. */
  domains: (fromDomain: string | null) => Iterable<string>;
}

/**
 * From address in `contacts`, or its domain when that is not a free-mail provider:
 * `contact` (-4).
 */
export const relationshipSignal = (
  fromAddress: string | null,
  contacts: ContactsReader,
  weights: Readonly<SpamWeights> = DEFAULT_WEIGHTS
): SignalResult => {
  if (fromAddress === null) {
    return NO_SIGNAL;
  }
  const address = fromAddress.toLowerCase();
  if (contacts.has(address)) {
    return { points: weights.contact, reason: "From address is a contact" };
  }
  const domain = addressDomain(address);
  if (
    domain !== null &&
    !FREE_MAIL_DOMAINS.has(domain) &&
    (contacts.has(domain) || contacts.has(unicodeDomain(domain)))
  ) {
    return {
      points: weights.contact,
      reason: `From domain ${domain} is a contact domain`,
    };
  }
  return NO_SIGNAL;
};

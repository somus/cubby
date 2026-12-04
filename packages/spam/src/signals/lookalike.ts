import { version as tldtsVersion } from "tldts/package.json";

import { skeleton } from "../confusables";
import { asciiDomain, registrableDomain, unicodeDomain } from "../domains";
import { CONFUSABLES_VERSION } from "../generated/confusables";
import { DEFAULT_WEIGHTS, NO_SIGNAL } from "../weights";
import type { SignalResult, SpamWeights } from "../weights";

/** Versions of the data used to compute persisted domain skeleton keys. */
export const DOMAIN_SKELETONS_FINGERPRINT = `${CONFUSABLES_VERSION}:${tldtsVersion}`;

/** The full name and its registrable domain, as UTS #39 skeletons. */
export const domainSkeletons = (domain: string): Set<string> => {
  const registrable = registrableDomain(domain);
  return new Set(
    [domain, registrable]
      .filter((name): name is string => name !== null)
      .map((name) => skeleton(unicodeDomain(name)))
  );
};

interface KnownDomain {
  domain: string;
  registrable: string | null;
}

/** Known domains by skeleton (full name and registrable domain), built once per call. */
const indexBySkeleton = (
  known: readonly string[]
): Map<string, KnownDomain[]> => {
  const index = new Map<string, KnownDomain[]>();
  for (const domain of known) {
    const entry = { domain, registrable: registrableDomain(domain) };
    for (const key of domainSkeletons(domain)) {
      const list = index.get(key) ?? [];
      list.push(entry);
      index.set(key, list);
    }
  }
  return index;
};

/**
 * From domain confusable with a known domain (a contact domain or one of the server's
 * own Domains) but not equal to it: `lookalike` (+4). The full name and the registrable
 * domain are both compared, so `mail.pаypal.com` matches `paypal.com`. A From domain
 * that is itself known, or shares a registrable domain with the target, never matches.
 * The known domains' skeletons are computed once, then each From skeleton is a lookup.
 */
export const lookalikeSignal = (
  fromDomain: string | null,
  knownDomains: Iterable<string>,
  weights: Readonly<SpamWeights> = DEFAULT_WEIGHTS
): SignalResult => {
  if (fromDomain === null) {
    return NO_SIGNAL;
  }
  const from = asciiDomain(fromDomain);
  const known = [...new Set([...knownDomains].map(asciiDomain))];
  if (known.includes(from)) {
    return NO_SIGNAL;
  }
  const fromRegistrable = registrableDomain(from);
  const index = indexBySkeleton(known);
  for (const key of domainSkeletons(from)) {
    const target = index
      .get(key)
      ?.find(
        (entry) =>
          fromRegistrable === null || entry.registrable !== fromRegistrable
      );
    if (target !== undefined) {
      return {
        points: weights.lookalike,
        reason: `From domain ${unicodeDomain(from)} looks like ${unicodeDomain(target.domain)}`,
      };
    }
  }
  return NO_SIGNAL;
};

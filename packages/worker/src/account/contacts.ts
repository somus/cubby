import {
  asciiDomain,
  DOMAIN_SKELETONS_FINGERPRINT,
  domainSkeletons,
  registrableDomain,
} from "@cubby/spam";
import type { ContactsReader } from "@cubby/spam";
import type { AccountStore, Db } from "@cubby/store";

import { CONTACT_DOMAINS_FINGERPRINT, putMeta } from "./persistence";

/** Raw lowercase domain, preserving the relationship signal's address-derived keys. */
export const addressDomain = (address: string): string | null => {
  const at = address.lastIndexOf("@");
  return at > 0 && at < address.length - 1
    ? address.slice(at + 1).toLowerCase()
    : null;
};

const insertDomainKeys = (db: Db, domain: string): void => {
  const registrable = registrableDomain(domain) ?? "";
  for (const key of domainSkeletons(domain)) {
    db.run(
      "INSERT INTO do_contact_domain_skeletons (skeleton, registrable, domain) VALUES (?, ?, ?)",
      key,
      registrable,
      domain
    );
  }
};

/** Insert-only contact history: called in the same transaction as recording the accepted contact. */
export const indexContactDomain = (db: Db, address: string): void => {
  const raw = addressDomain(address);
  if (raw === null) {
    return;
  }
  const domain = asciiDomain(raw);
  if (
    db.exec(
      "SELECT 1 FROM do_contact_domain_skeletons WHERE domain = ? LIMIT 1",
      domain
    ).length > 0
  ) {
    return;
  }
  insertDomainKeys(db, domain);
};

/**
 * Correspondents one run of the `contact domains` job re-keys: about 13 us each in local workerd
 * when every one has a domain of its own (2026-10-29), so about the 20 ms a job run is charged.
 */
const REKEY_PAGE = 1500;

/**
 * One run of the `contact domains` job (ADR 0052): rewrites the domain keys of a page of
 * Correspondents, in address order, under the current skeleton data. A page replaces each of its
 * domains' keys in one transaction, so every domain has its whole set of keys throughout: those of
 * domains the job has not reached yet are still the previous data's. A Correspondent recorded
 * meanwhile adds keys only for a new domain, under the current data. Returns the job's next
 * payload, or null once the last page is done and the fingerprint recorded. A payload of other
 * skeleton data, from a deploy during the rebuild, starts over.
 */
export const rekeyContactDomains = (
  db: Db,
  payloadJson: string
): { after: string; fingerprint: string } | null => {
  const payload = JSON.parse(payloadJson) as {
    after?: string;
    fingerprint?: string;
  };
  const after =
    payload.fingerprint === DOMAIN_SKELETONS_FINGERPRINT
      ? (payload.after ?? "")
      : "";
  return db.transaction(() => {
    const rows = db.exec<{ address: string }>(
      "SELECT address FROM contacts WHERE address > ? ORDER BY address LIMIT ?",
      after,
      REKEY_PAGE
    );
    const domains = new Set(
      rows.flatMap(({ address }) => {
        const raw = addressDomain(address);
        return raw === null ? [] : [asciiDomain(raw)];
      })
    );
    for (const domain of domains) {
      db.run(
        "DELETE FROM do_contact_domain_skeletons WHERE domain = ?",
        domain
      );
      insertDomainKeys(db, domain);
    }
    const last = rows.at(-1);
    if (rows.length < REKEY_PAGE || !last) {
      putMeta(db, CONTACT_DOMAINS_FINGERPRINT, DOMAIN_SKELETONS_FINGERPRINT);
      return null;
    }
    return { after: last.address, fingerprint: DOMAIN_SKELETONS_FINGERPRINT };
  });
};

const lookalikeCandidate = (
  db: Db,
  key: string,
  registrable: string | null
): string | null => {
  if (registrable === null) {
    return (
      db.exec<{ domain: string }>(
        "SELECT domain FROM do_contact_domain_skeletons WHERE skeleton = ? LIMIT 1",
        key
      )[0]?.domain ?? null
    );
  }
  // Two index ranges skip an arbitrarily large group of subdomains in the sender's own
  // organization. A != filter could scan that whole group before LIMIT finds a match.
  return (
    db.exec<{ domain: string }>(
      "SELECT domain FROM do_contact_domain_skeletons WHERE skeleton = ? AND registrable < ? LIMIT 1",
      key,
      registrable
    )[0]?.domain ??
    db.exec<{ domain: string }>(
      "SELECT domain FROM do_contact_domain_skeletons WHERE skeleton = ? AND registrable > ? LIMIT 1",
      key,
      registrable
    )[0]?.domain ??
    null
  );
};

export const contactsReader = (
  db: Db,
  store: AccountStore
): ContactsReader => ({
  domains: (fromDomain) => {
    if (fromDomain === null) {
      return [];
    }
    const domain = asciiDomain(fromDomain);
    if (
      db.exec(
        "SELECT 1 FROM do_contact_domain_skeletons WHERE domain = ? LIMIT 1",
        domain
      ).length > 0
    ) {
      return [domain];
    }
    const registrable = registrableDomain(domain);
    return [...domainSkeletons(domain)].flatMap((key) => {
      const candidate = lookalikeCandidate(db, key, registrable);
      return candidate === null ? [] : [candidate];
    });
  },
  has: (value) =>
    value.includes("@")
      ? store.knowsAddress(value)
      : store.hasContactDomain(value.toLowerCase()),
});

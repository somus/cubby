import { parseDelivery } from "@cubby/mime";
import { asciiDomain, DOMAIN_SKELETONS_FINGERPRINT, score } from "@cubby/spam";
import type { ContactsReader } from "@cubby/spam";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { AccountStore, LATEST_SCHEMA_VERSION, migrate } from "@cubby/store";
import { afterEach, expect, test, vi } from "vitest";

import {
  contactsReader,
  rekeyContactDomains,
} from "../../src/account/contacts";
import {
  ACCOUNT_DO_SCHEMA_VERSION,
  CONTACT_DOMAINS_JOB,
  meta,
  migrateAccount,
  putMeta,
} from "../../src/account/persistence";
import { recordAcceptance } from "../../src/account/send";
import { rekeyAll } from "../support/contact-keys";

const opened: NodeDb[] = [];
const setup = () => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  const store = new AccountStore(db);
  store.initialize("contacts");
  return { db, store };
};

/** Every canonical contact domain has keys, and every indexed domain has a contact. */
const expectDomainCoverage = (db: NodeDb): void => {
  const contacts = db.exec<{ domain: string }>(
    "SELECT DISTINCT domain FROM contacts"
  );
  const keys = db.exec<{ domain: string }>(
    "SELECT DISTINCT domain FROM do_contact_domain_skeletons ORDER BY domain"
  );
  expect(keys.map((row) => row.domain)).toEqual(
    [...new Set(contacts.map((row) => asciiDomain(row.domain)))].toSorted()
  );
};

afterEach(() => {
  for (const db of opened.splice(0)) {
    db.close();
  }
});

/** The pre-P11 full scan and in-memory domain set, feeding the unchanged look-alike scorer. */
const legacyReader = (db: NodeDb): ContactsReader => {
  const addresses = db
    .exec<{ address: string }>("SELECT address FROM contacts")
    .map((row) => row.address.toLowerCase());
  const domains = new Set(
    addresses.flatMap((address) => {
      const at = address.lastIndexOf("@");
      return at > 0 && at < address.length - 1 ? [address.slice(at + 1)] : [];
    })
  );
  const values = new Set([...addresses, ...domains]);
  return {
    domains: () => domains,
    has: (value) => values.has(value.toLowerCase()),
  };
};

const accepted = (db: NodeDb, store: AccountStore, recipient: string, at = 1) =>
  recordAcceptance(
    db,
    store,
    { mailFrom: "me@example.org", recipients: [recipient] },
    null,
    recipient,
    `<${at}@provider.test>`,
    at
  );

const message = (sender: string | null) => ({
  ...parseDelivery(
    new TextEncoder().encode(
      `From: ${sender ?? ""}\r\nTo: me@example.org\r\nDate: Thu, 15 Oct 2026 12:00:00 +0000\r\nSubject: hello\r\n\r\nhello`
    ),
    { from: sender ?? "", to: "me@example.org" },
    "hash",
    "2026-10-15T12:00:00Z"
  ),
  // Keep Unicode and malformed-address cases independent of the MIME parser's normalization.
  from: sender === null ? [] : [{ email: sender, name: null }],
});

const CONTACTS = [
  "friend@paypal.com",
  "boss@work.example.com",
  "friend@gmail.com",
  "friend@bücher.de",
  "friend@xn--caf-dma.fr",
  "friend@ｐａｙｐａｌ。ｃｏｍ",
  "friend@trailing.com.",
  "friend@service.example.test",
  '"quoted@local"@second.com',
];
const SENDERS = [
  "FRIEND@PAYPAL.COM",
  "stranger@paypal.com",
  "stranger@work.example.com",
  "stranger@paypa1.com",
  "stranger@pаypal.com",
  "stranger@xn--pypal-4ve.com",
  "stranger@mail.paypa1.com",
  "stranger@mail.paypal.com",
  "stranger@ours.exarnple.org",
  "friend@gmail.com",
  "stranger@gmail.com",
  "stranger@gmai1.com",
  "stranger@xn--bcher-kva.de",
  "stranger@bücher.de",
  "stranger@café.fr",
  "stranger@ｐａｙｐａｌ。ｃｏｍ",
  "stranger@trailing.com",
  "stranger@trailing.com.",
  "stranger@service.exarnple.test",
  "stranger@second.com",
  "unknown@unrelated.net",
  "invalid",
  null,
];

test("indexed scoring matches the full-scan scorer across the sender corpus", () => {
  const { db, store } = setup();
  for (const address of CONTACTS) {
    accepted(db, store, address);
  }
  expectDomainCoverage(db);
  for (const ownDomains of [
    ["ours.example.org"],
    ["ours.example.org", "paypa1.com"],
  ]) {
    for (const sender of SENDERS) {
      const record = message(sender);
      const context = { bayes: null, ownDomains };
      expect(
        score(record, {
          ...context,
          contacts: contactsReader(db, new AccountStore(db)),
        }),
        sender ?? "missing From"
      ).toEqual(score(record, { ...context, contacts: legacyReader(db) }));
    }
  }
});

test("multiple confusable targets preserve scores even when the diagnostic names another target", () => {
  const { db, store } = setup();
  accepted(db, store, "first@paypal.com");
  accepted(db, store, "second@paypa1.com");
  const record = message("stranger@pаypal.com");
  const context = { bayes: null, ownDomains: [] };
  const before = score(record, { ...context, contacts: legacyReader(db) });
  const after = score(record, {
    ...context,
    contacts: contactsReader(db, new AccountStore(db)),
  });
  expect(after).toMatchObject({
    band: before.band,
    isSpam: before.isSpam,
    keywords: before.keywords,
    score: before.score,
  });
  expect(after.breakdown.map((entry) => entry.points)).toEqual(
    before.breakdown.map((entry) => entry.points)
  );
  expect(
    after.breakdown.find((entry) => entry.signal === "lookalike")?.points
  ).toBe(4);
});

test("a newly accepted contact is visible immediately, with idempotent domain keys", () => {
  const { db, store } = setup();
  const reader = contactsReader(db, new AccountStore(db));
  expect([...reader.domains("paypa1.com")]).toEqual([]);
  accepted(db, store, "Friend@Paypal.COM", 10);
  accepted(db, store, "second@paypal.com", 11);
  accepted(db, store, "friend@paypal.com", 9);
  expect(reader.has("FRIEND@PAYPAL.COM")).toBe(true);
  expect([...reader.domains("paypa1.com")]).toEqual(["paypal.com"]);
  expect(db.exec("SELECT * FROM do_contact_domain_skeletons")).toHaveLength(1);
  expect(
    db.exec(
      "SELECT firstSeen, lastSeen FROM contacts WHERE address = 'friend@paypal.com'"
    )
  ).toEqual([{ firstSeen: 10, lastSeen: 10 }]);
  accepted(db, store, "friend@paypa1.com", 12);
  expectDomainCoverage(db);
  expect(
    score(message("stranger@paypa1.com"), {
      bayes: null,
      contacts: reader,
      ownDomains: [],
    }).breakdown.find((entry) => entry.signal === "lookalike")?.points
  ).toBe(0);
});

test("a card's email address counts as a contact for the relationship signal, its domain does not", () => {
  const { db, store } = setup();
  const reader = contactsReader(db, store);
  const relationship = (sender: string) =>
    score(message(sender), {
      bayes: null,
      contacts: reader,
      ownDomains: [],
    }).breakdown.find((entry) => entry.signal === "relationship")?.points ?? 0;
  const stranger = relationship("ann@cards.example");
  const { id } = store
    .createCard({
      addressBookIds: [String(store.listAddressBooks()[0]?.id)],
      card: { emails: { e: { address: "Ann@Cards.Example" } } },
    })
    .unwrap();
  expect(reader.has("ANN@cards.example")).toBe(true);
  expect(relationship("ann@cards.example")).toBeLessThan(stranger);
  // Only Correspondents vouch for a domain: a card is one address.
  expect(reader.has("cards.example")).toBe(false);
  expect(relationship("bob@cards.example")).toBe(stranger);
  // A Correspondent is not a card: the send-risk check still sees a new recipient.
  expect(store.hasContact("ann@cards.example")).toBe(false);
  store.destroyCard(id).unwrap();
  expect(reader.has("ann@cards.example")).toBe(false);
});

test("failed acceptance rolls back the contact and both skeleton keys", () => {
  const { db, store } = setup();
  db.run(
    "CREATE TRIGGER fail_key BEFORE INSERT ON do_contact_domain_skeletons WHEN NEW.skeleton = 'paypal.corn' BEGIN SELECT RAISE(ABORT, 'key failed'); END"
  );
  expect(() => accepted(db, store, "friend@mail.paypal.com")).toThrow(
    "key failed"
  );
  expect(db.exec("SELECT * FROM contacts")).toEqual([]);
  expect(db.exec("SELECT * FROM do_contact_domain_skeletons")).toEqual([]);
  expectDomainCoverage(db);
  db.run("DROP TRIGGER fail_key");
  accepted(db, store, "friend@mail.paypal.com");
  expect(db.exec("SELECT * FROM do_contact_domain_skeletons")).toHaveLength(2);
  expectDomainCoverage(db);
});

const queued = (db: NodeDb) =>
  db.exec("SELECT kind FROM jobs WHERE kind = ?", CONTACT_DOMAINS_JOB).length;

test("contacts from before the keys are keyed by a job, atomically a page, preserving raw domain trust", () => {
  const { db, store } = setup();
  db.run("DROP TABLE do_contact_domain_skeletons");
  db.run("DELETE FROM meta WHERE key = 'contact_domains_fingerprint'");
  putMeta(db, "do_schema_version", 4);
  for (const address of CONTACTS) {
    store.recordContact(address);
  }
  const before = SENDERS.map((sender) =>
    score(message(sender), {
      bayes: null,
      contacts: legacyReader(db),
      ownDomains: [],
    })
  );
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  migrateAccount(db);
  expect(meta(db, "do_schema_version")).toBe(ACCOUNT_DO_SCHEMA_VERSION);
  expect(queued(db)).toBe(1);
  expect(db.exec("SELECT * FROM do_contact_domain_skeletons")).toEqual([]);
  const { run } = db;
  let inserts = 0;
  const failure = vi.spyOn(db, "run").mockImplementation((sql, ...params) => {
    if (sql.startsWith("INSERT INTO do_contact_domain_skeletons")) {
      inserts += 1;
      if (inserts === 2) {
        throw new Error("rekey failed");
      }
    }
    return run(sql, ...params);
  });
  expect(() => rekeyContactDomains(db, "{}")).toThrow("rekey failed");
  failure.mockRestore();
  expect(db.exec("SELECT * FROM do_contact_domain_skeletons")).toEqual([]);
  expect(meta(db, "contact_domains_fingerprint")).toBeNull();
  expect(rekeyAll(db)).toBe(1);
  expect(meta(db, "contact_domains_fingerprint")).toBe(
    DOMAIN_SKELETONS_FINGERPRINT
  );
  expectDomainCoverage(db);
  expect(
    SENDERS.map((sender) =>
      score(message(sender), {
        bayes: null,
        contacts: contactsReader(db, new AccountStore(db)),
        ownDomains: [],
      })
    )
  ).toEqual(before);
  db.run("DELETE FROM jobs WHERE kind = ?", CONTACT_DOMAINS_JOB);
  migrate(db);
  migrateAccount(db);
  expect(queued(db)).toBe(0);
});

test("an Account without Correspondents records the fingerprint at wake and queues nothing", () => {
  const { db } = setup();
  expect(queued(db)).toBe(0);
  expect(meta(db, "contact_domains_fingerprint")).toBe(
    DOMAIN_SKELETONS_FINGERPRINT
  );
});

test.each(["confusables", "tldts", "missing"])(
  "a stale %s fingerprint rewrites the keys by a job, once",
  (changed) => {
    const { db, store } = setup();
    for (const address of CONTACTS) {
      accepted(db, store, address);
    }
    const readKeys = () =>
      db.exec(
        "SELECT * FROM do_contact_domain_skeletons ORDER BY skeleton, registrable, domain"
      );
    const expected = readKeys();
    const [confusables, tldts] = DOMAIN_SKELETONS_FINGERPRINT.split(":");
    if (changed === "missing") {
      db.run("DELETE FROM meta WHERE key = 'contact_domains_fingerprint'");
    } else {
      putMeta(
        db,
        "contact_domains_fingerprint",
        changed === "confusables" ? `0.0.0:${tldts}` : `${confusables}:0.0.0`
      );
    }
    const staleFingerprint = meta(db, "contact_domains_fingerprint");
    db.run(
      "UPDATE do_contact_domain_skeletons SET skeleton = 'obsolete-' || skeleton, registrable = 'obsolete'"
    );
    const staleKeys = readKeys();
    migrateAccount(db);
    expect(queued(db)).toBe(1);
    expect(readKeys()).toEqual(staleKeys);
    db.run(
      "CREATE TRIGGER fail_rebuild BEFORE INSERT ON do_contact_domain_skeletons WHEN NEW.domain = 'paypal.com' BEGIN SELECT RAISE(ABORT, 'rebuild failed'); END"
    );
    expect(() => rekeyAll(db)).toThrow("rebuild failed");
    expect(readKeys()).toEqual(staleKeys);
    expect(meta(db, "contact_domains_fingerprint")).toBe(staleFingerprint);
    db.run("DROP TRIGGER fail_rebuild");
    rekeyAll(db);
    expect(readKeys()).toEqual(expected);
    expectDomainCoverage(db);
    expect(meta(db, "contact_domains_fingerprint")).toBe(
      DOMAIN_SKELETONS_FINGERPRINT
    );
    db.run("DELETE FROM jobs WHERE kind = ?", CONTACT_DOMAINS_JOB);
    const write = vi.spyOn(db, "run");
    migrateAccount(db);
    expect(write).not.toHaveBeenCalled();
  }
);

test("a rewrite of many Correspondents runs in pages, each domain's old keys kept until its page", () => {
  const { db } = setup();
  db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4000)
     INSERT INTO contacts (address, domain, firstSeen, lastSeen, source)
     SELECT 'a@d' || printf('%04d', i) || '.com', 'd' || printf('%04d', i) || '.com', 1, 1, 'sent' FROM n`
  );
  rekeyAll(db);
  expectDomainCoverage(db);
  db.run("UPDATE do_contact_domain_skeletons SET registrable = 'obsolete'");
  const first = rekeyContactDomains(db, "{}");
  expect(first?.after).toBe("a@d1500.com");
  const registrables = (domain: string) =>
    db
      .exec<{ registrable: string }>(
        "SELECT registrable FROM do_contact_domain_skeletons WHERE domain = ?",
        domain
      )
      .map((row) => row.registrable);
  expect(registrables("d1500.com")).toEqual(["d1500.com"]);
  expect(registrables("d1501.com")).toEqual(["obsolete"]);
  // A payload of other skeleton data starts over.
  expect(
    rekeyContactDomains(
      db,
      JSON.stringify({ after: "a@d3999.com", fingerprint: "0.0.0:0.0.0" })
    )?.after
  ).toBe("a@d1500.com");
  expect(rekeyAll(db)).toBe(3);
  expect(
    db.exec(
      "SELECT 1 FROM do_contact_domain_skeletons WHERE registrable = 'obsolete'"
    )
  ).toEqual([]);
});

import { compile, serialize } from "@cubby/sieve";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deliverMessage } from "../../src/account/delivery";
import { itipJob } from "../../src/account/itip";
import { migrateAccount } from "../../src/account/persistence";
import type {
  AccountSettings,
  DirectoryRpc,
  InternalContext,
} from "../../src/contracts";
import { inboundRecord } from "../../src/inbound/common";

const NOW = Date.parse("2026-10-13T12:00:00Z");
const OWNER = { owner: true } as const;
const SETTINGS: AccountSettings = {
  addresses: ["me@example.org"],
  burstPerMinute: 20,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000,
  quotaSoftBytes: 9_000_000,
  sendingDomains: ["example.org"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};
const INTERNAL: InternalContext = {
  marker: "marker",
  requestId: "request-1",
  role: null,
  userId: null,
};

let opened: NodeDb[] = [];

afterEach(() => {
  for (const db of opened) {
    db.close();
  }
  opened = [];
  vi.restoreAllMocks();
});

interface Mail {
  from?: string;
  auth?: string;
  method?: string;
  /** Header fields above From. */
  above?: string[];
  calendar: string;
}

/** An iMIP message as Email Routing hands it over, Cloudflare's Authentication-Results on top. */
const raw = ({
  from = "org@example.net",
  auth = "dmarc=pass header.from=example.net",
  method = "REQUEST",
  above = [],
  calendar,
}: Mail): Uint8Array =>
  new TextEncoder().encode(
    [
      `Authentication-Results: mx.cloudflare.net; ${auth}`,
      ...above,
      `From: Org <${from}>`,
      "To: me@example.org",
      "Subject: Invitation: Planning",
      `Message-ID: <${crypto.randomUUID()}@example.net>`,
      "Content-Type: multipart/alternative; boundary=b",
      "",
      "--b",
      "Content-Type: text/plain",
      "",
      "Planning",
      "--b",
      `Content-Type: text/calendar; method=${method}; charset=UTF-8`,
      "",
      calendar,
      "--b--",
      "",
    ].join("\r\n")
  );

const vcalendar = (method: string, lines: string[]): string =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    `METHOD:${method}`,
    "BEGIN:VEVENT",
    "UID:planning@example.net",
    "DTSTAMP:20261013T110000Z",
    "SEQUENCE:0",
    "DTSTART;TZID=Europe/Berlin:20261102T100000",
    "DURATION:PT1H",
    "SUMMARY:Planning",
    ...lines,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

const request = (organizer = "ORGANIZER:mailto:org@example.net") =>
  vcalendar("REQUEST", [
    organizer,
    "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.org",
  ]);

const setup = (visible = false) => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  const store = new AccountStore(db, { now: () => NOW });
  store.initialize("account-1");
  store.writeSettings(SETTINGS);
  store.createIdentity({ email: "me@example.org", name: "Me" }).unwrap();
  const visibleSender = vi.fn(() => Promise.resolve(visible));
  const logs: Record<string, unknown>[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    logs.push(JSON.parse(line) as Record<string, unknown>);
  });
  let deliveries = 0;
  const deliver = (mail: Mail, deliveryId?: string) => {
    deliveries += 1;
    const bytes = raw(mail);
    const { record } = inboundRecord(
      bytes,
      { from: mail.from ?? "org@example.net", to: "me@example.org" },
      `hash-${deliveries}`,
      new Date(NOW).toISOString()
    );
    return deliverMessage(
      db,
      store,
      record,
      {
        mailFrom: mail.from ?? "org@example.net",
        rcptTo: "me@example.org",
        retry: false,
      },
      SETTINGS,
      NOW,
      undefined,
      { deliveryId }
    );
  };
  const jobs = () =>
    db.exec<{ id: number; payloadJson: string; attempts: number }>(
      "SELECT id, payloadJson, attempts FROM jobs WHERE kind = 'itip' ORDER BY id"
    );
  /** Runs every queued `itip` job in order, and returns what each logged. */
  const process = async (): Promise<unknown[]> => {
    const [job] = jobs();
    if (!job) {
      return [];
    }
    await itipJob(
      {
        accountId: "account-1",
        db,
        directory: { visibleSender } as unknown as DirectoryRpc,
        internal: INTERNAL,
        settings: SETTINGS,
        store,
      },
      job
    );
    db.run("DELETE FROM jobs WHERE id = ?", job.id);
    const outcome = logs.at(-1)?.outcome;
    return [outcome, ...(await process())];
  };
  const events = () =>
    [...store.getEvents(store.listEventIds(OWNER), OWNER).values()].map(
      (r) => r.event
    );
  return { db, deliver, events, jobs, process, store, visibleSender };
};

describe("inbound iMIP: queueing", () => {
  it("queues one job for a stored invitation and none for ordinary mail or one filed in Junk", () => {
    const h = setup();
    h.deliver({ calendar: request() });
    expect(h.jobs()).toHaveLength(1);
    expect(JSON.parse(h.jobs()[0]?.payloadJson ?? "{}")).toMatchObject({
      calendar: { method: "REQUEST" },
      envelopeTo: "me@example.org",
      from: { email: "org@example.net" },
    });
    const junk = setup();
    const compiled = compile('require "fileinto"; fileinto "Junk";');
    if (compiled.isErr()) {
      throw compiled.error;
    }
    junk.db.run(
      `INSERT INTO sieve_scripts
        (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange)
       VALUES ('active', NULL, '', ?, 1, 1, 1)`,
      serialize(compiled.value)
    );
    expect(junk.deliver({ calendar: request() })).toMatchObject({
      outcome: "stored",
    });
    expect(junk.jobs()).toEqual([]);
  });

  it("a duplicate delivery queues nothing more, and the same message again changes nothing", async () => {
    const h = setup(true);
    const mail = { calendar: request() };
    h.deliver(mail, "delivery-1");
    expect(h.deliver(mail, "delivery-1")).toMatchObject({ outcome: "stored" });
    expect(h.jobs()).toHaveLength(1);
    expect(await h.process()).toEqual(["applied"]);
    h.deliver({ calendar: request() });
    expect(await h.process()).toEqual(["unchanged"]);
    expect(h.events()).toHaveLength(1);
  });
});

const reply = (
  attendee = "ATTENDEE;PARTSTAT=ACCEPTED:mailto:guest@example.net"
) => vcalendar("REPLY", ["ORGANIZER:mailto:me@example.org", attendee]);

const organized = (h: ReturnType<typeof setup>) => {
  h.store
    .createEvent(
      {
        calendarId: String(h.store.listCalendars()[0]?.id),
        event: {
          duration: "PT1H",
          organizerCalendarAddress: "mailto:me@example.org",
          participants: {
            a: {
              "@type": "Participant",
              calendarAddress: "mailto:guest@example.net",
              participationStatus: "needs-action",
              roles: { attendee: true },
            },
          },
          start: "2026-11-02T10:00:00",
          timeZone: "Europe/Berlin",
          title: "Planning",
          uid: "planning@example.net",
        },
      },
      OWNER
    )
    .unwrap();
};
const guest = (h: ReturnType<typeof setup>) =>
  (
    (h.events()[0]?.participants ?? {}) as Record<
      string,
      Record<string, unknown>
    >
  ).a?.participationStatus;

describe("inbound iMIP: the authentication gate", () => {
  it("applies an authenticated REPLY from the attendee", async () => {
    const h = setup();
    organized(h);
    h.deliver({
      calendar: reply(),
      from: "guest@example.net",
      method: "REPLY",
    });
    expect(await h.process()).toEqual(["applied"]);
    expect(guest(h)).toBe("accepted");
  });

  it("refuses a spoofed REPLY whose From is not the ATTENDEE", async () => {
    const h = setup();
    organized(h);
    h.deliver({
      calendar: reply(),
      from: "mallory@example.net",
      method: "REPLY",
    });
    expect(await h.process()).toEqual(["actorMismatch"]);
    expect(guest(h)).toBe("needs-action");
  });

  it("refuses DMARC fail and SPF alone; takes aligned DKIM where the domain has no DMARC policy", async () => {
    const h = setup(true);
    // A Correspondent, so a DMARC fail still scores clean and reaches the gate.
    h.store.recordContact("org@example.net", NOW);
    h.deliver({
      auth: "dmarc=fail header.from=example.net; dkim=pass header.d=example.net",
      calendar: request(),
    });
    h.deliver({
      auth: "dmarc=none header.from=example.net; spf=pass smtp.mailfrom=org@example.net",
      calendar: request(),
    });
    h.deliver({
      auth: "dmarc=none header.from=example.net; dkim=pass header.d=other.example",
      calendar: request(),
    });
    expect(await h.process()).toEqual([
      "unauthenticated",
      "unauthenticated",
      "unauthenticated",
    ]);
    expect(h.events()).toEqual([]);
    h.deliver({
      auth: "dmarc=none header.from=example.net; dkim=pass header.d=example.net",
      calendar: request(),
    });
    expect(await h.process()).toEqual(["applied"]);
  });

  it("refuses an organizer acting through SENT-BY", async () => {
    const h = setup(true);
    h.deliver({
      calendar: request(
        'ORGANIZER;SENT-BY="mailto:org@example.net":mailto:boss@example.net'
      ),
    });
    expect(await h.process()).toEqual(["actorMismatch"]);
    expect(h.events()).toEqual([]);
  });

  it("refuses a message to none of the Account's addresses", async () => {
    const h = setup(true);
    h.deliver({
      calendar: vcalendar("REQUEST", [
        "ORGANIZER:mailto:org@example.net",
        "ATTENDEE:mailto:someone@example.org",
      ]),
    });
    expect(await h.process()).toEqual(["notAddressed"]);
  });
});

describe("inbound iMIP: review fixes", () => {
  it("refuses a DMARC pass for another domain than the From's", async () => {
    const h = setup(true);
    h.deliver({
      auth: "dmarc=pass header.from=evil.example",
      calendar: request(),
    });
    expect(await h.process()).toEqual(["unauthenticated"]);
  });

  it("queues nothing for a message with two From fields", () => {
    const h = setup(true);
    h.deliver({
      above: ["From: attacker@evil.example"],
      auth: "dmarc=pass header.from=evil.example",
      calendar: request(),
    });
    expect(h.jobs()).toEqual([]);
  });

  it("aligns DKIM by the private suffixes too: a platform's signature is no tenant's", async () => {
    const h = setup(true);
    h.store.recordContact("org@tenant.github.io", NOW);
    h.deliver({
      auth: "dmarc=none header.from=tenant.github.io; dkim=pass header.d=github.io",
      calendar: request("ORGANIZER:mailto:org@tenant.github.io"),
      from: "org@tenant.github.io",
    });
    expect(await h.process()).toEqual(["unauthenticated"]);
  });

  it("compares an SMTPUTF8 From's domain with the verdict's A-label", async () => {
    const h = setup(true);
    h.store.recordContact("org@bücher.example", NOW);
    h.deliver({
      auth: "dmarc=pass header.from=xn--bcher-kva.example",
      calendar: request("ORGANIZER:mailto:org@bücher.example"),
      from: "org@bücher.example",
    });
    expect(await h.process()).toEqual(["applied"]);
  });

  it("gives up on a job that keeps failing before reading its payload", async () => {
    const h = setup(true);
    h.deliver({ calendar: request() });
    h.db.run(
      "UPDATE jobs SET attempts = 5, payloadJson = 'not JSON' WHERE kind = 'itip'"
    );
    expect(await h.process()).toEqual(["givenUp"]);
  });

  it("stops at the caps before asking the Directory", async () => {
    const h = setup(true);
    h.db.run(
      "INSERT INTO itip_inbound (day, key, count) VALUES (?, 'org@example.net', 50)",
      new Date(NOW).toISOString().slice(0, 10)
    );
    h.deliver({ calendar: request() });
    expect(await h.process()).toEqual(["capped"]);
    expect(h.visibleSender).not.toHaveBeenCalled();
  });

  it("gives up on a job after five failed runs", async () => {
    const h = setup(true);
    h.deliver({ calendar: request() });
    h.db.run("UPDATE jobs SET attempts = 5 WHERE kind = 'itip'");
    expect(await h.process()).toEqual(["givenUp"]);
    expect(h.events()).toEqual([]);
  });

  it("queues nothing whose payload would pass 1 MiB of JSON", () => {
    const h = setup(true);
    h.deliver({
      calendar: `${request()}\r\n${"\u0001".repeat(20_000)}`,
    });
    expect(h.jobs()).toHaveLength(1);
    h.deliver({
      calendar: `${request()}\r\n${"\u0001".repeat(200_000)}`,
    });
    expect(h.jobs()).toHaveLength(1);
  });

  it("asks whether a new organizer of a held uid is known, and notes the change only then", async () => {
    const h = setup(false);
    h.store.recordContact("org@example.net", NOW);
    h.deliver({ calendar: request() });
    expect(await h.process()).toEqual(["applied"]);
    h.deliver({
      calendar: request("ORGANIZER:mailto:other@example.net"),
      from: "other@example.net",
    });
    expect(await h.process()).toEqual(["organizerChanged"]);
    expect(h.visibleSender).toHaveBeenCalledWith(
      INTERNAL,
      "account-1",
      "other@example.net"
    );
    const reader = { calendars: null, key: "", owner: true };
    expect(h.store.calendarNotificationHeads(reader)).toHaveLength(1);
  });
});

describe("inbound iMIP: new invitations", () => {
  it("does not add an invitation from a User of this server the owner cannot see", async () => {
    const h = setup(false);
    h.deliver({ calendar: request() });
    expect(await h.process()).toEqual(["notAdded"]);
    expect(h.visibleSender).toHaveBeenCalledWith(
      INTERNAL,
      "account-1",
      "org@example.net"
    );
    expect(h.events()).toEqual([]);
  });

  it("adds one from a visible User, or a Correspondent without asking the Directory", async () => {
    const visible = setup(true);
    visible.deliver({ calendar: request() });
    expect(await visible.process()).toEqual(["applied"]);
    const known = setup(false);
    known.store.recordContact("org@example.net", NOW);
    known.deliver({ calendar: request() });
    expect(await known.process()).toEqual(["applied"]);
    expect(known.visibleSender).not.toHaveBeenCalled();
  });

  it("does not process methods it leaves to the client", async () => {
    const h = setup(true);
    h.deliver({
      calendar: vcalendar("PUBLISH", ["ORGANIZER:mailto:org@example.net"]),
      method: "PUBLISH",
    });
    expect(await h.process()).toEqual(["unsupportedMethod"]);
  });
});

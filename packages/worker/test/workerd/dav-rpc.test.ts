/// <reference types="@cloudflare/vitest-plugin/types" />
// Account.dav through the Durable Object (ADR 0061): a route of another deploy is answered stale;
// the owner's books, members, multiget and sync; PUT and DELETE with their preconditions as typed
// results; no-uid-conflict; the merge of a PUT into the stored card; the me-card; and the refusals
// of a read-only app password, of a restricted one by its Permissions, and of anyone but the owner.
import type { Permission } from "@cubby/model";
import { env } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { AccountRpc, InternalContext } from "../../src/contracts";
import { DAV_CONTRACT } from "../../src/dav/ops";
import type {
  DavBooks,
  DavGet,
  DavMembers,
  DavMultiget,
  DavOp,
  DavSync,
} from "../../src/dav/ops";
import type { Env } from "../../src/env";

const bindings = env as unknown as Env;
const MARKER = "dav-rpc-marker";
bindings.INTERNAL_MARKER = MARKER;
const owner: InternalContext = {
  ...internalContext(MARKER, "dav-rpc", "user", "admin"),
  ownsAccount: true,
};

type Body<O> = O extends DavOp ? Omit<O, "contract"> : never;

const account = async (name: string) => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  const rpc = stub as unknown as AccountRpc;
  await rpc.applySettings(owner, {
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
  });
  const dav = <T>(op: Body<DavOp>, ctx: InternalContext = owner) =>
    rpc.dav(ctx, { ...op, contract: DAV_CONTRACT } as DavOp) as Promise<T>;
  const { books, position } = await dav<DavBooks>({ op: "books" });
  return { book: books[0]?.id ?? "", dav, position, rpc };
};

const card = (uid: string, more: Record<string, unknown> = {}) => ({
  "@type": "Card",
  name: { full: `Person ${uid}` },
  uid,
  version: "1.0",
  ...more,
});

test("an op of another contract version is answered stale", async () => {
  const { rpc } = await account("dav-rpc-stale");
  expect(
    await rpc.dav(owner, { contract: DAV_CONTRACT + 1, op: "books" })
  ).toEqual({ stale: true });
});

test("the owner's books list the default first, with a ctag that moves with a card", async () => {
  const { dav, book } = await account("dav-rpc-books");
  const before = await dav<DavBooks>({ op: "books" });
  expect(before.books).toEqual([
    {
      ctag: expect.any(String),
      description: null,
      id: book,
      isDefault: true,
      name: "Contacts",
    },
  ]);
  await dav({
    bookId: book,
    card: card("a"),
    name: "a.vcf",
    op: "put",
    version: "3.0",
  });
  const after = await dav<DavBooks>({ op: "books" });
  expect(after.books[0]?.ctag).not.toBe(before.books[0]?.ctag);
  expect(after.position.changeId).toBeGreaterThan(before.position.changeId);
});

test("PUT creates at a chosen name, answers its preconditions as typed results, and never takes a derived name", async () => {
  const { dav, book } = await account("dav-rpc-put");
  const put = (name: string, value: unknown, more: object = {}) =>
    dav({
      bookId: book,
      card: value,
      name,
      op: "put",
      version: "3.0",
      ...more,
    } as Body<DavOp>);
  const created = (await put("ann.vcf", card("ann"))) as { etag: string };
  expect(created).toEqual({
    created: true,
    etag: expect.stringMatching(/^"\d+"$/u),
  });
  expect(await put("ann.vcf", card("ann"), { ifNoneMatch: true })).toEqual({
    preconditionFailed: true,
  });
  expect(await put("ann.vcf", card("ann"), { ifMatch: '"1"' })).toEqual({
    preconditionFailed: true,
  });
  expect(await put("new.vcf", card("new"), { ifMatch: "*" })).toEqual({
    preconditionFailed: true,
  });
  const updated = (await put(
    "ann.vcf",
    card("ann", { notes: { n: { note: "hi" } } }),
    {
      ifMatch: created.etag,
    }
  )) as { etag: string };
  expect(updated).toEqual({
    created: false,
    etag: expect.stringMatching(/^"\d+"$/u),
  });
  expect(updated.etag).not.toBe(created.etag);
  expect(await put("77.vcf", card("derived"))).toEqual({
    description: expect.any(String),
    refused: "forbidden",
  });
  // A UID another resource holds, or a change of UID, is no-uid-conflict naming the resource.
  expect(await put("other.vcf", card("ann"))).toEqual({
    uidConflict: { bookId: book, name: "ann.vcf" },
  });
  expect(await put("ann.vcf", card("changed"))).toEqual({
    uidConflict: { bookId: book, name: "ann.vcf" },
  });
  expect(await put("bad.vcf", { ...card("bad"), name: 5 })).toEqual({
    description: expect.any(String),
    refused: "invalid",
  });
  const got = await dav<DavGet>({ bookId: book, name: "ann.vcf", op: "get" });
  expect(got).toEqual({
    card: expect.objectContaining({ notes: { n: { note: "hi" } }, uid: "ann" }),
    etag: updated.etag,
    name: "ann.vcf",
  });
  expect(await dav({ bookId: "999", name: "ann.vcf", op: "get" })).toEqual({
    description: expect.any(String),
    refused: "notFound",
  });
});

test("members, multiget and get name a card without an href by its id", async () => {
  const { dav, book, rpc } = await account("dav-rpc-members");
  await dav({
    bookId: book,
    card: card("chosen"),
    name: "chosen.vcf",
    op: "put",
    version: "3.0",
  });
  // A card made over JMAP has no href, so it is served at <id>.vcf.
  const made = (await rpc.jmap(owner, {
    methodCalls: [
      [
        "ContactCard/set",
        {
          accountId: "dav-rpc-members",
          create: {
            k: { addressBookIds: { [book]: true }, name: { full: "Jmap" } },
          },
        },
        "0",
      ],
    ],
    using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:contacts"],
  })) as {
    methodResponses: [
      string,
      { created?: Record<string, { id: string }> },
      string,
    ][];
  };
  const jmapId = made.methodResponses[0]?.[1].created?.k?.id;
  expect(jmapId).toBeDefined();
  const listed = await dav<DavMembers>({ bookId: book, op: "members" });
  expect(listed.after).toBeNull();
  expect(listed.members.map((member) => member.name).toSorted()).toEqual(
    [`${jmapId}.vcf`, "chosen.vcf"].toSorted()
  );
  const got = await dav<DavMultiget>({
    bookId: book,
    names: ["chosen.vcf", `${jmapId}.vcf`, "gone.vcf", "chosen.vcf"],
    op: "multiget",
  });
  expect(
    got.cards.map((entry) => [entry.name, entry.card.uid !== undefined])
  ).toEqual([
    ["chosen.vcf", true],
    [`${jmapId}.vcf`, true],
  ]);
  expect(got.missing).toEqual(["gone.vcf"]);
  expect(got.rest).toEqual([]);
});

test("DELETE checks If-Match, and a sync since a position names what changed and what left", async () => {
  const { dav, book, position } = await account("dav-rpc-sync");
  const put = (name: string, uid: string) =>
    dav<{ etag: string }>({
      bookId: book,
      card: card(uid),
      name,
      op: "put",
      version: "3.0",
    });
  const a = await put("a.vcf", "a");
  await put("b.vcf", "b");
  const first = await dav<DavSync>({ bookId: book, op: "sync", since: null });
  expect(first).toEqual({
    changed: [
      { etag: a.etag, name: "a.vcf" },
      { etag: expect.any(String), name: "b.vcf" },
    ],
    position: expect.objectContaining({ cardId: null }),
    removed: [],
    truncated: false,
  });
  const since = "position" in first ? first.position : position;
  expect(
    await dav({ bookId: book, ifMatch: '"0"', name: "a.vcf", op: "delete" })
  ).toEqual({ preconditionFailed: true });
  expect(
    await dav({ bookId: book, ifMatch: a.etag, name: "a.vcf", op: "delete" })
  ).toEqual({ deleted: true });
  expect(await dav({ bookId: book, name: "a.vcf", op: "delete" })).toEqual({
    missing: true,
  });
  await put("c.vcf", "c");
  expect(await dav<DavSync>({ bookId: book, op: "sync", since })).toEqual({
    changed: [{ etag: expect.any(String), name: "c.vcf" }],
    position: expect.objectContaining({ cardId: null }),
    removed: ["a.vcf"],
    truncated: false,
  });
  // Another Epoch's position, or one past the counter, is an invalid token.
  expect(
    await dav({
      bookId: book,
      op: "sync",
      since: { ...since, epoch: since.epoch + 1 },
    })
  ).toEqual({ invalidToken: true });
  expect(
    await dav({
      bookId: book,
      op: "sync",
      since: { ...since, changeId: since.changeId + 100 },
    })
  ).toEqual({ invalidToken: true });
});

test("PUT merges into the stored card: what the client saw and left out goes, what reached it only as JSPROP stays, and an entry whose PROP-ID it dropped keeps its Id", async () => {
  const { dav, book } = await account("dav-rpc-merge");
  const stored = card("m", {
    emails: {
      home: { address: "ann@home.example" },
      work: { address: "ann@example.com", contexts: { work: true } },
    },
    "example.com:color": "teal",
    notes: { n: { note: "remember" } },
    speakToAs: { grammaticalGender: "feminine" },
  });
  const { etag } = await dav<{ etag: string }>({
    bookId: book,
    card: stored,
    name: "m.vcf",
    op: "put",
    version: "3.0",
  });
  // What Apple sends back: the vCard lines alone, no JSPROP, no PROP-ID, so the reader made `e1`;
  // the home address and the note deleted, the name changed.
  const incoming = {
    "@type": "Card",
    emails: { e1: { address: "ann@example.com", contexts: { work: true } } },
    name: { full: "Ann Renamed" },
    uid: "m",
    version: "1.0",
  };
  expect(
    await dav({
      bookId: book,
      card: incoming,
      ifMatch: etag,
      name: "m.vcf",
      op: "put",
      version: "3.0",
    })
  ).toEqual({ created: false, etag: expect.any(String) });
  const got = await dav<DavGet>({ bookId: book, name: "m.vcf", op: "get" });
  expect("card" in got && got.card).toEqual({
    "@type": "Card",
    created: expect.any(String),
    emails: { work: { address: "ann@example.com", contexts: { work: true } } },
    "example.com:color": "teal",
    name: { full: "Ann Renamed" },
    speakToAs: { grammaticalGender: "feminine" },
    uid: "m",
    updated: expect.any(String),
    version: "1.0",
  });
});

test("the me-card is set by name and read back, and cleared", async () => {
  const { dav, book } = await account("dav-rpc-me");
  await dav({
    bookId: book,
    card: card("me"),
    name: "me.vcf",
    op: "put",
    version: "3.0",
  });
  expect(await dav({ op: "meCard" })).toEqual({ card: null });
  expect(
    await dav({ card: { bookId: book, name: "me.vcf" }, op: "setMeCard" })
  ).toEqual({ set: true });
  expect(await dav({ op: "meCard" })).toEqual({
    card: { bookId: book, name: "me.vcf" },
  });
  expect(
    await dav({ card: { bookId: book, name: "nobody.vcf" }, op: "setMeCard" })
  ).toEqual({ description: expect.any(String), refused: "notFound" });
  expect(await dav({ card: null, op: "setMeCard" })).toEqual({ set: true });
  expect(await dav({ op: "meCard" })).toEqual({ card: null });
});

test("a read-only app password reads and is refused every write; anyone but the owner is refused", async () => {
  const { dav, book } = await account("dav-rpc-read-only");
  await dav({
    bookId: book,
    card: card("r"),
    name: "r.vcf",
    op: "put",
    version: "3.0",
  });
  const readOnly: InternalContext = {
    ...owner,
    readOnly: true,
    role: "reader",
  };
  const refused = { description: expect.any(String), refused: "readOnly" };
  expect(
    await dav(
      {
        bookId: book,
        card: card("x"),
        name: "x.vcf",
        op: "put",
        version: "3.0",
      },
      readOnly
    )
  ).toEqual(refused);
  expect(
    await dav({ bookId: book, name: "r.vcf", op: "delete" }, readOnly)
  ).toEqual(refused);
  expect(await dav({ card: null, op: "setMeCard" }, readOnly)).toEqual(refused);
  expect(
    await dav({ bookId: book, name: "r.vcf", op: "get" }, readOnly)
  ).toMatchObject({
    name: "r.vcf",
  });
  const grantee: InternalContext = {
    ...owner,
    ownsAccount: false,
    userId: "other",
  };
  expect(await dav({ op: "books" }, grantee)).toEqual({
    description: expect.any(String),
    refused: "forbidden",
  });
});

/** The owner's context with a restricted app password's Permissions. */
const as = (allow: Permission[]): InternalContext => ({
  ...owner,
  allow,
});

test("a restricted app password writes only what its Permissions allow, as the Account judges each op", async () => {
  const { dav, book } = await account("dav-rpc-restricted");
  const put = {
    bookId: book,
    card: card("w"),
    name: "w.vcf",
    op: "put",
    version: "3.0",
  } as const;
  expect(await dav(put, as(["calendars:write", "read"]))).toEqual({
    description: "this app password lacks contacts:write",
    refused: "readOnly",
  });
  expect(
    await dav(
      { calendarId: "1", op: "deleteCalendar" },
      as(["contacts:write", "read"])
    )
  ).toEqual({
    description: "this app password lacks calendars:write",
    refused: "readOnly",
  });
  expect(await dav(put, as(["contacts:write", "read"]))).toMatchObject({
    created: true,
  });
  expect(await dav({ op: "books" }, as(["read"]))).toHaveProperty("books");
});

test("a multiget reads its cards until their JSON passes 4 MiB and leaves the rest for another call", async () => {
  const { dav, book } = await account("dav-rpc-multiget-bytes");
  // 17 cards of about 250 KB: 16 fit 4 MiB, within the test Account's quota.
  const names = Array.from({ length: 17 }, (_, n) => `big-${n}.vcf`);
  // Each put is its own request; the Account's queue runs them one at a time.
  const made = await Promise.all(
    names.map((name, n) =>
      dav({
        bookId: book,
        card: card(`big-${n}`, { notes: { n: { note: "x".repeat(250_000) } } }),
        name,
        op: "put",
        version: "3.0",
      })
    )
  );
  expect(made).toEqual(
    names.map(() => ({ created: true, etag: expect.any(String) }))
  );
  const first = await dav<DavMultiget>({ bookId: book, names, op: "multiget" });
  expect(first.cards.map((entry) => entry.name)).toEqual(names.slice(0, 16));
  expect(first.rest).toEqual(names.slice(16));
  const second = await dav<DavMultiget>({
    bookId: book,
    names: first.rest,
    op: "multiget",
  });
  expect(second.cards.map((entry) => entry.name)).toEqual(names.slice(16));
  expect(second.rest).toEqual([]);
});

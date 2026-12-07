import {
  destroyBudget,
  MAX_OBJECT_SHARES,
  SHARE_RESERVE,
  verifyInvariants,
} from "@cubby/store";
import type { ShareTarget } from "@cubby/store";
import { describe, expect, it } from "vitest";

import type { AccountBinding } from "../src/core/types";
import { mimeBuilder } from "../src/index";
import { storeMessage } from "../src/mail/email-store";
import { account, call, contentHash, field, ok, request, T0 } from "./harness";
import type { Account } from "./harness";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const MAIL_SHARE = "urn:ietf:params:jmap:mail:share";

/** Bulwark Lite 1.17.1's "read" preset: every MailboxRights key named. */
const READ = {
  mayAddItems: false,
  mayCreateChild: false,
  mayDelete: false,
  mayReadItems: true,
  mayRemoveItems: false,
  mayRename: false,
  maySetKeywords: false,
  maySetSeen: true,
  mayShare: false,
  maySubmit: false,
};

const targets = (...ids: string[]): Map<string, ShareTarget> =>
  new Map(ids.map((id) => [id, { userId: `user-${id}` }]));

/** The owner, as the Account DO binds them: sharing on, the edge's targets. */
const owner = (...principals: string[]): Account => {
  const a = account("a1");
  a.binding.sharing = {
    actor: {
      credential: { kind: "appPassword", label: "Bulwark" },
      principalId: "a1",
      role: "admin",
      userId: "user-a1",
    },
    enabled: true,
    targets: targets(...principals),
  };
  return a;
};

/** The same Account as a sharee with no Grant sees it: their shares read for each call. */
const sharee = (a: Account, principalId = "p-b"): Account => {
  const userId = `user-${principalId}`;
  const binding: AccountBinding = {
    ...a.binding,
    capabilities: new Set([CORE, MAIL]),
    role: "reader",
    sharesOnly: true,
    sharing: {
      actor: { credential: null, principalId, role: null, userId },
      enabled: true,
      targets: targets("p-c"),
    },
    subscriber: userId,
  };
  Object.defineProperty(binding, "shares", {
    enumerable: true,
    get: () => a.store.shareAccess(principalId, userId),
  });
  return { ...a, binding };
};

/** Shares `mailboxId` with p-b to read, as Bulwark writes it. */
const share = async (a: Account, mailboxId: string) => {
  const set = await ok(a, "Mailbox/set", {
    update: { [mailboxId]: { "shareWith/p-b": READ } },
  });
  expect(Object.keys(set.updated as object)).toEqual([mailboxId]);
};

const mail = (
  a: Account,
  n: number,
  mailboxIds: string[],
  thread = n
): string =>
  a.deliver(
    {
      blobHash: `h${n}`,
      messageId: [`m${n}@example.org`],
      references: [`root${thread}@example.org`],
      subject: `Topic ${thread}`,
    },
    mailboxIds
  );

const changes = async (
  b: Account,
  method: string,
  sinceState: string
): Promise<Record<string, unknown>> => {
  const [name, args] = await call(b, method, { sinceState });
  return name === "error" ? { error: args.type } : args;
};

describe("Mailbox sharing", () => {
  it("takes Bulwark's read preset, lists it back, and lets only an admin share", async () => {
    const a = owner("p-b");
    const team = a.store.createMailbox("Team").unwrap();
    await share(a, team);
    const { methodResponses } = await request(
      a,
      [
        [
          "Mailbox/get",
          { accountId: "a1", ids: [team], properties: ["id", "shareWith"] },
          "g",
        ],
        ["Mailbox/get", { accountId: "a1", ids: [team] }, "all"],
      ],
      { using: [CORE, MAIL, MAIL_SHARE] }
    );
    const [asked, all] = methodResponses.map(([, args]) => args);
    expect(asked?.list).toEqual([{ id: team, shareWith: { "p-b": READ } }]);
    const [got] = (all?.list ?? []) as Record<string, unknown>[];
    expect(got?.myRights).toMatchObject({ mayShare: true, maySubmit: true });
    // Without Mail sharing in `using`, a get of every property reads no shares.
    const plain = await ok(a, "Mailbox/get", { ids: [team] });
    expect(
      Object.keys((plain.list as Record<string, unknown>[])[0] ?? {})
    ).not.toContain("shareWith");
    const member = account("a1", "member");
    member.binding.store = a.store;
    member.binding.db = a.db;
    const rights = await ok(member, "Mailbox/get", {
      ids: [team],
      properties: ["myRights"],
    });
    expect(rights.list).toEqual([
      { id: team, myRights: expect.objectContaining({ mayShare: false }) },
    ]);
  });

  it("refuses mayShare in a Mailbox share", async () => {
    const a = owner("p-b");
    const team = a.store.createMailbox("Team").unwrap();
    const refused = await ok(a, "Mailbox/set", {
      update: {
        [team]: { "shareWith/p-b": { ...READ, mayShare: true } },
      },
    });
    expect(refused.notUpdated).toEqual({
      [team]: {
        description:
          "a Mailbox is shared without maySubmit and mayShare, and with mayRemoveItems whole: mayReadItems, maySetSeen, maySetKeywords, mayAddItems, mayRemoveItems, mayCreateChild, mayRename and mayDelete",
        type: "forbidden",
      },
    });
    // maySetSeen alone brings mayReadItems, and the stored value is reported.
    const alone = await ok(a, "Mailbox/set", {
      update: { [team]: { shareWith: { "p-b": { maySetSeen: true } } } },
    });
    expect(alone.updated).toEqual({ [team]: { shareWith: { "p-b": READ } } });
    // A sharee cannot share on.
    const b = sharee(a);
    const onward = await ok(b, "Mailbox/set", {
      update: { [team]: { "shareWith/p-c": READ } },
    });
    expect(onward.notUpdated).toMatchObject({ [team]: { type: "forbidden" } });
  });

  it("keeps a sharee's $seen their own, with their own counts", async () => {
    const a = owner("p-b");
    const team = a.store.createMailbox("Team").unwrap();
    await share(a, team);
    const id = mail(a, 1, [team]);
    mail(a, 2, [team], 1);
    const b = sharee(a);
    const before = (await field(b, "Mailbox/get", { ids: [team] }, "list")) as {
      unreadEmails: number;
      unreadThreads: number;
      isSubscribed: boolean;
    }[];
    expect(before[0]).toMatchObject({
      isSubscribed: true,
      unreadEmails: 2,
      unreadThreads: 1,
    });
    const set = await ok(b, "Email/set", {
      update: { [id]: { "keywords/$seen": true } },
    });
    expect(Object.keys(set.updated as object)).toEqual([id]);
    const got = await ok(b, "Email/get", {
      ids: [id],
      properties: ["keywords"],
    });
    expect(got.list).toEqual([{ id, keywords: { $seen: true } }]);
    expect(a.store.getEmail(id)?.keywords).toEqual([]);
    const after = (await field(b, "Mailbox/get", { ids: [team] }, "list")) as {
      unreadEmails: number;
    }[];
    expect(after[0]?.unreadEmails).toBe(1);
    const owners = a.store.listMailboxes().find((m) => m.id === team);
    expect(owners?.unreadEmails).toBe(2);
    // Any other write is refused.
    const flag = await ok(b, "Email/set", {
      update: { [id]: { "keywords/$flagged": true } },
    });
    expect(flag.notUpdated).toMatchObject({ [id]: { type: "forbidden" } });
  });

  it("shows a Thread with only its visible Emails, and counts what the sharee sees", async () => {
    const a = owner("p-b");
    const team = a.store.createMailbox("Team").unwrap();
    const inbox = a.store.mailboxIdByRole("inbox");
    await share(a, team);
    const seen = mail(a, 1, [team]);
    const hidden = mail(a, 2, [inbox], 1);
    const threadId = a.store.getEmail(seen)?.threadId ?? "";
    expect(a.store.getEmail(hidden)?.threadId).toBe(threadId);
    const b = sharee(a);
    const thread = await ok(b, "Thread/get", { ids: [threadId] });
    expect(thread.list).toEqual([{ emailIds: [seen], id: threadId }]);
    const query = await ok(b, "Email/query", {
      calculateTotal: true,
      collapseThreads: true,
    });
    expect(query).toMatchObject({ ids: [seen], total: 1 });
    const got = await ok(b, "Email/get", {
      ids: [seen, hidden],
      properties: ["mailboxIds", "threadId"],
    });
    expect(got.list).toEqual([
      { id: seen, mailboxIds: { [team]: true }, threadId },
    ]);
    expect(got.notFound).toEqual([hidden]);
    const counts = await field(b, "Mailbox/get", { ids: [team] }, "list");
    expect(counts).toEqual([
      expect.objectContaining({ totalEmails: 1, totalThreads: 1 }),
    ]);
  });

  it("reports a move between two shared Mailboxes as updated and one out as destroyed", async () => {
    const a = owner("p-b");
    const one = a.store.createMailbox("One").unwrap();
    const two = a.store.createMailbox("Two").unwrap();
    const inbox = a.store.mailboxIdByRole("inbox");
    await share(a, one);
    await share(a, two);
    const moved = mail(a, 1, [one]);
    const left = mail(a, 2, [one]);
    const never = mail(a, 3, [inbox]);
    const b = sharee(a);
    const email = String(await field(b, "Email/get", { ids: [] }, "state"));
    const thread = String(await field(b, "Thread/get", { ids: [] }, "state"));
    a.store.setMailboxes(moved, [two], "jmap").unwrap();
    a.store.setMailboxes(left, [inbox], "jmap").unwrap();
    a.store.setKeywords(never, ["$flagged"], [], "jmap").unwrap();
    const emails = await changes(b, "Email/changes", email);
    expect(emails).toMatchObject({
      created: [],
      destroyed: [left],
      updated: [moved],
    });
    const threads = await changes(b, "Thread/changes", thread);
    expect(threads).toMatchObject({
      created: [],
      destroyed: [a.store.getEmail(left)?.threadId],
      updated: [a.store.getEmail(moved)?.threadId],
    });
    // The Thread state is the sharee's Email state.
    expect(threads.newState).toBe(emails.newState);
  });

  it("floors a sharee's states when a share goes, and the Mailbox is gone for them", async () => {
    const a = owner("p-b");
    const team = a.store.createMailbox("Team").unwrap();
    await share(a, team);
    const id = mail(a, 1, [team]);
    const b = sharee(a);
    const states = {
      email: String(await field(b, "Email/get", { ids: [] }, "state")),
      mailbox: String(await field(b, "Mailbox/get", { ids: [] }, "state")),
      thread: String(await field(b, "Thread/get", { ids: [] }, "state")),
    };
    await ok(a, "Mailbox/set", {
      update: { [team]: { "shareWith/p-b": null } },
    });
    const answers = await Promise.all([
      changes(b, "Mailbox/changes", states.mailbox),
      changes(b, "Email/changes", states.email),
      changes(b, "Thread/changes", states.thread),
    ]);
    expect(answers).toEqual(
      Array.from({ length: 3 }, () => ({ error: "cannotCalculateChanges" }))
    );
    expect(await field(b, "Mailbox/get", { ids: [team] }, "notFound")).toEqual([
      team,
    ]);
    expect(await field(b, "Email/get", { ids: [id] }, "notFound")).toEqual([
      id,
    ]);
  });

  it("answers cannotCalculateChanges for a state below the Tombstones' floor", async () => {
    const a = owner("p-b");
    const team = a.store.createMailbox("Team").unwrap();
    await share(a, team);
    mail(a, 1, [team]);
    const b = sharee(a);
    const email = String(await field(b, "Email/get", { ids: [] }, "state"));
    const thread = String(await field(b, "Thread/get", { ids: [] }, "state"));
    mail(a, 2, [team]);
    // Tombstones were pruned past the state (ADR 0020); the Changes themselves were not.
    a.db.run(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('tombstone_floor', (SELECT value + 1 FROM meta WHERE key = 'change_counter'))"
    );
    expect(await changes(b, "Email/changes", email)).toEqual({
      error: "cannotCalculateChanges",
    });
    expect(await changes(b, "Thread/changes", thread)).toEqual({
      error: "cannotCalculateChanges",
    });
    // The owner's state is not bounded by it.
    const [name] = await call(a, "Email/changes", { sinceState: email });
    expect(name).toBe("Email/changes");
  });

  it("shares a Mailbox made under a shared one as its parent is", async () => {
    const a = owner("p-b");
    const parent = a.store.createMailbox("Family").unwrap();
    await share(a, parent);
    a.db.run("DELETE FROM jobs");
    const created = await ok(a, "Mailbox/set", {
      create: { kid: { name: "Trips", parentId: parent } },
    });
    const child = String(
      (created.created as Record<string, { id: string }>).kid?.id
    );
    expect(a.store.mailboxShares().get(child)).toEqual(
      new Map([["p-b", "lrs"]])
    );
    // Told to the sharee and the owner as any new share is.
    const jobs = a.db
      .exec<{ kind: string }>("SELECT kind FROM jobs ORDER BY kind")
      .map((row) => row.kind);
    expect(jobs).toEqual(
      expect.arrayContaining(["share alarm", "share notice"])
    );
    const b = sharee(a);
    const seen = await ok(b, "Mailbox/get", {
      ids: [parent, child],
      properties: ["parentId"],
    });
    expect(seen.list).toEqual([
      { id: parent, parentId: null },
      { id: child, parentId: parent },
    ]);
    // A later change to the parent does not flow down.
    await ok(a, "Mailbox/set", {
      update: { [parent]: { "shareWith/p-b": null } },
    });
    expect(a.store.mailboxShares().has(child)).toBe(true);
    const orphan = await ok(b, "Mailbox/get", {
      ids: [child],
      properties: ["parentId"],
    });
    expect(orphan.list).toEqual([{ id: child, parentId: null }]);
  });

  it("drops a destroyed Mailbox's shares, telling each sharee", async () => {
    const a = owner("p-b");
    const team = a.store.createMailbox("Team").unwrap();
    await share(a, team);
    a.db.run("DELETE FROM jobs");
    await ok(a, "Mailbox/set", { destroy: [team] });
    expect(a.store.mailboxShares().size).toBe(0);
    const kinds = a.db
      .exec<{ kind: string }>("SELECT kind FROM jobs")
      .map((row) => row.kind);
    expect(kinds).toEqual(
      expect.arrayContaining(["share notice", "share edge"])
    );
  });

  it("makes no Mailbox when its create's shareWith is refused", async () => {
    const a = owner("p-b");
    const refused = await ok(a, "Mailbox/set", {
      create: {
        f: {
          name: "Never",
          shareWith: { "p-b": { ...READ, mayShare: true } },
        },
      },
    });
    expect(refused.notCreated).toMatchObject({ f: { type: "forbidden" } });
    expect(a.store.listMailboxes().map((m) => m.name)).not.toContain("Never");
    const made = await ok(a, "Mailbox/set", {
      create: { f: { name: "Shared", shareWith: { "p-b": READ } } },
    });
    const id = String((made.created as Record<string, { id: string }>).f?.id);
    expect(a.store.mailboxShares().get(id)).toEqual(new Map([["p-b", "lrs"]]));
  });

  it("inherits nothing while sharing is off, and only what fits under the cap", async () => {
    const a = owner("p-b", "p-c");
    const parent = a.store.createMailbox("Family").unwrap();
    await ok(a, "Mailbox/set", {
      update: { [parent]: { "shareWith/p-b": READ, "shareWith/p-c": READ } },
    });
    a.store.writeSettings({ ...a.store.settings(), sharingObjects: false });
    const off = a.store.createMailbox("Off", parent).unwrap();
    expect(a.store.mailboxShares().has(off)).toBe(false);
    a.store.writeSettings({ ...a.store.settings(), sharingObjects: true });
    // One share short of the Account's cap: the create succeeds with one of the parent's two.
    a.db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 497)
       INSERT INTO object_shares (kind, objectId, principalId, userId, rights, createdAt, changeId)
       SELECT 'Mailbox', ?, 'filler-' || i, 'filler-' || i, 'lrs', 0, 1 FROM n`,
      Number(parent)
    );
    const fits = a.store.createMailbox("Fits", parent).unwrap();
    expect(a.store.mailboxShares().get(fits)?.size).toBe(1);
    const full = a.store.createMailbox("Full", parent).unwrap();
    expect(a.store.mailboxShares().has(full)).toBe(false);
  });

  it("needs maySetSeen for a sharee's $seen", async () => {
    const a = owner("p-b");
    const team = a.store.createMailbox("Team").unwrap();
    a.store
      .setMailboxShares(team, [{ letters: "lr", principalId: "p-b" }], {
        actor: {
          credential: null,
          principalId: "a1",
          role: "admin",
          userId: "user-a1",
        },
        targets: targets("p-b"),
      })
      .unwrap();
    const id = mail(a, 1, [team]);
    const set = await ok(sharee(a), "Email/set", {
      update: { [id]: { "keywords/$seen": true } },
    });
    expect(set.notUpdated).toMatchObject({ [id]: { type: "forbidden" } });
  });

  it("refuses a sharee's shareWith before their isSubscribed is written", async () => {
    const a = owner("p-b");
    const team = a.store.createMailbox("Team").unwrap();
    await share(a, team);
    const b = sharee(a);
    const set = await ok(b, "Mailbox/set", {
      update: { [team]: { isSubscribed: false, "shareWith/p-c": READ } },
    });
    expect(set.notUpdated).toMatchObject({ [team]: { type: "forbidden" } });
    const [mailbox] = (await field(
      b,
      "Mailbox/get",
      { ids: [team] },
      "list"
    )) as {
      isSubscribed: boolean;
    }[];
    expect(mailbox?.isSubscribed).toBe(true);
  });

  it("moves no Thread for a hidden sibling's change, and reports a Thread merged away", async () => {
    const a = owner("p-b");
    const team = a.store.createMailbox("Team").unwrap();
    const inbox = a.store.mailboxIdByRole("inbox");
    await share(a, team);
    const seen = mail(a, 1, [team], 7);
    const hidden = mail(a, 2, [inbox], 7);
    const b = sharee(a);
    const state = String(await field(b, "Thread/get", { ids: [] }, "state"));
    a.store.setKeywords(hidden, ["$flagged"], [], "jmap").unwrap();
    expect(await changes(b, "Thread/changes", state)).toMatchObject({
      created: [],
      destroyed: [],
      updated: [],
    });
    // Thread A (one visible Email) merges into Thread B (two), which a later Email cites both of.
    const deliverRefs = (n: number, references: string[]) =>
      a.deliver(
        {
          blobHash: `h${n}`,
          messageId: [`m${n}@example.org`],
          references,
          subject: "Merge",
        },
        [team]
      );
    const inA = deliverRefs(10, ["rootA@example.org"]);
    deliverRefs(11, ["rootB@example.org"]);
    deliverRefs(12, ["rootB@example.org"]);
    const threadA = a.store.getEmail(inA)?.threadId;
    const before = String(await field(b, "Thread/get", { ids: [] }, "state"));
    deliverRefs(13, ["rootA@example.org", "rootB@example.org"]);
    expect(a.store.getEmail(inA)?.threadId).not.toBe(threadA);
    const merged = await changes(b, "Thread/changes", before);
    expect(merged.destroyed).toEqual([threadA]);
    expect(merged.updated).toEqual([a.store.getEmail(inA)?.threadId]);
    expect(seen).not.toBe(hidden);
  });

  it("does not report a Thread merged away that the sharee saw no Email of", async () => {
    const a = owner("p-b");
    const team = a.store.createMailbox("Team").unwrap();
    const inbox = a.store.mailboxIdByRole("inbox");
    await share(a, team);
    const b = sharee(a);
    const deliverRefs = (n: number, references: string[], into: string) =>
      a.deliver(
        {
          blobHash: `h${n}`,
          messageId: [`m${n}@example.org`],
          references,
          subject: "Merge",
        },
        [into]
      );
    // Thread A's one Email is in the owner's Inbox, which the sharee does not read.
    const inA = deliverRefs(10, ["rootA@example.org"], inbox);
    const inB = deliverRefs(11, ["rootB@example.org"], team);
    deliverRefs(12, ["rootB@example.org"], team);
    const threadA = a.store.getEmail(inA)?.threadId;
    const before = String(await field(b, "Thread/get", { ids: [] }, "state"));
    deliverRefs(13, ["rootA@example.org", "rootB@example.org"], team);
    expect(a.store.getEmail(inA)?.threadId).not.toBe(threadA);
    const merged = await changes(b, "Thread/changes", before);
    expect(merged.destroyed).toEqual([]);
    expect(merged.updated).toEqual([a.store.getEmail(inB)?.threadId]);
  });
});

/** Bulwark Lite 1.17.1's read preset with the Keywords: `l r s w` (ADR 0057). */
const KEYWORDS = { ...READ, maySetKeywords: true };

/** The owner with Team shared to p-b with the Keywords and Read shared to read alone. */
const shared = async () => {
  const a = owner("p-b");
  const team = a.store.createMailbox("Team").unwrap();
  const read = a.store.createMailbox("Read").unwrap();
  const set = await ok(a, "Mailbox/set", {
    update: {
      [read]: { "shareWith/p-b": READ },
      [team]: { "shareWith/p-b": KEYWORDS },
    },
  });
  expect(set.updated).toEqual({ [read]: null, [team]: null });
  expect(a.store.mailboxShares().get(team)).toEqual(new Map([["p-b", "lrsw"]]));
  return { a, b: sharee(a), read, team };
};

const keywordsOf = (a: Account, id: string) =>
  a.store.getEmail(id)?.keywords.toSorted();

describe("Keywords through a Mailbox share (ADR 0057)", () => {
  it("shows maySetKeywords and lets the sharee flag an Email; the owner sees the Change", async () => {
    const { a, b, team } = await shared();
    const id = mail(a, 1, [team]);
    const [mailbox] = (await field(
      b,
      "Mailbox/get",
      { ids: [team] },
      "list"
    )) as {
      myRights: Record<string, boolean>;
    }[];
    expect(mailbox?.myRights).toMatchObject({
      mayAddItems: false,
      mayRemoveItems: false,
      maySetKeywords: true,
      maySetSeen: true,
    });
    const state = String(await field(a, "Email/get", { ids: [] }, "state"));
    const set = await ok(b, "Email/set", {
      update: { [id]: { "keywords/$flagged": true, "keywords/$seen": true } },
    });
    expect(set.updated).toEqual({ [id]: null });
    // $flagged is the Account's; $seen stays the sharee's own (ADR 0024).
    expect(keywordsOf(a, id)).toEqual(["$flagged"]);
    expect(await changes(a, "Email/changes", state)).toMatchObject({
      updated: [id],
    });
  });

  it("flags an Email also in a Mailbox the sharee cannot see, leaving that Membership unnamed and unchanged", async () => {
    const { a, b, team } = await shared();
    const inbox = a.store.mailboxIdByRole("inbox");
    const id = mail(a, 1, [team, inbox]);
    const set = await ok(b, "Email/set", {
      update: { [id]: { keywords: { $answered: true } } },
    });
    // Nothing comes back: no Mailbox, the hidden one least.
    expect(set).toMatchObject({ notUpdated: null, updated: { [id]: null } });
    expect(a.store.getEmail(id)).toMatchObject({
      keywords: ["$answered"],
      mailboxIds: [team, inbox].toSorted(),
    });
  });

  it("needs maySetKeywords on every Mailbox of the Email the sharee sees", async () => {
    const { a, b, read, team } = await shared();
    const both = mail(a, 1, [team, read]);
    const readOnly = mail(a, 2, [read]);
    const set = await ok(b, "Email/set", {
      update: {
        [both]: { "keywords/$flagged": true },
        [readOnly]: { "keywords/$flagged": true },
      },
    });
    const refusal = {
      description:
        "setting keywords needs maySetKeywords on every Mailbox of the Email",
      type: "forbidden",
    };
    expect(set.notUpdated).toEqual({ [both]: refusal, [readOnly]: refusal });
    expect(keywordsOf(a, both)).toEqual([]);
    // Their own $seen needs maySetSeen on one of them, which both give.
    const seen = await ok(b, "Email/set", {
      update: { [readOnly]: { "keywords/$seen": true } },
    });
    expect(seen.updated).toEqual({ [readOnly]: null });
  });

  it("answers notFound for an Email the sharee cannot see, and refuses a move without mayAddItems and a destroy without mayRemoveItems", async () => {
    const { a, b, read, team } = await shared();
    const hidden = mail(a, 1, [a.store.mailboxIdByRole("inbox")]);
    const id = mail(a, 2, [team]);
    const set = await ok(b, "Email/set", {
      update: {
        [hidden]: { "keywords/$flagged": true },
        [id]: { [`mailboxIds/${read}`]: true },
      },
    });
    expect(set.notUpdated).toEqual({
      [hidden]: { type: "notFound" },
      [id]: {
        description:
          "moving needs mayAddItems on each Mailbox added and mayRemoveItems on each removed",
        type: "forbidden",
      },
    });
    expect(keywordsOf(a, hidden)).toEqual([]);
    const destroyed = await ok(b, "Email/set", { destroy: [hidden, id] });
    expect(destroyed.notDestroyed).toEqual({
      [hidden]: { description: `Email ${hidden} not found`, type: "notFound" },
      [id]: {
        description:
          "destroying needs mayRemoveItems on every Mailbox of the Email",
        type: "forbidden",
      },
    });
    expect(a.store.getEmail(id)?.mailboxIds).toEqual([team]);
  });

  it("trains no Bayes model on a sharee's $junk", async () => {
    const { a, b, team } = await shared();
    const id = mail(a, 1, [team]);
    a.db.run("DELETE FROM jobs");
    const set = await ok(b, "Email/set", {
      update: { [id]: { "keywords/$junk": true } },
    });
    expect(set.updated).toEqual({ [id]: null });
    expect(keywordsOf(a, id)).toEqual(["$junk"]);
    const trains = () =>
      a.db.exec<{ n: number }>(
        "SELECT count(*) AS n FROM jobs WHERE kind = 'bayes train'"
      );
    expect(trains()).toEqual([{ n: 0 }]);
    // The owner's own label trains, as before.
    await ok(a, "Email/set", {
      update: { [id]: { "keywords/$notjunk": true } },
    });
    expect(trains()).toEqual([{ n: 1 }]);
  });

  it("lets a reader by Grant set the Keywords where their shares give maySetKeywords on every Mailbox (ADR 0031's union)", async () => {
    const { a, read, team } = await shared();
    // p-b also holds a reader Grant: their Role and their shares together, every Mailbox seen.
    const binding: AccountBinding = {
      ...a.binding,
      role: "reader",
      subscriber: "user-p-b",
    };
    Object.defineProperty(binding, "shares", {
      enumerable: true,
      get: () => a.store.shareAccess("p-b", "user-p-b"),
    });
    const reader = { ...a, binding };
    const inbox = a.store.mailboxIdByRole("inbox");
    const inTeam = mail(a, 1, [team]);
    const inBoth = mail(a, 2, [team, read]);
    const withInbox = mail(a, 3, [team, inbox]);
    const [rights] = (await field(
      reader,
      "Mailbox/get",
      { ids: [team] },
      "list"
    )) as {
      myRights: Record<string, boolean>;
    }[];
    expect(rights?.myRights.maySetKeywords).toBe(true);
    a.db.run("DELETE FROM jobs");
    const set = await ok(reader, "Email/set", {
      update: {
        [inBoth]: { "keywords/$flagged": true },
        [inTeam]: { "keywords/$junk": true },
        [withInbox]: { "keywords/$flagged": true },
      },
    });
    expect(set.updated).toEqual({ [inTeam]: null });
    const refused = {
      description: "the reader Role can change only $seen",
      type: "forbidden",
    };
    expect(set.notUpdated).toEqual({
      [inBoth]: refused,
      [withInbox]: refused,
    });
    expect(keywordsOf(a, inTeam)).toEqual(["$junk"]);
    // Their label is not the owner's: no Bayes training.
    expect(
      a.db.exec<{ n: number }>(
        "SELECT count(*) AS n FROM jobs WHERE kind = 'bayes train'"
      )
    ).toEqual([{ n: 0 }]);
  });
});

/** Bulwark's read preset with adding and removing: `l r s i t e` (ADR 0057 slice 3). */
const MOVES = { ...READ, mayAddItems: true, mayRemoveItems: true };

/**
 * The owner with Team and Other shared to p-b to add and remove, Read shared to read alone, and
 * Hidden not shared.
 */
const movable = async () => {
  const a = owner("p-b");
  const team = a.store.createMailbox("Team").unwrap();
  const other = a.store.createMailbox("Other").unwrap();
  const read = a.store.createMailbox("Read").unwrap();
  const hidden = a.store.createMailbox("Hidden").unwrap();
  const set = await ok(a, "Mailbox/set", {
    update: {
      [other]: { "shareWith/p-b": MOVES },
      [read]: { "shareWith/p-b": READ },
      [team]: { "shareWith/p-b": MOVES },
    },
  });
  expect(set.updated).toEqual({ [other]: null, [read]: null, [team]: null });
  expect(a.store.mailboxShares().get(team)).toEqual(
    new Map([["p-b", "lrsite"]])
  );
  return { a, b: sharee(a), hidden, other, read, team };
};

const mailboxesOf = (a: Account, id: string) =>
  a.store.getEmail(id)?.mailboxIds.toSorted();

const tombstones = (a: Account, id: string, mailboxId: string) =>
  a.db.exec<{ n: number }>(
    "SELECT count(*) AS n FROM tombstones WHERE emailId = ? AND mailboxId = ?",
    Number(id),
    Number(mailboxId)
  )[0]?.n;

describe("Adding and removing through a Mailbox share (ADR 0057 slice 3)", () => {
  it("moves between shared Mailboxes by path and whole, keeping the hidden Membership unnamed", async () => {
    const { a, b, hidden, other, team } = await movable();
    const [rights] = (await field(
      b,
      "Mailbox/get",
      { ids: [team] },
      "list"
    )) as { myRights: Record<string, boolean> }[];
    expect(rights?.myRights).toMatchObject({
      mayAddItems: true,
      mayRemoveItems: true,
    });
    const byPath = mail(a, 1, [team, hidden]);
    const whole = mail(a, 2, [team, hidden]);
    const state = String(await field(a, "Email/get", { ids: [] }, "state"));
    a.db.run("DELETE FROM jobs");
    const set = await ok(b, "Email/set", {
      update: {
        [byPath]: {
          [`mailboxIds/${team}`]: null,
          [`mailboxIds/${other}`]: true,
        },
        [whole]: { mailboxIds: { [other]: true } },
      },
    });
    // Nothing comes back: the hidden Membership is not named.
    expect(set).toMatchObject({
      notUpdated: null,
      updated: { [byPath]: null, [whole]: null },
    });
    for (const id of [byPath, whole]) {
      expect(mailboxesOf(a, id)).toEqual([other, hidden].toSorted());
      expect(tombstones(a, id, team)).toBe(1);
    }
    // A shared Change the owner sees, training nothing.
    expect(await changes(a, "Email/changes", state)).toMatchObject({
      updated: [byPath, whole].toSorted(),
    });
    expect(
      a.db.exec<{ n: number }>(
        "SELECT count(*) AS n FROM jobs WHERE kind = 'bayes train'"
      )
    ).toEqual([{ n: 0 }]);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("moves for a sharee's app password that organises, which shows no mayRemoveItems and destroys nothing (ADR 0065)", async () => {
    const { a, b, hidden, other, team } = await movable();
    const organiser: Account = {
      ...b,
      binding: { ...b.binding, allow: ["read", "mail:organise"] },
    };
    const [rights] = (await field(
      organiser,
      "Mailbox/get",
      { ids: [team] },
      "list"
    )) as { myRights: Record<string, boolean> }[];
    expect(rights?.myRights).toMatchObject({
      mayAddItems: true,
      mayRemoveItems: false,
    });
    const id = mail(a, 1, [team, hidden]);
    const set = await ok(organiser, "Email/set", {
      destroy: [id],
      update: { [id]: { mailboxIds: { [other]: true } } },
    });
    expect(set).toMatchObject({
      notDestroyed: {
        [id]: {
          description: "this app password lacks mail:destroy",
          type: "forbidden",
        },
      },
      updated: { [id]: null },
    });
    expect(mailboxesOf(a, id)).toEqual([other, hidden].toSorted());
  });

  it("answers a hidden Mailbox as one that does not exist, and removing it changes nothing", async () => {
    const { a, b, hidden, team } = await movable();
    const id = mail(a, 1, [team, hidden]);
    const other = mail(a, 2, [team]);
    const missing = "9999";
    const owners = await ok(a, "Email/set", {
      update: { [other]: { [`mailboxIds/${missing}`]: true } },
    });
    const set = await ok(b, "Email/set", {
      update: {
        [id]: { [`mailboxIds/${hidden}`]: true },
        [other]: { [`mailboxIds/${missing}`]: true },
      },
    });
    const notUpdated = set.notUpdated as Record<string, unknown>;
    expect(notUpdated[other]).toEqual(
      (owners.notUpdated as Record<string, unknown>)[other]
    );
    expect(notUpdated[id]).toEqual({
      description: `Mailbox ${hidden} not found`,
      properties: ["mailboxIds"],
      type: "invalidProperties",
    });
    expect(JSON.stringify(notUpdated[id]).replace(hidden, missing)).toBe(
      JSON.stringify(notUpdated[other])
    );
    // A whole set naming it is refused alike.
    const whole = await ok(b, "Email/set", {
      update: { [id]: { mailboxIds: { [hidden]: true, [team]: true } } },
    });
    expect(whole.notUpdated).toEqual({ [id]: notUpdated[id] });
    // Removing it is removing nothing they see.
    const removed = await ok(b, "Email/set", {
      update: { [id]: { [`mailboxIds/${hidden}`]: null } },
    });
    expect(removed.updated).toEqual({ [id]: null });
    expect(mailboxesOf(a, id)).toEqual([team, hidden].toSorted());
  });

  it("needs mayAddItems on each Mailbox added and mayRemoveItems on each removed", async () => {
    const { a, b, read, team } = await movable();
    const inTeam = mail(a, 1, [team]);
    const inRead = mail(a, 2, [read, team]);
    const set = await ok(b, "Email/set", {
      update: {
        [inRead]: { [`mailboxIds/${read}`]: null },
        [inTeam]: { [`mailboxIds/${read}`]: true },
      },
    });
    const refusal = {
      description:
        "moving needs mayAddItems on each Mailbox added and mayRemoveItems on each removed",
      type: "forbidden",
    };
    expect(set.notUpdated).toEqual({ [inRead]: refusal, [inTeam]: refusal });
    expect(mailboxesOf(a, inTeam)).toEqual([team]);
    expect(mailboxesOf(a, inRead)).toEqual([read, team].toSorted());
  });

  it("refuses leaving no visible Mailbox as the owner is refused leaving none, whatever hidden ones remain", async () => {
    const { a, b, hidden, team } = await movable();
    const kept = mail(a, 1, [team, hidden]);
    const byPath = mail(a, 3, [team, hidden]);
    const alone = mail(a, 2, [team]);
    const set = await ok(b, "Email/set", {
      update: {
        [alone]: { [`mailboxIds/${team}`]: null },
        [byPath]: { [`mailboxIds/${team}`]: null },
        [kept]: { mailboxIds: {} },
      },
    });
    const owners = await ok(a, "Email/set", {
      update: { [alone]: { [`mailboxIds/${team}`]: null } },
    });
    const ownersAnswer = (owners.notUpdated as Record<string, unknown>)[alone];
    expect(ownersAnswer).toMatchObject({ type: "invalidProperties" });
    // The same answer for both: neither names the hidden Membership.
    expect(set.updated).toBeNull();
    expect(set.notUpdated).toEqual({
      [alone]: ownersAnswer,
      [byPath]: ownersAnswer,
      [kept]: ownersAnswer,
    });
    expect(mailboxesOf(a, kept)).toEqual([team, hidden].toSorted());
    expect(mailboxesOf(a, byPath)).toEqual([team, hidden].toSorted());
    expect(mailboxesOf(a, alone)).toEqual([team]);
  });

  it("never gives mayAddItems on Trash or Junk (D2), and removes from them with mayRemoveItems", async () => {
    const { a, b, team } = await movable();
    const trash = a.store.mailboxIdByRole("trash");
    const junk = a.store.mailboxIdByRole("junk");
    const inbox = a.store.mailboxIdByRole("inbox");
    await ok(a, "Mailbox/set", {
      update: {
        [junk]: { "shareWith/p-b": MOVES },
        [trash]: { "shareWith/p-b": MOVES },
      },
    });
    const rights = (await field(
      b,
      "Mailbox/get",
      { ids: [trash, junk] },
      "list"
    )) as { myRights: Record<string, boolean> }[];
    for (const mailbox of rights) {
      expect(mailbox.myRights).toMatchObject({
        mayAddItems: false,
        mayReadItems: true,
        mayRemoveItems: true,
      });
    }
    // The owner's shareWith shows what they gave.
    expect(a.store.mailboxShares().get(trash)?.get("p-b")).toBe("lrsite");
    const withInbox = mail(a, 1, [team, inbox]);
    const set = await ok(b, "Email/set", {
      update: { [withInbox]: { [`mailboxIds/${trash}`]: true } },
    });
    expect(set.notUpdated).toMatchObject({
      [withInbox]: { type: "forbidden" },
    });
    expect(mailboxesOf(a, withInbox)).toEqual([team, inbox].toSorted());
    // Out of Junk into Team: removed with t e, added with i; the sharee's move trains nothing.
    const spam = mail(a, 2, [junk]);
    a.db.run("DELETE FROM jobs");
    const out = await ok(b, "Email/set", {
      update: {
        [spam]: { [`mailboxIds/${junk}`]: null, [`mailboxIds/${team}`]: true },
      },
    });
    expect(out.updated).toEqual({ [spam]: null });
    expect(mailboxesOf(a, spam)).toEqual([team]);
    expect(
      a.db.exec<{ n: number }>(
        "SELECT count(*) AS n FROM jobs WHERE kind = 'bayes train'"
      )
    ).toEqual([{ n: 0 }]);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("lets a reader by Grant move where their shares give the letters (ADR 0031's union)", async () => {
    const { a, other, read, team } = await movable();
    const binding: AccountBinding = {
      ...a.binding,
      role: "reader",
      subscriber: "user-p-b",
    };
    Object.defineProperty(binding, "shares", {
      enumerable: true,
      get: () => a.store.shareAccess("p-b", "user-p-b"),
    });
    const reader = { ...a, binding };
    const moved = mail(a, 1, [team]);
    const refused = mail(a, 2, [team]);
    const set = await ok(reader, "Email/set", {
      update: {
        [moved]: { mailboxIds: { [other]: true } },
        [refused]: { [`mailboxIds/${read}`]: true },
      },
    });
    expect(set.updated).toEqual({ [moved]: null });
    expect(set.notUpdated).toEqual({
      [refused]: {
        description: "the reader Role can change only $seen",
        type: "forbidden",
      },
    });
    expect(mailboxesOf(a, moved)).toEqual([other]);
  });
});

const blobRefs = (a: Account, hash: string) =>
  a.db.exec<{ refcount: number }>(
    "SELECT refcount FROM blobs WHERE hash = ?",
    hash
  )[0]?.refcount;

/** A sharee's Email/set destroy and what they read after it, every field of each answer. */
const destroyAndLook = async (
  b: Account,
  id: string,
  threadId: string,
  sinceState: string
) => {
  const set = await ok(b, "Email/set", { destroy: [id] });
  return {
    changes: await changes(b, "Email/changes", sinceState),
    get: await ok(b, "Email/get", { ids: [id] }),
    mailboxChanges: await changes(b, "Mailbox/changes", sinceState),
    mailboxes: await ok(b, "Mailbox/get", { ids: null }),
    query: await ok(b, "Email/query", {}),
    set,
    thread: await ok(b, "Thread/get", { ids: [threadId] }),
    threads: await changes(b, "Thread/changes", sinceState),
  };
};

const NO_REMOVE = {
  description: "destroying needs mayRemoveItems on every Mailbox of the Email",
  type: "forbidden",
};

describe("Email/set destroy through a Mailbox share (ADR 0057 slice 4, D3)", () => {
  it("takes the Email out of the Mailboxes the sharee sees, keeps the hidden Membership, and destroys it when none is left", async () => {
    const { a, b, hidden, other, team } = await movable();
    const kept = mail(a, 1, [team, other, hidden]);
    const gone = mail(a, 2, [team]);
    expect([blobRefs(a, "h1"), blobRefs(a, "h2")]).toEqual([1, 1]);
    const state = String(await field(b, "Email/get", { ids: [] }, "state"));
    const ownerState = String(
      await field(a, "Email/get", { ids: [] }, "state")
    );
    a.db.run("DELETE FROM jobs");
    const set = await ok(b, "Email/set", { destroy: [kept, gone] });
    expect(set).toMatchObject({
      destroyed: [kept, gone],
      notDestroyed: null,
    });
    // The hidden Membership stays, and the Email with it, for the owner.
    expect(mailboxesOf(a, kept)).toEqual([hidden]);
    expect(tombstones(a, kept, team)).toBe(1);
    expect(tombstones(a, kept, other)).toBe(1);
    expect(blobRefs(a, "h1")).toBe(1);
    // None left: the Email is destroyed, its blob reference with it.
    expect(a.store.getEmail(gone)).toBeNull();
    expect(blobRefs(a, "h2")).toBe(0);
    // The sharee is told both are gone; the owner sees one leave Mailboxes, the other destroyed.
    expect(await changes(b, "Email/changes", state)).toMatchObject({
      destroyed: [kept, gone].toSorted(),
      updated: [],
    });
    expect(await changes(a, "Email/changes", ownerState)).toMatchObject({
      destroyed: [gone],
      updated: [kept],
    });
    expect(
      a.db.exec<{ n: number }>(
        "SELECT count(*) AS n FROM jobs WHERE kind = 'bayes train'"
      )
    ).toEqual([{ n: 0 }]);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("needs mayRemoveItems on every Mailbox of the Email the sharee sees, the hidden ones not counted", async () => {
    const { a, b, hidden, read, team } = await movable();
    const inRead = mail(a, 1, [team, read]);
    const withHidden = mail(a, 2, [team, hidden]);
    const set = await ok(b, "Email/set", { destroy: [inRead, withHidden] });
    expect(set.destroyed).toEqual([withHidden]);
    expect(set.notDestroyed).toEqual({ [inRead]: NO_REMOVE });
    expect(mailboxesOf(a, inRead)).toEqual([team, read].toSorted());
    expect(mailboxesOf(a, withHidden)).toEqual([hidden]);
    // An Email left only in a hidden Mailbox is one that does not exist.
    const owners = await ok(a, "Email/set", { destroy: ["9999"] });
    const again = await ok(b, "Email/set", { destroy: [withHidden] });
    expect(again.notDestroyed).toEqual({
      [withHidden]: {
        description: `Email ${withHidden} not found`,
        type: "notFound",
      },
    });
    expect(
      JSON.stringify(again.notDestroyed).replaceAll(withHidden, "9999")
    ).toBe(JSON.stringify(owners.notDestroyed));
  });

  it.each([
    ["beside another Email of its Thread", true],
    ["alone in its Thread", false],
  ])(
    "answers alike with and without a hidden Membership, %s, in the destroy and in everything read after",
    async (_, sibling) => {
      const runs = await Promise.all(
        [false, true].map(async (hiddenToo) => {
          const { a, b, hidden, team } = await movable();
          const id = mail(a, 1, hiddenToo ? [team, hidden] : [team]);
          mail(a, 2, [team], sibling ? 1 : 2);
          const state = String(
            await field(b, "Email/get", { ids: [] }, "state")
          );
          const threadId = a.store.getEmail(id)?.threadId ?? "";
          const answer = await destroyAndLook(b, id, threadId, state);
          return { answer, left: a.store.getEmail(id) !== null };
        })
      );
      const left = runs.map((run) => run.left);
      const answers = runs.map((run) => run.answer);
      expect(left).toEqual([false, true]);
      const [without, withHidden] = answers;
      expect(without?.set.destroyed).toEqual(["1"]);
      expect(without?.changes).toMatchObject({ destroyed: ["1"] });
      expect(withHidden).toEqual(without);
    }
  );

  it("spends the destroy budget alike for a removal and a destroy: past 500, rateLimit", async () => {
    const { a, b, hidden, team } = await movable();
    const ids = Array.from({ length: 501 }, (_, n) =>
      mail(a, n + 1, n % 2 === 0 ? [team, hidden] : [team])
    );
    const response = await request(b, [
      ["Email/set", { accountId: a.id, destroy: ids.slice(0, 500) }, "0"],
      ["Email/set", { accountId: a.id, destroy: ids.slice(500) }, "1"],
    ]);
    const [first, second] = response.methodResponses.map(
      ([, args]) => args as Record<string, unknown>
    );
    expect(first?.destroyed).toHaveLength(500);
    expect(second?.notDestroyed).toMatchObject({
      [ids[500] ?? ""]: { type: "rateLimit" },
    });
    expect(mailboxesOf(a, ids[500] ?? "")).toEqual([team, hidden].toSorted());
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("keeps a protected notice, as it is kept from the owner", async () => {
    const { a, b, hidden, team } = await movable();
    const id = mail(a, 1, [team, hidden]);
    a.store.protectEmail(id, T0 + 86_400_000);
    const owners = await ok(a, "Email/set", { destroy: [id] });
    const set = await ok(b, "Email/set", { destroy: [id] });
    expect(set.notDestroyed).toEqual(owners.notDestroyed);
    expect(set.notDestroyed).toMatchObject({ [id]: { type: "forbidden" } });
    expect(mailboxesOf(a, id)).toEqual([team, hidden].toSorted());
  });

  it("lets a reader by Grant destroy where their shares give mayRemoveItems on every Mailbox (ADR 0031's union)", async () => {
    const { a, read, team } = await movable();
    const binding: AccountBinding = {
      ...a.binding,
      role: "reader",
      subscriber: "user-p-b",
    };
    Object.defineProperty(binding, "shares", {
      enumerable: true,
      get: () => a.store.shareAccess("p-b", "user-p-b"),
    });
    const reader = { ...a, binding };
    const inbox = a.store.mailboxIdByRole("inbox");
    const inTeam = mail(a, 1, [team]);
    const inRead = mail(a, 2, [team, read]);
    const inInbox = mail(a, 3, [team, inbox]);
    const set = await ok(reader, "Email/set", {
      destroy: [inTeam, inRead, inInbox],
    });
    expect(set.destroyed).toEqual([inTeam]);
    expect(set.notDestroyed).toEqual({
      [inInbox]: NO_REMOVE,
      [inRead]: NO_REMOVE,
    });
    expect(a.store.getEmail(inTeam)).toBeNull();
    expect(blobRefs(a, "h1")).toBe(0);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("refuses a reader by Grant whose only Mailbox share gives l r each Email, as forbidden", async () => {
    const a = owner("p-b");
    const read = a.store.createMailbox("Read").unwrap();
    const set = await ok(a, "Mailbox/set", {
      update: { [read]: { "shareWith/p-b": { ...READ, maySetSeen: false } } },
    });
    expect(set.updated).toEqual({ [read]: null });
    expect(a.store.mailboxShares().get(read)).toEqual(new Map([["p-b", "lr"]]));
    const binding: AccountBinding = {
      ...a.binding,
      role: "reader",
      subscriber: "user-p-b",
    };
    Object.defineProperty(binding, "shares", {
      enumerable: true,
      get: () => a.store.shareAccess("p-b", "user-p-b"),
    });
    const id = mail(a, 1, [read]);
    const destroyed = await ok({ ...a, binding }, "Email/set", {
      destroy: [id],
    });
    expect(destroyed.destroyed).toBeNull();
    expect(destroyed.notDestroyed).toEqual({ [id]: NO_REMOVE });
    expect(mailboxesOf(a, id)).toEqual([read]);
  });

  it("still refuses a reader's destroy without shares", async () => {
    const [readerName, readers] = await call(
      account("r", "reader"),
      "Email/set",
      { destroy: ["1"] }
    );
    expect([readerName, readers.type]).toEqual(["error", "accountReadOnly"]);
  });

  it("keeps a reader by Grant whose shares are not of Mailboxes read-only to destroy", async () => {
    const { a, team } = await movable();
    const id = mail(a, 1, [team]);
    // p-c holds a reader Grant and a Calendar share alone: no Mailbox share to destroy by.
    const binding: AccountBinding = {
      ...a.binding,
      role: "reader",
      shares: {
        principalId: "p-c",
        shares: new Map([["Calendar:1", "lrw"]]),
        userId: "user-p-c",
      },
      subscriber: "user-p-c",
    };
    const [name, args] = await call({ ...a, binding }, "Email/set", {
      destroy: [id],
    });
    expect([name, args.type]).toEqual(["error", "accountReadOnly"]);
    expect(mailboxesOf(a, id)).toEqual([team]);
  });
});

/** A create's entry in `created`. */
const created = (set: Record<string, unknown>, key: string) =>
  (set.created as Record<string, Record<string, unknown>> | null)?.[key];

const draft = (mailboxIds: string[], extra: Record<string, unknown> = {}) => ({
  bodyValues: { t: { value: "hello" } },
  mailboxIds: Object.fromEntries(mailboxIds.map((id) => [id, true])),
  subject: "Draft",
  textBody: [{ partId: "t", type: "text/plain" }],
  ...extra,
});

describe("Creating Emails through a Mailbox share (ADR 0057 slice 5, R11)", () => {
  it("creates in a Mailbox the sharee holds mayAddItems on, their $seen their own, a shared Change training nothing", async () => {
    const { a, b, team } = await movable();
    const state = String(await field(a, "Email/get", { ids: [] }, "state"));
    const shareeState = String(
      await field(b, "Email/get", { ids: [] }, "state")
    );
    a.db.run("DELETE FROM jobs");
    const set = await ok(b, "Email/set", {
      create: { c: draft([team], { keywords: { $seen: true } }) },
    });
    expect(set.notCreated).toBeNull();
    const id = String(created(set, "c")?.id);
    expect(mailboxesOf(a, id)).toEqual([team]);
    // Their $seen is theirs: the owner's Email stays unread.
    expect(keywordsOf(a, id)).toEqual([]);
    const [got] = (await field(
      b,
      "Email/get",
      { ids: [id], properties: ["keywords", "mailboxIds"] },
      "list"
    )) as Record<string, unknown>[];
    expect(got).toEqual({
      id,
      keywords: { $seen: true },
      mailboxIds: { [team]: true },
    });
    expect(await changes(a, "Email/changes", state)).toMatchObject({
      created: [id],
    });
    expect(await changes(b, "Email/changes", shareeState)).toMatchObject({
      created: [id],
    });
    expect(
      a.db.exec<{ n: number }>(
        "SELECT count(*) AS n FROM jobs WHERE kind = 'bayes train'"
      )
    ).toEqual([{ n: 0 }]);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("needs mayAddItems on every Mailbox, maySetKeywords on every one for a shared Keyword, and never adds to Trash", async () => {
    const { a, b, other, read, team } = await movable();
    const trash = a.store.mailboxIdByRole("trash");
    await ok(a, "Mailbox/set", {
      update: {
        [team]: { "shareWith/p-b": { ...MOVES, maySetKeywords: true } },
        [trash]: { "shareWith/p-b": MOVES },
      },
    });
    const set = await ok(b, "Email/set", {
      create: {
        bin: draft([trash]),
        flagged: draft([team], { keywords: { $flagged: true } }),
        flaggedBoth: draft([team, other], { keywords: { $flagged: true } }),
        inRead: draft([read]),
        readToo: draft([team, read]),
        withSeen: draft([read], { keywords: { $seen: true } }),
      },
    });
    const noAdd = {
      description: "creating needs mayAddItems on every Mailbox of the Email",
      type: "forbidden",
    };
    expect(set.notCreated).toEqual({
      bin: noAdd,
      flaggedBoth: {
        description:
          "setting keywords needs maySetKeywords on every Mailbox of the Email",
        type: "forbidden",
      },
      inRead: noAdd,
      readToo: noAdd,
      withSeen: noAdd,
    });
    const id = String(created(set, "flagged")?.id);
    expect(keywordsOf(a, id)).toEqual(["$flagged"]);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("answers a hidden Mailbox as one that does not exist", async () => {
    const { b, hidden, team } = await movable();
    const set = await ok(b, "Email/set", {
      create: { h: draft([team, hidden]), n: draft([team, "9999"]) },
    });
    const notCreated = set.notCreated as Record<string, unknown>;
    expect(notCreated.n).toEqual({
      description: "unknown Mailboxes: 9999",
      properties: ["mailboxIds"],
      type: "invalidProperties",
    });
    expect(JSON.stringify(notCreated.h).replaceAll(hidden, "9999")).toBe(
      JSON.stringify(notCreated.n)
    );
  });

  it("answers a blob the sharee cannot see as one that does not exist", async () => {
    const { a, b, hidden, team } = await movable();
    b.binding.mimeBuilder = mimeBuilder;
    const secret = "Subject: secret\r\n\r\nhidden words\r\n";
    const open = "Subject: open\r\n\r\nshared words\r\n";
    await a.deliverRaw(secret, [hidden]);
    await a.deliverRaw(open, [team]);
    const upload = a.recordUpload("the owner's upload");
    const missing = `b${contentHash("never stored")}`;
    const attach = (blobId: string) =>
      draft([team], { attachments: [{ blobId, type: "message/rfc822" }] });
    const set = await ok(b, "Email/set", {
      create: {
        hidden: attach(`b${contentHash(secret)}`),
        missing: attach(missing),
        upload: attach(upload),
        visible: attach(`b${contentHash(open)}`),
      },
    });
    const notCreated = set.notCreated as Record<string, unknown>;
    expect(Object.keys(notCreated).toSorted()).toEqual([
      "hidden",
      "missing",
      "upload",
    ]);
    expect(notCreated.missing).toMatchObject({
      notFound: [missing],
      type: "blobNotFound",
    });
    for (const [key, blobId] of [
      ["hidden", `b${contentHash(secret)}`],
      ["upload", upload],
    ] as const) {
      expect(JSON.stringify(notCreated[key]).replaceAll(blobId, missing)).toBe(
        JSON.stringify(notCreated.missing)
      );
    }
    expect(created(set, "visible")).toBeDefined();
  });

  it("answers the same message held only in a hidden Mailbox as one never stored: a new Email", async () => {
    const { a, b, hidden, team } = await movable();
    // The bytes the harness's builder makes of `draft`.
    const raw = "From: me@example.org\r\nSubject: Draft\r\n\r\nhello\r\n";
    const held = await a.deliverRaw(raw, [hidden]);
    const set = await ok(b, "Email/set", { create: { c: draft([team]) } });
    expect(set.notCreated).toBeNull();
    const id = String(created(set, "c")?.id);
    expect(id).not.toBe(held);
    expect(mailboxesOf(a, held)).toEqual([hidden]);
    expect(mailboxesOf(a, id)).toEqual([team]);
    // The same bytes again, now in a Mailbox they see, are the Email they made.
    const again = await ok(b, "Email/set", { create: { c: draft([team]) } });
    expect(again.notCreated).toEqual({
      c: expect.objectContaining({ existingId: id, type: "alreadyExists" }),
    });
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("writes a sharee's create of stored bytes to a scratch key, the stored object untouched; the owner's not at all", async () => {
    const { a, b, hidden, team } = await movable();
    const raw = "From: me@example.org\r\nSubject: Draft\r\n\r\nhello\r\n";
    await a.deliverRaw(raw, [hidden]);
    // Held by hidden mail or not, a sharee's create puts the bytes, so its time tells nothing.
    const { scratched, stored } = a.blobs;
    await ok(b, "Email/set", { create: { c: draft([team]) } });
    expect([a.blobs.stored, a.blobs.scratched]).toEqual([
      stored,
      scratched + 1,
    ]);
    await ok(a, "Email/set", { create: { c: draft([team]) } });
    expect([a.blobs.stored, a.blobs.scratched]).toEqual([
      stored,
      scratched + 1,
    ]);
  });

  it.each([
    ["by subject and sender", "Layoffs", {}],
    ["by In-Reply-To", "Re: Layoffs", { inReplyTo: ["s1@corp"] }],
    ["by its own Message-ID", "Layoffs", { messageId: ["s1@corp"] }],
  ])(
    "threads a create over the mail the sharee sees: a probe of a hidden Email %s answers as one matching nothing (R12)",
    async (_, subject, extra) => {
      const runs = await Promise.all(
        [true, false].map(async (matches) => {
          const { a, b, hidden, team } = await movable();
          b.binding.mimeBuilder = mimeBuilder;
          // The hidden Email, or in its place one the probe cannot match.
          const secret = await a.deliverRaw(
            matches
              ? "From: boss@corp.example\r\nTo: owner@x.example\r\nSubject: Layoffs\r\nMessage-ID: <s1@corp>\r\n\r\nsecret\r\n"
              : "From: other@elsewhere.example\r\nSubject: Picnic\r\nMessage-ID: <p1@else>\r\n\r\nother\r\n",
            [hidden]
          );
          const set = await ok(b, "Email/set", {
            create: {
              c: draft([team], {
                from: [{ email: "boss@corp.example" }],
                subject,
                to: [{ email: "owner@x.example" }],
                ...extra,
              }),
            },
          });
          const id = String(created(set, "c")?.id);
          const threadId = String(created(set, "c")?.threadId);
          expect(threadId).not.toBe(a.store.getEmail(secret)?.threadId);
          return {
            set,
            thread: await ok(b, "Thread/get", { ids: [threadId] }),
            threads: await ok(b, "Thread/get", { ids: null }),
            // Bytes differ only by the Date the builder writes; the ids are the answer.
            view: await ok(b, "Email/get", {
              ids: [id],
              properties: ["threadId", "mailboxIds"],
            }),
          };
        })
      );
      const [withHidden, without] = runs.map((run) =>
        JSON.stringify(run, (key, value) =>
          ["blobId", "size", "state"].includes(key) ? undefined : value
        )
      );
      expect(withHidden).toBe(without);
    }
  );

  it.each([
    [
      "a hidden copy taking the visible Email's Message-ID",
      // The direct copy is shared; the list's copy, filed apart, has the same Message-ID.
      "From: boss@corp.example\r\nSubject: Plan\r\nMessage-ID: <y1@corp>\r\n\r\nplan\r\n",
      "From: list@corp.example\r\nSubject: Digest 42\r\nMessage-ID: <y1@corp>\r\n\r\ndigest\r\n",
      { inReplyTo: ["y1@corp"], subject: "Re: Plan" },
      true,
    ],
    [
      "a hidden Email citing an id before the visible one does",
      "From: boss@corp.example\r\nSubject: Budget\r\nMessage-ID: <v3@corp>\r\nReferences: <x1@corp>\r\n\r\nbudget\r\n",
      "From: boss@corp.example\r\nSubject: Other\r\nMessage-ID: <h1@corp>\r\nReferences: <x1@corp>\r\n\r\nother\r\n",
      { references: ["x1@corp"], subject: "Re: Budget" },
      false,
    ],
  ])(
    "threads a create alike whatever hidden mail wrote the Message-IDs it cites: %s (R12)",
    async (_, shownRaw, hiddenRaw, reply, joins) => {
      const runs = await Promise.all(
        [true, false].map(async (matches) => {
          const { a, b, hidden, team } = await movable();
          b.binding.mimeBuilder = mimeBuilder;
          const citesFirst = hiddenRaw.includes("References");
          const decoy =
            "From: other@elsewhere.example\r\nSubject: Picnic\r\nMessage-ID: <p1@else>\r\n\r\nother\r\n";
          const held = matches ? hiddenRaw : decoy;
          // The hidden citer comes first; the hidden copy after the visible Email.
          if (citesFirst) {
            await a.deliverRaw(held, [hidden]);
          }
          const shown = await a.deliverRaw(shownRaw, [team]);
          if (!citesFirst) {
            await a.deliverRaw(held, [hidden]);
          }
          const set = await ok(b, "Email/set", {
            create: {
              c: draft([team], {
                from: [{ email: "boss@corp.example" }],
                ...reply,
              }),
            },
          });
          const threadId = String(created(set, "c")?.threadId);
          return {
            joined: threadId === a.store.getEmail(shown)?.threadId,
            set,
            thread: await ok(b, "Thread/get", { ids: [threadId] }),
          };
        })
      );
      const [withHidden, without] = runs.map((run) =>
        JSON.stringify(run, (key, value) =>
          ["blobId", "size", "state"].includes(key) ? undefined : value
        )
      );
      expect(withHidden).toBe(without);
      // A reply to the visible Email joins it; an id only hidden mail carries finds nothing.
      expect(runs[0]?.joined).toBe(joins);
    }
  );

  it("threads a create with the mail the sharee sees by reply alone, never by subject and sender", async () => {
    const { a, b, team } = await movable();
    b.binding.mimeBuilder = mimeBuilder;
    const shown = await a.deliverRaw(
      "From: boss@corp.example\r\nTo: owner@x.example\r\nSubject: Weekly\r\nMessage-ID: <w1@corp>\r\n\r\nshared\r\n",
      [team]
    );
    const mk = (subject: string, extra: Record<string, unknown> = {}) =>
      draft([team], {
        from: [{ email: "boss@corp.example" }],
        subject,
        to: [{ email: "owner@x.example" }],
        ...extra,
      });
    const set = await ok(b, "Email/set", {
      create: {
        bySubject: mk("Weekly"),
        reply: mk("Re: Weekly", { inReplyTo: ["w1@corp"] }),
      },
    });
    const thread = a.store.getEmail(shown)?.threadId;
    expect(created(set, "reply")?.threadId).toBe(thread);
    // The same subject and sender as a visible Email, without reply headers: a new Thread.
    const own = String(created(set, "bySubject")?.threadId);
    expect(own).not.toBe(thread);
    expect(await field(b, "Thread/get", { ids: [own] }, "list")).toEqual([
      { emailIds: [created(set, "bySubject")?.id], id: own },
    ]);
  });

  it("counts a create's bytes as new in the call's quota budget, whatever hidden Email holds them", async () => {
    const raw = "From: me@example.org\r\nSubject: Draft\r\n\r\nhello\r\n";
    const decoy = "From: me@example.org\r\nSubject: Draft\r\n\r\nhellp\r\n";
    const runs = await Promise.all(
      [raw, decoy].map(async (held) => {
        const { a, hidden, team } = await movable();
        await a.deliverRaw(held, [hidden]);
        const added: number[] = [];
        const stored = await storeMessage(
          a.binding,
          a.blobs,
          new TextEncoder().encode(raw),
          {
            keywords: [],
            mailboxIds: [team],
            receivedAt: new Date(T0).toISOString(),
            sharee: { readable: [Number(team)], userId: "user-p-b" },
          },
          {
            budget: { add: (size) => added.push(size), fits: () => true },
            parses: null,
            trustAuth: false,
          }
        );
        expect(stored.isOk()).toBe(true);
        return added;
      })
    );
    // The bytes the hidden Email holds are counted as the unseen ones are.
    expect(runs[0]).toEqual([raw.length]);
    expect(runs[0]).toEqual(runs[1]);
  });

  it("counts a reader by Grant's create of stored bytes as the usage does: not at all", async () => {
    const raw = "From: me@example.org\r\nSubject: Draft\r\n\r\nhello\r\n";
    const { a, hidden, team } = await movable();
    // Its blob in grace: stored, but no Email holds it, so the create is not a duplicate.
    a.store.destroyEmail(await a.deliverRaw(raw, [hidden])).unwrap();
    const used = a.store.usage().usedBytes;
    const added: number[] = [];
    const stored = await storeMessage(
      a.binding,
      a.blobs,
      new TextEncoder().encode(raw),
      {
        keywords: [],
        mailboxIds: [team],
        receivedAt: new Date(T0).toISOString(),
        sharee: { readable: null, userId: "user-p-b" },
      },
      {
        budget: { add: (size) => added.push(size), fits: () => true },
        parses: null,
        trustAuth: false,
      }
    );
    expect(stored.isOk()).toBe(true);
    expect(added).toEqual([]);
    expect(a.store.usage().usedBytes).toBe(used);
  });

  it("charges the owning Account's quota", async () => {
    const { a, b, team } = await movable();
    a.store.writeSettings({ ...a.store.settings(), quotaSoftBytes: 1 });
    const set = await ok(b, "Email/set", { create: { c: draft([team]) } });
    expect(set.notCreated).toEqual({
      c: expect.objectContaining({ type: "overQuota" }),
    });
    expect(a.blobs.stored).toBe(0);
  });

  it("lets a reader by Grant create where their shares give mayAddItems (ADR 0031's union)", async () => {
    const { a, team } = await movable();
    const binding: AccountBinding = {
      ...a.binding,
      role: "reader",
      subscriber: "user-p-b",
    };
    Object.defineProperty(binding, "shares", {
      enumerable: true,
      get: () => a.store.shareAccess("p-b", "user-p-b"),
    });
    const reader = { ...a, binding };
    const inbox = a.store.mailboxIdByRole("inbox");
    const set = await ok(reader, "Email/set", {
      create: {
        inbox: draft([inbox]),
        team: draft([team], { keywords: { $seen: true } }),
      },
    });
    expect(set.notCreated).toEqual({
      inbox: {
        description: "creating needs mayAddItems on every Mailbox of the Email",
        type: "forbidden",
      },
    });
    const id = String(created(set, "team")?.id);
    expect(mailboxesOf(a, id)).toEqual([team]);
    // The shared $seen stays unset; the reader's own is written.
    expect(keywordsOf(a, id)).toEqual([]);
    expect(
      await field(
        reader,
        "Email/get",
        { ids: [id], properties: ["keywords"] },
        "list"
      )
    ).toEqual([{ id, keywords: { $seen: true } }]);
  });

  it("still refuses a sharee's Email/import, and a reader's creates without shares", async () => {
    const { a, b, team } = await movable();
    const blobId = a.recordUpload("Subject: x\r\n\r\nx\r\n");
    const [importName, imported] = await call(b, "Email/import", {
      emails: { e: { blobId, mailboxIds: { [team]: true } } },
    });
    expect([importName, imported.type]).toEqual(["error", "accountReadOnly"]);
    const [readerName, readers] = await call(
      account("r", "reader"),
      "Email/set",
      { create: { c: draft(["1"]) } }
    );
    expect([readerName, readers.type]).toEqual(["error", "accountReadOnly"]);
  });
});

/** Bulwark Lite's read preset with mayCreateChild: `l r s k` (ADR 0057 R8). */
const CHILDREN = { ...READ, mayCreateChild: true };

/** The owner with Family shared to p-b with mayCreateChild and to p-c to read; Private not shared. */
const parentShared = async () => {
  const a = owner("p-b", "p-c");
  const family = a.store.createMailbox("Family").unwrap();
  const priv = a.store.createMailbox("Private").unwrap();
  await ok(a, "Mailbox/set", {
    update: {
      [family]: { "shareWith/p-b": CHILDREN, "shareWith/p-c": READ },
    },
  });
  a.db.run("DELETE FROM jobs");
  return { a, b: sharee(a), family, priv };
};

const jobKinds = (a: Account) =>
  a.db
    .exec<{ kind: string }>("SELECT kind FROM jobs ORDER BY kind")
    .map((row) => row.kind);

describe("Making children through a Mailbox share (ADR 0057 slice 6, R8)", () => {
  it("makes a child the Account owns, sharing it as its parent is, the maker's first", async () => {
    const { a, b, family } = await parentShared();
    const set = await ok(b, "Mailbox/set", {
      create: {
        // Under a Mailbox made in the same call: the maker holds their copy of the share there.
        grandkid: { name: "2026", parentId: "#kid", sortOrder: 3 },
        kid: { name: "Trips", parentId: family },
      },
    });
    expect(set.notCreated ?? null).toBeNull();
    const made = set.created as Record<string, Record<string, unknown>>;
    const kid = String(made.kid?.id);
    const grandkid = String(made.grandkid?.id);
    expect(made.kid?.myRights).toEqual(CHILDREN);
    expect(made.grandkid?.myRights).toEqual(CHILDREN);
    for (const id of [kid, grandkid]) {
      expect(a.store.mailboxShares().get(id)).toEqual(
        new Map([
          ["p-b", "lrsk"],
          ["p-c", "lrs"],
        ])
      );
    }
    // Each sharee is told of each share; the owner once, by the child alarm, not a notice a share.
    expect(jobKinds(a).filter((kind) => kind !== "share edge")).toEqual([
      ...Array.from({ length: 4 }, () => "share audit"),
      "share child alarm",
      "share child alarm",
      ...Array.from({ length: 4 }, () => "share notice"),
    ]);
    const listed = await ok(b, "Mailbox/get", {
      ids: [kid, grandkid],
      properties: ["name", "parentId", "sortOrder"],
    });
    expect(listed.list).toEqual([
      { id: kid, name: "Trips", parentId: family, sortOrder: 0 },
      { id: grandkid, name: "2026", parentId: kid, sortOrder: 3 },
    ]);
    // p-c, who holds no mayCreateChild, sees it and cannot make one there.
    const c = sharee(a, "p-c");
    const refused = await ok(c, "Mailbox/set", {
      create: { x: { name: "Mine", parentId: kid } },
    });
    expect(refused.notCreated).toEqual({
      x: {
        description: "this Mailbox gives no mayCreateChild",
        type: "forbidden",
      },
    });
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("refuses the top level, and answers a hidden parent exactly as a missing one", async () => {
    const { a, b, priv } = await parentShared();
    const set = await ok(b, "Mailbox/set", {
      create: {
        hidden: { name: "x", parentId: priv },
        missing: { name: "x", parentId: "999999" },
        top: { name: "x" },
      },
    });
    const notCreated = set.notCreated as Record<string, unknown>;
    expect(notCreated.top).toEqual({
      description:
        "a Mailbox made, moved or renamed through a share needs a parent that gives mayCreateChild",
      type: "forbidden",
    });
    expect(notCreated.missing).toEqual({
      description: "parent Mailbox 999999 not found",
      properties: ["parentId"],
      type: "invalidProperties",
    });
    expect(JSON.stringify(notCreated.hidden).replace(priv, "999999")).toBe(
      JSON.stringify(notCreated.missing)
    );
    // The owner's answer for a missing parent is the same.
    const owned = await ok(a, "Mailbox/set", {
      create: { missing: { name: "x", parentId: "999999" } },
    });
    expect(owned.notCreated).toEqual({ missing: notCreated.missing });
    expect(a.store.listMailboxes().filter((m) => m.name === "x")).toEqual([]);
  });

  it("tells a sibling's name taken whether or not the sharee sees it, naming only one they see", async () => {
    const { a, b, family } = await parentShared();
    const hidden = a.store.createMailbox("Secret", family).unwrap();
    await ok(a, "Mailbox/set", {
      update: { [hidden]: { "shareWith/p-b": null } },
    });
    const visible = a.store.createMailbox("Open", family).unwrap();
    const set = await ok(b, "Mailbox/set", {
      create: {
        hidden: { name: "Secret", parentId: family },
        visible: { name: "Open", parentId: family },
      },
    });
    expect(set.notCreated).toEqual({
      hidden: {
        description: "a sibling Mailbox already has this name",
        properties: ["name"],
        type: "invalidProperties",
      },
      visible: {
        description: "a sibling Mailbox already has this name",
        existingId: visible,
        type: "alreadyExists",
      },
    });
  });

  it("counts each child once against the maker's share changes of the day, refused past them", async () => {
    const { a, b, family } = await parentShared();
    await ok(b, "Mailbox/set", {
      create: { kid: { name: "Trips", parentId: family } },
    });
    // One child copying two shares is one change of the maker's day; the owner's are their own.
    const counts = () =>
      a.db.exec<{ userId: string; count: number }>(
        "SELECT userId, count FROM share_change_counts WHERE userId = 'user-p-b'"
      );
    expect(counts()).toEqual([{ count: 1, userId: "user-p-b" }]);
    a.db.run(
      "UPDATE share_change_counts SET count = 99 WHERE userId = 'user-p-b'"
    );
    const set = await ok(b, "Mailbox/set", {
      create: {
        last: { name: "Last", parentId: family },
        over: { name: "Over", parentId: "#last" },
      },
    });
    expect(Object.keys(set.created as object)).toEqual(["last"]);
    expect(set.notCreated).toEqual({
      over: {
        description: "a User changes at most 100 shares a day",
        type: "rateLimit",
      },
    });
    expect(a.store.listMailboxes().map((m) => m.name)).not.toContain("Over");
    // The owner's creates are not counted.
    a.store.createMailbox("Owner's", family).unwrap();
    expect(counts()).toEqual([{ count: 100, userId: "user-p-b" }]);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("refuses a role on a sharee's create before any role Mailbox is looked up", async () => {
    const { a, b, family } = await parentShared();
    const set = await ok(b, "Mailbox/set", {
      create: {
        all: { name: "x", parentId: family, role: "all" },
        archive: { name: "y", parentId: family, role: "archive" },
        made: { name: "z", parentId: family, role: null },
      },
    });
    const refused = {
      description: "a Mailbox made through a share takes no role",
      properties: ["role"],
      type: "invalidProperties",
    };
    // The owner's role `all` names the Archive (M2); a sharee's names nothing, as for any role.
    expect(set.notCreated).toEqual({ all: refused, archive: refused });
    expect(created(set, "made")).toBeDefined();
    const owners = await ok(a, "Mailbox/set", {
      create: { all: { name: "x", role: "all" } },
    });
    expect(owners.notCreated).toMatchObject({
      all: { existingId: a.store.mailboxIdByRole("archive") },
    });
  });

  it("keeps a sharee's isSubscribed false at create, past their copied share", async () => {
    const { b, family } = await parentShared();
    const set = await ok(b, "Mailbox/set", {
      create: { kid: { isSubscribed: false, name: "Quiet", parentId: family } },
    });
    const kid = String(created(set, "kid")?.id);
    expect(created(set, "kid")?.isSubscribed).toBe(false);
    expect(
      await field(
        b,
        "Mailbox/get",
        { ids: [kid], properties: ["isSubscribed"] },
        "list"
      )
    ).toEqual([{ id: kid, isSubscribed: false }]);
  });

  it("refuses renames, moves and destroys to a sharee without mayRename and mayDelete", async () => {
    const { b, family } = await parentShared();
    const made = await ok(b, "Mailbox/set", {
      create: { kid: { name: "Trips", parentId: family } },
    });
    const kid = String(created(made, "kid")?.id);
    const renamed = await ok(b, "Mailbox/set", {
      update: { [kid]: { name: "Holidays" } },
    });
    expect(renamed.notUpdated).toMatchObject({ [kid]: { type: "forbidden" } });
    const destroyed = await ok(b, "Mailbox/set", { destroy: [kid] });
    expect(destroyed.notDestroyed).toEqual({
      [kid]: {
        description: "this Mailbox gives no mayDelete",
        type: "forbidden",
      },
    });
  });

  it("copies the maker's share first past sharing off, and leaves the owner's reserve of shares free", async () => {
    // p-a sorts before the maker p-b: a plain copy under the cap would take p-a's alone.
    const a = owner("p-a", "p-b");
    const family = a.store.createMailbox("Family").unwrap();
    await ok(a, "Mailbox/set", {
      update: {
        [family]: { "shareWith/p-a": READ, "shareWith/p-b": CHILDREN },
      },
    });
    const b = sharee(a);
    const make = async (name: string) => {
      const set = await ok(b, "Mailbox/set", {
        create: { m: { name, parentId: family } },
      });
      const id = created(set, "m")?.id;
      return id === undefined
        ? (set.notCreated as Record<string, unknown>).m
        : a.store.mailboxShares().get(String(id));
    };
    a.store.writeSettings({ ...a.store.settings(), sharingObjects: false });
    expect(await make("Off")).toEqual(new Map([["p-b", "lrsk"]]));
    a.store.writeSettings({ ...a.store.settings(), sharingObjects: true });
    // Filled on another Mailbox, so the children copy Family's two shares alone.
    const other = Number(a.store.createMailbox("Other").unwrap());
    const filler = (n: number) =>
      a.db.run(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO object_shares (kind, objectId, principalId, userId, rights, createdAt, changeId)
         SELECT 'Mailbox', ?, 'filler-' || i, 'filler', 'lrs', 0, 1 FROM n`,
        n,
        other
      );
    const [count] = a.db.exec<{ n: number }>(
      "SELECT count(*) AS n FROM object_shares"
    );
    // Room for both copies with 100 shares left free (ADR 0057 D13).
    filler(MAX_OBJECT_SHARES - SHARE_RESERVE - 2 - (count?.n ?? 0));
    expect(await make("Fits")).toEqual(
      new Map([
        ["p-a", "lrs"],
        ["p-b", "lrsk"],
      ])
    );
    // Two more would eat into the reserve: refused, so a sharee cannot fill the cap.
    expect(await make("Full")).toEqual({
      description:
        "an Account holds at most 500 shares, the last 100 for its owner",
      type: "overQuota",
    });
    expect(a.store.listMailboxes().map((m) => m.name)).not.toContain("Full");
    // The owner's create still copies into the reserve.
    const mine = await ok(a, "Mailbox/set", {
      create: { m: { name: "Mine", parentId: family } },
    });
    expect(a.store.mailboxShares().get(String(created(mine, "m")?.id))).toEqual(
      new Map([
        ["p-a", "lrs"],
        ["p-b", "lrsk"],
      ])
    );
  });

  it("lets a reader by Grant make children where their shares give mayCreateChild", async () => {
    const { a, family } = await parentShared();
    const binding: AccountBinding = {
      ...a.binding,
      role: "reader",
      subscriber: "user-p-b",
    };
    Object.defineProperty(binding, "shares", {
      enumerable: true,
      get: () => a.store.shareAccess("p-b", "user-p-b"),
    });
    const reader = { ...a, binding };
    const set = await ok(reader, "Mailbox/set", {
      create: {
        kid: { name: "Trips", parentId: family },
        top: { name: "Top" },
      },
    });
    expect(set.notCreated).toMatchObject({ top: { type: "forbidden" } });
    const kid = String(created(set, "kid")?.id);
    expect(a.store.mailboxShares().get(kid)?.get("p-b")).toBe("lrsk");
    // A reader with no Mailbox share stays read only.
    const [name, args] = await call(account("r", "reader"), "Mailbox/set", {
      create: { m: { name: "x", parentId: family } },
    });
    expect([name, args.type]).toEqual(["error", "accountReadOnly"]);
  });
});

/** Bulwark Lite's read preset with mayCreateChild, mayRename and mayDelete: `l r s k x`. */
const RENAMES = {
  ...READ,
  mayCreateChild: true,
  mayDelete: true,
  mayRename: true,
};

/**
 * The owner with Family shared to p-b with RENAMES and to p-c to read, and Kid and Other under it
 * sharing it as Family does; Private not shared.
 */
const renamable = async () => {
  const a = owner("p-b", "p-c");
  const family = a.store.createMailbox("Family").unwrap();
  const priv = a.store.createMailbox("Private").unwrap();
  await ok(a, "Mailbox/set", {
    update: {
      [family]: { "shareWith/p-b": RENAMES, "shareWith/p-c": READ },
    },
  });
  const kid = a.store.createMailbox("Kid", family).unwrap();
  const other = a.store.createMailbox("Other", family).unwrap();
  a.db.run("DELETE FROM jobs");
  return { a, b: sharee(a), family, kid, other, priv };
};

/** Gives p-b mayRemoveItems beside RENAMES on `mailboxId`, as emptying it needs; no jobs left. */
const removable = async (a: Account, mailboxId: string) => {
  await ok(a, "Mailbox/set", {
    update: {
      [mailboxId]: {
        "shareWith/p-b": { ...RENAMES, mayRemoveItems: true },
      },
    },
  });
  a.db.run("DELETE FROM jobs");
};

/** A Mailbox under `parentId` that p-b does not see: made sharing its parent's, then unshared. */
const hiddenUnder = async (a: Account, name: string, parentId: string) => {
  const id = a.store.createMailbox(name, parentId).unwrap();
  await ok(a, "Mailbox/set", { update: { [id]: { "shareWith/p-b": null } } });
  return id;
};

describe("Renaming, moving and destroying through a Mailbox share (ADR 0057 slice 7, R9)", () => {
  it("shows mayRename and mayDelete, never on a role Mailbox (M3)", async () => {
    const { a, b, kid } = await renamable();
    const inbox = a.store.mailboxIdByRole("inbox");
    await ok(a, "Mailbox/set", {
      update: { [inbox]: { "shareWith/p-b": RENAMES } },
    });
    const list = (await field(
      b,
      "Mailbox/get",
      { ids: [kid, inbox], properties: ["myRights"] },
      "list"
    )) as { myRights: Record<string, boolean> }[];
    expect(
      list.map((m) => [m.myRights.mayRename, m.myRights.mayDelete])
    ).toEqual([
      [true, true],
      [false, false],
    ]);
    const set = await ok(b, "Mailbox/set", {
      destroy: [inbox],
      update: { [inbox]: { name: "Mine" } },
    });
    expect(set.notUpdated).toMatchObject({ [inbox]: { type: "forbidden" } });
    expect(set.notDestroyed).toEqual({
      [inbox]: {
        description: "role Mailboxes cannot be destroyed",
        type: "forbidden",
      },
    });
  });

  it("renames, and moves under a parent giving mayCreateChild, as a shared Change", async () => {
    const { a, b, family, kid, other } = await renamable();
    const state = String(await field(a, "Mailbox/get", { ids: [] }, "state"));
    const set = await ok(b, "Mailbox/set", {
      update: { [kid]: { name: "Child", parentId: other } },
    });
    expect(set.notUpdated ?? null).toBeNull();
    const moved = a.store.listMailboxes().find((m) => m.id === kid);
    expect([moved?.name, moved?.parentId]).toEqual(["Child", other]);
    const changed = await changes(a, "Mailbox/changes", state);
    expect(changed.updated).toEqual([kid]);
    // Its shares stay its own, as the owner's move keeps them.
    expect(a.store.mailboxShares().get(kid)).toEqual(
      new Map([
        ["p-b", "lrskx"],
        ["p-c", "lrs"],
      ])
    );
    // Back under Family, then the sortOrder, which no letter gives.
    const back = await ok(b, "Mailbox/set", {
      update: { [kid]: { parentId: family } },
    });
    expect(back.notUpdated ?? null).toBeNull();
    const sorted = await ok(b, "Mailbox/set", {
      update: { [kid]: { sortOrder: 5 } },
    });
    expect(sorted.notUpdated).toMatchObject({ [kid]: { type: "forbidden" } });
    // A share without mayRename renames nothing; a sharee's renames count no share change.
    const c = sharee(a, "p-c");
    const refused = await ok(c, "Mailbox/set", {
      update: { [kid]: { name: "Nope" } },
    });
    expect(refused.notUpdated).toMatchObject({ [kid]: { type: "forbidden" } });
    expect(
      a.db.exec("SELECT * FROM share_change_counts WHERE userId = 'user-p-b'")
    ).toEqual([]);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("refuses the top level, a parent without mayCreateChild, and answers a hidden parent as a missing one", async () => {
    const { a, b, family, kid, priv } = await renamable();
    const plain = a.store.createMailbox("Plain", family).unwrap();
    await ok(a, "Mailbox/set", {
      update: { [plain]: { "shareWith/p-b": READ } },
    });
    const tries = { hidden: priv, missing: "999999", plain, top: null };
    const answers: Record<string, unknown> = {};
    for (const [key, parentId] of Object.entries(tries)) {
      // oxlint-disable-next-line no-await-in-loop -- one update a try, each answered alone
      const set = await ok(b, "Mailbox/set", {
        update: { [kid]: { parentId } },
      });
      answers[key] = (set.notUpdated as Record<string, unknown>)[kid];
    }
    expect(answers).toEqual({
      hidden: {
        description: `parent Mailbox ${priv} not found`,
        properties: ["parentId"],
        type: "invalidProperties",
      },
      missing: {
        description: "parent Mailbox 999999 not found",
        properties: ["parentId"],
        type: "invalidProperties",
      },
      plain: {
        description: "this Mailbox gives no mayCreateChild",
        type: "forbidden",
      },
      top: {
        description:
          "a Mailbox made, moved or renamed through a share needs a parent that gives mayCreateChild",
        type: "forbidden",
      },
    });
    // The owner's answer for a missing parent is the same.
    const owned = await ok(a, "Mailbox/set", {
      update: { [kid]: { parentId: "999999" } },
    });
    expect((owned.notUpdated as Record<string, unknown>)[kid]).toEqual(
      answers.missing
    );
    // A hidden Mailbox is not found, to rename as to destroy.
    const hidden = await ok(b, "Mailbox/set", {
      destroy: [priv],
      update: { [priv]: { name: "x" } },
    });
    expect(hidden.notUpdated).toEqual({ [priv]: { type: "notFound" } });
    expect(hidden.notDestroyed).toEqual({ [priv]: { type: "notFound" } });
    expect(a.store.listMailboxes().find((m) => m.id === kid)?.parentId).toBe(
      family
    );
  });

  it("tells a name taken by a hidden sibling as for a visible one, naming only the one they see", async () => {
    const { a, b, family, kid, other } = await renamable();
    await hiddenUnder(a, "Secret", family);
    const set = await ok(b, "Mailbox/set", {
      update: {
        [kid]: { name: "Secret" },
        [other]: { name: "Kid" },
      },
    });
    expect(set.notUpdated).toEqual({
      [kid]: {
        description: "a sibling Mailbox already has this name",
        properties: ["name"],
        type: "invalidProperties",
      },
      [other]: {
        description: "a sibling Mailbox already has this name",
        existingId: kid,
        type: "alreadyExists",
      },
    });
  });

  it("renames only under a parent they see giving mayCreateChild, before any name is checked (D14)", async () => {
    const { a, b, family, kid, priv } = await renamable();
    const inner = a.store.createMailbox("Inner", priv).unwrap();
    await hiddenUnder(a, "Taken", priv);
    const plain = a.store.createMailbox("Plain", family).unwrap();
    const under = a.store.createMailbox("Under", plain).unwrap();
    for (const id of [inner, under]) {
      // oxlint-disable-next-line no-await-in-loop -- one share a Mailbox
      await ok(a, "Mailbox/set", {
        update: { [id]: { "shareWith/p-b": RENAMES } },
      });
    }
    await ok(a, "Mailbox/set", {
      update: { [plain]: { "shareWith/p-b": READ } },
    });
    const [seen] = (await field(
      b,
      "Mailbox/get",
      { ids: [inner], properties: ["parentId"] },
      "list"
    )) as { parentId: string | null }[];
    expect(seen?.parentId).toBeNull();
    // At the top as they see it, under a hidden parent or the Account's top: every name answers
    // alike, a hidden sibling's and the reserved Inbox's too, so none tells what is above.
    const top = {
      description:
        "a Mailbox made, moved or renamed through a share needs a parent that gives mayCreateChild",
      type: "forbidden",
    };
    for (const [id, name] of [
      [inner, "Inside"],
      [inner, "Taken"],
      [inner, "INBOX"],
      [family, "Home"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one rename a try, each answered alone
      const set = await ok(b, "Mailbox/set", {
        update: { [id]: { name, parentId: null } },
      });
      expect((set.notUpdated as Record<string, unknown>)[id], name).toEqual(
        top
      );
    }
    // Under a parent they see without mayCreateChild, as a move there is.
    const set = await ok(b, "Mailbox/set", {
      update: { [under]: { name: "Kid" } },
    });
    expect((set.notUpdated as Record<string, unknown>)[under]).toEqual({
      description: "this Mailbox gives no mayCreateChild",
      type: "forbidden",
    });
    // Under one giving it, the rename goes ahead.
    const renamed = await ok(b, "Mailbox/set", {
      update: { [kid]: { name: "Kiddo" } },
    });
    expect(renamed.notUpdated ?? null).toBeNull();
    expect(a.store.listMailboxes().find((m) => m.id === inner)?.name).toBe(
      "Inner"
    );
  });

  it("orders a sharee's destroys by the depth they see, counting no hidden ancestor", async () => {
    const { a, b, kid, priv } = await renamable();
    const hidden = a.store.createMailbox("Deeper", priv).unwrap();
    const deep = a.store.createMailbox("Deep", hidden).unwrap();
    await ok(a, "Mailbox/set", {
      update: { [deep]: { "shareWith/p-b": RENAMES } },
    });
    // Deep is three down, under two Mailboxes p-b cannot see, and shows at the top; Kid is one down.
    const set = await ok(b, "Mailbox/set", { destroy: [deep, kid] });
    expect(set.destroyed).toEqual([kid, deep]);
  });

  it("answers a destroy with a hidden child exactly as with a visible one", async () => {
    const { a, b, kid, other } = await renamable();
    await hiddenUnder(a, "Hidden", kid);
    a.store.createMailbox("Seen", other).unwrap();
    const set = await ok(b, "Mailbox/set", { destroy: [kid, other] });
    const notDestroyed = set.notDestroyed as Record<string, unknown>;
    expect(notDestroyed[kid]).toEqual({
      description: "the Mailbox has child Mailboxes",
      type: "mailboxHasChild",
    });
    expect(notDestroyed[other]).toEqual(notDestroyed[kid]);
  });

  it("answers mailboxHasEmail whether or not the Emails are in Mailboxes the sharee sees", async () => {
    const { a, b, kid, other, priv } = await renamable();
    mail(a, 1, [kid, priv]);
    mail(a, 2, [other]);
    const set = await ok(b, "Mailbox/set", { destroy: [kid, other] });
    const notDestroyed = set.notDestroyed as Record<string, unknown>;
    expect(notDestroyed[kid]).toEqual({
      description: "the Mailbox still has Emails",
      type: "mailboxHasEmail",
    });
    expect(notDestroyed[other]).toEqual(notDestroyed[kid]);
  });

  it("with onDestroyRemoveEmails keeps the hidden Memberships, destroying only an Email left in none", async () => {
    const { a, b, family, kid, priv } = await renamable();
    const both = mail(a, 1, [kid, priv]);
    const alone = mail(a, 2, [kid]);
    const shown = mail(a, 3, [kid, family]);
    await removable(a, kid);
    const shareeState = String(
      await field(b, "Email/get", { ids: [] }, "state")
    );
    const ownerState = String(
      await field(a, "Email/get", { ids: [] }, "state")
    );
    const set = await ok(b, "Mailbox/set", {
      destroy: [kid],
      onDestroyRemoveEmails: true,
    });
    expect(set.destroyed).toEqual([kid]);
    expect(mailboxesOf(a, both)).toEqual([priv]);
    expect(a.store.getEmail(alone)).toBeNull();
    expect(mailboxesOf(a, shown)).toEqual([family]);
    // Each removal left its Tombstone. The share went with the Mailbox, which floors the sharee's
    // state as the owner's destroy does; what they see again names the hidden Membership nowhere.
    for (const id of [both, shown]) {
      expect(tombstones(a, id, kid)).toBe(1);
    }
    expect(await changes(b, "Email/changes", shareeState)).toEqual({
      error: "cannotCalculateChanges",
    });
    const got = await ok(b, "Email/get", {
      ids: [both, alone, shown],
      properties: ["mailboxIds"],
    });
    expect(got.list).toEqual([{ id: shown, mailboxIds: { [family]: true } }]);
    expect(got.notFound).toEqual([both, alone]);
    const owners = await changes(a, "Email/changes", ownerState);
    expect([owners.destroyed, owners.updated]).toEqual([
      [alone],
      [both, shown].toSorted(),
    ]);
    // The owner is told once, by the child alarm; each sharee of their share's end.
    expect(jobKinds(a).filter((kind) => kind.startsWith("share "))).toEqual([
      "share audit",
      "share audit",
      "share child alarm",
      "share edge",
      "share edge",
      "share notice",
      "share notice",
    ]);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("spends the destroy budget on each removal, whether or not hidden Memberships keep the Email", async () => {
    const { a, kid, priv } = await renamable();
    for (let n = 1; n <= 4; n += 1) {
      mail(a, n, n % 2 === 0 ? [kid, priv] : [kid]);
    }
    await removable(a, kid);
    const budget = destroyBudget();
    a.store
      .destroyMailbox(kid, true, undefined, budget, {
        access: a.store.shareAccess("p-b", "user-p-b"),
        role: "",
        sharesOnly: true,
      })
      .unwrap();
    expect(budget.emails).toBe(destroyBudget().emails - 4);
    // The owner's destroy spends only what it destroys, as before.
    const { a: o, kid: theirs, priv: hidden } = await renamable();
    for (let n = 1; n <= 4; n += 1) {
      mail(o, n, n % 2 === 0 ? [theirs, hidden] : [theirs]);
    }
    const owners = destroyBudget();
    o.store.destroyMailbox(theirs, true, undefined, owners).unwrap();
    expect(owners.emails).toBe(destroyBudget().emails - 2);
  });

  it("refuses emptying a Mailbox without mayRemoveItems, removing nothing, and destroys it empty", async () => {
    const { a, b, kid, other, priv } = await renamable();
    const both = mail(a, 1, [kid, priv]);
    const alone = mail(a, 2, [kid]);
    const set = await ok(b, "Mailbox/set", {
      destroy: [kid],
      onDestroyRemoveEmails: true,
    });
    expect(set.notDestroyed).toEqual({
      [kid]: {
        description: "removing its Emails needs mayRemoveItems",
        type: "forbidden",
      },
    });
    expect(mailboxesOf(a, both)).toEqual([kid, priv].toSorted());
    expect(mailboxesOf(a, alone)).toEqual([kid]);
    expect(jobKinds(a)).toEqual([]);
    // Without the flag the answer stays mailboxHasEmail; an empty Mailbox needs mayDelete alone.
    const kept = await ok(b, "Mailbox/set", { destroy: [kid] });
    expect(kept.notDestroyed).toMatchObject({
      [kid]: { type: "mailboxHasEmail" },
    });
    const empty = await ok(b, "Mailbox/set", {
      destroy: [other],
      onDestroyRemoveEmails: true,
    });
    expect(empty.destroyed).toEqual([other]);
  });

  it("refuses a parent without mayCreateChild before the depth and cycle checks (D9)", async () => {
    const { a, b, kid } = await renamable();
    // Deep is below Kid through Hidden, which p-b cannot see, and gives p-b no mayCreateChild.
    const hidden = await hiddenUnder(a, "Hidden", kid);
    const deep = a.store.createMailbox("Deep", hidden).unwrap();
    await ok(a, "Mailbox/set", {
      update: { [deep]: { "shareWith/p-b": READ } },
    });
    const set = await ok(b, "Mailbox/set", {
      update: { [kid]: { parentId: deep } },
    });
    expect(set.notUpdated).toEqual({
      [kid]: {
        description: "this Mailbox gives no mayCreateChild",
        type: "forbidden",
      },
    });
  });

  it("tells the owner of no destroy of their own", async () => {
    const { a, kid } = await renamable();
    const set = await ok(a, "Mailbox/set", { destroy: [kid] });
    expect(set.destroyed).toEqual([kid]);
    expect(jobKinds(a)).not.toContain("share child alarm");
  });

  it("lets a reader by Grant rename and destroy by their share's letters", async () => {
    const { a, kid, other } = await renamable();
    const binding: AccountBinding = {
      ...a.binding,
      role: "reader",
      subscriber: "user-p-b",
    };
    Object.defineProperty(binding, "shares", {
      enumerable: true,
      get: () => a.store.shareAccess("p-b", "user-p-b"),
    });
    const reader = { ...a, binding };
    const set = await ok(reader, "Mailbox/set", {
      destroy: [other],
      update: { [kid]: { name: "Renamed" } },
    });
    expect(set.updated).toEqual({ [kid]: null });
    expect(set.destroyed).toEqual([other]);
    expect(jobKinds(a)).toContain("share child alarm");
    const [name, args] = await call(account("r", "reader"), "Mailbox/set", {
      destroy: [kid],
    });
    expect([name, args.type]).toEqual(["error", "accountReadOnly"]);
  });
});

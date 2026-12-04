// No id or count of an Email, Thread or Mailbox a sharee cannot read leaves any method (ADR 0033;
// RFC 8621 §9.5, draft-ietf-jmap-mail-sharing §3): a property test over random Mailboxes,
// Memberships, Threads and shares, calling every registered method with every id there is, before
// and after the owner moves and destroys Emails. A collapsed Email/query keeps a visible Email of
// each Thread (ADR 0033), Thread/get lists only visible Emails, and the counts are
// those of what the sharee sees. Their Keyword writes, moves and destroys name only what they see,
// and leave every Membership they cannot see as it was (ADR 0057).
import { verifyInvariants } from "@cubby/store";
import type { EmailView } from "@cubby/store";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { AccountBinding } from "../src/core/types";
import { METHODS } from "../src/methods";
import { account, ok, request } from "./harness";
import type { Account, Call } from "./harness";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const MAIL_SHARE = "urn:ietf:params:jmap:mail:share";
/** RFC 8620 `maxCallsInRequest`. */
const CALLS_PER_REQUEST = 16;
/** An id no Email, Thread or Mailbox has: what an invisible one must answer like. */
const MISSING = "9999";

interface World {
  /** For each of 4 extra Mailboxes (the 2nd a child of the 1st), whether it is shared to read. */
  shared: boolean[];
  /** For each of the 4, whether its share also gives the Keywords (`w`, ADR 0057). */
  keywords: boolean[];
  /** For each of the 4, whether its share adds Emails (`i`) and removes them (`t e`). */
  adds: boolean[];
  removes: boolean[];
  /** For each Email: its Mailboxes (0 = Inbox, 1..4 the extra ones), Thread and whether flagged. */
  emails: { mailboxes: number[]; thread: number; flagged: boolean }[];
  /** After the sharee's first look: Emails moved, by index, to which Mailboxes. */
  moves: [email: number, mailboxes: number[]][];
  /** After the moves: Emails destroyed, by index. */
  destroys: number[];
  /**
   * The sharee's moves, last: an Email by index, a Mailbox it adds (0..4, 5 one that does not
   * exist) and one it removes (0..4), by path.
   */
  patches: [email: number, add: number, remove: number][];
  /** The sharee's destroys, after their moves: Emails by index. */
  shareeDestroys: number[];
}

const mailboxesArbitrary = fc.uniqueArray(fc.integer({ max: 4, min: 0 }), {
  maxLength: 3,
  minLength: 1,
});

const fourFlags = fc.array(fc.boolean(), { maxLength: 4, minLength: 4 });

const worldOf: fc.Arbitrary<World> = fc.record({
  adds: fourFlags,
  destroys: fc.array(fc.integer({ max: 11, min: 0 }), { maxLength: 3 }),
  emails: fc.array(
    fc.record({
      flagged: fc.boolean(),
      mailboxes: mailboxesArbitrary,
      thread: fc.integer({ max: 3, min: 0 }),
    }),
    { maxLength: 12, minLength: 1 }
  ),
  keywords: fc.array(fc.boolean(), { maxLength: 4, minLength: 4 }),
  moves: fc.array(
    fc.tuple(fc.integer({ max: 11, min: 0 }), mailboxesArbitrary),
    { maxLength: 6 }
  ),
  patches: fc.array(
    fc.tuple(
      fc.integer({ max: 11, min: 0 }),
      fc.integer({ max: 5, min: 0 }),
      fc.integer({ max: 4, min: 0 })
    ),
    { maxLength: 6 }
  ),
  removes: fourFlags,
  shared: fourFlags,
  shareeDestroys: fc.array(fc.integer({ max: 11, min: 0 }), { maxLength: 4 }),
});

const SHARER = {
  credential: null,
  principalId: "a1",
  role: "admin" as const,
  userId: "owner",
};

/** The sharee's view of `owner`, their shares read for each call, as the Account binds them. */
const asSharee = (owner: Account): Account => {
  const binding: AccountBinding = {
    ...owner.binding,
    capabilities: new Set([CORE, MAIL]),
    role: "reader",
    sharesOnly: true,
    subscriber: "user-p",
  };
  Object.defineProperty(binding, "shares", {
    enumerable: true,
    get: () => owner.store.shareAccess("p", "user-p"),
  });
  return { ...owner, binding };
};

/** The owner's Mailboxes, Threads and Emails for a world, shared as it says. */
const seed = (owner: Account, world: World) => {
  const { store } = owner;
  const first = store.createMailbox("One").unwrap();
  const mailboxes = [
    store.mailboxIdByRole("inbox"),
    first,
    store.createMailbox("Two", first).unwrap(),
    store.createMailbox("Three").unwrap(),
    store.createMailbox("Four").unwrap(),
  ];
  for (const [index, shared] of world.shared.entries()) {
    if (shared) {
      store
        .setMailboxShares(
          mailboxes[index + 1] ?? "",
          [
            {
              letters: [
                "lrs",
                world.keywords[index] === true ? "w" : "",
                world.adds[index] === true ? "i" : "",
                world.removes[index] === true ? "te" : "",
              ].join(""),
              principalId: "p",
            },
          ],
          { actor: SHARER, targets: new Map([["p", { userId: "user-p" }]]) }
        )
        .unwrap();
    }
  }
  const emails = world.emails.map((email, n) =>
    owner.deliver(
      {
        blobHash: `h${n}`,
        messageId: [`m${n}@example.org`],
        references: [`root${email.thread}@example.org`],
        subject: `Topic ${email.thread}`,
      },
      email.mailboxes.map((m) => mailboxes[m] ?? ""),
      email.flagged ? ["$flagged"] : []
    )
  );
  const readable = new Set(
    mailboxes.filter((_, index) => world.shared[index - 1] === true)
  );
  const granted = (letter: boolean[]) =>
    new Set(
      mailboxes.filter(
        (_, index) =>
          world.shared[index - 1] === true && letter[index - 1] === true
      )
    );
  const writable = granted(world.keywords);
  /** Each Email the sharee sees now, with its Thread and Mailboxes. */
  const visible = () =>
    new Map(
      emails.flatMap((id) => {
        const email = store.getEmail(id);
        return email && email.mailboxIds.some((m) => readable.has(m))
          ? [[id, email] as const]
          : [];
      })
    );
  // Every Email of one Thread cites the same root, so an Email's Thread never changes here.
  const threadOf = new Map(
    emails.map((id) => [id, store.getEmail(id)?.threadId ?? ""])
  );
  return {
    addable: granted(world.adds),
    emails,
    mailboxes,
    readable,
    removable: granted(world.removes),
    threadOf,
    visible,
    writable,
  };
};

type Seeded = ReturnType<typeof seed>;

/** Every id the sharee may ever have seen: from the first look on, through each owner change. */
interface Seen {
  emails: Set<string>;
  threads: Set<string>;
}

const look = (seeded: Seeded, into: Seen): void => {
  for (const [id, email] of seeded.visible()) {
    into.emails.add(id);
    into.threads.add(email.threadId);
  }
};

/** The owner's moves and destroys, noting what the sharee could see after each. */
const change = (owner: Account, world: World, seeded: Seeded): Seen => {
  const seen: Seen = { emails: new Set(), threads: new Set() };
  look(seeded, seen);
  for (const [index, to] of world.moves) {
    const id = seeded.emails[index % seeded.emails.length] ?? "";
    owner.store
      .setMailboxes(
        id,
        to.map((m) => seeded.mailboxes[m] ?? ""),
        "jmap"
      )
      .unwrapOr(null);
    look(seeded, seen);
  }
  for (const index of world.destroys) {
    owner.store
      .destroyEmail(seeded.emails[index % seeded.emails.length] ?? "")
      .unwrapOr(null);
  }
  return seen;
};

type Family = "Mailbox" | "Email" | "Thread";

/** The ids an object's properties name; `mailboxIds` keys are Mailboxes, `notFound` is skipped. */
const collectObject = (
  value: object,
  into: Record<Family, Set<string>>,
  recurse: (item: unknown, key: string) => void
): void => {
  for (const [k, item] of Object.entries(value)) {
    if (k === "mailboxIds") {
      for (const id of Object.keys(item ?? {})) {
        into.Mailbox.add(id);
      }
    } else if (k !== "notFound") {
      recurse(item, k);
    }
  }
};

/** The ids a value names, by what they are, as a method of `family` answers. */
/** What the ids under each property name are, when not the answering method's own type. */
const KEY_FAMILY: Readonly<Record<string, Family>> = {
  emailId: "Email",
  emailIds: "Email",
  parentId: "Mailbox",
  threadId: "Thread",
};
/** Properties whose ids are of the answering method's type. */
const OWN_KEYS = new Set([
  "id",
  "ids",
  "created",
  "updated",
  "destroyed",
  "added",
  "removed",
]);

/** The family the ids under `key` belong to, as a method of `family` answers; null for none. */
const familyOf = (family: Family, key: string): Family | null =>
  KEY_FAMILY[key] ?? (OWN_KEYS.has(key) ? family : null);

/** The ids a value names, by what they are, as a method of `family` answers. */
const collect = (
  family: Family,
  value: unknown,
  into: Record<Family, Set<string>>,
  key = ""
): void => {
  if (typeof value === "string") {
    const of = familyOf(family, key);
    if (of !== null) {
      into[of].add(value);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collect(family, item, into, key);
    }
  } else {
    collectObject(value ?? {}, into, (item, k) =>
      collect(family, item, into, k)
    );
  }
};

/** The arguments every method gets: every id, and the sharee's states where it takes one. */
const argsFor = (
  name: string,
  ids: string[],
  blobIds: string[],
  states: Record<string, string>
): Record<string, unknown> => {
  const family = name.split("/")[0] ?? "";
  return {
    accountId: "a1",
    blobIds,
    emailIds: ids,
    ids,
    ...(name.endsWith("/changes") ? { sinceState: states[family] } : {}),
    ...(name.endsWith("/queryChanges")
      ? { calculateTotal: true, sinceQueryState: states[`${family}Query`] }
      : {}),
    ...(name.endsWith("/query") ? { calculateTotal: true } : {}),
  };
};

/** Every registered method, in Requests of 16 calls; each answer with the method that made it. */
const callEvery = async (
  sharee: Account,
  ids: string[],
  blobIds: string[],
  states: Record<string, string>
): Promise<[method: string, name: string, args: Record<string, unknown>][]> => {
  const calls: Call[] = [...METHODS.keys()].map((name, n) => [
    name,
    argsFor(name, ids, blobIds, states),
    `m${n}`,
  ]);
  const batches = Array.from(
    { length: Math.ceil(calls.length / CALLS_PER_REQUEST) },
    (_, n) => calls.slice(n * CALLS_PER_REQUEST, (n + 1) * CALLS_PER_REQUEST)
  );
  const responses = await Promise.all(
    batches.map((batch) =>
      request(sharee, batch, { using: [CORE, MAIL, MAIL_SHARE] })
    )
  );
  return responses
    .flatMap((response) => response.methodResponses)
    .map(([name, args], index) => [calls[index]?.[0] ?? "", name, args]);
};

/** The sharee's first look: the states their later calls start from. */
const firstLook = async (sharee: Account): Promise<Record<string, string>> => {
  const { methodResponses } = await request(
    sharee,
    [
      ["Mailbox/get", { accountId: "a1", ids: [] }, "mb"],
      ["Email/get", { accountId: "a1", ids: [] }, "e"],
      ["Thread/get", { accountId: "a1", ids: [] }, "t"],
      ["Mailbox/query", { accountId: "a1" }, "mq"],
      ["Email/query", { accountId: "a1", collapseThreads: true }, "eq"],
    ],
    { using: [CORE, MAIL] }
  );
  const [mailbox, email, thread, mailboxQuery, emailQuery] =
    methodResponses.map(([, args]) => args);
  return {
    Email: String(email?.state),
    EmailQuery: String(emailQuery?.queryState),
    Mailbox: String(mailbox?.state),
    MailboxQuery: String(mailboxQuery?.queryState),
    Thread: String(thread?.state),
  };
};

/** What the sharee's answers say of what they see now, against what the owner's store says. */
const checkCounts = (
  answer: (method: string) => Record<string, unknown>,
  seeded: Seeded,
  owner: Account
): void => {
  const visible = seeded.visible();
  const threads = new Set([...visible.values()].map((e) => e.threadId));
  const query = answer("Email/query");
  expect(query.total).toBe(visible.size);
  expect(new Set(query.ids as string[])).toEqual(new Set(visible.keys()));
  const mailboxes = answer("Mailbox/get").list as {
    id: string;
    parentId: string | null;
    totalEmails: number;
    totalThreads: number;
  }[];
  expect(new Set(mailboxes.map((m) => m.id))).toEqual(seeded.readable);
  const owned = new Map(owner.store.listMailboxes().map((m) => [m.id, m]));
  for (const mailbox of mailboxes) {
    const theirs = owned.get(mailbox.id);
    // Every Email of a readable Mailbox is visible, so its counts are the owner's.
    expect(mailbox.totalEmails).toBe(theirs?.totalEmails);
    expect(mailbox.totalThreads).toBe(theirs?.totalThreads);
    const parent = theirs?.parentId ?? null;
    expect(mailbox.parentId).toBe(
      parent !== null && seeded.readable.has(parent) ? parent : null
    );
  }
  const threadList = answer("Thread/get").list as {
    id: string;
    emailIds: string[];
  }[];
  expect(new Set(threadList.map((t) => t.id))).toEqual(threads);
  for (const thread of threadList) {
    expect(thread.emailIds.toSorted()).toEqual(
      [...visible]
        .filter(([, e]) => e.threadId === thread.id)
        .map(([id]) => id)
        .toSorted()
    );
  }
};

/** A collapsed query keeps one visible Email of each visible Thread (ADR 0033). */
const checkCollapsed = async (sharee: Account, seeded: Seeded) => {
  const visible = seeded.visible();
  const { methodResponses } = await request(
    sharee,
    [
      [
        "Email/query",
        { accountId: "a1", calculateTotal: true, collapseThreads: true },
        "c",
      ],
      [
        "Email/query",
        {
          accountId: "a1",
          calculateTotal: true,
          filter: { someInThreadHaveKeyword: "$flagged" },
        },
        "s",
      ],
      [
        "Email/query",
        {
          accountId: "a1",
          calculateTotal: true,
          filter: { inMailboxOtherThan: [seeded.mailboxes[1] ?? ""] },
        },
        "o",
      ],
    ],
    { using: [CORE, MAIL] }
  );
  const [collapsed, some, other] = methodResponses.map(([, args]) => args);
  // `inMailbox` of a Mailbox the sharee does not read matches nothing, as of one that does not exist.
  const inEach = await request(
    sharee,
    seeded.mailboxes.map((mailboxId, n) => [
      "Email/query",
      { accountId: "a1", filter: { inMailbox: mailboxId } },
      `i${n}`,
    ]),
    { using: [CORE, MAIL] }
  );
  for (const [n, [, args]] of inEach.methodResponses.entries()) {
    const mailboxId = seeded.mailboxes[n] ?? "";
    expect(new Set(args.ids as string[])).toEqual(
      new Set(
        seeded.readable.has(mailboxId)
          ? [...visible]
              .filter(([, e]) => e.mailboxIds.includes(mailboxId))
              .map(([id]) => id)
          : []
      )
    );
  }
  const kept = collapsed?.ids as string[];
  const threads = new Set([...visible.values()].map((e) => e.threadId));
  expect(kept.every((id) => visible.has(id))).toBe(true);
  expect(new Set(kept.map((id) => visible.get(id)?.threadId))).toEqual(threads);
  expect(collapsed?.total).toBe(threads.size);
  // A Thread's Keywords and an Email's other Mailboxes are those of what the sharee sees.
  const flaggedThreads = new Set(
    [...visible.values()]
      .filter((e) => e.keywords.includes("$flagged"))
      .map((e) => e.threadId)
  );
  expect(new Set(some?.ids as string[])).toEqual(
    new Set(
      [...visible]
        .filter(([, e]) => flaggedThreads.has(e.threadId))
        .map(([id]) => id)
    )
  );
  const [, first] = seeded.mailboxes;
  expect(new Set(other?.ids as string[])).toEqual(
    new Set(
      [...visible]
        .filter(([, e]) =>
          e.mailboxIds.some((m) => m !== first && seeded.readable.has(m))
        )
        .map(([id]) => id)
    )
  );
};

/** Whether the sharee writes a shared Keyword of an Email in `mailboxIds`: D1 of ADR 0057. */
const writesKeywords = (
  seeded: Seeded,
  mailboxIds: readonly string[]
): boolean => {
  const seen = mailboxIds.filter((m) => seeded.readable.has(m));
  return seen.length > 0 && seen.every((m) => seeded.writable.has(m));
};

/** The refusal of a shared Keyword on an Email the sharee sees, naming no Mailbox. */
const KEYWORDS_REFUSED = JSON.stringify({
  description:
    "setting keywords needs maySetKeywords on every Mailbox of the Email",
  type: "forbidden",
});

/** The shared Keywords the sharee writes: added by path, or the whole set replaced. */
const WRITTEN = ["$answered", "$junk"];

/**
 * The owner's Mailboxes never move; the shared Keywords only by the sharee's write: `WRITTEN` added,
 * or in place of every other when `replaces`.
 */
const checkOwnerAfter = (
  was: EmailView | null | undefined,
  after: EmailView | null | undefined,
  write: { writes: boolean; replaces: boolean }
): void => {
  expect(after?.mailboxIds).toEqual(was?.mailboxIds);
  const kept = write.replaces ? [] : (was?.keywords ?? []);
  expect(after?.keywords.toSorted()).toEqual(
    write.writes
      ? [...new Set([...kept, ...WRITTEN])].toSorted()
      : was?.keywords.toSorted()
  );
};

/** One Email's Keyword write: every other one replaces the whole set, the rest patch by path. */
const keywordWrite = (replaces: boolean): Record<string, unknown> =>
  replaces
    ? { keywords: { $answered: true, $junk: true, $seen: true } }
    : {
        "keywords/$answered": true,
        "keywords/$junk": true,
        "keywords/$seen": true,
      };

/** The Bayes training jobs queued in the Account. */
const trainings = (owner: Account): number =>
  owner.db.exec<{ n: number }>(
    "SELECT count(*) AS n FROM jobs WHERE kind = 'bayes train'"
  )[0]?.n ?? 0;

/**
 * The sharee's writes: their own `$seen` and the shared `$answered` and `$junk` on every Email, by
 * path or as a whole `keywords`, which name only what they see. The shared ones are written where
 * every Mailbox of the Email they see gives the Keywords (ADR 0057 D1), whatever hidden Mailboxes
 * it is in, and their `$junk` trains no Bayes model.
 */
const checkWrites = async (
  sharee: Account,
  owner: Account,
  seeded: Seeded
): Promise<void> => {
  const visible = seeded.visible();
  const before = new Map(
    seeded.emails.map((id) => [id, owner.store.getEmail(id)])
  );
  const trained = trainings(owner);
  const update = Object.fromEntries(
    [...seeded.emails, MISSING].map((id, n) => [
      id,
      {
        ...keywordWrite(n % 2 === 1),
        mailboxIds: Object.fromEntries(
          (visible.get(id)?.mailboxIds ?? [])
            .filter((m) => seeded.readable.has(m))
            .map((m) => [m, true])
        ),
      },
    ])
  );
  const { methodResponses } = await request(
    sharee,
    [["Email/set", { accountId: "a1", update }, "u"]],
    { using: [CORE, MAIL] }
  );
  const [, answer] = methodResponses[0] ?? [];
  const refusal = (id: string) =>
    JSON.stringify(
      (answer?.notUpdated as Record<string, unknown> | null)?.[id] ?? null
    ).replaceAll(id, "<id>");
  for (const [n, id] of seeded.emails.entries()) {
    const writes = writesKeywords(seeded, visible.get(id)?.mailboxIds ?? []);
    if (writes) {
      expect(answer?.updated).toHaveProperty([id]);
    } else {
      expect(refusal(id), `${id}'s refusal`).toBe(
        visible.has(id) ? KEYWORDS_REFUSED : refusal(MISSING)
      );
    }
    checkOwnerAfter(before.get(id), owner.store.getEmail(id), {
      replaces: n % 2 === 1,
      writes,
    });
  }
  expect(trainings(owner)).toBe(trained);
};

/**
 * The Mailboxes an Email is in after a sharee's patch, by the owner's store; "forbidden" without
 * the letters, "empty" when none they see is left, hidden ones or not (M6, ADR 0057).
 */
const movedTo = (
  seeded: Seeded,
  mailboxIds: readonly string[],
  patch: Record<string, true | null>
): string[] | "forbidden" | "empty" => {
  const seen = mailboxIds.filter((m) => seeded.readable.has(m));
  const next = new Set(seen);
  for (const [m, on] of Object.entries(patch)) {
    if (on) {
      next.add(m);
    } else {
      next.delete(m);
    }
  }
  const added = [...next].filter((m) => !seen.includes(m));
  const removed = seen.filter((m) => !next.has(m));
  if (!(
    added.every((m) => seeded.addable.has(m)) &&
    removed.every((m) => seeded.removable.has(m))
  )) {
    return "forbidden";
  }
  if (next.size === 0) {
    return "empty";
  }
  const hidden = mailboxIds.filter((m) => !seeded.readable.has(m));
  return [...hidden, ...next].toSorted();
};

/** M6's answer, the owner's for an Email left in no Mailbox. */
const NO_MAILBOX = {
  description: "an Email must be in at least one Mailbox",
  properties: ["mailboxIds"],
  type: "invalidProperties",
};

/** What one move answers (`refused`: null when updated, "any" for some refusal) and leaves. */
interface MoveOutcome {
  refused: Record<string, unknown> | "any" | null;
  after: string[] | null;
}

/**
 * A sharee's move of an Email in `was` (null once destroyed), adding `added` and so on as `members`
 * says: an Email they do not see is `notFound`; a Mailbox they cannot read, added, is answered as
 * one that does not exist; otherwise `movedTo` decides.
 */
const moveOutcome = (
  seeded: Seeded,
  was: string[] | null,
  added: string,
  members: Record<string, true | null>
): MoveOutcome => {
  if (was === null || !was.some((m) => seeded.readable.has(m))) {
    return { after: was, refused: { type: "notFound" } };
  }
  if (members[added] === true && !seeded.readable.has(added)) {
    return {
      after: was,
      refused: {
        description: `Mailbox ${added} not found`,
        properties: ["mailboxIds"],
        type: "invalidProperties",
      },
    };
  }
  const moved = movedTo(seeded, was, members);
  if (moved === "forbidden") {
    return { after: was, refused: "any" };
  }
  return moved === "empty"
    ? { after: was, refused: NO_MAILBOX }
    : { after: moved, refused: null };
};

/** One move's answer: as `expected` says, naming no Mailbox the sharee cannot read. */
const checkMove = (
  answer: Record<string, unknown>,
  id: string,
  expected: MoveOutcome,
  seeded: Seeded
): void => {
  const named: Record<Family, Set<string>> = {
    Email: new Set(),
    Mailbox: new Set(),
    Thread: new Set(),
  };
  collect("Email", answer, named);
  for (const m of named.Mailbox) {
    expect(seeded.readable.has(m), `a move names Mailbox ${m}`).toBe(true);
  }
  const refused = (answer.notUpdated as Record<string, unknown> | null)?.[id];
  if (expected.refused === null) {
    expect(answer.updated, `${id}'s move`).toHaveProperty([id]);
  } else if (expected.refused === "any") {
    expect(refused, `${id}'s move`).toBeDefined();
  } else {
    expect(refused, `${id}'s move`).toEqual(expected.refused);
  }
};

/**
 * The sharee's moves (ADR 0057 R2), in one Request, each against the Email as the last left it: a
 * Mailbox they cannot read is answered exactly as one that does not exist, so adding it is refused
 * alike and removing it changes nothing; one added needs `i`, one removed `t e`; their Mailboxes
 * they do not see stay; the answer names none of them; and their moves train nothing.
 */
const checkMoves = async (
  sharee: Account,
  owner: Account,
  seeded: Seeded,
  patches: World["patches"]
): Promise<void> => {
  const trained = trainings(owner);
  const current = new Map(
    seeded.emails.map((id) => [
      id,
      owner.store.getEmail(id)?.mailboxIds.toSorted() ?? null,
    ])
  );
  const moves = patches.map(([index, add, remove], n) => {
    const id = seeded.emails[index % seeded.emails.length] ?? "";
    const added = seeded.mailboxes[add] ?? MISSING;
    const members: Record<string, true | null> = {
      [added]: true,
      [seeded.mailboxes[remove] ?? ""]: null,
    };
    const expected = moveOutcome(
      seeded,
      current.get(id) ?? null,
      added,
      members
    );
    current.set(id, expected.after);
    const patch = Object.fromEntries(
      Object.entries(members).map(([m, on]) => [`mailboxIds/${m}`, on])
    );
    const call: Call = [
      "Email/set",
      { accountId: "a1", update: { [id]: patch } },
      `m${n}`,
    ];
    return { call, expected, id };
  });
  const { methodResponses } = await request(
    sharee,
    moves.map((move) => move.call),
    { using: [CORE, MAIL] }
  );
  for (const [n, move] of moves.entries()) {
    checkMove(methodResponses[n]?.[1] ?? {}, move.id, move.expected, seeded);
  }
  for (const [id, after] of current) {
    expect(owner.store.getEmail(id)?.mailboxIds.toSorted() ?? null).toEqual(
      after
    );
  }
  expect(trainings(owner)).toBe(trained);
  expect(verifyInvariants(owner.db)).toEqual([]);
};

const NO_REMOVE = {
  description: "destroying needs mayRemoveItems on every Mailbox of the Email",
  type: "forbidden",
};

/**
 * The sharee's destroys (ADR 0057 D3), in one call, each against the Email as the last left it: one
 * they do not see is `notFound`, as one that does not exist; one needs `t e` on every Mailbox they
 * see of it; it leaves those and is destroyed only when no Membership is left, the hidden ones
 * staying, and they are told it was destroyed either way, in the answer and their Email/changes.
 */
const checkDestroys = async (
  sharee: Account,
  owner: Account,
  seeded: Seeded,
  destroys: World["shareeDestroys"]
): Promise<void> => {
  const trained = trainings(owner);
  const before = await ok(sharee, "Email/get", { accountId: "a1", ids: [] });
  const state = String(before.state);
  const current = new Map(
    seeded.emails.map((id) => [
      id,
      owner.store.getEmail(id)?.mailboxIds.toSorted() ?? null,
    ])
  );
  const ids = destroys.map(
    (index) => seeded.emails[index % seeded.emails.length] ?? ""
  );
  const expected = ids.map((id) => {
    const was = current.get(id) ?? null;
    const seen = was?.filter((m) => seeded.readable.has(m)) ?? [];
    if (seen.length === 0) {
      return { description: `Email ${id} not found`, type: "notFound" };
    }
    if (!seen.every((m) => seeded.removable.has(m))) {
      return NO_REMOVE;
    }
    const hidden = was?.filter((m) => !seeded.readable.has(m)) ?? [];
    current.set(id, hidden.length === 0 ? null : hidden);
    return null;
  });
  const answer = await ok(sharee, "Email/set", {
    accountId: "a1",
    destroy: ids,
  });
  const named: Record<Family, Set<string>> = {
    Email: new Set(),
    Mailbox: new Set(),
    Thread: new Set(),
  };
  collect("Email", answer, named);
  for (const m of named.Mailbox) {
    expect(seeded.readable.has(m), `a destroy names Mailbox ${m}`).toBe(true);
  }
  const refused = (answer.notDestroyed ?? {}) as Record<string, unknown>;
  const destroyed = new Set(answer.destroyed as string[]);
  for (const [n, id] of ids.entries()) {
    const outcome = expected[n];
    if (outcome === null) {
      expect(destroyed.has(id), `${id}'s destroy`).toBe(true);
    } else if (ids.indexOf(id) === n) {
      expect(refused[id], `${id}'s destroy`).toEqual(outcome);
    }
  }
  for (const [id, after] of current) {
    expect(owner.store.getEmail(id)?.mailboxIds.toSorted() ?? null).toEqual(
      after
    );
  }
  const told = await ok(sharee, "Email/changes", {
    accountId: "a1",
    sinceState: state,
  });
  expect(told.destroyed).toEqual(expect.arrayContaining([...destroyed]));
  expect(trainings(owner)).toBe(trained);
  expect(verifyInvariants(owner.db)).toEqual([]);
};

describe("a sharee sees no mail they cannot read", () => {
  it("holds for every method, before and after the owner's changes", async () => {
    await fc.assert(
      fc.asyncProperty(worldOf, async (world) => {
        const owner = account("a1");
        const seeded = seed(owner, world);
        const sharee = asSharee(owner);
        const states = await firstLook(sharee);
        const seen = change(owner, world, seeded);
        const threadIds = [
          ...new Set(
            seeded.emails.flatMap((id) => {
              const email = owner.store.getEmail(id);
              return email ? [email.threadId] : [];
            })
          ),
          ...seen.threads,
        ];
        const ids = [
          ...new Set([
            ...seeded.mailboxes,
            ...seeded.emails,
            ...threadIds,
            MISSING,
          ]),
        ];
        const blobIds = world.emails.map((_, n) => `bh${n}`);
        const answers = await callEvery(sharee, ids, blobIds, states);
        // Only Mail methods, and Core/echo, answer a sharee of Mailboxes at all.
        const answered = answers.filter(
          ([method, name]) => name !== "error" && method !== "Core/echo"
        );
        for (const [method, , args] of answered) {
          expect(method).toMatch(/^(?:Mailbox|Email|Thread|SearchSnippet)\//u);
          const named: Record<Family, Set<string>> = {
            Email: new Set(),
            Mailbox: new Set(),
            Thread: new Set(),
          };
          const family = method.startsWith("SearchSnippet")
            ? "Email"
            : (method.split("/")[0] as Family);
          collect(family, args, named);
          for (const id of named.Mailbox) {
            expect(
              seeded.readable.has(id),
              `${method} names Mailbox ${id}`
            ).toBe(true);
          }
          for (const id of named.Email) {
            expect(seen.emails.has(id), `${method} names Email ${id}`).toBe(
              true
            );
          }
          for (const id of named.Thread) {
            expect(seen.threads.has(id), `${method} names Thread ${id}`).toBe(
              true
            );
          }
        }
        const answer = (method: string) =>
          answered.find(([name]) => name === method)?.[2] ?? {};
        checkCounts(answer, seeded, owner);
        // A Thread moves only with a visible Email change: never for a hidden sibling's.
        const emailChanges = answer("Email/changes");
        const movedThreads = new Set(
          [
            ...(emailChanges.created as string[]),
            ...(emailChanges.updated as string[]),
            ...(emailChanges.destroyed as string[]),
          ].map((id) => seeded.threadOf.get(id))
        );
        const threadChanges = answer("Thread/changes");
        for (const id of [
          ...(threadChanges.created as string[]),
          ...(threadChanges.updated as string[]),
        ]) {
          expect(movedThreads.has(id), `Thread ${id} moved alone`).toBe(true);
        }
        // Email/parse finds only the messages of visible Emails.
        const parsed = answer("Email/parse");
        const visibleBlobs = new Set(
          [...seeded.visible().values()].map((e) => `b${e.blobHash}`)
        );
        for (const blobId of blobIds.filter((b) => !visibleBlobs.has(b))) {
          expect(parsed.notFound).toContain(blobId);
        }
        await checkCollapsed(sharee, seeded);
        await checkWrites(sharee, owner, seeded);
        await checkMoves(sharee, owner, seeded, world.patches);
        await checkDestroys(sharee, owner, seeded, world.shareeDestroys);
      }),
      { numRuns: 40 }
    );
  });
});

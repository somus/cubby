/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- the flows run one after another on purpose */
// Pinned work budgets for the hot paths (CONTRIBUTING.md "Performance budgets"). Each flow runs on a fixed
// fixture in workerd and its counted work is compared with perf-budgets.json: more than 5% above
// any pinned number fails. `bun run perf:pin` rewrites the table; a commit that changes it says why.
import { base32, DirectoryStore, newAppPassword } from "@cubby/directory";
import { MAX_STREAMED } from "@cubby/jmap";
import { parseDelivery } from "@cubby/mime";
import { compile, serialize } from "@cubby/sieve";
import {
  durableObjectDb as directoryDb,
  durableObjectDb,
} from "@cubby/sql/durable-object";
import { AccountStore, FTS_PURGE_JOB, recountThreadCounts } from "@cubby/store";
import type { ImapViewer, MailboxSearchKey, MessageField } from "@cubby/store";
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { expect, test, vi } from "vitest";

import {
  resetUpdates,
  seedUpdates,
} from "../../../store/test/workerd/email-update-fixture";
import {
  seedNotificationThread,
  seedSubjectThreads,
} from "../../../store/test/workerd/subject-fallback-fixture";
import {
  citingDelivery,
  mergeDelivery,
  seedCitedThreads,
  seedThreadMerge,
} from "../../../store/test/workerd/thread-merge-fixture";
import pinned from "../../perf-budgets.json";
import type { Account } from "../../src/account/account-do";
import { retainUnheld } from "../../src/account/blob-holds";
import { blobAccess } from "../../src/account/blobs";
import {
  accountImportHooks,
  directImportAccount,
  localImportAccount,
} from "../../src/account/import/account";
import { turnDeps } from "../../src/account/import/runner";
import { runImportSlice } from "../../src/account/import/slice";
import type { ImportSource } from "../../src/account/import/source";
import { enqueue } from "../../src/account/persistence";
import { reconcileSlice } from "../../src/account/reconcile";
import { INTERNAL_HEADER, internalContext } from "../../src/contracts";
import type {
  AccountRpc,
  AccountSettings,
  InternalContext,
  PushContext,
  PushDirectoryRpc,
  VerifiedCaller,
} from "../../src/contracts";
import { serveDav } from "../../src/dav/carddav";
import { DAV_CONTRACT, DAV_PAGE } from "../../src/dav/ops";
import type {
  DavCalendarMultiget,
  DavCalendarSync,
  DavMultiget,
  DavRequest,
  DavResult,
  DavSync,
} from "../../src/dav/ops";
import type { Directory } from "../../src/directory/directory-do";
import { sha256Base32 } from "../../src/encoding";
import type { Env } from "../../src/env";
import { accountContext, runJmap } from "../../src/http/jmap";
import { submitMessage } from "../../src/http/submit";
import { IMAP_CONTRACT } from "../../src/imap/ops";
import { searchHeaderValues } from "../../src/imap/search";
import { THREAD_FIELDS } from "../../src/imap/thread";
import { inboundRecord } from "../../src/inbound/common";
import worker from "../../src/index";
import { SMTP_DATA_BYTES } from "../../src/mail-session/memory";
import type { PushHub } from "../../src/push/push-hub-do";
import { SMTP_CONTRACT } from "../../src/smtp/ops";
import type { SmtpOp } from "../../src/smtp/ops";
import { seedBlobDeletion } from "../blob-delete-fixture";
import { rekeyAll } from "../support/contact-keys";
import { fakeNamespace } from "../support/fake-namespace";
import type { OutputCount } from "../support/imap-client";
import { seedBayesFlips } from "./bayes-fixture";
import {
  openSession,
  openSessionAcross,
  perfCaller,
  plantStructures,
} from "./imap-session-fixture";
import { labelCalls, seedLabels } from "./label-counts-fixture";
import { finishMailboxSeed, seedMailboxAccount } from "./mailbox-query-fixture";
import { measure, meterBucket, meterObject } from "./perf-meter";
import type { Work } from "./perf-meter";
import { recordChanges } from "./query-changes-fixture";
import {
  listingBucket,
  RECONCILE_NOW,
  rootHash,
  seedReconcileRoots,
} from "./reconcile-fixture";
import { seedRequestCollections } from "./request-overhead-fixture";
import { openSmtpSession } from "./smtp-session-fixture";
import { seedTextAccount, TEXT_QUERIES } from "./text-search-fixture";

const bindings = env as unknown as Env & { PERF_PIN?: string };
const MARKER = "perf-budgets-marker";
const ctx = internalContext(MARKER, "perf-budgets", "user", "admin");
/**
 * The pinned caller is a User who does not own the Account, so the flows take their own `$seen`
 * (ADR 0024); the owner's variants of the hot flows write and read the shared Keywords alone.
 */
const owner = { ...ctx, ownsAccount: true };
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];
const METADATA = [
  "id",
  "threadId",
  "mailboxIds",
  "keywords",
  "receivedAt",
  "size",
  "from",
  "to",
  "subject",
  "preview",
  "hasAttachment",
];
/** A pinned number may grow this much before the suite fails. */
const TOLERANCE = 0.05;

const settings: AccountSettings = {
  addresses: ["me@example.org"],
  burstPerMinute: 20,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000_000,
  quotaSoftBytes: 9_000_000_000,
  sendingDomains: ["example.org"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};

/** Every RPC of another Durable Object answers at once, so only this Account's work is counted. */
const elsewhere = {
  get: () => new Proxy({}, { get: () => () => Promise.resolve() }),
  idFromName: () => ({}),
} as unknown as DurableObjectNamespace;

/** An Account whose storage and bucket are metered, with no jobs or alarm of its own. */
const account = async (name: string) => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  const probe = await meterObject(stub);
  await runInDurableObject(stub, async (object: Account, state) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      DIRECTORY: elsewhere,
      INTERNAL_MARKER: MARKER,
      MAIL: meterBucket(wrapped.env.MAIL, probe),
      PUSH_HUB: elsewhere,
    };
    state.storage.sql.exec("DELETE FROM jobs");
    await state.storage.deleteAlarm();
  });
  const rpc = stub as unknown as AccountRpc;
  const inDb = <T>(use: (db: ReturnType<typeof durableObjectDb>) => T) =>
    runInDurableObject(stub, (_object, state) =>
      use(durableObjectDb(state.storage))
    );
  const jmap = async (
    methodCalls: [string, object, string][],
    caller: typeof ctx = ctx
  ) => {
    const { methodResponses } = (await rpc.jmap(caller, {
      methodCalls: methodCalls.map(([method, args, id]) => [
        method,
        { accountId: name, ...args },
        id,
      ]),
      using: USING,
    })) as { methodResponses: [string, Record<string, unknown>][] };
    for (const [method, args] of methodResponses) {
      expect([method, args.type]).not.toContain("error");
      expect(args.notUpdated ?? null).toBeNull();
      expect(args.notDestroyed ?? null).toBeNull();
    }
    return methodResponses;
  };
  return { inDb, jmap, probe, rpc, stub };
};

/** `namespace`, counting in `calls` every method called on an object it makes. */
const counted = (
  namespace: DurableObjectNamespace,
  calls: { count: number }
): DurableObjectNamespace =>
  new Proxy(namespace, {
    get: (target, key) =>
      key === "get"
        ? (...args: Parameters<DurableObjectNamespace["get"]>) =>
            new Proxy(target.get(...args), {
              get: (made, method) => {
                const value: unknown = Reflect.get(made, method, made);
                return typeof value === "function"
                  ? (...params: unknown[]) => {
                      calls.count += 1;
                      return Reflect.apply(value, made, params);
                    }
                  : value;
              },
            })
        : (
            Reflect.get(target, key, target) as (...args: unknown[]) => unknown
          ).bind(target),
  });

/**
 * A JMAP Request on one Account as the edge runs it (`runJmap`): the Account's work over every call
 * the edge makes into it, which `rpcCalls` counts. `personal`: the caller's Personal Account.
 */
const throughEdge = async (
  mail: Awaited<ReturnType<typeof account>>,
  accountId: string,
  methodCalls: [string, object, string][],
  personal = false
) => {
  // Settings held, as a placed Account holds them: else the edge's call asks the Directory first.
  await mail.rpc.applySettings(ctx, settings);
  const calls = { count: 0 };
  const edgeEnv = {
    ...bindings,
    ACCOUNT: counted(bindings.ACCOUNT, calls),
    INTERNAL_MARKER: MARKER,
  } as Env;
  const caller: VerifiedCaller = {
    accounts: {
      [accountId]: { isPersonal: personal, isShared: false, name: "perf" },
    },
    displayName: "",
    isOperator: false,
    kind: "appPassword",
    primaryAddress: "me@example.org",
    principalId: accountId,
    roles: { [accountId]: "admin" },
    sessionState: "perf",
    userId: "user",
  };
  const work = await measure(mail.probe, async () => {
    const result = await runJmap(
      {
        methodCalls: methodCalls.map(([method, args, id]) => [
          method,
          { accountId, ...args },
          id,
        ]),
        using: USING,
      },
      edgeEnv,
      ctx,
      caller,
      () => Promise.reject(new Error("no push methods here"))
    );
    for (const [method] of result.unwrap().methodResponses) {
      expect(method).not.toBe("error");
    }
  });
  return { ...work, rpcCalls: calls.count };
};

const message = (headers: string, body = "hello") =>
  new TextEncoder().encode(
    `${headers.replaceAll("\n", "\r\n")}\r\n\r\n${body}`
  );

const multipart = (count: number) =>
  message(
    "From: sender@example.net\nTo: me@example.org\nSubject: parts\nContent-Type: multipart/mixed; boundary=b",
    `${"--b\r\nContent-Type: text/plain\r\nX-Tag: a\r\n\r\nbody\r\n".repeat(count)}--b--\r\n`
  );

/**
 * A message of `size` bytes, at most one base64 line less: `headers`, a text part and a base64
 * attachment filling the rest.
 */
const attachmentMessage = (headers: string, size: number) => {
  const head = `${headers}\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nthe large one\r\n--b\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
  const tail = "--b--\r\n";
  const line = `${"JVBE".repeat(19)}\r\n`;
  return new TextEncoder().encode(
    `${head}${line.repeat(Math.floor((size - head.length - tail.length) / line.length))}${tail}`
  );
};

/**
 * Each flow's work; an IMAP session's also counts its calls into the Account, and under COMPRESS
 * the bytes and writes it sent the client.
 */
const table: Record<
  string,
  Work & { rpcCalls?: number; bytesOut?: number; writesOut?: number }
> = {};

const fiveHundred = (from: number) =>
  Array.from({ length: 500 }, (_, i) => String(from + i));

/** 500 UIDs from `from` on. */
const fiveHundredUids = (from: number) =>
  Array.from({ length: 500 }, (_, i) => from + i);

const requestFlows = async () => {
  const mail = await account("perf-request-collections");
  await mail.inDb(seedRequestCollections);
  table["request without imports: 500 extra Mailboxes and Shares"] =
    await measure(mail.probe, () => mail.jmap([["Core/echo", {}, "echo"]]));
};

const mailFlows = async () => {
  const mail = await account("perf-mail");
  await seedMailboxAccount(mail.stub, 20_000, "perf-mail");
  const [inbox, archive] = await mail.inDb((db) => {
    const store = new AccountStore(db);
    return [store.mailboxIdByRole("inbox"), store.mailboxIdByRole("archive")];
  });
  const newest = { isAscending: false, property: "receivedAt" };
  const firstSync = (caller: typeof ctx) =>
    measure(mail.probe, () =>
      mail.jmap(
        [
          ["Mailbox/get", {}, "0"],
          [
            "Email/query",
            {
              collapseThreads: true,
              filter: { inMailbox: archive },
              limit: 50,
              sort: [newest],
            },
            "1",
          ],
          [
            "Email/get",
            {
              "#ids": { name: "Email/query", path: "/ids", resultOf: "1" },
              properties: METADATA,
            },
            "2",
          ],
        ],
        caller
      )
    );
  table["first sync: Mailbox/get, Email/query collapseThreads, Email/get"] =
    await firstSync(ctx);
  table[
    "first sync: Mailbox/get, Email/query collapseThreads, Email/get, as the owner"
  ] = await firstSync(owner);
  table["small old folder: Email/query of 1,000 old Emails in 20k"] =
    await measure(mail.probe, () =>
      mail.jmap([
        [
          "Email/query",
          { filter: { inMailbox: inbox }, limit: 50, sort: [newest] },
          "0",
        ],
      ])
    );
  // Over all 20k the scan spends the search budget and is refused (ADR 0048); the Inbox fits.
  table[
    "header search without a match: Email/query of 1,000 Inbox Emails in 20k"
  ] = await measure(mail.probe, () =>
    mail.jmap([
      [
        "Email/query",
        {
          filter: { header: ["X-Pad", "absent"], inMailbox: inbox },
          limit: 50,
        },
        "0",
      ],
    ])
  );
  // The same search over all 20k spends the search budget and is refused (ADR 0048).
  table["header search unnarrowed over 20k: refused"] = await measure(
    mail.probe,
    async () => {
      const { methodResponses } = (await mail.rpc.jmap(ctx, {
        methodCalls: [
          [
            "Email/query",
            { accountId: "perf-mail", filter: { header: ["X-Pad", "absent"] } },
            "0",
          ],
        ],
        using: USING,
      })) as { methodResponses: [string, Record<string, unknown>][] };
      expect(methodResponses[0]?.[1].type).toBe("unsupportedFilter");
    }
  );
  // A whole Message-ID reads its stored id's Emails alone (ADR 0048); the block holds none here.
  table["header search for one Message-ID: Email/query over 20k"] =
    await measure(mail.probe, () =>
      mail.jmap([
        [
          "Email/query",
          {
            filter: { header: ["Message-ID", "<m777@example.com>"] },
            limit: 50,
          },
          "0",
        ],
      ])
    );
  const ids = Array.from({ length: 500 }, (_, i) => String(20_000 - i));
  table["Email/get of 500 Emails: metadata"] = await measure(mail.probe, () =>
    mail.jmap([["Email/get", { ids, properties: METADATA }, "0"]])
  );
  table["Email/get of 500 Emails: metadata, as the owner"] = await measure(
    mail.probe,
    () => mail.jmap([["Email/get", { ids, properties: METADATA }, "0"]], owner)
  );
  table["Email/get of 500 Emails: headers"] = await measure(mail.probe, () =>
    mail.jmap([["Email/get", { ids, properties: ["id", "headers"] }, "0"]])
  );
  for (const [changed, first] of [
    [0, 0],
    [1, 10_001],
    [50, 12_001],
  ] as const) {
    const since = await mail.inDb((db) =>
      recordChanges(
        db,
        Array.from({ length: changed }, (_, i) => first + i)
      )
    );
    table[`Email/queryChanges with ${changed} changes`] = await measure(
      mail.probe,
      () =>
        mail.jmap([
          [
            "Email/queryChanges",
            {
              collapseThreads: true,
              filter: { inMailbox: archive },
              sinceQueryState: since,
              sort: [newest],
            },
            "0",
          ],
        ])
    );
  }
  table[
    "first sync through the edge: Mailbox/get, Email/query collapseThreads, Email/get"
  ] = await throughEdge(mail, "perf-mail", [
    ["Mailbox/get", {}, "0"],
    [
      "Email/query",
      {
        collapseThreads: true,
        filter: { inMailbox: archive },
        limit: 50,
        sort: [newest],
      },
      "1",
    ],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "1" },
        properties: METADATA,
      },
      "2",
    ],
  ]);
};

/** Gives the pinned User their own `$seen` of Emails 1 to `rows`, every other one read. */
const plantOwnSeen = (
  db: ReturnType<typeof durableObjectDb>,
  userId: string,
  rows: number
) => {
  db.run("INSERT INTO seen_viewers (userId) VALUES (?)", userId);
  db.run(
    `INSERT INTO user_seen (emailId, viewerId, seen, changeId)
     SELECT id, (SELECT viewerId FROM seen_viewers WHERE userId = ? AND retired = 0), id % 2, 1
     FROM emails WHERE id <= ?`,
    userId,
    rows
  );
  recountThreadCounts(db);
};

/**
 * Email/get's one Keywords statement at the cap (MAX_KEYWORDS): 500 Emails with 127 custom
 * Keywords and the shared `$seen` each, read by a User with their own `$seen` of every one.
 */
const keywordFlows = async () => {
  const mail = await account("perf-keywords");
  await seedMailboxAccount(mail.stub, 500, "perf-keywords");
  await mail.inDb((db) => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 127)
       INSERT INTO keywords (emailId, keyword)
       SELECT e.id, 'label' || n.i FROM emails e CROSS JOIN n
       UNION ALL SELECT id, '$seen' FROM emails`
    );
    plantOwnSeen(db, "user", 500);
  });
  const ids = Array.from({ length: 500 }, (_, i) => String(i + 1));
  table["Email/get of 500 Emails with 128 Keywords each"] = await measure(
    mail.probe,
    () => mail.jmap([["Email/get", { ids, properties: METADATA }, "0"]])
  );
  const [[, got] = []] = await mail.jmap([
    ["Email/get", { ids: ["1"], properties: ["keywords"] }, "0"],
  ]);
  const [first] = (got?.list ?? []) as { keywords: object }[];
  expect(Object.keys(first?.keywords ?? {})).toHaveLength(128);
};

/**
 * Bulwark 1.16.0 as the owner: its label counts (`getTagCounts`, 14 Email/query calls in one
 * request), its Mailbox page's Email/query with a total, and that page's Thread/get, whose ids are
 * the page's threadIds with duplicates kept, as Bulwark's back-reference hands them over.
 */
const bulwarkFlows = async () => {
  const mail = await account("perf-bulwark");
  await seedMailboxAccount(mail.stub, 20_000, "perf-bulwark");
  const { archive, inbox, junk, threadIds, trash } = await mail.inDb((db) => {
    seedLabels(db);
    const store = new AccountStore(db);
    const box = (role: "archive" | "inbox" | "junk" | "trash") =>
      Number(store.mailboxIdByRole(role));
    return {
      archive: box("archive"),
      inbox: box("inbox"),
      junk: box("junk"),
      threadIds: db
        .exec<{ threadId: number }>(
          `SELECT e.threadId FROM memberships m JOIN emails e ON e.id = m.emailId
           WHERE m.mailboxId = ? ORDER BY e.receivedAt DESC, e.id DESC LIMIT 50`,
          box("archive")
        )
        .map((r) => String(r.threadId)),
      trash: box("trash"),
    };
  });
  table["Bulwark label counts: 14 Email/query calls, 20k Emails"] =
    await measure(mail.probe, () =>
      mail.jmap(
        labelCalls(trash, junk).map(
          ({ args, name }) =>
            ["Email/query", args, name] as [string, object, string]
        ),
        owner
      )
    );
  for (const [name, mailbox] of [
    ["Inbox", inbox],
    ["Archive", archive],
  ] as const) {
    table[`Bulwark Mailbox page with a total: ${name}, 20k Emails`] =
      await measure(mail.probe, () =>
        mail.jmap(
          [
            [
              "Email/query",
              {
                calculateTotal: true,
                filter: { inMailbox: String(mailbox) },
                limit: 50,
                position: 0,
                sort: [{ isAscending: false, property: "receivedAt" }],
              },
              "0",
            ],
          ],
          owner
        )
      );
  }
  table["Bulwark Mailbox page Thread/get: 50 ids, 20k Emails"] = await measure(
    mail.probe,
    () => mail.jmap([["Thread/get", { ids: threadIds }, "0"]], owner)
  );
  table["Bulwark label counts through the edge: 14 Email/query calls"] =
    await throughEdge(
      mail,
      "perf-bulwark",
      labelCalls(trash, junk).map(
        ({ args, name }) =>
          ["Email/query", args, name] as [string, object, string]
      ),
      true
    );
};

const ownSeenFlows = async () => {
  const mail = await account("perf-own-seen");
  await seedMailboxAccount(mail.stub, 20_000, "perf-own-seen");
  const inbox = await mail.inDb((db) => {
    plantOwnSeen(db, "user", 5000);
    return new AccountStore(db).mailboxIdByRole("inbox");
  });
  table["Email/query unread Inbox as a User with 5k own rows, 20k Emails"] =
    await measure(mail.probe, () =>
      mail.jmap([
        [
          "Email/query",
          {
            calculateTotal: true,
            filter: { inMailbox: inbox, notKeyword: "$seen" },
            limit: 50,
            sort: [{ isAscending: false, property: "receivedAt" }],
          },
          "0",
        ],
      ])
    );
  // A full history of 100k Changes, the last 20 after the Grant changed; the User's last 10 rows
  // were written then, through a credential still cached, and stay.
  const grantChanged = await mail.inDb((db) => {
    const base = Date.now() - 100_000;
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 99990)
       INSERT INTO changes (changeId, type, objectId, op, at)
       SELECT 1000 + i, 'Mailbox', '1', 'updated', ? + i FROM n`,
      base
    );
    // The User's own Changes (ADR 0033).
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 99991 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
       INSERT INTO own_changes (changeId, type, objectId, op, at, subscriber)
       SELECT 1000 + i, 'Email', CAST(5000 - (100000 - i) AS TEXT), 'updated', ? + i, 'user' FROM n`,
      base
    );
    db.run(
      "UPDATE user_seen SET changeId = 1000 + 100000 - (5000 - emailId) WHERE emailId > 4990"
    );
    db.run("UPDATE meta SET value = 101000 WHERE key = 'change_counter'");
    return base + 99_981;
  });
  // In the store: the Account would arm its alarm for the GC job the forget queues.
  table["forget a User with 5k own rows, 100k Changes"] = await measure(
    mail.probe,
    () =>
      mail.inDb((db) => {
        expect(new AccountStore(db).forgetSeen("user", grantChanged)).toBe(
          true
        );
      })
  );
  expect(
    await mail.inDb((db) =>
      db.exec(
        "SELECT count(*) AS n FROM user_seen s JOIN seen_viewers v ON v.viewerId = s.viewerId WHERE v.retired = 0"
      )
    )
  ).toEqual([{ n: 10 }]);

  const folders = await account("perf-own-counts");
  await folders.inDb((db) => {
    seedRequestCollections(db);
    db.run("INSERT INTO seen_viewers (userId) VALUES ('user')");
    db.run(
      `INSERT INTO seen_counts (viewerId, mailboxId, unreadEmails, unreadThreads)
       SELECT 1, id, -1, -1 FROM mailboxes`
    );
  });
  table["Mailbox/get as a User with own counts in 506 Mailboxes"] =
    await measure(folders.probe, () =>
      folders.jmap([["Mailbox/get", {}, "0"]])
    );

  const thread = await account("perf-own-thread");
  await thread.inDb((db) => {
    seedUpdates(db, 1000, 1000);
    // The fixture writes its rows directly; delivery takes the next ids.
    db.run("UPDATE meta SET value = 1001 WHERE key = 'next_email_id'");
    db.run("UPDATE meta SET value = 2 WHERE key = 'next_thread_id'");
    db.run(
      "INSERT INTO thread_refs (messageId, threadId) VALUES ('root@x', 1)"
    );
    for (let user = 0; user < 10; user += 1) {
      plantOwnSeen(db, `reader-${user}`, 1000);
    }
  });
  table["deliver into a 1k Thread where 10 Users have own rows"] =
    await measure(thread.probe, () =>
      thread.inDb((db) => {
        const store = new AccountStore(db);
        const record = parseDelivery(
          message("From: sender@example.org\nIn-Reply-To: <root@x>"),
          { from: "sender@example.org", to: "me@example.org" },
          "own-thread",
          new Date().toISOString()
        );
        expect(
          store
            .deliver(record, {
              inbound: true,
              keywords: [],
              mailboxIds: [store.mailboxIdByRole("inbox")],
            })
            .unwrap().threadId
        ).toBe("1");
      })
    );
};

const textFlows = async () => {
  const text = await account("perf-text");
  await seedMailboxAccount(text.stub, 20_000, "perf-text");
  await seedTextAccount(text.stub, 20_000);
  for (const [name, value] of Object.entries(TEXT_QUERIES)) {
    table[`Email/query text ${name} over 20k`] = await measure(text.probe, () =>
      text.jmap([
        [
          "Email/query",
          {
            filter: { text: value },
            limit: 50,
            sort: [{ isAscending: false, property: "receivedAt" }],
          },
          "0",
        ],
      ])
    );
  }
  // An EmailPush filter with text over two delivered Emails probes the index at each (ADR 0030),
  // never reading the prefix's matches across the Account.
  table["EmailPush text filter over 2 delivered Emails, 20k indexed"] =
    await measure(text.probe, async () => {
      const read = await text.rpc.emailPush(ctx, {
        emailIds: ["19997", "19998"],
        queries: [{ filter: { text: "inv" }, properties: ["id"] }],
      });
      expect(read.ok && read.emails[0]?.length).toBe(2);
    });
  // Pages whose search sits under NOT or OR, or beside a Keyword seed, and a page from an anchor:
  // shapes that page in steps or in one statement (`searchesOnce` in the store). 1% are flagged.
  const archive = await text.inDb((db) => {
    db.run(
      "INSERT INTO keywords (emailId, keyword) SELECT id, '$flagged' FROM emails WHERE id % 100 = 7"
    );
    return new AccountStore(db).mailboxIdByRole("archive");
  });
  const notPhrase = {
    conditions: [
      { inMailbox: archive },
      { conditions: [{ text: '"quarterly report"' }], operator: "NOT" },
    ],
    operator: "AND",
  };
  const pages: Record<string, object> = {
    "$flagged and NOT a rare word, with total": {
      calculateTotal: true,
      filter: {
        conditions: [
          { hasKeyword: "$flagged" },
          { conditions: [{ text: "zephyr" }], operator: "NOT" },
        ],
        operator: "AND",
      },
    },
    "$flagged and an OR of text, with total": {
      calculateTotal: true,
      filter: {
        conditions: [
          { hasKeyword: "$flagged" },
          { conditions: [{ text: "inv" }, { from: "x" }], operator: "OR" },
        ],
        operator: "AND",
      },
    },
    "Archive and NOT a phrase, from position 100": {
      filter: notPhrase,
      position: 100,
    },
    "Archive and NOT a phrase, with total": {
      calculateTotal: true,
      filter: notPhrase,
    },
    "two prefixes from an anchor": {
      anchor: "15000",
      anchorOffset: -3,
      filter: { text: "quarterly report" },
    },
  };
  for (const [name, args] of Object.entries(pages)) {
    table[`Email/query text ${name} over 20k`] = await measure(text.probe, () =>
      text.jmap([
        [
          "Email/query",
          {
            limit: 50,
            sort: [{ isAscending: false, property: "receivedAt" }],
            ...args,
          },
          "0",
        ],
      ])
    );
  }
};

const lookupFlows = async () => {
  const lookup = await account("perf-lookup");
  await seedMailboxAccount(lookup.stub, 20_000, "perf-lookup");
  // Emails 251 to 500 get a two-leaf structure, so their second leaf has a part blobId.
  const part = {
    charset: null,
    cid: null,
    disposition: null,
    encoding: "7bit",
    language: null,
    length: 1000,
    location: null,
    name: null,
    offset: 700,
    partId: "1",
    size: 1000,
    subParts: null,
    type: "text/plain",
  };
  const structure = {
    ...part,
    length: 2400,
    offset: 600,
    partId: null,
    size: 2400,
    subParts: [part, { ...part, offset: 1900, partId: "2" }],
    type: "multipart/mixed",
  };
  await lookup.inDb((db) =>
    db.run(
      "UPDATE emails SET bodyStructureJson = ? WHERE id BETWEEN 251 AND 500",
      JSON.stringify(structure)
    )
  );
  // The fixture stores Email i under the hash printf('%064d', i).
  const ids = Array.from({ length: 500 }, (_, i) => {
    const hash = String(i + 1).padStart(64, "0");
    return i < 250 ? `b${hash}` : `p${hash}.1900.1000.7bit`;
  });
  table["Blob/lookup of 500 blobIds (250 message, 250 part), 20k Emails"] =
    await measure(lookup.probe, async () => {
      const { methodResponses } = (await lookup.rpc.jmap(ctx, {
        methodCalls: [
          [
            "Blob/lookup",
            {
              accountId: "perf-lookup",
              ids,
              typeNames: ["Email", "Mailbox", "Thread"],
            },
            "0",
          ],
        ],
        using: [...USING, "urn:ietf:params:jmap:blob"],
      })) as {
        methodResponses: [
          string,
          { list: { matchedIds: { Email: string[] } }[] },
        ][];
      };
      const list = methodResponses[0]?.[1].list ?? [];
      expect(list.filter((b) => b.matchedIds.Email.length === 1)).toHaveLength(
        500
      );
    });
};

const threadFlows = async () => {
  const merge = await account("perf-merge");
  await merge.inDb((db) => seedThreadMerge(db, 20_000));
  // Past the merge cap: 49 Threads of 400 would move, so the Email joins the largest alone.
  table["deliver citing 50 Threads of 400, past the merge cap"] = await measure(
    merge.probe,
    () =>
      merge.inDb((db) => {
        const store = new AccountStore(db);
        expect(
          store
            .deliver(mergeDelivery(20_000), {
              inbound: true,
              keywords: [],
              mailboxIds: [store.mailboxIdByRole("inbox")],
            })
            .unwrap().threadId
        ).toBe("1");
      })
  );
  // At the merge cap: one Thread of 5000 Emails and their 5000 references moves into the other.
  const capped = await account("perf-merge-cap");
  await capped.inDb((db) => seedCitedThreads(db, 10_000, 2, 5000));
  table["deliver merging 2 Threads of 5000, at the merge cap"] = await measure(
    capped.probe,
    () =>
      capped.inDb((db) => {
        const store = new AccountStore(db);
        store
          .deliver(citingDelivery(2, 5000), {
            inbound: true,
            keywords: [],
            mailboxIds: [store.mailboxIdByRole("inbox")],
          })
          .unwrap();
        expect(
          db.exec("SELECT count(*) AS n FROM emails WHERE threadId = 2")
        ).toEqual([{ n: 0 }]);
      })
  );
  const notification = await account("perf-notification");
  await notification.inDb((db) => {
    const now = Date.now();
    seedNotificationThread(db, 1000, 1000, now);
    // Emails 1 and 2 are the newest two; a shared receivedAt makes them tie.
    db.run("UPDATE emails SET receivedAt = ? WHERE id = 2", now - 2000);
  });
  table[
    "deliver by subject into a 1k notification Thread whose newest two tie"
  ] = await measure(notification.probe, () =>
    notification.inDb((db) => {
      const store = new AccountStore(db);
      const record = parseDelivery(
        message("From: old@x\nTo: me@x\nSubject: status"),
        { from: "old@x", to: "me@x" },
        "notification",
        new Date().toISOString()
      );
      expect(
        store
          .deliver(record, {
            inbound: true,
            keywords: [],
            mailboxIds: [store.mailboxIdByRole("inbox")],
          })
          .unwrap().threadId
      ).toBe("1");
    })
  );
  const thread = await account("perf-thread");
  await thread.inDb((db) => {
    seedUpdates(db, 10_000, 10_000);
    resetUpdates(db);
    db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) SELECT blobHash, size, 1, NULL FROM emails"
    );
  });
  table["Email/set: mark 500 read in a 10k Thread"] = await measure(
    thread.probe,
    () =>
      thread.jmap([
        [
          "Email/set",
          {
            update: Object.fromEntries(
              fiveHundred(1).map((id) => [id, { "keywords/$seen": true }])
            ),
          },
          "0",
        ],
      ])
  );
  table["Email/set: destroy 500 in a 10k Thread"] = await measure(
    thread.probe,
    () => thread.jmap([["Email/set", { destroy: fiveHundred(501) }, "0"]])
  );
  const shared = await account("perf-thread-owner");
  await shared.inDb((db) => {
    seedUpdates(db, 10_000, 10_000);
    resetUpdates(db);
    db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) SELECT blobHash, size, 1, NULL FROM emails"
    );
  });
  table["Email/set: mark 500 read in a 10k Thread, as the owner"] =
    await measure(shared.probe, () =>
      shared.jmap(
        [
          [
            "Email/set",
            {
              update: Object.fromEntries(
                fiveHundred(1).map((id) => [id, { "keywords/$seen": true }])
              ),
            },
            "0",
          ],
        ],
        owner
      )
    );
  // A keyword that moves no count: each touched Mailbox's HIGHESTMODSEQ is its own row write
  // (ADR 0035). Then what an IMAP session reads of the same 10k Mailbox.
  const imap = await account("perf-imap");
  await imap.inDb((db) => {
    seedUpdates(db, 10_000, 10_000);
    resetUpdates(db);
  });
  const inbox = await imap.inDb((db) =>
    new AccountStore(db).mailboxIdByRole("inbox")
  );
  const viewer: ImapViewer = { kind: "user", userId: ctx.userId ?? "" };
  const select = () =>
    imap.inDb((db) => {
      const uids = new AccountStore(db).mailboxUids(inbox, viewer);
      expect(uids?.uids.length).toBe(10_000);
      return {
        highestModseq: uids?.highestModseq ?? 0,
        uidNext: uids?.uidNext ?? 0,
      };
    });
  const delta = (since: { highestModseq: number; uidNext: number }) =>
    imap.inDb(
      (db) =>
        new AccountStore(db).mailboxDelta(
          inbox,
          viewer,
          since.highestModseq,
          since.uidNext
        )?.changed.uids.length
    );
  const fetchPage = () =>
    imap.inDb(
      (db) =>
        new AccountStore(db).fetchMeta(
          inbox,
          Array.from({ length: 2000 }, (_, i) => i + 1),
          viewer
        )?.page.length
    );
  let selected = { highestModseq: 0, uidNext: 0 };
  table["IMAP mailboxUids of a 10k Mailbox, filling its stored state"] =
    await measure(imap.probe, async () => {
      selected = await select();
    });
  table["IMAP mailboxUids of a 10k Mailbox, filled"] = await measure(
    imap.probe,
    select
  );
  table["IMAP mailboxDelta with no change"] = await measure(
    imap.probe,
    async () => expect(await delta(selected)).toBe(0)
  );
  table["Email/set: flag 500 in a 10k Thread"] = await measure(imap.probe, () =>
    imap.jmap([
      [
        "Email/set",
        {
          update: Object.fromEntries(
            fiveHundred(1).map((id) => [id, { "keywords/$flagged": true }])
          ),
        },
        "0",
      ],
    ])
  );
  table["IMAP mailboxDelta after 500 flag changes"] = await measure(
    imap.probe,
    async () => expect(await delta(selected)).toBe(500)
  );
  table["IMAP fetchMeta of 2,000 UIDs in a 10k Mailbox"] = await measure(
    imap.probe,
    async () => expect(await fetchPage()).toBe(2000)
  );
  // A session below the retained Changes: the Mailbox is scanned for MODSEQs past it.
  const oldest = await imap.inDb((db) => {
    const [row] = db.exec<{ value: number }>(
      "SELECT value FROM meta WHERE key = 'oldest_change'"
    );
    db.run(
      "UPDATE meta SET value = (SELECT value + 1 FROM meta WHERE key = 'change_counter') WHERE key = 'oldest_change'"
    );
    return row?.value ?? 1;
  });
  table["IMAP mailboxDelta below the retained Changes: a scan of 10k"] =
    await measure(imap.probe, async () =>
      expect(await delta(selected)).toBe(500)
    );
  await imap.inDb((db) =>
    db.run("UPDATE meta SET value = ? WHERE key = 'oldest_change'", oldest)
  );
  // The viewer's own $seen on 500 of them: their MODSEQ and Keywords come from their own rows.
  const beforeOwn = await select();
  await imap.jmap([
    [
      "Email/set",
      {
        update: Object.fromEntries(
          fiveHundred(501).map((id) => [id, { "keywords/$seen": true }])
        ),
      },
      "0",
    ],
  ]);
  table["IMAP mailboxDelta after 500 own $seen"] = await measure(
    imap.probe,
    async () => expect(await delta(beforeOwn)).toBe(500)
  );
  table["IMAP fetchMeta of 2,000 UIDs as a User with 500 own $seen rows"] =
    await measure(imap.probe, async () => expect(await fetchPage()).toBe(2000));
  // UID FETCH of 50 for BODYSTRUCTURE and HEADER: their structures and header blocks; then the
  // Worker's backfill of the 50, as for mail stored before the scanner's IMAP fields, one write.
  const fifty = Array.from({ length: 50 }, (_, i) => i + 1);
  const withStructure = (
    db: ReturnType<typeof durableObjectDb>,
    uids: readonly number[] = fifty
  ) =>
    new AccountStore(db).fetchMeta(inbox, uids, viewer, {
      header: true,
      structure: true,
    })?.page ?? [];
  const fills = await imap.inDb((db) =>
    withStructure(db).map((m) => ({
      emailId: m.emailId,
      json: m.structure ?? "",
    }))
  );
  table["IMAP fetchMeta of 50 UIDs with structure and header block"] =
    await measure(imap.probe, () =>
      imap.inDb((db) => expect(withStructure(db)).toHaveLength(50))
    );
  // A full page with extras: its bytes are counted in SQLite, the page cut at FETCH_EXTRAS_BYTES.
  table["IMAP fetchMeta of 2,000 UIDs with structure and header block"] =
    await measure(imap.probe, () =>
      imap.inDb((db) =>
        expect(
          withStructure(
            db,
            Array.from({ length: 2000 }, (_, i) => i + 1)
          )
        ).toHaveLength(2000)
      )
    );
  table["IMAP putStructure of 50 backfills"] = await measure(imap.probe, () =>
    imap.inDb((db) => new AccountStore(db).putStructure(fills))
  );
  // LIST-STATUS over every Mailbox, once each has been filled.
  const mailboxIds = await imap.inDb((db) => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
       INSERT INTO mailboxes (name, sortOrder, isSubscribed, uidValidity, uidNext, createdChange, updatedChange)
       SELECT 'Folder ' || i, 0, 1, 1, 1, 1, 1 FROM n`
    );
    const store = new AccountStore(db);
    const ids = store.listMailboxes().map((mailbox) => mailbox.id);
    store.mailboxStates(ids, viewer);
    return ids;
  });
  table["IMAP mailboxStates of 506 Mailboxes, filled"] = await measure(
    imap.probe,
    () =>
      imap.inDb((db) =>
        expect(
          new AccountStore(db).mailboxStates(mailboxIds, viewer).size
        ).toBe(mailboxIds.length)
      )
  );
  // LIST-STATUS over 50 Mailboxes of an Account holding 500 drafts, which UNSEEN counts.
  const drafts = await account("perf-imap-drafts");
  const draftBoxes = await drafts.inDb((db) => {
    seedUpdates(db, 1000, 1000);
    resetUpdates(db);
    db.run(
      "INSERT INTO keywords (emailId, keyword) SELECT id, '$draft' FROM emails WHERE id <= 500"
    );
    // A draft never counts as unread.
    db.run("UPDATE mailboxes SET unreadEmails = 500 WHERE role = 'inbox'");
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 44)
       INSERT INTO mailboxes (name, sortOrder, isSubscribed, uidValidity, uidNext, createdChange, updatedChange)
       SELECT 'Folder ' || i, 0, 1, 1, 1, 1, 1 FROM n`
    );
    const store = new AccountStore(db);
    const ids = store.listMailboxes().map((mailbox) => mailbox.id);
    store.mailboxStates(ids, viewer);
    return ids;
  });
  table["IMAP mailboxStates of 50 Mailboxes, 500 drafts in the Account"] =
    await measure(drafts.probe, () =>
      drafts.inDb((db) =>
        expect(
          new AccountStore(db)
            .mailboxStates(draftBoxes, viewer)
            .get(draftBoxes[0] ?? "")?.unseen
        ).toBe(1000)
      )
    );
  // An IDLE wakeup after one delivery into an Inbox that holds 10k Tombstones.
  const vanished = await account("perf-imap-tombstones");
  await vanished.inDb((db) => {
    seedUpdates(db, 1000, 1000);
    resetUpdates(db);
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
       INSERT INTO tombstones (mailboxId, uid, emailId, changeId)
       SELECT (SELECT id FROM mailboxes WHERE role = 'inbox'), 1000 + i, 1000 + i, 1 FROM n`
    );
    db.run("UPDATE mailboxes SET uidNext = 11001 WHERE role = 'inbox'");
    // The fixture writes rows directly: new Email and Thread ids start past its own.
    db.run(
      "UPDATE meta SET value = 20000 WHERE key IN ('next_email_id', 'next_thread_id')"
    );
  });
  const before = await vanished.inDb((db) => {
    const store = new AccountStore(db);
    const uids = store.mailboxUids(store.mailboxIdByRole("inbox"), viewer);
    store
      .deliver(
        parseDelivery(
          message("From: a@x\nTo: me@x\nSubject: one more"),
          { from: "a@x", to: "me@x" },
          "one-more",
          new Date().toISOString()
        ),
        { keywords: [], mailboxIds: [store.mailboxIdByRole("inbox")] }
      )
      .unwrap();
    return uids;
  });
  table[
    "IMAP mailboxDelta after one delivery in a Mailbox with 10k Tombstones"
  ] = await measure(vanished.probe, () =>
    vanished.inDb((db) => {
      const store = new AccountStore(db);
      const found = store.mailboxDelta(
        store.mailboxIdByRole("inbox"),
        viewer,
        before?.highestModseq ?? 0,
        before?.uidNext ?? 0
      );
      expect(found?.added).toEqual([11_001]);
      expect(found?.vanished).toEqual([]);
    })
  );
};

/**
 * IDLE wakeups (ADR 0034) in the 10k Inbox: the hub's word reaches the session over a stand-in socket, so
 * a flow counts the session's work alone, one delta for its own Mailbox and none for another.
 */
const imapIdleFlows = async (
  name: string,
  imap: Awaited<ReturnType<typeof account>>,
  open: (watch: () => Promise<WebSocket>) => ReturnType<typeof openSession>,
  session: (flow: string, run: () => Promise<unknown>) => Promise<void>
) => {
  const { 0: watcher, 1: hub } = new WebSocketPair();
  watcher.accept();
  hub.accept();
  const { client, done } = await open(() => Promise.resolve(watcher));
  const [inbox, archive] = await imap.inDb((db) => {
    const store = new AccountStore(db);
    return [store.mailboxIdByRole("inbox"), store.mailboxIdByRole("archive")];
  });
  const selected = await client.run("a", "SELECT INBOX");
  const exists = Number(
    /^\* (?<n>\d+) EXISTS$/mu.exec(selected.join("\n"))?.groups?.n
  );
  client.write("b IDLE\r\n");
  expect(await client.line()).toBe("+ idling");
  const wake = (mailboxId: string) =>
    hub.send(
      JSON.stringify({
        accountId: name,
        changed: { Email: "x" },
        mailboxIds: [mailboxId],
      })
    );
  await session("IMAP session: IDLE wakeup for another Mailbox", async () => {
    wake(archive);
    await scheduler.wait(20);
  });
  await imap.inDb((db) => {
    const store = new AccountStore(db);
    store
      .deliver(
        parseDelivery(
          message("From: a@x\nTo: me@x\nSubject: while idle"),
          { from: "a@x", to: "me@x" },
          "imap-session-idle",
          new Date().toISOString()
        ),
        { keywords: [], mailboxIds: [inbox] }
      )
      .unwrap();
  });
  await session("IMAP session: IDLE wakeup after one delivery", async () => {
    wake(inbox);
    expect(await client.line()).toBe(`* ${exists + 1} EXISTS`);
  });
  client.write("DONE\r\n");
  await client.until("b ");
  await client.run("c", "LOGOUT");
  await done;
};

/**
 * What SORT and THREAD read, filled in a fixture's Emails: threads of 10 by References and by
 * subject, a reply prefix on all but each thread's first, a Date header a minute apart, a sender
 * each.
 */
const SORTABLE_EMAILS_SQL = `UPDATE emails SET
  messageId = 'm' || id || '@example.com',
  referencesJson = CASE WHEN id % 10 = 1 THEN '[]'
    ELSE json_array('m' || (id - 1) || '@example.com') END,
  subject = CASE WHEN id % 10 = 1 THEN '' ELSE 'Re: ' END || 'topic ' || ((id - 1) / 10),
  sentAt = strftime('%Y-%m-%dT%H:%M:%fZ', 1790000000 - 60 * id, 'unixepoch'),
  fromJson = json_array(json_object('name', 'Sender ' || (id % 97),
    'email', 'sender' || (id % 97) || '@example.com'))`;

/**
 * An IMAP session's commands on a 10k Inbox (ADR 0034), through its `imap()` calls: the Account's
 * work, R2 at the edge and the RPCs, which `rpcCalls` counts.
 */
const imapSessionFlows = async () => {
  const name = "perf-imap-session";
  const imap = await account(name);
  await imap.rpc.applySettings(ctx, settings);
  await imap.inDb((db) => {
    seedUpdates(db, 10_000, 1);
    plantStructures(db, 2000);
    // The fixture writes rows directly: new Email and Thread ids start past its own.
    db.run(
      "UPDATE meta SET value = 20000 WHERE key IN ('next_email_id', 'next_thread_id')"
    );
  });
  const calls = { count: 0 };
  const open = (watch?: () => Promise<WebSocket>) =>
    openSession({
      accountId: name,
      bucket: meterBucket(bindings.MAIL, imap.probe),
      calls,
      marker: MARKER,
      rpc: imap.rpc,
      ...(watch ? { watch } : {}),
    });
  const session = async (flow: string, run: () => Promise<unknown>) => {
    const before = calls.count;
    const work = await measure(imap.probe, run);
    table[flow] = { ...work, rpcCalls: calls.count - before };
  };
  // A first session fills the Inbox's stored HIGHESTMODSEQ and size (ADR 0035), as any first read.
  const warm = await open();
  await warm.client.run("w", "SELECT INBOX");
  await warm.client.run("x", "LOGOUT");
  let opened = warm;
  await session("IMAP session: LOGIN and SELECT of a 10k Inbox", async () => {
    opened = await open();
    const lines = await opened.client.run("a", "SELECT INBOX");
    expect(lines).toContain("* 10000 EXISTS");
  });
  const { client } = opened;
  await session("IMAP session: FETCH 1:* (FLAGS) of 10k", async () => {
    const lines = await client.run("b", "FETCH 1:* (FLAGS)");
    expect(lines).toHaveLength(10_001);
  });
  await session("IMAP session: UID FETCH 1:2000 (BODYSTRUCTURE)", async () => {
    const lines = await client.run("c", "UID FETCH 1:2000 (BODYSTRUCTURE)");
    expect(lines).toHaveLength(2001);
  });
  await session("IMAP session: UID SEARCH UNSEEN of 10k", async () => {
    const [found] = await client.run("s", "UID SEARCH UNSEEN");
    expect(found?.split(" ")).toHaveLength(10_002);
  });
  await imap.inDb((db) => db.run(SORTABLE_EMAILS_SQL));
  await session(
    "IMAP session: SORT (SUBJECT REVERSE DATE) of 10k",
    async () => {
      const [sorted] = await client.run(
        "t",
        "SORT (SUBJECT REVERSE DATE) UTF-8 ALL"
      );
      expect(sorted?.split(" ").slice(0, 4)).toEqual(["*", "SORT", "1", "2"]);
    }
  );
  await session("IMAP session: SORT (DISPLAYFROM) of 10k", async () => {
    const [sorted] = await client.run("u", "SORT (DISPLAYFROM) UTF-8 ALL");
    expect(sorted?.split(" ")).toHaveLength(10_002);
  });
  await session("IMAP session: THREAD REFERENCES of 10k", async () => {
    const [threads] = await client.run("v", "THREAD REFERENCES UTF-8 ALL");
    expect(threads?.startsWith("* THREAD (9991 9992 ")).toBe(true);
  });
  await session("IMAP session: THREAD ORDEREDSUBJECT of 10k", async () => {
    const [threads] = await client.run("w", "THREAD ORDEREDSUBJECT UTF-8 ALL");
    expect(threads?.startsWith("* THREAD (10000 (9999)")).toBe(true);
  });
  // Back to the fixture's Emails, so the flows after these read what they were pinned on.
  await imap.inDb((db) =>
    db.run(
      "UPDATE emails SET messageId = NULL, referencesJson = '[]', subject = '', sentAt = NULL, fromJson = '[]'"
    )
  );
  await session("IMAP session: NOOP with no change", async () => {
    expect(await client.run("d", "NOOP")).toEqual(["d OK NOOP completed"]);
  });
  await imap.inDb((db) => {
    const store = new AccountStore(db);
    store
      .deliver(
        parseDelivery(
          message("From: a@x\nTo: me@x\nSubject: one more"),
          { from: "a@x", to: "me@x" },
          "imap-session-one-more",
          new Date().toISOString()
        ),
        { keywords: [], mailboxIds: [store.mailboxIdByRole("inbox")] }
      )
      .unwrap();
  });
  await session("IMAP session: NOOP after one delivery", async () => {
    expect(await client.run("e", "NOOP")).toEqual([
      "* 10001 EXISTS",
      "e OK NOOP completed",
    ]);
  });
  await session(
    "IMAP session: UID STORE +FLAGS (\\Flagged) of 500",
    async () => {
      const lines = await client.run("g", "UID STORE 1:500 +FLAGS (\\Flagged)");
      expect(lines).toHaveLength(501);
    }
  );
  await client.run("h", "UID STORE 501:1000 +FLAGS.SILENT (\\Deleted)");
  await session("IMAP session: UID EXPUNGE of 500", async () => {
    const lines = await client.run("i", "UID EXPUNGE 501:1000");
    expect(lines).toHaveLength(501);
  });
  await session("IMAP session: CREATE", async () => {
    expect(await client.run("j", "CREATE Moved")).toEqual([
      "j OK CREATE completed",
    ]);
  });
  await session("IMAP session: UID MOVE of 500", async () => {
    const lines = await client.run("k", "UID MOVE 1001:1500 Moved");
    expect(lines).toHaveLength(502);
  });
  const raw = new TextDecoder().decode(
    message("From: me@x\nTo: you@x\nSubject: appended")
  );
  // A sync point first, so the APPEND's own delta holds only its message.
  await client.run("n", "NOOP");
  await session("IMAP session: APPEND to the selected Inbox", async () => {
    const lines = await client.run(
      "l",
      `APPEND INBOX (\\Seen) {${raw.length}+}\r\n${raw}`
    );
    expect(lines.at(-1)).toMatch(/^l OK \[APPENDUID \d+ 10002\]/u);
  });
  await client.run("f", "LOGOUT");
  await opened.done;
  await imapIdleFlows(name, imap, open, session);
};

/**
 * The Push hub's work for one StateChange to its IMAP watchers (ADR 0034): the same with 1 watcher as
 * with 24, since every watcher gets one text and no statement.
 */
const pushHubFlows = async () => {
  const stub = bindings.PUSH_HUB.get(bindings.PUSH_HUB.idFromName("perf-hub"));
  const probe = await meterObject(stub);
  const accountId = "perf-hub-account";
  const userId = "perf-hub-user";
  await runInDurableObject(stub, (object: PushHub) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      ACCOUNT: fakeNamespace(() => ({
        registerHub: () => Promise.resolve({ accountId, changed: {} }),
      })),
      DIRECTORY: fakeNamespace(() => ({
        serverSettings: () => Promise.resolve({}),
      })),
      INTERNAL_MARKER: MARKER,
    };
  });
  const context: PushContext = {
    ...internalContext(MARKER, "perf-hub", userId),
    personalAccountId: accountId,
    roles: { [accountId]: "admin" },
    sessionState: "s",
  };
  const watch = async () => {
    const { webSocket } = await stub.fetch("https://hub/imap/watch", {
      headers: {
        [INTERNAL_HEADER]: JSON.stringify(context),
        upgrade: "websocket",
      },
    });
    webSocket?.accept();
    return webSocket as WebSocket;
  };
  const watchers = [await watch()];
  const round = (n: number) =>
    measure(probe, async () => {
      const heard = Promise.all(
        watchers.map(
          (socket) =>
            // oxlint-disable-next-line promise/avoid-new -- settled by the watcher's message
            new Promise((resolve) => {
              socket.addEventListener("message", resolve, { once: true });
            })
        )
      );
      await runInDurableObject(stub, async (object: PushHub) => {
        await object.stateChange(context, {
          accountId,
          changed: { Email: `1.${n}` },
          mailboxIds: ["1"],
        });
        await (object as unknown as { delivery: Promise<void> | null })
          .delivery;
      });
      await heard;
    });
  table["Push hub: a StateChange to 1 IMAP watcher"] = await round(1);
  while (watchers.length < 24) {
    watchers.push(await watch());
  }
  table["Push hub: a StateChange to 24 IMAP watchers"] = await round(2);
  for (const socket of watchers) {
    socket.close(1000, "done");
  }
};

/** 500 cross-Account copies of `records`, their kept ids numbered from `from`. */
const copiesOf = (records: ReturnType<typeof parseDelivery>[], from: number) =>
  records.map((record, i) => ({
    blobHash: record.blobHash,
    keywords: ["$seen"],
    objectIds: {
      emailId: `Eperf-source_${from + i}`,
      threadId: `Tperf-source_${from + i}`,
    },
    record,
  }));
/** A parsed message to copy, as the target parses one. */
const toCopy = (i: number, hash: string) =>
  parseDelivery(
    message(`From: a@x\nTo: me@x\nSubject: copied ${i}`),
    { from: null, to: null },
    hash,
    new Date().toISOString()
  );

/**
 * A cross-Account COPY's target side (ADR 0040): 500 new Emails in one `appendCopies`, of bytes
 * the Account does not hold, then of bytes its Emails hold.
 */
const imapCopyInFlows = async (
  imap: Awaited<ReturnType<typeof account>>,
  write: <T>(use: (store: AccountStore) => T) => Promise<T>,
  into: { archive: string; letters: string; viewer: ImapViewer }
) => {
  const fresh = copiesOf(
    Array.from({ length: 500 }, (_, i) => toCopy(i, `imap-copy-${i}`)),
    1
  );
  const held = await imap.inDb((db) =>
    db.exec<{ blobHash: string; size: number }>(
      "SELECT blobHash, size FROM emails WHERE id > 5000 ORDER BY id LIMIT 500"
    )
  );
  const onHeld = copiesOf(
    held.map((row, i) => ({ ...toCopy(i, row.blobHash), size: row.size })),
    1001
  );
  const copyIn = (copies: typeof fresh) =>
    write((store) =>
      expect(
        store
          .appendCopies(copies, into.archive, into.viewer, into.letters)
          .unwrap().uids
      ).toHaveLength(500)
    );
  table["IMAP appendCopies of 500"] = await measure(imap.probe, () =>
    copyIn(fresh)
  );
  table["IMAP appendCopies of 500 whose bytes the Account holds"] =
    await measure(imap.probe, () => copyIn(onHeld));
};

/** IMAP writes in a 10k Mailbox (ADR 0035): STORE, EXPUNGE and MOVE of 500 UIDs, and APPEND. */
const imapWriteFlows = async () => {
  const imap = await account("perf-imap-writes");
  const { accountId, archive, drafts, inbox } = await imap.inDb((db) => {
    seedUpdates(db, 10_000, 10_000);
    resetUpdates(db);
    db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) SELECT blobHash, size, 1, NULL FROM emails"
    );
    // The fixture writes rows directly: new Email and Thread ids start past its own.
    db.run(
      "UPDATE meta SET value = 20000 WHERE key IN ('next_email_id', 'next_thread_id')"
    );
    const store = new AccountStore(db);
    const [row] = db.exec<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'account_id'"
    );
    const ids = {
      accountId: String(row?.value),
      archive: store.mailboxIdByRole("archive"),
      drafts: store.mailboxIdByRole("drafts"),
      inbox: store.mailboxIdByRole("inbox"),
    };
    // A session SELECTs first, which fills the stored state its writes then keep.
    store.mailboxStates([ids.inbox, ids.drafts], { kind: "owner" });
    return ids;
  });
  const viewer: ImapViewer = { kind: "user", userId: ctx.userId ?? "" };
  const letters = "lrswipkxte";
  const write = <T>(use: (store: AccountStore) => T) =>
    imap.inDb((db) => use(new AccountStore(db)));
  table["IMAP STORE +FLAGS (\\Flagged) of 500 UIDs in a 10k Mailbox"] =
    await measure(imap.probe, () =>
      write((store) =>
        expect(
          store
            .updateByUids(
              inbox,
              fiveHundredUids(1),
              { deleted: false, keywords: ["$flagged"], mode: "add" },
              viewer,
              letters
            )
            .unwrap().stored
        ).toHaveLength(500)
      )
    );
  table["IMAP STORE +FLAGS (\\Deleted) of 500 UIDs in a 10k Mailbox"] =
    await measure(imap.probe, () =>
      write((store) =>
        expect(
          store
            .updateByUids(
              inbox,
              fiveHundredUids(501),
              { deleted: true, keywords: [], mode: "add" },
              viewer,
              letters
            )
            .unwrap().stored
        ).toHaveLength(500)
      )
    );
  table["IMAP UID EXPUNGE of 500 in a 10k Mailbox"] = await measure(
    imap.probe,
    () =>
      write((store) =>
        expect(
          store.expunge(inbox, fiveHundredUids(501), viewer, letters).unwrap()
            .expunged
        ).toHaveLength(500)
      )
  );
  table["IMAP UID MOVE of 500 to the Archive in a 10k Mailbox"] = await measure(
    imap.probe,
    () =>
      write((store) =>
        expect(
          store
            .moveByUids(
              inbox,
              fiveHundredUids(1001),
              { accountId, mailboxId: archive },
              viewer,
              { source: letters, target: letters }
            )
            .unwrap().expunged
        ).toHaveLength(500)
      )
  );
  const draft = {
    ...parseDelivery(
      message("From: me@x\nTo: you@x\nSubject: a draft"),
      { from: "me@x", to: "you@x" },
      "imap-draft",
      new Date().toISOString()
    ),
    envelopeFrom: null,
    envelopeTo: null,
  };
  const append = () =>
    write((store) =>
      store
        .appendIn(
          draft,
          drafts,
          { deleted: false, keywords: ["$draft", "$seen"] },
          viewer,
          letters
        )
        .unwrap()
    );
  table["IMAP APPEND of a new message"] = await measure(imap.probe, append);
  table["IMAP APPEND of bytes an Email holds"] = await measure(
    imap.probe,
    async () => {
      const appended = await append();
      expect(appended.uid).toBe(2);
    }
  );
  await imapCopyInFlows(imap, write, { archive, letters, viewer });
};

/**
 * A MOVE of 500 from the Personal Account into a Shared Account (ADR 0040), counted on both
 * Account objects: the source's reads and removal, the target's R2 copies and commit, and the RPCs.
 */
const imapAcrossFlows = async () => {
  const name = "perf-imap-across";
  const teamName = "perf-imap-across-team";
  const source = await account(name);
  const target = await account(teamName);
  for (const each of [source, target]) {
    // oxlint-disable-next-line no-await-in-loop -- one Account after the other
    await each.rpc.applySettings(ctx, settings);
  }
  const records = await Promise.all(
    Array.from({ length: 500 }, async (_, i) => {
      const raw = message(
        `From: a@x\nTo: me@x\nSubject: across ${i}\nMessage-ID: <across${i}@x>`
      );
      const hash = await sha256Base32(raw);
      await bindings.MAIL.put(`acct/${name}/${hash}`, raw);
      return parseDelivery(
        raw,
        { from: "a@x", to: "me@x" },
        hash,
        new Date().toISOString()
      );
    })
  );
  await source.inDb((db) => {
    const store = new AccountStore(db);
    const inbox = store.mailboxIdByRole("inbox");
    for (const record of records) {
      store.deliver(record, { keywords: [], mailboxIds: [inbox] }).unwrap();
    }
  });
  await target.inDb((db) => new AccountStore(db).createMailbox("Moved"));
  const calls = { count: 0 };
  const { client, done } = await openSessionAcross({
    bucket: meterBucket(bindings.MAIL, source.probe),
    calls,
    marker: MARKER,
    personal: { accountId: name, rpc: source.rpc },
    shared: { accountId: teamName, rpc: target.rpc },
  });
  // The first reads fill both Mailboxes' stored state, as any session's would.
  await client.run(
    "a",
    'STATUS "Shared Folders/team@example.org/Moved" (MESSAGES)'
  );
  await client.run("b", "SELECT INBOX");
  const flow = "IMAP session: UID MOVE of 500 into a Shared Account";
  let moved: Work | undefined;
  const before = calls.count;
  table[`${flow}: the target`] = await measure(target.probe, async () => {
    moved = await measure(source.probe, async () => {
      const lines = await client.run(
        "c",
        'UID MOVE 1:500 "Shared Folders/team@example.org/Moved"'
      );
      // Four copyIn calls, as the target's parse allowance pages them (ADR 0047), each move
      // answered with its COPYUID.
      expect(lines).toHaveLength(505);
      expect(lines.at(-1)).toBe("c OK MOVE completed");
    });
  });
  if (moved) {
    table[`${flow}: the source`] = { ...moved, rpcCalls: calls.count - before };
  }
  await client.run("z", "LOGOUT");
  await done;
};

/**
 * FETCH of 50 bodies of about 4 KB from R2 under COMPRESS=DEFLATE (RFC 4978): the Account's work,
 * the RPCs, and the deflated bytes and writes that reach the client, a sync flush after each
 * literal header, each body and the batch's end.
 */
const imapCompressFlow = async () => {
  const name = "perf-imap-compress";
  const imap = await account(name);
  await imap.rpc.applySettings(ctx, settings);
  const records = await Promise.all(
    Array.from({ length: 50 }, async (_, i) => {
      const body = Array.from(
        { length: 60 },
        (_line, n) =>
          `Line ${n} of message ${i}: the quarterly report is attached for review.\r\n`
      ).join("");
      const raw = message(
        `From: a@x\nTo: me@x\nSubject: compressed ${i}\nMessage-ID: <compress${i}@x>`,
        body
      );
      const hash = await sha256Base32(raw);
      await bindings.MAIL.put(`acct/${name}/${hash}`, raw);
      return parseDelivery(
        raw,
        { from: "a@x", to: "me@x" },
        hash,
        new Date().toISOString()
      );
    })
  );
  await imap.inDb((db) => {
    const store = new AccountStore(db);
    const inbox = store.mailboxIdByRole("inbox");
    for (const record of records) {
      store.deliver(record, { keywords: [], mailboxIds: [inbox] }).unwrap();
    }
  });
  const calls = { count: 0 };
  const output: OutputCount = { bytes: 0, writes: 0 };
  const { client, done } = await openSession({
    accountId: name,
    bucket: meterBucket(bindings.MAIL, imap.probe),
    calls,
    marker: MARKER,
    output,
    rpc: imap.rpc,
  });
  await client.run("a", "SELECT INBOX");
  expect(await client.run("b", "COMPRESS DEFLATE")).toEqual([
    "b OK DEFLATE active",
  ]);
  client.compress();
  const flow = "IMAP session: FETCH 50 bodies under COMPRESS";
  const before = { ...output, calls: calls.count };
  const work = await measure(imap.probe, async () => {
    const lines = await client.run("c", "FETCH 1:50 (BODY.PEEK[])");
    expect(lines).toHaveLength(51);
    expect(lines[0]).toContain("Line 59 of message ");
  });
  table[flow] = {
    ...work,
    bytesOut: output.bytes - before.bytes,
    rpcCalls: calls.count - before.calls,
    writesOut: output.writes - before.writes,
  };
  await client.run("z", "LOGOUT");
  await done;
};

/**
 * IMAP SEARCH in a 10k Mailbox (ADR 0048): UNSEEN in SQL, FROM's substring matched in
 * JS over every row, and TEXT from the full-text index.
 */
const imapSearchFlows = async () => {
  const imap = await account("perf-imap-search");
  const inbox = await imap.inDb((db) => {
    seedUpdates(db, 10_000, 10_000);
    resetUpdates(db);
    db.run(
      `UPDATE emails SET fromJson = json_array(json_object('name', 'Sender ' || id,
         'email', 'sender' || id || '@example.com'))`
    );
    db.run(
      "INSERT INTO keywords (emailId, keyword) SELECT id, '$seen' FROM emails WHERE id % 20 = 0"
    );
    db.run(
      `INSERT INTO fts (rowid, subject, "from", "to", cc, bcc, body, attachments)
       SELECT id, '', '', '', '', '', CASE WHEN id % 100 = 0 THEN 'quarterly invoice'
         ELSE 'hello world' END, '' FROM emails`
    );
    const store = new AccountStore(db);
    const id = store.mailboxIdByRole("inbox");
    // A session SELECTs first, which fills the stored state.
    store.mailboxStates([id], { kind: "owner" });
    return id;
  });
  const viewer: ImapViewer = { kind: "user", userId: ctx.userId ?? "" };
  const search = (key: MailboxSearchKey) =>
    imap.inDb(
      (db) =>
        new AccountStore(db)
          .mailboxSearch(inbox, viewer, key, {
            headerValues: searchHeaderValues,
          })
          .unwrap().uids.length
    );
  table["IMAP SEARCH UNSEEN in a 10k Mailbox"] = await measure(
    imap.probe,
    async () =>
      expect(
        await search({
          key: { keyword: "$seen", kind: "keyword" },
          kind: "not",
        })
      ).toBe(9500)
  );
  table["IMAP SEARCH FROM substring in a 10k Mailbox"] = await measure(
    imap.probe,
    async () =>
      expect(
        await search({ field: "from", kind: "contains", value: "SENDER 77" })
      ).toBe(111)
  );
  // A copy kept an EMAILID from another Account (ADR 0040); the statement starts from its index.
  await imap.inDb((db) =>
    db.run(
      "UPDATE emails SET objectEmailId = 'Eperf-other_7', objectThreadId = 'Tperf-other_7' WHERE id = 5000"
    )
  );
  table["IMAP SEARCH EMAILID in a 10k Mailbox"] = await measure(
    imap.probe,
    async () =>
      expect(
        await search({ id: null, kind: "emailId", objectId: "Eperf-other_7" })
      ).toBe(1)
  );
  // A saved result or a fragmented MSN set: 5,000 single-UID ranges, read range by range.
  table["IMAP SEARCH UID of 5,000 ranges in a 10k Mailbox"] = await measure(
    imap.probe,
    async () =>
      expect(
        await search({
          kind: "uid",
          ranges: Array.from({ length: 5000 }, (_, i) => [
            2 * i + 1,
            2 * i + 1,
          ]),
        })
      ).toBe(5000)
  );
  table["IMAP SEARCH TEXT in a 10k Mailbox"] = await measure(
    imap.probe,
    async () =>
      expect(await search({ kind: "text", value: "invoice" })).toBe(100)
  );
  // SORT and THREAD: the same statement, reading what they order by of each match.
  await imap.inDb((db) => db.run(SORTABLE_EMAILS_SQL));
  const fieldsOf = (fields: readonly MessageField[]) =>
    imap.inDb(
      (db) =>
        new AccountStore(db)
          .mailboxSearch(
            inbox,
            viewer,
            { keys: [], kind: "and" },
            { fields, headerValues: searchHeaderValues }
          )
          .unwrap().fields?.length
    );
  table["IMAP SORT (SUBJECT DATE) fields of a 10k Mailbox"] = await measure(
    imap.probe,
    async () =>
      expect(await fieldsOf(["subject", "sentAt", "receivedAt"])).toBe(10_000)
  );
  table["IMAP THREAD REFERENCES fields of a 10k Mailbox"] = await measure(
    imap.probe,
    async () => expect(await fieldsOf(THREAD_FIELDS.REFERENCES)).toBe(10_000)
  );
};

const searchFlows = async () => {
  const search = await account("perf-search");
  const emailIds = await search.inDb((db) => {
    const store = new AccountStore(db);
    const record = parseDelivery(
      message("From: sender@example.org\nSubject: Invoice", "Invoice billing"),
      { from: "sender@example.org", to: "me@example.org" },
      "snippet",
      "2026-10-01T00:00:00.000Z"
    );
    const placement = {
      keywords: [],
      mailboxIds: [store.mailboxIdByRole("inbox")],
    };
    // Eight days apart, past the seven-day subject fallback window, so each Email starts its own
    // Thread. SearchSnippet/get reads no Thread, and 500 deliveries into one growing Thread made
    // this seed take most of the suite's time.
    const first = Date.parse(record.receivedAt);
    return db.transaction(() =>
      Array.from(
        { length: 500 },
        (_, i) =>
          store
            .deliver(
              {
                ...record,
                blobHash: `snippet-${i}`,
                receivedAt: new Date(first + i * 8 * 86_400_000).toISOString(),
              },
              placement
            )
            .unwrap().emailId
      )
    );
  });
  for (const count of [1, 50]) {
    table[`SearchSnippet/get of ${count} of 500 Emails: common prefix`] =
      await measure(search.probe, () =>
        search.jmap([
          [
            "SearchSnippet/get",
            { emailIds: emailIds.slice(-count), filter: { text: "inv" } },
            "0",
          ],
        ])
      );
  }
};

/** An iCalendar local date-time `day` days after 2027-01-01 09:00. */
const localDay = (day: number) =>
  new Date(Date.UTC(2027, 0, 1 + day, 9))
    .toISOString()
    .replaceAll(/[-:]|\.\d+Z$/gu, "");

/**
 * An iMIP REQUEST from org@example.net: a daily series to me@example.org and `attendees - 1`
 * others, with `instances` of its occurrences sent as RECURRENCE-ID VEVENTs of their own title.
 */
const itipRequest = ({
  attendees,
  instances,
  sequence,
  uid,
}: {
  attendees: number;
  instances: number;
  sequence: number;
  uid: string;
}) => {
  const head = (stamp: string) => [
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${stamp}`,
    `SEQUENCE:${sequence}`,
    "DURATION:PT1H",
    "ORGANIZER;CN=Org:mailto:org@example.net",
    "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.org",
    ...Array.from(
      { length: attendees - 1 },
      (_, i) =>
        `ATTENDEE;CN=Guest ${i};PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:guest${i}@example.net`
    ),
  ];
  const stamp = `2026101${sequence}T090000Z`;
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//perf//EN",
    "METHOD:REQUEST",
    ...head(stamp),
    `DTSTART;TZID=Europe/Berlin:${localDay(0)}`,
    "RRULE:FREQ=DAILY;COUNT=600",
    `SUMMARY:Series ${sequence}`,
    "END:VEVENT",
    ...Array.from({ length: instances }, (_, i) => [
      ...head(stamp),
      `RECURRENCE-ID;TZID=Europe/Berlin:${localDay(i + 1)}`,
      `DTSTART;TZID=Europe/Berlin:${localDay(i + 1)}`,
      `SUMMARY:Day ${i + 1} v${sequence}`,
      "END:VEVENT",
    ]).flat(),
    "END:VCALENDAR",
    "",
  ].join("\r\n");
};

const inboundFlows = async () => {
  const inbound = await account("perf-inbound");
  await inbound.rpc.applySettings(ctx, settings);
  await inbound.inDb((db) => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
       INSERT INTO contacts (address, domain, firstSeen, lastSeen, source)
       SELECT 'a@brand' || i || '.com', 'brand' || i || '.com', 1, 1, 'sent' FROM n`
    );
    rekeyAll(db);
    seedSubjectThreads(db, 5000, Date.now(), false);
  });
  const deliver = (name: string, from: string, headers: string) => {
    const record = parseDelivery(
      message(`From: ${from}\n${headers}`),
      { from, to: "me@example.org" },
      `inbound-${name}`,
      new Date().toISOString()
    );
    return measure(inbound.probe, async () => {
      const result = await inbound.rpc.deliver(ctx, record, {
        mailFrom: from,
        rcptTo: "me@example.org",
        retry: false,
      });
      expect(result.outcome).toBe("stored");
    });
  };
  table["deliver from a known sender, 10k contacts"] = await deliver(
    "known",
    "a@brand1.com",
    "To: me@example.org\nSubject: hello"
  );
  table["deliver from an unknown sender, 10k contacts"] = await deliver(
    "unknown",
    "unknown@unrelated.net",
    "To: me@example.org\nSubject: hello"
  );
  await inbound.inDb((db) => {
    const store = new AccountStore(db);
    store
      .createCard({
        addressBookIds: [String(store.listAddressBooks()[0]?.id)],
        card: { emails: { e: { address: "Friend@Cards.example" } } },
      })
      .unwrap();
  });
  table["deliver from an address-book sender, 10k contacts"] = await deliver(
    "card",
    "friend@cards.example",
    "To: me@example.org\nSubject: hello"
  );
  table["deliver with a subject fallback miss, 5k candidate Threads"] =
    await deliver("fallback", "new@x", "To: alias@x\nSubject: status");

  const raw = multipart(1000);
  await bindings.MAIL.put("acct/perf-inbound/parts", raw);
  const delivered = await inbound.rpc.deliver(
    ctx,
    parseDelivery(
      raw,
      { from: "sender@example.net", to: "me@example.org" },
      "parts",
      new Date().toISOString()
    ),
    { mailFrom: "sender@example.net", rcptTo: "me@example.org", retry: false }
  );
  if (delivered.outcome !== "stored") {
    throw new Error("the multipart message was not stored");
  }
  table["Email/get bodyStructure headers of 1,000 parts"] = await measure(
    inbound.probe,
    () =>
      inbound.jmap([
        [
          "Email/get",
          {
            bodyProperties: ["partId", "headers"],
            ids: [delivered.emailId],
            properties: ["bodyStructure"],
          },
          "0",
        ],
      ])
  );
  // What a Push hub asks after a delivery when a subscription wants email push
  // (draft-ietf-jmap-emailpush-03): Bulwark 1.17.1's default filter and properties. A delivery no
  // subscription asks for runs none of it; the deliver flows above are its counts.
  const junk = await inbound.inDb((db) =>
    new AccountStore(db).mailboxIdByRole("junk")
  );
  table[
    "EmailPush for one delivered Email: Bulwark's filter, id and threadId"
  ] = await measure(inbound.probe, async () => {
    const read = await inbound.rpc.emailPush(ctx, {
      emailIds: [delivered.emailId],
      queries: [
        {
          filter: {
            conditions: [
              { notKeyword: "$junk" },
              { inMailboxOtherThan: [junk] },
            ],
            operator: "AND",
          },
          properties: ["id", "threadId"],
        },
      ],
    });
    expect(read.ok && read.emails[0]).toEqual([
      expect.objectContaining({ id: delivered.emailId }),
    ]);
  });

  // A delivered message over the buffered limit: its part headers come from the ranges around
  // its attachment (partHeaderRanges), never from the attachment's 20 MiB.
  const large = attachmentMessage(
    "From: sender@example.net\r\nTo: me@example.org\r\nSubject: large",
    20 * 1024 * 1024
  );
  await bindings.MAIL.put("acct/perf-inbound/large", large);
  const stored = await inbound.rpc.deliver(
    ctx,
    parseDelivery(
      large,
      { from: "sender@example.net", to: "me@example.org" },
      "large",
      new Date().toISOString()
    ),
    { mailFrom: "sender@example.net", rcptTo: "me@example.org", retry: false }
  );
  if (stored.outcome !== "stored") {
    throw new Error("the large message was not stored");
  }
  table["Email/get bodyStructure headers of a delivered 20 MiB message"] =
    await measure(inbound.probe, () =>
      inbound.jmap([
        [
          "Email/get",
          {
            bodyProperties: ["partId", "headers"],
            ids: [stored.emailId],
            properties: ["bodyStructure"],
          },
          "0",
        ],
      ])
    );
  // The known-sender delivery above, carrying an iMIP REQUEST: its `itip` job is one row more.
  const { record: invitation } = inboundRecord(
    message(
      "From: a@brand1.com\nTo: me@example.org\nSubject: Invitation\nContent-Type: text/calendar; method=REQUEST",
      itipRequest({ attendees: 1, instances: 0, sequence: 0, uid: "invite" })
    ),
    { from: "a@brand1.com", to: "me@example.org" },
    "inbound-invitation",
    new Date().toISOString()
  );
  await runInDurableObject(inbound.stub, (_object: Account, state) => {
    // The job is the itip job flows' to count: arm no alarm meanwhile.
    state.storage.setAlarm = () => Promise.resolve();
  });
  table["deliver an invitation from a known sender"] = await measure(
    inbound.probe,
    async () => {
      const result = await inbound.rpc.deliver(ctx, invitation, {
        mailFrom: "a@brand1.com",
        rcptTo: "me@example.org",
        retry: false,
      });
      expect(result.outcome).toBe("stored");
    }
  );
  expect(
    await inbound.inDb((db) =>
      db.exec("SELECT 1 FROM jobs WHERE kind = 'itip'")
    )
  ).toHaveLength(1);
};

/** Bulwark's attachment conditions (lib/sieve/generator.ts): any attachment, and a .pdf one. */
const ATTACHMENT_RULES = [
  'header :mime :anychild :contains "Content-Disposition" "attachment"',
  'header :mime :anychild :matches ["Content-Disposition", "Content-Type"] "*.pdf*"',
];

/**
 * A filter script of the shape Bulwark writes: `count` rules, each an address or subject condition
 * behind the spam guard, flagging and filing into "Filed". Only the last rule matches the message.
 * With `mime`, the last two rules are Bulwark's attachment rules instead, and both match.
 */
const filterScript = (count: number, mime = false) => {
  const rules = Array.from({ length: count }, (_, i) => {
    const subject = i === count - 1 ? "weekly report" : `invoice ${i}`;
    const attachment = mime ? ATTACHMENT_RULES[i - (count - 2)] : undefined;
    const condition =
      attachment ??
      `anyof(header :contains "Subject" "${subject}", address :domain :is "From" "shop${i}.example")`;
    // The first attachment rule files without stopping, so the second one runs too.
    const stop = mime && i === count - 2 ? "" : "\n    stop;";
    return `# Rule: rule ${i}
if allof(${condition}, not spamtest :percent :value "ge" :comparator "i;ascii-numeric" "50") {
    addflag "$label:rule${i}";
    fileinto "Filed";${stop}
}`;
  });
  const requires = [
    "comparator-i;ascii-numeric",
    "fileinto",
    "imap4flags",
    ...(mime ? ["mime"] : []),
    "relational",
    "spamtestplus",
  ];
  return `require [${requires.map((name) => `"${name}"`).join(", ")}];\n\n${rules.join("\n\n")}\n`;
};

/** An Account whose active script is `scriptText`, with the "Filed" Mailbox it files into. */
const filteredAccount = async (name: string, scriptText: string) => {
  const filtered = await account(name);
  await filtered.rpc.applySettings(ctx, settings);
  const compiled = compile(scriptText);
  if (compiled.isErr()) {
    throw new Error(compiled.error.description);
  }
  await filtered.inDb((db) => {
    const store = new AccountStore(db);
    store.createMailbox("Filed", null).unwrap();
    store
      .createSieveScript({
        astJson: serialize(compiled.value),
        blobHash: `${name}-script`,
        blobSize: scriptText.length,
        isActive: true,
        name: "filters",
        scriptText,
      })
      .unwrap();
  });
  return filtered;
};

/** Delivers `raw` through the Account's script, which files it. */
const filteredDelivery = (
  filtered: Awaited<ReturnType<typeof account>>,
  raw: Uint8Array,
  blobHash: string
) => {
  const from = "reports@example.net";
  const record = parseDelivery(
    raw,
    { from, to: "me@example.org" },
    blobHash,
    new Date().toISOString()
  );
  return measure(filtered.probe, async () => {
    const result = await filtered.rpc.deliver(ctx, record, {
      mailFrom: from,
      rcptTo: "me@example.org",
      retry: false,
    });
    expect(result.outcome).toBe("stored");
    expect(result.sieveAction).toBe("fileinto");
  });
};

/**
 * Delivery through an active script: the script read, its 30 rules run, the message filed. With
 * "mime", the part headers are read from R2 before the transaction, around the attachment's body.
 */
const sieveFlows = async () => {
  const plain = await filteredAccount("perf-sieve", filterScript(30));
  table["deliver with a 30-rule Sieve script"] = await filteredDelivery(
    plain,
    message(
      "From: reports@example.net\nTo: me@example.org\nSubject: weekly report"
    ),
    "sieve-plain"
  );

  // A first copy: one lookup of its Message-ID, then its record beside the Email.
  const duplicate = await filteredAccount(
    "perf-sieve-duplicate",
    filterScript(30).replace(
      /^require \[(?<names>[^\]]*)\];/u,
      'require ["duplicate", $<names>];\n\nif duplicate { discard; stop; }'
    )
  );
  table["deliver with a 30-rule Sieve script and a duplicate test"] =
    await filteredDelivery(
      duplicate,
      message(
        "From: reports@example.net\nTo: me@example.org\nSubject: weekly report\nMessage-ID: <weekly@example.net>"
      ),
      "sieve-duplicate"
    );

  // A notification beside the filing: the hourly cap's count and row, and the send job.
  const notify = await filteredAccount(
    "perf-sieve-notify",
    filterScript(30).replace(
      /^require \[(?<names>[^\]]*)\];/u,
      'require ["enotify", $<names>];\n\nnotify :message "New report" "mailto:pager@example.net";'
    )
  );
  // The notification's send job is not this flow's to count: the Account arms no alarm, so none
  // fires within the measurement or is left due after it.
  await runInDurableObject(notify.stub, (_object: Account, state) => {
    state.storage.setAlarm = () => Promise.resolve();
  });
  table["deliver with a 30-rule Sieve script and a notification"] =
    await filteredDelivery(
      notify,
      message(
        "From: reports@example.net\nTo: me@example.org\nSubject: weekly report"
      ),
      "sieve-notify"
    );

  const mime = await filteredAccount("perf-sieve-mime", filterScript(30, true));
  const head = [
    "From: reports@example.net",
    "To: me@example.org",
    "Subject: statement",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain",
    "",
    "the statement is attached",
    "--b",
    'Content-Type: application/pdf; name="statement.pdf"',
    'Content-Disposition: attachment; filename="statement.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    "",
  ].join("\r\n");
  const line = `${"JVBE".repeat(19)}\r\n`;
  const raw = new TextEncoder().encode(
    `${head}${line.repeat(Math.ceil((300 * 1024) / line.length))}--b--\r\n`
  );
  await bindings.MAIL.put("acct/perf-sieve-mime/sievemime", raw);
  table[
    "deliver with a 30-rule Sieve script requiring mime, a 300 KiB attachment"
  ] = await filteredDelivery(mime, raw, "sievemime");
};

/**
 * One pull-import commit (`AccountStore.commitImported`): 50 messages into a folder's Mailbox of a
 * 20k-Email Account, 40 new and 10 that the Account holds already, whose Mailbox is added; then the
 * cleanup check of the group's 50 writes (`retainUnheld`), which runs in the same operation.
 */
const importFlows = async () => {
  const mail = await account("perf-import");
  await seedMailboxAccount(mail.stub, 20_000, "perf-import");
  const known = await mail.inDb((db) =>
    db
      .exec<{ blobHash: string }>(
        "SELECT blobHash FROM emails ORDER BY id LIMIT 10"
      )
      .map((row) => row.blobHash)
  );
  await mail.inDb((db) => {
    // The fixture writes Email rows directly; the counters the store allocates from move past them.
    db.run(
      "UPDATE meta SET value = (SELECT max(id) + 1 FROM emails) WHERE key = 'next_email_id'"
    );
    db.run(
      "UPDATE meta SET value = (SELECT coalesce(max(id), 0) + 1 FROM threads) WHERE key = 'next_thread_id'"
    );
    // As in a real Account, every Email's content has its blob row.
    db.run(
      "INSERT OR IGNORE INTO blobs (hash, size, refcount, deleteAfter) SELECT blobHash, size, 1, NULL FROM emails ORDER BY id LIMIT 10"
    );
    const store = new AccountStore(db);
    const work = store.createMailbox("Imported Work").unwrap();
    store
      .createImport({
        credentialExpiresAt: Date.now() + 86_400_000,
        encryptedPassword: "sealed",
        folderMap: null,
        host: "imap.example.net",
        id: "perf",
        port: 993,
        username: "me@example.net",
      })
      .unwrap();
    store
      .updateImport("perf", {
        progress: [
          {
            done: false,
            duplicates: 0,
            folder: "Work",
            imported: 0,
            junk: false,
            lastUid: 0,
            mailboxId: work,
            skipped: 0,
            total: 50,
            uidValidity: 1,
            view: false,
          },
        ],
        status: "running",
      })
      .unwrap();
  });
  const messages = Array.from({ length: 50 }, (_, index) => ({
    keywords: ["$seen"],
    record: parseDelivery(
      message(
        `From: sender${index}@example.net\nTo: me@example.org\nSubject: imported ${index}\nMessage-ID: <imported-${index}@example.net>`
      ),
      { from: null, to: null },
      known[index] ?? `imported-${index}`,
      new Date().toISOString(),
      { trustAuth: false }
    ),
    uid: index + 1,
  }));
  table["import commit: 50 messages, 10 duplicates, into 20k"] = await measure(
    mail.probe,
    () =>
      mail.inDb((db) => {
        const store = new AccountStore(db);
        const outcome = store.commitImported("perf", 0, messages).unwrap();
        // The cleanup rows of the group's writes, in the same operation as the commit.
        retainUnheld(
          db,
          store,
          messages.map(({ record }) => ({
            hash: record.blobHash,
            size: record.size,
          })),
          Date.now()
        );
        expect(outcome).toMatchObject({
          created: 40,
          duplicates: 10,
          merged: 10,
        });
      })
  );
  // The same folder read again, as by an Import run after a canceled one: the batch's lookup by
  // Message-ID, then the commit of the 40 messages it matched, each checked again, none fetched.
  const held = await mail.inDb((db) =>
    db
      .exec<{
        messageId: string;
        receivedAt: number;
        sentAt: string | null;
        size: number;
        subject: string | null;
      }>(
        "SELECT messageId, receivedAt, sentAt, size, subject FROM emails WHERE messageId LIKE 'imported-%' ORDER BY id"
      )
      .map((row) => ({
        ...row,
        receivedAt: new Date(row.receivedAt).toISOString(),
      }))
  );
  table["import re-run: 40 held messages, looked up and committed, into 20k"] =
    await measure(mail.probe, () =>
      mail.inDb((db) => {
        const store = new AccountStore(db);
        const matched = store.heldImports(held);
        expect(matched.every((id) => id !== null)).toBe(true);
        const outcome = store
          .commitImported(
            "perf",
            0,
            held.map((entry, index) => ({ held: entry, uid: 51 + index }))
          )
          .unwrap();
        expect(outcome).toMatchObject({
          created: 0,
          duplicates: 40,
          handled: 40,
        });
      })
    );
};

/**
 * One Email/import of a 24 MiB Upload, under the 25 MiB import limit: the preparation streams it
 * from its Upload into its hash key in one get and one put, parsing it on the way, and the commit
 * stores the record without reading it again. The request includes planning, the import lease and the cleanup check of the write.
 */
const streamedImportFlow = async () => {
  const large = await account("perf-import-streamed");
  await large.rpc.applySettings(ctx, {
    ...settings,
    maxSizeUpload: 100_000_000,
  });
  const head = `From: sender@example.net\r\nTo: me@example.org\r\nSubject: large\r\nMessage-ID: <large@example.net>\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nthe large one\r\n--b\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
  const raw = new TextEncoder().encode(
    `${head}${`${"JVBE".repeat(19)}\r\n`.repeat(322_600)}--b--\r\n`
  );
  const sha256 = base32(
    new Uint8Array(await crypto.subtle.digest("SHA-256", raw))
  );
  await bindings.MAIL.put("acct/perf-import-streamed/up/large", raw);
  await large.rpc.recordUpload(ctx, {
    blobId: "ularge",
    sha256,
    size: raw.length,
  });
  const inbox = await large.inDb((db) =>
    new AccountStore(db).mailboxIdByRole("inbox")
  );
  table["Email/import: one 24 MiB Upload, streamed"] = await measure(
    large.probe,
    async () => {
      const [[, result] = ["", {}]] = await large.jmap([
        [
          "Email/import",
          {
            emails: { e: { blobId: "ularge", mailboxIds: { [inbox]: true } } },
          },
          "0",
        ],
      ]);
      expect(result.created).toMatchObject({ e: { size: raw.length } });
    }
  );
};

/**
 * Methods over a delivered 20 MiB message, past the buffered limit. Email/copy from another Account
 * DO streams it into the target's key of its hash, parsing it on the way; once the copy is
 * destroyed, Email/import of its `b` blob parses it where it is, with no put, and revives its row;
 * Email/parse of it reads it once, streamed.
 */
const storedFlows = async () => {
  const [from, to] = ["perf-stored-source", "perf-stored-target"];
  const source = await account(from);
  const target = await account(to);
  await source.rpc.applySettings(ctx, settings);
  await target.rpc.applySettings(ctx, settings);
  const raw = attachmentMessage(
    "From: sender@example.net\r\nTo: me@example.org\r\nSubject: large",
    20 * 1024 * 1024
  );
  const hash = base32(
    new Uint8Array(await crypto.subtle.digest("SHA-256", raw))
  );
  await bindings.MAIL.put(`acct/${from}/${hash}`, raw);
  const delivered = await source.rpc.deliver(
    ctx,
    parseDelivery(
      raw,
      { from: "sender@example.net", to: "me@example.org" },
      hash,
      new Date().toISOString()
    ),
    { mailFrom: "sender@example.net", rcptTo: "me@example.org", retry: false }
  );
  if (delivered.outcome !== "stored") {
    throw new Error("the large message was not stored");
  }
  const inbox = await target.inDb((db) =>
    new AccountStore(db).mailboxIdByRole("inbox")
  );
  const copyCtx = {
    ...ctx,
    roles: { [from]: "admin" as const, [to]: "admin" as const },
  };
  /** One call on the target with the source's Role, which must not fail. */
  const call = async (method: string, args: object) => {
    const { methodResponses } = (await target.rpc.jmap(copyCtx, {
      methodCalls: [[method, { accountId: to, ...args }, "0"]],
      using: [...USING, "urn:ietf:params:jmap:blob"],
    })) as { methodResponses: [string, Record<string, unknown>][] };
    const [[name, result] = ["", {}]] = methodResponses;
    expect(name).toBe(method);
    return result;
  };
  let copied = "";
  table["Email/copy: one 20 MiB message, streamed"] = await measure(
    target.probe,
    async () => {
      const result = await call("Email/copy", {
        create: { c: { id: delivered.emailId, mailboxIds: { [inbox]: true } } },
        fromAccountId: from,
      });
      expect(result.created).toMatchObject({ c: { size: raw.length } });
      copied = (result.created as { c: { id: string } }).c.id;
    }
  );
  await target.jmap([["Email/set", { destroy: [copied] }, "0"]]);
  table["Email/import: a stored 20 MiB message, streamed"] = await measure(
    target.probe,
    async () => {
      const result = await call("Email/import", {
        emails: { e: { blobId: `b${hash}`, mailboxIds: { [inbox]: true } } },
      });
      expect(result.created).toMatchObject({ e: { size: raw.length } });
    }
  );
  // One streamed read and the text part's body value in a range; the default properties.
  table["Email/parse: one 20 MiB message, streamed"] = await measure(
    target.probe,
    async () => {
      const result = await call("Email/parse", {
        blobIds: [`b${hash}`],
        fetchTextBodyValues: true,
      });
      expect(result.parsed).toMatchObject({
        [`b${hash}`]: { subject: "large" },
      });
    }
  );
  // R2 to R2 into a new Upload, hashed on the way; no parse.
  table["Blob/copy: one 20 MiB blob, streamed"] = await measure(
    target.probe,
    async () => {
      const result = await call("Blob/copy", {
        blobIds: [`b${hash}`],
        fromAccountId: from,
      });
      expect(Object.keys(result.copied as object)).toEqual([`b${hash}`]);
    }
  );
};

/** A source's grouped FETCH that is never asked for anything. */
// oxlint-disable-next-line require-yield -- the one message streams; no group is fetched
const noBodies = async function* noBodies() {
  // No grouped FETCH.
};

/**
 * One slice of the pull import that streams one 24 MiB message, under the 25 MiB import limit, from
 * a fake `ImportSource`, as imapflow over TCP is not available here: 5 partial FETCHes into an R2
 * multipart upload of a temporary Upload (the create, 5 parts, the completion), then its stream into the message (one
 * get, one put) and the commit, which ends the Upload for the upload expiry job. The slice's own
 * Import bookkeeping is part of it.
 */
const pulledImportFlow = async () => {
  const name = "perf-import-pulled";
  const pulled = await account(name);
  await pulled.rpc.applySettings(ctx, {
    ...settings,
    maxSizeUpload: 100_000_000,
  });
  const head = `From: sender@example.net\r\nTo: me@example.org\r\nSubject: pulled\r\nMessage-ID: <pulled@example.net>\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nthe pulled one\r\n--b\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
  // Just under 24 MiB: four whole chunks and a short fifth.
  const raw = new TextEncoder().encode(
    `${head}${`${"JVBE".repeat(19)}\r\n`.repeat(322_000)}--b--\r\n`
  );
  await pulled.inDb((db) => {
    const store = new AccountStore(db);
    store
      .createImport({
        credentialExpiresAt: Date.now() + 86_400_000,
        encryptedPassword: "sealed",
        folderMap: null,
        host: "imap.example.net",
        id: "perf",
        port: 993,
        username: "me@example.net",
      })
      .unwrap();
    store
      .updateImport("perf", {
        progress: [
          {
            done: false,
            duplicates: 0,
            folder: "INBOX",
            imported: 0,
            junk: false,
            lastUid: 0,
            mailboxId: store.mailboxIdByRole("inbox"),
            skipped: 0,
            total: 1,
            uidValidity: 1,
            view: false,
          },
        ],
        status: "running",
      })
      .unwrap();
  });
  const source: ImportSource = {
    abort: () => null,
    bodies: noBodies,
    chunk: (_uid, start, length) =>
      Promise.resolve(raw.subarray(start, start + length)),
    close: () => Promise.resolve(),
    describe: () =>
      Promise.resolve([
        {
          flags: ["\\Seen"],
          internalDate: "2024-01-01T10:00:00.000Z",
          messageId: "pulled@example.net",
          sentAt: null,
          size: raw.length,
          subject: "pulled",
          uid: 1,
        },
      ]),
    folders: () => Promise.resolve([]),
    open: () => Promise.resolve({ exists: 1, uidNext: 2, uidValidity: 1 }),
    uids: () => Promise.resolve([1]),
  };
  table["pull: one 24 MiB message"] = await measure(pulled.probe, () =>
    runInDurableObject(pulled.stub, async (object: Account, state) => {
      const db = durableObjectDb(state.storage);
      const store = new AccountStore(db);
      // The consumer's turn, its steps run in the Account directly rather than over RPC.
      const steps = directImportAccount(
        localImportAccount(store, "perf", accountImportHooks(db, Date.now()))
      );
      const result = await runImportSlice(
        turnDeps(
          (object as unknown as { env: Env }).env,
          {
            accountId: name,
            generation: 0,
            importId: "perf",
            maxSize: MAX_STREAMED,
          },
          steps,
          () => Promise.resolve(source),
          [Date.now(), "perf-budgets"]
        )
      );
      expect(result).toMatchObject({
        imported: 1,
        outcome: "finished",
        puts: 8,
      });
    })
  );
};

/**
 * Runs one Account alarm with the clock stopped far ahead, so the one-second slice budget never
 * runs out mid-slice and the alarm the slice re-arms (one second after the stopped clock) cannot
 * fire in the background and add a second slice to the count.
 */
const ALARM_CLOCK = Date.parse("2100-01-01T00:00:00Z");
const runAlarm = async (stub: DurableObjectStub<Account>) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(ALARM_CLOCK);
  try {
    await runInDurableObject(stub, (object: Account) => object.alarm());
  } finally {
    clock.mockRestore();
    await runInDurableObject(stub, (_object, state) =>
      state.storage.deleteAlarm()
    );
  }
};

/**
 * One alarm slice of a 50-recipient send, with `queued` jobs of another kind due after it: each
 * accepted recipient's outbound record looks its job up by kind among them.
 */
const sendSlice = async (name: string, queued: number, flow: string) => {
  const send = await account(name);
  await send.rpc.applySettings(ctx, settings);
  await bindings.MAIL.put(
    `acct/${name}/sendmime`,
    message("From: me@example.org\nSubject: sliced")
  );
  const now = Date.now();
  await runInDurableObject(send.stub, (object: Account, state) => {
    const db = durableObjectDb(state.storage);
    // applySettings seeded the periodic jobs again; the stopped clock would make them all due.
    db.run("DELETE FROM jobs");
    for (let i = 0; i < queued; i += 1) {
      enqueue(db, "restore draft", ALARM_CLOCK + 3_600_000);
    }
    enqueue(db, "send", now, {
      blobHash: "sendmime",
      kind: "redirect",
      mailFrom: "me@example.org",
      recipients: Array.from({ length: 50 }, (_, i) => `r${i}@example.net`),
      reserved: true,
      riskScored: true,
    });
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      SEND: {
        send: (mail: EmailMessage) =>
          Promise.resolve({ messageId: `accepted-${mail.to}` }),
      } as unknown as SendEmail,
    };
  });
  table[flow] = await measure(send.probe, () => runAlarm(send.stub));
  expect(
    await send.inDb((db) => db.exec("SELECT 1 FROM jobs WHERE kind = 'send'"))
  ).toEqual([]);
};

/** A Directory whose reservations always fit, answering every other call at once. */
const reserving = {
  get: () =>
    new Proxy(
      {},
      {
        get: (_target, method) => () =>
          Promise.resolve(
            method === "reserveSends"
              ? { day: "2100-01-01", ok: true }
              : undefined
          ),
      }
    ),
  idFromName: () => ({}),
} as unknown as DurableObjectNamespace;

/**
 * The alarm slice that sends a Submission to 50 recipients: its release checks and the sends, and
 * for a held one the budgets and reservation it takes at release. `name` is the Account.
 */
const submissionSend = async (name: string, flow: string, hold: boolean) => {
  const held = await account(name);
  // A burst under 50 would make the release wait, or refuse an unheld create.
  await held.rpc.applySettings(ctx, { ...settings, burstPerMinute: 100 });
  const draft = message(
    "From: me@example.org\nTo: r0@example.net\nSubject: held"
  );
  await bindings.MAIL.put(`acct/${name}/heldmime`, draft);
  const recipients = Array.from({ length: 50 }, (_, i) => `r${i}@example.net`);
  await runInDurableObject(held.stub, (object: Account, state) => {
    const db = durableObjectDb(state.storage);
    db.run("DELETE FROM jobs");
    const store = new AccountStore(db);
    const delivered = store
      .deliver(
        parseDelivery(
          draft,
          { from: "me@example.org", to: "me@example.org" },
          "heldmime",
          new Date().toISOString()
        ),
        { keywords: ["$draft"], mailboxIds: [store.mailboxIdByRole("drafts")] }
      )
      .unwrap();
    store
      .createSubmission({
        emailId: delivered.emailId,
        envelope: {
          mailFrom: {
            email: "me@example.org",
            parameters: hold ? { HOLDFOR: "60" } : null,
          },
          rcptTo: recipients.map((email) => ({ email, parameters: null })),
        },
        holdUntil: hold ? ALARM_CLOCK - 1000 : null,
        identityId: store.createIdentity({ email: "me@example.org" }).unwrap(),
        mimeHash: "heldmime",
        mimeSize: draft.byteLength,
        origin: "jmap",
        recipients,
        threadId: delivered.threadId,
        undoWindowSeconds: 0,
      })
      .unwrap();
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      DIRECTORY: reserving,
      SEND: {
        send: (mail: EmailMessage) =>
          Promise.resolve({ messageId: `accepted-${mail.to}` }),
      } as unknown as SendEmail,
    };
  });
  table[flow] = await measure(held.probe, () => runAlarm(held.stub));
  expect(
    await held.inDb((db) =>
      db.exec("SELECT reserved, finalized, failed FROM submissions")
    )
  ).toEqual([{ failed: 0, finalized: 1, reserved: 1 }]);
};

/**
 * EmailSubmission/set creating a send held for an hour to 50 recipients: the draft read and
 * assembled with its release Date, the held quota and cap checked, and no reservation taken.
 */
const heldCreate = async () => {
  const name = "perf-held-create";
  const held = await account(name);
  // A burst under 50 refuses the send at create, held or not: it could never fit.
  await held.rpc.applySettings(ctx, { ...settings, burstPerMinute: 100 });
  const draft = message(
    "From: me@example.org\nTo: r0@example.net\nSubject: held\nDate: Mon, 28 Sep 2026 08:00:00 +0000"
  );
  await bindings.MAIL.put(`acct/${name}/heldmime`, draft);
  const { emailId, identityId } = await held.inDb((db) => {
    const store = new AccountStore(db);
    const delivered = store
      .deliver(
        parseDelivery(
          draft,
          { from: "me@example.org", to: "me@example.org" },
          "heldmime",
          new Date().toISOString()
        ),
        { keywords: ["$draft"], mailboxIds: [store.mailboxIdByRole("drafts")] }
      )
      .unwrap();
    return {
      emailId: delivered.emailId,
      identityId: store.createIdentity({ email: "me@example.org" }).unwrap(),
    };
  });
  const rcptTo = Array.from({ length: 50 }, (_, i) => ({
    email: `r${i}@example.net`,
    parameters: null,
  }));
  table["EmailSubmission/set create held: 50 recipients"] = await measure(
    held.probe,
    async () => {
      const { methodResponses } = (await held.rpc.jmap(ctx, {
        methodCalls: [
          [
            "EmailSubmission/set",
            {
              accountId: name,
              create: {
                s: {
                  emailId,
                  envelope: {
                    mailFrom: {
                      email: "me@example.org",
                      parameters: { HOLDFOR: "3600" },
                    },
                    rcptTo,
                  },
                  identityId,
                },
              },
            },
            "0",
          ],
        ],
        using: [...USING, "urn:ietf:params:jmap:submission"],
      })) as { methodResponses: [string, Record<string, unknown>][] };
      expect(methodResponses[0]?.[1].created).toMatchObject({
        s: { undoStatus: "pending" },
      });
    }
  );
};

/**
 * The `smtp dsn` job of an SMTP Submission whose `count` recipients all failed: the Submission and
 * the stored header read, one DSN for them all put in R2 and delivered to the Inbox, and their
 * actions recorded reported, in one alarm slice. `name` is the Account.
 */
const smtpDsnFlow = async (name: string, count: number) => {
  const dsn = await account(name);
  await dsn.rpc.applySettings(ctx, { ...settings, burstPerMinute: 100 });
  await bindings.MAIL.put(
    `acct/${name}/dsnmime`,
    message("From: me@example.org\nTo: r0@example.net\nSubject: sent")
  );
  const recipients = Array.from(
    { length: count },
    (_, i) => `r${i}@example.net`
  );
  await dsn.inDb((db) => {
    const store = new AccountStore(db);
    const identityId = store
      .createIdentity({ email: "me@example.org" })
      .unwrap();
    const { id } = store
      .createSubmission({
        emailId: null,
        envelope: {
          mailFrom: { email: "me@example.org", parameters: null },
          rcptTo: recipients.map((email) => ({ email, parameters: null })),
        },
        holdUntil: null,
        identityId,
        mimeHash: "dsnmime",
        mimeSize: 100,
        origin: "smtp",
        recipients,
        threadId: null,
        undoWindowSeconds: 0,
      })
      .unwrap();
    db.run("DELETE FROM jobs");
    store
      .updateSubmission(id, {
        deliveryStatus: Object.fromEntries(
          recipients.map((recipient) => [
            recipient,
            {
              delivered: "no",
              displayed: "unknown",
              smtpReply:
                "550 5.7.1 Recipient suppressed (E_RECIPIENT_SUPPRESSED)",
            },
          ])
        ),
      })
      .unwrap();
  });
  table[`smtp dsn job: ${count} failed recipient${count === 1 ? "" : "s"}`] =
    await measure(dsn.probe, () => runAlarm(dsn.stub));
  expect(
    await dsn.inDb((db) => db.exec("SELECT count(*) AS n FROM emails"))
  ).toEqual([{ n: 1 }]);
};

/**
 * SMTP: a preflight (the Identities, suspension and the budgets' room); a submit to 3 recipients,
 * which re-checks the Identity and its Domain, reserves on the Directory and commits the Submission
 * and its send job (the session's single R2 put is not the Account's); the same submit again,
 * answered by its submitKey before any reservation; an update of its deliveryStatus with no DSN due
 * and one that queues the `smtp dsn` job; and the daily prune destroying 500 finalized
 * SMTP Submissions past their 7 days, each with its reservation released through it, so the
 * `release reservation` jobs (100 queued for other sends) are searched for theirs.
 */
const smtpFlows = async () => {
  const name = "perf-smtp";
  const smtp = await account(name);
  await smtp.rpc.applySettings(ctx, settings);
  const identityId = await smtp.inDb((db) =>
    new AccountStore(db).createIdentity({ email: "me@example.org" }).unwrap()
  );
  await runInDurableObject(smtp.stub, (object: Account, state) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = { ...wrapped.env, DIRECTORY: reserving };
    // The Submission's send job is the send flows' to count: arm no alarm for it.
    state.storage.setAlarm = () => Promise.resolve();
  });
  table["smtp preflight"] = await measure(smtp.probe, async () => {
    expect(
      await smtp.rpc.smtp(ctx, {
        contract: SMTP_CONTRACT,
        mailFrom: "me@example.org",
        op: "preflight",
      })
    ).toMatchObject({ remaining: 20 });
  });
  const submit: SmtpOp = {
    contract: SMTP_CONTRACT,
    envelopeFrom: "me@example.org",
    identityId,
    mailFrom: "me@example.org",
    mailParameters: null,
    messageId: "client@example.org",
    mimeHash: "smtpmime",
    op: "submit",
    rcptTo: ["a", "b", "c"].map((local) => ({
      email: `${local}@example.net`,
      parameters: { NOTIFY: "FAILURE" },
    })),
    size: 102_400,
    submitKey: "perf-key",
  };
  table["smtp submit: 3 recipients"] = await measure(smtp.probe, async () => {
    expect(await smtp.rpc.smtp(ctx, submit)).toEqual({
      duplicate: false,
      submissionId: "1",
    });
  });
  table["smtp submit: answered by its submitKey"] = await measure(
    smtp.probe,
    async () => {
      expect(await smtp.rpc.smtp(ctx, submit)).toEqual({
        duplicate: true,
        submissionId: "1",
      });
    }
  );
  const accepted = {
    delivered: "queued",
    displayed: "unknown",
    smtpReply: "250 2.0.0 Accepted for delivery",
  };
  table["smtp updateSubmission: no DSN due"] = await measure(smtp.probe, () =>
    smtp.inDb((db) =>
      new AccountStore(db)
        .updateSubmission("1", {
          deliveryStatus: { "a@example.net": accepted },
          providerIds: { "a@example.net": "<p-a>" },
        })
        .unwrap()
    )
  );
  table["smtp updateSubmission: a DSN to queue"] = await measure(
    smtp.probe,
    () =>
      smtp.inDb((db) =>
        new AccountStore(db)
          .updateSubmission("1", {
            deliveryStatus: {
              "a@example.net": accepted,
              "b@example.net": {
                delivered: "no",
                displayed: "unknown",
                smtpReply: "550 5.7.1 Recipient suppressed",
              },
            },
          })
          .unwrap()
      )
  );
  expect(
    await smtp.inDb((db) =>
      db.exec("SELECT count(*) AS n FROM jobs WHERE kind = 'smtp dsn'")
    )
  ).toEqual([{ n: 1 }]);
  // A Shared Account's send (ADR 0068): its MIME read back and parsed, and filed in Sent.
  const team = await blobAccess(bindings.MAIL, name).storeMessage(
    message(
      "From: Me <me@example.org>\nTo: a@example.net\nSubject: team\nDate: Mon, 26 Oct 2026 09:00:00 +0000\nMessage-ID: <perf-team@example.org>",
      "hello\r\n"
    )
  );
  table["smtp submit: a Shared Account's, its Sent copy filed"] = await measure(
    smtp.probe,
    async () => {
      expect(
        await smtp.rpc.smtp(
          { ...ctx, sharedAccount: true },
          {
            ...submit,
            messageId: "perf-team@example.org",
            mimeHash: team.hash,
            size: team.size,
            submitKey: "perf-team-key",
          }
        )
      ).toEqual({ duplicate: false, submissionId: "2" });
    }
  );
  expect(
    await smtp.inDb((db) => db.exec("SELECT count(*) AS n FROM emails"))
  ).toEqual([{ n: 1 }]);
  await smtpDsnFlow("perf-smtp-dsn-1", 1);
  await smtpDsnFlow("perf-smtp-dsn-50", 50);

  const prune = await account("perf-smtp-prune");
  await prune.inDb((db) => {
    const store = new AccountStore(db);
    const identity = store.createIdentity({ email: "me@example.org" }).unwrap();
    db.run("DELETE FROM jobs");
    for (let i = 0; i < 500; i += 1) {
      db.run(
        `INSERT INTO submission_blobs (hash, size, refcount, deleteAfter) VALUES (?, 1000, 1, NULL)`,
        `prune-${i}`
      );
      db.run(
        `INSERT INTO submissions (origin, identityId, envelopeJson, recipientsJson, sendAt, createdAt,
           undoStatus, deliveryStatusJson, providerIdsJson, mimeHash, finalized, started,
           createdChange, updatedChange, settledAt, reservationReleased)
         VALUES ('smtp', ?, '{}', '["a@example.net"]', 1, 1, 'final', '{}', '{}', ?, 1, 1, 0, 0, ?, 1)`,
        Number(identity),
        `prune-${i}`,
        1000 + i
      );
    }
    for (let i = 0; i < 100; i += 1) {
      enqueue(db, "release reservation", ALARM_CLOCK + 3_600_000, {
        count: 1,
        domain: "example.org",
        submissionId: String(10_000 + i),
      });
    }
    enqueue(db, "submission prune", Date.now());
  });
  table["submission prune: 500 SMTP Submissions"] = await measure(
    prune.probe,
    () => runAlarm(prune.stub)
  );
  expect(
    await prune.inDb((db) => db.exec("SELECT count(*) AS n FROM submissions"))
  ).toEqual([{ n: 0 }]);
};

/**
 * An SMTP session sending one message to 3 recipients (ADR 0036): MAIL's preflight, the end of
 * DATA's header check, assembly and R2 put, and the submit; then the same message again, answered
 * by its submitKey. `rpcCalls` counts the `smtp()` calls, R2 the session's put.
 */
const smtpSessionFlows = async () => {
  const name = "perf-smtp-session";
  const smtp = await account(name);
  await smtp.rpc.applySettings(ctx, settings);
  await smtp.inDb((db) =>
    new AccountStore(db).createIdentity({ email: "me@example.org" }).unwrap()
  );
  await runInDurableObject(smtp.stub, (object: Account, state) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = { ...wrapped.env, DIRECTORY: reserving };
    // The Submission's send job is the send flows' to count: arm no alarm for it.
    state.storage.setAlarm = () => Promise.resolve();
  });
  const calls = { count: 0 };
  const { client, done } = await openSmtpSession({
    accountId: name,
    bucket: meterBucket(bindings.MAIL, smtp.probe),
    calls,
    marker: MARKER,
    rpc: smtp.rpc,
  });
  const text = message(
    "From: Me <me@example.org>\nTo: a@example.net\nSubject: perf\nDate: Mon, 26 Oct 2026 09:00:00 +0000\nMessage-ID: <perf-smtp@example.org>",
    "hello\r\n"
  );
  const send = async () => {
    client.write(
      "MAIL FROM:<me@example.org>\r\nRCPT TO:<a@example.net>\r\nRCPT TO:<b@example.net>\r\nRCPT TO:<c@example.net>\r\nDATA\r\n"
    );
    for (let n = 0; n < 5; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one reply per pipelined command
      await client.reply();
    }
    client.write(
      new Uint8Array([...text, ...new TextEncoder().encode(".\r\n")])
    );
    return client.reply();
  };
  const session = async (flow: string, run: () => Promise<unknown>) => {
    const before = calls.count;
    const work = await measure(smtp.probe, run);
    table[flow] = { ...work, rpcCalls: calls.count - before };
  };
  let first: string | null = null;
  await session("SMTP session: a message to 3 recipients", async () => {
    first = await send();
    expect(first).toBe("250 2.0.0 Ok: queued as 1");
  });
  await session(
    "SMTP session: the same message again, a duplicate",
    async () => {
      expect(await send()).toBe(first);
    }
  );
  await client.send("QUIT");
  await done;
};

/**
 * HTTP submission (`POST /submit`) of the SMTP session's message to 3 recipients, its envelope
 * from the header: MAIL's preflight, the header read for the envelope and again by the end of
 * DATA's check, assembly and R2 put, and the submit. `rpcCalls` counts the `smtp()` calls.
 */
const httpSubmitFlows = async () => {
  const name = "perf-http-submit";
  const smtp = await account(name);
  await smtp.rpc.applySettings(ctx, settings);
  await smtp.inDb((db) =>
    new AccountStore(db).createIdentity({ email: "me@example.org" }).unwrap()
  );
  await runInDurableObject(smtp.stub, (object: Account, state) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = { ...wrapped.env, DIRECTORY: reserving };
    // The Submission's send job is the send flows' to count: arm no alarm for it.
    state.storage.setAlarm = () => Promise.resolve();
  });
  const calls = { count: 0 };
  const caller = perfCaller(name);
  const text = message(
    "From: Me <me@example.org>\nTo: a@example.net, b@example.net\nCc: c@example.net\nSubject: perf\nDate: Mon, 26 Oct 2026 09:00:00 +0000\nMessage-ID: <perf-http@example.org>",
    "hello\r\n"
  );
  const work = await measure(smtp.probe, async () => {
    const response = await submitMessage(
      new Request("https://mail.example.org/submit", {
        body: text,
        headers: { "content-type": "message/rfc822" },
        method: "POST",
      }),
      caller,
      {
        account: () => ({
          smtp: (context, op) => {
            calls.count += 1;
            return smtp.rpc.smtp(context, op);
          },
        }),
        bucket: meterBucket(bindings.MAIL, smtp.probe),
        context: (accountId) => ({
          ...accountContext(
            { marker: MARKER, requestId: "perf", role: null, userId: "user" },
            caller,
            accountId
          ),
          via: "httpSubmit",
        }),
        memoryBudget: SMTP_DATA_BYTES,
        requestId: "perf",
        resolve: () => Promise.resolve(name),
        sandbox: () => Promise.resolve(null),
      }
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ id: "1" });
  });
  table["HTTP submit: a message to 3 recipients"] = {
    ...work,
    rpcCalls: calls.count,
  };
};

const MDN_USING = [...USING, "urn:ietf:params:jmap:mdn"];

/** An MDN for `<orig@example.net>`, as a mail client sends one. */
const mdnReport = (n: number) =>
  message(
    `From: joe${n}@example.net\nTo: me@example.org\nSubject: Read: hello\nContent-Type: multipart/report; report-type=disposition-notification; boundary=b`,
    "--b\r\nContent-Type: text/plain\r\n\r\nDisplayed.\r\n--b\r\nContent-Type: message/disposition-notification\r\n\r\nReporting-UA: mua.example; Foomail 97.1\r\nFinal-Recipient: rfc822;joe@example.net\r\nOriginal-Message-ID: <orig@example.net>\r\nDisposition: manual-action/MDN-sent-manually; displayed\r\n--b--\r\n"
  );

/**
 * MDN/send of one read receipt: the Email and its header block read, the store's checks, one
 * Directory reservation, then the `$mdnsent` update, the `send_log` row, the `mdn_sent` record and
 * the send job in one transaction. MDN/parse of 50 stored reports, each sized and read from its
 * start, its Original-Message-ID looked up.
 */
const mdnFlows = async () => {
  const name = "perf-mdn";
  const mdn = await account(name);
  await mdn.rpc.applySettings(ctx, settings);
  await runInDurableObject(mdn.stub, (object: Account, state) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = { ...wrapped.env, DIRECTORY: reserving };
    // The receipt's send job is the send flows' to count. Operations still look for the next job,
    // but arm no alarm, so none fires within a measurement or is left due after it.
    state.storage.setAlarm = () => Promise.resolve();
  });
  const original = message(
    "From: joe@example.net\nTo: me@example.org\nSubject: hello\nMessage-ID: <orig@example.net>\nDisposition-Notification-To: Joe <joe@example.net>"
  );
  const hashes = Array.from({ length: 50 }, (_, i) => `mdnreport${i}`);
  await Promise.all(
    hashes.map((hash, i) =>
      bindings.MAIL.put(`acct/${name}/${hash}`, mdnReport(i))
    )
  );
  const { emailId, identityId } = await mdn.inDb((db) => {
    const store = new AccountStore(db);
    const delivered = store
      .deliver(
        parseDelivery(
          original,
          { from: "joe@example.net", to: "me@example.org" },
          "mdnoriginal",
          new Date().toISOString()
        ),
        { keywords: [], mailboxIds: [store.mailboxIdByRole("inbox")] }
      )
      .unwrap();
    return {
      emailId: delivered.emailId,
      identityId: store.createIdentity({ email: "me@example.org" }).unwrap(),
    };
  });
  const call = async (method: string, args: object) => {
    const { methodResponses } = (await mdn.rpc.jmap(ctx, {
      methodCalls: [[method, { accountId: name, ...args }, "0"]],
      using: MDN_USING,
    })) as { methodResponses: [string, Record<string, unknown>][] };
    return methodResponses[0]?.[1] ?? {};
  };
  table["MDN/send: one receipt"] = await measure(mdn.probe, async () => {
    const sent = await call("MDN/send", {
      identityId,
      onSuccessUpdateEmail: { "#r": { "keywords/$mdnsent": true } },
      send: {
        r: {
          disposition: {
            actionMode: "manual-action",
            sendingMode: "mdn-sent-manually",
            type: "displayed",
          },
          forEmailId: emailId,
        },
      },
    });
    expect(sent.notSent).toBeNull();
  });
  // Every operation reads the jobs for the next one, so MDN/parse runs with the receipt's gone.
  await mdn.inDb((db) => db.run("DELETE FROM jobs"));
  table["MDN/parse: 50 reports"] = await measure(mdn.probe, async () => {
    const parsed = await call("MDN/parse", {
      blobIds: hashes.map((hash) => `b${hash}`),
    });
    expect(Object.keys(parsed.parsed ?? {})).toHaveLength(50);
    expect(
      (parsed.parsed as Record<string, { forEmailId: string }>)["bmdnreport0"]
        ?.forEmailId
    ).toBe(emailId);
  });
};

type Call = (method: string, args: object) => Promise<Record<string, unknown>>;

/**
 * /changes and /queryChanges of a type after 0, 1 and 50 of its objects changed through /set, as
 * the Email/queryChanges flows count them. `change` makes the /set arguments of a round's changes,
 * from object `first` on.
 */
const changesFlows = async (
  type: "CalendarEvent" | "ContactCard",
  probe: Awaited<ReturnType<typeof account>>["probe"],
  ok: Call,
  {
    change,
    first,
    query,
  }: { change: (ids: string[]) => object; first: number; query: object }
) => {
  for (const [changed, from] of [
    [0, first],
    [1, first],
    [50, first + 1],
  ] as const) {
    const { state } = await ok(`${type}/get`, { ids: [] });
    const { queryState } = await ok(`${type}/query`, { ...query, limit: 1 });
    if (changed > 0) {
      const ids = Array.from({ length: changed }, (_, i) => String(from + i));
      const set = await ok(`${type}/set`, change(ids));
      expect(Object.keys(set.updated as object)).toHaveLength(changed);
    }
    table[`${type}/changes with ${changed} changes`] = await measure(
      probe,
      async () => {
        const changes = await ok(`${type}/changes`, { sinceState: state });
        expect(changes.updated).toHaveLength(changed);
      }
    );
    table[`${type}/queryChanges with ${changed} changes`] = await measure(
      probe,
      async () => {
        const changes = await ok(`${type}/queryChanges`, {
          ...query,
          sinceQueryState: queryState,
        });
        expect(changes.added).toHaveLength(changed);
      }
    );
  }
};

/** A caller with a Role in each of `accounts`, as a copy between them needs. */
const callerOf = (...accounts: string[]) => ({
  ...ctx,
  roles: Object.fromEntries(
    accounts.map((accountId) => [accountId, "admin" as const])
  ),
});

/** A /copy of `create` from `from` into a new Account, counted on both Account objects. */
const copyFlow = async (
  flow: string,
  [method, using]: [string, string[]],
  from: { name: string; probe: Awaited<ReturnType<typeof account>>["probe"] },
  create: Record<string, object>
) => {
  const to = `${from.name}-copy`;
  const target = await account(to);
  const caller = callerOf(from.name, to);
  let source: Work | undefined;
  table[`${flow}: the target`] = await measure(target.probe, async () => {
    source = await measure(from.probe, async () => {
      const { methodResponses } = (await target.rpc.jmap(caller, {
        methodCalls: [
          [method, { accountId: to, create, fromAccountId: from.name }, "0"],
        ],
        using,
      })) as { methodResponses: [string, Record<string, unknown>][] };
      const [[name, result] = ["", {}]] = methodResponses;
      expect(name).toBe(method);
      expect(result.notCreated ?? null).toBeNull();
      expect(Object.keys(result.created as object)).toEqual(
        Object.keys(create)
      );
    });
  });
  if (source) {
    table[`${flow}: the source`] = source;
  }
};

const CONTACTS_USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:contacts",
];
const SURNAMES = ["Smith", "Jones", "Brown", "Garcia", "Müller", "Rossi"];

/**
 * A seeding store's clock, stopped on a whole second before the flow's own writes. A card's
 * `created` and `updated` drop trailing zero milliseconds (`utcDateTimeOf`), so a seed at the running
 * clock varied their length from run to run; and an event patched in its seed's second names no
 * `updated` in its notification's patch, one patched in a later second does.
 */
const seedClock = () => {
  const at = (Math.floor(Date.now() / 1000) - 1) * 1000;
  return () => at;
};

/** A card as Bulwark 1.16.0 writes one: no @type or version, a uid, name, email, phone, org. */
const seededCard = (i: number) => ({
  emails: {
    e1: { address: `person${i}@example.com`, contexts: { work: true } },
  },
  name: {
    components: [
      { kind: "given", value: `Given${i}` },
      { kind: "surname", value: SURNAMES[i % SURNAMES.length] },
    ],
    full: `Given${i} ${SURNAMES[i % SURNAMES.length]}`,
    isOrdered: true,
  },
  notes: { n1: { note: `Met at event ${i % 97}` } },
  organizations: { o1: { name: `Company ${i % 50}` } },
  phones: { p1: { number: `+1-555-${String(i).padStart(4, "0")}` } },
  uid: `urn:uuid:00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
});

/** The sharee of the contacts flows (ADR 0031): a User who reaches the Account by shares alone. */
const SHAREE = {
  ...ctx,
  access: "shares" as const,
  principalId: "perf-sharee",
  role: null,
  userId: "perf-sharee-user",
};

/**
 * Object shares (ADR 0031): the owner's one-sharee `shareWith` write as Bulwark sends it, and a
 * sharee of the book of 5k cards reading it. A sharee's query keeps to the books shared with them;
 * the owner's flows above read no shares table.
 */
const shareeFlows = async (
  name: string,
  contacts: Awaited<ReturnType<typeof account>>,
  book: string
) => {
  const as = async (
    caller: InternalContext,
    using: string[],
    method: string,
    args: object
  ) => {
    const { methodResponses } = (await contacts.rpc.jmap(caller, {
      methodCalls: [[method, { accountId: name, ...args }, "0"]],
      using,
    })) as { methodResponses: [string, Record<string, unknown>][] };
    const [responseName, result] = methodResponses[0] ?? [];
    expect(responseName).toBe(method);
    return result ?? {};
  };
  // The jobs a share queues are the Account's alarm's to count: arm no alarm meanwhile.
  await runInDurableObject(contacts.stub, (_object, state) => {
    state.storage.setAlarm = () => Promise.resolve();
  });
  table["AddressBook/set shareWith: one sharee"] = await measure(
    contacts.probe,
    async () => {
      const set = await as(
        {
          ...owner,
          principalId: name,
          shareTargets: { "perf-sharee": { userId: "perf-sharee-user" } },
        },
        CONTACTS_USING,
        "AddressBook/set",
        {
          update: {
            [book]: {
              "shareWith/perf-sharee": {
                mayDelete: false,
                mayRead: true,
                mayShare: false,
                mayWrite: true,
              },
            },
          },
        }
      );
      expect(Object.keys(set.updated as object)).toEqual([book]);
    }
  );
  await contacts.inDb((db) => db.run("DELETE FROM jobs"));
  table["ContactCard/query by surname as a sharee of one book, 5k cards"] =
    await measure(contacts.probe, async () => {
      const found = await as(SHAREE, CONTACTS_USING, "ContactCard/query", {
        limit: 50,
        sort: [{ property: "name/surname" }],
      });
      expect(found.ids).toHaveLength(50);
    });
  const { state } = await as(SHAREE, CONTACTS_USING, "ContactCard/get", {
    ids: [],
  });
  await as(owner, CONTACTS_USING, "ContactCard/set", {
    update: Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [
        String(4101 + i),
        { "name/full": "Shared change" },
      ])
    ),
  });
  table["ContactCard/changes as a sharee with 50 changes"] = await measure(
    contacts.probe,
    async () => {
      const changes = await as(SHAREE, CONTACTS_USING, "ContactCard/changes", {
        sinceState: state,
      });
      expect(changes.updated).toHaveLength(50);
    }
  );
};

/**
 * ShareNotification/query and /get of 100 (RFC 9670 §5), as Bulwark fetches them on its mail
 * primary Account, the caller's own.
 */
const shareNotificationFlow = async () => {
  const name = "perf-notices";
  const notices = await account(name);
  await notices.inDb((db) => {
    const store = new AccountStore(db);
    for (let i = 0; i < 100; i += 1) {
      store.addShareNotification({
        changedBy: { email: "a@example.com", name: "A", principalId: "p-a" },
        created: 1_700_000_000_000 + i,
        id: `notice-${i}`,
        name: "Contacts",
        newRights: {
          mayDelete: false,
          mayRead: true,
          mayShare: false,
          mayWrite: false,
        },
        objectAccountId: "perf-other",
        objectId: "1",
        objectType: "AddressBook",
        oldRights: null,
      });
    }
  });
  table["ShareNotification/query of 100"] = await measure(
    notices.probe,
    async () => {
      const { methodResponses } = (await notices.rpc.jmap(owner, {
        methodCalls: [
          [
            "ShareNotification/query",
            {
              accountId: name,
              // Bulwark asks with no limit, so 50 a page (Q3); all 100 here.
              limit: 100,
              sort: [{ isAscending: true, property: "created" }],
            },
            "0",
          ],
          [
            "ShareNotification/get",
            {
              "#ids": {
                name: "ShareNotification/query",
                path: "/ids",
                resultOf: "0",
              },
              accountId: name,
            },
            "1",
          ],
        ],
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:principals"],
      })) as { methodResponses: [string, Record<string, unknown>][] };
      expect(methodResponses[1]?.[1].list).toHaveLength(100);
    }
  );
};

/**
 * CardDAV's reads of a 5k book (ADR 0061), through `Account.dav`: a sync since the position before
 * the last 1,000 cards were made, one full page, and a multiget of 100 cards named by their ids, as
 * the cards JMAP made are; then the route's PROPFIND Depth 1 of the whole book, five pages of
 * members. Only the Account's work is counted; the route's XML and vCard writing is not.
 */
const davFlows = async (
  contacts: Awaited<ReturnType<typeof account>>,
  book: string,
  now: () => number
) => {
  const since = await contacts.inDb((db) => {
    const store = new AccountStore(db, { now });
    const [row] = db.exec<{ change: number }>(
      "SELECT updatedChange AS change FROM cards WHERE id = 4000"
    );
    return {
      cardId: null,
      changeId: row?.change ?? 0,
      epoch: store.cardSyncMark().epoch,
    };
  });
  table["dav: sync-collection of 1,000 cards, 5k in the book"] = await measure(
    contacts.probe,
    async () => {
      const synced = (await contacts.rpc.dav(owner, {
        bookId: book,
        contract: DAV_CONTRACT,
        op: "sync",
        since,
      })) as Extract<DavSync, { changed: unknown }>;
      expect(synced.changed).toHaveLength(1000);
      expect(synced.truncated).toBe(false);
    }
  );
  table["dav: multiget of 100 cards, 5k in the book"] = await measure(
    contacts.probe,
    async () => {
      const got = (await contacts.rpc.dav(owner, {
        bookId: book,
        contract: DAV_CONTRACT,
        names: Array.from({ length: 100 }, (_, i) => `${1001 + i}.vcf`),
        op: "multiget",
      })) as DavMultiget;
      expect(got.cards).toHaveLength(100);
    }
  );
  // The CardDAV route itself on the same book; the meter counts the Account's work beneath it.
  const call = async (op: DavRequest) =>
    (await contacts.rpc.dav(owner, {
      ...op,
      contract: DAV_CONTRACT,
    })) as Exclude<DavResult, { stale: true }>;
  const route = (method: string, path: string, init: RequestInit = {}) =>
    serveDav(
      new Request(`https://mail.example.com${path}`, { method, ...init }),
      { accountId: "perf-contacts", displayName: "Perf", readOnly: false },
      call,
      DAV_PAGE
    );
  const bookPath = `/dav/perf-contacts/addressbooks/${book}/`;
  table["CardDAV: PROPFIND Depth 1 of a 5k-card book"] = await measure(
    contacts.probe,
    async () => {
      const response = await route("PROPFIND", bookPath, {
        body: '<A:propfind xmlns:A="DAV:" xmlns:C="http://calendarserver.org/ns/"><A:prop><A:getetag/><A:resourcetype/><C:getctag/></A:prop></A:propfind>',
        headers: { depth: "1" },
      });
      expect(response.status).toBe(207);
      const body = await response.text();
      expect(body.split("<D:response>")).toHaveLength(5002);
    }
  );
  return { bookPath, route };
};

/** CardDAV's PUT of a new card, last before the book is destroyed so no other flow sees the card. */
const davPutFlow = async (
  contacts: Awaited<ReturnType<typeof account>>,
  { bookPath, route }: Awaited<ReturnType<typeof davFlows>>
) => {
  table["CardDAV: PUT of one card"] = await measure(
    contacts.probe,
    async () => {
      const response = await route("PUT", `${bookPath}perf-new.vcf`, {
        body: "BEGIN:VCARD\r\nVERSION:3.0\r\nN:Perf;Ada;;;\r\nFN:Ada Perf\r\nEMAIL;type=INTERNET:ada@example.org\r\nUID:perf-new\r\nEND:VCARD\r\n",
        headers: { "content-type": "text/vcard", "if-none-match": "*" },
      });
      expect(response.status).toBe(201);
    }
  );
  const removed = await route("DELETE", `${bookPath}perf-new.vcf`);
  expect(removed.status).toBe(204);
};

const contactsFlows = async () => {
  const name = "perf-contacts";
  const contacts = await account(name);
  const now = seedClock();
  const book = await contacts.inDb((db) => {
    const store = new AccountStore(db, { now });
    const id = String(store.listAddressBooks()[0]?.id);
    for (let i = 0; i < 5000; i += 1) {
      store.createCard({ addressBookIds: [id], card: seededCard(i) }).unwrap();
    }
    return id;
  });
  const call = async (method: string, args: object) => {
    const { methodResponses } = (await contacts.rpc.jmap(ctx, {
      methodCalls: [[method, { accountId: name, ...args }, "0"]],
      using: CONTACTS_USING,
    })) as { methodResponses: [string, Record<string, unknown>][] };
    const [responseName, result] = methodResponses[0] ?? [];
    expect(responseName).toBe(method);
    return result ?? {};
  };
  table["ContactCard/get of 500 cards, 5k in the Account"] = await measure(
    contacts.probe,
    async () => {
      const got = await call("ContactCard/get", { ids: fiveHundred(2001) });
      expect(got.list).toHaveLength(500);
    }
  );
  const dav = await davFlows(contacts, book, now);
  // Bulwark writes each photo as a 512 px JPEG `data:` URI; 60 KB of image is one of the larger.
  await contacts.inDb((db) => {
    const store = new AccountStore(db, { now });
    const uri = `data:image/jpeg;base64,${btoa(
      String.fromCodePoint(
        0xff,
        0xd8,
        0xff,
        ...Array.from({ length: 60_000 }, (_, i) => i % 256)
      )
    )}`;
    for (const [id, record] of store.getCards(fiveHundred(2001))) {
      store
        .replaceCard(id, {
          addressBookIds: record.addressBookIds,
          card: { ...record.card, media: { p: { kind: "photo", uri } } },
        })
        .unwrap();
    }
  });
  // 40 MB of photos: the first 4 MiB of them inline, every other one by blobId alone.
  table["ContactCard/get of 500 cards with photos"] = await measure(
    contacts.probe,
    async () => {
      const got = await call("ContactCard/get", { ids: fiveHundred(2001) });
      expect(got.list).toHaveLength(500);
    }
  );
  // Bulwark's search: text with limit 50. A word only one card has makes the scan read every card.
  table["ContactCard/query text over 5k cards: a rare word"] = await measure(
    contacts.probe,
    async () => {
      const found = await call("ContactCard/query", {
        filter: { text: "given4321" },
        limit: 50,
      });
      expect(found.ids).toEqual(["4322"]);
    }
  );
  // A name sort stops after the page: its index orders the cards with no sort of the book.
  table["ContactCard/query by surname over 5k cards: a first page of 50"] =
    await measure(contacts.probe, async () => {
      const found = await call("ContactCard/query", {
        filter: { inAddressBook: book },
        limit: 50,
        sort: [{ property: "name/surname" }],
      });
      expect(found.ids).toHaveLength(50);
    });
  // A date range keeps its own index under a name sort, so a range no card is in reads none.
  table["ContactCard/query by surname over 5k cards: updatedAfter, no card"] =
    await measure(contacts.probe, async () => {
      const found = await call("ContactCard/query", {
        filter: { updatedAfter: "2100-01-01T00:00:00Z" },
        limit: 50,
        sort: [{ property: "name/surname" }],
      });
      expect(found.ids).toEqual([]);
    });
  table["ContactCard/set: 50 creates and 50 patches, 5k cards"] = await measure(
    contacts.probe,
    async () => {
      const set = await call("ContactCard/set", {
        create: Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => [
            `c${i}`,
            { ...seededCard(10_000 + i), addressBookIds: { [book]: true } },
          ])
        ),
        update: Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => [
            String(3001 + i),
            {
              "name/full": `Renamed ${i}`,
              "phones/p2": { number: "+1-555-9999" },
            },
          ])
        ),
      });
      expect(set.notCreated).toBeNull();
      expect(set.notUpdated).toBeNull();
    }
  );
  await changesFlows("ContactCard", contacts.probe, call, {
    change: (ids) => ({
      update: Object.fromEntries(
        ids.map((id) => [id, { "name/full": "Changed" }])
      ),
    }),
    first: 4001,
    query: {
      filter: { inAddressBook: book },
      sort: [{ property: "name/surname" }],
    },
  });
  // Cards 2476 to 2525: the last 25 of those with photos, then 25 without.
  await copyFlow(
    "ContactCard/copy of 50 cards from another Account, 25 with photos",
    ["ContactCard/copy", CONTACTS_USING],
    { name, probe: contacts.probe },
    Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`c${i}`, { id: String(2476 + i) }])
    )
  );
  await shareeFlows(name, contacts, book);
  // Last, as it destroys them: every card moved into a second book, which is then destroyed with
  // its contents, so each card is in no other book and goes with it.
  const doomed = await contacts.inDb((db) => {
    const id = new AccountStore(db).createAddressBook({ name: "Old" }).unwrap();
    db.run("UPDATE card_books SET bookId = ?", Number(id));
    return id;
  });
  await davPutFlow(contacts, dav);
  table["AddressBook/set destroy with onDestroyRemoveContents, 5k cards"] =
    await measure(contacts.probe, async () => {
      const set = await call("AddressBook/set", {
        destroy: [doomed],
        onDestroyRemoveContents: true,
      });
      expect(set.destroyed).toEqual([doomed]);
    });
};

const CALENDARS_USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:calendars",
];
const ZONES = ["Europe/Berlin", "America/New_York", "Asia/Tokyo", "Etc/UTC"];

/**
 * An event as Bulwark writes one: a title, a time zone, an hour, a location and two participants.
 * Every fifth recurs weekly with an override; the others are single events spread over two years.
 */
const seededEvent = (i: number) => {
  const day = new Date(Date.UTC(2025, 0, 1) + (i % 730) * 86_400_000);
  const start = `${day.toISOString().slice(0, 10)}T${String(8 + (i % 10)).padStart(2, "0")}:00:00`;
  return {
    duration: "PT1H",
    locations: { l1: { name: `Room ${i % 40}` } },
    participants: {
      p1: {
        calendarAddress: `mailto:person${i}@example.com`,
        name: `Person ${i}`,
        roles: { attendee: true },
      },
      p2: {
        calendarAddress: "mailto:organizer@example.com",
        name: "Organizer",
        roles: { owner: true },
      },
    },
    start,
    timeZone: ZONES[i % ZONES.length],
    title: `Meeting ${i}`,
    uid: `event-${i}`,
    ...(i % 5 === 0
      ? {
          recurrenceOverrides: {
            [start]: {
              title: `First ${i}`,
            },
          },
          recurrenceRule: { frequency: "weekly", interval: 1 + (i % 3) },
        }
      : {}),
  };
};

/** The UTC time `seconds` after 2025-01-01 as a synthetic id's recurrence id, `YYYYMMDDTHHMMSS`. */
const recurrenceIdAfter = (seconds: number) =>
  new Date(Date.UTC(2025, 0, 1) + seconds * 1000)
    .toISOString()
    .slice(0, 19)
    .replaceAll(/[-:]/gu, "");

/**
 * CalendarEvent/get of 500 occurrence ids, `maxObjectsInGet`: four of the weekly events, then 496
 * of a crafted rule, every second a billion times, ten minutes apart. Its count keeps each id's check stepping
 * from the start, so the call's one expansion meter is spent within the first few dozen and every
 * later id is notFound.
 */
const calendarOccurrenceFlow = async (
  inDb: Awaited<ReturnType<typeof account>>["inDb"],
  ok: Call,
  probe: Awaited<ReturnType<typeof account>>["probe"],
  calendarId: string
) => {
  const crafted = await inDb(
    (db) =>
      new AccountStore(db)
        .createEvent(
          {
            calendarId,
            event: {
              recurrenceRule: { count: 1e9, frequency: "secondly" },
              start: "2025-01-01T00:00:00",
              title: "A billion seconds",
              uid: "secondly-count",
            },
          },
          { owner: true }
        )
        .unwrap().id
  );
  // Seeded events 0 and 10, weekly from 08:00 every week and every other week; the first's start
  // is an override.
  const weekly = [
    "1_20250101T080000",
    "1_20250108T080000",
    "1_20250115T080000",
    "11_20250125T080000",
  ];
  const occurrences = Array.from(
    { length: 500 - weekly.length },
    (_, i) => `${crafted}_${recurrenceIdAfter((i + 1) * 600)}`
  );
  let found: string[] = [];
  table[
    "CalendarEvent/get of 500 occurrence ids: 4 weekly, then 496 of a secondly rule a billion long"
  ] = await measure(probe, async () => {
    const got = await ok("CalendarEvent/get", {
      ids: [...weekly, ...occurrences],
    });
    found = (got.list as { id: string }[]).map((event) => event.id);
    // The ids past the meter are notFound; those before it, and the weekly ones, are found.
    const answered = found.length - weekly.length;
    expect(found).toEqual([...weekly, ...occurrences.slice(0, answered)]);
    expect(got.notFound).toEqual(occurrences.slice(answered));
  });
  expect(found.length - weekly.length).toBeGreaterThan(0);
  expect(found.length - weekly.length).toBeLessThan(occurrences.length);
};

const calendarCopyFlow = (
  from: string,
  probe: Awaited<ReturnType<typeof account>>["probe"]
) =>
  copyFlow(
    "CalendarEvent/copy of 50 events from another Account",
    ["CalendarEvent/copy", CALENDARS_USING],
    { name: from, probe },
    Object.fromEntries(
      fiveHundred(2001)
        .slice(0, 50)
        .map((id) => [`c${id}`, { id }])
    )
  );

/** About 1,040 octets of iCalendar: an event with two attendees and a folded description. */
const vevent = (i: number) => {
  const day = new Date(Date.UTC(2025, 0, 1) + (i % 365) * 86_400_000)
    .toISOString()
    .slice(0, 10)
    .replaceAll("-", "");
  const description = `Agenda ${i}: ${"review the plan and the open items ".repeat(16)}`;
  const folded = (description.match(/.{1,73}/gu) ?? []).join("\r\n ");
  return [
    "BEGIN:VEVENT",
    `UID:parsed-${i}@example.com`,
    "DTSTAMP:20250101T000000Z",
    `DTSTART;TZID=Europe/Berlin:${day}T${String(8 + (i % 10)).padStart(2, "0")}0000`,
    "DURATION:PT1H",
    `SUMMARY:Meeting ${i}`,
    `LOCATION:Room ${i % 40}`,
    `DESCRIPTION:${folded}`,
    "ORGANIZER;CN=Organizer:mailto:organizer@example.com",
    `ATTENDEE;CN=Person ${i};ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:person${i}@example.com`,
    `ATTENDEE;CN=Other ${i};ROLE=OPT-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:other${i}@example.com`,
    ...(i % 5 === 0 ? ["RRULE:FREQ=WEEKLY;COUNT=10"] : []),
    "END:VEVENT",
  ].join("\r\n");
};

/** CalendarEvent/parse of one blob just under its 1 MiB limit: 1,000 VEVENTs, the most one maps. */
const calendarParseFlow = async (
  probe: Awaited<ReturnType<typeof account>>["probe"],
  ok: Call,
  name: string
) => {
  const ics = new TextEncoder().encode(
    `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//perf//EN\r\n${Array.from(
      { length: 1000 },
      (_, i) => `${vevent(i)}\r\n`
    ).join("")}END:VCALENDAR\r\n`
  );
  expect(ics.length).toBeGreaterThan(1000 * 1024);
  expect(ics.length).toBeLessThanOrEqual(1024 * 1024);
  await bindings.MAIL.put(`acct/${name}/perfics`, ics);
  table["CalendarEvent/parse of one 1 MiB blob with 1,000 events"] =
    await measure(probe, async () => {
      const parsed = await ok("CalendarEvent/parse", { blobIds: ["bperfics"] });
      expect(
        (parsed.parsed as Record<string, unknown[]> | null)?.bperfics
      ).toHaveLength(1000);
    });
};

/**
 * The pinned caller with their own per-user values (JMAP Calendars 5.4) of every event: keywords,
 * a color and an alert, and a keyword in each override, read beside each row. Their rows go again
 * afterwards, so the later flows read none.
 */
const ownEventFlows = async (
  inDb: Awaited<ReturnType<typeof account>>["inDb"],
  probe: Awaited<ReturnType<typeof account>>["probe"],
  ok: (method: string, args: object) => Promise<Record<string, unknown>>
) => {
  await inDb((db) => {
    db.run(
      `INSERT INTO calendar_event_user (userId, eventId, json, updatedAt)
       SELECT ?, id, json_object('keywords', json_object('mine', json('true')), 'color', 'teal',
         'alerts', json_object('a1', json_object('@type', 'Alert', 'trigger',
           json_object('@type', 'OffsetTrigger', 'offset', '-PT10M'))),
         'recurrenceOverrides', (SELECT json_group_object(o.key, json_object('keywords',
           json_object('late', json('true')))) FROM json_each(eventJson, '$.recurrenceOverrides') o)),
         0
       FROM calendar_events`,
      ctx.userId
    );
  });
  table["CalendarEvent/get of 500 events as a Grant holder with own rows"] =
    await measure(probe, async () => {
      const got = await ok("CalendarEvent/get", { ids: fiveHundred(2001) });
      expect(got.list).toHaveLength(500);
      expect((got.list as { color?: unknown }[])[0]?.color).toBe("teal");
    });
  table[
    "CalendarEvent/query expanded: one week as a Grant holder with own rows"
  ] = await measure(probe, async () => {
    const found = await ok("CalendarEvent/query", {
      expandRecurrences: true,
      filter: { after: "2025-06-02T00:00:00", before: "2025-06-09T00:00:00" },
      limit: 1000,
      sort: [{ property: "start" }],
      timeZone: "Europe/Berlin",
    });
    expect((found.ids as string[]).length).toBeGreaterThan(100);
  });
  await inDb((db) => {
    db.run("DELETE FROM calendar_event_user");
  });
};

/**
 * The pinned calendar flows run as a Grant holder; these are the owner's, whose reads and writes
 * take the shared rows alone. The events the set creates go again afterwards, outside the count.
 */
const ownerEventFlows = async (
  name: string,
  calendars: Awaited<ReturnType<typeof account>>,
  calendarId: string
) => {
  const ok = async (method: string, args: object) => {
    const { methodResponses } = (await calendars.rpc.jmap(owner, {
      methodCalls: [[method, { accountId: name, ...args }, "0"]],
      using: CALENDARS_USING,
    })) as { methodResponses: [string, Record<string, unknown>][] };
    const [responseName, result = {}] = methodResponses[0] ?? [];
    expect(responseName).toBe(method);
    return result;
  };
  table["CalendarEvent/get of 500 events, as the owner"] = await measure(
    calendars.probe,
    async () => {
      const got = await ok("CalendarEvent/get", { ids: fiveHundred(2001) });
      expect(got.list).toHaveLength(500);
    }
  );
  table["CalendarEvent/query expanded: one week, as the owner"] = await measure(
    calendars.probe,
    async () => {
      const found = await ok("CalendarEvent/query", {
        expandRecurrences: true,
        filter: { after: "2025-06-02T00:00:00", before: "2025-06-09T00:00:00" },
        limit: 1000,
        sort: [{ property: "start" }],
        timeZone: "Europe/Berlin",
      });
      expect((found.ids as string[]).length).toBeGreaterThan(100);
    }
  );
  let created: string[] = [];
  table["CalendarEvent/set: 50 creates and 50 patches, as the owner"] =
    await measure(calendars.probe, async () => {
      const set = await ok("CalendarEvent/set", {
        create: Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => [
            `o${i}`,
            {
              ...seededEvent(20_000 + i),
              calendarIds: { [calendarId]: true },
            },
          ])
        ),
        update: Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => [
            String(3101 + i),
            { "locations/l1/name": `Owned ${i}`, title: `Owner ${i}` },
          ])
        ),
      });
      expect(set.notCreated).toBeNull();
      expect(set.notUpdated).toBeNull();
      created = Object.values(
        set.created as Record<string, { id: string }>
      ).map((made) => made.id);
    });
  await ok("CalendarEvent/set", { destroy: created });
};

/**
 * CalDAV on a Calendar of 5k events (ADR 0061), through `Account.dav`: a sync since the position
 * before the last 1,000 events were made, one full page, and a multiget of 100 events named by
 * their ids, as the events JMAP made are; then the route's PROPFIND Depth 1 of the whole Calendar,
 * five pages of members, and its calendar-multiget of the same 100. Only the Account's work is
 * counted; the route's XML and iCalendar writing is not.
 */
const caldavFlows = async (
  calendars: Awaited<ReturnType<typeof account>>,
  calendarId: string
) => {
  const since = await calendars.inDb((db) => {
    const store = new AccountStore(db);
    const [row] = db.exec<{ change: number }>(
      "SELECT updatedChange AS change FROM calendar_events WHERE id = 4000"
    );
    return {
      changeId: row?.change ?? 0,
      epoch: store.cardSyncMark().epoch,
      eventId: null,
    };
  });
  table["dav: calendar sync-collection of 1,000 events, 5k in the Calendar"] =
    await measure(calendars.probe, async () => {
      const synced = (await calendars.rpc.dav(owner, {
        calendarId,
        contract: DAV_CONTRACT,
        op: "calendarSync",
        since,
      })) as Extract<DavCalendarSync, { changed: unknown }>;
      expect(synced.changed).toHaveLength(1000);
      expect(synced.truncated).toBe(false);
    });
  const hundred = Array.from({ length: 100 }, (_, i) => `${1001 + i}.ics`);
  table["dav: calendar-multiget of 100 events, 5k in the Calendar"] =
    await measure(calendars.probe, async () => {
      const got = (await calendars.rpc.dav(owner, {
        calendarId,
        contract: DAV_CONTRACT,
        names: hundred,
        op: "calendarMultiget",
      })) as DavCalendarMultiget;
      expect(got.objects).toHaveLength(100);
    });
  const call = async (op: DavRequest) =>
    (await calendars.rpc.dav(owner, {
      ...op,
      contract: DAV_CONTRACT,
    })) as Exclude<DavResult, { stale: true }>;
  const route = (method: string, path: string, init: RequestInit = {}) =>
    serveDav(
      new Request(`https://mail.example.com${path}`, { method, ...init }),
      { accountId: "perf-calendars", displayName: "Perf", readOnly: false },
      call,
      DAV_PAGE
    );
  const calendarPath = `/dav/perf-calendars/calendars/${calendarId}/`;
  table["CalDAV: PROPFIND Depth 1 of a 5k-event Calendar"] = await measure(
    calendars.probe,
    async () => {
      const response = await route("PROPFIND", calendarPath, {
        body: '<A:propfind xmlns:A="DAV:" xmlns:C="http://calendarserver.org/ns/"><A:prop><A:getetag/><A:resourcetype/><C:getctag/></A:prop></A:propfind>',
        headers: { depth: "1" },
      });
      expect(response.status).toBe(207);
      const body = await response.text();
      expect(body.split("<D:response>")).toHaveLength(5002);
    }
  );
  table["CalDAV: calendar-multiget of 100 events"] = await measure(
    calendars.probe,
    async () => {
      const response = await route("REPORT", calendarPath, {
        body: `<B:calendar-multiget xmlns:A="DAV:" xmlns:B="urn:ietf:params:xml:ns:caldav"><A:prop><A:getetag/><B:calendar-data/></A:prop>${hundred
          .map((name) => `<A:href>${calendarPath}${name}</A:href>`)
          .join("")}</B:calendar-multiget>`,
        headers: { depth: "1" },
      });
      expect(response.status).toBe(207);
      const text = await response.text();
      expect(text.split("BEGIN:VCALENDAR")).toHaveLength(101);
    }
  );
  return { calendarPath, route };
};

/** CalDAV's PUT of a new event, last before the Calendar is emptied so no other flow sees it. */
const caldavPutFlow = async (
  calendars: Awaited<ReturnType<typeof account>>,
  { calendarPath, route }: Awaited<ReturnType<typeof caldavFlows>>
) => {
  table["CalDAV: PUT of one event"] = await measure(
    calendars.probe,
    async () => {
      const response = await route("PUT", `${calendarPath}perf-new.ics`, {
        body: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Apple Inc.//macOS 26.1//EN\r\nBEGIN:VEVENT\r\nDTSTAMP:20261202T090000Z\r\nDTSTART;TZID=Europe/Berlin:20261210T100000\r\nDTEND;TZID=Europe/Berlin:20261210T110000\r\nSUMMARY:Perf\r\nUID:perf-new\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Reminder\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
        headers: { "content-type": "text/calendar", "if-none-match": "*" },
      });
      expect(response.status).toBe(201);
    }
  );
  const removed = await route("DELETE", `${calendarPath}perf-new.ics`);
  expect(removed.status).toBe(204);
};

/**
 * CalDAV's PUT of an invitation the Account's attendee accepts (ADR 0063): the write, its stored
 * event read back for `scheduleIn`, the REPLY queued, and the Schedule-Tag answered. In an Account
 * of its own, whose Identity may send.
 */
const caldavReplyFlow = async () => {
  const replying = await account("perf-caldav-reply");
  await replying.rpc.applySettings(ctx, settings);
  await runInDurableObject(replying.stub, (_object: Account, state) => {
    // The REPLY's send job is only counted here: arm no alarm meanwhile.
    state.storage.setAlarm = () => Promise.resolve();
  });
  const calendarId = await replying.inDb((db) => {
    const store = new AccountStore(db);
    store.createIdentity({ email: "me@example.org", name: "Me" }).unwrap();
    db.run("DELETE FROM jobs");
    return String(store.listCalendars()[0]?.id);
  });
  const call = async (op: DavRequest) =>
    (await replying.rpc.dav(owner, {
      ...op,
      contract: DAV_CONTRACT,
    })) as Exclude<DavResult, { stale: true }>;
  const put = (status: string) =>
    serveDav(
      new Request(
        `https://mail.example.com/dav/perf-caldav-reply/calendars/${calendarId}/invite.ics`,
        {
          body: `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Apple Inc.//iPhone OS 27.2//EN\r\nBEGIN:VEVENT\r\nDTSTAMP:20261202T090000Z\r\nDTSTART;TZID=Europe/Berlin:20261210T100000\r\nDTEND;TZID=Europe/Berlin:20261210T110000\r\nSUMMARY:Planning\r\nUID:perf-invite\r\nSEQUENCE:0\r\nORGANIZER;CN=Boss:mailto:boss@example.net\r\nATTENDEE;PARTSTAT=${status}:mailto:me@example.org\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:bob@example.net\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`,
          headers: { "content-type": "text/calendar" },
          method: "PUT",
        }
      ),
      { accountId: "perf-caldav-reply", displayName: "Perf", readOnly: false },
      call,
      DAV_PAGE
    );
  const invited = await put("NEEDS-ACTION");
  expect(invited.status).toBe(201);
  table["CalDAV: PUT of an accepted invitation, its REPLY queued"] =
    await measure(replying.probe, async () => {
      const response = await put("ACCEPTED");
      expect(response.status).toBe(204);
      expect(response.headers.get("schedule-tag")).not.toBeNull();
    });
  expect(
    await replying.inDb((db) =>
      db.exec("SELECT 1 FROM jobs WHERE kind = 'send'")
    )
  ).toHaveLength(1);
};

const caldavRequestFlow = async () => {
  const organizing = await account("perf-caldav-request");
  await organizing.rpc.applySettings(ctx, settings);
  await runInDurableObject(organizing.stub, (_object: Account, state) => {
    // The REQUEST's send job is only counted here: arm no alarm meanwhile.
    state.storage.setAlarm = () => Promise.resolve();
  });
  const calendarId = await organizing.inDb((db) => {
    const store = new AccountStore(db);
    store.createIdentity({ email: "me@example.org", name: "Me" }).unwrap();
    db.run("DELETE FROM jobs");
    return String(store.listCalendars()[0]?.id);
  });
  const call = async (op: DavRequest) =>
    (await organizing.rpc.dav(owner, {
      ...op,
      contract: DAV_CONTRACT,
    })) as Exclude<DavResult, { stale: true }>;
  table["CalDAV: PUT of a new event with two attendees, its REQUEST queued"] =
    await measure(organizing.probe, async () => {
      const response = await serveDav(
        new Request(
          `https://mail.example.com/dav/perf-caldav-request/calendars/${calendarId}/meeting.ics`,
          {
            body: `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Apple Inc.//iPhone OS 27.2//EN\r\nBEGIN:VEVENT\r\nDTSTAMP:20261202T090000Z\r\nDTSTART;TZID=Europe/Berlin:20261210T100000\r\nDTEND;TZID=Europe/Berlin:20261210T110000\r\nSUMMARY:Planning\r\nUID:perf-meeting\r\nSEQUENCE:0\r\nORGANIZER;CN=Me:mailto:me@example.org\r\nATTENDEE;PARTSTAT=ACCEPTED;ROLE=CHAIR:mailto:me@example.org\r\nATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.net\r\nATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:carol@example.net\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`,
            headers: { "content-type": "text/calendar" },
            method: "PUT",
          }
        ),
        {
          accountId: "perf-caldav-request",
          displayName: "Perf",
          readOnly: false,
        },
        call,
        DAV_PAGE
      );
      expect(response.status).toBe(201);
    });
  expect(
    await organizing.inDb((db) =>
      db.exec("SELECT 1 FROM jobs WHERE kind = 'send'")
    )
  ).toHaveLength(1);
  // The Outbox POST's Account work, the edge's gate passed: the caller's addresses, then the busy
  // time of the one User asked about (here the caller, whose Account holds the meeting).
  table["CalDAV: outbox free/busy POST for one user of the server"] =
    await measure(organizing.probe, async () => {
      const response = await serveDav(
        new Request(
          "https://mail.example.com/dav/perf-caldav-request/calendars/outbox/",
          {
            body: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Apple Inc.//macOS 26.1//EN\r\nMETHOD:REQUEST\r\nBEGIN:VFREEBUSY\r\nUID:perf-fb\r\nDTSTAMP:20261202T090000Z\r\nDTSTART:20261210T000000Z\r\nDTEND:20261211T000000Z\r\nORGANIZER:mailto:me@example.org\r\nATTENDEE:mailto:me@example.org\r\nEND:VFREEBUSY\r\nEND:VCALENDAR\r\n",
            headers: { "content-type": "text/calendar" },
            method: "POST",
          }
        ),
        {
          accountId: "perf-caldav-request",
          displayName: "Perf",
          freeBusy: (_address, window) =>
            organizing.rpc.availability(ctx, { implicit: false, ...window }),
          readOnly: false,
        },
        call,
        DAV_PAGE
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("FREEBUSY;FBTYPE=");
    });
};

const calendarFlows = async () => {
  const name = "perf-calendars";
  const calendars = await account(name);
  const calendarId = await calendars.inDb((db) => {
    const store = new AccountStore(db);
    const id = String(store.listCalendars()[0]?.id);
    for (let i = 0; i < 5000; i += 1) {
      store
        .createEvent({ calendarId: id, event: seededEvent(i) }, { owner: true })
        .unwrap();
    }
    return id;
  });
  const call = async (method: string, args: object) => {
    const { methodResponses } = (await calendars.rpc.jmap(ctx, {
      methodCalls: [[method, { accountId: name, ...args }, "0"]],
      using: CALENDARS_USING,
    })) as { methodResponses: [string, Record<string, unknown>][] };
    return methodResponses[0] ?? ["", {}];
  };
  const ok = async (method: string, args: object) => {
    const [responseName, result] = await call(method, args);
    expect(responseName).toBe(method);
    return result;
  };
  table["CalendarEvent/get of 500 events, 5k in the Account"] = await measure(
    calendars.probe,
    async () => {
      const got = await ok("CalendarEvent/get", { ids: fiveHundred(2001) });
      expect(got.list).toHaveLength(500);
    }
  );
  const caldav = await caldavFlows(calendars, calendarId);
  // Bulwark's week view: the week's occurrences, expanded, in the user's time zone, then fetched.
  table["CalendarEvent/query expanded: one week of 5k events"] = await measure(
    calendars.probe,
    async () => {
      const found = await ok("CalendarEvent/query", {
        expandRecurrences: true,
        filter: { after: "2025-06-02T00:00:00", before: "2025-06-09T00:00:00" },
        limit: 1000,
        sort: [{ property: "start" }],
        timeZone: "Europe/Berlin",
      });
      expect((found.ids as string[]).length).toBeGreaterThan(100);
    }
  );
  // A month of a calendar as Bulwark's month view asks for it, with a text filter on top.
  table["CalendarEvent/query expanded: a month, text over 5k events"] =
    await measure(calendars.probe, async () => {
      const found = await ok("CalendarEvent/query", {
        expandRecurrences: true,
        filter: {
          after: "2025-06-01T00:00:00",
          before: "2025-07-01T00:00:00",
          inCalendar: calendarId,
          text: "room 7",
        },
        limit: 1000,
      });
      expect((found.ids as string[]).length).toBeGreaterThan(0);
    });
  table["CalendarEvent/set: 50 creates and 50 patches, 5k events"] =
    await measure(calendars.probe, async () => {
      const set = await ok("CalendarEvent/set", {
        create: Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => [
            `c${i}`,
            {
              ...seededEvent(10_000 + i),
              calendarIds: { [calendarId]: true },
            },
          ])
        ),
        update: Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => [
            String(3001 + i),
            { "locations/l1/name": `Moved ${i}`, title: `Renamed ${i}` },
          ])
        ),
      });
      expect(set.notCreated).toBeNull();
      expect(set.notUpdated).toBeNull();
    });
  // A crafted rule: an event every second, forever. Its expansion spends the event's share of the
  // query's meter before the window, so the event stands for its start alone and the query answers.
  await calendars.inDb((db) => {
    new AccountStore(db)
      .createEvent(
        {
          calendarId,
          event: {
            recurrenceRule: { frequency: "secondly" },
            start: "2025-01-01T00:00:00",
            title: "Every second",
            uid: "secondly",
          },
        },
        { owner: true }
      )
      .unwrap();
  });
  table[
    "CalendarEvent/query expanded: a secondly rule, cut to its start by its share of the meter"
  ] = await measure(calendars.probe, async () => {
    const [responseName, result] = await call("CalendarEvent/query", {
      expandRecurrences: true,
      filter: {
        after: "2025-06-01T00:00:00",
        before: "2025-06-02T00:00:00",
        uid: "secondly",
      },
    });
    expect([responseName, result.ids]).toEqual(["CalendarEvent/query", []]);
  });
  await calendarOccurrenceFlow(calendars.inDb, ok, calendars.probe, calendarId);
  await changesFlows("CalendarEvent", calendars.probe, ok, {
    change: (ids) => ({
      update: Object.fromEntries(ids.map((id) => [id, { title: "Changed" }])),
    }),
    first: 4001,
    query: {
      filter: { inCalendar: calendarId },
      sort: [{ property: "start" }],
    },
  });
  await calendarCopyFlow(name, calendars.probe);
  await calendarParseFlow(calendars.probe, ok, name);
  await ownEventFlows(calendars.inDb, calendars.probe, ok);
  await ownerEventFlows(name, calendars, calendarId);
  await caldavPutFlow(calendars, caldav);
  await caldavReplyFlow();
  await caldavRequestFlow();
  // Last, as it destroys them: every event moved into a second Calendar, which is then destroyed
  // with its events.
  const doomed = await calendars.inDb((db) => {
    const id = new AccountStore(db).createCalendar({ name: "Old" }).unwrap();
    db.run("UPDATE calendar_events SET calendarId = ?", Number(id));
    return id;
  });
  table["Calendar/set destroy with onDestroyRemoveEvents, 5k events"] =
    await measure(calendars.probe, async () => {
      const set = await ok("Calendar/set", {
        destroy: [doomed],
        onDestroyRemoveEvents: true,
      });
      expect(set.destroyed).toEqual([doomed]);
    });
};

/** 50 retitles of the shared Calendar's events, 2, 12, 22, ..., from the `from`th of them. */
const sharedPatches = (from: number, title: string) =>
  Object.fromEntries(
    Array.from({ length: 50 }, (_, i) => [
      String(2 + (from + i) * 10),
      { title: `${title} ${i}` },
    ])
  );

/**
 * Calendar shares (ADR 0031, slice 4): the owner's one-sharee `shareWith` write as Bulwark sends
 * it, a sharee of one of 10 Calendars, 500 events each, reading a week of it and changing 50 of
 * its events, each change a CalendarEventNotification, and the owner reading 100 of them as Bulwark
 * does. A sharee's query keeps to the Calendars they read; the owner's and a Grant holder's flows
 * above read no shares table.
 */
const calendarShareFlows = async () => {
  const name = "perf-calendar-shares";
  const shared = await account(name);
  const now = seedClock();
  const calendarIds = await shared.inDb((db) => {
    const store = new AccountStore(db, { now });
    const ids = [
      String(store.listCalendars()[0]?.id),
      ...Array.from({ length: 9 }, (_, i) =>
        store.createCalendar({ name: `Calendar ${i + 1}` }).unwrap()
      ),
    ];
    for (let i = 0; i < 5000; i += 1) {
      store
        .createEvent(
          { calendarId: ids[i % ids.length] ?? "", event: seededEvent(i) },
          { owner: true }
        )
        .unwrap();
    }
    return ids;
  });
  const team = calendarIds[1] ?? "";
  const sharee = { ...SHAREE, shareKinds: ["Calendar"] };
  const as = async (caller: InternalContext, method: string, args: object) => {
    const { methodResponses } = (await shared.rpc.jmap(caller, {
      methodCalls: [[method, { accountId: name, ...args }, "0"]],
      using: CALENDARS_USING,
    })) as { methodResponses: [string, Record<string, unknown>][] };
    const [responseName, result] = methodResponses[0] ?? [];
    expect(responseName).toBe(method);
    return result ?? {};
  };
  // The jobs a share queues are the Account's alarm's to count: arm no alarm meanwhile.
  await runInDurableObject(shared.stub, (_object, state) => {
    state.storage.setAlarm = () => Promise.resolve();
  });
  table["Calendar/set shareWith: one sharee"] = await measure(
    shared.probe,
    async () => {
      const set = await as(
        {
          ...owner,
          principalId: name,
          shareTargets: { "perf-sharee": { userId: "perf-sharee-user" } },
        },
        "Calendar/set",
        {
          update: {
            [team]: {
              "shareWith/perf-sharee": {
                mayDelete: false,
                mayRSVP: true,
                mayReadFreeBusy: true,
                mayReadItems: true,
                mayShare: false,
                mayUpdatePrivate: true,
                mayWriteAll: true,
                mayWriteOwn: true,
              },
            },
          },
        }
      );
      expect(Object.keys(set.updated as object)).toEqual([team]);
    }
  );
  await shared.inDb((db) => db.run("DELETE FROM jobs"));
  table[
    "CalendarEvent/query expanded: one week as a sharee of one of 10 Calendars"
  ] = await measure(shared.probe, async () => {
    // The shared Calendar has an event every tenth day, seven on 2025-06-01.
    const found = await as(sharee, "CalendarEvent/query", {
      expandRecurrences: true,
      filter: { after: "2025-06-01T00:00:00", before: "2025-06-08T00:00:00" },
      limit: 1000,
      sort: [{ property: "start" }],
      timeZone: "Europe/Berlin",
    });
    expect((found.ids as string[]).length).toBeGreaterThan(0);
  });
  table["CalendarEvent/set by a sharee: 50 patches with notifications"] =
    await measure(shared.probe, async () => {
      const set = await as(sharee, "CalendarEvent/set", {
        update: sharedPatches(0, "Changed"),
      });
      expect(set.notUpdated).toBeNull();
    });
  await as(sharee, "CalendarEvent/set", { update: sharedPatches(50, "Again") });
  table["CalendarEventNotification/query of 100"] = await measure(
    shared.probe,
    async () => {
      const { methodResponses } = (await shared.rpc.jmap(owner, {
        methodCalls: [
          [
            "CalendarEventNotification/query",
            {
              accountId: name,
              // Bulwark asks with no limit, so 50 a page (Q3); all 100 here.
              limit: 100,
              sort: [{ isAscending: true, property: "created" }],
            },
            "0",
          ],
          [
            "CalendarEventNotification/get",
            {
              "#ids": {
                name: "CalendarEventNotification/query",
                path: "/ids",
                resultOf: "0",
              },
              accountId: name,
              properties: [
                "id",
                "created",
                "changedBy",
                "comment",
                "type",
                "calendarEventId",
                "isDraft",
                "event",
              ],
            },
            "1",
          ],
        ],
        using: CALENDARS_USING,
      })) as { methodResponses: [string, Record<string, unknown>][] };
      expect(methodResponses[1]?.[1].list).toHaveLength(100);
    }
  );
};

/** Bulwark Lite 1.17.1's "read" preset for a Mailbox: every MailboxRights key named. */
const MAILBOX_READ = {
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

/**
 * Mailbox shares (ADR 0033, slice 8): the owner's one-sharee `shareWith` write as Bulwark sends it,
 * then a sharee of a 20k-Email Account reading it: one shared Mailbox's page as Bulwark asks for
 * it, a collapsed query over 3 of 50 shared folders (every Email tested by the visibility
 * predicate), that page's Thread/get, and their Email/changes after 40 Keyword changes and 10
 * moves between shared folders; and a sharee of 5 of 500 Mailboxes
 * reading them. The owner's and a Grant holder's flows above read no shares table.
 */
const mailboxShareFlows = async () => {
  const name = "perf-mailbox-shares";
  const mail = await account(name);
  await seedMailboxAccount(mail.stub, 20_000, name);
  const sharee = { ...SHAREE, shareKinds: ["Mailbox"] };
  const sharer = {
    actor: {
      credential: null,
      principalId: name,
      role: "admin" as const,
      userId: "owner",
    },
    targets: new Map([["perf-sharee", { userId: "perf-sharee-user" }]]),
  };
  const { archive, folders } = await mail.inDb((db) => {
    const store = new AccountStore(db);
    const made = Array.from({ length: 50 }, (_, i) =>
      store.createMailbox(`Folder ${i}`).unwrap()
    );
    // Every Email in one of the 50 folders, by its id.
    db.run(
      `INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
       SELECT e.id, (SELECT value FROM json_each(?) WHERE key = e.id % 50), e.id, 0, 1 FROM emails e`,
      JSON.stringify(made.map(Number))
    );
    db.run(
      "UPDATE mailboxes SET uidNext = (SELECT coalesce(max(uid), 0) + 1 FROM memberships WHERE mailboxId = mailboxes.id)"
    );
    finishMailboxSeed(db);
    for (const id of made.slice(0, 3)) {
      store
        .setMailboxShares(
          id,
          [{ letters: "lrs", principalId: "perf-sharee" }],
          sharer
        )
        .unwrap();
    }
    return { archive: store.mailboxIdByRole("archive"), folders: made };
  });
  // The jobs a share queues are the Account's alarm's to count: arm no alarm meanwhile.
  await runInDurableObject(mail.stub, (_object, state) => {
    state.storage.setAlarm = () => Promise.resolve();
  });
  table["Mailbox/set shareWith: one sharee"] = await measure(mail.probe, () =>
    mail.jmap(
      [
        [
          "Mailbox/set",
          { update: { [archive]: { "shareWith/perf-sharee": MAILBOX_READ } } },
          "0",
        ],
      ],
      {
        ...owner,
        principalId: name,
        shareTargets: { "perf-sharee": { userId: "perf-sharee-user" } },
      }
    )
  );
  await mail.inDb((db) => db.run("DELETE FROM jobs"));
  const newest = { isAscending: false, property: "receivedAt" };
  table["Email/query inMailbox as a sharee of one Mailbox, 20k Emails"] =
    await measure(mail.probe, async () => {
      const [[, page] = []] = await mail.jmap(
        [
          [
            "Email/query",
            {
              calculateTotal: true,
              collapseThreads: true,
              filter: { inMailbox: archive },
              limit: 50,
              sort: [newest],
            },
            "0",
          ],
        ],
        sharee
      );
      expect(page?.ids).toHaveLength(50);
    });
  // The Archive is shared no more: the sharee reads 3 of the 50 folders alone.
  await mail.inDb((db) => {
    new AccountStore(db)
      .setMailboxShares(
        archive,
        [{ letters: "", principalId: "perf-sharee" }],
        sharer
      )
      .unwrap();
    db.run("DELETE FROM jobs");
  });
  let threadIds: string[] = [];
  table["Email/query collapseThreads as a sharee of 3 of 50 Mailboxes"] =
    await measure(mail.probe, async () => {
      const [[, page] = [], [, got] = []] = await mail.jmap(
        [
          [
            "Email/query",
            {
              calculateTotal: true,
              collapseThreads: true,
              limit: 50,
              sort: [newest],
            },
            "0",
          ],
          [
            "Email/get",
            {
              "#ids": { name: "Email/query", path: "/ids", resultOf: "0" },
              properties: ["threadId"],
            },
            "1",
          ],
        ],
        sharee
      );
      expect(page?.ids).toHaveLength(50);
      threadIds = ((got?.list ?? []) as { threadId: string }[]).map(
        (e) => e.threadId
      );
    });
  table["Thread/get of 50 as a sharee"] = await measure(
    mail.probe,
    async () => {
      const [[, got] = []] = await mail.jmap(
        [["Thread/get", { ids: threadIds }, "0"]],
        sharee
      );
      expect(got?.list).toHaveLength(50);
    }
  );
  const [[, before] = []] = await mail.jmap(
    [["Email/get", { ids: [] }, "0"]],
    sharee
  );
  await mail.inDb((db) => {
    const store = new AccountStore(db);
    // Emails 50, 100, ... are in folder 0, 51, 101, ... in folder 1: both shared.
    for (let i = 1; i <= 40; i += 1) {
      store.setKeywords(String(i * 50), ["$flagged"], [], "jmap").unwrap();
    }
    for (let i = 1; i <= 10; i += 1) {
      store.setMailboxes(String(i * 50), [folders[1] ?? ""], "jmap").unwrap();
    }
  });
  table[
    "Email/changes as a sharee with 50 changes, 10 of them moves between Mailboxes"
  ] = await measure(mail.probe, async () => {
    const [[, changed] = []] = await mail.jmap(
      [["Email/changes", { sinceState: before?.state }, "0"]],
      sharee
    );
    expect(changed?.updated).toHaveLength(40);
  });

  // A long resync: 2,000 Emails of folders the sharee does not read leave the Archive after their
  // state, 2,000 Tombstones; their first page of 50 reads only the Tombstones of its own window.
  const [[, resync] = []] = await mail.jmap(
    [["Email/get", { ids: [] }, "0"]],
    sharee
  );
  await mail.inDb((db) => {
    const store = new AccountStore(db);
    const moved = db.exec<{ id: number; folder: number }>(
      `SELECT m.emailId AS id, f.mailboxId AS folder FROM memberships m
         JOIN memberships f ON f.emailId = m.emailId AND f.mailboxId <> m.mailboxId
         WHERE m.mailboxId = ? AND f.mailboxId NOT IN (SELECT value FROM json_each(?))
         ORDER BY m.emailId LIMIT 2000`,
      Number(archive),
      JSON.stringify(folders.slice(0, 3).map(Number))
    );
    for (const { id, folder } of moved) {
      store.setMailboxes(String(id), [String(folder)], "jmap").unwrap();
    }
  });
  table["Email/changes as a sharee, first page of 50 over 2,000 Tombstones"] =
    await measure(mail.probe, async () => {
      const [[, page] = []] = await mail.jmap(
        [["Email/changes", { maxChanges: 50, sinceState: resync?.state }, "0"]],
        sharee
      );
      expect(page?.hasMoreChanges).toBe(true);
    });

  const many = await account("perf-mailbox-shares-folders");
  const shared = await many.inDb((db) => {
    seedRequestCollections(db);
    const store = new AccountStore(db);
    const ids = store
      .listMailboxes()
      .filter((m) => m.role === null)
      .slice(0, 5)
      .map((m) => m.id);
    for (const id of ids) {
      store
        .setMailboxShares(
          id,
          [{ letters: "lrs", principalId: "perf-sharee" }],
          {
            ...sharer,
            actor: {
              ...sharer.actor,
              principalId: "perf-mailbox-shares-folders",
            },
          }
        )
        .unwrap();
    }
    db.run("DELETE FROM jobs");
    return ids;
  });
  table["Mailbox/get as a sharee of 5 of 500"] = await measure(
    many.probe,
    async () => {
      const [[, got] = []] = await many.jmap(
        [["Mailbox/get", {}, "0"]],
        sharee
      );
      expect(((got?.list ?? []) as { id: string }[]).map((m) => m.id)).toEqual(
        shared
      );
    }
  );
};

/**
 * Keywords through a Mailbox share (ADR 0057): a sharee whose share of the 10k Inbox gives `w` flags
 * 500 of its one Thread over JMAP, then 500 more over IMAP STORE. Their Email/set reads what they
 * see of the 500 in one statement; the owner's flows above take no part of it.
 */
const mailboxShareWriteFlows = async () => {
  const name = "perf-mailbox-share-writes";
  const mail = await account(name);
  const sharee = { ...SHAREE, shareKinds: ["Mailbox"] };
  const inbox = await mail.inDb((db) => {
    seedUpdates(db, 10_000, 10_000);
    resetUpdates(db);
    const store = new AccountStore(db);
    const id = store.mailboxIdByRole("inbox");
    store
      .setMailboxShares(id, [{ letters: "lrsw", principalId: "perf-sharee" }], {
        actor: {
          credential: null,
          principalId: name,
          role: "admin",
          userId: "owner",
        },
        targets: new Map([["perf-sharee", { userId: "perf-sharee-user" }]]),
      })
      .unwrap();
    db.run("DELETE FROM jobs");
    // An IMAP session SELECTs first, which fills the stored state its writes then keep.
    store.mailboxStates([id], {
      access: store.shareAccess("perf-sharee", "perf-sharee-user"),
      kind: "sharee",
    });
    return id;
  });
  // The jobs a share queues are the Account's alarm's to count: arm no alarm meanwhile.
  await runInDurableObject(mail.stub, (_object, state) => {
    state.storage.setAlarm = () => Promise.resolve();
  });
  table["Email/set: flag 500 in a 10k Thread, as a sharee"] = await measure(
    mail.probe,
    async () => {
      const [[, set] = []] = await mail.jmap(
        [
          [
            "Email/set",
            {
              update: Object.fromEntries(
                fiveHundred(1).map((id) => [id, { "keywords/$flagged": true }])
              ),
            },
            "0",
          ],
        ],
        sharee
      );
      expect(Object.keys(set?.updated ?? {})).toHaveLength(500);
    }
  );
  table["IMAP STORE +FLAGS (\\Flagged) of 500 as a sharee"] = await measure(
    mail.probe,
    () =>
      mail.inDb((db) => {
        const store = new AccountStore(db);
        const viewer: ImapViewer = {
          access: store.shareAccess("perf-sharee", "perf-sharee-user"),
          kind: "sharee",
        };
        expect(
          store
            .updateByUids(
              inbox,
              fiveHundredUids(501),
              { deleted: false, keywords: ["$flagged"], mode: "add" },
              viewer,
              "lrswipkxtea"
            )
            .unwrap().stored
        ).toHaveLength(500);
      })
  );
};

/**
 * Adding and removing through Mailbox shares (ADR 0057 slice 3): a sharee holding `l r s i t e` on
 * the 10k Inbox and on a second Mailbox moves 500 Emails between them over JMAP, half of them also
 * in a Mailbox they cannot see, which stays; then 500 others over IMAP UID MOVE; then the owner
 * moves 500 more, half also in that Mailbox, over JMAP.
 */
const mailboxShareMoveFlows = async () => {
  const name = "perf-mailbox-share-moves";
  const mail = await account(name);
  const sharee = { ...SHAREE, shareKinds: ["Mailbox"] };
  const { accountId, from, to } = await mail.inDb((db) => {
    seedUpdates(db, 10_000, 10_000);
    resetUpdates(db);
    const store = new AccountStore(db);
    const inbox = store.mailboxIdByRole("inbox");
    const other = store.createMailbox("Shared moves").unwrap();
    const hidden = store.createMailbox("Not shared").unwrap();
    for (const id of [inbox, other]) {
      store
        .setMailboxShares(
          id,
          [{ letters: "lrsite", principalId: "perf-sharee" }],
          {
            actor: {
              credential: null,
              principalId: name,
              role: "admin",
              userId: "owner",
            },
            targets: new Map([["perf-sharee", { userId: "perf-sharee-user" }]]),
          }
        )
        .unwrap();
    }
    // Half of each JMAP flow's 500 are also in the Mailbox the sharee cannot see.
    for (const id of [
      ...fiveHundred(1).slice(0, 250),
      ...fiveHundred(1001).slice(0, 250),
    ]) {
      store.setMailboxes(id, [inbox, hidden], "system").unwrap();
    }
    db.run("DELETE FROM jobs");
    // An IMAP session SELECTs first, which fills the stored state its writes then keep.
    store.mailboxStates([inbox, other], {
      access: store.shareAccess("perf-sharee", "perf-sharee-user"),
      kind: "sharee",
    });
    const [row] = db.exec<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'account_id'"
    );
    return { accountId: String(row?.value), from: inbox, to: other };
  });
  // The jobs a share queues are the Account's alarm's to count: arm no alarm meanwhile.
  await runInDurableObject(mail.stub, (_object, state) => {
    state.storage.setAlarm = () => Promise.resolve();
  });
  table["Email/set: move 500 between two shared Mailboxes, as a sharee"] =
    await measure(mail.probe, async () => {
      const [[, set] = []] = await mail.jmap(
        [
          [
            "Email/set",
            {
              update: Object.fromEntries(
                fiveHundred(1).map((id) => [
                  id,
                  { [`mailboxIds/${from}`]: null, [`mailboxIds/${to}`]: true },
                ])
              ),
            },
            "0",
          ],
        ],
        sharee
      );
      expect(Object.keys(set?.updated ?? {})).toHaveLength(500);
    });
  table["IMAP UID MOVE of 500 between shared Mailboxes, as a sharee"] =
    await measure(mail.probe, () =>
      mail.inDb((db) => {
        const store = new AccountStore(db);
        const viewer: ImapViewer = {
          access: store.shareAccess("perf-sharee", "perf-sharee-user"),
          kind: "sharee",
        };
        expect(
          store
            .moveByUids(
              from,
              fiveHundredUids(501),
              { accountId, mailboxId: to },
              viewer,
              { source: "lrswipkxtea", target: "lrswipkxtea" }
            )
            .unwrap().expunged
        ).toHaveLength(500);
      })
    );
  // The owner's move of 500 others, alike, for comparison.
  table["Email/set: move 500 between two Mailboxes"] = await measure(
    mail.probe,
    async () => {
      const [[, set] = []] = await mail.jmap(
        [
          [
            "Email/set",
            {
              update: Object.fromEntries(
                fiveHundred(1001).map((id) => [
                  id,
                  { [`mailboxIds/${from}`]: null, [`mailboxIds/${to}`]: true },
                ])
              ),
            },
            "0",
          ],
        ],
        owner
      );
      expect(Object.keys(set?.updated ?? {})).toHaveLength(500);
    }
  );
};

/** 50 Email ids from `from` on. */
const fifty = (from: number) =>
  Array.from({ length: 50 }, (_, i) => String(from + i));

/**
 * Destroying through Mailbox shares (ADR 0057 D3): a sharee holding `l r s i t e` on the Inbox of
 * 1,000 Emails destroys 50, half of them also in a Mailbox they cannot see, which only leave the
 * Inbox; then the owner destroys 50 others, half also there, for comparison.
 */
const mailboxShareDestroyFlows = async () => {
  const name = "perf-mailbox-share-destroys";
  const mail = await account(name);
  const sharee = { ...SHAREE, shareKinds: ["Mailbox"] };
  await mail.inDb((db) => {
    seedUpdates(db, 1000, 1000);
    resetUpdates(db);
    db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) SELECT blobHash, size, 1, NULL FROM emails"
    );
    const store = new AccountStore(db);
    const inbox = store.mailboxIdByRole("inbox");
    const hidden = store.createMailbox("Not shared").unwrap();
    store
      .setMailboxShares(
        inbox,
        [{ letters: "lrsite", principalId: "perf-sharee" }],
        {
          actor: {
            credential: null,
            principalId: name,
            role: "admin",
            userId: "owner",
          },
          targets: new Map([["perf-sharee", { userId: "perf-sharee-user" }]]),
        }
      )
      .unwrap();
    for (const id of [...fifty(1).slice(0, 25), ...fifty(101).slice(0, 25)]) {
      store.setMailboxes(id, [inbox, hidden], "system").unwrap();
    }
    db.run("DELETE FROM jobs");
  });
  // The jobs a share queues are the Account's alarm's to count: arm no alarm meanwhile.
  await runInDurableObject(mail.stub, (_object, state) => {
    state.storage.setAlarm = () => Promise.resolve();
  });
  // The instance's first write reads the PITR facts from R2 once (`Pitr.recoveryBeforeWrite`):
  // an owner's write outside the measures takes it.
  await mail.jmap(
    [["Email/set", { update: { "999": { "keywords/$flagged": true } } }, "0"]],
    owner
  );
  table["Email/set: destroy 50 as a sharee, half with hidden Memberships"] =
    await measure(mail.probe, async () => {
      const [[, set] = []] = await mail.jmap(
        [["Email/set", { destroy: fifty(1) }, "0"]],
        sharee
      );
      expect(set?.destroyed).toHaveLength(50);
    });
  table["Email/set: destroy 50"] = await measure(mail.probe, async () => {
    const [[, set] = []] = await mail.jmap(
      [["Email/set", { destroy: fifty(101) }, "0"]],
      owner
    );
    expect(set?.destroyed).toHaveLength(50);
  });
};

/** 50 drafts into `mailboxId`, `$draft` and `$seen`, each with its own subject. */
const fiftyDrafts = (mailboxId: string, by: string) =>
  Object.fromEntries(
    Array.from({ length: 50 }, (_, i) => [
      `d${i}`,
      {
        bodyValues: { t: { value: `draft ${i} by ${by}` } },
        keywords: { $draft: true, $seen: true },
        mailboxIds: { [mailboxId]: true },
        subject: `Draft ${i} by ${by}`,
        textBody: [{ partId: "t", type: "text/plain" }],
      },
    ])
  );

/** The perf sharee as an IMAP session of theirs sees the Account. */
const perfShareeOf = (store: AccountStore): ImapViewer => ({
  access: store.shareAccess("perf-sharee", "perf-sharee-user"),
  kind: "sharee",
});

/**
 * Creating through Mailbox shares (ADR 0057 R11): a sharee holding `l r s w i` on the Inbox of
 * 1,000 Emails creates 50 drafts there, `$draft` shared and `$seen` their own, then the owner
 * creates 50 for comparison; then an APPEND of each.
 */
const mailboxShareCreateFlows = async () => {
  const name = "perf-mailbox-share-creates";
  const mail = await account(name);
  const sharee = { ...SHAREE, shareKinds: ["Mailbox"] };
  const inbox = await mail.inDb((db) => {
    seedUpdates(db, 1000, 1000);
    resetUpdates(db);
    db.run(
      "UPDATE meta SET value = 2000 WHERE key IN ('next_email_id', 'next_thread_id')"
    );
    const store = new AccountStore(db);
    const id = store.mailboxIdByRole("inbox");
    store
      .setMailboxShares(
        id,
        [{ letters: "lrswi", principalId: "perf-sharee" }],
        {
          actor: {
            credential: null,
            principalId: name,
            role: "admin",
            userId: "owner",
          },
          targets: new Map([["perf-sharee", { userId: "perf-sharee-user" }]]),
        }
      )
      .unwrap();
    db.run("DELETE FROM jobs");
    return id;
  });
  // The jobs a share queues are the Account's alarm's to count: arm no alarm meanwhile.
  await runInDurableObject(mail.stub, (_object, state) => {
    state.storage.setAlarm = () => Promise.resolve();
  });
  // The instance's first write reads the PITR facts from R2 once (`Pitr.recoveryBeforeWrite`):
  // an owner's write outside the measures takes it.
  await mail.jmap(
    [["Email/set", { update: { "999": { "keywords/$flagged": true } } }, "0"]],
    owner
  );
  const create = async (caller: typeof ctx, by: string) => {
    const [[, set] = []] = await mail.jmap(
      [["Email/set", { create: fiftyDrafts(inbox, by) }, "0"]],
      caller
    );
    expect(set?.notCreated ?? null).toBeNull();
    expect(Object.keys(set?.created ?? {})).toHaveLength(50);
  };
  table["Email/set: create 50 drafts as a sharee"] = await measure(
    mail.probe,
    () => create(sharee, "sharee")
  );
  table["Email/set: create 50 drafts"] = await measure(mail.probe, () =>
    create(owner, "owner")
  );
  // A draft forwarding a message in the Inbox as an attachment: a sharee's build reads the blob
  // only after checking they see it (`draftBlobs`).
  const forwarded = message(
    "From: boss@x\nTo: me@x\nSubject: the forwarded one"
  );
  const forwardedHash = await sha256Base32(forwarded);
  await bindings.MAIL.put(`acct/${name}/${forwardedHash}`, forwarded);
  await mail.inDb((db) =>
    new AccountStore(db)
      .deliver(
        parseDelivery(
          forwarded,
          { from: "boss@x", to: "me@x" },
          forwardedHash,
          new Date().toISOString()
        ),
        { keywords: [], mailboxIds: [inbox] }
      )
      .unwrap()
  );
  const forward = async (caller: typeof ctx, by: string) => {
    const [[, set] = []] = await mail.jmap(
      [
        [
          "Email/set",
          {
            create: {
              f: {
                attachments: [
                  { blobId: `b${forwardedHash}`, type: "message/rfc822" },
                ],
                bodyValues: { t: { value: `forwarded by ${by}` } },
                mailboxIds: { [inbox]: true },
                subject: `Fwd by ${by}`,
                textBody: [{ partId: "t", type: "text/plain" }],
              },
            },
          },
          "0",
        ],
      ],
      caller
    );
    expect(set?.notCreated ?? null).toBeNull();
  };
  table["Email/set: create a draft forwarding a message, as a sharee"] =
    await measure(mail.probe, () => forward(sharee, "sharee"));
  table["Email/set: create a draft forwarding a message"] = await measure(
    mail.probe,
    () => forward(owner, "owner")
  );
  const appendAs = (viewer: (store: AccountStore) => ImapViewer, by: string) =>
    mail.inDb((db) => {
      const store = new AccountStore(db);
      const record = {
        ...parseDelivery(
          message(`From: me@x\nTo: you@x\nSubject: appended by ${by}`),
          { from: "me@x", to: "you@x" },
          `imap-append-${by}`,
          new Date().toISOString()
        ),
        envelopeFrom: null,
        envelopeTo: null,
      };
      return store
        .appendIn(
          record,
          inbox,
          { deleted: false, keywords: ["$draft", "$seen"] },
          viewer(store),
          "lrswipkxte"
        )
        .unwrap();
    });
  // Each session SELECTs first, which fills the stored state its writes then keep.
  await mail.inDb((db) => {
    const store = new AccountStore(db);
    store.mailboxStates([inbox], { kind: "owner" });
    store.mailboxStates([inbox], perfShareeOf(store));
  });
  table["IMAP APPEND as a sharee"] = await measure(mail.probe, () =>
    appendAs(perfShareeOf, "sharee")
  );
  table["IMAP APPEND beside the sharee's, as the owner"] = await measure(
    mail.probe,
    () => appendAs(() => ({ kind: "owner" }), "owner")
  );
};

/**
 * Making children through Mailbox shares (ADR 0057 R8): a sharee holding `l r s k` on a folder
 * shared with 50 Principals, the most one collection has, makes a child, which copies all 50, the
 * maker's first; then the owner makes one beside it, and adds `w` to one share by IMAP SETACL.
 */
const mailboxShareChildFlows = async () => {
  const name = "perf-mailbox-share-children";
  const mail = await account(name);
  const sharee = { ...SHAREE, shareKinds: ["Mailbox"] };
  const others = Array.from({ length: 49 }, (_, i) => `perf-other-${i}`);
  const parent = await mail.inDb((db) => {
    const store = new AccountStore(db);
    const id = store.createMailbox("Family").unwrap();
    store
      .setMailboxShares(
        id,
        [
          { letters: "lrsk", principalId: "perf-sharee" },
          ...others.map((principalId) => ({ letters: "lrs", principalId })),
        ],
        {
          actor: {
            credential: null,
            principalId: name,
            role: "admin",
            userId: "owner",
          },
          targets: new Map([
            ["perf-sharee", { userId: "perf-sharee-user" }],
            ...others.map((principalId): [string, { userId: string }] => [
              principalId,
              { userId: `${principalId}-user` },
            ]),
          ]),
        }
      )
      .unwrap();
    db.run("DELETE FROM jobs");
    return id;
  });
  // The jobs a share queues are the Account's alarm's to count: arm no alarm meanwhile.
  await runInDurableObject(mail.stub, (_object, state) => {
    state.storage.setAlarm = () => Promise.resolve();
  });
  const create = async (caller: typeof ctx, child: string) => {
    const [[, set] = []] = await mail.jmap(
      [
        [
          "Mailbox/set",
          { create: { c: { name: child, parentId: parent } } },
          "0",
        ],
      ],
      caller
    );
    expect(set?.notCreated ?? null).toBeNull();
  };
  // The instance's first write reads the PITR facts from R2 once (`Pitr.recoveryBeforeWrite`):
  // an owner's write outside the measures takes it.
  await mail.jmap(
    [["Mailbox/set", { create: { w: { name: "Warm-up" } } }, "0"]],
    owner
  );
  table["Mailbox create under shared with 50 sharees, as a sharee"] =
    await measure(mail.probe, () => create(sharee, "By the sharee"));
  table["Mailbox create under shared with 50 sharees, as the owner"] =
    await measure(mail.probe, () => create(owner, "By the owner"));
  const shares = await mail.inDb((db) => new AccountStore(db).mailboxShares());
  expect([...shares.values()].map((each) => each.size)).toEqual([50, 50, 50]);
  // IMAP SETACL (ADR 0057 slice 8): the owner adds `w` to one of the 50, through shareWith's path.
  table["IMAP SETACL as owner on a Mailbox with 50 shares"] = await measure(
    mail.probe,
    async () => {
      const answer = await mail.rpc.imap(
        { ...owner, principalId: name },
        {
          contract: IMAP_CONTRACT,
          letters: "w",
          mailboxId: parent,
          mode: "add",
          op: "setAcl",
          principalId: "perf-other-0",
          userId: "perf-other-0-user",
        }
      );
      expect(answer).not.toHaveProperty("refused");
    }
  );
};

/**
 * Renaming and destroying through Mailbox shares (ADR 0057 R9): a sharee holding `l r s k x t e` on
 * Family renames its child Trips, then destroys it with onDestroyRemoveEmails, its 50 Emails half
 * also in a Mailbox they cannot see, which only leave Trips; the owner does the same to a sibling
 * holding 50 others, half also there, for comparison.
 */
const mailboxShareRenameFlows = async () => {
  const name = "perf-mailbox-share-renames";
  const mail = await account(name);
  const sharee = { ...SHAREE, shareKinds: ["Mailbox"] };
  const [trips = "", theirs = ""] = await mail.inDb((db) => {
    seedUpdates(db, 1000, 1000);
    resetUpdates(db);
    db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) SELECT blobHash, size, 1, NULL FROM emails"
    );
    const store = new AccountStore(db);
    const family = store.createMailbox("Family").unwrap();
    const hidden = store.createMailbox("Not shared").unwrap();
    store
      .setMailboxShares(
        family,
        [{ letters: "lrskxte", principalId: "perf-sharee" }],
        {
          actor: {
            credential: null,
            principalId: name,
            role: "admin",
            userId: "owner",
          },
          targets: new Map([["perf-sharee", { userId: "perf-sharee-user" }]]),
        }
      )
      .unwrap();
    // Each copies Family's share.
    const kids = ["Trips", "Owner's trips"].map((kid) =>
      store.createMailbox(kid, family).unwrap()
    );
    for (const [i, kid] of kids.entries()) {
      for (const [j, id] of fifty(1 + i * 100).entries()) {
        store
          .setMailboxes(id, j < 25 ? [kid, hidden] : [kid], "system")
          .unwrap();
      }
    }
    db.run("DELETE FROM jobs");
    return kids;
  });
  // The jobs a share queues are the Account's alarm's to count: arm no alarm meanwhile.
  await runInDurableObject(mail.stub, (_object, state) => {
    state.storage.setAlarm = () => Promise.resolve();
  });
  // The instance's first write reads the PITR facts from R2 once (`Pitr.recoveryBeforeWrite`):
  // an owner's write outside the measures takes it.
  await mail.jmap(
    [["Email/set", { update: { "999": { "keywords/$flagged": true } } }, "0"]],
    owner
  );
  const set = async (caller: typeof ctx, args: Record<string, unknown>) => {
    const [[, done] = []] = await mail.jmap(
      [["Mailbox/set", args, "0"]],
      caller
    );
    expect(done?.notUpdated ?? null).toBeNull();
    expect(done?.notDestroyed ?? null).toBeNull();
  };
  table["Mailbox/set rename as a sharee"] = await measure(mail.probe, () =>
    set(sharee, { update: { [trips]: { name: "Holidays" } } })
  );
  table["Mailbox/set rename beside the sharee's, as the owner"] = await measure(
    mail.probe,
    () => set(owner, { update: { [theirs]: { name: "Owner's holidays" } } })
  );
  table[
    "Mailbox/set destroy with onDestroyRemoveEmails as a sharee: 50 Emails, half with hidden Memberships"
  ] = await measure(mail.probe, () =>
    set(sharee, { destroy: [trips], onDestroyRemoveEmails: true })
  );
  table[
    "Mailbox/set destroy with onDestroyRemoveEmails: 50 Emails, half in another Mailbox"
  ] = await measure(mail.probe, () =>
    set(owner, { destroy: [theirs], onDestroyRemoveEmails: true })
  );
};

/**
 * The Change cap's split (ADR 0033): 50 Changes every User sees, each with 9 own
 * `$seen` Changes of other Users beside it, the 9x of the Change-cap bench's team inbox. The owner's
 * and a Grant holder's Email/changes read the shared Changes and their own alone.
 */
const ownChangesFlows = async () => {
  const name = "perf-own-changes";
  const mail = await account(name);
  await seedMailboxAccount(mail.stub, 600, name);
  const [[, before] = []] = await mail.jmap(
    [["Email/get", { ids: [] }, "0"]],
    owner
  );
  const [[, grantBefore] = []] = await mail.jmap([
    ["Email/get", { ids: [] }, "0"],
  ]);
  await mail.inDb((db) => {
    const store = new AccountStore(db);
    for (let i = 1; i <= 50; i += 1) {
      store.setKeywords(String(i), ["$flagged"], [], "jmap").unwrap();
      for (let u = 0; u < 9; u += 1) {
        store
          .updateEmail(
            String(i),
            { addKeywords: ["$seen"] },
            "jmap",
            `reader-${u}`
          )
          .unwrap();
      }
    }
  });
  table["Email/changes as the owner: 50 Changes beside 450 other Users' own"] =
    await measure(mail.probe, async () => {
      const [[, changed] = []] = await mail.jmap(
        [["Email/changes", { sinceState: before?.state }, "0"]],
        owner
      );
      expect(changed?.updated).toHaveLength(50);
    });
  table[
    "Email/changes as a Grant holder: 50 Changes beside 450 other Users' own"
  ] = await measure(mail.probe, async () => {
    const [[, changed] = []] = await mail.jmap([
      ["Email/changes", { sinceState: grantBefore?.state }, "0"],
    ]);
    expect(changed?.updated).toHaveLength(50);
  });
};

/**
 * The cost of history: ten years of 20k events, one in twenty a weekly series without end, asked
 * for the last month. The prefilter reads every event whose envelope starts before the window's
 * end, so its rows grow with the years kept; this pins them.
 */
const availabilityHistoryFlow = async () => {
  const calendars = await account("perf-availability-history");
  await calendars.inDb((db) => {
    const store = new AccountStore(db);
    const calendarId = String(store.listCalendars()[0]?.id);
    for (let i = 0; i < 20_000; i += 1) {
      const day = new Date(Date.UTC(2016, 0, 1) + (i % 3650) * 86_400_000);
      store
        .createEvent(
          {
            calendarId,
            event: {
              duration: "PT1H",
              start: `${day.toISOString().slice(0, 10)}T${String(8 + (i % 10)).padStart(2, "0")}:00:00`,
              timeZone: ZONES[i % ZONES.length],
              title: `Meeting ${i}`,
              uid: `history-${i}`,
              ...(i % 20 === 0
                ? {
                    recurrenceRule: {
                      frequency: "weekly",
                      interval: 1 + (i % 3),
                    },
                  }
                : {}),
            },
          },
          { owner: true }
        )
        .unwrap();
    }
  });
  table["Principal/getAvailability: the last month of 10 years, 20k events"] =
    await measure(calendars.probe, async () => {
      const found = await calendars.rpc.availability(ctx, {
        implicit: false,
        utcEnd: Date.UTC(2026, 0, 1),
        utcStart: Date.UTC(2025, 11, 1),
      });
      expect(Array.isArray(found) && found.length).toBeGreaterThan(50);
    });
};

/**
 * Principal/getAvailability's Account half (JMAP Calendars §2.2): a month of busy time from one
 * Calendar of 10k events, a fifth of them recurring, as a Grant holder and as a sharee holding a
 * free/busy share of it, both expanded under one meter and merged.
 */
const availabilityFlows = async () => {
  const calendars = await account("perf-availability");
  const calendarId = await calendars.inDb((db) => {
    const store = new AccountStore(db);
    const id = String(store.listCalendars()[0]?.id);
    for (let i = 0; i < 10_000; i += 1) {
      store
        .createEvent({ calendarId: id, event: seededEvent(i) }, { owner: true })
        .unwrap();
    }
    return id;
  });
  const month = {
    implicit: false,
    utcEnd: Date.UTC(2025, 6, 1),
    utcStart: Date.UTC(2025, 5, 1),
  };
  table["Principal/getAvailability: a month of 10k events, a fifth recurring"] =
    await measure(calendars.probe, async () => {
      const found = await calendars.rpc.availability(ctx, month);
      expect(Array.isArray(found) && found.length).toBeGreaterThan(100);
    });
  await calendars.inDb((db) =>
    db.run(
      `INSERT INTO object_shares (kind, objectId, principalId, userId, rights, createdAt, changeId)
       VALUES ('Calendar', ?, 'p-sharee', 'sharee', '0', 0, 0)`,
      Number(calendarId)
    )
  );
  table[
    "Principal/getAvailability: a month of 10k events, as a free/busy sharee"
  ] = await measure(calendars.probe, async () => {
    const found = await calendars.rpc.availability(
      { ...ctx, principalId: "p-sharee", role: null, userId: "sharee" },
      month
    );
    expect(Array.isArray(found) && found.length).toBeGreaterThan(100);
  });
  await availabilityHistoryFlow();
};

/**
 * Outbound iTIP: an invitation to 50 created with sendSchedulingMessages (the event, and its
 * REQUEST written and queued, in one transaction), then the alarm slice that reserves the 50
 * recipients and sends it.
 */
const itipFlows = async () => {
  const name = "perf-itip";
  const itip = await account(name);
  await itip.rpc.applySettings(ctx, { ...settings, burstPerMinute: 100 });
  await runInDurableObject(itip.stub, (_object: Account, state) => {
    // The invitation's send job is the alarm slice's to count: arm no alarm meanwhile.
    state.storage.setAlarm = () => Promise.resolve();
  });
  const calendarId = await itip.inDb((db) => {
    const store = new AccountStore(db);
    store.createIdentity({ email: "me@example.org", name: "Me" }).unwrap();
    return String(store.listCalendars()[0]?.id);
  });
  const participants = Object.fromEntries(
    Array.from({ length: 50 }, (_, i) => [
      `a${i}`,
      {
        "@type": "Participant",
        calendarAddress: `mailto:r${i}@example.net`,
        expectReply: true,
        name: `Attendee ${i}`,
        participationStatus: "needs-action",
        roles: { attendee: true },
      },
    ])
  );
  table[
    "CalendarEvent/set create with 50 attendees and sendSchedulingMessages"
  ] = await measure(itip.probe, async () => {
    const { methodResponses } = (await itip.rpc.jmap(ctx, {
      methodCalls: [
        [
          "CalendarEvent/set",
          {
            accountId: name,
            create: {
              c: {
                ...seededEvent(1),
                calendarIds: { [calendarId]: true },
                organizerCalendarAddress: "mailto:me@example.org",
                participants: {
                  ...participants,
                  o: {
                    "@type": "Participant",
                    calendarAddress: "mailto:me@example.org",
                    participationStatus: "accepted",
                    roles: { owner: true },
                  },
                },
              },
            },
            sendSchedulingMessages: true,
          },
          "0",
        ],
      ],
      using: CALENDARS_USING,
    })) as { methodResponses: [string, Record<string, unknown>][] };
    expect(methodResponses[0]?.[1].created).toHaveProperty("c");
  });
  const sent: string[] = [];
  await runInDurableObject(itip.stub, (object: Account, state) => {
    // applySettings seeded the periodic jobs; the stopped clock would make them all due.
    durableObjectDb(state.storage).run("DELETE FROM jobs WHERE kind <> 'send'");
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      DIRECTORY: reserving,
      SEND: {
        send: (mail: EmailMessage) => {
          sent.push(mail.to);
          return Promise.resolve({ messageId: `accepted-${mail.to}` });
        },
      } as unknown as SendEmail,
    };
  });
  table["send alarm slice: 50 iTIP recipients"] = await measure(
    itip.probe,
    () => runAlarm(itip.stub)
  );
  expect(
    await itip.inDb((db) => db.exec("SELECT 1 FROM jobs WHERE kind = 'send'"))
  ).toEqual([]);
  expect(sent).toHaveLength(50);
};

/** Runs one `itip` job for a REQUEST from org@example.net, a Correspondent, to me@example.org. */
const itipJobRun = async (
  target: Awaited<ReturnType<typeof account>>,
  text: string
) => {
  await target.inDb((db) => {
    db.run("DELETE FROM jobs");
    enqueue(db, "itip", Date.now(), {
      auth: {
        cfSpamScore: null,
        dkim: "pass",
        dkimDomains: ["example.net"],
        dmarc: "pass",
        dmarcFrom: "example.net",
        dmarcPolicy: "reject",
        remoteIp: null,
        spf: "pass",
      },
      calendar: { method: "REQUEST", text },
      envelopeTo: "me@example.org",
      from: { email: "org@example.net", name: "Org" },
    });
  });
  await runAlarm(target.stub);
};

const itipInboundFlows = async () => {
  const name = "perf-itip-inbound";
  const target = await account(name);
  await target.rpc.applySettings(ctx, settings);
  await target.inDb((db) => {
    const store = new AccountStore(db);
    store.createIdentity({ email: "me@example.org", name: "Me" }).unwrap();
    store.recordContact("org@example.net");
  });
  const uids = () =>
    target.inDb((db) =>
      db
        .exec<{ uid: string }>("SELECT uid FROM calendar_events ORDER BY id")
        .map((row) => row.uid)
    );
  // Seeded through the same job, unmeasured: the series and its 500 overrides at SEQUENCE 0.
  await itipJobRun(
    target,
    itipRequest({ attendees: 2, instances: 500, sequence: 0, uid: "series" })
  );
  expect(await uids()).toEqual(["series"]);
  table["itip job: REQUEST update of a 500-override series"] = await measure(
    target.probe,
    () =>
      itipJobRun(
        target,
        itipRequest({
          attendees: 2,
          instances: 500,
          sequence: 1,
          uid: "series",
        })
      )
  );
  const series = await target.inDb((db) =>
    db.exec<{ title: string }>(
      "SELECT eventJson ->> '$.title' AS title FROM calendar_events WHERE uid = 'series'"
    )
  );
  expect(series).toEqual([{ title: "Series 1" }]);
  table["itip job: REQUEST with 500 participants"] = await measure(
    target.probe,
    () =>
      itipJobRun(
        target,
        itipRequest({ attendees: 499, instances: 0, sequence: 0, uid: "big" })
      )
  );
  expect(await uids()).toEqual(["series", "big"]);
};

const jobFlows = async () => {
  const jobs = await account("perf-jobs");
  await jobs.inDb((db) => seedBlobDeletion(db, 20_000, 50_000));
  table["blob delete job: one slice of a 20k backlog"] = await measure(
    jobs.probe,
    () => runAlarm(jobs.stub)
  );

  const bayes = await account("perf-bayes");
  await bayes.inDb((db) => seedBayesFlips(db, 200_000, 10));
  table["bayes train job: 10 label flips in a 200k-token model"] =
    await measure(bayes.probe, () => runAlarm(bayes.stub));
  expect(
    await bayes.inDb((db) =>
      db.exec("SELECT 1 FROM emails WHERE trainedAs = 'spam'")
    )
  ).toEqual([]);

  const reconcile = await account("perf-reconcile");
  await reconcile.inDb((db) => seedReconcileRoots(db, 0, 20_000));
  const page = Array.from({ length: 1000 }, (_, i) => rootHash(10_000 + i));
  table["reconcile: one middle page of 20k roots"] = await measure(
    reconcile.probe,
    () =>
      reconcile.inDb((db) =>
        reconcileSlice(
          db,
          meterBucket(listingBucket(page, true), reconcile.probe),
          "perf-reconcile",
          { after: rootHash(9999), cursor: "middle" },
          RECONCILE_NOW,
          1000
        )
      )
  );

  await sendSlice("perf-send", 0, "send alarm slice: 50 recipients");
  await sendSlice(
    "perf-send-queued",
    100,
    "send alarm slice: 50 recipients, 100 other jobs queued"
  );
  await submissionSend(
    "perf-send-submission",
    "Submission send: 50 recipients",
    false
  );
  await submissionSend(
    "perf-held",
    "held Submission release: 50 recipients",
    true
  );
  await heldCreate();
};

/**
 * Mailbox/set destroy with onDestroyRemoveEmails of a Mailbox of 600 delivered Emails in it alone:
 * the request removes one slice and the Mailbox, and each alarm of its job removes the next slice.
 */
const mailboxDestroyFlows = async () => {
  const doomed = await account("perf-mailbox-destroy");
  const label = await doomed.inDb((db) => {
    const store = new AccountStore(db);
    store.initialize("perf-mailbox-destroy");
    const id = store.createMailbox("Bulk").unwrap();
    for (let i = 0; i < 600; i += 1) {
      store
        .deliver(
          parseDelivery(
            message(
              `From: sender@example.net\nTo: me@example.org\nSubject: bulk ${i}`,
              `body of message ${i} with some words to index`
            ),
            { from: "sender@example.net", to: "me@example.org" },
            `bulk-${i}`,
            new Date().toISOString()
          ),
          { keywords: [], mailboxIds: [id] }
        )
        .unwrap();
    }
    db.run("DELETE FROM jobs");
    return id;
  });
  table["Mailbox/set destroy with onDestroyRemoveEmails: 600 Emails"] =
    await measure(doomed.probe, async () => {
      await doomed.jmap([
        ["Mailbox/set", { destroy: [label], onDestroyRemoveEmails: true }, "0"],
      ]);
      // The job's alarm runs below, measured on its own.
      await runInDurableObject(doomed.stub, (_object, state) =>
        state.storage.deleteAlarm()
      );
    });
  // The purge job the request queued waits: past the alarm clock, which every other job is due by.
  await doomed.inDb((db) =>
    db.run(
      "UPDATE jobs SET dueAt = ? WHERE kind = ?",
      ALARM_CLOCK + 86_400_000,
      FTS_PURGE_JOB
    )
  );
  table["mailbox destroy job: one slice"] = await measure(doomed.probe, () =>
    runAlarm(doomed.stub)
  );
  expect(
    await doomed.inDb((db) =>
      db.exec(
        "SELECT count(*) AS n FROM memberships WHERE mailboxId = ?",
        Number(label)
      )
    )
  ).toEqual([{ n: 100 }]);
  // The full-text rows of the 500 Emails both slices destroyed, delivered with their text: the
  // purge job's run, due now, alone.
  await doomed.inDb((db) => {
    db.run(
      "UPDATE jobs SET dueAt = CASE kind WHEN ? THEN 0 ELSE ? END",
      FTS_PURGE_JOB,
      ALARM_CLOCK + 86_400_000
    );
  });
  table["fts purge job: one slice, 500 delivered Emails"] = await measure(
    doomed.probe,
    () => runAlarm(doomed.stub)
  );
  expect(
    await doomed.inDb((db) => db.exec("SELECT count(*) AS n FROM stale_fts"))
  ).toEqual([{ n: 0 }]);
};

const measuredDirectory = async () => {
  const stub = bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("perf"));
  const probe = await meterObject(stub);
  const secret = await runInDurableObject(
    stub,
    async (object: Directory, state) => {
      (object as unknown as { env: Env }).env.INTERNAL_MARKER = MARKER;
      const store = new DirectoryStore(directoryDb(state.storage));
      const domain = store.addDomain("example.com", "zone").unwrap();
      for (const status of ["routing", "routed"] as const) {
        store.recordDomainStep(domain.id, { name: status, status }).unwrap();
      }
      const created = store
        .createUser({ address: "owner@example.com" })
        .unwrap();
      store.addAddress("alias@example.com", created.account.id).unwrap();
      store
        .putShareToken({
          accountId: created.account.id,
          expiresAt: Date.now() + 86_400_000,
          shareId: "share-1",
          token: "perf-share-token",
        })
        .unwrap();
      store
        .recordOutbound({
          accountId: created.account.id,
          providerMessageId: "perf-message",
          recipient: "friend@example.net",
          submissionId: "submission-1",
        })
        .unwrap();
      const password = await newAppPassword();
      store.createAppPassword(created.user.id, "perf", password.hash).unwrap();
      return password.secret;
    }
  );
  const rpc = stub as unknown as PushDirectoryRpc;
  table["Session: credential and server settings"] = await measure(
    probe,
    async () => {
      expect(await rpc.verifyCredential(ctx, secret)).not.toBeNull();
      await rpc.serverSettings(ctx);
    }
  );
  // Object shares (ADR 0031): a User 20 other Users share an Address book with, all subscribed.
  const sharee = await runInDurableObject(stub, async (_object, state) => {
    // Ids that rise: the sharee, made first, then always has a later Account id beside it, so the
    // index seek for its Addresses reads the next entry too. A random id is the last one in 22.
    let made = 0;
    const store = new DirectoryStore(directoryDb(state.storage), {
      newId: () => {
        made += 1;
        return String(made).padStart(26, "0");
      },
    });
    const created = store
      .createUser({ address: "sharee@example.com" })
      .unwrap();
    for (let n = 0; n < 20; n += 1) {
      const sharer = store
        .createUser({ address: `sharer${n}@example.com` })
        .unwrap();
      store
        .setShareEdge(sharer.account.id, created.account.id, {
          kinds: ["AddressBook"],
          subscribed: true,
        })
        .unwrap();
    }
    const password = await newAppPassword();
    store.createAppPassword(created.user.id, "perf", password.hash).unwrap();
    return password.secret;
  });
  table["Session GET with 20 shared Accounts: credential and server settings"] =
    await measure(probe, async () => {
      const caller = await rpc.verifyCredential(ctx, sharee);
      expect(Object.keys(caller?.shares ?? {})).toHaveLength(20);
      await rpc.serverSettings(ctx);
    });
  table["Directory recipient lookup"] = await measure(probe, async () => {
    expect(await rpc.resolveRecipient(ctx, "alias@example.com")).not.toBeNull();
  });
  table["Directory share link lookup"] = await measure(probe, async () => {
    expect(await rpc.resolveShareToken(ctx, "perf-share-token")).not.toBeNull();
  });
  table["Directory outbound event lookup"] = await measure(probe, async () => {
    expect(await rpc.resolveOutbound(ctx, "perf-message")).not.toBeNull();
  });
};

/**
 * The Directory's list behind Principal/query (ADR 0031) for one of 500 Users on one Domain, under
 * the default `domain` visibility: the edge then pages and renders it without the Directory.
 */
const measuredPrincipals = async () => {
  const stub = bindings.DIRECTORY.get(
    bindings.DIRECTORY.idFromName("perf-principals")
  );
  const probe = await meterObject(stub);
  const users = await runInDurableObject(stub, (object: Directory, state) => {
    (object as unknown as { env: Env }).env.INTERNAL_MARKER = MARKER;
    const store = new DirectoryStore(directoryDb(state.storage));
    const domain = store.addDomain("example.org", "zone").unwrap();
    for (const status of ["routing", "routed"] as const) {
      store.recordDomainStep(domain.id, { name: status, status }).unwrap();
    }
    const ids = Array.from(
      { length: 500 },
      (_, n) =>
        store
          .createUser({
            address: `user${String(n).padStart(3, "0")}@example.org`,
            displayName: `User ${n}`,
          })
          .unwrap().user
    );
    return ids;
  });
  const viewer = users[250]?.id ?? "";
  const rpc = stub as unknown as PushDirectoryRpc;
  table["Principal/query of 500 Users: Directory list"] = await measure(
    probe,
    async () => {
      expect(await rpc.listPrincipals(ctx, viewer)).toHaveLength(500);
    }
  );
  table["Directory share targets: 500 Users"] = await measure(
    probe,
    async () => {
      expect(
        await rpc.shareTargets(
          ctx,
          viewer,
          users.map((user) => user.personalAccountId)
        )
      ).toEqual(
        Object.fromEntries(
          users.map((user) => [user.personalAccountId, user.id])
        )
      );
    }
  );
};

const directoryFlows = async () => {
  // Only the live Directory answers: each flow's object is, until the flow ends.
  for (const [name, flow] of [
    ["perf", measuredDirectory],
    ["perf-principals", measuredPrincipals],
  ] as const) {
    bindings.DIRECTORY_NAME = name;
    try {
      await flow();
    } finally {
      delete bindings.DIRECTORY_NAME;
    }
  }
};

/**
 * A Session GET through the Worker on a warm isolate, counted in the Directory: the credential and
 * the server settings come from the isolate's caches.
 */
const warmSessionFlow = async () => {
  const stub = bindings.DIRECTORY.get(
    bindings.DIRECTORY.idFromName("directory")
  );
  const probe = await meterObject(stub);
  const secret = await runInDurableObject(
    stub,
    async (object: Directory, state) => {
      (object as unknown as { env: Env }).env.INTERNAL_MARKER = MARKER;
      const store = new DirectoryStore(directoryDb(state.storage));
      const domain = store.addDomain("example.net", "zone").unwrap();
      for (const status of ["routing", "routed"] as const) {
        store.recordDomainStep(domain.id, { name: status, status }).unwrap();
      }
      const created = store
        .createUser({ address: "session@example.net" })
        .unwrap();
      // A used Account: a Session places one never used (ADR 0013,
      // docs/adr/0013-durable-object-placement.md).
      store
        .recordPlacement(created.account.id, {
          at: 1,
          colo: "MRS",
          continent: "EU",
          via: "jmap",
        })
        .unwrap();
      const password = await newAppPassword();
      store.createAppPassword(created.user.id, "perf", password.hash).unwrap();
      return password.secret;
    }
  );
  // Every Directory and Account call the Worker makes is counted, SQL or not.
  const calls = { count: 0 };
  const workerEnv = {
    ...bindings,
    ACCOUNT: counted(bindings.ACCOUNT, calls),
    DIRECTORY: counted(bindings.DIRECTORY, calls),
    INTERNAL_MARKER: MARKER,
  };
  const session = async () => {
    const execution = createExecutionContext();
    const response = await worker.fetch(
      new Request("https://mail.example.net/.well-known/jmap", {
        headers: { authorization: `Bearer ${secret}` },
      }),
      workerEnv,
      execution
    );
    await waitOnExecutionContext(execution);
    expect(response.status).toBe(200);
  };
  await session();
  expect(calls.count).toBe(2);
  table["Session GET on a warm isolate: Directory work"] = await measure(
    probe,
    session
  );
  // The warm request makes no Durable Object call at all.
  expect(calls.count).toBe(2);
};

/** Each difference from the pinned table beyond the tolerance, worse first. */
const compare = (expected: Record<string, Work>) => {
  const worse: string[] = [];
  const better: string[] = [];
  for (const [flow, work] of Object.entries(table)) {
    const budget = expected[flow];
    if (!budget) {
      worse.push(`${flow}: not pinned`);
      continue;
    }
    for (const [metric, value] of Object.entries(work)) {
      const limit = budget[metric as keyof Work];
      const line = `${flow}: ${metric} ${value}, pinned ${limit}`;
      if (value > Math.floor(limit * (1 + TOLERANCE))) {
        worse.push(line);
      } else if (value < Math.ceil(limit * (1 - TOLERANCE))) {
        better.push(line);
      }
    }
  }
  for (const flow of Object.keys(expected)) {
    if (!(flow in table)) {
      worse.push(`${flow}: pinned but not measured`);
    }
  }
  return { better, worse };
};

// Every pinned flow runs in this one test, about 15 s alone; the 30 s default only stops a hang, and
// a loaded machine doubled it (2026-10-21). Work is counted, never timed.
const BUDGET_RUN_TIMEOUT_MS = 120_000;

test(
  "hot paths stay within their pinned work budgets",
  async () => {
    await requestFlows();
    await mailFlows();
    await bulwarkFlows();
    await ownSeenFlows();
    await keywordFlows();
    await textFlows();
    await lookupFlows();
    await threadFlows();
    await imapSessionFlows();
    await pushHubFlows();
    await imapWriteFlows();
    await imapAcrossFlows();
    await imapCompressFlow();
    await imapSearchFlows();
    await searchFlows();
    await inboundFlows();
    await sieveFlows();
    await importFlows();
    await streamedImportFlow();
    await storedFlows();
    await pulledImportFlow();
    await jobFlows();
    await mailboxDestroyFlows();
    await mdnFlows();
    await smtpFlows();
    await smtpSessionFlows();
    await httpSubmitFlows();
    await contactsFlows();
    await shareNotificationFlow();
    await calendarFlows();
    await calendarShareFlows();
    await mailboxShareFlows();
    await mailboxShareWriteFlows();
    await mailboxShareMoveFlows();
    await mailboxShareDestroyFlows();
    await mailboxShareCreateFlows();
    await mailboxShareChildFlows();
    await mailboxShareRenameFlows();
    await ownChangesFlows();
    await availabilityFlows();
    await itipFlows();
    await itipInboundFlows();
    await directoryFlows();
    await warmSessionFlow();

    if (bindings.PERF_PIN === "1") {
      await expect(`${JSON.stringify(table, null, 2)}\n`).toMatchFileSnapshot(
        "../../perf-budgets.json"
      );
      return;
    }
    const { better, worse } = compare(pinned as Record<string, Work>);
    if (better.length > 0) {
      // oxlint-disable-next-line no-console -- the hint is the point
      console.warn(
        `Below the pinned budgets; re-pin with \`bun run perf:pin\` and say why in the commit:\n${better.join("\n")}`
      );
    }
    expect(worse, "more work than pinned in perf-budgets.json").toEqual([]);
  },
  BUDGET_RUN_TIMEOUT_MS
);

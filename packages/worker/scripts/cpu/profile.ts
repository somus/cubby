// Host CPU profile of the delivery and JMAP read paths on real-world-shaped mail (corpus.ts), over
// node:sqlite. Build and run with `bun packages/worker/scripts/cpu/run.ts <scenario>`; wall time
// here is host time, which a Durable Object cannot show (Date.now() advances only across I/O).
// Cases run one after another so their timings do not overlap.
/* oxlint-disable no-await-in-loop -- each round is timed alone */
import { writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";

import { handleRequest } from "@cubby/jmap";
import { parseDeliverySafe } from "@cubby/mime";
import type { DeliveryRecord } from "@cubby/model";
import { compile, serialize } from "@cubby/sieve";
import { tokenize } from "@cubby/spam";

import { account, config } from "../../../jmap/test/harness";
import type { Account } from "../../../jmap/test/harness";
import { deliverMessage, peekActiveSieve } from "../../src/account/delivery";
import { migrateAccount } from "../../src/account/persistence";
import { spamInputs } from "../../src/account/spam-inputs";
import { traceCalls, traceResponse } from "../../src/account/trace";
import type { AccountSettings, InboundEnvelope } from "../../src/contracts";
import { sha256Base32 } from "../../src/encoding";
import { corpus } from "./corpus";
import type { CorpusMessage } from "./corpus";

const SEED_EMAILS = Number(process.env.SEED ?? 20_000);
const ROUNDS = Number(process.env.ROUNDS ?? 20);

const SETTINGS: AccountSettings = {
  addresses: ["me@example.org"],
  burstPerMinute: 20,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 50e9,
  quotaSoftBytes: 40e9,
  sendingDomains: ["example.org"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};

/** A script of the shape users write: list routing, sender rules, a body test, flags. */
const SIEVE = `require ["fileinto", "mailbox", "imap4flags", "body", "variables", "envelope", "spamtest", "relational", "comparator-i;ascii-numeric"];
if header :contains "List-Id" "news.example.com" { fileinto :create "Newsletters"; stop; }
if address :domain :is "from" ["corp.example", "firm.example"] { addflag "\\\\Flagged"; }
if header :matches "subject" "*invoice*" { fileinto :create "Finance"; stop; }
if spamtest :value "ge" :comparator "i;ascii-numeric" "8" { fileinto "Junk"; stop; }
if anyof (address :is "from" "boss@corp.example", envelope :domain :is "from" "vip.example") { addflag "$important"; }
if body :text :contains ["wire transfer", "gift card"] { addflag "$suspect"; }
if header :contains ["X-Mailer", "User-Agent"] "Bulk" { fileinto :create "Bulk"; stop; }
`;

const MIX: Record<string, number> = {
  "attachment-10mb": 3,
  "attachment-25mb": 1,
  "many-recipients": 2,
  "newsletter-html": 25,
  "plain-small": 30,
  "related-inline-images": 8,
  shift_jis: 5,
  "thread-reply-quoted": 21,
  "windows-1251": 5,
};

const median = (values: number[]): number => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

const ms = (n: number) => n.toFixed(2);

let unique = 0;
const parsed = (m: CorpusMessage, hash = `h${(unique += 1)}`): DeliveryRecord =>
  parseDeliverySafe(
    m.raw,
    { from: "sender@example.net", to: "me@example.org" },
    hash,
    new Date(Date.UTC(2026, 9, 1) + unique * 60_000).toISOString(),
    { trustAuth: true }
  ).record;

/** Host time per SQL statement text, which a CPU profile shows only as the adapter's native call. */
const sqlTime = new Map<string, { calls: number; ms: number }>();
const timeStatements = (a: Account): void => {
  const db = a.db as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of ["exec", "run"]) {
    const original = db[method] as (...args: unknown[]) => unknown;
    db[method] = (...args: unknown[]) => {
      const t = performance.now();
      try {
        return original(...args);
      } finally {
        const key = String(args[0]).replaceAll(/\s+/gu, " ").slice(0, 110);
        const entry = sqlTime.get(key) ?? { calls: 0, ms: 0 };
        entry.calls += 1;
        entry.ms += performance.now() - t;
        sqlTime.set(key, entry);
      }
    };
  }
};
const printStatements = (): void => {
  if (sqlTime.size === 0) {
    return;
  }
  const all = [...sqlTime.values()].reduce((sum, e) => sum + e.ms, 0);
  console.log(`SQL host time ${ms(all)} ms, top statements:`);
  for (const [key, e] of [...sqlTime]
    .toSorted((x, y) => y[1].ms - x[1].ms)
    .slice(0, 15)) {
    console.log(
      `${ms(e.ms).padStart(9)} ms ${String(e.calls).padStart(6)}x  ${key}`
    );
  }
  sqlTime.clear();
};

/** An Account with `SEED_EMAILS` Emails cycling through the small corpus, threads among them. */
const seeded = (messages: CorpusMessage[]): Account => {
  const a = account("a1", "admin");
  migrateAccount(a.db);
  a.db.run(
    `INSERT INTO sieve_scripts (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange)
     VALUES ('active', NULL, ?, ?, 1, 1, 1)`,
    SIEVE,
    serialize(compile(SIEVE).unwrap())
  );
  // A trained model, as an Account that has filed some spam has.
  a.db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50000)
     INSERT INTO bayes_tokens (token, spamCount, hamCount, updatedAt)
     SELECT printf('body:w%06d', i), i % 7, i % 5, i FROM n`
  );
  // A mailbox's mix, in percent: mostly personal mail, replies and newsletters.
  const base = messages.flatMap((m) => {
    const entry = { m, record: parsed(m, "base") };
    return Array.from({ length: MIX[m.name] ?? 1 }, () => entry);
  });
  if (process.env.BAYES_READY === "1") {
    // Past bayesMinDocs of each class, with counts for every token the corpus has.
    a.db.run(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('bayes_ham_docs', 400), ('bayes_spam_docs', 300)"
    );
    const tokens = new Set(
      messages.flatMap((m) => tokenize(parsed(m, "tokens")))
    );
    for (const [i, token] of [...tokens].entries()) {
      a.db.run(
        "INSERT OR IGNORE INTO bayes_tokens (token, spamCount, hamCount, updatedAt) VALUES (?, ?, ?, 1)",
        token,
        i % 40,
        (i * 7) % 50
      );
    }
  }
  const inbox = a.role("inbox");
  for (let i = 0; i < SEED_EMAILS; i += 1) {
    const { m, record } = base[i % base.length] as (typeof base)[number];
    const hash = `seed${i}`;
    a.blobs.messages.set(hash, m.raw);
    const parent = i >= 10 && i % 4 === 0 ? `<seed${i - 7}@example.net>` : null;
    const r: DeliveryRecord = {
      ...record,
      blobHash: hash,
      inReplyTo: parent === null ? [] : [parent.slice(1, -1)],
      messageId: [`seed${i}@example.net`],
      receivedAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
      references: parent === null ? [] : [parent.slice(1, -1)],
      subject:
        parent === null
          ? `${record.subject} #${i}`
          : `Re: ${record.subject} #${i - 7}`,
    };
    const keywords = [
      ...(i % 2 === 0 ? ["$seen"] : []),
      ...(i % 50 === 0 ? ["$label:red"] : []),
    ];
    a.store.deliver(r, { keywords, mailboxIds: [inbox] }).unwrap();
  }
  if (process.env.SQL_TIMING === "1") {
    timeStatements(a);
  }
  return a;
};

/** One JMAP request as the Account DO and the Worker run it, timed by phase. */
const phases = { clone: 0, handle: 0, serialize: 0, trace: 0 };
const jmap = async (a: Account, calls: unknown[]) => {
  const body = {
    methodCalls: calls,
    using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  };
  let t = performance.now();
  traceCalls(body);
  phases.trace += performance.now() - t;
  t = performance.now();
  const result = await handleRequest(
    JSON.stringify(body),
    { account: (id) => (id === a.id ? a.binding : null), sessionState: "1" },
    config()
  );
  phases.handle += performance.now() - t;
  t = performance.now();
  const value = result.isOk() ? result.value : result.error;
  traceResponse(value);
  phases.trace += performance.now() - t;
  // The RPC return is a structured clone; the Worker then serializes the response.
  t = performance.now();
  const cloned = structuredClone(value);
  phases.clone += performance.now() - t;
  t = performance.now();
  const text = JSON.stringify(cloned);
  phases.serialize += performance.now() - t;
  return {
    bytes: text.length,
    value: value as {
      methodResponses: [string, Record<string, unknown>, string][];
    },
  };
};

const LIST_PROPERTIES = [
  "id",
  "threadId",
  "mailboxIds",
  "keywords",
  "size",
  "receivedAt",
  "sentAt",
  "from",
  "to",
  "cc",
  "subject",
  "preview",
  "hasAttachment",
  "blobId",
];
const OPEN_PROPERTIES = [
  "id",
  "threadId",
  "mailboxIds",
  "keywords",
  "size",
  "receivedAt",
  "sentAt",
  "from",
  "to",
  "cc",
  "bcc",
  "replyTo",
  "subject",
  "preview",
  "textBody",
  "htmlBody",
  "bodyValues",
  "hasAttachment",
  "attachments",
  "messageId",
  "inReplyTo",
  "references",
  "headers",
  "bodyStructure",
  "blobId",
];

const listCalls = (inbox: string, limit: number) => [
  [
    "Email/query",
    {
      accountId: "a1",
      calculateTotal: true,
      filter: { inMailbox: inbox },
      limit,
      position: 0,
      sort: [{ isAscending: false, property: "receivedAt" }],
    },
    "0",
  ],
  [
    "Email/get",
    {
      "#ids": { name: "Email/query", path: "/ids", resultOf: "0" },
      accountId: "a1",
      properties: LIST_PROPERTIES,
    },
    "1",
  ],
  [
    "Thread/get",
    {
      "#ids": { name: "Email/get", path: "/list/*/threadId", resultOf: "1" },
      accountId: "a1",
    },
    "2",
  ],
];

const openCall = (id: string) => [
  [
    "Email/get",
    {
      accountId: "a1",
      bodyProperties: [
        "partId",
        "blobId",
        "size",
        "name",
        "type",
        "charset",
        "disposition",
        "cid",
        "language",
        "location",
        "subParts",
      ],
      fetchAllBodyValues: true,
      fetchHTMLBodyValues: true,
      fetchTextBodyValues: true,
      ids: [id],
      maxBodyValueBytes: 1_000_000,
      properties: OPEN_PROPERTIES,
    },
    "0",
  ],
];

/** Bulwark 1.16.0's `getEmail` as its bundle sends it: the default bodyProperties. */
const bulwarkOpenCall = (id: string) => [
  [
    "Email/get",
    {
      accountId: "a1",
      fetchAllBodyValues: true,
      fetchHTMLBodyValues: true,
      fetchTextBodyValues: true,
      ids: [id],
      maxBodyValueBytes: 1_000_000,
      properties: OPEN_PROPERTIES,
    },
    "0",
  ],
];

const labelCalls = () =>
  ["red", "orange", "yellow", "green", "blue", "purple", "gray"].flatMap(
    (label, i) => [
      [
        "Email/query",
        {
          accountId: "a1",
          calculateTotal: true,
          filter: {
            conditions: [
              { hasKeyword: `$label:${label}` },
              { inMailboxOtherThan: ["99", "98"] },
            ],
            operator: "AND",
          },
          limit: 1,
        },
        `total_${i}`,
      ],
      [
        "Email/query",
        {
          accountId: "a1",
          calculateTotal: true,
          filter: {
            conditions: [
              { hasKeyword: `$label:${label}` },
              { notKeyword: "$seen" },
              { inMailboxOtherThan: ["99", "98"] },
            ],
            operator: "AND",
          },
          limit: 1,
        },
        `unread_${i}`,
      ],
    ]
  );

const searchCalls = (text: string) => {
  const filter = {
    conditions: [{ text }, { inMailboxOtherThan: ["99", "98"] }],
    operator: "AND",
  };
  return [
    [
      "Email/query",
      {
        accountId: "a1",
        calculateTotal: true,
        filter,
        limit: 25,
        position: 0,
        sort: [{ isAscending: false, property: "receivedAt" }],
      },
      "0",
    ],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "0" },
        accountId: "a1",
        properties: LIST_PROPERTIES,
      },
      "1",
    ],
    [
      "SearchSnippet/get",
      {
        "#emailIds": { name: "Email/query", path: "/ids", resultOf: "0" },
        accountId: "a1",
        filter,
      },
      "snippets",
    ],
  ];
};

const report = (label: string, samples: number[], extra = "") =>
  console.log(
    `${label.padEnd(34)} median ${ms(median(samples)).padStart(8)} ms  min ${ms(Math.min(...samples)).padStart(8)} ms ${extra}`
  );

const resetPhases = () => {
  phases.clone = 0;
  phases.handle = 0;
  phases.serialize = 0;
  phases.trace = 0;
};
const printPhases = (n: number) =>
  console.log(
    `  per request: handle ${ms(phases.handle / n)} trace ${ms(phases.trace / n)} clone ${ms(phases.clone / n)} serialize ${ms(phases.serialize / n)} ms`
  );

/** With PROFILE=<file>, a V8 CPU profile of the measured part only, without setup and seeding. */
const session = process.env.PROFILE ? new Session() : null;
const startProfile = async (): Promise<void> => {
  if (session) {
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: 100 });
    await session.post("Profiler.start");
  }
};
const stopProfile = async (): Promise<void> => {
  if (session) {
    const { profile } = await session.post("Profiler.stop");
    writeFileSync(process.env.PROFILE as string, JSON.stringify(profile));
    session.disconnect();
  }
};

const scenarios: Record<string, (messages: CorpusMessage[]) => Promise<void>> =
  {
    /** The Account DO's half: spam inputs, the active script, scoring, Sieve and the store write. */
    async deliver(messages) {
      const a = seeded(messages);
      const envelope: InboundEnvelope = {
        mailFrom: "sender@example.net",
        rcptTo: "me@example.org",
        retry: false,
      };
      const records = messages.map((m) => ({ m, record: parsed(m) }));
      console.log(`seeded ${SEED_EMAILS}`);
      await startProfile();
      for (const { m, record } of records) {
        const times: number[] = [];
        for (let i = 0; i < ROUNDS * 2; i += 1) {
          const hash = `d${(unique += 1)}`;
          a.blobs.messages.set(hash, m.raw);
          const r: DeliveryRecord = {
            ...record,
            blobHash: hash,
            messageId: [`${hash}@example.net`],
          };
          const t = performance.now();
          const active = peekActiveSieve(a.store);
          const inputs = await spamInputs(
            r,
            "inbound",
            (offset, length) => a.blobs.readRange(hash, offset, length),
            null,
            "req"
          );
          const result = deliverMessage(
            a.db,
            a.store,
            r,
            envelope,
            SETTINGS,
            Date.now(),
            undefined,
            { inputs, script: active?.script }
          );
          times.push(performance.now() - t);
          if (result.outcome === "reject") {
            throw new Error("rejected");
          }
        }
        report(`deliver ${m.name}`, times);
        printStatements();
      }
    },

    /** The Worker's half of a delivery: hash, parse, and the record's trip over RPC. */
    async parse(messages) {
      await startProfile();
      for (const m of messages) {
        const hash: number[] = [];
        const parse: number[] = [];
        const clone: number[] = [];
        const rounds =
          m.raw.length > 5e6 ? Math.max(3, ROUNDS / 4) : ROUNDS * 5;
        for (let i = 0; i < rounds; i += 1) {
          let t = performance.now();
          const h = await sha256Base32(m.raw);
          hash.push(performance.now() - t);
          t = performance.now();
          const { record } = parseDeliverySafe(
            m.raw,
            { from: "s@example.net", to: "me@example.org" },
            h,
            new Date().toISOString(),
            { trustAuth: true }
          );
          parse.push(performance.now() - t);
          t = performance.now();
          structuredClone(record);
          clone.push(performance.now() - t);
        }
        report(
          `parse ${m.name} (${(m.raw.length / 1024).toFixed(0)} KiB)`,
          parse,
          `hash ${ms(median(hash))} clone ${ms(median(clone))}`
        );
      }
    },

    /** Bulwark's mailbox list, its label counts, opening each kind of message, search, marking read. */
    async read(messages) {
      const a = seeded(messages);
      const inbox = a.role("inbox");
      const opened = messages.map((m) => {
        const hash = `open-${m.name}`;
        a.blobs.messages.set(hash, m.raw);
        return {
          id: a.store
            .deliver(parsed(m, hash), { keywords: [], mailboxIds: [inbox] })
            .unwrap().emailId,
          m,
        };
      });
      console.log(`seeded ${SEED_EMAILS}`);
      await startProfile();
      const cases = process.env.CASES?.split(",");
      const run = async (
        label: string,
        calls: () => unknown[],
        rounds = ROUNDS
      ) => {
        if (cases && !cases.some((c) => label.startsWith(c))) {
          return;
        }
        const times: number[] = [];
        let bytes = 0;
        resetPhases();
        for (let i = 0; i < rounds; i += 1) {
          const t = performance.now();
          const { bytes: size, value } = await jmap(a, calls());
          times.push(performance.now() - t);
          bytes = size;
          for (const [name, args] of value.methodResponses) {
            if (name === "error") {
              throw new Error(`${label}: ${JSON.stringify(args)}`);
            }
          }
        }
        report(label, times, `response ${(bytes / 1024).toFixed(0)} KiB`);
        printPhases(rounds);
        printStatements();
      };
      // The fixed cost of a request: Bulwark's state probe and its Mailbox list.
      await run(
        "small: state probe",
        () => [
          [
            "Mailbox/get",
            { accountId: "a1", ids: null, properties: ["id"] },
            "m",
          ],
          ["Email/get", { accountId: "a1", ids: [], properties: ["id"] }, "e"],
        ],
        ROUNDS * 50
      );
      await run(
        "small: Mailbox/get",
        () => [["Mailbox/get", { accountId: "a1" }, "0"]],
        ROUNDS * 50
      );
      await run("list 300 (Bulwark)", () => listCalls(inbox, 300));
      await run("list 50", () => listCalls(inbox, 50));
      await run("label counts (14 queries)", labelCalls);
      await run("search + snippets", () => searchCalls("budget"));
      // Open the newest copy of each corpus message.
      for (const { id, m } of opened) {
        await run(
          `open ${m.name}`,
          () => openCall(id),
          m.raw.length > 5e6 ? 5 : ROUNDS
        );
      }
      for (const { id, m } of opened) {
        await run(
          `bulwark open ${m.name}`,
          () => bulwarkOpenCall(id),
          m.raw.length > 5e6 ? 5 : ROUNDS
        );
      }
      // Bulwark marks a message read, then asks for the changes since the state it last saw.
      const probe = await jmap(a, [
        ["Email/get", { accountId: "a1", ids: [], properties: ["id"] }, "0"],
      ]);
      const state = probe.value.methodResponses[0]?.[1].state as string;
      let n = 0;
      await run("mark read + changes", () => [
        [
          "Email/set",
          {
            accountId: "a1",
            update: { [String((n += 2) - 1)]: { "keywords/$seen": true } },
          },
          "0",
        ],
        [
          "Email/changes",
          { accountId: "a1", maxChanges: 200, sinceState: state },
          "1",
        ],
      ]);
    },
  };

const name = process.argv[2] ?? "parse";
const scenario = scenarios[name];
if (!scenario) {
  throw new Error(
    `unknown scenario ${name}: ${Object.keys(scenarios).join(", ")}`
  );
}
const only = process.env.ONLY;
const all = corpus();
await scenario(
  only ? all.filter((m) => only.split(",").includes(m.name)) : all
);
await stopProfile();

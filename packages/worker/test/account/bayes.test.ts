import type { DeliveryRecord } from "@cubby/model";
import { compile, serialize } from "@cubby/sieve";
import { meterBayes, score } from "@cubby/spam";
import type { BayesMeter } from "@cubby/spam";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { AccountStore, BAYES_TRAIN_JOB, migrate } from "@cubby/store";
import type { EmailPatch } from "@cubby/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { bayesStore, TRAIN_PER_RUN } from "../../src/account/bayes";
import { contactsReader } from "../../src/account/contacts";
import { deliverMessage } from "../../src/account/delivery";
import { runJobs } from "../../src/account/jobs";
import type { JobContext } from "../../src/account/jobs";
import { migrateAccount } from "../../src/account/persistence";
import type { AccountSettings } from "../../src/contracts";
import { noMetrics } from "../../src/metrics/points";

let opened: NodeDb[] = [];

const setup = (
  now = 1000
): { db: NodeDb; store: ReturnType<typeof bayesStore> } => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  return { db, store: bayesStore(new AccountStore(db), () => now) };
};

afterEach(() => {
  for (const db of opened) {
    db.close();
  }
  opened = [];
  vi.restoreAllMocks();
});

/** The row count kept in `meta` beside the table's real count. */
const tokenRows = (db: NodeDb) => ({
  counted:
    db.exec<{ n: number }>("SELECT count(*) AS n FROM bayes_tokens")[0]?.n ?? 0,
  stored: Number(
    db.exec<{ value: number }>(
      "SELECT value FROM meta WHERE key = 'bayes_token_rows'"
    )[0]?.value
  ),
});

describe("bayesStore", () => {
  it("updates distinct token counts and document totals for both labels", () => {
    const { db, store } = setup();

    store.increment(["offer", "offer", "deal"], "spam", 1);
    store.increment(["offer", "friend"], "ham", 1);

    expect(store.counts(["offer", "deal", "friend", "missing"])).toEqual(
      new Map([
        ["deal", { ham: 0, spam: 1 }],
        ["friend", { ham: 1, spam: 0 }],
        ["offer", { ham: 1, spam: 1 }],
      ])
    );
    expect(store.totals()).toEqual({ hamDocs: 1, spamDocs: 1 });
    expect(
      db.exec<{ token: string; updatedAt: number }>(
        "SELECT token, updatedAt FROM bayes_tokens ORDER BY token"
      )
    ).toEqual([
      { token: "deal", updatedAt: 1000 },
      { token: "friend", updatedAt: 1000 },
      { token: "offer", updatedAt: 1000 },
    ]);
  });

  it("clamps untraining at zero and deletes the rows it empties, across SQL chunks", () => {
    const { db, store } = setup(2000);
    const tokens = Array.from({ length: 95 }, (_, index) => `token-${index}`);

    store.increment(tokens, "spam", 1);
    expect(store.counts(tokens)).toHaveLength(95);
    store.increment(tokens, "spam", -1);
    store.increment(tokens, "spam", -1);

    expect(store.totals()).toEqual({ hamDocs: 0, spamDocs: 0 });
    expect(store.counts(tokens).size).toBe(0);
    expect(tokenRows(db)).toEqual({ counted: 0, stored: 0 });
  });

  it("untrains only tokens that exist, keeping a row another label still counts", () => {
    const { db, store } = setup();

    store.increment(["offer", "deal"], "spam", 1);
    store.increment(["offer"], "ham", 1);
    store.increment(["offer", "deal", "never"], "spam", -1);

    expect(store.counts(["offer", "deal", "never"])).toEqual(
      new Map([["offer", { ham: 1, spam: 0 }]])
    );
    expect(tokenRows(db)).toEqual({ counted: 1, stored: 1 });
  });

  it("counts an existing model once, then evicts only the rows past the cap", () => {
    const db = openNodeDb();
    opened.push(db);
    migrate(db);
    const accountStore = new AccountStore(db);
    for (const [index, token] of ["a", "b", "c"].entries()) {
      db.run(
        "INSERT INTO bayes_tokens (token, spamCount, hamCount, updatedAt) VALUES (?, 1, 0, ?)",
        token,
        index
      );
    }

    accountStore.addBayesCounts(["c", "d", "e"], "spam", 1, 10, 4);

    expect(
      db
        .exec<{ token: string }>(
          "SELECT token FROM bayes_tokens ORDER BY token"
        )
        .map((row) => row.token)
    ).toEqual(["b", "c", "d", "e"]);
    expect(tokenRows(db)).toEqual({ counted: 4, stored: 4 });
  });
});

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

const message = (n: number, sender: string, text: string): DeliveryRecord => ({
  attachmentNames: [],
  attachmentParts: [],
  auth: null,
  bcc: [],
  blobHash: `hash-${sender}-${n}`,
  bodyStructure: {
    charset: "utf-8",
    cid: null,
    disposition: null,
    encoding: "7bit",
    language: null,
    length: text.length,
    location: null,
    name: null,
    offset: 0,
    partId: "1",
    size: text.length,
    subParts: null,
    type: "text/plain",
  },
  cc: [],
  envelopeFrom: sender,
  envelopeTo: "me@example.org",
  from: [{ email: sender, name: null }],
  ftsText: text,
  hasAttachment: false,
  headerBlock: `From: ${sender}\r\nSubject: ${text}\r\n`,
  headerTruncated: false,
  htmlBodyParts: [],
  inReplyTo: [],
  links: [],
  messageId: [`${n}.${sender}`],
  preview: text,
  receivedAt: "2026-10-13T12:00:00Z",
  references: [],
  replyTo: [],
  sentAt: null,
  size: 100 + text.length,
  subject: text,
  textBodyParts: ["1"],
  to: [{ email: "me@example.org", name: null }],
});

const SPAM_TEXT = "cheap pills casino jackpot winner claim prize";
const HAM_TEXT = "agenda for the quarterly planning meeting notes";

const account = () => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  const store = new AccountStore(db);
  store.initialize("account-1");
  store.writeSettings(SETTINGS);
  const deliver = (record: DeliveryRecord): string => {
    const result = deliverMessage(
      db,
      store,
      record,
      {
        mailFrom: "sender@example.net",
        rcptTo: "me@example.org",
        retry: false,
      },
      SETTINGS,
      Date.now()
    );
    if (result.outcome !== "stored") {
      throw new Error(result.outcome);
    }
    return result.emailId;
  };
  const update = (...patches: [string, EmailPatch][]): void => {
    for (const result of store.updateEmails(patches, "jmap")) {
      result.unwrap();
    }
  };
  const jobs = (): { payloadJson: string }[] =>
    db.exec("SELECT payloadJson FROM jobs WHERE kind = ?", BAYES_TRAIN_JOB);
  /** Runs the Account's jobs until no training is queued; returns how many runs it took. */
  const train = async (runs = 0): Promise<number> => {
    if (jobs().length === 0) {
      return runs;
    }
    await runJobs({
      accountId: "account-1",
      db,
      internal: { marker: "", requestId: "r", role: null, userId: null },
      metrics: noMetrics,
      // Past any failure backoff, so a failed run is retried by the next one.
      now: Date.now() + 7 * 86_400_000,
      sendMime: new Map(),
      store,
    } as unknown as JobContext);
    return train(runs + 1);
  };
  const trainedAs = (emailId: string): string | null =>
    db.exec<{ trainedAs: string | null }>(
      "SELECT trainedAs FROM emails WHERE id = ?",
      Number(emailId)
    )[0]?.trainedAs ?? null;
  const counts = (token: string) =>
    store.bayesCounts([token]).get(token) ?? { ham: 0, spam: 0 };
  return {
    counts,
    db,
    deliver,
    inbox: store.mailboxIdByRole("inbox"),
    jobs,
    junk: store.mailboxIdByRole("junk"),
    store,
    train,
    trainedAs,
    trash: store.mailboxIdByRole("trash"),
    update,
  };
};

describe("training from User labels", () => {
  it("trains $junk as spam once and a later $notjunk as ham only", async () => {
    const a = account();
    const id = a.deliver(message(1, "promo@spam.example", SPAM_TEXT));
    expect(a.jobs()).toHaveLength(0);

    a.update([id, { addKeywords: ["$junk"] }]);
    expect(a.jobs()).toHaveLength(1);
    expect(await a.train()).toBe(1);
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 0, spamDocs: 1 });
    expect(a.counts("body:jackpot")).toEqual({ ham: 0, spam: 1 });
    expect(a.trainedAs(id)).toBe("spam");

    // Setting a label the Email already has queues nothing; re-applying it counts nothing more.
    a.update([id, { addKeywords: ["$junk"] }]);
    expect(a.jobs()).toHaveLength(0);
    a.update([id, { removeKeywords: ["$junk"] }]);
    a.update([id, { addKeywords: ["$junk"] }]);
    await a.train();
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 0, spamDocs: 1 });
    expect(a.counts("body:jackpot")).toEqual({ ham: 0, spam: 1 });

    a.update([id, { addKeywords: ["$notjunk"], removeKeywords: ["$junk"] }]);
    await a.train();
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 1, spamDocs: 0 });
    expect(a.counts("body:jackpot")).toEqual({ ham: 1, spam: 0 });
    expect(a.trainedAs(id)).toBe("ham");
  });

  it("trains a move into Junk as spam and out of Junk as ham, but not a move to Trash", async () => {
    const a = account();
    const id = a.deliver(message(1, "promo@spam.example", SPAM_TEXT));

    a.update([id, { mailboxIds: [a.junk] }]);
    await a.train();
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 0, spamDocs: 1 });

    a.update([id, { mailboxIds: [a.inbox] }]);
    await a.train();
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 1, spamDocs: 0 });
    expect(a.trainedAs(id)).toBe("ham");

    // Deleting spam from Junk is not a "not spam" label.
    const other = a.deliver(message(2, "promo@spam.example", SPAM_TEXT));
    a.update([other, { mailboxIds: [a.junk] }]);
    a.update([other, { mailboxIds: [a.trash] }]);
    await a.train();
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 1, spamDocs: 1 });
    expect(a.trainedAs(other)).toBe("spam");
  });

  it("does not train a Sieve delivery into Junk; the User's move out of it trains ham", async () => {
    const a = account();
    const compiled = compile('require "fileinto"; fileinto "Junk";');
    if (compiled.isErr()) {
      throw compiled.error;
    }
    a.db.run(
      `INSERT INTO sieve_scripts (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange)
       VALUES ('active', NULL, '', ?, 1, 1, 1)`,
      serialize(compiled.value)
    );
    const id = a.deliver(message(1, "news@list.example", HAM_TEXT));
    expect(a.store.getEmail(id)?.mailboxIds).toEqual([a.junk]);
    expect(a.jobs()).toHaveLength(0);
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 0, spamDocs: 0 });

    a.update([id, { mailboxIds: [a.inbox] }]);
    await a.train();
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 1, spamDocs: 0 });
  });

  it("trains jobs oldest first, so a later flip wins over an earlier batch's remainder", async () => {
    const a = account();
    const ids = Array.from({ length: TRAIN_PER_RUN * 2 + 1 }, (_, n) =>
      a.deliver(message(n, "promo@spam.example", SPAM_TEXT))
    );
    a.update(
      ...ids.map((id): [string, EmailPatch] => [id, { addKeywords: ["$junk"] }])
    );
    const last = ids.at(-1) ?? "";
    a.update([last, { addKeywords: ["$notjunk"], removeKeywords: ["$junk"] }]);
    expect(a.jobs()).toHaveLength(2);

    await a.train();
    expect(a.trainedAs(last)).toBe("ham");
    expect(a.store.bayesTotals()).toEqual({
      hamDocs: 1,
      spamDocs: TRAIN_PER_RUN * 2,
    });
    expect(a.counts("body:jackpot")).toEqual({
      ham: 1,
      spam: TRAIN_PER_RUN * 2,
    });
  });

  it("skips an Email destroyed before its job runs", async () => {
    const a = account();
    const id = a.deliver(message(1, "promo@spam.example", SPAM_TEXT));
    a.update([id, { addKeywords: ["$junk"] }]);
    a.store.destroyEmail(id).unwrap();

    expect(await a.train()).toBe(1);
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 0, spamDocs: 0 });
  });

  it("retries a run that threw midway without counting an Email twice", async () => {
    const a = account();
    const ids = Array.from({ length: 4 }, (_, n) =>
      a.deliver(message(n, "promo@spam.example", SPAM_TEXT))
    );
    a.update(
      ...ids.map((id): [string, EmailPatch] => [id, { addKeywords: ["$junk"] }])
    );
    const original = a.store.addBayesCounts.bind(a.store);
    const add = vi
      .spyOn(a.store, "addBayesCounts")
      .mockImplementationOnce(original)
      .mockImplementationOnce(original)
      .mockImplementationOnce(() => {
        throw new Error("storage failed");
      })
      .mockImplementation(original);
    vi.spyOn(console, "error").mockImplementation(() => null);

    expect(await a.train()).toBe(2);
    // The two Emails trained before the throw are not trained again on the retry.
    expect(add).toHaveBeenCalledTimes(3 + 2);
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 0, spamDocs: 4 });
    expect(a.counts("body:jackpot")).toEqual({ ham: 0, spam: 4 });
  });

  it("queues one job per update batch and trains it in bounded runs", async () => {
    const a = account();
    const ids = Array.from({ length: TRAIN_PER_RUN * 2 + 1 }, (_, n) =>
      a.deliver(message(n, "promo@spam.example", SPAM_TEXT))
    );
    a.update(
      ...ids.map((id): [string, EmailPatch] => [id, { addKeywords: ["$junk"] }])
    );
    expect(a.jobs()).toHaveLength(1);
    expect(await a.train()).toBe(3);
    expect(a.store.bayesTotals()).toEqual({
      hamDocs: 0,
      spamDocs: TRAIN_PER_RUN * 2 + 1,
    });
  });

  it("gives a similar inbound message a Bayes signal once enough is trained", async () => {
    const a = account();
    const spam = Array.from({ length: 20 }, (_, n) =>
      a.deliver(message(n, `promo${n}@spam.example`, `${SPAM_TEXT} ${n}`))
    );
    const ham = Array.from({ length: 20 }, (_, n) =>
      a.deliver(message(n, `colleague${n}@work.example`, `${HAM_TEXT} ${n}`))
    );
    const inbound = message(99, "promo99@spam.example", SPAM_TEXT);
    // The reader delivery scores with (`scoreDelivery`).
    const bayesPoints = (): number =>
      score(inbound, {
        bayes: bayesStore(a.store),
        contacts: contactsReader(a.db, a.store),
        ownDomains: ["example.org"],
      }).breakdown.find((entry) => entry.signal === "bayes")?.points ?? 0;
    expect(bayesPoints()).toBe(0);

    a.update(
      ...spam.map((id): [string, EmailPatch] => [id, { mailboxIds: [a.junk] }]),
      ...ham.map((id): [string, EmailPatch] => [
        id,
        { addKeywords: ["$notjunk"] },
      ])
    );
    await a.train();
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 20, spamDocs: 20 });
    expect(bayesPoints()).toBeGreaterThan(0);
  });

  it("tokenizes a delivery for Bayes only once the model is ready, Latin text in one pass", async () => {
    const a = account();
    const work = (n: number): BayesMeter => {
      const counter: BayesMeter = { scriptScans: 0, tokenizeCalls: 0 };
      meterBayes(counter);
      try {
        a.deliver(message(n, "promo@spam.example", SPAM_TEXT));
      } finally {
        meterBayes(null);
      }
      return counter;
    };
    const ids = Array.from({ length: 40 }, (_, n) =>
      a.deliver(message(n, `sender${n}@example.net`, `${SPAM_TEXT} ${n}`))
    );
    expect(work(98)).toEqual({ scriptScans: 0, tokenizeCalls: 0 });

    a.update(
      ...ids.map((id, n): [string, EmailPatch] =>
        n < 20
          ? [id, { mailboxIds: [a.junk] }]
          : [id, { addKeywords: ["$notjunk"] }]
      )
    );
    await a.train();
    expect(a.store.bayesTotals()).toEqual({ hamDocs: 20, spamDocs: 20 });
    // All Latin: tokenized in one pass, no word searched for unsegmented scripts.
    expect(work(99)).toEqual({ scriptScans: 0, tokenizeCalls: 1 });
  });
});

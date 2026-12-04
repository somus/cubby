import { DEFAULT_LIMITS, METHODS } from "@cubby/jmap";
import type { MethodContext } from "@cubby/jmap";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore, recountThreadCounts } from "@cubby/store";
import type { Db, SearchBudget } from "@cubby/store";
import { runInDurableObject } from "cloudflare:test";

/** Real Email schema/indexes, 600-byte headers, three Emails per Thread, no FTS workload. */
export const seedMailboxEmails = (db: Db, from: number, count: number) => {
  db.transaction(() => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO emails (id, blobHash, size, receivedAt, subject, normalizedSubject, subjectSortKey,
         fromSortKey, toSortKey, messageId, preview, hasAttachment, fromJson, toJson, ccJson, bccJson,
         replyToJson, inReplyToJson, referencesJson, recipientsJson, threadId, headerBlock,
         headerTruncated, bodyStructureJson, textBodyParts, htmlBodyParts, createdChange, updatedChange)
       SELECT i, printf('%064d', i), 4000, 1790000000000 + i * 1000, 'Subject ' || (i / 3),
         'subject ' || (i / 3), 'subject ' || (i / 3), 'sender@example.com', 'me@example.org',
         'm' || i || '@example.com', 'preview', 0,
         '[{"name":"Sender","email":"sender@example.com"}]', '[{"name":null,"email":"me@example.org"}]',
         '[]', '[]', '[]', '[]', '[]', '["me@example.org"]', i / 3 + 1, ?, 0,
         '{"partId":"1","type":"text/plain","size":3000}', '["1"]', '[]', 1, 1 FROM n`,
      from,
      from + count - 1,
      "X-Pad: ".padEnd(600, "x")
    );
    // Inbox: oldest 1,000. Drafts and Sent: either side of the 10,000 candidate bound.
    // Archive: 90% of the Account, spread uniformly over its dates.
    for (const [role, condition] of [
      ["inbox", "id <= 1000"],
      ["drafts", "id <= 10000"],
      ["sent", "id <= 10001"],
      ["archive", "id % 10 <> 0"],
    ] as const) {
      db.run(
        `INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
         SELECT id, (SELECT id FROM mailboxes WHERE role = ?), id, 0, 1
         FROM emails WHERE id BETWEEN ? AND ? AND ${condition}`,
        role,
        from,
        from + count - 1
      );
    }
  });
};

/** The fixture bypasses delivery, so finish its maintained Mailbox counts before querying. */
export const finishMailboxSeed = (db: Db) => {
  db.run(
    `UPDATE mailboxes SET totalEmails =
       (SELECT count(*) FROM memberships WHERE mailboxId = mailboxes.id)`
  );
  recountThreadCounts(db);
  // Past every seeded id, as delivery leaves it (store invariant 8).
  db.run(
    "UPDATE meta SET value = (SELECT max(id) + 1 FROM emails) WHERE key = 'next_email_id'"
  );
};

/** Bulk benchmark setup is sliced across calls so large Accounts can seed in workerd. */
export const seedMailboxAccount = async (
  stub: DurableObjectStub,
  total: number,
  accountId: string
) => {
  await runInDurableObject(stub, (_instance, state) => {
    new AccountStore(durableObjectDb(state.storage)).initialize(accountId);
  });
  for (let from = 1; from <= total; from += 50_000) {
    // oxlint-disable-next-line no-await-in-loop -- each slice commits before the next one
    await runInDurableObject(stub, (_instance, state) => {
      seedMailboxEmails(
        durableObjectDb(state.storage),
        from,
        Math.min(50_000, total - from + 1)
      );
    });
  }
  await runInDurableObject(stub, (_instance, state) => {
    finishMailboxSeed(durableObjectDb(state.storage));
  });
};

/**
 * Exercise the public Account method with an instrumentable workerd Db; with `searchBudget`, as one
 * call of a request whose calls share it.
 */
export const queryMailbox = async (
  db: Db,
  args: Record<string, unknown>,
  searchBudget?: SearchBudget
) => {
  const method = METHODS.get("Email/query");
  if (method?.kind !== "account") {
    throw new Error("Email/query must be an Account method");
  }
  const ctx: MethodContext = {
    account: () => null,
    accountId: "mailbox-plan",
    createdIds: new Map(),
    db,
    emit: () => {
      throw new Error("Email/query must not emit an implicit response");
    },
    limits: DEFAULT_LIMITS,
    now: Date.now,
    role: "admin",
    ...(searchBudget === undefined ? {} : { searchBudget }),
    store: new AccountStore(db),
  };
  const result = await method.handler(
    { accountId: ctx.accountId, ...args },
    ctx
  );
  return result.unwrap();
};

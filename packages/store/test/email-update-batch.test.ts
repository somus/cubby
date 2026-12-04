import { describe, expect, test } from "vitest";

import { BAYES_TRAIN_JOB } from "../src/core/transaction";
import type { EmailPatch } from "../src/mail/email-store";
import { position, setup } from "./helpers";

describe("updateEmails", () => {
  test("matches per-object results and final data, with one shared change id", () => {
    const individual = setup();
    const batch = setup();
    for (const account of [individual, batch]) {
      account.deliver({ blobHash: "batch-one" });
      account.deliver({ blobHash: "batch-two" });
      account.deliver({ blobHash: "batch-three" });
    }
    const updates: [string, EmailPatch][] = [
      ["1", { addKeywords: ["$seen"] }],
      ["2", { addKeywords: ["$seen"], mailboxIds: ["999"] }],
      ["3", { addKeywords: ["bad(keyword"] }],
      ["missing", { addKeywords: ["$seen"] }],
      ["3", { mailboxIds: [batch.role("inbox"), batch.role("trash")] }],
      ["1", { addKeywords: ["$seen"] }],
    ];
    const before = batch.store.changePosition("Email").unwrap();
    const quota = batch.store.changePosition("Quota").unwrap();
    const used = batch.store.usedBytes();
    const counter = batch.counter();
    const expected = updates.map(([id, patch]) => {
      const result = individual.store.updateEmail(id, patch, "jmap");
      individual.sound();
      return result;
    });
    const actual = batch.store.updateEmails(updates, "jmap");
    const values = (results: typeof actual) =>
      results.map((r) => (r.isOk() ? r.value : { ...r.error }));
    expect(values(actual)).toEqual(values(expected));
    expect(actual.map((r) => r.isOk())).toEqual([
      true,
      false,
      false,
      false,
      true,
      true,
    ]);
    expect(batch.counter()).toBe(counter + 1);
    expect(batch.store.changePosition("Email").unwrap()).toEqual(
      position(counter + 1)
    );
    expect(batch.store.changePosition("Mailbox").unwrap()).toEqual(
      position(counter + 1)
    );
    expect(batch.store.changePosition("Quota").unwrap()).toEqual(quota);
    expect(batch.store.usedBytes()).toBe(used);
    expect(batch.store.changesSince("Email", before).unwrap()).toMatchObject({
      created: [],
      destroyed: [],
      updated: ["1", "3"],
    });
    // The larger shared change remains resumable even with a one-object changes page.
    const first = batch.store.changesSince("Email", before, 1).unwrap();
    expect(first).toMatchObject({ hasMore: true, updated: ["1"] });
    expect(
      batch.store.changesSince("Email", first.next, 1).unwrap()
    ).toMatchObject({ hasMore: false, updated: ["3"] });
    expect(
      batch.db.exec(
        "SELECT DISTINCT updatedChange FROM emails WHERE id IN (1, 3)"
      )
    ).toEqual([{ updatedChange: counter + 1 }]);
    for (const sql of [
      "SELECT id, threadId, blobHash FROM emails ORDER BY id",
      "SELECT emailId, keyword FROM keywords ORDER BY emailId, keyword",
      "SELECT emailId, mailboxId, uid FROM memberships ORDER BY emailId, mailboxId",
      "SELECT id, totalEmails, unreadEmails, totalThreads, unreadThreads FROM mailboxes ORDER BY id",
    ]) {
      expect(batch.db.exec(sql)).toEqual(individual.db.exec(sql));
    }
    batch.sound();
    individual.sound();
  });

  test("invalid-only, empty and no-op batches leave states unchanged", () => {
    const a = setup();
    const id = a.deliver();
    const before = a.db.exec("SELECT * FROM meta ORDER BY key");
    expect(a.store.updateEmails([], "jmap")).toEqual([]);
    expect(a.store.updateEmails([[id, {}]], "jmap")[0]?.isOk()).toBe(true);
    expect(
      a.store.updateEmails([[id, { mailboxIds: [] }]], "jmap")[0]?.isErr()
    ).toBe(true);
    expect(a.db.exec("SELECT * FROM meta ORDER BY key")).toEqual(before);
    a.sound();
  });

  test("records database-size quota drift in the shared change", () => {
    let size = 0;
    const a = setup({ databaseSize: () => size });
    const first = a.deliver();
    const second = a.deliver();
    const before = a.counter();
    const used = a.store.usedBytes();
    size = 2 * 1024 * 1024;
    a.store.updateEmails(
      [
        [first, { addKeywords: ["$seen"] }],
        [second, { addKeywords: ["$seen"] }],
      ],
      "jmap"
    );
    expect(a.store.changePosition("Quota").unwrap()).toEqual(
      position(before + 1)
    );
    expect(a.store.changePosition("Email").unwrap()).toEqual(
      position(before + 1)
    );
    expect(a.store.usedBytes()).toBe(used + size);
    a.sound();
  });

  test("a storage fault after an earlier write rolls back the whole batch", () => {
    const a = setup();
    const first = a.deliver();
    const second = a.deliver();
    const snapshot = () =>
      [
        "emails",
        "keywords",
        "memberships",
        "mailboxes",
        "tombstones",
        "changes",
        "meta",
      ].map((table) => a.db.exec(`SELECT * FROM ${table} ORDER BY 1, 2`));
    const before = snapshot();
    // The second Email's Keyword fails once the first Email's writes are done.
    a.db
      .run(`CREATE TRIGGER fail_second BEFORE INSERT ON keywords WHEN NEW.emailId = ${Number(second)}
      BEGIN SELECT RAISE(ABORT, 'simulated storage fault'); END`);
    expect(() =>
      a.store.updateEmails(
        [
          [first, { addKeywords: ["$seen"], mailboxIds: [a.role("trash")] }],
          [second, { addKeywords: ["$seen"] }],
        ],
        "jmap"
      )
    ).toThrow("simulated storage fault");
    expect(snapshot()).toEqual(before);
    a.sound();
  });
});

describe("change origin", () => {
  test("every Email write queues a JMAP label for training, and IMAP and system labels for none", () => {
    const { store, deliver, db, role, sound } = setup();
    const [a = "", b = "", c = "", d = ""] = [
      deliver(),
      deliver(),
      deliver(),
      deliver(),
    ];
    const queued = () =>
      db
        .exec<{ payloadJson: string }>(
          "SELECT payloadJson FROM jobs WHERE kind = ? ORDER BY id",
          BAYES_TRAIN_JOB
        )
        .map((row) => JSON.parse(row.payloadJson) as unknown);
    const write = (update: () => unknown) => {
      update();
      sound();
    };
    for (const origin of ["imap", "system"] as const) {
      write(() => store.setKeywords(a, ["$junk"], [], origin));
      write(() => store.setMailboxes(b, [role("junk")], origin));
      write(() => store.setKeywords(a, [], ["$junk"], origin));
      write(() => store.setMailboxes(b, [role("inbox")], origin));
    }
    expect(queued()).toEqual([]);

    write(() => store.setKeywords(a, ["$junk"], [], "jmap"));
    write(() => store.setMailboxes(b, [role("junk")], "jmap"));
    write(() => store.updateEmail(c, { addKeywords: ["$notjunk"] }, "jmap"));
    write(() =>
      store.updateEmails([[d, { mailboxIds: [role("junk")] }]], "jmap")
    );
    expect(queued()).toEqual(
      [
        [Number(a), "spam"],
        [Number(b), "spam"],
        [Number(c), "ham"],
        [Number(d), "spam"],
      ].map((labelled) => ({ pending: [labelled] }))
    );
  });
});

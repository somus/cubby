import { describe, expect, test } from "vitest";

import { destroyBudget, FTS_PURGE_JOB } from "../src/mail/destroy-budget";
import type { AccountStore } from "../src/store";
import { position, setup } from "./helpers";

describe("destroyEmailBatch", () => {
  test.each([false, true])(
    "matches individual destroys and collapses changes (hold=%s)",
    (hold) => {
      const single = setup();
      const batch = setup();
      for (const a of [single, batch]) {
        a.store.writeSettings({ ...a.store.settings(), hold });
        a.sound();
        a.deliver({ blobHash: "one" });
        a.deliver({ blobHash: "two" });
        a.deliver({ blobHash: "three" });
      }
      const ids = ["1", "missing", "2", "1", "3"];
      const before = batch.counter();
      const quota = batch.store.changePosition("Quota").unwrap();
      const used = batch.store.usedBytes();
      const expected = ids.map((id) => {
        const result = single.store.destroyEmail(id);
        single.sound();
        return result;
      });
      const results = batch.store.destroyEmailBatch(ids);
      const values = (items: typeof results) =>
        items.map((r) => (r.isOk() ? r.value : { ...r.error }));
      expect(values(results)).toEqual(values(expected));
      expect(results.map((r) => r.isOk())).toEqual([
        true,
        false,
        true,
        false,
        true,
      ]);
      expect(batch.counter()).toBe(before + 1);
      expect(
        batch.store.changesSince("Email", position(before)).unwrap()
      ).toMatchObject({
        created: [],
        destroyed: ["1", "2", "3"],
        updated: [],
      });
      expect(
        batch.store.changesSince("Thread", position(before)).unwrap()
      ).toMatchObject({
        created: [],
        destroyed: ["1"],
        updated: [],
      });
      // Blob bytes remain counted during their deletion grace period.
      expect(batch.store.usedBytes()).toBe(used);
      expect(batch.store.changePosition("Quota").unwrap()).toEqual(quota);
      for (const sql of [
        "SELECT * FROM emails",
        "SELECT * FROM memberships",
        "SELECT * FROM threads",
        "SELECT * FROM blobs ORDER BY hash",
        "SELECT emailId, blobHash FROM held_emails ORDER BY emailId",
        "SELECT emailId, mailboxId, uid FROM tombstones ORDER BY emailId, mailboxId",
        "SELECT totalEmails, unreadEmails, totalThreads, unreadThreads FROM mailboxes ORDER BY id",
      ]) {
        expect(batch.db.exec(sql)).toEqual(single.db.exec(sql));
      }
      batch.sound();
    }
  );

  test("a storage fault rolls back deletions, tombstones, blob refs and states", () => {
    const a = setup();
    const first = a.deliver();
    const second = a.deliver();
    const snapshot = () =>
      [
        "emails",
        "memberships",
        "blobs",
        "threads",
        "fts_docs",
        "tombstones",
        "mailboxes",
        "changes",
        "meta",
      ].map((table) => a.db.exec(`SELECT * FROM ${table} ORDER BY 1, 2`));
    const before = snapshot();
    // The second Email's deletion fails once the first Email is gone.
    a.db
      .run(`CREATE TRIGGER fail_second BEFORE DELETE ON emails WHEN OLD.id = ${Number(second)}
      BEGIN SELECT RAISE(ABORT, 'simulated storage fault'); END`);
    expect(() => a.store.destroyEmailBatch([first, second])).toThrow(
      "simulated storage fault"
    );
    expect(snapshot()).toEqual(before);
    a.sound();
  });
});

const tags = (results: ReturnType<AccountStore["destroyEmailBatch"]>) =>
  results.map((r) => (r.isOk() ? "ok" : r.error._tag));

describe("the request's destroy budget", () => {
  test("ids past it are rateLimit, also in another call of the request, and unknown ids notFound", () => {
    const s = setup();
    const ids = [s.deliver(), s.deliver(), s.deliver(), s.deliver()];
    const budget = destroyBudget(2);
    expect(
      tags(
        s.store.destroyEmailBatch(
          [ids[0] ?? "", "missing", ...ids.slice(1, 3)],
          budget
        )
      )
    ).toEqual(["ok", "notFound", "ok", "rateLimit"]);
    s.sound();
    expect(tags(s.store.destroyEmailBatch(ids.slice(3), budget))).toEqual([
      "rateLimit",
    ]);
    // A new request has its own.
    expect(tags(s.store.destroyEmailBatch(ids.slice(2)))).toEqual(["ok", "ok"]);
    s.sound();
  });
});

describe("the deferred full-text delete", () => {
  test("a destroyed Email's rows wait in stale_fts; the purge deletes them by rows and text", () => {
    const s = setup();
    // About 400,000 bytes of indexed text each: a slice takes two within 1 MiB.
    const ids = [1, 2, 3].map(() =>
      s.deliver({ ftsText: "word ".repeat(80_000) })
    );
    const small = s.deliver();
    s.store.destroyEmailBatch([...ids, small]);
    s.sound();
    const stale = () =>
      s.db.exec<{ rowid: number }>("SELECT rowid FROM stale_fts").length;
    const indexed = () =>
      s.db.exec<{ n: number }>(
        "SELECT count(*) AS n FROM fts WHERE fts MATCH 'word'"
      )[0]?.n;
    expect(stale()).toBe(4);
    expect(indexed()).toBe(3);
    expect(
      s.db.exec("SELECT kind FROM jobs WHERE kind = ?", FTS_PURGE_JOB)
    ).toHaveLength(1);
    expect(s.store.purgeStaleFts()).toBe(true);
    s.sound();
    expect([stale(), indexed()]).toEqual([2, 1]);
    // The first goes whatever its size; the small one fits beside it.
    expect(s.store.purgeStaleFts()).toBe(false);
    s.sound();
    expect([stale(), indexed()]).toEqual([0, 0]);
    expect(s.db.exec("SELECT rowid FROM fts_docs")).toEqual([]);
  });
});

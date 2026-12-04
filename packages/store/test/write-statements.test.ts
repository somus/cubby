// What a write transaction reads once and which statements it runs per Email, counted.
import type { Db, SqlValue } from "@cubby/sql";
import { describe, expect, test } from "vitest";

import { AccountStore } from "../src/store";
import { setup } from "./helpers";

/** A store over the same database whose statements are recorded. */
const recorded = (s: ReturnType<typeof setup>) => {
  const statements: string[] = [];
  const db: Db = {
    ...s.db,
    exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
      statements.push(sql);
      return s.db.exec<T>(sql, ...params);
    },
    run: (sql: string, ...params: SqlValue[]) => {
      statements.push(sql);
      return s.db.run(sql, ...params);
    },
  };
  const store = new AccountStore(db, { now: () => s.clock.now });
  const count = (part: string) =>
    statements.filter((sql) => sql.includes(part)).length;
  return { count, statements, store };
};

describe("a write transaction's statements", () => {
  test.each([false, true])(
    "a batch destroy reads the hold once and releases each blob in one statement (hold=%s)",
    (hold) => {
      const s = setup();
      s.store.writeSettings({ ...s.store.settings(), hold });
      const ids = [s.deliver(), s.deliver(), s.deliver()];
      const { count, store } = recorded(s);
      const results = store.destroyEmailBatch(ids);
      expect(results.every((result) => result.isOk())).toBe(true);
      s.sound();
      expect(count("key = 'settings_json'")).toBe(1);
      expect(count("UPDATE blobs")).toBe(hold ? 0 : 3);
      expect(count("INSERT INTO held_emails")).toBe(hold ? 3 : 0);
      expect(
        s.db.exec<{ deleteAfter: number | null; refcount: number }>(
          "SELECT refcount, deleteAfter FROM blobs ORDER BY hash"
        )
      ).toEqual(
        ids.map(() =>
          hold
            ? { deleteAfter: null, refcount: 1 }
            : { deleteAfter: expect.any(Number), refcount: 0 }
        )
      );
    }
  );

  test("a blob two Emails hold starts its grace period only when the last one goes", () => {
    const s = setup();
    const first = s.deliver({ blobHash: "shared" });
    // The same bytes as a second Email, as an import or a copy makes one.
    s.db.run("UPDATE blobs SET refcount = 2 WHERE hash = 'shared'");
    const { count, store } = recorded(s);
    store.destroyEmail(first).unwrap();
    expect(count("UPDATE blobs")).toBe(1);
    expect(
      s.db.exec("SELECT refcount, deleteAfter FROM blobs WHERE hash = 'shared'")
    ).toEqual([{ deleteAfter: null, refcount: 1 }]);
  });

  test("a batch update reads Trash and Junk once and takes each uid in the Mailbox's own write", () => {
    const s = setup();
    const work = s.store.createMailbox("Work").unwrap();
    s.sound();
    const ids = [s.deliver(), s.deliver(), s.deliver()];
    const { count, statements, store } = recorded(s);
    const results = store.updateEmails(
      ids.map((id) => [id, { mailboxIds: [work] }] as const),
      "jmap"
    );
    expect(results.every((result) => result.isOk())).toBe(true);
    s.sound();
    expect(count("WHERE role = 'trash'")).toBe(1);
    // uidNext is touched by the three writes that take a uid and by nothing that reads it apart.
    const uidNext = statements.filter((sql) => sql.includes("uidNext"));
    expect(uidNext).toHaveLength(3);
    for (const sql of uidNext) {
      expect(sql).toMatch(/^UPDATE mailboxes SET uidNext = uidNext \+ 1/u);
    }
    expect(
      s.db.exec(
        "SELECT uid FROM memberships WHERE mailboxId = ? ORDER BY uid",
        Number(work)
      )
    ).toEqual([{ uid: 1 }, { uid: 2 }, { uid: 3 }]);
    expect(
      s.db.exec("SELECT uidNext FROM mailboxes WHERE id = ?", Number(work))
    ).toEqual([{ uidNext: 4 }]);
  });
});

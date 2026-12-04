import type { Db } from "@cubby/sql";
import { describe, expect, test } from "vitest";

import { emailsByBlobHash, mailboxIdsOfEmails } from "../src/mail/blob-lookup";
import { setup } from "./helpers";

/** `db` with its statements counted. */
const counted = (db: Db) => {
  const meter = { statements: 0 };
  const wrapped: Db = {
    ...db,
    exec: <T>(sql: string, ...params: Parameters<Db["exec"]>[1][]): T[] => {
      meter.statements += 1;
      return db.exec<T>(sql, ...params);
    },
  };
  return { meter, wrapped };
};

describe("blob lookup reads", () => {
  test("a hash gives its Emails with their Threads, and their Mailboxes", () => {
    const s = setup();
    const work = s.store.createMailbox("Work").unwrap();
    s.sound();
    const id = Number(s.deliver({ blobHash: "aaa" }, [s.role("inbox"), work]));
    s.deliver({ blobHash: "bbb" });
    const [email] = emailsByBlobHash(s.db, ["aaa", "zzz"], new Set());
    expect(email).toEqual({
      blobHash: "aaa",
      bodyStructureJson: null,
      id,
      threadId: expect.any(Number),
    });
    expect(emailsByBlobHash(s.db, ["aaa"], new Set(["aaa"]))[0]).toMatchObject({
      bodyStructureJson: expect.stringContaining('"partId":"1"'),
    });
    expect(
      mailboxIdsOfEmails(s.db, [id])
        .get(id)
        ?.toSorted((a, b) => a - b)
    ).toEqual(
      [Number(s.role("inbox")), Number(work)].toSorted((a, b) => a - b)
    );
  });

  test("a hash shared by several Emails gives each of them", () => {
    const s = setup();
    const first = Number(s.deliver({ blobHash: "same" }));
    const second = Number(s.deliver({ blobHash: "other" }));
    s.db.run("UPDATE emails SET blobHash = 'same' WHERE id = ?", second);
    expect(
      emailsByBlobHash(s.db, ["same"], new Set())
        .map((e) => e.id)
        .toSorted((a, b) => a - b)
    ).toEqual([first, second]);
  });

  test("reads 100 hashes and their memberships in chunks of 90", () => {
    const s = setup();
    const ids = Array.from({ length: 100 }, (_, i) =>
      Number(s.deliver({ blobHash: `h${i}` }))
    );
    const { meter, wrapped } = counted(s.db);
    const emails = emailsByBlobHash(
      wrapped,
      ids.map((_, i) => `h${i}`),
      new Set()
    );
    expect(emails).toHaveLength(100);
    expect(meter.statements).toBe(2);
    expect(mailboxIdsOfEmails(wrapped, ids).size).toBe(100);
    expect(meter.statements).toBe(4);
  });
});

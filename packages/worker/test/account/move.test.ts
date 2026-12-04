import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
// The table copy of a move (src/account/move.ts) between two stores on node:sqlite: pages in keyset
// order, checked by digest and counts, `meta` swapped whole, and a page that fails rolled back.
import { AccountStore, migrate } from "@cubby/store";
import { afterEach, describe, expect, test } from "vitest";

import {
  compareCounts,
  exportPage,
  importPage,
  MOVE_META,
  MoveCopyError,
  movePlanDigest,
  movePlans,
  tableCounts,
} from "../../src/account/move";
import type { ImportState } from "../../src/account/move";
import { migrateAccount, putMeta } from "../../src/account/persistence";

let opened: NodeDb[] = [];
afterEach(() => {
  for (const db of opened) {
    db.close();
  }
  opened = [];
});

const store = (): NodeDb => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  return db;
};

/** A source with Mailboxes, a few full-text documents, jobs and its own move hold. */
const source = (): NodeDb => {
  const db = store();
  new AccountStore(db).initialize("account-1");
  for (let index = 1; index <= 7; index += 1) {
    db.run(
      "INSERT INTO fts_docs (rowid, subject, body) VALUES (?, ?, ?)",
      index,
      `Subject ${index}`,
      `body text number ${index}`
    );
    db.run(
      `INSERT INTO fts (rowid, subject, "from", "to", cc, bcc, body, attachments)
       SELECT rowid, subject, "from", "to", cc, bcc, body, attachments FROM fts_docs WHERE rowid = ?`,
      index
    );
  }
  putMeta(db, MOVE_META.hold, 1);
  return db;
};

const copy = async (
  from: NodeDb,
  to: NodeDb,
  maxRows: number
): Promise<ImportState> => {
  let state: ImportState = {
    after: null,
    bytes: 0,
    pages: 0,
    plan: await movePlanDigest(to),
    rows: 0,
    source: "account-1",
    startedAt: 0,
    state: "copying",
    table: 0,
    to: 1,
  };
  const tables = movePlans(to).length;
  while (state.table < tables) {
    // oxlint-disable-next-line no-await-in-loop -- one page after another, as the target pulls them
    const page = await exportPage(from, {
      after: state.after,
      maxBytes: 1_048_576,
      maxRows,
      table: state.table,
      to: 1,
    });
    const before = state;
    state = to.transaction(() => importPage(to, before, page));
  }
  return state;
};

const search = (db: NodeDb) =>
  db.exec("SELECT rowid FROM fts WHERE fts MATCH 'number' ORDER BY rowid");

describe("move copy", () => {
  test("copies every table in small pages, with the FTS index rebuilt and meta whole", async () => {
    const from = source();
    const to = store();
    const done = await copy(from, to, 2);
    expect(done.pages).toBeGreaterThan(movePlans(to).length);
    expect(compareCounts(tableCounts(from), tableCounts(to))).toBeNull();
    // The hold stays on the source; the target's search finds what the source's does.
    expect(
      to.exec("SELECT value FROM meta WHERE key = ?", MOVE_META.hold)
    ).toEqual([]);
    expect(search(to)).toEqual(search(from));
    expect(search(to)).toHaveLength(7);
    const meta = await exportPage(from, {
      after: null,
      maxBytes: 1,
      maxRows: 1,
      table: movePlans(from).length - 1,
      to: 1,
    });
    // meta ignores the page bounds: it goes in one page.
    expect(meta.name).toBe("meta");
    expect(meta.next).toBeNull();
    expect(meta.rows.length).toBeGreaterThan(1);
  });

  test("a page whose rows do not read back as sent fails, and the transaction rolls it back", async () => {
    const from = source();
    const to = store();
    const state: ImportState = {
      after: null,
      bytes: 0,
      pages: 0,
      plan: await movePlanDigest(to),
      rows: 0,
      source: "account-1",
      startedAt: 0,
      state: "copying",
      table: movePlans(to).findIndex((plan) => plan.name === "fts_docs"),
      to: 1,
    };
    const page = await exportPage(from, {
      after: null,
      maxBytes: 1_048_576,
      maxRows: 3,
      table: state.table,
      to: 1,
    });
    const tampered = { ...page, digest: "0".repeat(64) };
    expect(() => to.transaction(() => importPage(to, state, tampered))).toThrow(
      MoveCopyError
    );
    expect(to.exec("SELECT rowid FROM fts_docs")).toEqual([]);
    const other = { ...page, plan: "another" };
    expect(() => importPage(to, state, other)).toThrow("planMismatch");
  });

  test("counts name the first table that differs", () => {
    expect(compareCounts({ a: 1, b: 2 }, { a: 1, b: 3 })).toBe(
      "countMismatch:b"
    );
    expect(compareCounts({ a: 1 }, { a: 1 })).toBeNull();
  });
});

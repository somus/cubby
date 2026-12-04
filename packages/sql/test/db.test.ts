import { DatabaseSync } from "node:sqlite";

import { describe, expect, test, vi } from "vitest";

import { chunk, MAX_PARAMS } from "../src/db";
import { openNodeDb } from "../src/db-node";

describe("Db guard", () => {
  test("refuses more than 100 bound parameters", () => {
    const db = openNodeDb();
    const params = Array.from({ length: MAX_PARAMS + 1 }, (_, i) => i);
    expect(() =>
      db.exec(`SELECT ${params.map(() => "?").join(", ")}`, ...params)
    ).toThrow(/101 parameters/u);
    expect(
      db.exec(
        `SELECT ${params
          .slice(1)
          .map(() => "?")
          .join(" + ")} AS s`,
        ...params.slice(1)
      )
    ).toEqual([{ s: 5050 }]);
  });

  test("refuses statements over 100 KB", () => {
    const db = openNodeDb();
    const padding = " ".repeat(100 * 1024);
    expect(() => db.exec(`SELECT 1${padding}`)).toThrow(/exceeds/u);
    expect(() => db.run(`SELECT 1${padding}`)).toThrow(/exceeds/u);
  });

  test("the guard throws a Panic", () => {
    const db = openNodeDb();
    try {
      db.run(`SELECT 1${"é".repeat(60 * 1024)}`);
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ _tag: "Panic" });
    }
  });

  test("chunk splits into slices", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 3)).toEqual([]);
  });
});

describe("transactions", () => {
  test("roll back on throw, nest as savepoints", () => {
    const db = openNodeDb();
    db.run("CREATE TABLE t (v INTEGER)");
    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO t VALUES (1)");
        throw new Error("boom");
      })
    ).toThrow("boom");
    db.transaction(() => {
      db.run("INSERT INTO t VALUES (2)");
      expect(() =>
        db.transaction(() => {
          db.run("INSERT INTO t VALUES (3)");
          throw new Error("inner");
        })
      ).toThrow("inner");
    });
    expect(db.exec("SELECT v FROM t")).toEqual([{ v: 2 }]);
    expect(db.run("UPDATE t SET v = 4")).toEqual({ changes: 1 });
  });

  test("run's changes must be read before the next statement, as on a Durable Object", () => {
    const db = openNodeDb();
    db.run("CREATE TABLE t (v INTEGER)");
    const inserted = db.run("INSERT INTO t VALUES (1), (2)");
    expect(inserted.changes).toBe(2);
    const late = db.run("DELETE FROM t");
    db.exec("SELECT 1");
    expect(() => late.changes).toThrow(/after another statement/u);
  });
});

describe("commit failure", () => {
  test("a failed COMMIT rolls back once and leaves the connection usable", () => {
    const db = openNodeDb();
    db.run("PRAGMA foreign_keys = ON");
    db.run("CREATE TABLE parent (id INTEGER PRIMARY KEY)");
    db.run(
      "CREATE TABLE child (id INTEGER PRIMARY KEY, parentId INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)"
    );
    // The deferred check passes every statement and fails only at COMMIT.
    expect(() =>
      db.transaction(() => db.run("INSERT INTO child VALUES (1, 99)"))
    ).toThrow(/FOREIGN KEY/u);
    expect(db.exec("SELECT * FROM child")).toEqual([]);
    // A new outermost transaction starts cleanly (BEGIN would fail inside an open one).
    db.transaction(() => db.run("INSERT INTO parent VALUES (1)"));
    db.transaction(() => db.run("INSERT INTO child VALUES (2, 1)"));
    expect(db.exec("SELECT id FROM child")).toEqual([{ id: 2 }]);
  });

  test("a failed RELEASE rolls the savepoint back, so the outer commit leaves out its writes", () => {
    const db = openNodeDb();
    db.run("CREATE TABLE t (v INTEGER)");
    const release = DatabaseSync.prototype.exec;
    const failing = vi
      .spyOn(DatabaseSync.prototype, "exec")
      .mockImplementation(function exec(this: DatabaseSync, sql: string) {
        if (sql === "RELEASE sp1") {
          throw new Error("release failed");
        }
        release.call(this, sql);
      });
    try {
      db.transaction(() => {
        db.run("INSERT INTO t VALUES (1)");
        expect(() =>
          db.transaction(() => db.run("INSERT INTO t VALUES (2)"))
        ).toThrow("release failed");
      });
    } finally {
      failing.mockRestore();
    }
    expect(db.exec("SELECT v FROM t")).toEqual([{ v: 1 }]);
    db.transaction(() => db.run("INSERT INTO t VALUES (3)"));
    expect(db.exec("SELECT v FROM t ORDER BY v")).toEqual([{ v: 1 }, { v: 3 }]);
  });
});

describe("iterate", () => {
  test("steps rows lazily, lets other statements run between rows, and stops early", () => {
    const db = openNodeDb();
    db.run("CREATE TABLE t (v INTEGER)");
    for (let v = 0; v < 10; v += 1) {
      db.run("INSERT INTO t VALUES (?)", v);
    }
    const sql = "SELECT v FROM t ORDER BY v DESC";
    const seen: number[] = [];
    for (const row of db.iterate<{ v: number }>(sql)) {
      // The same statement text run between rows does not disturb the cursor.
      expect(db.exec<{ v: number }>(sql)).toHaveLength(10);
      seen.push(row.v);
      if (seen.length === 3) {
        break;
      }
    }
    expect(seen).toEqual([9, 8, 7]);
    expect(() => db.iterate(`SELECT 1${" ".repeat(100 * 1024)}`)).toThrow(
      /exceeds/u
    );
  });
});

describe("iterateRaw", () => {
  test("steps each row as an array of its columns in select order", () => {
    const db = openNodeDb();
    db.run("CREATE TABLE t (a INTEGER, b TEXT)");
    db.run("INSERT INTO t VALUES (1, 'x'), (2, NULL)");
    const sql = "SELECT b, a FROM t ORDER BY a";
    expect([...db.iterateRaw<[string | null, number]>(sql)]).toEqual([
      ["x", 1],
      [null, 2],
    ]);
    // The statement is its own: the same text through exec still returns objects.
    expect(db.exec(sql)).toEqual([
      { a: 1, b: "x" },
      { a: 2, b: null },
    ]);
    expect(() => db.iterateRaw(`SELECT 1${" ".repeat(100 * 1024)}`)).toThrow(
      /exceeds/u
    );
  });
});

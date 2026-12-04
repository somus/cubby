// searchTokens bounds the text cap (SEARCH_TEXT_TOKENS) only while it counts no fewer tokens than
// workerd's SQLite makes of the same text, which fts5vocab shows. The count holds for any text when
// every code point the index separates at between letters is one it does not count as surely
// joined, and every one it keeps between hyphens is one it does not count as a separator; this
// checks both for every code point, so a SQLite or V8 upgrade that moves one fails here.
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { searchTokens } from "../../src/mail/email-query";
import type { AccountDO } from "./worker";

const LAST = 0x10_ff_ff;

/** The code point `cp` between two `around`. */
const text = (cp: number, around: string) =>
  `${around}${String.fromCodePoint(cp)}${around}`;

test("searchTokens counts at least the index's tokens of every code point between letters and between hyphens", async () => {
  await runInDurableObject(
    env.ACCOUNT.get(env.ACCOUNT.idFromName("search-tokens")),
    (_instance: AccountDO, state) => {
      const { sql } = state.storage;
      // The fts table's tokenizer (migrations.ts).
      sql.exec(
        "CREATE VIRTUAL TABLE t USING fts5(letters, hyphens, tokenize = 'unicode61 remove_diacritics 2')"
      );
      sql.exec("CREATE VIRTUAL TABLE tv USING fts5vocab(t, instance)");
      sql.exec(
        `WITH RECURSIVE n(cp) AS (SELECT 1 UNION ALL SELECT cp + 1 FROM n WHERE cp < ?)
         INSERT INTO t (rowid, letters, hyphens)
         SELECT cp, 'a' || char(cp) || 'a', '-' || char(cp) || '-' FROM n
         WHERE cp NOT BETWEEN 0xD800 AND 0xDFFF`,
        LAST
      );
      // Where the index separates two letters, the count must too.
      const separating = sql
        .exec<{ doc: number }>(
          "SELECT doc FROM tv WHERE col = 'letters' GROUP BY doc HAVING count(*) > 1"
        )
        .toArray()
        .map((row) => row.doc);
      expect(separating.length).toBeGreaterThan(0);
      expect(
        separating.filter((cp) => searchTokens(text(cp, "a")) < 2)
      ).toEqual([]);
      // Where the count sees a separator, the index must make no token.
      const separators: number[] = [];
      for (let cp = 1; cp <= LAST; cp += 1) {
        if (
          (cp < 0xd8_00 || cp > 0xdf_ff) &&
          searchTokens(text(cp, "-")) === 0
        ) {
          separators.push(cp);
        }
      }
      expect(
        sql
          .exec<{ doc: number }>(
            `SELECT DISTINCT doc FROM tv WHERE col = 'hyphens' AND doc IN (SELECT value FROM json_each(?))`,
            JSON.stringify(separators)
          )
          .toArray()
      ).toEqual([]);
    }
  );
});

test("searchTokens counts at least the index's tokens of text that once passed the cap", async () => {
  await runInDurableObject(
    env.ACCOUNT.get(env.ACCOUNT.idFromName("search-tokens-texts")),
    (_instance: AccountDO, state) => {
      const { sql } = state.storage;
      sql.exec(
        "CREATE VIRTUAL TABLE t USING fts5(v, tokenize = 'unicode61 remove_diacritics 2')"
      );
      sql.exec("CREATE VIRTUAL TABLE tv USING fts5vocab(t, instance)");
      const texts = [
        "in\u093E".repeat(8),
        "in\u064B".repeat(8),
        `a${"-\uE000".repeat(8)}`,
        "\u0898 ".repeat(8),
        `a${"\u0378-".repeat(8)}`,
        `a${"\u{40000}-".repeat(8)}`,
        "e\u0301a".repeat(8),
        "quarterly report",
      ];
      for (const [i, value] of texts.entries()) {
        sql.exec("INSERT INTO t (rowid, v) VALUES (?, ?)", i + 1, value);
      }
      const indexed = texts.map(
        (_, i) =>
          sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM tv WHERE doc = ?",
              i + 1
            )
            .one().n
      );
      expect(indexed).toEqual([8, 8, 9, 8, 8, 8, 1, 2]);
      expect(texts.map((value) => searchTokens(value))).toEqual([
        8, 8, 9, 8, 8, 8, 9, 2,
      ]);
    }
  );
});

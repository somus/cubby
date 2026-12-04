import { durableObjectDb } from "@cubby/sql/durable-object";
import type { Db } from "@cubby/store";
import { runInDurableObject } from "cloudflare:test";

/** Three of the 64 words start with "inv", so a common prefix matches most Emails. */
const WORDS = [
  "invoice information include internal invite insurance inventory interview meeting agenda",
  "project deadline budget review draft update quarterly report summary schedule travel",
  "booking customer account payment receipt order shipping delivery support ticket request",
  "team lunch friday monday office remote policy holiday contract proposal approval signature",
  "document attached please thanks question answer follow reminder event launch release",
  "feature design server network backup storage security password access",
]
  .join(" ")
  .split(" ");
const BODY_WORDS = 24;

/**
 * Indexes the Emails `from` to `from + count - 1` that seedMailboxEmails wrote, as delivery would:
 * a 24-word body over a 64-word vocabulary in which "quarterly" and "report" are common, the
 * phrase "quarterly report" ends one body in 50, and "zephyr" ends one in 1,000.
 */
const seedTextIndex = (db: Db, from: number, count: number) => {
  const words = WORDS.map((w, i) => `(${i}, '${w}')`).join(", ");
  db.transaction(() => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT i + 1 FROM n WHERE i < ?),
         j(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM j WHERE k < ${BODY_WORDS - 1}),
         words(k, w) AS (VALUES ${words})
       INSERT INTO fts_docs (rowid, subject, "from", "to", cc, bcc, body, attachments)
       SELECT i, 'Subject ' || (i / 3), 'Sender sender@example.com', 'me@example.org', '', '',
         (SELECT group_concat(w, ' ') FROM j JOIN words ON words.k = (i * 31 + j.k * 17 + (i / 7) * j.k) % 64)
           || CASE WHEN i % 50 = 0 THEN ' quarterly report' ELSE '' END
           || CASE WHEN i % 1000 = 0 THEN ' zephyr' ELSE '' END,
         ''
       FROM n`,
      from,
      from + count - 1
    );
    db.run(
      `INSERT INTO fts (rowid, subject, "from", "to", cc, bcc, body, attachments)
       SELECT rowid, subject, "from", "to", cc, bcc, body, attachments FROM fts_docs
       WHERE rowid BETWEEN ? AND ?`,
      from,
      from + count - 1
    );
  });
};

/** seedTextIndex over an Account seedMailboxAccount filled with `total` Emails, sliced like it. */
export const seedTextAccount = async (
  stub: DurableObjectStub,
  total: number
) => {
  for (let from = 1; from <= total; from += 50_000) {
    // oxlint-disable-next-line no-await-in-loop -- each slice commits before the next one
    await runInDurableObject(stub, (_instance, state) => {
      seedTextIndex(
        durableObjectDb(state.storage),
        from,
        Math.min(50_000, total - from + 1)
      );
    });
  }
};

/** The text flows the budget and the bench both measure, by name. */
export const TEXT_QUERIES = {
  "common prefix": "inv",
  phrase: '"quarterly report"',
  "rare word": "zephyr",
} as const;

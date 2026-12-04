// The AccountStore's Bayes token counts and training marks.
import type { MailAddress } from "@cubby/model";
import { IN_CHUNK, chunk } from "@cubby/sql";
import type { SqlValue } from "@cubby/sql";

import type { StoreContext } from "../core/context";
import { optionalMeta } from "../core/transaction";
import { writeMeta } from "../core/tx";
import type { BayesLabel } from "./email-store";

export interface BayesDocument {
  subject: string | null;
  ftsText: string;
  from: MailAddress[];
  replyTo: MailAddress[];
  trainedAs: BayesLabel | null;
}

export const bayesCounts = (
  ctx: StoreContext,
  tokens: readonly string[]
): Map<string, { ham: number; spam: number }> => {
  const out = new Map<string, { ham: number; spam: number }>();
  for (const slice of chunk(tokens, IN_CHUNK)) {
    for (const row of ctx.db.exec<{
      token: string;
      spamCount: number;
      hamCount: number;
    }>(
      `SELECT token, spamCount, hamCount FROM bayes_tokens WHERE token IN (${slice.map(() => "?").join(",")})`,
      ...slice
    )) {
      out.set(row.token, { ham: row.hamCount, spam: row.spamCount });
    }
  }
  return out;
};

/** `meta.bayes_token_rows`, counted once from the table for a model trained before it existed. */
const bayesTokenRows = (ctx: StoreContext): number => {
  const [stored] = ctx.db.exec<{ value: SqlValue }>(
    "SELECT value FROM meta WHERE key = 'bayes_token_rows'"
  );
  if (stored) {
    return Number(stored.value);
  }
  return (
    ctx.db.exec<{ n: number }>("SELECT count(*) AS n FROM bayes_tokens")[0]
      ?.n ?? 0
  );
};

export const addBayesCounts = (
  ctx: StoreContext,
  tokens: readonly string[],
  label: "spam" | "ham",
  delta: number,
  at: number,
  cap: number
): void => {
  ctx.db.transaction(() => {
    const column = label === "spam" ? "spamCount" : "hamCount";
    const distinct = [...new Set(tokens)];
    const existing = bayesCounts(ctx, distinct);
    let rows = bayesTokenRows(ctx);
    for (const token of distinct) {
      const counts = existing.get(token);
      if (counts === undefined) {
        if (delta > 0) {
          ctx.db.run(
            `INSERT INTO bayes_tokens (token, ${column}, updatedAt) VALUES (?, ?, ?)`,
            token,
            delta,
            at
          );
          rows += 1;
        }
        continue;
      }
      const next = { ...counts, [label]: Math.max(0, counts[label] + delta) };
      if (next.spam + next.ham === 0) {
        ctx.db.run("DELETE FROM bayes_tokens WHERE token = ?", token);
        rows -= 1;
        continue;
      }
      ctx.db.run(
        `UPDATE bayes_tokens SET ${column} = ?, updatedAt = ? WHERE token = ?`,
        next[label],
        at,
        token
      );
    }
    if (rows > cap) {
      ctx.db.run(
        "DELETE FROM bayes_tokens WHERE token IN (SELECT token FROM bayes_tokens ORDER BY updatedAt, token LIMIT ?)",
        rows - cap
      );
      rows = cap;
    }
    writeMeta(ctx.db, "bayes_token_rows", rows);
    const key = `bayes_${label}_docs`;
    writeMeta(ctx.db, key, Math.max(0, optionalMeta(ctx.db, key) + delta));
  });
};

export const bayesDocument = (
  ctx: StoreContext,
  emailId: number
): BayesDocument | null => {
  const [row] = ctx.db.exec<{
    subject: string | null;
    fromJson: string;
    replyToJson: string;
    trainedAs: BayesLabel | null;
    body: string;
  }>(
    `SELECT e.subject, e.fromJson, e.replyToJson, e.trainedAs, d.body
       FROM emails e JOIN fts_docs d ON d.rowid = e.id WHERE e.id = ?`,
    emailId
  );
  return row
    ? {
        from: JSON.parse(row.fromJson) as MailAddress[],
        ftsText: row.body,
        replyTo: JSON.parse(row.replyToJson) as MailAddress[],
        subject: row.subject,
        trainedAs: row.trainedAs,
      }
    : null;
};

export const markTrained = (
  ctx: StoreContext,
  emailId: number,
  label: BayesLabel
): void => {
  ctx.db.run("UPDATE emails SET trainedAs = ? WHERE id = ?", label, emailId);
};

export const bayesTotals = (
  ctx: StoreContext
): { hamDocs: number; spamDocs: number } => {
  // Each total is 0 before the first training.
  const [row] = ctx.db.exec<{ ham: SqlValue; spam: SqlValue }>(
    `SELECT (SELECT value FROM meta WHERE key = 'bayes_ham_docs') AS ham,
         (SELECT value FROM meta WHERE key = 'bayes_spam_docs') AS spam`
  );
  return {
    hamDocs: Number(row?.ham ?? null),
    spamDocs: Number(row?.spam ?? null),
  };
};

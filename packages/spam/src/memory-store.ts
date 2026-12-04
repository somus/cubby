// An in-memory TokenStore with the 200k cap and least-recently-updated eviction.
// A reference for the Account's SQLite implementation (worker/src/account/bayes.ts), and a test double.
import { BAYES_TOKEN_CAP } from "./bayes";
import type { BayesLabel, BayesTotals, TokenCounts, TokenStore } from "./bayes";

export interface MemoryTokenStore extends TokenStore {
  /** Number of token rows held. */
  readonly size: number;
}

export const createMemoryTokenStore = (
  cap: number = BAYES_TOKEN_CAP
): MemoryTokenStore => {
  // Map iteration order is insertion order; re-inserting on update keeps it LRU.
  const rows = new Map<string, TokenCounts>();
  const totals: BayesTotals = { hamDocs: 0, spamDocs: 0 };

  return {
    counts(tokens) {
      const out = new Map<string, TokenCounts>();
      for (const token of tokens) {
        const row = rows.get(token);
        if (row !== undefined) {
          out.set(token, { ...row });
        }
      }
      return out;
    },
    increment(tokens, label: BayesLabel, delta) {
      const docKey = label === "spam" ? "spamDocs" : "hamDocs";
      totals[docKey] = Math.max(0, totals[docKey] + delta);
      for (const token of tokens) {
        const row = rows.get(token) ?? { ham: 0, spam: 0 };
        row[label] = Math.max(0, row[label] + delta);
        rows.delete(token);
        if (row.spam + row.ham > 0) {
          rows.set(token, row);
        }
      }
      for (const oldest of rows.keys()) {
        if (rows.size <= cap) {
          break;
        }
        rows.delete(oldest);
      }
    },
    get size() {
      return rows.size;
    },
    totals() {
      return { ...totals };
    },
  };
};

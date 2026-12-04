// Email search and sort compiled to SQL over the store's tables, for any protocol:
// the protocol layer maps its own conditions onto `EmailSearchFilter` and `EmailSort`. Every statement is
// read-only. A header condition is decided per row over headerBlock by the caller's matcher, since
// the store parses no MIME.
import { Panic, Result } from "@cubby/result";
import { chunk, IN_CHUNK, MAX_PARAMS } from "@cubby/sql";
import type { Db, SqlValue } from "@cubby/sql";

import { readMeta } from "../core/tx";
import { MAILBOX_DESTROY_JOB } from "./mailbox-rules";
import { SEEN, VIEWER_OF_USER, viewerSeen } from "./seen";
import { ThreadSet } from "./thread-set";

/**
 * One condition: every property set must hold. Mailbox ids are numeric (0 matches none), dates are
 * receivedAt in epoch ms, keywords are matched lowercased, and the text properties search the
 * full-text index by token prefix, or by phrase where quoted (`ftsExpression`). `header` is a field
 * name, and optionally text its decoded value contains.
 */
export interface EmailSearchCondition {
  inMailbox?: number;
  /** In any of these Mailboxes: a sharee's visibility predicate (ADR 0033), never a client's. */
  inAnyMailbox?: number[];
  inMailboxOtherThan?: number[];
  before?: number;
  after?: number;
  minSize?: number;
  maxSize?: number;
  allInThreadHaveKeyword?: string;
  someInThreadHaveKeyword?: string;
  noneInThreadHaveKeyword?: string;
  hasKeyword?: string;
  notKeyword?: string;
  hasAttachment?: boolean;
  text?: string;
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
  header?: string[];
}
export interface EmailSearchOperator {
  operator: "AND" | "OR" | "NOT";
  conditions: EmailSearchFilter[];
}
export type EmailSearchFilter = EmailSearchCondition | EmailSearchOperator;

/** The full-text conditions and the fts columns each one searches. */
export const FTS_COLUMNS: Record<string, string | null> = {
  bcc: "bcc",
  body: "body",
  cc: "cc",
  from: "from",
  subject: "subject",
  text: null,
  to: "to",
};

export interface Sql {
  sql: string;
  params: SqlValue[];
}

export const TRUE: Sql = { params: [], sql: "1" };
export const FALSE: Sql = { params: [], sql: "0" };

export const join = (parts: readonly Sql[], op: "AND" | "OR"): Sql => {
  if (parts.length === 0) {
    return op === "AND" ? TRUE : FALSE;
  }
  return {
    params: parts.flatMap((p) => p.params),
    sql: parts.map((p) => `(${p.sql})`).join(` ${op} `),
  };
};

/**
 * What `unicode61 remove_diacritics 2` separates tokens at whatever its Unicode tables: white
 * space, control characters and ASCII punctuation. It makes every other code point it does not
 * classify a token character, unassigned ones and characters newer than its tables included
 * (U+0898, U+40000), so nothing else is surely a separator.
 */
const SEPARATOR =
  /[\s\p{Cc}\u0021-\u002F\u003A-\u0040\u005B-\u0060\u007B-\u007E]/u;

/**
 * What the index surely keeps inside a token: letters, digits and private-use characters, but for
 * U+19B0 to U+19C9 and U+1CF2 to U+1CF3, letters to JavaScript and marks to it. It also joins the
 * diacritics it folds, and splits at every mark it does not (U+093E, U+064B).
 */
const TOKEN_CHAR = /(?![\u19B0-\u19C9\u1CF2\u1CF3])[\p{L}\p{N}\p{Co}]/u;

/**
 * At least the number of tokens the full-text index makes of `text`: each character that may
 * start one, not a separator and after none that surely continues a token. Ordinary words count
 * one each; a word with a mark counts more. It counts by code point, so it does not depend on
 * which Unicode version either side knows. Measured for every code point from U+0001 to U+10FFFF:
 * none the index separates two letters at is in TOKEN_CHAR, and none in SEPARATOR makes a token
 * between hyphens (fts5vocab, workerd, 2026-10-26).
 */
export const searchTokens = (text: string): number => {
  let tokens = 0;
  let joined = false;
  for (const ch of text) {
    if (!(joined || SEPARATOR.test(ch))) {
      tokens += 1;
    }
    joined = TOKEN_CHAR.test(ch);
  }
  return tokens;
};

/**
 * The most tokens (`searchTokens`) a full-text search may look up: all of an IMAP SEARCH's BODY
 * and TEXT values together (`Limit` past it), and all of a JMAP filter's text conditions together
 * (`unsupportedFilter`). It counts the text as written, before `ftsExpression` drops repeated
 * terms, so it never counts fewer terms than are looked up. The index reads every match of each
 * term again, work no statement or row count shows. Over 250k Emails of Zipf-distributed text
 * (median body 1.1 KB, 1.06M distinct terms): the prefix `in` 64 times took 11.4 s and once 151 ms,
 * each 1 statement and 233,619 rows read; 64 distinct two-letter prefixes 2.6 s, 64 distinct
 * three-letter ones 660 ms, 64 whole words under 0.5 s (workerd, 2026-10-26).
 */
export const SEARCH_TEXT_TOKENS = 64;

/**
 * The fewest characters a term's last token needs to be searched as a prefix; a shorter one is a
 * whole word. A prefix expands to every term it starts, so the shorter it is the more it reads:
 * over the 250k Emails above, `t` expanded to 4,442 terms, `in` to 1,930, `inv` to 91. Length
 * alone bounds nothing: `PREFIX_PAGES` does.
 */
const PREFIX_MIN = 3;

/**
 * The most leaf pages (`TERM_PAGES_SQL`, about 4 KB each) a prefix's terms may span for it to be
 * searched as a prefix; past it, it is a whole word. FTS5 merges every term a prefix starts into one
 * doclist in memory, and SQLite answers SQLITE_NOMEM past a size; a whole word is read as it goes
 * and never did, `"zz"` over 40M positions, as a phrase and in NEAR too. First failures, in pages:
 * one term in every position 4,944 (20M positions; 3,959 passed), 60 terms in 250k-token rows
 * 5,547 (18M; 4,159 passed), rows of 200 distinct terms 22,382 (20M postings; 18,112 passed); over
 * 250k Emails of Zipf text three times the fixture above, `the*` 6,081 (17.5M positions), while
 * `un*` passed at 8,987 (workerd, 2026-10-27). The dense shapes fail first, so the cap is half of
 * their lowest failure. The estimate costs two index seeks per segment and stored form
 * (`storedForms`): 77 rows read and 2 ms over those 250k Emails for an ASCII prefix, whatever it
 * holds. A prefix the index stores in a form `storedForms` does not list is counted as its empty
 * range, so it is only as safe as that list.
 */
const PREFIX_PAGES = 2400;

/**
 * Whether the prefix that ends a term's text may be searched as a prefix (`prefixGuard`); else
 * it is searched as a whole word.
 */
export type PrefixGuard = (text: string) => boolean;

/**
 * The leaf pages the index's terms starting with any of some tokens span, summed over its segments
 * and the tokens: per segment, from its `fts_idx` entries, the page of the first term past the
 * range, counted whole as the range's last doclist may run into it (else the segment's last leaf,
 * the highest leaf rowid in `fts_data`), less the page of the last term at or before its start. A
 * main-index key is the byte `0` then the term, a blob; a leaf's rowid is the segment id shifted
 * left 37 plus the page (fts5.html, Appendix B). Two index seeks per segment and token, whatever
 * the range holds. One parameter, a JSON array of each token and whether it is a prefix; a prefix's
 * range ends before the token followed by U+10FFFF, a noncharacter, a whole word's before the token
 * followed by U+0001, which no longer term the index keeps holds there. A row per token that spans
 * a page, its index in the array and its pages, and a last row of index -1 that says the
 * statement ran.
 */
const TERM_PAGES_SQL = `WITH RECURSIVE k(i, lo, hi) AS (
    SELECT key, CAST('0' || (value ->> 0) AS BLOB),
      CAST('0' || (value ->> 0) || iif(value ->> 1, char(1114111), char(1)) AS BLOB) FROM json_each(?)),
  seg(id) AS (
    SELECT (SELECT min(segid) FROM fts_idx)
    UNION ALL SELECT (SELECT min(segid) FROM fts_idx WHERE segid > seg.id) FROM seg WHERE seg.id IS NOT NULL)
  SELECT k.i AS i, sum(
    coalesce((SELECT (pgno >> 1) + 1 FROM fts_idx WHERE segid = seg.id AND term >= k.hi ORDER BY term LIMIT 1),
      (SELECT max(rowid) - (seg.id << 37) + 1 FROM fts_data
       WHERE rowid BETWEEN seg.id << 37 AND (seg.id << 37) + 2147483647))
    - coalesce((SELECT pgno >> 1 FROM fts_idx WHERE segid = seg.id AND term <= k.lo ORDER BY term DESC LIMIT 1), 1)) AS pages
  FROM seg, k WHERE seg.id IS NOT NULL GROUP BY k.i
  UNION ALL SELECT -1, 0`;

/**
 * The run of characters the index surely keeps in one token (`TOKEN_CHAR`) that ends `text`, past
 * any separators. A mark or a character newer than the index's tables ends the run, so it is never
 * longer than the token.
 */
const lastRun = (text: string): string[] => {
  const chars = [...text];
  let end = chars.length;
  while (end > 0 && SEPARATOR.test(chars[end - 1] ?? "")) {
    end -= 1;
  }
  let start = end;
  while (start > 0 && TOKEN_CHAR.test(chars[start - 1] ?? "")) {
    start -= 1;
  }
  return chars.slice(start, end);
};

/**
 * ASCII letters lowercased, nothing else: the one folding unicode61 always does, so the key two
 * texts the index surely reads as one share. NFC or full lowercasing would join texts it tells
 * apart: precomposed and decomposed Hangul or Greek, Cherokee's cases.
 */
export const asciiLower = (text: string): string =>
  text.replaceAll(/[A-Z]/gu, (ch) => ch.toLowerCase());

/** The composed Latin letters `remove_diacritics 2` folds to their base letter. */
const LATIN_MARKED = /[\u00C0-\u024F\u1E00-\u1EFF]/gu;

/**
 * Every form the index may store the last token of `text` in, for the guard to count them all:
 * as typed and in NFC, lowercased or with ASCII alone lowercased, and with the marks of composed
 * Latin letters removed and final sigma as sigma. Reading one form only, the guard looked up empty
 * ranges for Hangul, kana with dakuten, Greek with tonos and Cyrillic й, which the index keeps as
 * written, and let their prefixes through. Empty forms are left out.
 */
export const storedForms = (text: string): string[] => {
  const raw = lastRun(text).join("");
  const nfc = lastRun(text.normalize("NFC")).join("");
  const latin = nfc
    .replaceAll(LATIN_MARKED, (ch) =>
      ch.normalize("NFD").replaceAll(/\p{M}/gu, "")
    )
    .normalize("NFC")
    .toLowerCase()
    .replaceAll("ς", "σ");
  return [
    ...new Set([
      asciiLower(raw),
      raw.toLowerCase(),
      asciiLower(nfc),
      nfc.toLowerCase(),
      latin,
    ]),
  ].filter((form) => form !== "");
};

/** A form as a key: a prefix or a whole word. */
const formKey = (form: string, prefix: boolean): string =>
  `${prefix ? "*" : '"'}${form}`;

/**
 * What one query has read that a later step of it needs again, so each is read once: the leaf
 * pages of the forms its guard counted (`formKey`), and the next Email id, kept by the first step
 * that reads it. A query reads and writes nothing between its steps.
 */
export interface QueryMemo {
  pages: Map<string, number>;
  nextEmail: number | null;
}

/** The next Email id, read once a query (`QueryMemo`). */
const nextEmailOf = (db: Db, memo: QueryMemo | undefined): number => {
  if (memo === undefined) {
    return readMeta(db, "next_email_id");
  }
  memo.nextEmail ??= readMeta(db, "next_email_id");
  return memo.nextEmail;
};

/**
 * The leaf pages of each form, a prefix or a whole word (`TERM_PAGES_SQL`), in order; null when
 * the index cannot say, its layout not the one the statement reads. One statement.
 */
const termPages = (
  db: Db,
  terms: readonly (readonly [string, boolean])[]
): number[] | null => {
  try {
    const pages = terms.map(() => 0);
    let ran = false;
    for (const row of db.exec<{ i: number; pages: number }>(
      TERM_PAGES_SQL,
      JSON.stringify(terms)
    )) {
      ran ||= row.i === -1;
      pages[row.i] = row.pages;
    }
    return ran ? pages : null;
  } catch (error) {
    // oxlint-disable-next-line no-console -- the search goes on with whole words; this says why
    console.warn(
      JSON.stringify({ error: String(error), outcome: "prefixPagesFailed" })
    );
    return null;
  }
};

/**
 * The leaf pages the index's terms starting with any of `forms` span (`termPages`), or with
 * `prefix` false, the terms that are one of them.
 */
export const storedPages = (
  db: Db,
  forms: readonly string[],
  prefix = true
): number | null =>
  termPages(
    db,
    forms.map((form) => [form, prefix])
  )?.reduce((sum, pages) => sum + pages, 0) ?? null;

/**
 * The leaf pages the index's terms starting with any of `forms` span, each form's kept in `memo`;
 * null when the index cannot say.
 */
const prefixPages = (
  db: Db,
  forms: readonly string[],
  memo: QueryMemo | undefined
): number | null => {
  const each = termPages(
    db,
    forms.map((form) => [form, true])
  );
  if (each === null) {
    return null;
  }
  for (const [i, form] of forms.entries()) {
    memo?.pages.set(formKey(form, true), each[i] ?? 0);
  }
  return each.reduce((sum, n) => sum + n, 0);
};

/**
 * The guard of one search over `db`'s index: the prefixes it searches as prefixes span at most
 * `most` leaf pages in all, the first come first; a later one past it, or one whose size the index
 * cannot tell, is searched as a whole word. FTS5 holds every prefix of a MATCH merged in memory at
 * once, and ORed conditions are now one MATCH; a search's lists share a statement too. One
 * statement per distinct prefix, cached, so each text is read the same way throughout the search.
 * Each form's pages are kept in `memo`, for the charge of the same search (`matchCost`).
 */
export const prefixGuard = (
  db: Db,
  most = PREFIX_PAGES,
  memo?: QueryMemo
): PrefixGuard => {
  const known = new Map<string, boolean>();
  let held = 0;
  return (text) => {
    const forms = storedForms(text);
    const key = forms.join("\u0000");
    let fits = known.get(key);
    if (fits === undefined) {
      const pages = prefixPages(db, forms, memo);
      fits = pages !== null && held + pages <= most;
      held += fits ? (pages ?? 0) : 0;
      known.set(key, fits);
    }
    return fits;
  };
};

/**
 * Whether the last token of `text` is searched as a prefix: it has PREFIX_MIN characters or more
 * in NFC, and the guard lets it.
 */
export const prefixable = (text: string, guard: PrefixGuard): boolean =>
  lastRun(text.normalize("NFC")).length >= PREFIX_MIN && guard(text);

/** A quoted term of a MATCH expression, and the `*` that makes its last token a prefix. */
const MATCH_TERM = /"(?<quoted>(?:[^"]|"")*)"(?<star>\s*\*)?/gu;

/** `MATCH_TERM` read where the parse is. */
const TERM_AT = new RegExp(MATCH_TERM.source, "uy");

/** Each run of characters the index surely keeps in one token (`TOKEN_CHAR`). */
const RUN = new RegExp(`(?:${TOKEN_CHAR.source})+`, "gu");

/**
 * How many times the pages of an AND's rarest operand a whole word beside it is charged at most:
 * FTS5 steps an AND by seeking each operand to the next rowid they may share, so a common word
 * beside a rare one reads few of its pages. A prefix is merged whole in memory, and its merge
 * (`PREFIX_MERGE`) is charged whole.
 * Over 250k Emails of Zipf text with English at the top of the ranks: the 16 most common words and
 * one of 120 pages, charged 8,468, took 73 ms with their total; 4 of them with `$seen`, sorted by
 * subject, 153 ms; 63 and one of 2 pages, 11 ms (workerd, 2026-10-28).
 */
const RAREST_FACTOR = 4;

/**
 * A MATCH expression as FTS5 reads it: AND and OR of tokens, a phrase an AND of its positions,
 * and a token the forms the index may store it in (indexes into a shared list of forms).
 */
type MatchNode =
  | { op: "AND" | "OR"; children: MatchNode[] }
  | { forms: number[]; prefix: boolean };

/** The forms of MATCH expressions, each once, as `TERM_PAGES_SQL` takes them. */
class FormList {
  readonly terms: [string, boolean][] = [];
  private readonly at = new Map<string, number>();

  index(form: string, prefix: boolean): number {
    const key = formKey(form, prefix);
    let i = this.at.get(key);
    if (i === undefined) {
      i = this.terms.push([form, prefix]) - 1;
      this.at.set(key, i);
    }
    return i;
  }
}

/**
 * A phrase's positions in one spelling, and the runs that key the spelling: a token per run, the
 * last a prefix, ANDed when there are several.
 */
const phraseOf = (
  text: string,
  prefixed: boolean,
  forms: FormList
): { key: string; node: MatchNode } => {
  const runs = text.match(RUN) ?? [];
  const children: MatchNode[] = runs.map((run, i) => {
    const prefix = prefixed && i === runs.length - 1;
    return {
      forms: storedForms(run).map((form) => forms.index(form, prefix)),
      prefix,
    };
  });
  return {
    key: runs.join("\u0000"),
    node:
      children.length === 1
        ? (children[0] as MatchNode)
        : { children, op: "AND" },
  };
};

/**
 * A quoted term: its positions as written, and, where removing every mark splits it differently
 * (the index joins the diacritics it folds, `TOKEN_CHAR`), those too, read beside them.
 */
const termOf = (
  text: string,
  prefixed: boolean,
  forms: FormList
): MatchNode => {
  const written = phraseOf(text, prefixed, forms);
  const bare = phraseOf(
    text.normalize("NFD").replaceAll(/\p{M}/gu, ""),
    prefixed,
    forms
  );
  return bare.key === written.key
    ? written.node
    : { children: [written.node, bare.node], op: "OR" };
};

/** Parses a MATCH expression of this module's making; throws on any other. */
const parseMatch = (text: string, forms: FormList): MatchNode => {
  let at = 0;
  const skip = () => {
    while (text[at] === " ") {
      at += 1;
    }
  };
  const expect = (token: string) => {
    skip();
    if (!text.startsWith(token, at)) {
      throw new Error(`MATCH expression: ${token} expected at ${at}`);
    }
    at += token.length;
  };
  const operand = (): MatchNode => {
    skip();
    if (text[at] === "(") {
      at += 1;
      // oxlint-disable-next-line no-use-before-define -- the grammar is recursive
      const node = expression();
      expect(")");
      return node;
    }
    if (text[at] === "{") {
      at = text.indexOf("}", at) + 1;
      expect(":");
      return operand();
    }
    TERM_AT.lastIndex = at;
    const term = TERM_AT.exec(text);
    if (term === null) {
      throw new Error(`MATCH expression: a term expected at ${at}`);
    }
    at = TERM_AT.lastIndex;
    const { quoted = "", star } = term.groups ?? {};
    return termOf(quoted.replaceAll('""', '"'), star !== undefined, forms);
  };
  const expression = (): MatchNode => {
    const children = [operand()];
    let op: "AND" | "OR" = "AND";
    for (;;) {
      skip();
      if (text.startsWith("AND", at)) {
        op = "AND";
      } else if (text.startsWith("OR", at)) {
        op = "OR";
      } else {
        break;
      }
      at += op.length;
      children.push(operand());
    }
    return children.length === 1
      ? (children[0] as MatchNode)
      : { children, op };
  };
  const node = expression();
  skip();
  if (at !== text.length) {
    throw new Error(`MATCH expression: unexpected text at ${at}`);
  }
  return node;
};

/**
 * What looking a token up costs beyond the matches it yields, in pages: a whole word's, and a
 * prefix's, whose terms FTS5 merges one by one into one doclist in memory, a cost that grows with
 * the pages the terms span. Measured as the time a prefix adds beyond the rows its matches cost,
 * over 250k Emails of Zipf text three times the fixture of `SEARCH_TEXT_TOKENS` (a page charged
 * stands for about 37 µs, `SEARCH_PAGES` for 330 ms): a prefix of about 12 pages added about 1 ms,
 * 37 pages 2.2 ms, 75 pages 2.4 ms, 150 pages 6.4 ms, 1,250 pages in every Email 49 ms; 64 words,
 * about 2 ms each (workerd, 2026-10-28). So a prefix is charged 50 pages and 1.2 times its own.
 */
const WORD_PAGES = 50;
const PREFIX_MERGE = 1.2;

/**
 * What a node reads, in pages, and the pages of the matches it may yield: a token its forms'
 * pages and its lookup (`WORD_PAGES`); an OR the sum of both; an AND the matches of its rarest
 * operand, each token beside it charged its lookup whole and its pages at most `RAREST_FACTOR`
 * times the rarest's, as the AND steps by seeking (nested operators whole).
 */
const nodeCost = (
  node: MatchNode,
  pages: readonly number[]
): { read: number; size: number; lookup: number } => {
  if (!("op" in node)) {
    const size = node.forms.reduce((sum, i) => sum + (pages[i] ?? 0), 0);
    const lookup = node.prefix
      ? WORD_PAGES + Math.ceil(PREFIX_MERGE * size)
      : WORD_PAGES;
    return { lookup, read: size + lookup, size };
  }
  const parts = node.children.map((child) => nodeCost(child, pages));
  if (node.op === "OR") {
    return {
      lookup: 0,
      read: parts.reduce((sum, part) => sum + part.read, 0),
      size: parts.reduce((sum, part) => sum + part.size, 0),
    };
  }
  const size =
    parts.length === 0 ? 0 : Math.min(...parts.map((part) => part.size));
  let read = 0;
  for (const [i, part] of parts.entries()) {
    const child = node.children[i];
    read +=
      child !== undefined && !("op" in child)
        ? Math.min(part.read - part.lookup, RAREST_FACTOR * size) + part.lookup
        : part.read;
  }
  return { lookup: 0, read, size };
};

/**
 * What MATCH expressions read, in pages (`nodeCost`), and the pages of the matches they may yield;
 * null when the index cannot say or an expression is not of this module's making.
 */
const matchCost = (
  db: Db,
  expressions: readonly string[],
  memo?: QueryMemo
): { read: number; size: number } | null => {
  const forms = new FormList();
  let nodes: MatchNode[];
  try {
    nodes = expressions.map((expression) => parseMatch(expression, forms));
  } catch (error) {
    // oxlint-disable-next-line no-console -- the search is refused; this says why
    console.warn(
      JSON.stringify({ error: String(error), outcome: "matchParseFailed" })
    );
    return null;
  }
  if (forms.terms.length === 0) {
    return { read: 0, size: 0 };
  }
  // The guard of this query has counted a prefix's forms already; any other form asks the index.
  const kept = forms.terms.map(([form, prefix]) =>
    memo?.pages.get(formKey(form, prefix))
  );
  const pages = kept.every((n) => n !== undefined)
    ? (kept as number[])
    : termPages(db, forms.terms);
  if (pages === null) {
    return null;
  }
  const costs = nodes.map((node) => nodeCost(node, pages));
  return {
    read: costs.reduce((sum, cost) => sum + cost.read, 0),
    size: costs.reduce((sum, cost) => sum + cost.size, 0),
  };
};

/**
 * The leaf pages MATCH expressions read in the index (`TERM_PAGES_SQL`), with each token's lookup:
 * each token occurrence, a phrase's included, in every form the index may store it
 * (`storedForms`), counted again each time it is written, as the index reads it again for each;
 * a prefix as its range, a whole word as its own term, at most `RAREST_FACTOR` times its AND's
 * rarest operand. One statement; null when the index cannot say or an expression is not of this
 * module's making.
 */
export const matchPages = (
  db: Db,
  expressions: readonly string[],
  memo?: QueryMemo
): number | null => matchCost(db, expressions, memo)?.read ?? null;

/**
 * The most leaf pages of the index (`matchPages`) the full-text searches of one Account request may
 * read, all its calls together, so that the request stays under about a third of a second of CPU
 * (ADR 0043). About 1 s of JavaScript CPU in one incoming request replaces a Durable Object's
 * isolate, dropping its WebSockets and failing its calls in flight, in every region and whatever
 * `cpu_ms` says; yielding within the request does not help, and separate requests do not add up;
 * in apac colos synchronous SQLite CPU counts too, about half the time from 1.1 s (staging,
 * 2026-10-27). Over 250k Emails of Zipf text three times the fixture of `SEARCH_TEXT_TOKENS`, the
 * dearest searches read a page in 28 to 38 µs before the lookups and lists below were charged: 16
 * three-letter prefixes ORed, 13,318 pages, 371 ms with their total, 458 ms ANDed with `$seen`; 64
 * ORed, 31,764 pages, 1.1 to 1.2 s. With the charges below, English words at the top of the ranks,
 * shapes built to exploit each charge and one call repeated 16 times in a request, the dearest
 * requests this lets through took: two calls of a word in every Email from position 19,999, 287
 * ms; 16 words ORed, collapsed to Threads by subject, 270 ms; an IMAP SEARCH of `$flagged` or a
 * word, 264 ms; two anchored searches of a word of 72 pages, 216 ms; that word ANDed with `$seen`,
 * 120 ms; 16 SearchSnippet/get of it, 177 ms (workerd, 2026-10-28). The bound is empirical: an estimate calibrated and checked against such
 * shapes, not a proof.
 */
export const SEARCH_PAGES = 9000;

/**
 * The rows of a full-text list SQLite builds into an index (an IN list) that cost what one page
 * read does: such a list holds every match, and one of every Email took about 135 ms over the 250k
 * Emails above, in each list of an OR of a word and `$seen` (workerd, 2026-10-27).
 */
const LIST_ROWS_PER_PAGE = 64;

/**
 * The most matches a leaf page of 4 KB may hold: a match takes 3 bytes or more of a doclist (its
 * rowid's delta, its position list's size and one position, a byte each at least).
 */
const MATCHES_PER_PAGE = 1366;

/**
 * The candidate rows a list is tested against that cost what one page read does: every Email, or
 * Membership, the statement steps through probes each of its lists. 64 lists of short prefixes
 * under NOT, each a few pages, took 1.73 s over 225k Memberships, about 27 ms per list (workerd,
 * 2026-10-28). A list is charged the Account's Email ids over this, whatever it holds.
 */
const PROBE_ROWS_PER_PAGE = 200;

/**
 * The rows that cost what one page read does for each condition SQLite decides on them by a
 * subquery: a search's own list for each other condition tested on its rows, and every Email or
 * Membership a statement steps for each Keyword, Mailbox or Thread condition its filter holds
 * (`Tests`). `"example"` with Archive and three `notKeyword` took 593 ms in two calls from
 * position 190,000 of 250k, about 0.4 µs per row and condition (workerd, 2026-10-28). Uncharged,
 * an IMAP SEARCH of 63 Keywords ORed over a 250k Mailbox took 4.1 to 6.3 s, 31 NOT KEYWORD 1.5 s, 4
 * 307 to 362 ms, beside 105 ms to answer every row; Email/query of 63 `hasKeyword` ORed with its
 * total 3.9 to 6.7 s, 8 325 ms: 0.15 to 0.28 µs per row and Keyword in a pass, and a count and a
 * page may each step every row. Charged, the dearest let through took: IMAP SEARCH of 3 NOT
 * KEYWORD over 250k, 245 to 254 ms; of 61 Keywords ORed over the 14,162 UIDs that fit, 203 ms;
 * Email/query of 3 `hasKeyword` ORed with its total, only the oldest Email matching, 238 to 243
 * ms (workerd, 2026-11-02, `search-sql-keys.bench.ts`). A Thread test probes a list built once
 * over every Email (`SHARED_KEYWORD`), charged a test of each row and one of every Email: with
 * one Thread of 20,000 unread Emails, `allInThreadHaveKeyword: $seen` took 169 to 178 ms for
 * 5,208 pages, ORed with a `hasKeyword` 258 to 290 ms for 7,813, four ORed 668 to 695 ms for
 * 20,833; 16 `hasKeyword` sorts 710 to 742 ms for 41,667 (workerd, 2026-11-02).
 */
export const TEST_ROWS_PER_PAGE = 96;

/**
 * How a request reads a search's result: its first index (negative from the end), and whether it
 * sorts every row anyway, paging from an anchor or reading the whole result (Email/queryChanges).
 */
export interface SearchRead {
  position: number;
  sortsAll: boolean;
  /**
   * Whether it pages from an anchor, whose position ranks every row before the page steps them
   * again; Email/queryChanges reads the whole result in one statement.
   */
  anchored: boolean;
}

/**
 * The first index from which a page walked in date order is charged the probes of its list, as the
 * walk tests every Email it passes against it: two calls of a word in every Email of 250k took 270
 * to 285 ms from positions 5,000 to 19,999, and before this charge 321 ms from 200,000; from
 * 20,000 one call runs, about 150 ms (workerd, 2026-10-28).
 */
const WALK_PROBED_FROM = 20_000;

/**
 * The most keys or conditions, operators included, one IMAP SEARCH or JMAP filter may hold. Each is
 * tested or probed for every row a statement reads; the full-text, substring and header ones are
 * charged to the budget, and so are those SQLite decides by a subquery (`TEST_ROWS_PER_PAGE`), so
 * this bounds the rest, column comparisons and UID tests: `NOT UID n` written thousands of times in
 * one IMAP line would test each row thousands of times (ADR 0048).
 */
export const SEARCH_KEYS = 64;

/** The longest header field name searched for: a line holds at most 998 characters (RFC 5322 §2.1.1). */
export const SEARCH_NAME_CHARS = 998;

/** The longest substring or header value searched for, which each row read is matched against. */
export const SEARCH_VALUE_CHARS = 1024;

/** What one Account request's full-text searches may still read, in pages (`SEARCH_PAGES`). */
export interface SearchBudget {
  pages: number;
}

export const searchBudget = (): SearchBudget => ({ pages: SEARCH_PAGES });

/**
 * The rows a scan tests in JavaScript, once for each key or condition that reads them, that cost what
 * one page read does (ADR 0048): an IMAP SEARCH of an empty subject over 10k Memberships took 17 ms,
 * of a short ASCII one over 250k, the Account's first search, 321 to 425 ms; Email/query of a header
 * condition over 10k empty header blocks 33 ms, which pays a row more for each candidate. At 14 a
 * page, FROM over the 98k typical Emails that fit took 295 to 325 ms in runs on a loaded machine
 * (workerd, 2026-10-29).
 */
const SCAN_TESTS_PER_PAGE = 13;

/**
 * The bytes of an ASCII subject or address list a key matches that cost what one page read does
 * (ADR 0048): 60 short addresses, 1.7 KB of JSON, took 13.4 µs a row to parse and match (workerd,
 * 2026-10-29).
 */
const SCAN_BYTES_PER_PAGE = 3000;

/**
 * The bytes of a header block, or of a subject or address list that is not ASCII, that a key or
 * condition reads that cost what one page read does (ADR 0048). Their cost turns on what a sender
 * wrote, not on their size alone: HEADER over 2 KB blocks of `X:` fields, bare LF, took 196 µs a
 * block, 2.4 KB of `Received` 20 µs; a subject of 400 U+FDFA, which NFKD writes as 18 characters each,
 * 23 µs (workerd, 2026-10-29). These are charged at the dearest.
 */
const SCAN_DEAR_BYTES_PER_PAGE = 300;

/**
 * The pages a scan's work costs: `tests` rows tested, once for each key or condition that reads
 * them, and the bytes they read, each counted once per key or condition: `bytes` of ASCII subjects
 * and address lists, and `dearBytes` of header blocks and of other subjects and address lists.
 */
export const scanPages = (
  tests: number,
  bytes: number,
  dearBytes: number
): number =>
  tests / SCAN_TESTS_PER_PAGE +
  bytes / SCAN_BYTES_PER_PAGE +
  dearBytes / SCAN_DEAR_BYTES_PER_PAGE;

/**
 * One search's full-text work: its MATCH expressions; those of them SQLite builds into an IN list
 * and probes for each row it steps (`lists`); the one whose every match it steps through (`own`),
 * with the conditions it tests on each of those rows (`tests`), whether it also probes, sorts or
 * collapses every row (`probed`) and how many times it steps them (`passes`); and how often it
 * reads them.
 */
export interface SearchWork {
  /** What the query has read already (`QueryMemo`); absent for a search outside a plan. */
  memo?: QueryMemo | undefined;
  matches: readonly string[];
  lists: readonly string[];
  own: {
    match: string;
    tests: number;
    probed: boolean;
    passes: number;
    /** Whether a count of its rows probes `stale_fts` for each. */
    staleProbe: boolean;
  } | null;
  reads: number;
  /**
   * The tests of a row SQLite may run outside an own list (`Tests`): the rows its statements may
   * step times their tests of each, and every Email for each Thread list they build.
   */
  tested: number;
}

/**
 * What the lists a search steps through or probes cost (`spendSearch`): each one's pages and its
 * rows, again for each pass and condition tested, and its probes; null when the index cannot tell.
 */
const rowedPages = (
  db: Db,
  rowed: readonly NonNullable<SearchWork["own"]>[],
  memo: QueryMemo | undefined
): number | null => {
  const emails = nextEmailOf(db, memo);
  let pages = 0;
  for (const { match, passes, probed, staleProbe, tests } of rowed) {
    const listed = matchCost(db, [match], memo);
    if (listed === null) {
      return null;
    }
    const rows = Math.min(emails, listed.size * MATCHES_PER_PAGE);
    pages +=
      listed.read +
      passes * Math.ceil(rows / LIST_ROWS_PER_PAGE) +
      tests * Math.ceil(rows / TEST_ROWS_PER_PAGE) +
      (probed ? Math.ceil(emails / PROBE_ROWS_PER_PAGE) : 0) +
      (staleProbe ? Math.ceil(rows / PROBE_ROWS_PER_PAGE) : 0);
  }
  return pages;
};

/**
 * Takes a search's pages from `budget`, times its reads: what its terms read (`matchPages`); the
 * rows of each list and of its own (`LIST_ROWS_PER_PAGE`), at most every Email id and at most the
 * matches its pages hold (`MATCHES_PER_PAGE`), its own's again for each condition tested on them
 * (`TEST_ROWS_PER_PAGE`);
 * and the probes (`PROBE_ROWS_PER_PAGE`) of each list, and of its own when probed. Then, once, its
 * tests of rows (`tested`, `TEST_ROWS_PER_PAGE`). False, taking
 * nothing, past what is left, or when the index cannot tell its size (`prefixPagesFailed` says
 * why).
 */
export const spendSearch = (
  db: Db,
  budget: SearchBudget,
  work: SearchWork
): boolean => {
  if (work.matches.length === 0 && work.tested === 0) {
    return true;
  }
  const { own } = work;
  const rowed = [
    ...work.lists.map((match) => ({
      match,
      passes: 1,
      probed: true,
      staleProbe: false,
      tests: 0,
    })),
    ...(own === null ? [] : [own]),
  ];
  const read = work.matches.filter(
    (match) => !rowed.some((r) => r.match === match)
  );
  const readPages = read.length === 0 ? 0 : matchPages(db, read, work.memo);
  if (readPages === null) {
    return false;
  }
  const listed = rowed.length === 0 ? 0 : rowedPages(db, rowed, work.memo);
  if (listed === null) {
    return false;
  }
  const pages =
    (readPages + listed) * work.reads + work.tested / TEST_ROWS_PER_PAGE;
  if (pages > budget.pages) {
    return false;
  }
  budget.pages -= pages;
  return true;
};

/** A letter, combining mark or digit: what a word is made of. */
const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;
/**
 * White space, and every control character: FTS5 reads its query as a C string, so a NUL would end
 * it mid-string ("unterminated string").
 */
const SPACE = /[\s\p{Cc}]/u;
const PHRASE_ESCAPED = new Set(["'", '"', "\\"]);

interface TextTerm {
  text: string;
  phrase: boolean;
}

/**
 * The phrase the quote at `open` starts: its text with escapes removed, and the index of its
 * closing quote. A single quote closes only where no letter or digit follows it. Null when the
 * phrase never closes.
 */
const readPhrase = (
  chars: readonly string[],
  open: number
): { text: string; close: number } | null => {
  const quote = chars[open];
  let text = "";
  for (let i = open + 1; i < chars.length; i += 1) {
    const ch = chars[i] ?? "";
    const next = chars[i + 1] ?? "";
    if (ch === "\\" && PHRASE_ESCAPED.has(next)) {
      text += next;
      i += 1;
    } else if (ch === quote && (quote === '"' || !WORD_CHAR.test(next))) {
      return { close: i, text };
    } else {
      text += ch;
    }
  }
  return null;
};

/**
 * The phrase a quote at `i` opens, or null. A single quote opens one only where no letter or digit
 * precedes it. Once a kind of quote fails to close, no later one of that kind can, so it is not
 * tried again and the split stays linear.
 */
const phraseAt = (
  chars: readonly string[],
  i: number,
  unmatched: Set<string>
): { text: string; close: number } | null => {
  const ch = chars[i] ?? "";
  const opens =
    ch === '"' || (ch === "'" && !WORD_CHAR.test(chars[i - 1] ?? ""));
  if (!opens || unmatched.has(ch)) {
    return null;
  }
  const phrase = readPhrase(chars, i);
  if (phrase === null) {
    unmatched.add(ch);
  }
  return phrase;
};

/**
 * Splits search text as RFC 8621 §4.4.1 reads it: text between matched quotes is a phrase, in
 * which a backslash escapes `'`, `"` and `\`; white space divides the rest into terms, so "don't"
 * stays a word. A quote that is never matched is part of a term.
 */
const textTerms = (text: string): TextTerm[] => {
  const chars = [...text];
  const terms: TextTerm[] = [];
  const unmatched = new Set<string>();
  let word = "";
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i] ?? "";
    const phrase = phraseAt(chars, i, unmatched);
    if (phrase === null && !SPACE.test(ch)) {
      word += ch;
    } else {
      terms.push({ phrase: false, text: word });
      word = "";
    }
    if (phrase !== null) {
      terms.push({
        phrase: true,
        text: phrase.text.replaceAll(/\p{Cc}/gu, " "),
      });
      i = phrase.close;
    }
  }
  terms.push({ phrase: false, text: word });
  return terms.filter((t) => WORD_CHAR.test(t.text));
};

/**
 * Turns free text into an FTS5 expression: a quoted phrase becomes an FTS5 phrase, every other
 * term a prefix token (`"invoi"*`), or a whole word when `prefixable` says no, all ANDed, and a
 * column filter limits it to one column. A repeated term, ASCII case aside, is looked up once: FTS5 reads
 * each copy's matches again. Null when the text has no searchable token.
 */
export const ftsExpression = (
  text: string,
  column: string | null,
  guard: PrefixGuard
): string | null => {
  const distinct = new Map<string, TextTerm>();
  for (const t of textTerms(text)) {
    const key = `${t.phrase ? '"' : "*"}${asciiLower(t.text)}`;
    if (!distinct.has(key)) {
      distinct.set(key, t);
    }
  }
  const terms = [
    ...new Set(
      [...distinct.values()].map(
        (t) =>
          `"${t.text.replaceAll('"', '""')}"${t.phrase || !prefixable(t.text, guard) ? "" : "*"}`
      )
    ),
  ];
  if (terms.length === 0) {
    return null;
  }
  const body = terms.join(" AND ");
  return column === null ? body : `{${column}} : (${body})`;
};

/**
 * Whose `$seen` a query reads (ADR 0024): a User id, whose viewer id the SQL looks up, or null for
 * the shared Keyword (the owner's).
 */
type Viewer = string | null;

/**
 * Whose view a query takes: the viewer's `$seen`, and for a sharee the readable Mailboxes as a JSON
 * array (ADR 0033), which limit every test of another Email of a Thread or another Mailbox of an
 * Email to what they see. Null `mailboxes`: every Mailbox.
 */
interface Scope {
  viewer: Viewer;
  mailboxes: string | null;
  /** Which prefix terms the index can afford (`prefixGuard`). */
  guard: PrefixGuard;
  /** Each filter's `textOnly` expression, once worked out. */
  texts: WeakMap<EmailSearchFilter, string | null | undefined>;
}

/** Every prefix searched as a whole word: for a caller that compiles a filter without an index. */
const WHOLE_WORDS: PrefixGuard = () => false;

/** A public entry's viewer as the scope the compilers take. */
const scopeOf = (
  viewer: Viewer | Scope,
  guard: PrefixGuard = WHOLE_WORDS
): Scope =>
  typeof viewer === "object" && viewer !== null
    ? viewer
    : { guard, mailboxes: null, texts: new WeakMap(), viewer };

/** Whether an Email, any Email of its Thread, or every Email of its Thread has a Keyword. */
type KeywordTest = "email" | "some" | "all";

/*
 * A Thread test is a list of Threads SQLite builds once and probes for each row: `some`, the
 * Threads with an Email that has the Keyword; `all`, those without an Email that lacks it. Tested
 * per row against the row's own Thread instead, each row read every Email of its Thread, so one
 * Thread of 5,000 unread Emails took 3.1 s for `someInThreadHaveKeyword: $seen` at 250k Emails
 * (workerd, 2026-11-02).
 */
const SHARED_KEYWORD: Record<KeywordTest, string> = {
  all: "e.threadId NOT IN (SELECT t.threadId FROM emails t WHERE NOT EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = t.id AND k.keyword = ?))",
  email:
    "EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = e.id AND k.keyword = ?)",
  some: "e.threadId IN (SELECT t.threadId FROM keywords k JOIN emails t ON t.id = k.emailId WHERE k.keyword = ?)",
};

const VIEWER_SEEN: Record<KeywordTest, string> = {
  all: `e.threadId NOT IN (SELECT t.threadId FROM emails t WHERE NOT ${viewerSeen("t.id", VIEWER_OF_USER)})`,
  email: viewerSeen("e.id", VIEWER_OF_USER),
  some: `e.threadId IN (SELECT t.threadId FROM emails t WHERE ${viewerSeen("t.id", VIEWER_OF_USER)})`,
};

/**
 * A Keyword test of the Thread's visible Emails alone, for a sharee: `some` holds when a visible
 * one has it, `all` when every visible one has it. Lists, as the Account's are, read from the
 * Memberships of the Mailboxes the sharee reads: built from every Email and tested for its
 * visibility instead, one Thread condition took 354 to 381 ms at 250k Emails, half of them
 * visible (workerd, 2026-11-02).
 */
const visibleThreadKeyword = (
  test: "some" | "all",
  has: Sql,
  mailboxes: string
): Sql => {
  const visible =
    "memberships tv CROSS JOIN emails t ON t.id = tv.emailId WHERE tv.mailboxId IN (SELECT value FROM json_each(?))";
  return test === "some"
    ? {
        params: [mailboxes, ...has.params],
        sql: `e.threadId IN (SELECT t.threadId FROM ${visible} AND ${has.sql})`,
      }
    : {
        params: [mailboxes, ...has.params],
        sql: `e.threadId NOT IN (SELECT t.threadId FROM ${visible} AND NOT ${has.sql})`,
      };
};

/** A Keyword test as the viewer has it: their own `$seen`, else the shared Keyword. */
const keywordSql = (test: KeywordTest, value: string, scope: Scope): Sql => {
  const keyword = value.toLowerCase();
  const { viewer, mailboxes } = scope;
  const own = viewer !== null && keyword === SEEN;
  if (test !== "email" && mailboxes !== null) {
    return visibleThreadKeyword(
      test,
      own
        ? { params: [viewer], sql: viewerSeen("t.id", VIEWER_OF_USER) }
        : {
            params: [keyword],
            sql: "EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = t.id AND k.keyword = ?)",
          },
      mailboxes
    );
  }
  return own
    ? { params: [viewer], sql: VIEWER_SEEN[test] }
    : { params: [keyword], sql: SHARED_KEYWORD[test] };
};

const not = ({ params, sql }: Sql): Sql => ({ params, sql: `NOT ${sql}` });

/** SQL for one property of a condition. Header is handled by the caller. */
// fallow-ignore-next-line complexity -- one case per condition, moved from jmap/src/mail/email-filter.ts
const leafSql = (
  key: keyof EmailSearchCondition,
  value: EmailSearchCondition[keyof EmailSearchCondition],
  scope: Scope
): Sql => {
  switch (key) {
    case "inAnyMailbox": {
      // A list the planner may drive from: the readable Mailboxes' Memberships, read on their
      // (mailboxId, uid) index, rather than a probe of every Email the sort walks.
      return {
        params: [JSON.stringify(value)],
        sql: "e.id IN (SELECT m.emailId FROM memberships m WHERE m.mailboxId IN (SELECT value FROM json_each(?)))",
      };
    }
    case "inMailbox": {
      return {
        params: [value as number],
        sql: "EXISTS (SELECT 1 FROM memberships m WHERE m.emailId = e.id AND m.mailboxId = ?)",
      };
    }
    case "inMailboxOtherThan": {
      const ids = value as number[];
      // A sharee's other Mailboxes are only those they see.
      const seen =
        scope.mailboxes === null
          ? ""
          : " AND m.mailboxId IN (SELECT value FROM json_each(?))";
      return {
        params: scope.mailboxes === null ? ids : [...ids, scope.mailboxes],
        sql: `EXISTS (SELECT 1 FROM memberships m WHERE m.emailId = e.id AND m.mailboxId NOT IN (${ids.map(() => "?").join(", ")})${seen})`,
      };
    }
    case "before": {
      return { params: [value as number], sql: "e.receivedAt < ?" };
    }
    case "after": {
      return { params: [value as number], sql: "e.receivedAt >= ?" };
    }
    case "minSize": {
      return { params: [value as number], sql: "e.size >= ?" };
    }
    case "maxSize": {
      return { params: [value as number], sql: "e.size < ?" };
    }
    case "hasKeyword": {
      return keywordSql("email", value as string, scope);
    }
    case "notKeyword": {
      return not(keywordSql("email", value as string, scope));
    }
    case "allInThreadHaveKeyword": {
      return keywordSql("all", value as string, scope);
    }
    case "someInThreadHaveKeyword": {
      return keywordSql("some", value as string, scope);
    }
    case "noneInThreadHaveKeyword": {
      return not(keywordSql("some", value as string, scope));
    }
    case "hasAttachment": {
      return { params: [Number(value as boolean)], sql: "e.hasAttachment = ?" };
    }
    default: {
      // The full-text conditions are gathered by `splitAnd`.
      throw new Panic({ message: `${key} is not a leaf condition` });
    }
  }
};

const hasHeaderCondition = (filter: EmailSearchFilter): boolean =>
  "operator" in filter
    ? filter.conditions.some(hasHeaderCondition)
    : filter.header !== undefined;

/**
 * What SQLite does for each row a statement steps beyond comparing its columns (`TEST_ROWS_PER_PAGE`):
 * `perRow` tests, a subquery of a Keyword or a Mailbox or a probe of a Thread list, and `lists`,
 * the Thread lists it builds once over every Email (`SHARED_KEYWORD`).
 */
export interface Tests {
  perRow: number;
  lists: number;
}

const NO_TESTS: Tests = { lists: 0, perRow: 0 };

/** The conditions and keyword sorts SQLite tests each row for, and those that build a Thread list. */
const ROW_TESTS: ReadonlySet<string> = new Set([
  "allInThreadHaveKeyword",
  "hasKeyword",
  "inAnyMailbox",
  "inMailbox",
  "inMailboxOtherThan",
  "noneInThreadHaveKeyword",
  "notKeyword",
  "someInThreadHaveKeyword",
]);
const addTests = (a: Tests, b: Tests): Tests => ({
  lists: a.lists + b.lists,
  perRow: a.perRow + b.perRow,
});

/** The lists built once: a Thread test's, and a sharee's visible Emails (`visibleOnly`). */
const LISTS: ReadonlySet<string> = new Set([
  "allInThreadHaveKeyword",
  "inAnyMailbox",
  "noneInThreadHaveKeyword",
  "someInThreadHaveKeyword",
]);

/**
 * The tests (`Tests`) of the given condition or sort properties and their values, a repeated one
 * each time. A Thread list of a viewer's own `$seen` weighs two: each Email it reads looks up their
 * own row and the shared Keyword (owner 166 to 168 ms, a User 203 to 234 ms, at 250k Emails,
 * workerd, 2026-11-02).
 */
const propertyTests = (
  properties: readonly (readonly [string, unknown])[],
  viewer: Viewer
): Tests => {
  let tests = NO_TESTS;
  for (const [property, value] of properties) {
    const own = viewer !== null && String(value).toLowerCase() === SEEN ? 2 : 1;
    tests = addTests(tests, {
      lists: LISTS.has(property) ? own : 0,
      perRow: ROW_TESTS.has(property) ? 1 : 0,
    });
  }
  return tests;
};

/** The tests (`Tests`) of a filter's every condition as `viewer` has it; none without a filter. */
const testsOf = (filter: EmailSearchFilter | null, viewer: Viewer): Tests => {
  if (filter === null) {
    return NO_TESTS;
  }
  if (!("operator" in filter)) {
    return propertyTests(Object.entries(filter), viewer);
  }
  let tests = NO_TESTS;
  for (const c of filter.conditions) {
    tests = addTests(tests, testsOf(c, viewer));
  }
  return tests;
};

/**
 * A conjunct of an AND, compiled; `key` names a lone condition property, and `tests` counts its
 * tests of each row (`Tests.perRow`).
 */
interface Conjunct {
  key: keyof EmailSearchCondition | null;
  sql: Sql;
  tests: number;
}

/**
 * Expressions joined by `op`, each distinct one (ASCII case aside, `asciiLower`) once, as a repeated
 * term is. A null expression matches nothing: AND is null when any is, OR when all are.
 */
const matchOf = (
  parts: readonly (string | null)[],
  op: "AND" | "OR"
): string | null => {
  const found = parts.filter((p): p is string => p !== null);
  if (op === "AND" ? found.length < parts.length : found.length === 0) {
    return null;
  }
  const distinct = [
    ...new Map(found.map((x) => [asciiLower(x), x] as const)).values(),
  ];
  return distinct.length === 1
    ? (distinct[0] ?? null)
    : distinct.map((x) => `(${x})`).join(` ${op} `);
};

/**
 * The one MATCH expression of a filter that only searches text: a condition of full-text
 * properties alone, or an AND or OR of such filters. FTS5 takes AND, OR and column filters in one
 * expression, so the index is searched once for them all, where an IN list for each searched it
 * again and kept every match: 64 prefixes ORed took 5.3 s as lists over 250k Emails (workerd,
 * 2026-10-27). Null when it matches nothing (a condition without a searchable token, or an OR of
 * only such); undefined for any other filter. Kept in the scope, so a nested filter is worked out
 * once.
 */
const textOnly = (
  filter: EmailSearchFilter,
  scope: Scope
): string | null | undefined => {
  if (scope.texts.has(filter)) {
    return scope.texts.get(filter);
  }
  let text: string | null | undefined;
  if (!("operator" in filter)) {
    const entries = Object.entries(filter) as [string, string][];
    text =
      entries.length === 0 || entries.some(([key]) => !(key in FTS_COLUMNS))
        ? undefined
        : matchOf(
            entries.map(([key, value]) =>
              ftsExpression(value, FTS_COLUMNS[key] ?? null, scope.guard)
            ),
            "AND"
          );
  } else if (filter.operator !== "NOT" && filter.conditions.length > 0) {
    const parts = filter.conditions.map((c) => textOnly(c, scope));
    text = parts.includes(undefined)
      ? undefined
      : matchOf(parts as (string | null)[], filter.operator);
  }
  scope.texts.set(filter, text);
  return text;
};

/** The branches of an OR, or of a NOT, which negates their OR: nested ORs flattened. */
const disjuncts = (
  conditions: readonly EmailSearchFilter[]
): EmailSearchFilter[] =>
  conditions.flatMap((c) =>
    "operator" in c && c.operator === "OR" ? disjuncts(c.conditions) : [c]
  );

/**
 * The conjuncts of an AND or a condition, nested ANDs flattened, with every full-text condition
 * among them, and beside one every OR that only searches text (`textOnly`), merged into one MATCH
 * expression (`match`), so the index is searched once (a text and a `from` condition of 234,376 matches:
 * 953,128 rows read to count as two IN lists, 234,376 as one MATCH; measured in workerd,
 * 2026-10-23). `match` is null when there is none, or when one matches nothing: then `rest` holds
 * FALSE. Header conditions are left to the caller.
 */
const splitAnd = (
  filter: EmailSearchFilter,
  scope: Scope,
  compile: (filter: EmailSearchOperator) => Sql
): { match: string | null; rest: Conjunct[] } => {
  const expressions: (string | null)[] = [];
  const rest: Conjunct[] = [];
  const ors: { filter: EmailSearchOperator; text: string | null }[] = [];
  const visit = (f: EmailSearchFilter): void => {
    if (!("operator" in f)) {
      for (const [key, value] of Object.entries(f) as [
        keyof EmailSearchCondition,
        EmailSearchCondition[keyof EmailSearchCondition],
      ][]) {
        if (key in FTS_COLUMNS) {
          expressions.push(
            ftsExpression(
              value as string,
              FTS_COLUMNS[key] ?? null,
              scope.guard
            )
          );
        } else if (key !== "header") {
          rest.push({
            key,
            sql: leafSql(key, value, scope),
            tests: propertyTests([[key, value]], null).perRow,
          });
        }
      }
    } else if (f.operator === "AND") {
      for (const c of f.conditions) {
        visit(c);
      }
    } else {
      const text = textOnly(f, scope);
      if (text === undefined) {
        rest.push({
          key: null,
          sql: compile(f),
          tests: testsOf(f, null).perRow,
        });
      } else {
        ors.push({ filter: f, text });
      }
    }
  };
  visit(filter);
  // Beside a full-text condition, or with nothing else, an OR of text joins the MATCH; beside
  // other conditions alone it stays one list of its own, which a Keyword the AND names can seed.
  const fold = expressions.length > 0 || rest.length === 0;
  for (const { filter: f, text } of ors) {
    if (fold) {
      expressions.push(text);
    } else {
      rest.push({ key: null, sql: compile(f), tests: 0 });
    }
  }
  if (expressions.includes(null)) {
    return {
      match: null,
      rest: [...rest, { key: null, sql: FALSE, tests: 0 }],
    };
  }
  return {
    match: expressions.length === 0 ? null : matchOf(expressions, "AND"),
    rest,
  };
};

const ftsIn = (match: string): Sql => ({
  params: [match],
  sql: "e.id IN (SELECT rowid FROM fts WHERE fts MATCH ?)",
});

/**
 * A full-text test of the one Email `e`: the index probed at its rowid, for a filter decided over a
 * few given Emails (`emailsMatching`), where `ftsIn` would read every match in the Account.
 */
const ftsProbe = (match: string): Sql => ({
  params: [match],
  sql: "EXISTS (SELECT 1 FROM fts WHERE fts MATCH ? AND rowid = e.id)",
});

/**
 * A plan's full-text searches, each distinct MATCH expression (ASCII case aside) once, in the order
 * named: the `n`th is read as the list `f<n>` (`withLists`), so a statement that reads the result
 * more than once can search the index once for each. `fts` is a condition in the `ftsIn` form
 * that reads its list.
 */
const ftsLists = () => {
  const matches: string[] = [];
  const names = new Map<string, string>();
  const name = (match: string): string => {
    const key = asciiLower(match);
    let named = names.get(key);
    if (named === undefined) {
      named = `f${matches.length}`;
      names.set(key, named);
      matches.push(match);
    }
    return named;
  };
  const fts = (match: string): Sql => ({
    params: [],
    sql: `e.id IN ${name(match)}`,
  });
  return { fts, matches, name };
};

/**
 * `body` with the plan's full-text lists and then `ctes` named before it. A list is materialized
 * when the statement reads it more than once: inlined, each read searches the index again
 * (workerd, 2026-10-27). A materialized list costs one more read of each match.
 */
const withLists = (
  matches: readonly string[],
  body: Sql,
  materialized = false,
  ctes: readonly Sql[] = []
): Sql => {
  const named = [
    ...matches.map((match, i) => ({
      params: [match],
      sql: `f${i}(id) AS ${materialized ? "MATERIALIZED " : ""}(SELECT rowid FROM fts WHERE fts MATCH ?)`,
    })),
    ...ctes,
  ];
  if (named.length === 0) {
    return body;
  }
  return {
    params: [...named.flatMap((c) => c.params), ...body.params],
    sql: `WITH ${named.map((c) => c.sql).join(", ")} ${body.sql}`,
  };
};

/**
 * Compiles a header-free filter to one SQL boolean expression over `emails e`, with full-text
 * conditions in the `fts` form.
 */
const compileFilter = (
  filter: EmailSearchFilter,
  scope: Scope,
  fts = ftsIn
): Sql => {
  if ("operator" in filter && filter.operator !== "AND") {
    // The branches that only search text are one MATCH (`textOnly`); any other branch repeated,
    // ASCII case aside, is tested once.
    const texts: (string | null)[] = [];
    const branches = new Map<string, Sql>();
    for (const c of disjuncts(filter.conditions)) {
      const text = textOnly(c, scope);
      if (text === undefined) {
        const sql = compileFilter(c, scope, fts);
        branches.set(asciiLower(JSON.stringify([sql.sql, sql.params])), sql);
      } else {
        texts.push(text);
      }
    }
    const text = matchOf(texts, "OR");
    const any = join(
      text === null
        ? [...branches.values()]
        : [fts(text), ...branches.values()],
      "OR"
    );
    return filter.operator === "NOT"
      ? { params: any.params, sql: `NOT (${any.sql})` }
      : any;
  }
  const { match, rest } = splitAnd(filter, scope, (f) =>
    compileFilter(f, scope, fts)
  );
  const parts = rest.map((c) => c.sql);
  return join(match === null ? parts : [...parts, fts(match)], "AND");
};

/**
 * Decides a header condition over one Email's header block: whether field `name` is present, or
 * with `value`, lowercased, whether one of its decoded values contains it.
 */
export type HeaderMatcher = (
  headerBlock: string,
  name: string,
  value: string | undefined
) => boolean;

/**
 * A quick test a block must pass to hold field `name`: the name anywhere, case aside. A field name
 * is ASCII and never encoded or folded, and Unicode case folding finds every spelling the field
 * parser lowercases to it, so a block that fails cannot match and is never split into fields.
 * Null for a name that is not printable ASCII.
 */
const nameProbe = (name: string): RegExp | null =>
  /^[!-~]+$/u.test(name)
    ? new RegExp(name.replaceAll(/[$()*+.?[\\\]^{|}]/gu, "\\$&"), "iu")
    : null;

/**
 * A filter split for the header scan: header-free subtrees become numbered SQL columns,
 * header conditions are matched in JS, and the tree is evaluated per row.
 */
export type ScanNode =
  | { kind: "sql"; column: number }
  | { kind: "header"; header: string[]; probe: RegExp | null }
  | { kind: "op"; operator: "AND" | "OR" | "NOT"; children: ScanNode[] };

export const splitForScan = (
  filter: EmailSearchFilter,
  columns: Sql[],
  viewer: Viewer | Scope = null,
  fts = ftsIn
): ScanNode => {
  if (!hasHeaderCondition(filter)) {
    columns.push(compileFilter(filter, scopeOf(viewer), fts));
    return { column: columns.length - 1, kind: "sql" };
  }
  if ("operator" in filter) {
    return {
      children: filter.conditions.map((c) =>
        splitForScan(c, columns, viewer, fts)
      ),
      kind: "op",
      operator: filter.operator,
    };
  }
  const { header, ...rest } = filter;
  const [name = "", value] = header ?? [];
  const children: ScanNode[] = [
    {
      // The value lowercased once, not for each row (`HeaderMatcher`).
      header: value === undefined ? [name] : [name, value.toLowerCase()],
      kind: "header",
      probe: nameProbe(header?.[0] ?? ""),
    },
  ];
  if (Object.keys(rest).length > 0) {
    children.unshift(splitForScan(rest, columns, viewer, fts));
  }
  return { children, kind: "op", operator: "AND" };
};

/** The header conditions of a split filter. */
const headerCount = (node: ScanNode): number => {
  if (node.kind === "op") {
    return node.children.reduce((n, child) => n + headerCount(child), 0);
  }
  return node.kind === "header" ? 1 : 0;
};

/**
 * Evaluates a split filter for one row. Without the row's `headerBlock` a header condition is
 * unknown, and the result is undefined unless the SQL columns decide it alone.
 */
// fallow-ignore-next-line complexity -- three-valued logic over the split tree, moved from jmap/src/mail/email-filter.ts
export const evaluateScan = (
  node: ScanNode,
  row: { headerBlock: string | undefined; columns: readonly number[] },
  matchHeader: HeaderMatcher
): boolean | undefined => {
  switch (node.kind) {
    case "sql": {
      return row.columns[node.column] === 1;
    }
    case "header": {
      if (row.headerBlock === undefined) {
        return undefined;
      }
      const [name = "", value] = node.header;
      return (
        (node.probe === null || node.probe.test(row.headerBlock)) &&
        matchHeader(row.headerBlock, name, value)
      );
    }
    default: {
      // AND is false once any child is false; OR and NOT are decided once any child is true.
      const decisive = node.operator !== "AND";
      let unknown = false;
      for (const child of node.children) {
        const value = evaluateScan(child, row, matchHeader);
        if (value === undefined) {
          unknown = true;
        } else if (value === decisive) {
          return node.operator === "NOT" ? false : decisive;
        }
      }
      if (unknown) {
        return undefined;
      }
      // Every child known and none decisive: AND and NOT hold, OR does not.
      return node.operator !== "OR";
    }
  }
};

/**
 * The id of a header value that is one whole msg-id, `<left@right>` with white space around at
 * most, as the store keeps it in `emails.messageId`; null for any other value. A search for it
 * narrows to the Emails with that stored id (ADR 0048).
 */
export const wholeMessageId = (value: string): string | null =>
  /^<(?<id>[^\s<>@]+@[^\s<>]+)>$/u.exec(value.trim())?.groups?.id ?? null;

/** A header condition's narrowing: an Email whose stored id its whole Message-ID names. */
const messageIdSql = (header: readonly string[] | undefined): Sql | null => {
  const [name = "", value] = header ?? [];
  const id =
    name.toLowerCase() === "message-id" && value !== undefined
      ? wholeMessageId(value)
      : null;
  return id === null ? null : { params: [id], sql: "e.messageId = ?" };
};

/**
 * A header-free SQL condition the filter implies (`implied`) or that implies the filter
 * (`!implied`), with every header condition read as unknown: true where implied, false where
 * implying. The implied form narrows the header scan in SQL; NOT swaps the two. A whole Message-ID
 * narrows to the Emails with that stored id (`messageIdSql`), a deviation the filter alone does not
 * imply: a block naming the id in another way is not found (ADR 0048).
 */
const bound = (
  filter: EmailSearchFilter,
  implied: boolean,
  scope: Scope,
  fts = ftsIn
): Sql => {
  if (!hasHeaderCondition(filter)) {
    const sql = compileFilter(filter, scope, fts);
    // Under an odd number of NOTs a NULL would turn into a NULL narrowing and drop a row the scan
    // reads as matching (it reads NULL as false), so it is read as false here too.
    return implied
      ? sql
      : { params: sql.params, sql: `coalesce((${sql.sql}), 0)` };
  }
  if ("operator" in filter) {
    if (filter.operator === "NOT") {
      const any = join(
        filter.conditions.map((c) => bound(c, !implied, scope, fts)),
        "OR"
      );
      return { params: any.params, sql: `NOT (${any.sql})` };
    }
    return join(
      filter.conditions.map((c) => bound(c, implied, scope, fts)),
      filter.operator
    );
  }
  if (!implied) {
    return FALSE;
  }
  const { header, ...rest } = filter;
  const byId = messageIdSql(header);
  const sql = compileFilter(rest, scope, fts);
  return byId === null ? sql : join([byId, sql], "AND");
};

/** A header-free condition every match of the filter meets, used to narrow the header scan in SQL. */
export const pushdown = (
  filter: EmailSearchFilter,
  viewer: Viewer | Scope = null
): Sql => bound(filter, true, scopeOf(viewer));

// ---------------------------------------------------------------- sorting

/** What the store sorts Emails by: a column, or whether an Email (or its Thread) has a keyword. */
export const EMAIL_SORTS = {
  allInThreadHaveKeyword: "keyword",
  from: "column",
  hasKeyword: "keyword",
  receivedAt: "column",
  sentAt: "column",
  size: "column",
  someInThreadHaveKeyword: "keyword",
  subject: "column",
  to: "column",
} as const;

/**
 * One sort key. `asciiCasemap` sorts a string property by i;ascii-casemap (RFC 4790) instead of
 * i;unicode-casemap; a keyword sort needs `keyword`.
 */
export interface EmailSort {
  property: keyof typeof EMAIL_SORTS;
  ascending: boolean;
  asciiCasemap?: boolean;
  keyword?: string | undefined;
}

/**
 * The display string an address list sorts by, as `addressSortKey` in the store chooses it: the
 * first display name unless empty or ASCII white space, else the first address.
 */
const addressSource = (column: string): string => {
  const name = `json_extract(${column}, '$[0].name')`;
  return `CASE WHEN ${name} IS NOT NULL AND trim(${name}, char(32, 9, 10, 13)) <> '' THEN ${name} ELSE coalesce(json_extract(${column}, '$[0].email'), '') END`;
};

/**
 * i;ascii-casemap sorts on the raw string: SQLite's built-in `upper` maps only a to z, and BINARY
 * compares the UTF-8 octets. The stored sort-key columns serve i;unicode-casemap.
 */
const ASCII_CASEMAP_COLUMNS: Record<string, string> = {
  from: `upper(${addressSource("e.fromJson")}) COLLATE BINARY`,
  subject: "upper(coalesce(e.subject, '')) COLLATE BINARY",
  to: `upper(${addressSource("e.toJson")}) COLLATE BINARY`,
};
const COLUMNS: Record<string, string> = {
  from: "e.fromSortKey",
  receivedAt: "e.receivedAt",
  sentAt: "e.sentAt",
  size: "e.size",
  subject: "e.subjectSortKey",
  to: "e.toSortKey",
};
const KEYWORD_SORTS: Record<string, KeywordTest> = {
  allInThreadHaveKeyword: "all",
  hasKeyword: "email",
  someInThreadHaveKeyword: "some",
};

interface CompiledSort {
  /** Sort expressions, selected as s0, s1, ... */
  expressions: Sql[];
  /** ORDER BY over the selected s columns, ending with the id tiebreak. */
  order: string;
}

/** One sort key's expression. A collation only changes string properties; dates, sizes and keywords ignore it. */
const sortSql = (s: EmailSort, scope: Scope): Sql => {
  const column =
    (s.asciiCasemap === true ? ASCII_CASEMAP_COLUMNS[s.property] : undefined) ??
    COLUMNS[s.property];
  if (column !== undefined) {
    return { params: [], sql: column };
  }
  const test = KEYWORD_SORTS[s.property];
  return test === undefined
    ? { params: [], sql: "0" }
    : keywordSql(test, s.keyword ?? "", scope);
};

/** Ties fall back to the id in the first key's direction. */
const compileSort = (
  sort: readonly EmailSort[],
  scope: Scope
): CompiledSort => ({
  expressions: sort.map((s) => sortSql(s, scope)),
  order: [
    ...sort.map((s, i) => `s${i} ${s.ascending ? "ASC" : "DESC"}`),
    `id ${sort[0]?.ascending === false ? "DESC" : "ASC"}`,
  ].join(", "),
});

// ---------------------------------------------------------------- planning

export interface EmailQuery {
  filter: EmailSearchFilter | null;
  sort: readonly EmailSort[];
  /** Only the first Email of each Thread in the order is kept. */
  collapseThreads: boolean;
  /** Whose `$seen` the filter and sort read: a User id, or null (the default) for the shared one. */
  viewer?: Viewer;
  /**
   * The Mailboxes a sharee reads (ADR 0033): only Emails in one of them match, and only those count
   * for a Thread's Keywords and an Email's other Mailboxes. Null or absent: every Email.
   */
  mailboxes?: readonly number[] | null;
}

const filterUsesSeen = (filter: EmailSearchFilter): boolean =>
  "operator" in filter
    ? filter.conditions.some(filterUsesSeen)
    : [
        filter.hasKeyword,
        filter.notKeyword,
        filter.allInThreadHaveKeyword,
        filter.someInThreadHaveKeyword,
        filter.noneInThreadHaveKeyword,
      ].some((keyword) => keyword?.toLowerCase() === SEEN);

/**
 * Whether a query's filter or sort reads `$seen`, so it must take its viewer; any other query is the
 * same for every User, and keeps the shared Keyword's plan.
 */
export const usesSeen = (query: Pick<EmailQuery, "filter" | "sort">): boolean =>
  (query.filter !== null && filterUsesSeen(query.filter)) ||
  query.sort.some((s) => s.keyword?.toLowerCase() === SEEN);

export interface EmailQueryOptions {
  matchHeader: HeaderMatcher;
  /** What a header scan spends as it reads (`scanPages`); its own by default. */
  budget?: SearchBudget;
  /** Called when a header scan's narrowing binds too many values and every Email is read instead. */
  unnarrowed?: (params: number) => void;
}

/** Tables to read and the condition over them. */
interface Reads {
  from: string;
  where: Sql;
}

/**
 * A query whose filter ANDs a full-text search with the rest at its top level. Its set (or select)
 * joins the fts matches to emails; `dense`, when the sort is receivedAt alone, reads the same rows
 * walking emails_received instead, in the order `ascending` gives. `matches` holds the result's
 * rows from the fts side, for counting; `joined` is the set's tables and condition. `match` is the
 * MATCH expression of the list it joins, `tests` the other conditions it ANDs and its keyword
 * sorts, each at least one test and one for each test of a row in it (`Tests`).
 */
export interface TextPlan {
  match: string;
  tests: number;
  /** Whether its count probes `stale_fts` for each match (`textReads`). */
  staleProbe: boolean;
  matches: Reads;
  joined: Reads;
  dense: Sql | null;
  ascending: boolean;
}

/**
 * A query that ANDs a shared Keyword at its top level may read its candidates from
 * keywords_keyword: the Keyword's Emails, each tested against the rest (`set`). Whether it does
 * turns on how many Emails hold the Keyword, which the first statement that needs it reads and
 * keeps in `holders`. `walk`: the sort is receivedAt alone, so the plan's own set, walked in that
 * order, can stop at a page instead.
 */
export interface KeywordSeed {
  keyword: string;
  set: Sql;
  walk: boolean;
  holders: Holders | null;
  /** The Memberships of a small Mailbox that seed the plan's own set; null when none do. */
  cap: number | null;
}

/** How many Emails hold a Keyword, counted up to the cap (`seeds`), and the next Email id. */
interface Holders {
  held: number;
  next: number;
}

/**
 * A compiled query: one SQL set; a collapsed one, its candidates stepped in result order with each
 * Thread's first kept; or a header scan evaluated per row. `total` is the result's size when the
 * Mailbox counters already hold it (`sqlCandidates`), else null. `fts` holds the MATCH expressions
 * its statements read as the lists `f0`... (`withLists`); `tested`, what they test of each row
 * they step (`PlanTests`).
 */
export type EmailQueryPlan = {
  fts: string[];
  tested: PlanTests;
  /** What planning read that running needs again (`QueryMemo`). */
  memo?: QueryMemo;
} & (
  | {
      kind: "sql";
      set: Sql;
      order: string;
      text: TextPlan | null;
      total: number | null;
      seeded: KeywordSeed | null;
    }
  | {
      kind: "collapse";
      select: Sql;
      text: TextPlan | null;
      total: number | null;
    }
  | {
      kind: "scan";
      /** The candidates in result order, with the SQL-decided parts of the filter as columns c0... */
      select: Sql;
      columns: number;
      tree: ScanNode;
      /** The header conditions in `tree`, each of which reads every candidate's header block. */
      headers: number;
      collapseThreads: boolean;
      matchHeader: HeaderMatcher;
      /** What the scan spends; spent past zero, it stops and the query is refused. */
      budget: SearchBudget;
    }
);

/**
 * What a plan's statements test (`Tests`), charged before they run (`queryWork`): `perRow` tests of
 * each of the `rows` they may step (a number, a count to read, or null for every Email), and the
 * `lists` built once over every Email, `emails` of them when already read. A text plan charges its
 * own list's rows its tests instead (`TextPlan.tests`).
 */
export interface PlanTests extends Tests {
  rows: number | Sql | null;
  emails: number | null;
  /** The tests of a row its driver answers, a seeding Mailbox's, or that are not charged. */
  uncharged: number;
  /** A count of the Emails its Thread lists read, a sharee's visible ones; else every Email. */
  listRows?: Sql | undefined;
}

/** The filter and sort bind more values than one statement takes, `most` at most. */
export interface QueryTooComplex {
  most: number;
}

/** Parameters the SQL plan keeps for paging and the anchor once the filter and sort are bound. */
const PAGING_PARAMS = 3;

/**
 * Bound the membership-driven sort. Larger Mailboxes keep the correlated membership test, so a
 * date-ordered first page can stop early. `totalEmails` is only a plan hint.
 */
const MAILBOX_CANDIDATE_LIMIT = 10_000;

/** Candidate rows whose headers are read together; a header is at most 256 KB. */
const HEADER_BATCH = 32;

interface ScanRow {
  id: number;
  threadId: number;
  [column: string]: number | string | null;
}

/** A count of the Emails a sharee's Thread lists read: those of the Mailboxes they read. */
const listRowsOf = (scope: Scope): Sql | undefined =>
  scope.mailboxes === null
    ? undefined
    : {
        params: [scope.mailboxes],
        sql: "SELECT coalesce(sum(totalEmails), 0) AS n FROM mailboxes WHERE id IN (SELECT value FROM json_each(?))",
      };

/**
 * A count of the Emails a header scan steps when a header Message-ID condition of one whole id
 * narrows it at the top level (`messageIdSql`); null when every Email is a candidate.
 */
const messageIdRows = (filter: EmailSearchFilter): Sql | null => {
  if ("operator" in filter) {
    return filter.operator === "AND"
      ? (filter.conditions.map(messageIdRows).find((n) => n !== null) ?? null)
      : null;
  }
  const byId = messageIdSql(filter.header);
  return byId === null
    ? null
    : {
        params: byId.params,
        sql: `SELECT count(*) AS n FROM emails e WHERE ${byId.sql}`,
      };
};

/** The header scan's plan: its candidates in result order, each with the filter's SQL parts. */
const planScan = (
  filter: EmailSearchFilter,
  scope: Scope,
  collapseThreads: boolean,
  sort: { list: string; order: string; params: Sql["params"]; tests: Tests },
  options: EmailQueryOptions
): Result<EmailQueryPlan, QueryTooComplex> => {
  const columns: Sql[] = [];
  const { fts, matches } = ftsLists();
  const tree = splitForScan(filter, columns, scope, fts);
  const columnList = columns.map((c, i) => `, (${c.sql}) AS c${i}`).join("");
  const scan = (where: Sql): Sql => ({
    params: [
      ...sort.params,
      ...columns.flatMap((c) => c.params),
      ...where.params,
    ],
    sql: `SELECT e.id AS id, e.threadId AS threadId${sort.list}${columnList}
          FROM emails e WHERE ${where.sql} ORDER BY ${sort.order}`,
  });
  // The scan binds no paging values: it pages as it steps.
  let select = scan(bound(filter, true, scope, fts));
  // The narrowing only saves work: when its values do not fit, every Email is a candidate.
  const fits = () => matches.length + select.params.length <= MAX_PARAMS;
  let rows = messageIdRows(filter);
  if (!fits()) {
    select = scan({ params: [], sql: "1" });
    rows = null;
    options.unnarrowed?.(select.params.length);
  }
  if (!fits()) {
    return Result.err({ most: MAX_PARAMS });
  }
  return Result.ok({
    budget: options.budget ?? searchBudget(),
    collapseThreads,
    columns: columns.length,
    fts: matches,
    headers: headerCount(tree),
    kind: "scan",
    matchHeader: options.matchHeader,
    select,
    tested: {
      ...addTests(testsOf(filter, scope.viewer), sort.tests),
      emails: null,
      listRows: listRowsOf(scope),
      rows,
      uncharged: 0,
    },
    tree,
  });
};

/**
 * A text plan's candidates, its joined matches: it charges its tests of a row to its own list's rows
 * instead (`TextPlan.tests`), and here only its Thread lists, over every Email.
 */
const textCandidates = (joined: Reads, tests: Tests): Candidates => ({
  ...joined,
  seed: null,
  tests: { emails: null, lists: tests.lists, perRow: 0, rows: 0, uncharged: 0 },
  total: null,
});

/**
 * How many Emails the Account holds, at most: the Memberships its Mailboxes count, every Email
 * having one (store invariants 5 and 6), and below the next Email id, which deleted Emails keep
 * raising. A Mailbox destroyed before its job removed its Memberships no longer counts them
 * (ADR 0044), so while such a job is queued the next Email id alone bounds it.
 */
const LIVE_EMAILS = `CASE WHEN EXISTS (SELECT 1 FROM jobs WHERE kind = '${MAILBOX_DESTROY_JOB}')
  THEN (SELECT CAST(value AS INTEGER) - 1 FROM meta WHERE key = 'next_email_id')
  ELSE min((SELECT CAST(value AS INTEGER) - 1 FROM meta WHERE key = 'next_email_id'),
    (SELECT coalesce(sum(totalEmails), 0) FROM mailboxes)) END`;

const liveEmails = (db: Db): number =>
  db.exec<{ n: number }>(`SELECT ${LIVE_EMAILS} AS n`)[0]?.n ?? 0;

/**
 * A plan's candidates (`sqlCandidates`): the tables and condition, the result's size when the
 * counters hold it, what its statements test (`PlanTests`), and how many Memberships seed them
 * when a small Mailbox does, which a Keyword seeds instead only when it holds fewer (`seeds`).
 */
type Candidates = Reads & {
  total: number | null;
  tests: PlanTests;
  seed: number | null;
};

/** `sqlCandidates` of a filter that ANDs Mailbox `box` among the conjuncts `rest`. */
const mailboxCandidates = (
  db: Db,
  box: Conjunct,
  rest: readonly Conjunct[],
  plan: { all: Tests; sorts: Tests; collapseThreads: boolean; where: Sql }
): Candidates => {
  const { all, where } = plan;
  // Beside other conditions, the same statement reads how many Emails they may test.
  const lone = rest.length === 1;
  const [mailbox] = db.exec<{
    emails: number;
    threads: number;
    live: number | null;
  }>(
    `SELECT totalEmails AS emails, totalThreads AS threads, ${lone ? "NULL" : LIVE_EMAILS} AS live
     FROM mailboxes WHERE id = ?`,
    ...box.sql.params
  );
  // No row: the Mailbox does not exist, and the result is empty, though a destroyed one's job may
  // not yet have removed all its Memberships (ADR 0044).
  if (!mailbox) {
    return {
      from: "emails e",
      seed: null,
      tests: { ...NO_TESTS, emails: 0, rows: 0, uncharged: 0 },
      total: 0,
      where: FALSE,
    };
  }
  const { emails, live, threads } = mailbox;
  let total: number | null = null;
  if (lone) {
    total = plan.collapseThreads ? threads : emails;
  }
  if (emails > MAILBOX_CANDIDATE_LIMIT) {
    // A lone Mailbox's own test is not charged, unless a keyword sort tests every Email anyway.
    return {
      from: "emails e",
      seed: null,
      tests: {
        emails: live,
        lists: all.lists,
        perRow: all.perRow,
        rows: live,
        uncharged: lone && plan.sorts.perRow === 0 ? 1 : 0,
      },
      total,
      where,
    };
  }
  const others = join(
    rest.filter((c) => c !== box).map((c) => c.sql),
    "AND"
  );
  return {
    from: "memberships mc CROSS JOIN emails e",
    seed: emails,
    tests: {
      emails: live,
      lists: all.lists,
      perRow: all.perRow,
      rows: emails,
      uncharged: 1,
    },
    total,
    where: {
      params: [...box.sql.params, ...others.params],
      sql: `mc.mailboxId = ? AND e.id = mc.emailId AND (${others.sql})`,
    },
  };
};

/**
 * The SQL-only filter and the tables it reads: a query that ANDs a small Mailbox at its top level
 * seeds candidates from its Memberships, joined to emails in that order, and tests the rest on
 * those. The join reads each Membership once; an IN list of the same memberships is built first
 * and read again (1,000 more rows for 1,000 Emails, measured in workerd, 2026-10-22).
 * A lone Mailbox's result size is its counter, `total`: totalEmails, or totalThreads for a
 * collapsed query, each a recount of its Memberships (store invariant 5). Counting the Archive of
 * a 250k Account for Bulwark's page read 475,109 rows instead (measured in workerd, 2026-10-23).
 * `tests` are the filter's and the sort's (`sorts`): of the Mailbox's Memberships, its own test
 * aside, when they seed the candidates, else of every Email. A lone large Mailbox is not charged
 * its own test: one probe of each Email, at most 2,604 pages at 250k Emails, all its call does.
 */
const sqlCandidates = (
  db: Db,
  filter: EmailSearchFilter | null,
  conjuncts: readonly Conjunct[] | undefined,
  scope: Scope,
  query: {
    collapseThreads: boolean;
    fts: (match: string) => Sql;
    sorts: Tests;
  }
): Candidates => {
  const { sorts } = query;
  if (filter === null) {
    return {
      from: "emails e",
      seed: null,
      tests: { ...sorts, emails: null, rows: null, uncharged: 0 },
      total: null,
      where: TRUE,
    };
  }
  const where = compileFilter(filter, scope, query.fts);
  const all = addTests(testsOf(filter, scope.viewer), sorts);
  const rest = conjuncts ?? [];
  const at = rest.findIndex((c) => c.key === "inMailbox");
  const box = rest[at];
  if (box === undefined) {
    return {
      from: "emails e",
      seed: null,
      tests: { ...all, emails: null, rows: null, uncharged: 0 },
      total: null,
      where,
    };
  }
  return mailboxCandidates(db, box, rest, {
    all,
    collapseThreads: query.collapseThreads,
    sorts,
    where,
  });
};

/**
 * The ways to read a filter that ANDs the full-text list `list` (`ftsLists`) with `rest`. `matches`
 * holds the result's rows on the fts side, for counting: the matches alone, or joined to
 * memberships for one `inMailbox`, else to emails (for 234,376 matches of 250k Emails, 234,376 rows
 * read alone and 445,315 joined to a 90% Mailbox, where the set counted 703,128 and 914,067;
 * measured in workerd, 2026-10-23). `sparse` joins each of those rows to its Email; `dense` walks
 * emails_received, testing each Email against the matches, which SQLite builds once into a list
 * (`+e.id` keeps the planner from driving from that list instead).
 */
const textReads = (
  list: string,
  match: string,
  rest: readonly Conjunct[],
  stale: boolean
) => {
  const others = join(
    rest.map((c) => c.sql),
    "AND"
  );
  const toEmails = `CROSS JOIN emails e ON e.id = ${list}.id`;
  const [only] = rest;
  let matches: Reads = { from: `${list} ${toEmails}`, where: others };
  let joined = matches;
  if (only === undefined) {
    // Counted without reading the Emails: while the purge job has rows to delete (`stale`), those of
    // destroyed Emails are left out by a probe of `stale_fts` per match instead (ADR 0046).
    matches = {
      from: list,
      where: stale
        ? { params: [], sql: `${list}.id NOT IN (SELECT rowid FROM stale_fts)` }
        : TRUE,
    };
    joined = { from: `${list} ${toEmails}`, where: TRUE };
  } else if (rest.length === 1 && only.key === "inMailbox") {
    matches = {
      from: `${list} CROSS JOIN memberships m ON m.emailId = ${list}.id`,
      where: { params: only.sql.params, sql: "m.mailboxId = ?" },
    };
    // Only a match in the Mailbox reads its Email: 237,202 rows instead of 470,636 for 942 of
    // 234,376 matches (measured in workerd, 2026-10-23).
    joined = { from: `${matches.from} ${toEmails}`, where: matches.where };
  }
  return {
    dense: {
      from: "emails e",
      where: {
        params: others.params,
        sql: `+e.id IN ${list} AND (${others.sql})`,
      },
    },
    match,
    matches,
    sparse: joined,
    staleProbe: stale && only === undefined,
    tests: rest.reduce((n, c) => n + Math.max(1, c.tests), 0),
  };
};

/**
 * The Keyword a filter's top level ANDs and the rest of its conjuncts, when its Emails can seed the
 * candidates: a shared Keyword, as a viewer's own `$seen` is not in keywords.
 */
const seedKeyword = (
  rest: readonly Conjunct[]
): { keyword: string; others: Sql } | null => {
  const at = rest.findIndex(
    (c) => c.key === "hasKeyword" && c.sql.sql === SHARED_KEYWORD.email
  );
  const keyword = rest[at]?.sql.params[0];
  if (typeof keyword !== "string") {
    return null;
  }
  return {
    keyword,
    others: join(
      rest.filter((_, i) => i !== at).map((c) => c.sql),
      "AND"
    ),
  };
};

/**
 * One parameter, a Keyword: a row of how many Emails hold it, counted up to a third of the
 * Account's Email ids, and the next Email id. Seeded from keywords_keyword, a count reads about 3
 * to 3.5 rows per Email holding the Keyword; over every Email, about 2.1 rows per Email (Bulwark's
 * label counts at 250k Emails: 35,000 rows for 10,000 holders and 75,001 for 25,000, against
 * 529,999 and 549,999; measured in workerd, 2026-10-23). From a third of the Account on, the seed
 * gains little and the plan's own set stays.
 */
const HOLDERS = `SELECT (SELECT count(*) FROM (SELECT 1 FROM keywords WHERE keyword = ? LIMIT
    (SELECT CAST(value AS INTEGER) / 3 FROM meta WHERE key = 'next_email_id'))) AS held,
  (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'next_email_id') AS next`;

/** Whether the Keyword's Emails seed the candidates: fewer hold it than the cap. */
const seeds = (seed: KeywordSeed, h: Holders): boolean =>
  h.held < Math.floor(h.next / 3) && (seed.cap === null || h.held < seed.cap);

/** The Keyword's holders, read once per plan. */
const holdersOf = (db: Db, seed: KeywordSeed): Holders => {
  seed.holders ??= db.exec<Holders>(HOLDERS, seed.keyword)[0] ?? {
    held: 0,
    next: 0,
  };
  return seed.holders;
};

/**
 * The Keyword seed of a filter without a text search at its top level (`split`), when it has one
 * and the count can bind it, and the plan's full-text lists, beside the plan's own `set`.
 */
const planSeed = (
  split: ReturnType<typeof splitAnd> | null,
  fts: readonly string[],
  set: Sql,
  sort: readonly EmailSort[],
  select: (reads: Reads) => Sql,
  cap: number | null
): KeywordSeed | null => {
  const seed =
    split === null || split.match !== null ? null : seedKeyword(split.rest);
  if (seed === null) {
    return null;
  }
  const seeded = select({
    from: "keywords k CROSS JOIN emails e ON e.id = k.emailId",
    where: {
      params: [seed.keyword, ...seed.others.params],
      sql: `k.keyword = ? AND (${seed.others.sql})`,
    },
  });
  if (fts.length + 1 + seeded.params.length + set.params.length > MAX_PARAMS) {
    return null;
  }
  return {
    cap,
    holders: null,
    keyword: seed.keyword,
    set: seeded,
    walk: sort.length === 1 && sort[0]?.property === "receivedAt",
  };
};

/** Whether every match of a filter is in one of `mailboxes`: it ANDs `inMailbox` of one of them. */
const withinMailboxes = (
  filter: EmailSearchFilter,
  mailboxes: ReadonlySet<number>
): boolean =>
  "operator" in filter
    ? filter.operator === "AND" &&
      filter.conditions.some((c) => withinMailboxes(c, mailboxes))
    : filter.inMailbox !== undefined && mailboxes.has(filter.inMailbox);

/**
 * A filter whose `inMailbox` of a Mailbox the sharee does not read matches nothing, as one of a
 * Mailbox that does not exist: else an Email they see would tell them it is in it too.
 */
const hideMailboxes = (
  filter: EmailSearchFilter,
  mailboxes: ReadonlySet<number>
): EmailSearchFilter => {
  if ("operator" in filter) {
    return {
      ...filter,
      conditions: filter.conditions.map((c) => hideMailboxes(c, mailboxes)),
    };
  }
  if (filter.inMailbox === undefined || mailboxes.has(filter.inMailbox)) {
    return filter;
  }
  const { inMailbox: _hidden, ...rest } = filter;
  return { ...rest, inAnyMailbox: [] };
};

/**
 * A sharee's filter (ADR 0033): only Emails in a Mailbox they read match. A filter already within
 * one, such as Bulwark's `inMailbox` page, keeps its plan and its count from the Mailbox counters.
 */
const visibleOnly = (
  given: EmailSearchFilter | null,
  mailboxes: readonly number[] | null
): EmailSearchFilter | null => {
  if (mailboxes === null) {
    return given;
  }
  const readable = new Set(mailboxes);
  const filter = given === null ? null : hideMailboxes(given, readable);
  if (filter !== null && withinMailboxes(filter, readable)) {
    return filter;
  }
  const visible: EmailSearchCondition = { inAnyMailbox: [...mailboxes] };
  return filter === null
    ? visible
    : { conditions: [filter, visible], operator: "AND" };
};

/** Whose view a query takes: its viewer's `$seen`, and a sharee's readable Mailboxes. */
const scopeOfQuery = (db: Db, query: EmailQuery, memo: QueryMemo): Scope => ({
  guard: prefixGuard(db, PREFIX_PAGES, memo),
  mailboxes:
    query.mailboxes === undefined || query.mailboxes === null
      ? null
      : JSON.stringify(query.mailboxes),
  texts: new WeakMap(),
  viewer: query.viewer ?? null,
});

/** Compiles a query: one SQL set, or with a header condition, a header scan. */
export const planEmailQuery = (
  db: Db,
  query: EmailQuery,
  options: EmailQueryOptions
): Result<EmailQueryPlan, QueryTooComplex> => {
  const memo: QueryMemo = { nextEmail: null, pages: new Map() };
  const scope = scopeOfQuery(db, query, memo);
  const filter = visibleOnly(query.filter, query.mailboxes ?? null);
  const { expressions, order } = compileSort(query.sort, scope);
  const selectSorts = expressions
    .map((x, i) => `(${x.sql}) AS s${i}`)
    .join(", ");
  const sortParams = expressions.flatMap((x) => x.params);
  const sortList = selectSorts === "" ? "" : `, ${selectSorts}`;
  const sorts = propertyTests(
    query.sort.map((s) => [s.property, s.keyword] as const),
    scope.viewer
  );

  if (filter !== null && hasHeaderCondition(filter)) {
    return planScan(
      filter,
      scope,
      query.collapseThreads,
      { list: sortList, order, params: sortParams, tests: sorts },
      options
    ).map((plan) => ({ ...plan, memo }));
  }

  const lists = ftsLists();
  const { fts } = lists;
  const split =
    filter === null
      ? null
      : splitAnd(filter, scope, (f) => compileFilter(f, scope, fts));
  const text =
    split === null || split.match === null
      ? null
      : textReads(
          lists.name(split.match),
          split.match,
          split.rest,
          split.rest.length === 0 &&
            db.exec("SELECT 1 FROM stale_fts LIMIT 1").length > 0
        );
  const { from, where, total, tests, seed } =
    text === null
      ? sqlCandidates(db, filter, split?.rest, scope, {
          collapseThreads: query.collapseThreads,
          fts,
          sorts,
        })
      : textCandidates(
          text.sparse,
          addTests(testsOf(filter, scope.viewer), sorts)
        );
  const params = [...lists.matches, ...sortParams, ...where.params];
  if (params.length > MAX_PARAMS - PAGING_PARAMS) {
    return Result.err({ most: MAX_PARAMS - PAGING_PARAMS });
  }
  const select = (reads: Reads): Sql => {
    const base = `SELECT e.id AS id, e.threadId AS threadId${sortList} FROM ${reads.from} WHERE ${reads.where.sql}`;
    return {
      params: [...sortParams, ...reads.where.params],
      sql: query.collapseThreads
        ? `SELECT id, threadId FROM (${base}) ORDER BY ${order}`
        : base,
    };
  };
  const textPlan: TextPlan | null =
    text === null
      ? null
      : {
          ascending: query.sort[0]?.ascending === true,
          dense:
            query.sort.length === 1 && query.sort[0]?.property === "receivedAt"
              ? select(text.dense)
              : null,
          joined: text.sparse,
          match: text.match,
          matches: text.matches,
          staleProbe: text.staleProbe,
          tests: text.tests + sorts.perRow,
        };
  if (!query.collapseThreads) {
    const set = select({ from, where });
    const seeded = planSeed(
      split,
      lists.matches,
      set,
      query.sort,
      select,
      seed
    );
    return Result.ok({
      fts: lists.matches,
      kind: "sql",
      memo,
      order,
      seeded,
      set,
      tested: { ...tests, listRows: listRowsOf(scope) },
      text: textPlan,
      total,
    });
  }
  // A Thread's first Email in the result is the one it keeps, so collapsing steps the candidates in
  // order and keeps a Thread's first as it passes. A page stops there: in date order over a large
  // Mailbox a first page reads about one row per Email it passes (283 rows instead of 105,335 for
  // 50 of 18k Emails). A pass to the end, for queryChanges, a total or a position from the end,
  // beats ranking by window too, once emails_received covers threadId (v22) and rows step as
  // arrays: at 250k Emails, 75-79 ms for every Email instead of the window's 132-173 ms, and the
  // Archive's 90% 107-112 ms instead of 163-202 ms, reading 250,000 rows instead of 1,166,669
  // (measured in workerd, 2026-10-22). The other sorts step from their own indexes or a sort, and
  // beat the window by 15-33%.
  return Result.ok({
    fts: lists.matches,
    kind: "collapse",
    memo,
    select: select({ from, where }),
    tested: { ...tests, listRows: listRowsOf(scope) },
    text: textPlan,
    total,
  });
};

// ---------------------------------------------------------------- running

type ScanPlan = Extract<EmailQueryPlan, { kind: "scan" }>;
type SqlPlan = Extract<EmailQueryPlan, { kind: "sql" }>;

/** An SQL plan's whole set: the Keyword's Emails when they seed it, else the plan's own. */
const sqlSet = (db: Db, p: SqlPlan): Sql =>
  p.seeded !== null && seeds(p.seeded, holdersOf(db, p.seeded))
    ? p.seeded.set
    : p.set;

/**
 * Decides a batch of candidates, reading the headers only of those the SQL columns leave open. Each
 * candidate, and each header block read, is charged to the plan's budget once per header condition,
 * the candidate once more (`scanPages`), before it is matched; null, matching nothing more, once the
 * budget is spent.
 */
const decide = (
  db: Db,
  p: ScanPlan,
  rows: readonly ScanRow[]
): boolean[] | null => {
  const columns = rows.map((row) =>
    Array.from({ length: p.columns }, (_, i) => Number(row[`c${i}`]))
  );
  const decided = rows.map((_, i) =>
    evaluateScan(
      p.tree,
      { columns: columns[i] ?? [], headerBlock: undefined },
      p.matchHeader
    )
  );
  const open = rows.filter((_, i) => decided[i] === undefined).map((r) => r.id);
  const headers = new Map<number, string>();
  if (open.length > 0) {
    for (const row of db.exec<{ id: number; headerBlock: string }>(
      `SELECT id, headerBlock FROM emails WHERE id IN (${open.map(() => "?").join(", ")})`,
      ...open
    )) {
      headers.set(row.id, row.headerBlock);
    }
  }
  let bytes = 0;
  for (const block of headers.values()) {
    bytes += block.length;
  }
  // Each candidate is a row of its own, with its sort and SQL columns, and one for each condition.
  p.budget.pages -= scanPages(
    rows.length * (p.headers + 1),
    0,
    bytes * p.headers
  );
  if (p.budget.pages < 0) {
    return null;
  }
  return rows.map(
    (row, i) =>
      decided[i] ??
      evaluateScan(
        p.tree,
        {
          columns: columns[i] ?? [],
          headerBlock: headers.get(row.id) ?? "",
        },
        p.matchHeader
      ) === true
  );
};

/** The Threads a collapsed pass has kept, sized by the Account's highest Thread id once it grows. */
const threadSet = (db: Db): ThreadSet =>
  new ThreadSet(
    () =>
      db.exec<{ m: number | null }>("SELECT max(threadId) AS m FROM emails")[0]
        ?.m ?? 0
  );

/**
 * One pass over a header scan's result, in order. Candidates are stepped from SQL without their
 * headers, which are read HEADER_BATCH at a time, so memory stays one batch whatever the Account's
 * size, plus a ThreadSet when collapsing. It stops where its budget is spent (`decide`), and the
 * caller, finding `p.budget` below zero, refuses the query (ADR 0048).
 * @yields {string} Each Email id of the result.
 */
const scanIds = function* scanIds(db: Db, p: ScanPlan): Generator<string> {
  const seen = p.collapseThreads ? threadSet(db) : null;
  /** The batch's matches that start a Thread in the result; null once the budget is spent. */
  const kept = (batch: readonly ScanRow[]): string[] | null => {
    const matches = decide(db, p, batch);
    return (
      matches &&
      batch
        .filter((row, i) => matches[i] && (seen?.add(row.threadId) ?? true))
        .map((row) => String(row.id))
    );
  };
  let batch: ScanRow[] = [];
  // A full-text list is read by a column and by the narrowing.
  const select = withLists(p.fts, p.select, true);
  for (const row of db.iterate<ScanRow>(select.sql, ...select.params)) {
    batch.push(row);
    if (batch.length === HEADER_BATCH) {
      const ids = kept(batch);
      if (ids === null) {
        return;
      }
      yield* ids;
      batch = [];
    }
  }
  yield* kept(batch) ?? [];
};

/**
 * The hits from which walking emails_received reads less than joining every match, for the leading
 * `end` rows of a result (Infinity for all of it). Both read every match once. Joining then costs
 * about two more rows per hit (its Email and the sort; three with a Membership test), walking one
 * per Email passed, about min(end, hits) * emails / hits when the hits are spread over the dates.
 * At 250k Emails, 50 from 0: 234,376 hits read 234,427 rows walking and 703,128 joined; 250 hits
 * 49,251 walking and 750 joined (measured in workerd, 2026-10-23). Hits bunched in old dates make
 * the walk longer than this guess; it still reads each Email at most once.
 */
const walkAt = (next: number, end: number): number => {
  const third = next / 3;
  return Math.ceil(Math.sqrt(third * Math.min(third, end)));
};

// Ids are never reused, so the next id bounds the Emails a walk may pass.
const walkFrom = (db: Db, end: number, memo: QueryMemo | undefined): number =>
  walkAt(nextEmailOf(db, memo), end);

/**
 * The statement for the leading `end` rows of a text plan's result of `hits` rows: the walk when
 * enough match, else the join, as when the size is not known.
 */
const textStatement = (
  db: Db,
  { text, memo }: Pick<SqlPlan, "memo" | "text">,
  joined: Sql,
  end: number,
  hits: number | null
): Sql =>
  text === null ||
  text.dense === null ||
  hits === null ||
  hits < walkFrom(db, end, memo)
    ? joined
    : text.dense;

/**
 * The most rows the page probe reads; past it, a page of unknown size joins every match. A first
 * page of 50 walks from 2,042 hits at 250k Emails, and from 4,083 at 1M.
 */
const PROBE_LIMIT = 4096;

/**
 * A page whose result size is not known: the join's first rows, up to as many as make the walk
 * worth it. Fewer are the whole result, paged here in its receivedAt order (ties by id, in the same
 * direction), so a narrow search reads the join once (the phrase outside Trash and Junk, 250k
 * Emails: 15,225 rows where counting the hits first read 32,321; measured in workerd, 2026-10-23);
 * as many mean the walk reads the page.
 */
const probePage = (
  db: Db,
  p: SqlPlan,
  limit: number,
  start: number
): string[] | Sql => {
  const { text } = p;
  if (text === null || text.dense === null) {
    return p.set;
  }
  const enough = walkFrom(db, start + limit, p.memo);
  if (enough > PROBE_LIMIT) {
    return p.set;
  }
  const { from, where } = text.joined;
  const probe = withLists(p.fts, {
    params: [...where.params, enough],
    sql: `SELECT e.id AS id, e.receivedAt AS at FROM ${from} WHERE ${where.sql} LIMIT ?`,
  });
  const rows = db.exec<{ id: number; at: number }>(probe.sql, ...probe.params);
  if (rows.length >= enough) {
    return text.dense;
  }
  const sign = text.ascending ? 1 : -1;
  return rows
    .toSorted((a, b) => sign * (a.at - b.at || a.id - b.id))
    .slice(start, start + limit)
    .map((r) => String(r.id));
};

/**
 * The whole result in order, retaining one SQL row or one header batch, plus a collapsed pass's
 * ThreadSet.
 * @yields {string} Each Email id of the result.
 */
export const emailQueryIds = function* emailQueryIds(
  db: Db,
  p: EmailQueryPlan
): Generator<string> {
  if (p.kind === "scan") {
    yield* scanIds(db, p);
    return;
  }
  if (p.kind === "collapse") {
    const seen = threadSet(db);
    const select = withLists(p.fts, p.select);
    for (const [id, threadId] of db.iterateRaw<[number, number]>(
      select.sql,
      ...select.params
    )) {
      if (seen.add(threadId)) {
        yield String(id);
      }
    }
    return;
  }
  const set = sqlSet(db, p);
  const ordered = withLists(p.fts, {
    params: set.params,
    sql: `SELECT id FROM (${set.sql}) ORDER BY ${p.order}`,
  });
  for (const row of db.iterate<{ id: number }>(
    ordered.sql,
    ...ordered.params
  )) {
    yield String(row.id);
  }
};

/** The statement that counts an SQL plan's result: from the fts side for a text plan. */
const countOf = (db: Db, p: SqlPlan): Sql => {
  if (p.text !== null) {
    const { from, where } = p.text.matches;
    return {
      params: where.params,
      sql: `SELECT count(*) AS n FROM ${from} WHERE ${where.sql}`,
    };
  }
  const set = sqlSet(db, p);
  return {
    params: set.params,
    sql: `SELECT count(*) AS n FROM (${set.sql})`,
  };
};

/** The number of Emails an SQL plan's result holds. */
export const emailQueryCount = (db: Db, p: SqlPlan): number => {
  if (p.total !== null) {
    return p.total;
  }
  const seed = p.seeded;
  if (seed !== null && seed.holders === null) {
    // One statement reads the Keyword's holders and counts from the side they choose; CASE runs
    // only the chosen count, so each full-text list is searched once. The holders come after the
    // lists in the text, as their parameter does.
    const count = withLists(
      p.fts,
      {
        params: [...seed.set.params, ...p.set.params],
        sql: `SELECT h.held AS held, h.next AS next, CASE WHEN h.held < h.next / 3${seed.cap === null ? "" : ` AND h.held < ${seed.cap}`}
         THEN (SELECT count(*) FROM (${seed.set.sql}))
         ELSE (SELECT count(*) FROM (${p.set.sql})) END AS n
       FROM h`,
      },
      false,
      [{ params: [seed.keyword], sql: `h AS (${HOLDERS})` }]
    );
    const [row] = db.exec<Holders & { n: number }>(count.sql, ...count.params);
    seed.holders = { held: row?.held ?? 0, next: row?.next ?? 0 };
    return row?.n ?? 0;
  }
  const count = withLists(p.fts, countOf(db, p));
  return db.exec<{ n: number }>(count.sql, ...count.params)[0]?.n ?? 0;
};

/**
 * The zero-based position of Email `id` in an SQL plan's result; null when it is not there.
 * `hits` is the result's size when already counted.
 */
export const emailQueryPosition = (
  db: Db,
  p: SqlPlan,
  id: number,
  hits: number | null = null
): number | null => {
  const set = textStatement(db, p, sqlSet(db, p), Infinity, hits);
  const position = withLists(p.fts, {
    params: [...set.params, id],
    sql: `SELECT pos FROM (SELECT id, row_number() OVER (ORDER BY ${p.order}) - 1 AS pos FROM (${set.sql})) WHERE id = ?`,
  });
  return (
    db.exec<{ pos: number }>(position.sql, ...position.params)[0]?.pos ?? null
  );
};

/** The statement, or the ids, of a page of a plan without a Keyword seed. */
const pageStatement = (
  db: Db,
  p: SqlPlan,
  limit: number,
  start: number,
  hits: number | null
): string[] | Sql =>
  hits === null
    ? probePage(db, p, limit, start)
    : textStatement(db, p, p.set, start + limit, hits);

/**
 * The statement for the leading `end` rows of a Keyword-seeded result of `hits` rows, or at most
 * the Keyword's holders when not counted: the walk of every Email in receivedAt order when enough
 * match, as for a text search (`walkFrom`), else the Keyword's Emails, sorted. At 250k Emails, the
 * first of 5,000 matches walked 48 rows where the sort read 45,000, and the first of 20 read 101
 * rows sorted where the walk read 12,502 (measured in workerd, 2026-10-23).
 */
const seededPage = (
  seed: KeywordSeed,
  holders: Holders,
  walk: Sql,
  end: number,
  hits: number | null
): Sql =>
  seed.walk && (hits ?? holders.held) >= walkAt(holders.next, end)
    ? walk
    : seed.set;

/**
 * At most `limit` Email ids of an SQL plan's result, from position `start`. `hits` is the result's
 * size when already counted.
 */
export const emailQueryPage = (
  db: Db,
  p: SqlPlan,
  limit: number,
  start: number,
  hits: number | null = null
): string[] => {
  // A page from the end of a counted result holds nothing: without this, a total of 0 walked
  // every Email looking for a first match (250,000 rows a label Bulwark counts and no Email has).
  const known = hits ?? p.total;
  if (known !== null && start >= known) {
    return [];
  }
  const holders = p.seeded === null ? null : holdersOf(db, p.seeded);
  if (holders?.held === 0) {
    return [];
  }
  const set =
    p.seeded === null || holders === null || !seeds(p.seeded, holders)
      ? pageStatement(db, p, limit, start, hits)
      : seededPage(p.seeded, holders, p.set, start + limit, known);
  if (Array.isArray(set)) {
    return set;
  }
  const page = withLists(p.fts, {
    params: [...set.params, limit, start],
    sql: `SELECT id FROM (${set.sql}) ORDER BY ${p.order} LIMIT ? OFFSET ?`,
  });
  return db
    .exec<{ id: number }>(page.sql, ...page.params)
    .map((r) => String(r.id));
};

/**
 * What a page asks of a result: `limit` ids from `position`, counted from the end when negative, or
 * from `anchor`'s index plus its offset.
 */
export interface PageRequest {
  limit: number;
  position: number;
  anchor: { id: number; offset: number } | null;
  /** Whether the result's size is asked for. */
  total: boolean;
}

/**
 * A page: its ids and the index of the first, which past the end is the result's size (RFC 8620
 * §5.5); `total`, the result's size, is set when asked for.
 */
export interface QueryWindow {
  ids: string[];
  position: number;
  total: number | null;
}

/**
 * The CTEs that find where a page starts, `s(at)`: at `position`, from the end of the size
 * counted in `c`, or from the anchor's index in `set`, null when the anchor is not there.
 */
const pageStart = (req: PageRequest, set: Sql, order: string): Sql[] => {
  const { anchor, position } = req;
  let at: Sql = { params: [position], sql: "?" };
  const ctes: Sql[] = [];
  if (anchor !== null) {
    ctes.push({
      params: [...set.params, anchor.id],
      sql: `a(pos) AS MATERIALIZED (SELECT pos FROM (SELECT id, row_number() OVER (ORDER BY ${order}) - 1 AS pos FROM (${set.sql})) WHERE id = ?)`,
    });
    at = { params: [anchor.offset], sql: "max(0, (SELECT pos FROM a) + ?)" };
  } else if (position < 0) {
    at = { params: [position], sql: "max(0, (SELECT n FROM c) + ?)" };
  }
  ctes.push({
    params: at.params,
    sql: `s(at) AS MATERIALIZED (SELECT ${at.sql})`,
  });
  return ctes;
};

/**
 * The page's ids from `s(at)`, read by the arm whose gates hold. An arm is gated by its LIMIT,
 * which SQLite reads once before the arm runs; a subquery in WHERE is never hoisted, and the arm it
 * gates reads every row (workerd, 2026-10-27).
 */
const pageArms = (
  arms: readonly (readonly [Sql, readonly Sql[]])[],
  order: string,
  limit: number,
  anchored: boolean
): Sql[] =>
  arms.map(([arm, own]) => {
    // Past an anchor the result does not hold, no arm reads.
    const gates = anchored
      ? [{ params: [], sql: "(SELECT at FROM s) IS NOT NULL" }, ...own]
      : own;
    const gate = join(gates, "AND");
    const take =
      gates.length === 0 ? "?" : `CASE WHEN ${gate.sql} THEN ? ELSE 0 END`;
    return {
      params: [...arm.params, ...gate.params, limit],
      sql: `SELECT 0, id, NULL FROM (SELECT id FROM (${arm.sql}) ORDER BY ${order} LIMIT ${take} OFFSET coalesce((SELECT at FROM s), 0))`,
    };
  });

/**
 * For a plan that may walk, the size from which the walk reads less than the join, for a page
 * ending at `end` (`walkFrom`).
 */
const pageWalk = (db: Db, p: SqlPlan, end: number): number | null =>
  p.text?.dense ? walkFrom(db, end, p.memo) : null;

/**
 * How far a page counts its result: `cap` rows (-1: all of them), or null when it needs no size;
 * and its `walk` (`pageWalk`). The size is needed when asked for, from the end or an anchor, past
 * the first index, where a page that finds nothing ends at the size, or to choose between the walk
 * and the join.
 */
const pageSizing = (
  db: Db,
  p: SqlPlan,
  req: PageRequest
): { cap: number | null; walk: number | null } => {
  // The first index, when known before the size; else -1.
  const from = req.anchor === null ? req.position : -1;
  const walk = pageWalk(db, p, from < 0 ? Infinity : from + req.limit);
  if (req.total || from < 0) {
    return { cap: -1, walk };
  }
  return {
    cap: from > 0 || walk !== null ? Math.max(walk ?? 0, from + 1) : null,
    walk,
  };
};

/** The CTE `c(n)`: the result's size counted up to `cap`, from the fts side for a text plan. */
const pageSize = (p: SqlPlan, set: Sql, cap: number | null): Sql => {
  if (cap === null) {
    return { params: [], sql: "c(n) AS (SELECT NULL)" };
  }
  const rows =
    p.text === null
      ? { params: set.params, sql: `SELECT 1 FROM (${set.sql})` }
      : {
          params: p.text.matches.where.params,
          sql: `SELECT 1 FROM ${p.text.matches.from} WHERE ${p.text.matches.where.sql}`,
        };
  return {
    params: [...rows.params, cap],
    sql: `c(n) AS MATERIALIZED (SELECT count(*) FROM (${rows.sql} LIMIT ?))`,
  };
};

/**
 * The page of a plan that reads full-text lists as one statement, so it searches the index once
 * for each (`withLists`), where counting and paging apart searched it again in each statement. Its
 * first row holds the result's size, counted up to `cap` (-1: all of it) when the page needs it
 * (`pageSizing`), and the page's first index, null when the anchor is not in the result; the page's
 * ids follow, read by the walk or the join, never both. Once the size is counted, a text plan's
 * lists are materialized; another plan's result, counted whole (`searchesOnce`), is kept whole in
 * `r` instead, as each read of its conditions builds every list into an index again: 64 prefixes
 * ORed with their total read 41M rows in 9.3 s, kept 21M in 4.7 s (250k Emails, workerd,
 * 2026-10-27).
 */
const pageOnce = (
  db: Db,
  p: SqlPlan,
  req: PageRequest
): { statement: Sql; cap: number } => {
  const { cap, walk } = pageSizing(db, p, req);
  const kept = cap === -1 && p.text === null;
  const [set, ...result]: [Sql, ...Sql[]] = kept
    ? [
        { params: [], sql: "SELECT * FROM r" },
        { params: p.set.params, sql: `r AS MATERIALIZED (${p.set.sql})` },
      ]
    : [p.set];
  const ctes: Sql[] = [
    ...result,
    pageSize(p, set, cap),
    ...pageStart(req, set, p.order),
  ];
  const dense = p.text?.dense ?? null;
  const body = pageArms(
    dense === null || walk === null
      ? [[set, []]]
      : [
          [dense, [{ params: [walk], sql: "(SELECT n FROM c) >= ?" }]],
          [p.set, [{ params: [walk], sql: "(SELECT n FROM c) < ?" }]],
        ],
    p.order,
    req.limit,
    req.anchor !== null
  );
  return {
    cap: cap ?? -1,
    statement: withLists(
      p.fts,
      {
        params: body.flatMap((b) => b.params),
        sql: `SELECT 1 AS head, (SELECT n FROM c) AS id, (SELECT at FROM s) AS at UNION ALL ${body.map((b) => b.sql).join(" UNION ALL ")}`,
      },
      cap !== null && !kept,
      ctes
    ),
  };
};

/** A MATCH expression of one word, or one prefix, in a column or in all. */
const LONE_TERM = /^(?:\{[^}]*\} : \()?"[^"\s]*"\*?\)?$/u;

/**
 * Whether a page reads its plan's full-text search once (`pageOnce`). A lone word or prefix
 * streams its matches, and reading them again costs less than keeping them for a second read; more
 * terms cost more to search than to keep. Over 250k Emails of Zipf-distributed text, in two
 * statements and in one: a prefix with its total 60 and 66 ms, a word 55 and 65 ms; 2 prefixes
 * ANDed 115 and 96 ms, 8 346 and 201 ms, 16 501 and 247 ms (workerd, 2026-10-27).
 * A plan without a text plan searches inside its other conditions, and one statement keeps its
 * whole result, which pays only for several lists and a page that reads the whole result anyway:
 * 64 prefixes ORed with their total 9.3 and 4.7 s; over 20k Emails, two ORed with their total 25
 * and 16 ms, but from position 100 14 and 16 ms, and one list under NOT with its total 3 and 8 ms
 * (workerd, 2026-10-27). A Keyword-seeded plan pages from its seed in steps, which one statement
 * over the plan's own set would read past.
 */
const searchesOnce = (p: SqlPlan, req: PageRequest): boolean => {
  if (p.seeded !== null) {
    return false;
  }
  if (p.text === null) {
    return (
      p.fts.length > 1 && (req.total || req.position < 0 || req.anchor !== null)
    );
  }
  return p.fts.length > 1 || !LONE_TERM.test(p.fts[0] ?? "");
};

/** How many rows a plan's statements step (`PlanTests.rows`): every Email when null. */
const stepped = (
  db: Db,
  rows: number | Sql | null,
  every: () => number
): number => {
  if (rows === null) {
    return every();
  }
  return typeof rows === "number"
    ? rows
    : (db.exec<{ n: number }>(rows.sql, ...rows.params)[0]?.n ?? 0);
};

/** A plan's tests of the rows it steps in one pass (`testedOf`). */
const rowTests = (db: Db, p: EmailQueryPlan, every: () => number): number => {
  const { perRow, uncharged } = p.tested;
  const seed = p.kind === "sql" ? p.seeded : null;
  const holders = seed === null ? null : holdersOf(db, seed);
  // A Keyword seed steps its holders, its own test answered.
  if (seed !== null && holders !== null && seeds(seed, holders)) {
    return holders.held * (perRow - 1);
  }
  return perRow === uncharged
    ? 0
    : stepped(db, p.tested.rows, every) * (perRow - uncharged);
};

/**
 * What a plan's statements test outside a text plan's own list (`PlanTests`), in tests of a row:
 * each of the rows they may step, at most a seeding Keyword's holders, for each test but the
 * seed's own, twice when `read` pages from an anchor (its position ranks them all, then the page
 * steps them again; Email/queryChanges reads them once: a sharee's `noneInThreadHaveKeyword: $flagged` with its total took 265 ms at
 * 250k Emails, and from an anchor 484 to 496 ms, as `notKeyword` took 47 to 56 ms and 204 to 251
 * ms); and the Emails each list reads, once. Each statement builds its lists again, but that costs
 * little beside its tests of rows: the owner's `noneInThreadHaveKeyword: $flagged`, three statements
 * from an anchor, took 185 ms (workerd, 2026-11-02). Reads only what it needs.
 */
const testedOf = (db: Db, p: EmailQueryPlan, read: SearchRead): number => {
  const { lists, listRows, perRow, uncharged } = p.tested;
  if (perRow - uncharged === 0 && lists === 0) {
    return 0;
  }
  const every = () => p.tested.emails ?? liveEmails(db);
  const listTests =
    lists === 0 ? 0 : stepped(db, listRows ?? null, every) * lists;
  return rowTests(db, p, every) * (read.anchored ? 2 : 1) + listTests;
};

/**
 * What a plan's full-text searches cost (`spendSearch`): every list but the one a text plan joins
 * is built into an index, and an SQL plan without a text plan may read its lists twice, to count
 * and to page (`searchesOnce`): one list beside a Keyword under OR, 64 prefixes over 250k Emails,
 * took 2.2 s with its total where one read took 1.1 s (workerd, 2026-10-27). A text plan steps
 * through every match of its own list, to count, to walk or to join (`own`): a word in all 250k
 * Emails spanning 311 pages, 16 times in a request by date, took 539 ms with its total and 2.4 s
 * from position 200,000; ANDed with `$seen`, 125 ms (workerd, 2026-10-28). Each other condition
 * it ANDs is a subquery run for each of those rows, charged as their rows again: that word with
 * Archive and three `notKeyword` took 593 ms in two calls from position 190,000 before (workerd,
 * 2026-10-28). It also probes, sorts or collapses every row (`probed`) when sorted other than by
 * date, collapsed to Threads, paged from an anchor or read whole (`read.sortsAll`), or walked to a
 * page from `WALK_PROBED_FROM` on: sorted by subject and collapsed it took 213 ms, by date 37 ms
 * (workerd, 2026-10-27). Paged from an anchor or read whole, it steps every row twice, to rank
 * them and to page: anchored at its oldest Email, one call took 306 to 349 ms (workerd,
 * 2026-10-28). Without a text plan, its statements test the rows they step (`testedOf`) for each
 * test of its filter and sort, charged once though a count and a page may each step them: 3
 * `hasKeyword` ORed with the total, the oldest Email alone matching, took 238 to 243 ms at 250k
 * (workerd, 2026-11-02). Each Thread list is charged every Email once, beside a text plan too.
 */
export const queryWork = (
  db: Db,
  p: EmailQueryPlan,
  read: SearchRead
): SearchWork => {
  if (p.kind === "scan" || p.text === null) {
    return {
      lists: p.fts,
      matches: p.fts,
      memo: p.memo,
      own: null,
      reads: p.kind === "sql" ? 2 : 1,
      tested: testedOf(db, p, read),
    };
  }
  const { match } = p.text;
  return {
    lists: p.fts.filter((m) => m !== match),
    matches: p.fts,
    memo: p.memo,
    own: {
      match,
      passes: read.sortsAll ? 2 : 1,
      probed:
        p.kind === "collapse" ||
        p.text.dense === null ||
        read.sortsAll ||
        read.position < 0 ||
        read.position >= WALK_PROBED_FROM,
      staleProbe: p.text.staleProbe,
      tests: p.text.tests,
    },
    reads: 1,
    tested: testedOf(db, p, read),
  };
};

/** The size, the anchor's index and the page of an SQL plan's result, each read when needed. */
const windowInSteps = (
  db: Db,
  p: SqlPlan,
  req: PageRequest
): QueryWindow | null => {
  let total = req.total ? emailQueryCount(db, p) : null;
  let start: number;
  if (req.anchor !== null) {
    const pos = emailQueryPosition(db, p, req.anchor.id, total);
    if (pos === null) {
      return null;
    }
    start = Math.max(0, pos + req.anchor.offset);
  } else if (req.position < 0) {
    total ??= emailQueryCount(db, p);
    start = Math.max(0, total + req.position);
  } else {
    start = req.position;
  }
  const ids = emailQueryPage(db, p, req.limit, start, total);
  return {
    ids,
    position:
      ids.length === 0 && start > 0
        ? Math.min(start, total ?? emailQueryCount(db, p))
        : start,
    total,
  };
};

/**
 * A page of an SQL plan's result; null when the anchor is not in it. A plan that searches once
 * (`searchesOnce`) pages in one statement unless that binds more values than one takes; else in
 * steps.
 */
export const emailQueryWindow = (
  db: Db,
  p: SqlPlan,
  req: PageRequest
): QueryWindow | null => {
  const once = searchesOnce(p, req) ? pageOnce(db, p, req) : null;
  if (once === null || once.statement.params.length > MAX_PARAMS) {
    return windowInSteps(db, p, req);
  }
  const rows = db.exec<{ head: number; id: number | null; at: number | null }>(
    once.statement.sql,
    ...once.statement.params
  );
  const head = rows.find((r) => r.head === 1);
  const start = head?.at ?? null;
  if (start === null) {
    return null;
  }
  const n = head?.id ?? null;
  // The page keeps its order: each arm is a subquery whose ORDER BY ... LIMIT fixes the rows it
  // hands to UNION ALL in that order, and at most one arm reads.
  const ids = rows.filter((r) => r.head === 0).map((r) => String(r.id));
  return {
    ids,
    // A page past its first index has its size counted beyond that index.
    position: ids.length === 0 && start > 0 ? Math.min(start, n ?? 0) : start,
    total: n !== null && (once.cap === -1 || n < once.cap) ? n : null,
  };
};

/**
 * Which of `ids` match `filter` as `viewer` sees them, in id order: EmailPush's filter over Emails
 * just delivered (draft-ietf-jmap-emailpush-03 §4). The filter is decided as the header scan
 * decides it, over only these rows, read in chunks that fit beside the filter's own bound values;
 * a full-text condition probes the index at each row (`ftsProbe`) rather than reading every match.
 * Err when the filter alone leaves no room for an id, or its probes would read more of the index
 * than `budget` has left, which the request's filters share (`SEARCH_PAGES`), or its header
 * conditions spend the rest (`decide`).
 */
export const emailsMatching = (
  db: Db,
  ids: readonly number[],
  filter: EmailSearchFilter,
  viewer: Viewer,
  matchHeader: HeaderMatcher,
  budget: SearchBudget
): Result<number[], QueryTooComplex | { pages: number }> => {
  const columns: Sql[] = [];
  const probed: string[] = [];
  const tree = splitForScan(
    filter,
    columns,
    scopeOf(viewer, prefixGuard(db)),
    (match) => {
      probed.push(match);
      return ftsProbe(match);
    }
  );
  const params = columns.flatMap((c) => c.params);
  const room = MAX_PARAMS - params.length;
  if (room < 1) {
    return Result.err({ most: MAX_PARAMS });
  }
  // Each probe of a prefix merges its terms' matches again (`ftsProbe`); each chunk's statement
  // builds the filter's Thread lists over every Email again (`SHARED_KEYWORD`).
  const { lists } = testsOf(filter, null);
  const chunks = Math.ceil(ids.length / room);
  if (
    !spendSearch(db, budget, {
      lists: [],
      matches: probed,
      own: null,
      reads: ids.length,
      tested: lists === 0 ? 0 : liveEmails(db) * lists * chunks,
    })
  ) {
    return Result.err({ pages: SEARCH_PAGES });
  }
  const columnList = columns.map((c, i) => `, (${c.sql}) AS c${i}`).join("");
  const plan: ScanPlan = {
    budget,
    collapseThreads: false,
    columns: columns.length,
    fts: [],
    headers: headerCount(tree),
    kind: "scan",
    matchHeader,
    select: TRUE,
    tested: { ...NO_TESTS, emails: 0, rows: 0, uncharged: 0 },
    tree,
  };
  const matched: number[] = [];
  for (const part of chunk(ids, room)) {
    const rows = db.exec<ScanRow>(
      `SELECT e.id AS id, e.threadId AS threadId${columnList}
       FROM emails e WHERE e.id IN (${part.map(() => "?").join(", ")}) ORDER BY e.id`,
      ...params,
      ...part
    );
    const matches = decide(db, plan, rows);
    if (matches === null) {
      return Result.err({ pages: SEARCH_PAGES });
    }
    matched.push(...rows.filter((_, i) => matches[i]).map((row) => row.id));
  }
  return Result.ok(matched);
};

/** Every current Email in the given Threads, read in chunks under the parameter limit. */
export const emailsInThreads = (
  db: Db,
  threadIds: Iterable<number>
): string[] => {
  const out: string[] = [];
  for (const slice of chunk([...threadIds], IN_CHUNK)) {
    for (const row of db.exec<{ id: number }>(
      `SELECT id FROM emails WHERE threadId IN (${slice.map(() => "?").join(", ")})`,
      ...slice
    )) {
      out.push(String(row.id));
    }
  }
  return out;
};

/** The Threads of the given Emails, each once per chunk read. */
export const threadsOfEmails = (
  db: Db,
  emailIds: Iterable<string>
): number[] => {
  const out: number[] = [];
  for (const slice of chunk([...emailIds].map(Number), IN_CHUNK)) {
    for (const row of db.exec<{ threadId: number }>(
      `SELECT DISTINCT threadId FROM emails WHERE id IN (${slice.map(() => "?").join(", ")})`,
      ...slice
    )) {
      out.push(row.threadId);
    }
  }
  return out;
};

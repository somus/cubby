// SearchSnippet/get (RFC 8621 §5): FTS5 highlight() on the subject and snippet() on the body.
import { utf8Length } from "@cubby/mime";
import { Result } from "@cubby/result";
import {
  asciiLower,
  chunk,
  FTS_COLUMNS,
  ftsExpression,
  prefixGuard,
  searchBudget,
  spendSearch,
} from "@cubby/store";
import type { PrefixGuard } from "@cubby/store";
import { z } from "zod";

import type { JmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import { Id, numericId, parseArgs, tooManyIds } from "./common";
import { parseFilter, tooBroad } from "./email-filter";
import type { EmailFilter } from "./email-filter";

const OPEN = "";
const CLOSE = "";
/** RFC 8621 §5: the preview "MUST NOT be bigger than 255 octets", its HTML included. */
const PREVIEW_OCTETS = 255;
/** Context kept before the first highlight when the text before it would push it past the cut. */
const PREVIEW_LEAD_OCTETS = 64;
/** FTS5 snippet() returns at most 64 tokens; the rendered text is then cut to 255 octets. */
const SNIPPET_TOKENS = 64;
const MARK_OPEN = "<mark>";
const MARK_CLOSE = "</mark>";
const ELLIPSIS = "…";

/**
 * The FTS expressions of every full-text condition that is not under an odd number of NOTs, each
 * once, ASCII case aside, by `asciiLower`: the index tells apart what other folding would join.
 */
const positiveExpressions = (
  filter: EmailFilter,
  negated: boolean,
  guard: PrefixGuard,
  out: Map<string, string>
): void => {
  if ("operator" in filter) {
    for (const c of filter.conditions) {
      positiveExpressions(
        c,
        negated !== (filter.operator === "NOT"),
        guard,
        out
      );
    }
    return;
  }
  if (negated) {
    return;
  }
  for (const [key, column] of Object.entries(FTS_COLUMNS)) {
    const value = (filter as Record<string, unknown>)[key];
    if (typeof value === "string") {
      const expression = ftsExpression(value, column, guard);
      if (expression !== null) {
        out.set(asciiLower(expression), expression);
      }
    }
  }
};

/** The HTML of each code point of marked text that is not written as itself; all ASCII. */
const HTML: Record<string, string> = {
  [CLOSE]: MARK_CLOSE,
  [OPEN]: MARK_OPEN,
  '"': "&quot;",
  "&": "&amp;",
  "'": "&#39;",
  "<": "&lt;",
  ">": "&gt;",
};

/** The UTF-8 octets one code point of marked text takes once rendered as HTML. */
const octets = (ch: string): number => HTML[ch]?.length ?? utf8Length(ch);

/**
 * The start of the context kept before the first highlight at `first`: up to PREVIEW_LEAD_OCTETS,
 * the ellipsis included, from a word start where one is.
 */
const leadStart = (chars: readonly string[], first: number): number => {
  let start = first;
  let lead = utf8Length(ELLIPSIS);
  while (
    start > 0 &&
    lead + octets(chars[start - 1] ?? "") <= PREVIEW_LEAD_OCTETS
  ) {
    start -= 1;
    lead += octets(chars[start] ?? "");
  }
  // Already at a word start, or at the text's start.
  if (/\s/u.test(chars[start - 1] ?? " ")) {
    return start;
  }
  const space = chars.slice(start, first).findIndex((ch) => /\s/u.test(ch));
  return space === -1 ? start : start + space + 1;
};

/**
 * Where the rendered text starts: at its start, unless the first highlight would then end past
 * `max`; then at its lead.
 */
const renderStart = (chars: readonly string[], max: number): number => {
  const first = chars.indexOf(OPEN);
  const firstEnd = chars.indexOf(CLOSE, first);
  let size = 0;
  for (let i = 0; i <= firstEnd; i += 1) {
    size += octets(chars[i] ?? "");
  }
  return size <= max ? 0 : leadStart(chars, first);
};

/**
 * HTML-escapes marked text and turns the markers into `<mark>` tags, in at most `max` UTF-8
 * octets. The cut falls between code points and entities, and an open mark keeps room for its
 * close.
 */
const cutHtml = (chars: readonly string[], max: number): string => {
  let out = "";
  let used = 0;
  let open = false;
  for (const ch of chars) {
    // A mark open after this code point keeps room for its close; a close was reserved for.
    const openAfter: boolean = ch === OPEN || (open && ch !== CLOSE);
    const size = octets(ch);
    if (used + size + (openAfter ? MARK_CLOSE.length : 0) > max) {
      break;
    }
    out += HTML[ch] ?? ch;
    used += size;
    open = openAfter;
  }
  // A mark opened just before the cut has nothing in it: drop it rather than close it.
  if (out.endsWith(MARK_OPEN)) {
    return out.slice(0, -MARK_OPEN.length);
  }
  return open ? out + MARK_CLOSE : out;
};

/** The marked text as HTML in at most `max` octets; one cut at its start begins with an ellipsis. */
const toHtml = (marked: string, max: number): string => {
  const chars = [...marked];
  const start = renderStart(chars, max);
  return start === 0
    ? cutHtml(chars, max)
    : ELLIPSIS + cutHtml(chars.slice(start), max - utf8Length(ELLIPSIS));
};

/**
 * FTS5 marks matches with per-request tokens a sender cannot guess. The text between them is
 * stripped of the internal marker characters, so a subject or body containing U+E000 or U+E001
 * cannot open or close a mark; then the tokens become the internal markers.
 */
interface Tokens {
  open: string;
  close: string;
}

const newTokens = (): Tokens => {
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return { close: `[/${nonce}]`, open: `[${nonce}]` };
};

const MARKER_CHARS = /[\uE000\uE001]/gu;

const toMarkers = (raw: string, tokens: Tokens): string =>
  raw
    .split(tokens.open)
    .map((piece) =>
      piece
        .split(tokens.close)
        .map((text) => text.replaceAll(MARKER_CHARS, ""))
        .join(CLOSE)
    )
    .join(OPEN);

/** The text as HTML in at most `max` octets with its matches marked; null when nothing matched. */
const render = (
  raw: string | null,
  tokens: Tokens,
  max: number
): string | null => {
  const marked = raw === null ? null : toMarkers(raw, tokens);
  if (marked === null || !marked.includes(OPEN)) {
    return null;
  }
  return toHtml(marked, max);
};

const GetArgs = z.object({
  accountId: Id,
  emailIds: z.array(Id),
  filter: z.unknown().optional(),
});

/** The Emails of `existing` the caller sees: a sharee's are those in a Mailbox they read (ADR 0033). */
const visibleOf = (
  ctx: MethodContext,
  existing: ReadonlySet<number>
): ReadonlySet<number> =>
  ctx.shares !== undefined && ctx.sharesOnly === true
    ? new Set(ctx.store.shareeEmailMailboxes(ctx.shares, [...existing]).keys())
    : existing;

/**
 * The subject and preview of each of `ids` that `match` finds. Unary + keeps FTS5 on its
 * MATCH-only plan; rowid equality repeats expensive prefix work per id in Workers SQLite, and a
 * singleton IN can return unrequested matches too. The MATCH-only plan reads every match, so the
 * ids are one list and the index is searched once: in 90-id chunks, 500 ids and 64 prefixes ORed
 * took 6.6 s over 250k Emails (workerd, 2026-10-27).
 */
const snippetsOf = (
  ctx: MethodContext,
  match: string,
  ids: readonly number[]
): Map<number, { subject: string | null; preview: string | null }> => {
  const tokens = newTokens();
  const snippets = new Map<
    number,
    { subject: string | null; preview: string | null }
  >();
  for (const row of ctx.db.exec<{
    id: number;
    subject: string | null;
    preview: string | null;
  }>(
    `SELECT rowid AS id, highlight(fts, 0, ?, ?) AS subject, snippet(fts, 5, ?, ?, '…', ?) AS preview
     FROM fts WHERE fts MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`,
    tokens.open,
    tokens.close,
    tokens.open,
    tokens.close,
    SNIPPET_TOKENS,
    match,
    JSON.stringify(ids)
  )) {
    snippets.set(row.id, {
      preview: render(row.preview, tokens, PREVIEW_OCTETS),
      subject: render(row.subject, tokens, Number.POSITIVE_INFINITY),
    });
  }
  return snippets;
};

/**
 * The one MATCH expression a filter's snippets mark, its positive text conditions ORed; "" for
 * none. Its search is charged to the request's budget (`spendSearch`).
 */
const matchOf = (
  ctx: MethodContext,
  given: unknown
): Result<string, JmapError> => {
  const expressions = new Map<string, string>();
  if (given !== undefined && given !== null) {
    const filter = parseFilter(given);
    if (filter.isErr()) {
      return filter;
    }
    positiveExpressions(filter.value, false, prefixGuard(ctx.db), expressions);
  }
  const match = [...expressions.values()].map((e) => `(${e})`).join(" OR ");
  const work = {
    lists: [],
    matches: match === "" ? [] : [match],
    own: null,
    reads: 1,
    tested: 0,
  };
  return spendSearch(ctx.db, ctx.searchBudget ?? searchBudget(), work)
    ? Result.ok(match)
    : Result.err(tooBroad());
};

const searchSnippetGet = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(GetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { emailIds } = parsed.value;
  const tooMany = tooManyIds(emailIds, ctx.limits.maxObjectsInGet);
  if (tooMany.isErr()) {
    return tooMany;
  }
  const searched = matchOf(ctx, parsed.value.filter);
  if (searched.isErr()) {
    return searched;
  }
  const match = searched.value;
  const ids = emailIds.map((raw) => ({ id: numericId(raw), raw }));
  const numeric = ids
    .map((i) => i.id)
    .filter((id): id is number => id !== null);
  const existing = new Set<number>();
  for (const slice of chunk(numeric, 90)) {
    for (const row of ctx.db.exec<{ id: number }>(
      `SELECT id FROM emails WHERE id IN (${slice.map(() => "?").join(", ")})`,
      ...slice
    )) {
      existing.add(row.id);
    }
  }
  const snippets = match === "" ? new Map() : snippetsOf(ctx, match, numeric);
  const visible = visibleOf(ctx, existing);
  const list: Record<string, unknown>[] = [];
  const notFound: string[] = [];
  for (const { id, raw } of ids) {
    if (id === null || !visible.has(id)) {
      notFound.push(raw);
      continue;
    }
    const found = snippets.get(id);
    list.push({
      emailId: raw,
      preview: found?.preview ?? null,
      subject: found?.subject ?? null,
    });
  }
  // Unlike a standard /get, notFound is null when every id was found (RFC 8621 §5.1).
  return Result.ok({
    accountId: ctx.accountId,
    list,
    notFound: notFound.length > 0 ? notFound : null,
  });
};

export const searchSnippetMethods = { get: searchSnippetGet };

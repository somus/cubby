// HTML to text for the full-text index and previews, and link extraction. Uses
// html-to-text, which bundles for Workers without Node APIs or nodejs_compat, with a naive
// tag stripper as the fallback when it cannot be used.

import type { MailLink } from "@cubby/model";
import { convert } from "html-to-text";

/** HTML longer than this (in UTF-16 code units) is cut before link extraction. */
export const MAX_HTML_INPUT = 4 * 1024 * 1024;
/**
 * HTML longer than this is cut before conversion to text. html-to-text builds a document tree
 * of its whole input, some 20 to 25 times the input in heap (95 MiB for 4 MiB of short
 * paragraphs and anchors, 28 MiB for 1 MiB), and indexed text is capped at 256 KiB.
 */
export const MAX_CONVERT_INPUT = 1024 * 1024;
/** What the meter counts for one call of html-to-text besides its input. */
const CONVERT_CALL = 64 * 1024;
/**
 * Above this estimated nesting depth html-to-text is not called: its cost grows faster than
 * linearly with depth (200,000 nested divs take seconds even with limits) and its recursion
 * can exhaust the stack. The naive stripper handles such input in linear time.
 */
const MAX_NESTING = 5000;

const OPTIONS = {
  limits: {
    maxChildNodes: 10_000,
    maxDepth: 256,
    maxInputLength: MAX_CONVERT_INPUT,
  },
  selectors: [
    // Keep link text, drop the URL.
    { options: { ignoreHref: true }, selector: "a" },
    { format: "skip", selector: "img" },
    { format: "skip", selector: "template" },
    ...["h1", "h2", "h3", "h4", "h5", "h6"].map((selector) => ({
      options: { uppercase: false },
      selector,
    })),
    // Table cells on their own lines so adjacent cells do not run together.
    ...["table", "tr", "td", "th"].map((selector) => ({
      format: "block",
      selector,
    })),
  ],
  wordwrap: false as const,
};

/** Collapses horizontal white space to one space and blank-line runs to one line break. */
const collapseWhitespace = (text: string): string =>
  text
    .replaceAll(/[^\S\n]+/gu, " ")
    .replaceAll(/ ?\n\s*/gu, "\n")
    .trim();

/** Collapses all white space, line breaks included, to single spaces (for previews). */
export const flattenWhitespace = (text: string): string =>
  text.replaceAll(/\s+/gu, " ").trim();

const VOID: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
/** Elements whose content is never text: skipped up to their closing tag. */
const RAW_TEXT: ReadonlySet<string> = new Set([
  "head",
  "script",
  "style",
  "template",
  "title",
]);
const BLOCK: ReadonlySet<string> = new Set([
  "article",
  "blockquote",
  "br",
  "div",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "td",
  "th",
  "tr",
  "ul",
]);

interface Tag {
  /** The text between the name and the closing `>`. */
  attrs: string;
  close: boolean;
  /** Index just past the `>`. */
  end: number;
  name: string;
  selfClosing: boolean;
  /** Index of the `<`. */
  start: number;
}

/** Characters the HTML scanners walk or copy, and those handed to html-to-text. */
export interface HtmlMeter {
  work: number;
}

let meter: HtmlMeter | null = null;

/**
 * Counts the HTML scanners' work into `counter` until called with null, so tests can check that
 * each input character costs a bounded amount of work however the HTML is shaped. html-to-text
 * is counted as the length of its input only; deep nesting, where its cost grows faster, is kept
 * from it by MAX_NESTING. Unset, counting costs one null check. Only the scans that call `spend`
 * (or `find`) are counted, so the bound covers those alone; a new pass over the HTML must call
 * it too, or the meter will not see it.
 */
export const meterHtml = (counter: HtmlMeter | null): void => {
  meter = counter;
};

const spend = (work: number): void => {
  if (meter) {
    meter.work += work;
  }
};

/** `html.indexOf(needle, from)`, counting the characters it walks. */
const find = (html: string, needle: string, from: number): number => {
  const at = html.indexOf(needle, from);
  spend((at === -1 ? html.length : at + needle.length) - from);
  return at;
};

const TAG_NAME = /\/?(?<name>[a-zA-Z][\w:-]*)/uy;
const COMMENT = "!--";

/**
 * The next tag or comment at or after `from`, or null when there is none. A comment is
 * returned as a tag named "!--". Searches never rescan: an unterminated comment runs to the
 * end, and the position of the next `>` is reused for every `<` before it, so a scan over
 * the whole document is linear.
 */
const nextTag = (html: string, from: number): Tag | null => {
  let pos = from;
  let gt = -1;
  for (;;) {
    const lt = find(html, "<", pos);
    if (lt === -1) {
      return null;
    }
    if (html.startsWith("<!--", lt)) {
      const endComment = find(html, "-->", lt + 4);
      const end = endComment === -1 ? html.length : endComment + 3;
      return {
        attrs: "",
        close: false,
        end,
        name: COMMENT,
        selfClosing: true,
        start: lt,
      };
    }
    if (gt <= lt) {
      gt = find(html, ">", lt + 1);
    }
    if (gt === -1) {
      return null;
    }
    TAG_NAME.lastIndex = lt + 1;
    const m = TAG_NAME.exec(html);
    if (m) {
      // The attributes are copied.
      spend(gt - lt);
      return {
        attrs: html.slice(lt + 1 + m[0].length, gt),
        close: html[lt + 1] === "/",
        end: gt + 1,
        name: (m.groups?.name ?? "").toLowerCase(),
        selfClosing: html[gt - 1] === "/",
        start: lt,
      };
    }
    pos = lt + 1;
  }
};

/** The closing tag of each element `findClose` looks for, compiled once. */
const CLOSE = new Map(
  ["a", ...RAW_TEXT].map((name) => [
    name,
    new RegExp(`</${name}[\\s>/]`, "giu"),
  ])
);

/** Index of the closing tag `</name` at or after `from`, case-insensitive, or -1. */
const findClose = (html: string, name: string, from: number): number => {
  const re = CLOSE.get(name);
  if (re === undefined) {
    return -1;
  }
  re.lastIndex = from;
  const at = re.exec(html)?.index ?? -1;
  spend((at === -1 ? html.length : at + name.length + 3) - from);
  return at;
};

/**
 * The deepest element nesting the tags suggest, without building a tree. Open counts are
 * kept per element name; a closing tag only counts when its name is open, so stray closing
 * tags cannot hide depth.
 */
const estimateDepth = (html: string): number => {
  const open = new Map<string, number>();
  let depth = 0;
  let max = 0;
  for (let tag = nextTag(html, 0); tag; tag = nextTag(html, tag.end)) {
    const count = open.get(tag.name) ?? 0;
    if (tag.close) {
      if (count > 0) {
        open.set(tag.name, count - 1);
        depth -= 1;
      }
    } else if (!(tag.selfClosing || VOID.has(tag.name))) {
      open.set(tag.name, count + 1);
      depth += 1;
      max = Math.max(max, depth);
    }
  }
  return max;
};

const ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

const entityCode = (g: Record<string, string | undefined>): number | null => {
  if (g.dec) {
    return Number(g.dec);
  }
  return g.hex ? Number.parseInt(g.hex, 16) : null;
};

/** Decodes the common named entities and numeric references. */
const decodeEntities = (text: string): string =>
  text.replaceAll(
    /&(?:#(?<dec>\d{1,7})|#[xX](?<hex>[0-9a-fA-F]{1,6})|(?<name>[a-zA-Z]{1,32}));/gu,
    (whole, ...args) => {
      const g = args.at(-1) as Record<string, string | undefined>;
      const code = entityCode(g);
      if (code !== null) {
        return code > 0 && code <= 0x10_ff_ff
          ? String.fromCodePoint(code)
          : whole;
      }
      return ENTITIES[(g.name ?? "").toLowerCase()] ?? whole;
    }
  );

/** Where to continue after `tag`: past the content of a raw-text element, or past the tag. */
const afterTag = (html: string, tag: Tag): number => {
  if (tag.close || tag.selfClosing || !RAW_TEXT.has(tag.name)) {
    return tag.end;
  }
  const close = findClose(html, tag.name, tag.end);
  if (close === -1) {
    return html.length;
  }
  const gt = find(html, ">", close);
  return gt === -1 ? html.length : gt + 1;
};

/**
 * A naive linear-time tag stripper: drops comments and the content of script, style, head,
 * title and template, turns block tags into line breaks and other tags into nothing, and
 * decodes entities. An unterminated tag, comment or raw-text element ends the text.
 */
export const stripTags = (html: string): string => {
  const out: string[] = [];
  let pos = 0;
  for (let tag = nextTag(html, 0); tag; tag = nextTag(html, pos)) {
    spend(tag.start - pos);
    out.push(html.slice(pos, tag.start), BLOCK.has(tag.name) ? "\n" : " ");
    pos = afterTag(html, tag);
  }
  const rest = html.slice(pos);
  // Drop an unterminated trailing tag; a "<" that starts no tag is text.
  const lt = rest.search(/<[a-zA-Z/!]/u);
  out.push(lt === -1 ? rest : rest.slice(0, lt));
  const text = out.join("");
  // The rest copied and searched, then the text joined, decoded and collapsed in three passes.
  spend(2 * rest.length + 4 * text.length);
  return collapseWhitespace(decodeEntities(text));
};

/**
 * Converts HTML to plain text: script, style and head content are dropped, link text is
 * kept without its URL, entities are decoded, and white space is collapsed (runs of
 * spaces become one space, runs of blank lines become one line break). Only the first
 * MAX_CONVERT_INPUT code units are converted, with a note in `warnings` when there is more.
 * Very deep or otherwise unconvertible HTML goes through the naive stripper; a note is pushed
 * to `warnings` when that happens.
 */
export const htmlToText = (html: string, warnings?: string[]): string => {
  const input = html.slice(0, MAX_CONVERT_INPUT);
  if (html.length > MAX_CONVERT_INPUT) {
    warnings?.push(
      `html over ${MAX_CONVERT_INPUT} characters; converted its start only`
    );
  }
  if (estimateDepth(input) > MAX_NESTING) {
    warnings?.push(
      "html nested too deeply; converted with the naive tag stripper"
    );
    return stripTags(input);
  }
  try {
    // A conversion costs about 0.23 ms however small (host, Bun 1.4.4, 2026-10-28): about what
    // scanning CONVERT_CALL characters does.
    spend(input.length + CONVERT_CALL);
    return collapseWhitespace(convert(input, OPTIONS));
  } catch (error) {
    warnings?.push(
      `html conversion failed (${String(error)}); used the naive tag stripper`
    );
    return stripTags(input);
  }
};

const HREF =
  /(?:^|\s)href\s*=\s*(?:"(?<dq>[^"]*)"|'(?<sq>[^']*)'|(?<bare>[^\s"'>]+))/iu;
const BARE_URL = /\bhttps?:\/\/[^\s<>"'`]+/giu;
const TRAILING = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}"]);

/**
 * Hands each anchor's href (entity-decoded, trimmed) and visible text (null when empty) to
 * `visit`, in one linear pass: an anchor's text runs to its `</a>`, and scanning resumes
 * after it; an anchor with no closing tag takes the rest of the document as its text.
 * Nothing is collected, so a document of many anchors costs one link at a time.
 */
export const eachHtmlLink = (
  input: string,
  visit: (link: MailLink) => void
): void => {
  const html = input.slice(0, MAX_HTML_INPUT);
  let pos = 0;
  for (let tag = nextTag(html, 0); tag; tag = nextTag(html, pos)) {
    pos = afterTag(html, tag);
    if (tag.name !== "a" || tag.close) {
      continue;
    }
    spend(tag.attrs.length);
    const h = HREF.exec(tag.attrs)?.groups;
    const close = findClose(html, "a", tag.end);
    const innerEnd = close === -1 ? html.length : close;
    // The anchor's text is copied, then stripped (which counts its own work).
    spend(innerEnd - tag.end);
    pos = Math.max(pos, innerEnd);
    const href = decodeEntities(h?.dq ?? h?.sq ?? h?.bare ?? "").trim();
    if (href) {
      visit({
        href,
        text:
          flattenWhitespace(stripTags(html.slice(tag.end, innerEnd))) || null,
      });
    }
  }
};

const trimTrailing = (url: string): string => {
  let end = url.length;
  while (end > 0 && TRAILING.has(url[end - 1] ?? "")) {
    end -= 1;
  }
  return url.slice(0, end);
};

/** A bare URL longer than this many characters is cut to it. */
export const MAX_URL_CHARS = 16 * 1024;
// The longest text that can still become a match with more input: "https://".
const PREFIX_CHARS = 8;
const URL_END = /[\s<>"'`]/u;

export interface TextLinkScanner {
  /** Scans the end of the text; returns how many URLs were cut to MAX_URL_CHARS. */
  end: () => number;
  /** Scans the next piece of text. */
  push: (text: string) => void;
}

/**
 * Finds bare http and https URLs in text given a piece at a time, without trailing
 * punctuation, as one scan of the whole text would, and hands each to `visit` in order. Only
 * the text that may still be part of a URL is held between pieces: an unfinished match, else
 * the last few characters (a "https://" may be split) and the one before them, for the
 * word boundary. A URL longer than MAX_URL_CHARS is handed on cut to that length, and the
 * rest of it is skipped.
 */
export const textLinkScanner = (
  visit: (link: MailLink) => void
): TextLinkScanner => {
  const pattern = new RegExp(BARE_URL.source, BARE_URL.flags);
  let buffer = "";
  // Where matching resumes in `buffer`; the character before it is only context.
  let from = 0;
  let skipping = false;
  let cut = 0;
  const emit = (url: string): void => {
    const href = trimTrailing(url);
    if (href) {
      visit({ href, text: null });
    }
  };
  /** Keeps `buffer` from `keep` on, with one character of context before it. */
  const retain = (keep: number): void => {
    const context = Math.max(0, keep - 1);
    buffer = buffer.slice(context);
    from = keep - context;
  };
  const scan = (final: boolean): void => {
    pattern.lastIndex = from;
    let done = from;
    for (let m = pattern.exec(buffer); m; m = pattern.exec(buffer)) {
      const end = m.index + m[0].length;
      if (!final && end === buffer.length) {
        if (end - m.index <= MAX_URL_CHARS) {
          retain(m.index);
          return;
        }
        // Too long to hold: hand on its start and skip the rest of it.
        emit(m[0].slice(0, MAX_URL_CHARS));
        cut += 1;
        skipping = true;
        buffer = "";
        from = 0;
        return;
      }
      emit(m[0].length > MAX_URL_CHARS ? m[0].slice(0, MAX_URL_CHARS) : m[0]);
      cut += Number(m[0].length > MAX_URL_CHARS);
      done = end;
    }
    retain(Math.max(done, buffer.length - PREFIX_CHARS));
  };
  return {
    end: () => {
      if (!skipping) {
        scan(true);
      }
      buffer = "";
      return cut;
    },
    push: (text) => {
      let piece = text;
      if (skipping) {
        const stop = piece.search(URL_END);
        if (stop === -1) {
          return;
        }
        skipping = false;
        piece = piece.slice(stop);
      }
      buffer += piece;
      scan(false);
    },
  };
};

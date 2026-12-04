// Subject normalization for threading, and the stored
// sort keys of the i;unicode-casemap collation (RFC 5051).
import { CASEMAP_RUNS } from "../generated/casemap";

// Reply and forward prefixes in common languages, with optional counters such as "Re[2]:" or "AW(3):".
const PREFIX =
  /^\s*(?:re|fwd?|aw|sv|wg|tr|vs|antw|ref|rif|odp|res|enc|ynt|ilt|vb|vl)\s*(?:\[\d+\]|\(\d+\))?\s*[:：]\s*/iu;
// A bracketed list tag such as "[dev-list]".
const LIST_TAG = /^\s*\[[^\]]*\]\s*/u;

let casemapTable: Map<number, number> | null = null;

// oxlint-disable-next-line no-control-regex -- every ASCII character, controls included
const ASCII = /^[\u0000-\u007F]*$/u;

/** Whether every character of the text is ASCII, which `unicodeCasemap` maps without its table. */
export const isAscii = (text: string): boolean => ASCII.test(text);

/** The generated mapping, decoded on first use. */
const casemap = (): Map<number, number> => {
  if (casemapTable === null) {
    casemapTable = new Map();
    for (const run of CASEMAP_RUNS.join(",").split(",")) {
      const [start = 0, length = 0, delta = 0, stride = 1] = run
        .split(".")
        .map((part) => Number.parseInt(part, 36));
      for (let i = 0; i < length; i += 1) {
        const code = start + i * stride;
        casemapTable.set(code, code + delta);
      }
    }
  }
  return casemapTable;
};

/**
 * i;unicode-casemap (RFC 5051 §2): each character becomes its Simple_Titlecase_Mapping (else its
 * Simple_Uppercase_Mapping, else itself), and the result is decomposed with NFKD. Nothing is
 * trimmed. Keys compare as UTF-8 octets (i;octet), which is SQLite's BINARY collation.
 */
export const unicodeCasemap = (text: string): string => {
  // ASCII maps to itself but a-z, whose titlecase is A-Z, and NFKD leaves it whole: 18 times faster
  // than the table for a 70-character header value (Bun, 2026-10-29).
  if (isAscii(text)) {
    return text.toUpperCase();
  }
  const table = casemap();
  let out = "";
  for (const char of text) {
    const mapped = table.get(char.codePointAt(0) ?? 0);
    out += mapped === undefined ? char : String.fromCodePoint(mapped);
  }
  return out.normalize("NFKD");
};

/**
 * The threading key of a subject: leading reply and forward prefixes and list tags are stripped,
 * then surrounding white space, and the rest is case-folded with i;unicode-casemap.
 */
export const normalizeSubject = (subject: string): string => {
  let current = subject;
  for (;;) {
    const next = current.replace(PREFIX, "").replace(LIST_TAG, "");
    if (next === current) {
      break;
    }
    current = next;
  }
  return unicodeCasemap(current.trim());
};

/** The stored sort key of a string property: its i;unicode-casemap form. */
export const sortKey = unicodeCasemap;

/** ASCII white space, the only characters that make a display name count as empty. */
const ASCII_BLANK = /^[ \t\r\n]*$/u;

/**
 * The string an address list sorts by: the first address's display name unless it is empty or
 * ASCII white space, else its address. The SQL of the i;ascii-casemap sort makes the same choice.
 */
const addressSortSource = (
  list: readonly { name: string | null; email: string }[]
): string => {
  const [first] = list;
  if (!first) {
    return "";
  }
  return first.name !== null && !ASCII_BLANK.test(first.name)
    ? first.name
    : first.email;
};

/** Sort key for an address list: the i;unicode-casemap form of `addressSortSource`. */
export const addressSortKey = (
  list: readonly { name: string | null; email: string }[]
): string => sortKey(addressSortSource(list));

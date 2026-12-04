// CARDDAV:addressbook-query's filter (RFC 6352 §10.5), tested against the vCard a card is served
// as: the same text the client would read, so a filter on a property name matches what it sees.
import type {
  CardPropFilter,
  FilterTest,
  ParamFilter,
  TextMatch,
} from "@cubby/dav";

interface VcardLine {
  /** Uppercased, its group dropped. */
  name: string;
  /** Each parameter's values, by uppercased name. */
  params: Map<string, string[]>;
  value: string;
}

/** The text value with vCard's backslash escapes undone. */
const unescape = (value: string): string =>
  value.replaceAll(/\\(?<c>[\\,;nN])/gu, (_m, c: string) =>
    c === "n" || c === "N" ? "\n" : c
  );

/** Where the parameter starting at `start` ends: the next `;` or `:` outside quotes. */
const paramEnd = (line: string, start: number): number => {
  let at = start;
  let quoted = false;
  while (
    at < line.length &&
    (quoted || (line[at] !== ";" && line[at] !== ":"))
  ) {
    quoted = line[at] === '"' ? !quoted : quoted;
    at += 1;
  }
  return at;
};

/** Adds one `NAME=a,b` parameter's values, its quotes dropped. */
const addParam = (params: Map<string, string[]>, param: string): void => {
  const eq = param.indexOf("=");
  const key = (eq === -1 ? param : param.slice(0, eq)).toUpperCase();
  const values =
    eq === -1
      ? []
      : param
          .slice(eq + 1)
          .split(",")
          .map((v) => v.replaceAll('"', ""));
  params.set(key, [...(params.get(key) ?? []), ...values]);
};

const lineOf = (line: string): VcardLine | null => {
  let at = paramEnd(line, 0);
  const head = line.slice(0, at);
  const name = (head.slice(head.lastIndexOf(".") + 1) || head).toUpperCase();
  const params = new Map<string, string[]>();
  while (line[at] === ";") {
    const end = paramEnd(line, at + 1);
    addParam(params, line.slice(at + 1, end));
    at = end;
  }
  return line[at] === ":"
    ? { name, params, value: unescape(line.slice(at + 1)) }
    : null;
};

/** The content lines of a vCard, unfolded. */
const linesOf = (text: string): VcardLine[] =>
  text
    .replaceAll(/\r\n[ \t]/gu, "")
    .split("\r\n")
    .flatMap((line) => {
      const parsed = line === "" ? null : lineOf(line);
      return parsed ? [parsed] : [];
    });

const asciiLower = (s: string): string =>
  s.replaceAll(/[A-Z]/gu, (c) => c.toLowerCase());

const folded = (s: string, collation: TextMatch["collation"]): string => {
  if (collation === "i;octet") {
    return s;
  }
  return collation === "i;ascii-casemap" ? asciiLower(s) : s.toLowerCase();
};

const found = (
  have: string,
  want: string,
  matchType: TextMatch["matchType"]
) => {
  switch (matchType) {
    case "equals": {
      return have === want;
    }
    case "starts-with": {
      return have.startsWith(want);
    }
    case "ends-with": {
      return have.endsWith(want);
    }
    default: {
      return have.includes(want);
    }
  }
};

const textMatches = (value: string, match: TextMatch): boolean =>
  found(
    folded(value, match.collation),
    folded(match.value, match.collation),
    match.matchType
  ) !== match.negate;

const combine = (test: FilterTest, results: readonly boolean[]): boolean =>
  test === "allof" ? results.every(Boolean) : results.some(Boolean);

const paramMatches = (line: VcardLine, filter: ParamFilter): boolean => {
  const values = line.params.get(filter.name);
  if (filter.isNotDefined) {
    return values === undefined;
  }
  if (values === undefined) {
    return false;
  }
  const { textMatch } = filter;
  return textMatch === null || values.some((v) => textMatches(v, textMatch));
};

const propMatches = (lines: readonly VcardLine[], filter: CardPropFilter) => {
  const named = lines.filter((line) => line.name === filter.name);
  if (filter.isNotDefined) {
    return named.length === 0;
  }
  if (filter.textMatches.length === 0 && filter.paramFilters.length === 0) {
    return named.length > 0;
  }
  return named.some((line) =>
    combine(filter.test, [
      ...filter.textMatches.map((m) => textMatches(line.value, m)),
      ...filter.paramFilters.map((p) => paramMatches(line, p)),
    ])
  );
};

/** Whether the vCard `text` passes the filter; a filter with no prop-filter passes every card. */
export const matchesFilter = (
  text: string,
  test: FilterTest,
  filters: readonly CardPropFilter[]
): boolean => {
  if (filters.length === 0) {
    return true;
  }
  const lines = linesOf(text);
  return combine(
    test,
    filters.map((f) => propMatches(lines, f))
  );
};

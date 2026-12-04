// ContactCard/query's filters and sorts (RFC 9610 §3.3) as SQL over the cards' derived columns,
// with the conditions on one field checked against the Card itself (ADR 0025 D5: no FTS, a scan
// bounded by the card limit).
import type { Db, SqlValue } from "@cubby/sql";

import { parseId } from "../core/object-ids";
import { cardFields, foldWords, searchFormOf } from "./jscontact";
import type { Card, CardField } from "./jscontact";

/** The conditions that read one field of the Card (RFC 9610 §3.3.1). */
export const CARD_FIELD_CONDITIONS = [
  "name",
  "name/given",
  "name/surname",
  "name/surname2",
  "nickname",
  "organization",
  "email",
  "phone",
  "onlineService",
  "address",
  "note",
] as const satisfies readonly CardField[];

/** A FilterCondition; dates are milliseconds. */
export type CardCondition = {
  inAddressBook?: string;
  uid?: string;
  hasMember?: string;
  kind?: string;
  createdBefore?: number;
  createdAfter?: number;
  updatedBefore?: number;
  updatedAfter?: number;
  text?: string;
} & Partial<Record<CardField, string>>;

export type CardFilter =
  | CardCondition
  | { operator: "AND" | "OR" | "NOT"; conditions: CardFilter[] };

/** The sorts RFC 9610 §3.3.2 names: `created` and `updated` MUST, the name parts SHOULD. */
export const CARD_SORTS = {
  created: "c.created",
  "name/given": "c.givenKey",
  "name/surname": "c.surnameKey",
  "name/surname2": "c.surname2Key",
  updated: "c.updated",
} as const;

export interface CardSort {
  property: keyof typeof CARD_SORTS;
  isAscending: boolean;
}

/**
 * The patterns a text value must all contain in a search form (`searchFormOf`): each
 * whitespace-separated token outside quotes is a prefix (` <words>`), and text in matched single or
 * double quotes is a phrase of whole words (` <words> `); a backslash escapes a quote or itself
 * inside one (RFC 9610 §3.3.1). A token with no letters or digits asks for nothing.
 */
export const textPatterns = (text: string): string[] => {
  const out: string[] = [];
  const add = (value: string, phrase: boolean) => {
    const words = foldWords(value);
    if (words.length > 0) {
      out.push(` ${words.join(" ")}${phrase ? " " : ""}`);
    }
  };
  let rest = text;
  for (;;) {
    const quote =
      /(?:^|\s)(?<mark>["'])(?<phrase>(?:\\.|(?!\k<mark>)[^\\])*)\k<mark>(?=\s|$)/u.exec(
        rest
      );
    if (!quote) {
      break;
    }
    for (const token of rest.slice(0, quote.index).split(/\s+/u)) {
      add(token, false);
    }
    add(
      (quote.groups?.phrase ?? "").replaceAll(
        /\\(?<escaped>.)/gu,
        "$<escaped>"
      ),
      true
    );
    rest = rest.slice(quote.index + quote[0].length);
  }
  for (const token of rest.split(/\s+/u)) {
    add(token, false);
  }
  return out;
};

interface Compiled {
  sql: string;
  params: SqlValue[];
  /** False when the SQL is only a necessary condition and the Card must be checked too. */
  exact: boolean;
}

const all = (patterns: readonly string[]): Compiled => ({
  exact: true,
  params: [...patterns],
  sql:
    patterns.length === 0
      ? "1"
      : patterns.map(() => "instr(c.searchText, ?) > 0").join(" AND "),
});

/** An empty AND is true, an empty OR false. */
const EMPTY = { AND: "1", OR: "0" } as const;

const and = (parts: readonly Compiled[], glue: "AND" | "OR"): Compiled => ({
  exact: parts.every((part) => part.exact),
  params: parts.flatMap((part) => part.params),
  sql:
    parts.length === 0
      ? EMPTY[glue]
      : parts.map((p) => `(${p.sql})`).join(` ${glue} `),
});

const fieldsOf = (condition: CardCondition): CardField[] =>
  CARD_FIELD_CONDITIONS.filter((field) => condition[field] !== undefined);

/** The exact SQL of each condition property, and how its value binds. */
const EXACT: [
  keyof CardCondition,
  string,
  (value: string | number) => SqlValue,
][] = [
  [
    "inAddressBook",
    "EXISTS (SELECT 1 FROM card_books b WHERE b.cardId = c.id AND b.bookId = ?)",
    (value) => parseId(String(value)) ?? 0,
  ],
  ["uid", "c.uid = ?", (value) => value],
  ["kind", "c.kind = ?", (value) => value],
  [
    "hasMember",
    "EXISTS (SELECT 1 FROM json_each(c.cardJson, '$.members') m WHERE m.key = ?)",
    (value) => value,
  ],
  ["createdBefore", "c.created < ?", (value) => value],
  ["createdAfter", "c.created >= ?", (value) => value],
  ["updatedBefore", "c.updated < ?", (value) => value],
  ["updatedAfter", "c.updated >= ?", (value) => value],
];

/** One condition's SQL: every property but the field ones is exact. */
const compileCondition = (condition: CardCondition): Compiled => {
  const parts: Compiled[] = EXACT.flatMap(([key, sql, bind]) => {
    const value = condition[key];
    return value === undefined
      ? []
      : [{ exact: true, params: [bind(value)], sql }];
  });
  if (condition.text !== undefined) {
    parts.push(all(textPatterns(condition.text)));
  }
  // A field's words are among the card's, so its patterns in the search text are necessary.
  for (const field of fieldsOf(condition)) {
    parts.push({ ...all(textPatterns(condition[field] ?? "")), exact: false });
  }
  return and(parts, "AND");
};

/** The filter's SQL; under NOT, a part that is not exact can say nothing, so it reads as true. */
const compile = (filter: CardFilter): Compiled => {
  if (!("operator" in filter)) {
    return compileCondition(filter);
  }
  const parts = filter.conditions.map(compile);
  if (filter.operator !== "NOT") {
    return and(parts, filter.operator);
  }
  const either = and(parts, "OR");
  return either.exact
    ? { ...either, sql: `NOT (${either.sql})` }
    : { exact: false, params: [], sql: "1" };
};

/** Whether the Card's fields hold every pattern of each field condition. */
const fieldsMatch = (condition: CardCondition, card: Card): boolean => {
  const fields = fieldsOf(condition);
  if (fields.length === 0) {
    return true;
  }
  const values = cardFields(card);
  return fields.every((field) => {
    const form = searchFormOf(values[field]);
    return textPatterns(condition[field] ?? "").every((p) => form.includes(p));
  });
};

/**
 * The filter evaluated for one row: the exact SQL of each condition is a column of the row
 * (`l<n>`, numbered as `leaves` walks the tree), and the field conditions read the Card.
 */
const evaluate = (
  filter: CardFilter,
  row: Record<string, SqlValue>,
  card: () => Card,
  next: { leaf: number }
): boolean => {
  if (!("operator" in filter)) {
    const index = next.leaf;
    next.leaf += 1;
    return row[`l${index}`] === 1 && fieldsMatch(filter, card());
  }
  const results = filter.conditions.map((c) => evaluate(c, row, card, next));
  if (filter.operator === "AND") {
    return results.every(Boolean);
  }
  return filter.operator === "OR"
    ? results.some(Boolean)
    : !results.some(Boolean);
};

/** Each condition of the tree, in the order `evaluate` meets them. */
const leaves = (filter: CardFilter): CardCondition[] =>
  "operator" in filter ? filter.conditions.flatMap(leaves) : [filter];

/** How many parameters the query binds, which Durable Object SQLite caps at 100. */
export const cardQueryParams = (filter: CardFilter | null): number => {
  if (filter === null) {
    return 0;
  }
  const compiled = compile(filter);
  return compiled.exact
    ? compiled.params.length
    : compiled.params.length +
        leaves(filter).reduce(
          (n, leaf) => n + compileCondition(leaf).params.length,
          0
        );
};

/** The sorts whose column is never null, so their index orders the result with no sort step. */
const NOT_NULL: ReadonlySet<CardSort["property"]> = new Set([
  "created",
  "updated",
]);

/** The conditions a range search of `cards_created` or `cards_updated` serves. */
const RANGES = [
  "createdBefore",
  "createdAfter",
  "updatedBefore",
  "updatedAfter",
] as const;

/**
 * With no ANALYZE statistics SQLite takes a name sort's index (v24) over a range on `created` or
 * `updated`, however few cards the range holds, so with such a filter the name key is written
 * `+c.x`, which no index matches, and the range search and a sort stay. Measured in workerd at 25k
 * cards, 2026-10-22: `updatedAfter` matching 11 cards with a surname sort read 25,000 rows through
 * cards_surname, and 22 by the range search.
 */
const orderBy = (sort: readonly CardSort[], filter: CardFilter | null) => {
  const ranged =
    filter !== null &&
    leaves(filter).some((leaf) =>
      RANGES.some((key) => leaf[key] !== undefined)
    );
  return [
    ...sort.map(({ property, isAscending }) => {
      const column = CARD_SORTS[property];
      const direction = isAscending ? "ASC" : "DESC";
      if (NOT_NULL.has(property)) {
        return `${column} ${direction}`;
      }
      // Cards without the name part go last either way.
      const key = ranged ? `+${column}` : column;
      return `${key} IS NULL, ${key} ${direction}`;
    }),
    "c.id",
  ].join(", ");
};

/**
 * The condition that keeps a sharee to the cards of the books they may read (ADR 0031), as SQL and
 * its parameters: true for every other caller (`within` null).
 */
const withinBooks = (
  within: readonly number[] | null
): { sql: string; params: string[] } =>
  within === null
    ? { params: [], sql: "" }
    : {
        // One parameter whatever the number of books, beside a filter's 90.
        params: [JSON.stringify(within)],
        sql: " AND EXISTS (SELECT 1 FROM card_books v WHERE v.cardId = c.id AND v.bookId IN (SELECT value FROM json_each(?)))",
      };

/**
 * The ids of the cards that match, in order, stepped as the caller reads them. With no field
 * condition the SQL alone decides; otherwise it narrows the candidates and each one's Card is read.
 * `within` keeps a sharee to the cards of the books they may read; null for any other caller.
 * @yields {string} each matching card's id
 */
export const cardQueryIds = function* cardQueryIds(
  db: Db,
  filter: CardFilter | null,
  sort: readonly CardSort[],
  within: readonly number[] | null = null
): Generator<string> {
  const order = orderBy(sort, filter);
  const compiled = filter === null ? null : compile(filter);
  const books = withinBooks(within);
  if (filter === null || compiled === null || compiled.exact) {
    for (const row of db.iterate<{ id: number }>(
      `SELECT c.id FROM cards c WHERE ${compiled?.sql ?? "1"}${books.sql} ORDER BY ${order}`,
      ...(compiled?.params ?? []),
      ...books.params
    )) {
      yield String(row.id);
    }
    return;
  }
  const conditions = leaves(filter).map(compileCondition);
  const columns = conditions.map((c, i) => `(${c.sql}) AS l${i}`).join(", ");
  for (const row of db.iterate<
    Record<string, SqlValue> & { id: number; cardJson: string }
  >(
    `SELECT c.id, c.cardJson, ${columns} FROM cards c WHERE ${compiled.sql}${books.sql} ORDER BY ${order}`,
    ...conditions.flatMap((c) => c.params),
    ...compiled.params,
    ...books.params
  )) {
    let parsed: Card | null = null;
    const card = () => {
      parsed ??= JSON.parse(row.cardJson) as Card;
      return parsed;
    };
    if (evaluate(filter, row, card, { leaf: 0 })) {
      yield String(row.id);
    }
  }
};

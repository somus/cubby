// vCard 3.0 or 4.0 to a JSContact Card (RFC 9555 §2), Apple's item groups and group cards included.
import { Result } from "@cubby/result";

import {
  AB_ADR,
  AB_KIND,
  AB_LABEL,
  AB_MEMBER,
  AB_RELATED,
  AB_SHOW_AS,
  RELATIONS,
  labelOf,
} from "./apple";
import { MAPPINGS, componentsOf, dateOf, setPresent } from "./mappings";
import type { Mapping } from "./mappings";
import {
  ID,
  VCardError,
  checkKeys,
  fieldsOf,
  first,
  isObject,
  parseLine,
  put,
  splitEscaped,
  unescapeText,
  unfold,
} from "./syntax";
import type { Card, Entry, Prop } from "./syntax";

/** The most content lines of one vCard; the server keeps at most 2,000 keys in a Card. */
const MAX_LINES = 2000;

/** NameComponent kinds by N field (RFC 6350 §6.2.2, RFC 9554's two added fields). */
export const N_FIELDS = [
  "surname",
  "given",
  "given2",
  "title",
  "credential",
  "surname2",
  "generation",
] as const;
/** The order N's fields become components in. */
const N_ORDER = [
  "title",
  "given",
  "given2",
  "surname",
  "surname2",
  "generation",
  "credential",
] as const;

/** The item-group properties that belong to another property of their group. */
const COMPANIONS = new Set([AB_LABEL, AB_ADR]);

const pointerSegments = (pointer: string): string[] =>
  pointer
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));

/** Applies a JSPROP: its JSON value at its JSPTR, a path from the Card (RFC 9555 §3.3.1). */
const applyJsprop = (card: Card, prop: Prop) => {
  const pointer = first(prop, "jsptr")?.replace(/^\//u, "");
  if (!pointer) {
    throw new VCardError("JSPROP lacks a JSPTR");
  }
  let value: unknown;
  try {
    value = JSON.parse(unescapeText(prop.value));
  } catch {
    throw new VCardError(`JSPROP ${pointer} is not JSON`);
  }
  checkKeys(value);
  const path = pointerSegments(pointer);
  let target: unknown = card;
  for (const [index, segment] of path.entries()) {
    const fits =
      isObject(target) || (Array.isArray(target) && /^\d+$/u.test(segment));
    if (!fits) {
      throw new VCardError(`JSPROP ${pointer} does not fit the Card`);
    }
    const parent = target as Entry;
    if (index === path.length - 1) {
      put(parent, segment, value);
      return;
    }
    if (!Object.hasOwn(parent, segment)) {
      put(parent, segment, {});
    }
    target = parent[segment];
  }
};

/** A property the subset does not read, in jCard form: VALUE as its type, the group as a parameter. */
const jcardOf = (prop: Prop): unknown[] => {
  const params: Entry = {};
  if (prop.group !== undefined) {
    params.group = prop.group;
  }
  for (const [key, values] of prop.params) {
    if (key !== "value") {
      put(params, key, values.length === 1 ? values[0] : values);
    }
  }
  const type = first(prop, "value")?.toLowerCase() ?? "unknown";
  return [
    prop.name.toLowerCase(),
    params,
    type,
    type === "text" ? unescapeText(prop.value) : prop.value,
  ];
};

const nextId = (taken: Entry, prefix: string): string => {
  let count = 1;
  while (Object.hasOwn(taken, `${prefix}${count}`)) {
    count += 1;
  }
  return `${prefix}${count}`;
};

/** What `build` gathers while it reads a vCard's lines. */
interface Reading {
  version: string;
  card: Card;
  name: Entry;
  keywords: Entry;
  members: Entry;
  relatedTo: Entry;
  /** Properties for vCardProps, in order; a companion another property took is left out at the end. */
  passthrough: Prop[];
  jsprops: Prop[];
  /** Each item group's first X-ABLabel and X-ABADR, by lower-case group and name. */
  companions: Map<string, Prop>;
  /** The companions a property of their group took. */
  taken: Set<Prop>;
}

const companionKey = (group: string, name: string): string =>
  `${group.toLowerCase()}\n${name}`;

const companionOf = (
  reading: Reading,
  prop: Prop,
  name: string
): Prop | undefined =>
  prop.group === undefined
    ? undefined
    : reading.companions.get(companionKey(prop.group, name));

/** A single entry's PROP-ID when it is an Id the map does not have yet; else a made one. */
const idFor = (
  map: Entry,
  propId: string | undefined,
  single: boolean,
  prefix: string
): string =>
  single &&
  propId !== undefined &&
  ID.test(propId) &&
  !Object.hasOwn(map, propId)
    ? propId
    : nextId(map, prefix);

/** Gives each entry without a label its group's X-ABLabel, and takes the companions the entries use. */
const takeCompanions = (
  reading: Reading,
  prop: Prop,
  mapping: Mapping,
  entries: Entry[]
) => {
  const label = companionOf(reading, prop, AB_LABEL);
  if (label && mapping.groupLabel === "read") {
    reading.taken.add(label);
  }
  if (label && mapping.groupLabel === "label") {
    for (const entry of entries.filter((each) => each.label === undefined)) {
      entry.label = labelOf(unescapeText(label.value));
      reading.taken.add(label);
    }
  }
  const country = prop.name === "ADR" && companionOf(reading, prop, AB_ADR);
  if (country && entries[0]) {
    entries[0].countryCode = country.value;
    reading.taken.add(country);
  }
};

/** Reads a property MAPPINGS puts into one of the Card's Id maps; false when it maps none. */
const readMapped = (reading: Reading, prop: Prop): boolean => {
  const mapping = Object.hasOwn(MAPPINGS, prop.name)
    ? (MAPPINGS[prop.name] as Mapping)
    : undefined;
  const label = companionOf(reading, prop, AB_LABEL);
  const entries = mapping?.read(prop, {
    label: label && unescapeText(label.value),
    version: reading.version,
  });
  if (!(mapping && entries)) {
    return false;
  }
  takeCompanions(reading, prop, mapping, entries);
  const map = (reading.card[mapping.map] ?? {}) as Entry;
  reading.card[mapping.map] = map;
  const propId = first(prop, "prop-id");
  for (const entry of entries) {
    put(map, idFor(map, propId, entries.length === 1, mapping.prefix), entry);
  }
  return true;
};

/** A single-valued property: the first sets `key` of `target`, a later one goes to vCardProps. */
const readOnce = (
  reading: Reading,
  prop: Prop,
  target: Entry,
  key: string,
  value: () => unknown
) => {
  if (target[key] === undefined) {
    target[key] = value();
  } else {
    reading.passthrough.push(prop);
  }
};

const ignore = () => {
  /* BEGIN, END and VERSION frame the vCard; the Card has its own version. */
};

const readKind = (reading: Reading, prop: Prop) =>
  readOnce(reading, prop, reading.card, "kind", () => prop.value.toLowerCase());

const readMember = (reading: Reading, prop: Prop) =>
  put(reading.members, prop.value, true);

/** The readers of the subset's properties that fill no Id map; any other goes to vCardProps. */
const READERS: Record<string, (reading: Reading, prop: Prop) => void> = {
  [AB_KIND]: readKind,
  [AB_MEMBER]: readMember,
  // A related name whose label is one of Apple's relations; any other stays in vCardProps.
  [AB_RELATED]: (reading, prop) => {
    const label = companionOf(reading, prop, AB_LABEL);
    const relation = label && RELATIONS.get(unescapeText(label.value));
    const name = unescapeText(prop.value);
    if (
      label &&
      relation &&
      name !== "" &&
      !Object.hasOwn(reading.relatedTo, name)
    ) {
      put(reading.relatedTo, name, { relation: { [relation]: true } });
      reading.taken.add(label);
    } else {
      reading.passthrough.push(prop);
    }
  },
  [AB_SHOW_AS]: (reading, prop) => {
    if (
      prop.value.toUpperCase() === "COMPANY" &&
      reading.card.kind === undefined
    ) {
      reading.card.kind = "org";
    } else {
      reading.passthrough.push(prop);
    }
  },
  BEGIN: ignore,
  CATEGORIES: (reading, prop) => {
    for (const keyword of splitEscaped(prop.value, ",").map(unescapeText)) {
      if (keyword !== "") {
        put(reading.keywords, keyword, true);
      }
    }
  },
  END: ignore,
  FN: (reading, prop) =>
    readOnce(reading, prop, reading.name, "full", () =>
      unescapeText(prop.value)
    ),
  JSPROP: (reading, prop) => {
    reading.jsprops.push(prop);
  },
  KIND: readKind,
  MEMBER: readMember,
  N: (reading, prop) =>
    readOnce(reading, prop, reading.name, "components", () =>
      componentsOf(fieldsOf(prop.value), N_FIELDS, N_ORDER)
    ),
  REV: (reading, prop) => {
    const date = dateOf(prop.value);
    if (date?.["@type"] === "Timestamp" && reading.card.updated === undefined) {
      reading.card.updated = date.utc;
    } else {
      reading.passthrough.push(prop);
    }
  },
  UID: (reading, prop) =>
    readOnce(reading, prop, reading.card, "uid", () => prop.value),
  VERSION: ignore,
};

const readProp = (reading: Reading, prop: Prop) => {
  if (Object.hasOwn(READERS, prop.name)) {
    READERS[prop.name]?.(reading, prop);
  } else if (!readMapped(reading, prop)) {
    reading.passthrough.push(prop);
  }
};

/** One unfolded line's property, or null for a DERIVED one, which is left out. */
const propOf = (line: string): Prop | null => {
  const prop = parseLine(line);
  if (prop === null) {
    throw new VCardError(
      `${JSON.stringify(line.slice(0, 40))} is not a vCard line`
    );
  }
  return first(prop, "derived")?.toLowerCase() === "true" ? null : prop;
};

/** The Card of what was read: the name, sets and vCardProps that hold anything, then the JSPROPs. */
const cardFrom = (reading: Reading): Card => {
  const { card, name, keywords, members, relatedTo } = reading;
  if (Array.isArray(name.components) && name.components.length === 0) {
    delete name.components;
  }
  setPresent(card, "name", name);
  setPresent(card, "keywords", keywords);
  setPresent(card, "members", members);
  setPresent(card, "relatedTo", relatedTo);
  const vCardProps = reading.passthrough
    .filter((prop) => !reading.taken.has(prop))
    .map(jcardOf);
  if (vCardProps.length > 0) {
    card.vCardProps = vCardProps;
  }
  for (const prop of reading.jsprops) {
    applyJsprop(card, prop);
  }
  return card;
};

/**
 * The Card of one vCard's unfolded lines; a VCardError names what refuses it. The VERSION and each
 * item group's companions are read first, so a property reads them wherever they stand.
 */
export const build = (contentLines: readonly string[]): Card => {
  const props = contentLines.flatMap((line) => propOf(line) ?? []);
  const reading: Reading = {
    card: { "@type": "Card", version: "1.0" },
    companions: new Map(),
    jsprops: [],
    keywords: {},
    members: {},
    name: {},
    passthrough: [],
    relatedTo: {},
    taken: new Set(),
    version: props.find((prop) => prop.name === "VERSION")?.value.trim() ?? "",
  };
  for (const prop of props) {
    const key =
      prop.group !== undefined && COMPANIONS.has(prop.name)
        ? companionKey(prop.group, prop.name)
        : undefined;
    if (key !== undefined && !reading.companions.has(key)) {
      reading.companions.set(key, prop);
    }
  }
  for (const prop of props) {
    readProp(reading, prop);
  }
  return cardFrom(reading);
};

/**
 * The Card of one vCard's text (3.0 or 4.0, folded or not), or why it is refused: a line that is
 * no content line, a JSPROP that is no JSON or does not fit, or a key that would reach a prototype.
 */
export const cardOf = (text: string): Result<Card, string> => {
  const contentLines = unfold(text);
  if (contentLines.length > MAX_LINES) {
    return Result.err(`a vCard has at most ${MAX_LINES} lines`);
  }
  try {
    return Result.ok(build(contentLines));
  } catch (error) {
    if (error instanceof VCardError) {
      return Result.err(error.message);
    }
    throw error;
  }
};

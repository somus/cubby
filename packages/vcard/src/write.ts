// A JSContact Card to vCard 4.0 (RFC 6350) or 3.0 (RFC 2426, as Apple's Contacts reads it). What the
// version cannot carry goes out as JSPROP (RFC 9555 §3.3.1), so reading the vCard gives the Card again.
import {
  AB_DATE,
  AB_KIND,
  AB_LABEL,
  AB_LABEL_SPELLED,
  AB_MEMBER,
  AB_RELATED,
  AB_SHOW_AS,
  ANNIVERSARY_LABEL,
  RELATIONS,
} from "./apple";
import { MAPPED, MAPPINGS, fieldsFrom, hasValues, utcValue } from "./mappings";
import type { Line } from "./mappings";
import { N_FIELDS, build } from "./read";
import {
  ID,
  NAME,
  VCardError,
  contentLine,
  escapeText,
  fold,
  isObject,
  jsonEqual,
  raw,
  str,
  structured,
  trueKeys,
  validGroup,
} from "./syntax";
import type { Card, Entry, Param, VCardVersion } from "./syntax";

/** The order the maps' lines are written in. */
const MAP_ORDER = [
  "nicknames",
  "emails",
  "phones",
  "addresses",
  "organizations",
  "titles",
  "anniversaries",
  "notes",
  "media",
  "links",
  "onlineServices",
];
/** The properties written from the Card itself; a vCardProps entry with one of these names is not written. */
const SUBSET = new Set([
  ...MAPPED,
  AB_KIND,
  AB_MEMBER,
  AB_SHOW_AS,
  "BEGIN",
  "CATEGORIES",
  "END",
  "FN",
  "JSPROP",
  "KIND",
  "MEMBER",
  "N",
  "REV",
  "UID",
  "VERSION",
]);
/** JSContact relations by Apple's X-ABRELATEDNAMES label. */
const RELATION_LABELS = new Map(
  [...RELATIONS].map(([label, relation]) => [relation, label])
);

const plain = (name: string, value: string, params: Param[] = []): Line => ({
  name,
  params,
  value,
});

interface JcardProp {
  name: string;
  params: Entry;
  type: string;
  values: unknown[];
}

/** A vCardProps entry when it is a jCard property this can write: a vCard name outside the subset. */
const jcardProp = (entry: unknown): JcardProp | null => {
  if (!Array.isArray(entry) || entry.length < 4) {
    return null;
  }
  const [name, params, type, ...values] = entry as unknown[];
  const usable =
    str(name) &&
    NAME.test(name) &&
    !SUBSET.has(name.toUpperCase()) &&
    isObject(params) &&
    str(type);
  return usable ? { name, params, type, values } : null;
};

/** A parameter's values when it has a vCard name and String values. */
const paramList = (key: string, value: unknown): string[] | null => {
  const list = str(value) ? [value] : value;
  return NAME.test(key) && Array.isArray(list) && list.every(str) ? list : null;
};

/** A jCard property's parameters as vCard ones, its group aside; null when one cannot be written. */
const jcardParams = (
  params: Entry
): { rendered: Param[]; group: string | undefined } | null => {
  const rendered: Param[] = [];
  let group: string | undefined;
  for (const [key, value] of Object.entries(params)) {
    const list = paramList(key, value);
    if (list === null) {
      return null;
    }
    if (key === "group") {
      [group] = list;
    } else {
      rendered.push([key.toUpperCase(), list]);
    }
  }
  return validGroup(group) ? { group, rendered } : null;
};

/** A jCard value: text escaped, anything else as it is; a structured value's fields and components joined. */
const jcardValue = (type: string, values: readonly unknown[]): string => {
  const text = (value: unknown) =>
    type === "text" ? escapeText(String(value)) : raw(String(value));
  const field = (value: unknown) =>
    Array.isArray(value) ? value.map(text).join(",") : text(value);
  return values
    .map((value) =>
      Array.isArray(value) ? value.map(field).join(";") : text(value)
    )
    .join(",");
};

/** The X-ABLabel value of each vCardProps item group, by lower-case group. */
const groupLabels = (entries: readonly unknown[]): Map<string, string> => {
  const labels = new Map<string, string>();
  for (const entry of entries) {
    const prop = jcardProp(entry);
    const group = prop?.params.group;
    if (prop?.name.toUpperCase() === AB_LABEL && str(group)) {
      labels.set(group.toLowerCase(), String(prop.values[0]));
    }
  }
  return labels;
};

/** Whether a vCardProps item would read back as a Card property: an anniversary or a relation by its label. */
const wouldMap = (name: string, label: string | undefined): boolean =>
  (name === AB_DATE && label === ANNIVERSARY_LABEL) ||
  (name === AB_RELATED && label !== undefined && RELATIONS.has(label));

/**
 * A vCardProps entry as a line, or null when it is no jCard property this can write, or one that
 * would read back as a Card property (then the JSPROP for vCardProps keeps it). Both versions write
 * it as it came: vCard 3.0's grammar takes any property, parameter and VALUE name.
 */
const vcardPropLine = (
  entry: unknown,
  labels: ReadonlyMap<string, string>
): Line | null => {
  const prop = jcardProp(entry);
  const params = prop ? jcardParams(prop.params) : null;
  if (!(prop && params)) {
    return null;
  }
  const label =
    params.group === undefined
      ? undefined
      : labels.get(params.group.toLowerCase());
  if (wouldMap(prop.name.toUpperCase(), label)) {
    return null;
  }
  if (prop.type !== "unknown" && NAME.test(prop.type)) {
    params.rendered.push(["VALUE", prop.type]);
  }
  return {
    group: params.group,
    name: prop.name.toUpperCase(),
    params: params.rendered,
    value: jcardValue(prop.type, prop.values),
  };
};

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

/** FN and N: in 4.0 N when the name has components it takes, in 3.0 always, with its five fields. */
const nameLines = (card: Card, version: VCardVersion): Line[] => {
  const name = isObject(card.name) ? card.name : {};
  // Both versions require an FN; one made from the components is marked so an import ignores it.
  const derived = listOf(name.components)
    .flatMap((component) =>
      isObject(component) &&
      component.kind !== "separator" &&
      str(component.value)
        ? [component.value]
        : []
    )
    .join(" ");
  const out = [
    str(name.full)
      ? plain("FN", escapeText(name.full))
      : plain("FN", escapeText(derived), [["DERIVED", "TRUE"]]),
  ];
  const nFields = fieldsFrom(name.components, N_FIELDS);
  if (version === "3.0") {
    out.push(plain("N", structured(nFields.slice(0, 5))));
  } else if (hasValues(nFields)) {
    // vCard 4.0 has five fields; RFC 9554's two more only when they hold something.
    const used = hasValues(nFields.slice(5)) ? 7 : 5;
    out.push(plain("N", structured(nFields.slice(0, used))));
  }
  return out;
};

/** The line of one Id map entry: the first of its map's mappings that can write it in the version. */
const entryLine = (
  map: string,
  id: string,
  entry: unknown,
  version: VCardVersion
): Line[] => {
  if (!(isObject(entry) && ID.test(id))) {
    return [];
  }
  const line = Object.values(MAPPINGS)
    .filter((mapping) => mapping.map === map)
    .map((mapping) => mapping.write(entry, id, version))
    .find((written) => written !== null);
  return line ? [line] : [];
};

const mapLines = (card: Card, version: VCardVersion): Line[] =>
  MAP_ORDER.flatMap((map) => {
    const entries = card[map];
    return isObject(entries)
      ? Object.entries(entries).flatMap(([id, entry]) =>
          entryLine(map, id, entry, version)
        )
      : [];
  });

/** KIND; in 3.0, an organization is Apple's X-ABShowAs:COMPANY and any other kind X-ADDRESSBOOKSERVER-KIND. */
const kindLine = (kind: string, version: VCardVersion): Line => {
  if (version === "4.0") {
    return plain("KIND", raw(kind));
  }
  return kind === "org"
    ? plain("X-ABShowAs", "COMPANY")
    : plain(AB_KIND, raw(kind));
};

/** UID, the kind and REV for `updated`. */
const identityLines = (card: Card, version: VCardVersion): Line[] => {
  const rev = utcValue(card.updated, version);
  return [
    ...(str(card.uid) ? [plain("UID", raw(card.uid))] : []),
    ...(str(card.kind) ? [kindLine(card.kind, version)] : []),
    ...(str(card.updated) && rev !== null ? [plain("REV", rev)] : []),
  ];
};

/**
 * The keys of a set or map that read back as themselves: an empty one is not read, and a line break
 * would come back changed, so a JSPROP keeps those instead.
 */
const writableKeys = (keys: readonly string[]): string[] =>
  keys.filter((key) => key !== "" && !/[\r\n]/u.test(key));

/** MEMBER (Apple's X-ADDRESSBOOKSERVER-MEMBER in 3.0) per member and one CATEGORIES for the keywords. */
const setLines = (card: Card, version: VCardVersion): Line[] => {
  const keywords = writableKeys(trueKeys(card.keywords));
  return [
    ...writableKeys(trueKeys(card.members)).map((member) =>
      plain(version === "3.0" ? AB_MEMBER : "MEMBER", raw(member))
    ),
    ...(keywords.length > 0
      ? [plain("CATEGORIES", keywords.map(escapeText).join(","))]
      : []),
  ];
};

/** In 3.0, Apple's X-ABRELATEDNAMES for a relation of one kind its labels name. */
const relatedLines = (card: Card, version: VCardVersion): Line[] => {
  if (version !== "3.0" || !isObject(card.relatedTo)) {
    return [];
  }
  const related = card.relatedTo;
  return writableKeys(Object.keys(related)).flatMap((name) => {
    const relation = related[name];
    const kinds = isObject(relation) ? trueKeys(relation.relation) : [];
    const label =
      kinds.length === 1 ? RELATION_LABELS.get(kinds[0] as string) : undefined;
    return label === undefined
      ? []
      : [
          {
            companions: [[AB_LABEL_SPELLED, label] as const],
            name: AB_RELATED,
            params: [],
            value: escapeText(name),
          },
        ];
  });
};

/** The lines of the Card's subset properties and vCardProps, JSPROP aside. */
const subsetLines = (card: Card, version: VCardVersion): Line[] => {
  const vCardProps = listOf(card.vCardProps);
  const labels = groupLabels(vCardProps);
  return [
    ...identityLines(card, version),
    ...nameLines(card, version),
    ...mapLines(card, version),
    ...setLines(card, version),
    ...relatedLines(card, version),
    ...vCardProps.flatMap((entry) => vcardPropLine(entry, labels) ?? []),
  ];
};

/** The content lines: a line with companions gets an `itemN` group no vCardProps line uses. */
const render = (lines: readonly Line[]): string[] => {
  const used = new Set(
    lines.flatMap((line) =>
      line.group === undefined ? [] : [line.group.toLowerCase()]
    )
  );
  let next = 0;
  const freeGroup = (): string => {
    do {
      next += 1;
    } while (used.has(`item${next}`));
    return `item${next}`;
  };
  return lines.flatMap((line) => {
    const companions = line.companions ?? [];
    if (companions.length === 0) {
      return [contentLine(line.name, line.params, line.value, line.group)];
    }
    const group = freeGroup();
    return [
      contentLine(line.name, line.params, line.value, group),
      ...companions.map(([name, value]) => contentLine(name, [], value, group)),
    ];
  });
};

const pointerOf = (path: readonly string[]): string =>
  path
    .map((segment) => segment.replaceAll("~", "~0").replaceAll("/", "~1"))
    .join("/");

const jspropLine = (path: readonly string[], value: unknown): string =>
  contentLine(
    "JSPROP",
    [["JSPTR", pointerOf(path)]],
    escapeText(JSON.stringify(value))
  );

/** Whether a JSPTR can name each of an object's keys: RFC 6868 has no escape for a CR. */
const pointable = (value: Entry): boolean =>
  !Object.keys(value).some((key) => key.includes("\r"));

/** A nested `@type` the read-back leaves out is implied by its place. */
const implied = (path: readonly string[], key: string, theirs: unknown) =>
  key === "@type" && path.length > 0 && theirs === undefined;

/**
 * JSPROP lines for what of `original` the read-back lacks or holds otherwise, as deep as both are
 * objects and a JSPTR can name the keys.
 */
const residue = (
  path: string[],
  original: unknown,
  back: unknown,
  out: string[]
) => {
  if (jsonEqual(original, back)) {
    return;
  }
  if (!(isObject(original) && isObject(back) && pointable(original))) {
    out.push(jspropLine(path, original));
    return;
  }
  for (const [key, value] of Object.entries(original)) {
    const theirs = Object.hasOwn(back, key) ? back[key] : undefined;
    if (!implied(path, key, theirs)) {
      residue([...path, key], value, theirs, out);
    }
  }
};

/** The Card of a vCard's lines; empty when they cannot be read. */
const readBack = (head: readonly string[], body: readonly string[]): Card => {
  try {
    return build([...head, ...body]);
  } catch (error) {
    if (!(error instanceof VCardError)) {
      throw error;
    }
    return {};
  }
};

/**
 * One vCard of the given version for the Card, folded at 75 octets, with CRLF line breaks. The
 * subset's lines are read back as an import would, and every difference goes out as JSPROP, so
 * reading the vCard gives the Card again.
 */
export const vcardOf = (card: Card, version: VCardVersion): string => {
  const body = render(subsetLines(card, version));
  const head = ["BEGIN:VCARD", `VERSION:${version}`];
  const jsprops: string[] = [];
  residue([], card, readBack(head, body), jsprops);
  return [...head, ...body, ...jsprops, "END:VCARD"].map(fold).join("");
};

/**
 * The Card a client reads from the vCard `vcardOf` writes for `card`, without its JSPROP lines:
 * what it sees as vCard properties, Ids from PROP-ID included. What `card` holds beyond it reached
 * the client only as JSPROP, which a client may drop when it saves the card (ADR 0061).
 */
export const linesCardOf = (card: Card, version: VCardVersion): Card =>
  readBack(
    ["BEGIN:VCARD", `VERSION:${version}`],
    render(subsetLines(card, version))
  );

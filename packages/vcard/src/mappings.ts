// The properties that map to a JSContact Id map (RFC 9555 §2), read from vCard 3.0 or 4.0 and
// written in either. vCard 4.0 is RFC 6350 with RFC 9554's parameters; vCard 3.0 is RFC 2426 as
// Apple's Contacts writes it: TYPE=pref, no PREF, LABEL or MEDIATYPE, labels as item groups.
import {
  AB_ADR,
  AB_DATE,
  AB_LABEL_SPELLED,
  ANNIVERSARY_LABEL,
  abLabel,
} from "./apple";
import {
  escapeText,
  fieldsOf,
  first,
  isObject,
  put,
  raw,
  splitEscaped,
  str,
  structured,
  trueKeys,
  unescapeText,
} from "./syntax";
import type { Entry, Param, Prop, VCardVersion } from "./syntax";

/** A content line to write; `companions` share an item group with it (Apple's X-ABLabel and X-ABADR). */
export interface Line {
  group?: string | undefined;
  name: string;
  params: readonly Param[];
  value: string;
  companions?: readonly (readonly [string, string])[];
}

export interface ReadContext {
  /** The vCard's VERSION. */
  version: string;
  /** The unescaped X-ABLabel of the property's group, when it has one. */
  label: string | undefined;
}

export interface Mapping {
  /** The Card's Id map the property fills. */
  map: string;
  /** The prefix of Ids made for it. */
  prefix: string;
  /** What the X-ABLabel of the property's group becomes: each entry's label, or what `read` makes of it. */
  groupLabel?: "label" | "read";
  /** The entries a property gives, or null when the subset cannot read it (it goes to vCardProps). */
  read: (prop: Prop, context: ReadContext) => Entry[] | null;
  /** The line for an entry, or null when it has no form in that version here (it goes as JSPROP). */
  write: (entry: Entry, id: string, version: VCardVersion) => Line | null;
}

const isV3 = (version: string): boolean =>
  version === "3.0" || version === "2.1";

const line = (
  name: string,
  params: readonly Param[],
  value: string,
  companions: readonly (readonly [string, string])[] = []
): Line => ({ companions, name, params, value });

// ---- Parameters shared by the mapped properties ----

/** TEL types that are Phone features (RFC 9555 §2.3.3, and Apple's MAIN); every other TYPE is a context. */
const PHONE_FEATURES = new Map([
  ["cell", "mobile"],
  ["fax", "fax"],
  ["main", "main-number"],
  ["main-number", "main-number"],
  ["pager", "pager"],
  ["text", "text"],
  ["textphone", "textphone"],
  ["video", "video"],
  ["voice", "voice"],
]);

/** TYPE values that carry no context: vCard 3.0's EMAIL type and an empty value. */
const NO_CONTEXT = new Set(["internet", ""]);

/** The PREF parameter, when it is an integer from 1 to 100. */
const prefOf = (prop: Prop): number | undefined => {
  const pref = Number(first(prop, "pref"));
  return Number.isInteger(pref) && pref >= 1 && pref <= 100 ? pref : undefined;
};

const typeValues = (prop: Prop): string[] =>
  (prop.params.get("type") ?? []).map((value) => value.toLowerCase());

/** TYPE as contexts (`home` is `private`), for a phone also features, and vCard 3.0's TYPE=pref. */
const typesOf = (prop: Prop, phone: boolean) => {
  const contexts: Entry = {};
  const features: Entry = {};
  let pref = false;
  for (const type of typeValues(prop)) {
    const feature = phone ? PHONE_FEATURES.get(type) : undefined;
    if (type === "pref") {
      pref = true;
    } else if (feature !== undefined) {
      features[feature] = true;
    } else if (!NO_CONTEXT.has(type)) {
      put(contexts, type === "home" ? "private" : type, true);
    }
  }
  return { contexts, features, pref };
};

/** Sets `key` of `entry` when `value` is defined, or for an object, when it has a key. */
export const setPresent = (entry: Entry, key: string, value: unknown) => {
  const empty = isObject(value) && Object.keys(value).length === 0;
  if (value !== undefined && !empty) {
    entry[key] = value;
  }
};

/** TYPE as contexts (`home` is `private`) or, for a phone, features; PREF, vCard 3.0's TYPE=pref and LABEL. */
const withParams = (prop: Prop, entry: Entry, phone = false): Entry => {
  const types = typesOf(prop, phone);
  setPresent(entry, "pref", types.pref ? 1 : undefined);
  setPresent(entry, "contexts", types.contexts);
  setPresent(entry, "features", types.features);
  setPresent(entry, "pref", prefOf(prop));
  setPresent(entry, "label", first(prop, "label"));
  return entry;
};

/** The TYPE values of an entry's contexts and features, in vCard 4.0's names or vCard 3.0's. */
const entryTypes = (entry: Entry, version: VCardVersion): string[] => [
  ...trueKeys(entry.contexts).map((context) =>
    context === "private" ? "home" : context
  ),
  ...trueKeys(entry.features).map((feature) => {
    if (feature === "mobile") {
      return "cell";
    }
    return feature === "main-number" && version === "3.0" ? "main" : feature;
  }),
];

interface ParamOptions {
  /** Whether the entry's label is written: LABEL in 4.0, an X-ABLabel in the item group in 3.0. */
  label?: boolean;
  /** TYPE values written first in 3.0, as Apple writes INTERNET on every EMAIL. */
  types3?: readonly string[];
}

/** PROP-ID, TYPE, PREF (TYPE=pref in 3.0) and the label; in 3.0 the label is an X-ABLabel companion. */
const paramsOf = (
  entry: Entry,
  id: string,
  version: VCardVersion,
  { label = true, types3 = [] }: ParamOptions = {}
): { params: Param[]; companions: (readonly [string, string])[] } => {
  const types = entryTypes(entry, version);
  const labelled = label && str(entry.label);
  if (version === "3.0") {
    const all = [...types3, ...types].map((type) => type.toUpperCase());
    if (entry.pref === 1) {
      all.push("pref");
    }
    return {
      companions: labelled
        ? [[AB_LABEL_SPELLED, escapeText(abLabel(entry.label as string))]]
        : [],
      params: [
        ["PROP-ID", id],
        ...(all.length > 0 ? [["TYPE", all] as const] : []),
      ],
    };
  }
  return {
    companions: [],
    params: [
      ["PROP-ID", id],
      ...(types.length > 0 ? [["TYPE", types] as const] : []),
      ...(typeof entry.pref === "number"
        ? [["PREF", String(entry.pref)] as const]
        : []),
      ...(labelled ? [["LABEL", entry.label as string] as const] : []),
    ],
  };
};

const withMediaType = (prop: Prop, entry: Entry): Entry => {
  const mediaType = first(prop, "mediatype");
  return mediaType === undefined ? entry : { ...entry, mediaType };
};

const mediaTypeParam = (entry: Entry): Param[] =>
  typeof entry.mediaType === "string" ? [["MEDIATYPE", entry.mediaType]] : [];

// ---- Dates (RFC 6350 §4.3; RFC 9553 §2.8.1) ----

const DATE_FORMS: readonly [RegExp, readonly string[]][] = [
  [
    /^(?<year>\d{4})-?(?<month>\d{2})-?(?<day>\d{2})$/u,
    ["year", "month", "day"],
  ],
  [/^--(?<month>\d{2})-?(?<day>\d{2})$/u, ["month", "day"]],
  [/^(?<year>\d{4})-(?<month>\d{2})$/u, ["year", "month"]],
  [/^(?<year>\d{4})$/u, ["year"]],
  [/^---(?<day>\d{2})$/u, ["day"]],
];
const TIMESTAMP =
  /^(?<date>\d{4})-?(?<month>\d{2})-?(?<day>\d{2})T(?<hour>\d{2}):?(?<minute>\d{2}):?(?<second>\d{2})Z$/u;

/** A PartialDate or Timestamp, or null for a date this subset does not read (text, a local time). */
export const dateOf = (value: string): Entry | null => {
  const time = TIMESTAMP.exec(value)?.groups;
  if (time) {
    return {
      "@type": "Timestamp",
      utc: `${time.date}-${time.month}-${time.day}T${time.hour}:${time.minute}:${time.second}Z`,
    };
  }
  for (const [form, parts] of DATE_FORMS) {
    const groups = form.exec(value)?.groups;
    if (groups) {
      return Object.fromEntries(
        parts.map((part) => [part, Number(groups[part])])
      );
    }
  }
  return null;
};

/** The year Apple writes for a date without one, naming it in X-APPLE-OMIT-YEAR. */
const OMITTED_YEAR = 1604;

/** A date property's date; Apple's X-APPLE-OMIT-YEAR drops the year it names. */
const propDate = (prop: Prop): Entry | null => {
  const date = dateOf(prop.value);
  const omit = first(prop, "x-apple-omit-year");
  if (date && omit !== undefined && Number(omit) === date.year) {
    delete date.year;
  }
  return date;
};

const UTC_PARTS =
  /^(?<y>\d{4})-(?<m>\d{2})-(?<d>\d{2})T(?<h>\d{2}):(?<i>\d{2}):(?<s>\d{2})/u;

const pad = (value: unknown, length: number): string =>
  String(value).padStart(length, "0");

/** A UTCDateTime as a vCard date-time, basic in 4.0 and extended in 3.0; null when it is none. */
export const utcValue = (
  utc: unknown,
  version: VCardVersion
): string | null => {
  const groups = UTC_PARTS.exec(String(utc))?.groups;
  if (!groups) {
    return null;
  }
  return version === "3.0"
    ? `${groups.y}-${groups.m}-${groups.d}T${groups.h}:${groups.i}:${groups.s}Z`
    : `${groups.y}${groups.m}${groups.d}T${groups.h}${groups.i}${groups.s}Z`;
};

/** A PartialDate part: `1` for an integer, `0` when absent, `x` for anything else. */
const partOf = (value: unknown): string => {
  if (Number.isInteger(value)) {
    return "1";
  }
  return value === undefined ? "0" : "x";
};

/** The vCard 4.0 date form of each combination of year, month and day a PartialDate can hold. */
const PARTIAL_FORMS: Record<string, (date: Entry) => string> = {
  "001": (date) => `---${pad(date.day, 2)}`,
  "011": (date) => `--${pad(date.month, 2)}${pad(date.day, 2)}`,
  "100": (date) => pad(date.year, 4),
  "110": (date) => `${pad(date.year, 4)}-${pad(date.month, 2)}`,
  "111": (date) =>
    `${pad(date.year, 4)}${pad(date.month, 2)}${pad(date.day, 2)}`,
};

/** A date's value and parameters; vCard 3.0 has only full dates, and Apple's form for one without a year. */
const dateValue = (
  date: unknown,
  version: VCardVersion
): { value: string; params: Param[] } | null => {
  if (!isObject(date)) {
    return null;
  }
  if (date["@type"] === "Timestamp") {
    const value = utcValue(date.utc, version);
    return value === null ? null : { params: [], value };
  }
  const shape = [date.year, date.month, date.day].map(partOf).join("");
  if (version === "4.0") {
    return Object.hasOwn(PARTIAL_FORMS, shape)
      ? {
          params: [],
          value: (PARTIAL_FORMS[shape] as (date: Entry) => string)(date),
        }
      : null;
  }
  const monthDay = `${pad(date.month, 2)}-${pad(date.day, 2)}`;
  if (shape === "111") {
    return { params: [], value: `${pad(date.year, 4)}-${monthDay}` };
  }
  return shape === "011"
    ? {
        params: [["X-APPLE-OMIT-YEAR", String(OMITTED_YEAR)]],
        value: `${OMITTED_YEAR}-${monthDay}`,
      }
    : null;
};

// ---- The mapped properties ----

/** AddressComponent kinds by ADR field (RFC 6350 §6.3.1). */
const ADR_FIELDS = [
  "postOfficeBox",
  "apartment",
  "name",
  "locality",
  "region",
  "postcode",
  "country",
] as const;

export const componentsOf = (
  fields: string[][],
  kinds: readonly string[],
  order: readonly string[]
): Entry[] =>
  order.flatMap((kind) =>
    (fields[kinds.indexOf(kind)] ?? [])
      .filter((value) => value !== "")
      .map((value) => ({ kind, value }))
  );

export const fieldsFrom = (
  components: unknown,
  kinds: readonly string[]
): string[][] =>
  kinds.map((kind) =>
    (Array.isArray(components) ? components : [])
      .filter(
        (component): component is Entry =>
          isObject(component) &&
          component.kind === kind &&
          typeof component.value === "string"
      )
      .map((component) => component.value as string)
  );

export const hasValues = (fields: readonly string[][]): boolean =>
  fields.some((field) => field.length > 0);

const IMAGE_SIGNATURES: readonly [string, string][] = [
  ["/9j/", "image/jpeg"],
  ["iVBOR", "image/png"],
  ["R0lGOD", "image/gif"],
];

const INLINE_ENCODINGS = new Set(["b", "base64"]);

/** A vCard 3.0 photo TYPE as a media type: `JPEG` is image/jpeg. */
const photoType = (type: string): string =>
  type.includes("/") ? type : `image/${type}`;

/** An inline photo's media type: vCard 3.0's TYPE, else sniffed from its data. */
const inlineMediaType = (type: string | undefined, data: string): string => {
  if (type) {
    return photoType(type);
  }
  return (
    IMAGE_SIGNATURES.find(([start]) => data.startsWith(start))?.[1] ??
    "application/octet-stream"
  );
};

/** Apple's crop of a photo, kept in the Media's vCardParams (RFC 9555 §3.3.2) so Contacts gets it back. */
const CROP = "x-abcrop-rectangle";

const withCrop = (prop: Prop, entry: Entry): Entry => {
  const crop = first(prop, CROP);
  return crop === undefined
    ? entry
    : { ...entry, vCardParams: { [CROP]: crop } };
};

const cropParam = (entry: Entry): Param[] => {
  const crop = isObject(entry.vCardParams)
    ? entry.vCardParams[CROP]
    : undefined;
  return str(crop) ? [["X-ABCROP-RECTANGLE", crop]] : [];
};

/**
 * PHOTO as a Media: a URI as it came, vCard 3.0's inline base64 (ENCODING=b) as a data: URI. In
 * vCard 3.0 a URI photo's TYPE is its media type.
 */
const photoOf = (prop: Prop, version: string): Entry => {
  if (INLINE_ENCODINGS.has(first(prop, "encoding")?.toLowerCase() ?? "")) {
    const data = prop.value.replaceAll(/\s+/gu, "");
    const mediaType = inlineMediaType(first(prop, "type")?.toLowerCase(), data);
    const entry: Entry = {
      kind: "photo",
      uri: `data:${mediaType};base64,${data}`,
    };
    setPresent(entry, "pref", prefOf(prop));
    return entry;
  }
  if (isV3(version)) {
    const type = typeValues(prop).find((value) => value !== "pref");
    const entry: Entry = { kind: "photo", uri: prop.value };
    setPresent(entry, "mediaType", type && photoType(type));
    setPresent(entry, "pref", prefOf(prop));
    return withMediaType(prop, entry);
  }
  return withMediaType(
    prop,
    withParams(prop, { kind: "photo", uri: prop.value })
  );
};

const DATA_URI =
  /^data:(?<type>[^;,]*)(?:;[^;,]*)*;base64,(?<data>[A-Za-z0-9+/=]*)$/u;

/** A photo in vCard 3.0: a base64 data: URI inline with ENCODING=b and TYPE, any other URI as VALUE=uri. */
const photo3 = (entry: Entry, id: string, uri: string): Line => {
  const data = DATA_URI.exec(uri)?.groups;
  if (data) {
    const type = data.type?.startsWith("image/")
      ? data.type.slice("image/".length).toUpperCase()
      : data.type;
    return line(
      "PHOTO",
      [
        ["PROP-ID", id],
        ["ENCODING", "b"],
        ...(type ? [["TYPE", type] as const] : []),
        ...cropParam(entry),
      ],
      data.data ?? ""
    );
  }
  const type = str(entry.mediaType)
    ? entry.mediaType.replace(/^image\//u, "").toUpperCase()
    : undefined;
  return line(
    "PHOTO",
    [
      ["PROP-ID", id],
      ["VALUE", "uri"],
      ...(type ? [["TYPE", type] as const] : []),
      ...cropParam(entry),
    ],
    raw(uri)
  );
};

/** X-SOCIALPROFILE as Apple writes it: the service as TYPE, the user name as X-USER, the profile's URI. */
const socialProfileOf = (prop: Prop): Entry[] | null => {
  const types = prop.params.get("type") ?? [];
  const service = types.find((type) => type.toLowerCase() !== "pref");
  const entry: Entry = {};
  setPresent(entry, "service", service);
  setPresent(entry, "uri", prop.value === "" ? undefined : prop.value);
  setPresent(entry, "user", first(prop, "x-user"));
  setPresent(
    entry,
    "pref",
    types.some((type) => type.toLowerCase() === "pref") ? 1 : undefined
  );
  return entry.uri || entry.user ? [entry] : null;
};

const ANNIVERSARY_KINDS = new Map([
  ["BDAY", "birth"],
  ["ANNIVERSARY", "wedding"],
  ["DEATHDATE", "death"],
]);

/** The properties each version writes for an anniversary kind: 3.0 has BDAY, and Apple's X-ABDATE. */
const DATE_PROPERTIES: Record<VCardVersion, ReadonlySet<string>> = {
  "3.0": new Set(["BDAY"]),
  "4.0": new Set(["BDAY", "ANNIVERSARY", "DEATHDATE"]),
};

/** An Id map entry's line from `paramsOf`, with its companions. */
const paramLine = (
  name: string,
  entry: Entry,
  id: string,
  version: VCardVersion,
  value: string,
  options: ParamOptions & { more?: readonly Param[] } = {}
): Line => {
  const { params, companions } = paramsOf(entry, id, version, options);
  return line(name, [...params, ...(options.more ?? [])], value, companions);
};

export const MAPPINGS: Record<string, Mapping> = {
  ADR: {
    groupLabel: "label",
    map: "addresses",
    prefix: "a",
    read: (prop) => {
      const components = componentsOf(
        fieldsOf(prop.value),
        ADR_FIELDS,
        ADR_FIELDS
      );
      const entry = withParams(
        prop,
        components.length > 0 ? { components } : {}
      );
      // On ADR, LABEL is the formatted address (RFC 6350 §6.3.1), not a label.
      if (str(entry.label)) {
        entry.full = entry.label;
        delete entry.label;
      }
      return entry.components || entry.full ? [entry] : null;
    },
    write: (entry, id, version) => {
      const fields = fieldsFrom(entry.components, ADR_FIELDS);
      if (version === "3.0") {
        // vCard 3.0 has no formatted address on ADR; Apple's X-ABADR is the country code.
        if (!hasValues(fields)) {
          return null;
        }
        const written = paramLine(
          "ADR",
          entry,
          id,
          version,
          structured(fields)
        );
        return str(entry.countryCode)
          ? {
              ...written,
              companions: [
                ...(written.companions ?? []),
                [AB_ADR, raw(entry.countryCode)],
              ],
            }
          : written;
      }
      // As read: an ADR with no components and an empty LABEL is no address.
      if (!(hasValues(fields) || (str(entry.full) && entry.full !== ""))) {
        return null;
      }
      return paramLine("ADR", entry, id, version, structured(fields), {
        label: false,
        more: str(entry.full) ? [["LABEL", entry.full]] : [],
      });
    },
  },
  EMAIL: {
    groupLabel: "label",
    map: "emails",
    prefix: "e",
    read: (prop) => [withParams(prop, { address: unescapeText(prop.value) })],
    write: (entry, id, version) =>
      str(entry.address)
        ? paramLine("EMAIL", entry, id, version, escapeText(entry.address), {
            types3: ["internet"],
          })
        : null,
  },
  NICKNAME: {
    map: "nicknames",
    prefix: "n",
    read: (prop) =>
      splitEscaped(prop.value, ",")
        .map(unescapeText)
        .filter((name) => name !== "")
        .map((name) => withParams(prop, { name })),
    write: (entry, id, version) =>
      str(entry.name)
        ? paramLine("NICKNAME", entry, id, version, escapeText(entry.name), {
            label: false,
          })
        : null,
  },
  NOTE: {
    map: "notes",
    prefix: "note",
    read: (prop) => [{ note: unescapeText(prop.value) }],
    write: (entry, id) =>
      str(entry.note)
        ? line("NOTE", [["PROP-ID", id]], escapeText(entry.note))
        : null,
  },
  ORG: {
    map: "organizations",
    prefix: "o",
    read: (prop) => {
      const [name = "", ...units] = fieldsOf(prop.value).map(
        (field) => field[0] ?? ""
      );
      const entry: Entry = withParams(prop, {});
      delete entry.pref;
      delete entry.label;
      if (name !== "") {
        entry.name = name;
      }
      if (units.some((unit) => unit !== "")) {
        entry.units = units.map((unit) => ({ name: unit }));
      }
      const sortAs = first(prop, "sort-as");
      if (sortAs !== undefined) {
        entry.sortAs = sortAs;
      }
      return entry.name || entry.units ? [entry] : null;
    },
    write: (entry, id, version) => {
      const units = Array.isArray(entry.units) ? entry.units : [];
      if (!str(entry.name) && units.length === 0) {
        return null;
      }
      return paramLine(
        "ORG",
        { contexts: entry.contexts },
        id,
        version,
        structured([
          [str(entry.name) ? entry.name : ""],
          ...units.map((unit) => [
            isObject(unit) && str(unit.name) ? unit.name : "",
          ]),
        ]),
        {
          label: false,
          // SORT-AS is vCard 4.0's.
          more:
            str(entry.sortAs) && version === "4.0"
              ? [["SORT-AS", entry.sortAs]]
              : [],
        }
      );
    },
  },
  PHOTO: {
    map: "media",
    prefix: "m",
    read: (prop, { version }) => [withCrop(prop, photoOf(prop, version))],
    write: (entry, id, version) => {
      if (!(entry.kind === "photo" && str(entry.uri))) {
        return null;
      }
      return version === "3.0"
        ? photo3(entry, id, entry.uri)
        : paramLine("PHOTO", entry, id, version, raw(entry.uri), {
            label: false,
            more: [...mediaTypeParam(entry), ...cropParam(entry)],
          });
    },
  },
  TEL: {
    groupLabel: "label",
    map: "phones",
    prefix: "p",
    read: (prop) => [
      withParams(prop, { number: unescapeText(prop.value) }, true),
    ],
    write: (entry, id, version) =>
      str(entry.number)
        ? paramLine("TEL", entry, id, version, escapeText(entry.number))
        : null,
  },
  TITLE: {
    map: "titles",
    prefix: "t",
    read: (prop) => [
      prop.name === "ROLE"
        ? { kind: "role", name: unescapeText(prop.value) }
        : { name: unescapeText(prop.value) },
    ],
    write: (entry, id) =>
      str(entry.name) && (entry.kind ?? "title") !== "role"
        ? line("TITLE", [["PROP-ID", id]], escapeText(entry.name))
        : null,
  },
  URL: {
    groupLabel: "label",
    map: "links",
    prefix: "l",
    read: (prop) => [
      withMediaType(prop, withParams(prop, { uri: prop.value })),
    ],
    write: (entry, id, version) =>
      str(entry.uri)
        ? paramLine("URL", entry, id, version, raw(entry.uri), {
            // MEDIATYPE is vCard 4.0's.
            more: version === "4.0" ? mediaTypeParam(entry) : [],
          })
        : null,
  },
  "X-SOCIALPROFILE": {
    groupLabel: "label",
    map: "onlineServices",
    prefix: "s",
    read: socialProfileOf,
    // vCard 4.0 has SOCIALPROFILE (RFC 9554), which this subset does not write: a JSPROP keeps it.
    write: (entry, id, version) => {
      if (!(version === "3.0" && str(entry.uri))) {
        return null;
      }
      return paramLine(
        "X-SOCIALPROFILE",
        { label: entry.label },
        id,
        version,
        raw(entry.uri),
        {
          more: [
            ...(str(entry.service) || entry.pref === 1
              ? [
                  [
                    "TYPE",
                    [
                      ...(str(entry.service) ? [entry.service] : []),
                      ...(entry.pref === 1 ? ["pref"] : []),
                    ],
                  ] as const,
                ]
              : []),
            ...(str(entry.user) ? [["X-USER", entry.user] as const] : []),
          ],
        }
      );
    },
  },
};
MAPPINGS.ROLE = {
  ...(MAPPINGS.TITLE as Mapping),
  write: (entry, id) =>
    str(entry.name) && entry.kind === "role"
      ? line("ROLE", [["PROP-ID", id]], escapeText(entry.name))
      : null,
};
for (const [name, kind] of ANNIVERSARY_KINDS) {
  MAPPINGS[name] = {
    map: "anniversaries",
    prefix: "d",
    read: (prop) => {
      const date = propDate(prop);
      return date ? [{ date, kind }] : null;
    },
    write: (entry, id, version) => {
      const date =
        entry.kind === kind && DATE_PROPERTIES[version].has(name)
          ? dateValue(entry.date, version)
          : null;
      return date === null
        ? null
        : line(name, [["PROP-ID", id], ...date.params], date.value);
    },
  };
}
/** Apple's dated item: a wedding anniversary when its X-ABLabel says so; any other stays in vCardProps. */
MAPPINGS[AB_DATE] = {
  groupLabel: "read",
  map: "anniversaries",
  prefix: "d",
  read: (prop, { label }) => {
    const date = label === ANNIVERSARY_LABEL ? propDate(prop) : null;
    return date ? [{ date, kind: "wedding" }] : null;
  },
  write: (entry, id, version) => {
    const date =
      entry.kind === "wedding" && version === "3.0"
        ? dateValue(entry.date, version)
        : null;
    return date === null
      ? null
      : line(AB_DATE, [["PROP-ID", id], ...date.params], date.value, [
          [AB_LABEL_SPELLED, ANNIVERSARY_LABEL],
        ]);
  },
};

/** The properties read by `MAPPINGS` and written from the Card by name; vCardProps of these are not written. */
export const MAPPED = new Set(
  // A vCardProps X-ABDATE is a date whose label is no anniversary: written as it came.
  Object.keys(MAPPINGS).filter((name) => name !== AB_DATE)
);

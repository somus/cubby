// JSContact Cards (RFC 9553) as the store keeps them (ADR 0025): validation that types the
// properties the RFC registers and keeps every other well-named property as it came (RFC 9553
// §1.7.4, §1.8.1; vCardProps and JSPROP of RFC 9555 are such properties), the columns derived from a
// Card, and the folded text search reads. Protocol layers hand the store a Card without their own
// properties (JMAP's `id` and `addressBookIds`).
import {
  boolean,
  bounded,
  idMap,
  isObject,
  nameChecker,
  object,
  propertyProblems,
  string,
  trueSet,
  VENDOR,
} from "@cubby/calendar";
import type { Check } from "@cubby/calendar";
import { InvalidProperties, Result } from "@cubby/result";

import { unicodeCasemap } from "../core/subject";
import {
  decodeDataUri,
  imageDataUri,
  isDataUri,
  MAX_MEDIA_KEY,
  sniffImage,
} from "./media";

/** A Card as JSON: its properties by name. */
export type Card = Record<string, unknown>;

/** The most UTF-8 octets of one Card's JSON (ADR 0025 D6). */
export const MAX_CARD_BYTES = 256 * 1024;
/** The deepest a Card's JSON nests, and the most object keys it has in all. */
const MAX_DEPTH = 16;
const MAX_KEYS = 2000;

const encoder = new TextEncoder();

const nonEmpty: Check = (value) =>
  typeof value === "string" && value !== ""
    ? null
    : "must be a non-empty String";
const UTC_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d*[1-9])?Z$/u;
/** RFC 9553 §1.4.5 UTCDateTime: upper case, `Z`, and a fraction only when it is not zero. */
const utcDateTime: Check = (value) =>
  typeof value === "string" &&
  UTC_DATE.test(value) &&
  !Number.isNaN(Date.parse(value))
    ? null
    : "must be a UTCDateTime";
const pref: Check = (value) =>
  Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 100
    ? null
    : "must be an integer from 1 to 100";
const stringMap: Check = (value) =>
  isObject(value) && Object.values(value).every((v) => typeof v === "string")
    ? null
    : "must map Strings to Strings";
const anyObject: Check = (value) =>
  isObject(value) ? null : "must be an object";

/** An enumerated value: one of `values`, exactly, or a vendor-specific value (RFC 9553 §1.7.5, §1.8.2). */
const oneOf =
  (...values: string[]): Check =>
  (value) => {
    if (typeof value !== "string") {
      return "must be a String";
    }
    if (values.includes(value) || VENDOR.test(value)) {
      return null;
    }
    return `must be one of ${values.join(", ")}`;
  };

const list =
  (check: Check): Check =>
  (value) => {
    if (!Array.isArray(value)) {
      return "must be an array";
    }
    for (const [index, entry] of value.entries()) {
      const problem = check(entry);
      if (problem !== null) {
        return `${index}: ${problem}`;
      }
    }
    return null;
  };

const common = { contexts: trueSet, label: string, pref };
const component = (type: string): Check =>
  object(type, { kind: string, phonetic: string, value: string }, [
    "value",
    "kind",
  ]);
/** RFC 9553 §1.4.4 Resource; RFC 9610 §3 lets a Media name a `blobId` instead of its `uri`. */
const resource = (type: string, kinds?: Check): Check =>
  object(
    type,
    {
      ...common,
      mediaType: string,
      uri: string,
      ...(kinds ? { kind: kinds } : {}),
    },
    kinds ? ["kind", "uri"] : ["uri"]
  );

/** The properties RFC 9553 registers for a Card, and RFC 9555's vCardProps, by name. */
const CARD: Record<string, Check> = {
  "@type": (value) => (value === "Card" ? null : "must be Card"),
  addresses: idMap(
    object(
      "Address",
      {
        components: list(component("AddressComponent")),
        contexts: trueSet,
        coordinates: string,
        countryCode: string,
        defaultSeparator: string,
        full: string,
        isOrdered: boolean,
        pref,
        timeZone: string,
      },
      [],
      ["components", "coordinates", "countryCode", "full", "timeZone"]
    )
  ),
  anniversaries: idMap(
    object("Anniversary", { kind: string }, ["kind", "date"])
  ),
  calendars: idMap(resource("Calendar", string)),
  created: utcDateTime,
  cryptoKeys: idMap(resource("CryptoKey")),
  directories: idMap(resource("Directory")),
  emails: idMap(
    object("EmailAddress", { ...common, address: string }, ["address"])
  ),
  keywords: trueSet,
  kind: oneOf(
    "individual",
    "group",
    "org",
    "location",
    "device",
    "application"
  ),
  language: string,
  links: idMap(resource("Link")),
  localizations: (value) =>
    isObject(value) && Object.values(value).every(isObject)
      ? null
      : "must map languages to PatchObjects",
  media: idMap(resource("Media", oneOf("photo", "sound", "logo"))),
  members: trueSet,
  name: object(
    "Name",
    {
      components: list(component("NameComponent")),
      defaultSeparator: string,
      full: string,
      isOrdered: boolean,
      phoneticScript: string,
      phoneticSystem: string,
      sortAs: stringMap,
    },
    [],
    ["components", "full"]
  ),
  nicknames: idMap(object("Nickname", { ...common, name: string }, ["name"])),
  notes: idMap(
    object("Note", { author: anyObject, created: utcDateTime, note: string }, [
      "note",
    ])
  ),
  onlineServices: idMap(
    object(
      "OnlineService",
      { ...common, service: string, uri: string, user: string },
      [],
      ["uri", "user"]
    )
  ),
  organizations: idMap(
    object(
      "Organization",
      {
        contexts: trueSet,
        name: string,
        sortAs: string,
        units: list(object("OrgUnit", { name: string }, ["name"])),
      },
      [],
      ["name", "units"]
    )
  ),
  personalInfo: idMap(
    object("PersonalInfo", { kind: string, value: string }, ["kind", "value"])
  ),
  phones: idMap(
    object("Phone", { ...common, features: trueSet, number: string }, [
      "number",
    ])
  ),
  preferredLanguages: idMap(
    object("LanguagePref", { ...common, language: string }, ["language"])
  ),
  prodId: nonEmpty,
  relatedTo: (value) =>
    isObject(value) && Object.values(value).every(isObject)
      ? null
      : "must map uids to Relations",
  schedulingAddresses: idMap(
    object(
      "SchedulingAddress",
      { contexts: trueSet, label: string, pref, uri: string },
      ["uri"]
    )
  ),
  speakToAs: object("SpeakToAs", {
    grammaticalGender: string,
    pronouns: anyObject,
  }),
  titles: idMap(
    object("Title", { kind: oneOf("title", "role"), name: string }, ["name"])
  ),
  uid: nonEmpty,
  updated: utcDateTime,
  vCardProps: list((value) =>
    Array.isArray(value) &&
    value.length >= 4 &&
    typeof value[0] === "string" &&
    isObject(value[1]) &&
    typeof value[2] === "string"
      ? null
      : "must be a jCard property"
  ),
  version: (value) => (value === "1.0" ? null : "must be 1.0"),
};
/** Why a property name is not one a Card may carry, or null. */
const nameProblem = nameChecker(CARD, {
  caseRule: "RFC 9553 §1.7.1",
  malformed: "is not a JSContact property name (RFC 9553 §1.7.2, §1.8.1)",
  refused: { extra: "is reserved (RFC 9553 §1.7.3)" },
});

/** The Media kinds that may be inline: images, which `sniffImage` can tell apart. */
const INLINE_KINDS: ReadonlySet<unknown> = new Set(["photo", "logo"]);

/**
 * A `data:` Media that is no photo or logo, or whose octets are no image type `sniffImage` knows:
 * RFC 9610 §3.5 has the server refuse a photo that is not a recognised image, and a sound or other
 * kind inline could be anything, so it names a remote `uri` instead.
 */
const inlineMediaProblem = (media: unknown): string | null => {
  for (const [key, entry] of isObject(media) ? Object.entries(media) : []) {
    if (!(isObject(entry) && isDataUri(entry.uri))) {
      continue;
    }
    if (!INLINE_KINDS.has(entry.kind)) {
      return `media ${key} may be a data: URI only as a photo or logo`;
    }
    const decoded = decodeDataUri(entry.uri);
    if (decoded === null || sniffImage(decoded.bytes) === null) {
      return `media ${key} is not a recognised image`;
    }
  }
  return null;
};

/**
 * A checked Card's `media` with each inline photo or logo typed by its octets: its `mediaType` and
 * its `data:` URI's type are the sniffed type, the URI base64; null when that changes nothing.
 */
export const typedMedia = (card: Card): Record<string, unknown> | null => {
  if (!isObject(card.media)) {
    return null;
  }
  let changed = false;
  const media = Object.entries(card.media).map(([key, entry]) => {
    const decoded =
      isObject(entry) && isDataUri(entry.uri) ? decodeDataUri(entry.uri) : null;
    const type = decoded && sniffImage(decoded.bytes);
    if (!(decoded && type)) {
      return [key, entry];
    }
    const uri = imageDataUri(type, decoded.bytes);
    changed ||=
      uri !== (entry as Card).uri || type !== (entry as Card).mediaType;
    return [key, { ...(entry as Card), mediaType: type, uri }];
  });
  // fromEntries defines each key as its own.
  return changed ? Object.fromEntries(media) : null;
};

const invalid = (properties: string[], description: string) =>
  Result.err(new InvalidProperties({ description, properties }));

/** The problems across properties, for those without one of their own already. */
const cardProblems = (
  value: Card,
  bad: ReadonlySet<string>
): [string, string][] => {
  const out: [string, string][] = ["@type", "version", "uid"]
    .filter((name) => value[name] === undefined && !bad.has(name))
    .map((name) => [name, `${name} is required`]);
  if (value.members !== undefined && value.kind !== "group") {
    out.push(["members", "members needs kind group (RFC 9553 §2.1.6)"]);
  }
  const media = bad.has("media") ? null : inlineMediaProblem(value.media);
  if (media !== null) {
    out.push(["media", media]);
  }
  return out;
};

/**
 * The Card's problems as invalidProperties naming its top-level properties, or the Card. Every
 * property RFC 9553 registers is typed as far as the store reads it; any other well-named property,
 * and any member of a nested object, is kept as it came.
 */
export const checkCard = (value: unknown): Result<Card, InvalidProperties> => {
  if (!isObject(value)) {
    return invalid([], "a Card must be a JSON object");
  }
  if (!bounded(value, MAX_DEPTH, MAX_KEYS)) {
    return invalid(
      [],
      `a Card nests at most ${MAX_DEPTH} deep with at most ${MAX_KEYS} keys`
    );
  }
  const own = propertyProblems(value, CARD, nameProblem);
  const problems = [
    ...own,
    ...cardProblems(value, new Set(own.map(([name]) => name))),
  ];
  return problems.length > 0
    ? invalid(
        problems.map(([name]) => name),
        problems.map(([, problem]) => problem).join("; ")
      )
    : Result.ok(value);
};

/** RFC 9553 §1.4.5: a UTCDateTime with no zero fraction and no trailing zeros. */
export const utcDateTimeOf = (ms: number): string =>
  new Date(ms).toISOString().replace(/\.?0+Z$/u, "Z");

/** The values of a map's objects, for the maps a Card's text lives in. */
const entries = (value: unknown): Record<string, unknown>[] =>
  isObject(value) ? Object.values(value).filter(isObject) : [];

const strings = (...values: unknown[]): string[] =>
  values.filter((value): value is string => typeof value === "string");

/** A name's or address's components as one value, so a phrase may span them. */
const componentValues = (value: unknown): string[] => {
  const values = Array.isArray(value)
    ? value.filter(isObject).flatMap((c) => strings(c.value))
    : [];
  return values.length === 0 ? [] : [values.join(" ")];
};

/** The text of each field a ContactCard/query condition reads (RFC 9610 §3.3.1), by condition. */
export const cardFields = (card: Card) => {
  const name = isObject(card.name) ? card.name : {};
  const named = (kind: string) =>
    Array.isArray(name.components)
      ? name.components
          .filter((c) => isObject(c) && c.kind === kind)
          .flatMap((c) => strings((c as Record<string, unknown>).value))
      : [];
  return {
    address: entries(card.addresses).flatMap((a) => [
      ...strings(a.full),
      ...componentValues(a.components),
    ]),
    email: entries(card.emails).flatMap((e) => strings(e.address, e.label)),
    name: [...strings(name.full), ...componentValues(name.components)],
    "name/given": named("given"),
    "name/surname": named("surname"),
    "name/surname2": named("surname2"),
    nickname: entries(card.nicknames).flatMap((n) => strings(n.name)),
    note: entries(card.notes).flatMap((n) => strings(n.note)),
    onlineService: entries(card.onlineServices).flatMap((s) =>
      strings(s.service, s.uri, s.user, s.label)
    ),
    organization: entries(card.organizations).flatMap((o) => strings(o.name)),
    phone: entries(card.phones).flatMap((p) => strings(p.number, p.label)),
  };
};

export type CardField = keyof ReturnType<typeof cardFields>;

/** Text only the `text` condition reads, beside every field's. */
const otherText = (card: Card): string[] => [
  ...entries(card.organizations).flatMap((o) =>
    Array.isArray(o.units)
      ? o.units.filter(isObject).flatMap((u) => strings(u.name))
      : []
  ),
  ...entries(card.titles).flatMap((t) => strings(t.name)),
  ...(isObject(card.keywords) ? Object.keys(card.keywords) : []),
];

/**
 * The words of `text` folded for search: i;unicode-casemap (RFC 5051) then NFKD, marks dropped,
 * split on anything but letters and digits.
 */
export const foldWords = (text: string): string[] =>
  unicodeCasemap(text)
    .replaceAll(/\p{M}/gu, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");

/**
 * The searchable form of some values: each value's folded words joined by one space, values
 * apart by two, with a space at each end. A word prefix is ` <prefix>` anywhere in it, a phrase
 * ` <word> <word> ` inside one value.
 */
export const searchFormOf = (values: readonly string[]): string => {
  const parts = values
    .map((value) => foldWords(value).join(" "))
    .filter((part) => part !== "");
  return parts.length === 0 ? " " : ` ${parts.join("  ")} `;
};

/**
 * A `data:` Media a `k` blobId names, kept in `card_media` apart from its card's JSON (ADR 0025),
 * so a card is read without its photos.
 */
export interface CardMedia {
  key: string;
  /** The type ContactCard/get gives it: the Media's own, else its URI's, else `text/plain`. */
  mediaType: string;
  uri: string;
}

/** The columns a Card's row and its `card_media` rows keep, derived from it alone. */
export interface CardColumns {
  uid: string;
  kind: string;
  created: number;
  updated: number;
  givenKey: string | null;
  surnameKey: string | null;
  surname2Key: string | null;
  searchText: string;
  /** The Card's JSON without the `uri` of each of `media`. */
  cardJson: string;
  /** The UTF-8 octets of the whole Card's JSON, `media` included. */
  size: number;
  /** The UTF-8 octets of the `uri` of each of `media`. */
  mediaBytes: number;
  /** The Card's `data:` Media whose key a blobId can name (`MAX_MEDIA_KEY`). */
  media: CardMedia[];
  /** The lowercased email addresses, once each. */
  emails: string[];
}

/** RFC 2397: a `data:` URI's media type, `text/plain` when it is left out. */
const dataUriType = (uri: string): string => {
  const comma = uri.indexOf(",");
  const meta = uri.slice("data:".length, comma === -1 ? undefined : comma);
  return meta.split(";")[0] || "text/plain";
};

/** The Card without the `uri` of each `data:` Media a blobId can name, and those Media. */
const splitCardMedia = (card: Card): { stored: Card; media: CardMedia[] } => {
  const media: CardMedia[] = [];
  if (!isObject(card.media)) {
    return { media, stored: card };
  }
  const kept = Object.entries(card.media).map(([key, entry]) => {
    if (!(
      isObject(entry) &&
      isDataUri(entry.uri) &&
      key.length <= MAX_MEDIA_KEY
    )) {
      return [key, entry];
    }
    const { uri, ...rest } = entry;
    media.push({
      key,
      mediaType:
        typeof rest.mediaType === "string" ? rest.mediaType : dataUriType(uri),
      uri,
    });
    return [key, rest];
  });
  // fromEntries defines each key as its own.
  return media.length === 0
    ? { media, stored: card }
    : { media, stored: { ...card, media: Object.fromEntries(kept) } };
};

const mediaText = (media: readonly CardMedia[]): string =>
  media
    .map(({ key, mediaType, uri }) => JSON.stringify([key, mediaType, uri]))
    .toSorted()
    .join(",");

/** Whether two lists of a card's `card_media` rows are the same, in any order. */
export const sameCardMedia = (
  a: readonly CardMedia[],
  b: readonly CardMedia[]
): boolean => mediaText(a) === mediaText(b);

/**
 * `card` with `fields` merged into each Media whose key `byKey` has. The Media are rebuilt, so no
 * key, `__proto__` among them, reaches a prototype.
 */
export const mergeMedia = (
  card: Card,
  byKey: ReadonlyMap<string, Record<string, unknown>>
): Card =>
  isObject(card.media)
    ? {
        ...card,
        media: Object.fromEntries(
          Object.entries(card.media).map(([key, entry]) => {
            const fields = byKey.get(key);
            return [
              key,
              fields && isObject(entry) ? { ...entry, ...fields } : entry,
            ];
          })
        ),
      }
    : card;

/** A Card from its stored JSON and its `card_media` rows: each row's `uri` back in its Media. */
export const joinCardMedia = (
  cardJson: string,
  media: readonly Pick<CardMedia, "key" | "uri">[]
): Card => {
  const card = JSON.parse(cardJson) as Card;
  return media.length === 0
    ? card
    : mergeMedia(
        card,
        new Map(media.map((row) => [row.key, { uri: row.uri }]))
      );
};

/** The sort key of a name part's first value. */
const firstKey = (values: string[]): string | null =>
  values[0] === undefined ? null : unicodeCasemap(values[0]);

/** A UTCDateTime as milliseconds, or `otherwise` when the Card has none. */
const timeOf = (value: unknown, otherwise: number): number =>
  typeof value === "string" ? Date.parse(value) : otherwise;

/** `fallback`: `created` and `updated` of a Card that lacks them, as milliseconds. */
export const deriveCardColumns = (
  card: Card,
  fallback: { created: number; updated: number }
): CardColumns => {
  const fields = cardFields(card);
  const { media, stored } = splitCardMedia(card);
  return {
    cardJson: JSON.stringify(stored),
    created: timeOf(card.created, fallback.created),
    emails: [
      ...new Set(
        entries(card.emails).flatMap((e) =>
          strings(e.address).map((address) => address.toLowerCase())
        )
      ),
    ],
    givenKey: firstKey(fields["name/given"]),
    kind: typeof card.kind === "string" ? card.kind : "individual",
    media,
    mediaBytes: media.reduce(
      (bytes, entry) => bytes + encoder.encode(entry.uri).length,
      0
    ),
    // The name/given, name/surname and name/surname2 values are already among the name's.
    searchText: searchFormOf([
      ...Object.entries(fields)
        .filter(([field]) => !field.startsWith("name/"))
        .flatMap(([, values]) => values),
      ...otherText(card),
    ]),
    size: encoder.encode(JSON.stringify(card)).length,
    surname2Key: firstKey(fields["name/surname2"]),
    surnameKey: firstKey(fields["name/surname"]),
    uid: String(card.uid),
    updated: timeOf(card.updated, fallback.updated),
  };
};

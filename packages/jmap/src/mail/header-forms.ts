// RFC 8621 §4.1.2 header access: the `headers` list and `header:Name[:asForm][:all]` properties.
import {
  decodeText,
  parseAddressList,
  parseMessageIds,
  splitHeaderFields,
} from "@cubby/mime";
import type { HeaderField } from "@cubby/mime";

import { utcDate } from "./common";

/** RFC 5322 §4.3 obsolete zone names, in minutes east of UTC. */
const OBSOLETE_ZONES: Readonly<Record<string, number>> = {
  CDT: -300,
  CST: -360,
  EDT: -240,
  EST: -300,
  GMT: 0,
  MDT: -360,
  MST: -420,
  PDT: -420,
  PST: -480,
  UT: 0,
};

const ZONE = /(?:^|\s)(?<zone>[+-]\d{4}|[A-Za-z]{2,3})\s*(?:\([^)]*\)\s*)?$/u;

/** The zone offset an RFC 5322 date-time names, in minutes; 0 for -0000 or an unknown zone. */
const zoneOffset = (value: string): number => {
  const zone = ZONE.exec(value)?.groups?.zone ?? "";
  if (/^[+-]\d{4}$/u.test(zone)) {
    const minutes = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3, 5));
    return zone.startsWith("-") ? -minutes : minutes;
  }
  return OBSOLETE_ZONES[zone.toUpperCase()] ?? 0;
};

/**
 * The `asDate` form: an RFC 3339 date-time in the header's own zone (RFC 8621 §4.1.2.6 types it
 * `Date`, not `UTCDate`), so `Thu, 13 Feb 1969 23:32 -0330` is `1969-02-13T23:32:00-03:30`.
 * A zero offset, -0000 or an unknown zone is written as UTC.
 */
const dateForm = (value: string): string | null => {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return null;
  }
  const offset = zoneOffset(value);
  if (offset === 0) {
    return utcDate(ms);
  }
  const local = utcDate(ms + offset * 60_000).replace(/Z$/u, "");
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  const hours = String(Math.floor(abs / 60)).padStart(2, "0");
  const minutes = String(abs % 60).padStart(2, "0");
  return `${local}${sign}${hours}:${minutes}`;
};

export type HeaderForm =
  | "Raw"
  | "Text"
  | "Addresses"
  | "GroupedAddresses"
  | "MessageIds"
  | "Date"
  | "URLs";

export interface HeaderProperty {
  /** The header field name as requested. */
  name: string;
  form: HeaderForm;
  all: boolean;
}

const FORMS = new Set<string>([
  "Raw",
  "Text",
  "Addresses",
  "GroupedAddresses",
  "MessageIds",
  "Date",
  "URLs",
]);

const ADDRESS_FIELDS = ["from", "sender", "reply-to", "to", "cc", "bcc"];
const RESENT_ADDRESS = ADDRESS_FIELDS.filter((f) => f !== "reply-to").map(
  (f) => `resent-${f}`
);

/** Forms each known header allows; any header not listed here allows every form. */
const ALLOWED = new Map<string, ReadonlySet<HeaderForm>>();
const allow = (names: readonly string[], forms: HeaderForm[]) => {
  for (const name of names) {
    ALLOWED.set(name, new Set<HeaderForm>(["Raw", ...forms]));
  }
};
allow(["subject", "comments", "keywords", "list-id"], ["Text"]);
allow(
  [...ADDRESS_FIELDS, ...RESENT_ADDRESS, "resent-reply-to"],
  ["Addresses", "GroupedAddresses"]
);
allow(
  ["message-id", "in-reply-to", "references", "resent-message-id"],
  ["MessageIds"]
);
allow(["date", "resent-date"], ["Date"]);
allow(
  [
    "list-help",
    "list-unsubscribe",
    "list-subscribe",
    "list-post",
    "list-owner",
    "list-archive",
  ],
  ["URLs"]
);
allow(["return-path", "received"], []);

const PROPERTY =
  /^header:(?<name>[!-9;-~]+)(?::as(?<form>\w+))?(?<all>:all)?$/u;

/** Parses `header:Name[:asForm][:all]`; null when malformed or the form is not allowed for the header. */
export const parseHeaderProperty = (
  property: string
): HeaderProperty | null => {
  const groups = PROPERTY.exec(property)?.groups;
  if (!groups) {
    return null;
  }
  const { name = "", form = "Raw", all } = groups;
  if (!FORMS.has(form)) {
    return null;
  }
  const allowed = ALLOWED.get(name.toLowerCase());
  if (allowed && !allowed.has(form as HeaderForm)) {
    return null;
  }
  return { all: all !== undefined, form: form as HeaderForm, name };
};

/** The raw value: everything after the colon, without the field's final line break. */
const rawValue = (field: HeaderField): string =>
  field.raw.slice(field.raw.indexOf(":") + 1).replace(/\r?\n$/u, "");

const unfold = (raw: string): string => raw.replaceAll(/\r?\n/gu, "");

const URL_LIST = /<(?<url>[^>]*)>/gu;

const formValue = (raw: string, form: HeaderForm): unknown => {
  const value = unfold(raw);
  switch (form) {
    case "Raw": {
      return raw;
    }
    case "Text": {
      // RFC 8621 §4.1.2.2: the decoded text is normalized to NFC.
      return decodeText(value).normalize("NFC");
    }
    case "Addresses": {
      return parseAddressList(value);
    }
    case "GroupedAddresses": {
      return parseAddressList(value, { grouped: true });
    }
    case "MessageIds": {
      const ids = parseMessageIds(value);
      return ids.length === 0 ? null : ids;
    }
    case "Date": {
      return dateForm(value.trim());
    }
    default: {
      const urls = [...value.matchAll(URL_LIST)].map((m) =>
        (m.groups?.url ?? "").trim()
      );
      return urls.length === 0 ? null : urls;
    }
  }
};

/** Header fields with their names in original case. Lines that are not fields are skipped. */
export const headerList = (
  fields: readonly HeaderField[]
): { name: string; value: string }[] =>
  fields
    .filter((f) => f.name !== null)
    .map((f) => ({
      name: f.raw.slice(0, f.raw.indexOf(":")).trim(),
      value: rawValue(f),
    }));

export const parseFields = (headerBlock: string): HeaderField[] =>
  splitHeaderFields(headerBlock);

/** The value of one `header:` property over a field list. */
export const headerPropertyValue = (
  fields: readonly HeaderField[],
  property: HeaderProperty
): unknown => {
  const key = property.name.toLowerCase();
  const values = fields
    .filter((f) => f.name === key)
    .map((f) => formValue(rawValue(f), property.form));
  if (property.all) {
    return values;
  }
  return values.at(-1) ?? null;
};

// What one request into the Account may spend parsing messages and storing them (ADR 0047). About
// 1 s of CPU in one request replaces the Account's object; a request's parses stay within about
// 330 ms of it, counted, as its searches (ADR 0043) and destroys (ADR 0046) are.
import {
  MAX_CONVERT_INPUT,
  MAX_ENCLOSED_PARTS,
  MAX_PARTS,
  TEXT_CAP,
} from "@cubby/mime";
import type { BodyPart, DeliveryRecord } from "@cubby/model";

import { jmapError } from "./errors";
import type { JmapError } from "./errors";

const KIB = 1024;
const MIB = 1024 * KIB;

/**
 * The parse bytes one request into the Account may spend: about 330 ms at the rate of the dearest
 * bytes to parse, about 10 ms a MiB read from R2 and parsed in local workerd (2026-10-28): 9.6 for
 * quoted-printable text with its links, 10.5 for lines that start like a one-letter boundary's
 * delimiter. The first message of a request is taken whatever its bound (`admits`).
 */
const PARSE_BYTES = 34 * MIB;
/** Parse bytes per character of HTML converted to text: 50 ms a MiB of dense tags. */
const CONVERT_WEIGHT = 5;
/** Parse bytes per code unit of text indexed when the message is stored: 110 ms a MiB of random words. */
const INDEX_WEIGHT = 12;
/**
 * Parse bytes per body part: the scan reads each part's header and builds its record, about 5 us a
 * part however small (10,000 parts of a few bytes took 50 ms, host, Bun 1.4.4, 2026-10-28).
 */
const PART_WEIGHT = 1536;
/** The most parts a message's scan opens: its own and its encapsulated messages'. */
const MAX_SCANNED_PARTS = MAX_PARTS + MAX_ENCLOSED_PARTS;
/** The fewest bytes a part takes: a one-letter delimiter and its line break. */
const PART_BYTES = 4;
/** Parse bytes per message parsed (0.5 ms), and per message stored besides (1.5 ms). */
const PARSE_MESSAGE = 48 * KIB;
const STORE_MESSAGE = 160 * KIB;

/** What one request into the Account may still parse, shared by all its parses. */
export interface ParseAllowance {
  bytes: number;
}

export const parseAllowance = (): ParseAllowance => ({ bytes: PARSE_BYTES });

/**
 * The most a message of `size` bytes can cost to parse and, when it `stores`, to store: its bytes,
 * as many parts as it can hold, as much HTML converted as the parser converts of one message, and
 * as much text indexed as it indexes, as if all of it were HTML and text.
 */
export const parseBound = (
  size: number,
  stores: boolean,
  parts?: number
): number =>
  size +
  PARSE_MESSAGE +
  PART_WEIGHT *
    (parts ?? Math.min(Math.ceil(size / PART_BYTES), MAX_SCANNED_PARTS)) +
  CONVERT_WEIGHT * Math.min(size, MAX_CONVERT_INPUT) +
  (stores ? STORE_MESSAGE + INDEX_WEIGHT * Math.min(size, TEXT_CAP) : 0);

/**
 * The parts a record's structure shows, its encapsulated messages' included, and whether one of its
 * message/rfc822 parts has no structure: a stored record keeps those only while they fit
 * (`fitImap` drops all of them, or none).
 */
const partsIn = (root: BodyPart): { parts: number; unknown: boolean } => {
  let parts = 0;
  let unknown = false;
  const pending: BodyPart[] = [root];
  for (let part = pending.pop(); part; part = pending.pop()) {
    parts += 1;
    const enclosed = part.imap?.body;
    pending.push(...(part.subParts ?? []), ...(enclosed ? [enclosed] : []));
    unknown ||= part.type === "message/rfc822" && !enclosed;
  }
  return { parts, unknown };
};

/** The decoded bytes of `record`'s text body in HTML parts: at least what its parse converted. */
const htmlConverted = (record: DeliveryRecord): number => {
  const ids = new Set(record.textBodyParts);
  let html = 0;
  const pending: BodyPart[] = [record.bodyStructure];
  for (let part = pending.pop(); part; part = pending.pop()) {
    pending.push(...(part.subParts ?? []));
    if (part.type === "text/html" && ids.has(part.partId ?? "")) {
      html += part.size;
    }
  }
  return Math.min(html, MAX_CONVERT_INPUT);
};

/**
 * The parts `record`'s scan opened, at least, and the HTML its parse converted, at least. A
 * message/rfc822 part without its structure counts as the encapsulated scan's whole cap.
 */
const partsAndHtml = (
  record: DeliveryRecord
): { parts: number; html: number } => {
  const { parts, unknown } = partsIn(record.bodyStructure);
  return {
    html: htmlConverted(record),
    parts: parts + (unknown ? MAX_ENCLOSED_PARTS : 0),
  };
};

/** What parsing `record`, and storing it when it `stores`, cost, as `parseBound` counts it. */
const parsedCost = (record: DeliveryRecord, stores: boolean): number => {
  const { html, parts } = partsAndHtml(record);
  return (
    record.size +
    PARSE_MESSAGE +
    PART_WEIGHT * parts +
    CONVERT_WEIGHT * html +
    (stores
      ? STORE_MESSAGE + INDEX_WEIGHT * Math.min(record.ftsText.length, TEXT_CAP)
      : 0)
  );
};

/**
 * The parts a stored message's scan opens, from what its Email's structure shows (`storedParts`):
 * its parts, and the encapsulated scan's whole cap when it has a message/rfc822 part, whose parts
 * the stored structure may not show.
 */
export const knownParts = (stored: {
  parts: number;
  messages: boolean;
}): number => stored.parts + (stored.messages ? MAX_ENCLOSED_PARTS : 0);

/**
 * Whether the allowance takes `bound` more: when it has that much left, or when it is untouched, so
 * the first message of a request always fits, whatever its size.
 */
export const admits = (allowance: ParseAllowance, bound: number): boolean =>
  bound <= allowance.bytes || allowance.bytes === PARSE_BYTES;

/**
 * Takes the bound of a message of `size` bytes from the allowance, before the message is read, with
 * its `parts` when they are known (`knownParts`): the bound taken, or null, taking nothing, past
 * what is left.
 */
export const takeParse = (
  allowance: ParseAllowance,
  size: number,
  stores: boolean,
  parts?: number
): number | null => {
  const bound = parseBound(size, stores, parts);
  if (!admits(allowance, bound)) {
    return null;
  }
  allowance.bytes -= bound;
  return bound;
};

/**
 * Takes the bound of a message of `size` bytes whatever is left, for a parse that is never refused
 * (a restored draft, a send's Sent copy): what the request's later parses may take is less.
 */
export const chargeParse = (
  allowance: ParseAllowance,
  size: number,
  stores: boolean,
  parts?: number
): number => {
  const bound = parseBound(size, stores, parts);
  allowance.bytes -= bound;
  return bound;
};

/**
 * What building a draft of `size` bytes takes besides its parse: its base64 and assembly, about a
 * third of what parsing the bytes costs.
 */
export const draftBuild = (size: number): number => Math.ceil(size / 3);

/** The SetError of a message past what the request may still parse: a later request takes it. */
export const parseSpent = (): JmapError =>
  jmapError(
    "rateLimit",
    "the request parsed as much as one request into the Account may; retry the creation"
  );

/** Gives back what the parse of `record`, taken at `taken`, did not use. */
export const settleParse = (
  allowance: ParseAllowance,
  taken: number,
  record: DeliveryRecord,
  stores: boolean
): void => {
  allowance.bytes += taken - parsedCost(record, stores);
};

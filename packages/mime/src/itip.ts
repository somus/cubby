// An iMIP message (RFC 6047): multipart/alternative of a text/plain summary and the text/calendar
// scheduling object, whose `method` parameter repeats its METHOD (2.4). Each part is 7bit when it
// can be, else base64 (2.5). Message-ID and Date are left to outgoing assembly. Received, the
// scheduling object is the first text/calendar part with a `method` parameter.
import type { BodyPart, DeliveryRecord, ItipMail } from "@cubby/model";

import { encoder } from "./bytes";
import { lastValue, parseStructured } from "./headers";
import { mailbox } from "./mdn";
import { decodeCharset, decodePart } from "./part";
import { crlfBytes, multipartMessage, reportText, textEntity } from "./report";
import { encodeWords } from "./rfc2047";
import { allPartHeaders } from "./scan";

const CRLF = "\r\n";

/** The most decoded octets of a received scheduling object (ADR 0032). */
const MAX_ITIP_BYTES = 256 * 1024;

const calendarLeaves = (part: BodyPart, out: BodyPart[]): BodyPart[] => {
  if (part.subParts) {
    for (const sub of part.subParts) {
      calendarLeaves(sub, out);
    }
  } else if (part.type === "text/calendar" && part.partId !== null) {
    out.push(part);
  }
  return out;
};

/**
 * The scheduling object of a received message (RFC 6047 2.4): the first text/calendar part whose
 * Content-Type has a `method`, decoded, when it is at most `MAX_ITIP_BYTES`. A message without a
 * text/calendar part costs a walk of its stored structure and decodes nothing; one with such a
 * part costs a second scan of its headers.
 */
export const itipPart = (
  raw: Uint8Array,
  root: BodyPart
): DeliveryRecord["calendar"] => {
  const leaves = calendarLeaves(root, []);
  if (leaves.length === 0) {
    return undefined;
  }
  const headers = allPartHeaders(raw);
  for (const part of leaves) {
    const type = lastValue(
      headers.get(part.partId ?? "") ?? [],
      "content-type"
    );
    const method =
      type === null ? undefined : parseStructured(type).params.get("method");
    if (method === undefined) {
      continue;
    }
    if (part.size > MAX_ITIP_BYTES) {
      return undefined;
    }
    const bytes = decodePart(
      raw.subarray(part.offset, part.offset + part.length),
      part.encoding
    );
    return {
      method: method.toUpperCase(),
      text: decodeCharset(bytes, part.charset),
    };
  }
  return undefined;
};

export const buildItip = (
  mail: ItipMail & { boundary: string }
): Uint8Array => {
  const { boundary } = mail;
  const parts = [
    textEntity(
      "text/plain; charset=utf-8",
      crlfBytes(encoder.encode(mail.text)),
      boundary
    ),
    textEntity(
      `text/calendar; method=${mail.method}; charset=UTF-8`,
      crlfBytes(encoder.encode(mail.calendar)),
      boundary
    ),
  ];
  return multipartMessage(
    [
      `From: ${mailbox(mail.from)}`,
      `To: ${mail.to.map((to) => `<${reportText(to)}>`).join(`,${CRLF} `)}`,
      `Subject: ${encodeWords(mail.subject)}`,
    ],
    "multipart/alternative",
    parts,
    boundary
  );
};

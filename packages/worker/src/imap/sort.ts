// SORT's orderings (RFC 5256 §3, RFC 5957 §4) and the base subject and sent date that SORT and
// THREAD share (RFC 5256 §2.1, §2.2), over the fields the store reads of each match. Strings
// compare by i;unicode-casemap (RFC 5256 §7's I18NLEVEL=1): their case-mapped forms by code point,
// the octet order of their UTF-8.
import type { SortCriterion, SortKey } from "@cubby/imap";
import type { MailAddress } from "@cubby/model";
import { unicodeCasemap } from "@cubby/store";
import type { MessageField, MessageFields } from "@cubby/store";

/** A subj-blob (RFC 5256 §5): `[`, BLOBCHARs, `]`, then any WSP. */
const BLOB = /^\[[^[\]]*\] */u;
/** A subj-leader that is not WSP: subj-blobs, then a subj-refwd. */
const REFWD = /^(?:\[[^[\]]*\] *)*(?:re|fwd?) *(?:\[[^[\]]*\] *)?:/iu;
const FWD_TRAILER = "(fwd)";
const FWD_HEADER = "[fwd:";

export interface BaseSubject {
  /** The base subject, case-mapped for comparison. */
  key: string;
  /**
   * Whether extracting it removed a subj-refwd, a `(fwd)` trailer, or a subj-fwd-hdr and
   * subj-fwd-trl: the message is a reply or forward to THREAD=REFERENCES (RFC 5256 §3).
   */
  replyOrForward: boolean;
}

/** Steps (3) to (5): leaders and leading blobs, until neither is left. */
const stripLeaders = (subject: string): { text: string; refwd: boolean } => {
  let text = subject;
  let refwd = false;
  for (;;) {
    if (text.startsWith(" ")) {
      text = text.slice(1);
      continue;
    }
    const leader = REFWD.exec(text)?.[0];
    if (leader !== undefined) {
      text = text.slice(leader.length);
      refwd = true;
      continue;
    }
    // A blob goes only when a subj-base is left after it; trailing WSP is already gone (step 2).
    const blob = BLOB.exec(text)?.[0];
    if (blob !== undefined && blob.length < text.length) {
      text = text.slice(blob.length);
      continue;
    }
    return { refwd, text };
  }
};

/**
 * The base subject of a decoded subject (RFC 5256 §2.1), exactly the steps there: the store keeps
 * the subject with its encoded words already decoded (step 1's first half).
 */
export const baseSubject = (subject: string): BaseSubject => {
  // (1) Tabs and continuations to a space, runs of spaces to one.
  let text = subject.replaceAll(/[\t\r\n]/gu, " ").replaceAll(/ {2,}/gu, " ");
  let replyOrForward = false;
  for (;;) {
    // (2) Trailers: "(fwd)" and WSP, until none is left.
    for (;;) {
      if (text.endsWith(" ")) {
        text = text.slice(0, -1);
      } else if (text.toLowerCase().endsWith(FWD_TRAILER)) {
        text = text.slice(0, -FWD_TRAILER.length);
        replyOrForward = true;
      } else {
        break;
      }
    }
    // (3) to (5).
    const stripped = stripLeaders(text);
    ({ text } = stripped);
    replyOrForward ||= stripped.refwd;
    // (6) "[fwd:" ... "]" around the whole: unwrapped, and again from (2).
    if (text.toLowerCase().startsWith(FWD_HEADER) && text.endsWith("]")) {
      text = text.slice(FWD_HEADER.length, -1);
      replyOrForward = true;
      continue;
    }
    return { key: unicodeCasemap(text), replyOrForward };
  }
};

/**
 * The sent date (RFC 5256 §2.2) in ms: the Date header's time in UTC, else INTERNALDATE when there
 * is no Date header or it did not parse.
 */
export const sentDate = (fields: MessageFields): number => {
  const sent = fields.sentAt ? Date.parse(fields.sentAt) : Number.NaN;
  return Number.isNaN(sent) ? (fields.receivedAt ?? 0) : sent;
};

/**
 * Two case-mapped strings in code point order, which is their UTF-8's octet order (RFC 5051 §2).
 * UTF-16 code units would put the supplementary planes before U+E000 to U+FFFF, so the first
 * difference is compared as code points.
 */
export const compareText = (a: string, b: string): number => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) {
    i += 1;
  }
  return (a.codePointAt(i) ?? -1) - (b.codePointAt(i) ?? -1);
};

/** The first address's addr-mailbox (RFC 3501 §7.4.2): the local part, as ENVELOPE shows it. */
const addrMailbox = (list: readonly MailAddress[] | undefined): string => {
  const email = list?.[0]?.email ?? "";
  const at = email.lastIndexOf("@");
  return at === -1 ? email : email.slice(0, at);
};

/**
 * RFC 5957 §3's DISPLAY sort value of the first address: its decoded display name when not empty,
 * else addr-mailbox@addr-host, which the store keeps as the address.
 */
const displayValue = (list: readonly MailAddress[] | undefined): string => {
  const first = list?.[0];
  return first ? first.name || first.email : "";
};

type SortValue = (fields: MessageFields) => number | string;

/** Each sort key's value and the fields it reads. */
const SORT_KEYS: Readonly<
  Record<SortKey, { value: SortValue; fields: readonly MessageField[] }>
> = {
  ARRIVAL: { fields: ["receivedAt"], value: (f) => f.receivedAt ?? 0 },
  CC: { fields: ["cc"], value: (f) => unicodeCasemap(addrMailbox(f.cc)) },
  DATE: { fields: ["sentAt", "receivedAt"], value: sentDate },
  DISPLAYFROM: {
    fields: ["from"],
    value: (f) => unicodeCasemap(displayValue(f.from)),
  },
  DISPLAYTO: {
    fields: ["to"],
    value: (f) => unicodeCasemap(displayValue(f.to)),
  },
  FROM: { fields: ["from"], value: (f) => unicodeCasemap(addrMailbox(f.from)) },
  SIZE: { fields: ["size"], value: (f) => f.size ?? 0 },
  SUBJECT: {
    fields: ["subject"],
    value: (f) => baseSubject(f.subject ?? "").key,
  },
  TO: { fields: ["to"], value: (f) => unicodeCasemap(addrMailbox(f.to)) },
};

/** The fields a SORT's criteria read of each match. */
export const sortFields = (
  criteria: readonly SortCriterion[]
): MessageField[] => [
  ...new Set(criteria.flatMap((c) => SORT_KEYS[c.key].fields)),
];

const compareValues = (a: number | string, b: number | string): number =>
  typeof a === "number" && typeof b === "number"
    ? a - b
    : compareText(String(a), String(b));

/**
 * The matches' indices in SORT order (RFC 5256 §3): by each criterion in turn, REVERSE reversing
 * its own, then by sequence number, which is the order of `fields`. Every value is computed once.
 */
export const sortOrder = (
  fields: readonly MessageFields[],
  criteria: readonly SortCriterion[]
): number[] => {
  const columns = criteria.map((c) => ({
    sign: c.reverse ? -1 : 1,
    values: fields.map(SORT_KEYS[c.key].value),
  }));
  return fields
    .map((_, i) => i)
    .toSorted((a, b) => {
      for (const { sign, values } of columns) {
        const order = compareValues(
          values[a] as number | string,
          values[b] as number | string
        );
        if (order !== 0) {
          return sign * order;
        }
      }
      return a - b;
    });
};

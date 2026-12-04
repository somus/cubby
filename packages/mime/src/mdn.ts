// Message Disposition Notifications (RFC 8098, and RFC 6533's global form): the MDN MDN/send
// builds and the reading of one for MDN/parse (RFC 9007). Both sit on the multipart/report
// builder and reader (`report.ts`).

import type { BodyPart, MailAddress } from "@cubby/model";

import { parseAddressList } from "./address";
import { plainText } from "./body-text";
import {
  decodeText,
  lastValue,
  parseMessageIds,
  parseStructured,
  stripComments,
} from "./headers";
import {
  buildReport,
  findReport,
  reportGroups,
  reportText,
  reportTypeOf,
} from "./report";
import type { ReportField, ReportLine } from "./report";
import { encodeWords } from "./rfc2047";
import { scanMessage } from "./scan";

/** The report-types of an MDN: RFC 8098's, and RFC 6533's with UTF-8 fields. */
const MDN_TYPES = [
  "disposition-notification",
  "global-disposition-notification",
] as const;

/**
 * Whether `raw` is an MDN by its top-level Content-Type alone (multipart/report with an MDN
 * report-type), whatever its parts: what ADR 0023's hourly cap counts of a message a client sends.
 * A caller that already scanned the message, or its header block alone, passes that scan.
 */
export const isMdnMessage = (
  raw: Uint8Array | Parameters<typeof reportTypeOf>[0]
): boolean =>
  (MDN_TYPES as readonly (string | null)[]).includes(
    reportTypeOf(raw instanceof Uint8Array ? scanMessage(raw) : raw)
  );

/** The most decoded bytes of the report component read. Its fields are some hundred bytes. */
const MDN_REPORT_CAP = 64 * 1024;
/**
 * The longest value a report or header field of an MDN carries on its one line, leaving room for
 * the field's name within RFC 5322's 998 octets. Longer values are refused or left out.
 */
export const MDN_VALUE_MAX = 900;
/** The most UTF-16 code units of the human-readable part returned as `textBody`. */
export const MDN_TEXT_CAP = 64 * 1024;

const ACTION_MODES = ["manual-action", "automatic-action"] as const;
const SENDING_MODES = ["mdn-sent-manually", "mdn-sent-automatically"] as const;
const DISPOSITION_TYPES = [
  "deleted",
  "dispatched",
  "displayed",
  "processed",
] as const;

/** RFC 9007's Disposition: RFC 8098 §3.2.6's values, lowercased. */
export interface Disposition {
  actionMode: (typeof ACTION_MODES)[number];
  sendingMode: (typeof SENDING_MODES)[number];
  type: (typeof DISPOSITION_TYPES)[number];
}

/** The report fields an MDN carries, as RFC 9007's MDN object names them. */
interface MdnFields {
  reportingUA: string | null;
  originalRecipient: string | null;
  /** The Final-Recipient value, `address-type;address`. */
  finalRecipient: string;
  /** The original's Message-ID, with angle brackets. */
  originalMessageId: string | null;
  disposition: Disposition;
  /** Extension fields by name as written (RFC 8098 §3.3). */
  extensionFields: Readonly<Record<string, string>> | null;
}

export interface MdnSpec extends MdnFields {
  boundary: string;
  /** The person for whom the MDN is issued (RFC 8098 §3). */
  from: MailAddress;
  /** The one Disposition-Notification-To address. */
  to: string;
  subject: string;
  textBody: string;
  /** The original message's header bytes, returned as the third component. */
  originalHeader: Uint8Array | null;
}

/**
 * An MDN as a `send` job carries it: what `buildMdn` takes less the boundary and the original's
 * header, which the job adds when it builds the bytes.
 */
export type MdnMessage = Omit<MdnSpec, "boundary" | "originalHeader"> & {
  includeOriginalMessage: boolean;
};

export interface ParsedMdn extends MdnFields {
  subject: string | null;
  textBody: string | null;
  includeOriginalMessage: boolean;
  mdnGateway: string | null;
  error: string[] | null;
}

/** RFC 8098 §3.2.6 writes sending modes with a capital MDN; they compare without case. */
const SENDING_MODE_TEXT: Record<Disposition["sendingMode"], string> = {
  "mdn-sent-automatically": "MDN-sent-automatically",
  "mdn-sent-manually": "MDN-sent-manually",
};

const ASCII_PHRASE = /^[ -~]*$/u;

/** `"name" <email>`, the name an encoded word when it is not ASCII, or `email` alone. */
export const mailbox = ({ email, name }: MailAddress): string => {
  const addr = reportText(email);
  if (!name) {
    return addr;
  }
  const phrase =
    ASCII_PHRASE.test(name) &&
    name.length <= MDN_VALUE_MAX &&
    !name.includes("=?")
      ? `"${name.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
      : encodeWords(name);
  return `${phrase} <${addr}>`;
};

/**
 * Builds the MDN (RFC 8098 §3): From the recipient, To the requester, no
 * Disposition-Notification-To, In-Reply-To and References naming the original. Message-ID and
 * Date are left to outgoing assembly.
 */
export const buildMdn = (spec: MdnSpec): Uint8Array => {
  const id = spec.originalMessageId;
  const { actionMode, sendingMode, type } = spec.disposition;
  const fields: ReportField[] = [
    ...(spec.reportingUA === null
      ? []
      : [["Reporting-UA", spec.reportingUA] as const]),
    ...(spec.originalRecipient === null
      ? []
      : [["Original-Recipient", spec.originalRecipient] as const]),
    ["Final-Recipient", spec.finalRecipient],
    ...(id === null ? [] : [["Original-Message-ID", id] as const]),
    ["Disposition", `${actionMode}/${SENDING_MODE_TEXT[sendingMode]}; ${type}`],
    ...Object.entries(spec.extensionFields ?? {}),
  ];
  return buildReport({
    boundary: spec.boundary,
    groups: [fields],
    header: [
      `From: ${mailbox(spec.from)}`,
      `To: <${reportText(spec.to)}>`,
      `Subject: ${encodeWords(spec.subject)}`,
      ...(id === null
        ? []
        : [`In-Reply-To: ${reportText(id)}`, `References: ${reportText(id)}`]),
      ...(sendingMode === "mdn-sent-automatically"
        ? ["Auto-Submitted: auto-replied"]
        : []),
    ],
    reportType: "disposition-notification",
    returnedHeader: spec.originalHeader,
    text: spec.textBody,
  });
};

const DISPOSITION =
  /^(?<action>[^\s/;]+)\s*\/\s*(?<sending>[^\s/;]+)\s*;\s*(?<type>[^\s/;]+)\s*(?:\/.*)?$/u;

const oneOf = <T extends string>(
  values: readonly T[],
  value: string | undefined
): T | null => values.find((v) => v === value) ?? null;

/** RFC 8098 §3.2.6's Disposition, lowercased, or null when a value is not one it defines. */
const parseDisposition = (value: string | undefined): Disposition | null => {
  const g = DISPOSITION.exec(
    stripComments(value ?? "")
      .trim()
      .toLowerCase()
  )?.groups;
  const actionMode = oneOf(ACTION_MODES, g?.action);
  const sendingMode = oneOf(SENDING_MODES, g?.sending);
  const type = oneOf(DISPOSITION_TYPES, g?.type);
  return actionMode && sendingMode && type
    ? { actionMode, sendingMode, type }
    : null;
};

const KNOWN = new Set([
  "disposition",
  "error",
  "final-recipient",
  "mdn-gateway",
  "original-message-id",
  "original-recipient",
  "reporting-ua",
]);

/**
 * A field's value with comments removed (RFC 8098 §3.1.1) and each run of white space one space,
 * or null when absent or empty.
 */
const plain = (value: string | undefined): string | null => {
  const text = stripComments(value ?? "")
    .replaceAll(/[ \t]+/gu, " ")
    .trim();
  return text === "" ? null : text;
};

/** The first text/plain leaf of `part`, depth first. */
const firstText = (part: BodyPart | null): BodyPart | null => {
  if (part === null || part.type === "text/plain") {
    return part;
  }
  for (const child of part.subParts ?? []) {
    const found = firstText(child);
    if (found) {
      return found;
    }
  }
  return null;
};

/**
 * A report's fields sorted: those RFC 8098 defines by lowercased name (the last of each), the Error
 * fields in order, and the extension fields by the name as written.
 */
const sortFields = (fields: readonly ReportLine[]) => {
  const known = new Map<string, string>();
  const errors: string[] = [];
  const extensions: Record<string, string> = {};
  for (const field of fields) {
    if (field.name === "error") {
      errors.push(field.value);
    } else if (KNOWN.has(field.name)) {
      known.set(field.name, field.value);
    } else {
      // The name as written: the lowercased name's length of the field's own text.
      extensions[field.raw.slice(0, field.name.length)] = field.value;
    }
  }
  return { errors, extensions, known };
};

/** The text of the human-readable part's first text/plain leaf, at most MDN_TEXT_CAP code units. */
const textBodyOf = (raw: Uint8Array, human: BodyPart | null): string | null => {
  const text = firstText(human);
  return text === null
    ? null
    : plainText(raw, text, MDN_TEXT_CAP).slice(0, MDN_TEXT_CAP);
};

/**
 * Reads an MDN: a multipart/report of either MDN report-type whose report has a Final-Recipient
 * and a Disposition RFC 8098 defines. Anything else, or a report decoding to more than
 * MDN_REPORT_CAP bytes, is null. `raw` may be the start of a longer message.
 */
export const parseMdn = (raw: Uint8Array): ParsedMdn | null => {
  const found = findReport(raw, MDN_TYPES);
  const groups = found ? reportGroups(raw, found.report, MDN_REPORT_CAP) : null;
  if (!found || groups === null) {
    return null;
  }
  const { errors, extensions, known } = sortFields(groups.flat());
  const disposition = parseDisposition(known.get("disposition"));
  const finalRecipient = plain(known.get("final-recipient"));
  if (disposition === null || finalRecipient === null) {
    return null;
  }
  const [messageId] = parseMessageIds(known.get("original-message-id") ?? null);
  const subject = lastValue(found.fields, "subject");
  return {
    disposition,
    error: errors.length > 0 ? errors : null,
    extensionFields: Object.keys(extensions).length > 0 ? extensions : null,
    finalRecipient,
    includeOriginalMessage: found.returned !== null,
    mdnGateway: plain(known.get("mdn-gateway")),
    originalMessageId: messageId === undefined ? null : `<${messageId}>`,
    originalRecipient: plain(known.get("original-recipient")),
    reportingUA: plain(known.get("reporting-ua")),
    subject: subject === null ? null : decodeText(subject),
    textBody: textBodyOf(raw, found.human),
  };
};

/** Whether a message's Content-Type makes it a report (RFC 6522), to which no MDN answers. */
export const isReport = (contentType: string | null): boolean =>
  parseStructured(contentType ?? "").value === "multipart/report";

/** RFC 5321 §4.5.3.1.3: a path holds at most 256 octets, its angle brackets included. */
const MAX_ADDRESS = 254;

/** An ASCII addr-spec with no quoting: nothing a header or an envelope would read apart. */
const ADDR_SPEC = /^[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+$/u;

/**
 * The address the MDN goes to: the one distinct address of the message's one
 * Disposition-Notification-To field (`values`, every instance in order), else null. More than
 * one address, or a field given twice (RFC 8098 §2.1 allows it once), gives null, as does an
 * address outside ASCII, which the 7-bit report could not name, or longer than a path holds.
 */
export const mdnRecipient = (values: readonly string[]): string | null => {
  if (values.length !== 1) {
    return null;
  }
  const addresses = new Set(
    parseAddressList(values[0] ?? "").map((a) => a.email)
  );
  const [only] = addresses;
  return addresses.size === 1 &&
    only !== undefined &&
    only.length <= MAX_ADDRESS &&
    ADDR_SPEC.test(only)
    ? only
    : null;
};

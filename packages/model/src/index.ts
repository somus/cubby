// Shared, dependency-free types and cross-package constants. Keep its logic to small pure helpers.

export type Role = "reader" | "member" | "admin";

/**
 * The Permissions a restricted app password may hold (ADR 0065), its `allow`: each lets it do one
 * kind of thing its User's rights already allow, and nothing outside its set.
 */
export const PERMISSIONS = [
  "read",
  "mail:organise",
  "mail:compose",
  "mail:destroy",
  "mail:send",
  "contacts:write",
  "calendars:write",
  "manage",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const isPermission = (name: unknown): name is Permission =>
  (PERMISSIONS as readonly unknown[]).includes(name);

/**
 * Whether a set of Permissions is `mail:send` alone, the one set without `read` (ADR 0065): its
 * password reaches SMTP submission only, and every other route refuses it at login (`SEND_ONLY`).
 */
export const sendOnly = (
  allow: readonly Permission[] | null | undefined
): boolean => allow?.length === 1 && allow[0] === "mail:send";

/** Every route but SMTP submission refuses a send-only app password with this (`sendOnly`). */
export const SEND_ONLY = "This app password may only send mail";

/** A parsed address with optional display name. */
export interface MailAddress {
  name: string | null;
  email: string;
}

/**
 * A message's sender fields as a submission checks them (RFC 5322 §3.6.2, §3.6.6): each field's
 * value is one mailbox, or null when it is not exactly one. From is the one From field's.
 */
export interface SenderFields {
  from: MailAddress | null;
  sender: (MailAddress | null)[];
  resentFrom: (MailAddress | null)[];
  resentSender: (MailAddress | null)[];
}

/** Transfer encoding of a body part, used in part blobIds. */
export type TransferEncoding = "7bit" | "8bit" | "base64" | "qp";

/**
 * One node of the MIME body structure with byte offsets into the stored message,
 * enough to form part blobIds without reading R2.
 * Offsets and lengths refer to the raw (still encoded) part body.
 */
export interface BodyPart {
  /** JMAP partId; null for multipart containers. */
  partId: string | null;
  /** Lowercased media type, for example text/plain. */
  type: string;
  charset: string | null;
  disposition: string | null;
  /** Attachment file name. */
  name: string | null;
  cid: string | null;
  language: string[] | null;
  location: string | null;
  encoding: TransferEncoding;
  /** Byte offset of the encoded body within the raw message. */
  offset: number;
  /** Byte length of the encoded body. */
  length: number;
  /** Decoded size in bytes. */
  size: number;
  subParts: BodyPart[] | null;
  /** What IMAP's BODYSTRUCTURE and sections need beyond the JMAP fields; JMAP never shows it. */
  imap?: ImapPart;
}

/**
 * A part's IMAP fields, recorded by the scanner. Values are as the header gives them (encoded words
 * left encoded only where noted); absent members are empty.
 */
export interface ImapPart {
  /** Bytes of the part's own header, its blank line included; the header ends at `offset`. */
  header: number;
  /** Content-Type parameters in header order, names lowercased, RFC 2231 and 2047 decoded. */
  params?: [string, string][];
  /** Content-Description. */
  description?: string;
  /** Content-MD5. */
  md5?: string;
  /** Content-Transfer-Encoding as written, when `encoding` does not name it (binary, x-uuencode). */
  encoding?: string;
  /** Content-Disposition parameters, as `params`. */
  dispositionParams?: [string, string][];
  /** Line breaks (LF) in the encoded body: text/* and message/rfc822 only. */
  lines?: number;
  /** message/rfc822: the encapsulated message's envelope and body, when it was scanned. */
  envelope?: ImapEnvelope;
  body?: BodyPart;
  /**
   * The message's own root only: whether the stored header block re-encodes to exactly the header's
   * bytes up to its blank line, which is CRLF, LF or absent, so BODY[HEADER] can come from it.
   */
  headerExact?: boolean;
}

/**
 * The most UTF-8 bytes of a body structure's JSON with its IMAP fields. Past it the fields go,
 * encapsulated messages' first, so an Email's row stays well within the 2 MB a Durable Object's
 * SQLite row may hold beside a 256 KiB header block; a JMAP tree alone past it is kept as it is.
 */
export const IMAP_STRUCTURE_CAP = 1024 * 1024;

/** An ENVELOPE address (RFC 9051 §7.5.2); a group's start has no host, its end nothing. */
export interface ImapAddress {
  name: string | null;
  /** The obsolete source route (`@a,@b`), when the address has one: ENVELOPE's at-domain-list. */
  route?: string;
  mailbox: string | null;
  host: string | null;
}

/** An ENVELOPE (RFC 9051 §7.5.2): raw header values, encoded words left encoded. */
export interface ImapEnvelope {
  date: string | null;
  subject: string | null;
  from: ImapAddress[];
  /** Empty when the header has none; the renderer answers From in its place. */
  sender: ImapAddress[];
  replyTo: ImapAddress[];
  to: ImapAddress[];
  cc: ImapAddress[];
  bcc: ImapAddress[];
  inReplyTo: string | null;
  messageId: string | null;
}

/** Authentication summary parsed from Cloudflare's Authentication-Results. */
export interface AuthSummary {
  /** pass, fail, softfail, none, neutral, permerror or temperror. */
  spf: string | null;
  dkim: string | null;
  dmarc: string | null;
  dmarcPolicy: string | null;
  /** The DMARC result's `header.from` domain, lowercased: the From domain the verdict is for. */
  dmarcFrom: string | null;
  dkimDomains: string[];
  remoteIp: string | null;
  /** X-CF-SpamH-Score, 0 to 5, when present. */
  cfSpamScore: number | null;
}

/**
 * What the Worker hands the Account DO for one delivery, and what Email/import
 * and the import job build.
 */
export interface DeliveryRecord {
  /** sha256, lowercase base32 as used in R2 keys. */
  blobHash: string;
  size: number;
  envelopeFrom: string | null;
  /** Original envelope recipient, not normalized; null for records built without an envelope (Email/set create, import, copy). */
  envelopeTo: string | null;
  /** Full RFC 5322 header block, capped at 256 KB. */
  headerBlock: string;
  headerTruncated: boolean;
  /** ISO 8601 UTC. */
  receivedAt: string;
  sentAt: string | null;
  subject: string | null;
  from: MailAddress[];
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  replyTo: MailAddress[];
  /** Bare ids without angle brackets; the first is the Email's own. */
  messageId: string[];
  inReplyTo: string[];
  references: string[];
  hasAttachment: boolean;
  /** First 256 characters of text. */
  preview: string;
  bodyStructure: BodyPart;
  /** partIds. */
  textBodyParts: string[];
  htmlBodyParts: string[];
  attachmentParts: string[];
  /** Decoded text body capped at 256 KB. */
  ftsText: string;
  /** Links found in the HTML and text bodies: href and the visible link text when any. */
  links: MailLink[];
  attachmentNames: string[];
  auth: AuthSummary | null;
  /**
   * Body parts whose text or links could not be read (a charset decoder that threw), when
   * there were any; absent otherwise.
   */
  unreadParts?: number;
  /**
   * The iMIP scheduling object (RFC 6047) of an inbound delivery: the first text/calendar part
   * with a `method` parameter, at most 256 KiB decoded, its method upper case. Absent otherwise.
   */
  calendar?: { method: string; text: string };
}

/**
 * An iMIP message (RFC 6047) as a `send` job carries it: the store writes it with the event change
 * that makes it, and the job builds its MIME. `calendar` is the iCalendar object, its METHOD
 * `method`; `text` its human-readable alternative.
 */
export interface ItipMail {
  from: MailAddress;
  to: string[];
  subject: string;
  text: string;
  method: "REQUEST" | "CANCEL" | "REPLY";
  calendar: string;
}

/** A link extracted from a body: the target and the visible text, if any. */
export interface MailLink {
  href: string;
  text: string | null;
}

/** Keywords are JMAP keyword strings; the IMAP \Deleted flag is never one. */
export type Keyword = string;

/**
 * A keyword the store accepts (RFC 8621 §4.1.1), before lowercasing: 1 to 255 printable ASCII
 * characters, none of `( ) { ] % * " \`. The same characters make an IMAP atom, so every
 * flag-keyword an IMAP client sends passes when it is short enough.
 */
export const isValidKeyword = (keyword: string): boolean =>
  /^[\u0021-\u007E]{1,255}$/u.test(keyword) && !/[(){\]%*"\\]/u.test(keyword);

export type MailboxRole =
  | "inbox"
  | "drafts"
  | "sent"
  | "trash"
  | "junk"
  | "archive";

/**
 * The special-use attributes of RFC 6154 and the role each names, for IMAP LIST and Sieve
 * `:specialuse` (RFC 8579). `\All` and `\Flagged` name no stored Mailbox (ADR 0011), and the Inbox
 * has no attribute.
 */
export const SPECIAL_USE_ROLES = {
  "\\All": null,
  "\\Archive": "archive",
  "\\Drafts": "drafts",
  "\\Flagged": null,
  "\\Junk": "junk",
  "\\Sent": "sent",
  "\\Trash": "trash",
} as const satisfies Record<string, MailboxRole | null>;

export type SpecialUse = keyof typeof SPECIAL_USE_ROLES;

/** The role a special-use attribute names, matched without regard to case; null for none. */
export const roleOfSpecialUse = (attribute: string): MailboxRole | null => {
  const lower = attribute.toLowerCase();
  const found = Object.entries(SPECIAL_USE_ROLES).find(
    ([name]) => name.toLowerCase() === lower
  );
  return found?.[1] ?? null;
};

/** The special-use attribute of a role Mailbox; null for the Inbox. */
export const specialUseOf = (role: MailboxRole): SpecialUse | null => {
  const found = Object.entries(SPECIAL_USE_ROLES).find(([, r]) => r === role);
  return (found?.[0] as SpecialUse | undefined) ?? null;
};

/**
 * How long a Queue keeps a message: the Queues maximum, 14 days, which `setup infra` sets on every
 * queue. A message still queued then is deleted, not dead-lettered, so every consumer's retries
 * must reach its dead-letter queue sooner.
 */
export const QUEUE_RETENTION_SECONDS = 1_209_600;

/**
 * The replica bucket's one lifecycle rule deletes every object this many days after its upload
 * (`setup infra --replica-bucket`, ADR 0041).
 */
export const REPLICA_EXPIRY_DAYS = 7;
/**
 * A blob delete copies the object to the replica first unless the replica's copy is younger than
 * this. A day under `REPLICA_EXPIRY_DAYS`, so the copy a delete relies on outlives it by a day at
 * least, far past the 2 hours in which `blob verify` restores from it (ADR 0039).
 */
export const REPLICA_FRESH_DAYS = 6;

/**
 * Names that reach an object's prototype in JavaScript rather than its own members: refused as a
 * property name, a map key or a JSON Pointer token wherever a client's JSON is stored or patched.
 */
export const PROTOTYPE_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

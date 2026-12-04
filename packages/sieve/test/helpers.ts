import type { DeliveryRecord } from "@cubby/model";

import { compile, execute, SUPPORTED_EXTENSIONS } from "../src/index";
import type {
  CompiledScript,
  DuplicateKey,
  ExecutionResult,
  PartField,
  VacationLookup,
} from "../src/index";

export const HEADERS = [
  "Return-Path: <coyote@desert.example.org>",
  "Received: from mx.example.net by mx.cloudflare.net; Tue, 13 Oct 2026 09:15:00 +0000",
  "Date: Tue, 13 Oct 2026 10:30:45 +0200",
  "From: Wile E. Coyote <coyote@desert.example.org>",
  'To: Road Runner <roadrunner@acme.example.com>, "Elmer" <elmer@ACME.Example.COM>',
  "Cc: undisclosed-recipients:;",
  "Subject: [acme-users] [fwd] version 1.0 is out",
  "List-ID: ACME users <acme-users.lists.example.com>",
  "X-Folded: first part",
  "  second part",
  "X-Encoded: =?UTF-8?B?Q2Fmw6k=?= =?ISO-8859-1?Q?_cr=E8me?=",
  "Message-ID: <1@desert.example.org>",
  "",
].join("\r\n");

const makeRecord = (
  overrides: Partial<DeliveryRecord> = {}
): DeliveryRecord => ({
  attachmentNames: [],
  attachmentParts: [],
  auth: null,
  bcc: [],
  blobHash: "hash",
  bodyStructure: {
    charset: "utf-8",
    cid: null,
    disposition: null,
    encoding: "7bit",
    language: null,
    length: 40,
    location: null,
    name: null,
    offset: 0,
    partId: "1",
    size: 40,
    subParts: null,
    type: "text/plain",
  },
  cc: [],
  envelopeFrom: "coyote@desert.example.org",
  envelopeTo: "roadrunner@acme.example.com",
  from: [{ email: "coyote@desert.example.org", name: "Wile E. Coyote" }],
  ftsText: "Please buy more ACME anvils. The rocket skates were great.",
  hasAttachment: false,
  headerBlock: HEADERS,
  headerTruncated: false,
  htmlBodyParts: [],
  inReplyTo: [],
  links: [],
  messageId: ["1@desert.example.org"],
  preview: "Please buy more ACME anvils.",
  receivedAt: "2026-10-13T09:15:00Z",
  references: [],
  replyTo: [],
  sentAt: "2026-10-13T08:30:45Z",
  size: 4096,
  subject: "[acme-users] [fwd] version 1.0 is out",
  textBodyParts: ["1"],
  to: [{ email: "roadrunner@acme.example.com", name: "Road Runner" }],
  ...overrides,
});

export interface RunOptions {
  record?: Partial<DeliveryRecord>;
  raw?: Uint8Array;
  envelopeFrom?: string | null;
  envelopeTo?: string | null;
  spamScore?: number | null;
  partHeaders?: PartField[][] | null;
  mailboxes?: string[];
  /** Ids a Mailbox has. */
  mailboxIds?: string[];
  /** The Mailbox path of each special-use attribute, keyed lowercased. */
  specialUse?: Record<string, string>;
  now?: Date;
  seen?: (lookup: VacationLookup) => boolean;
  /** The duplicate ids an earlier run recorded. */
  duplicateSeen?: (key: DuplicateKey) => boolean;
  zone?: number;
  extensions?: readonly string[];
}

export const compileOk = (
  source: string,
  extensions: readonly string[] = SUPPORTED_EXTENSIONS
): CompiledScript => {
  const result = compile(source, extensions);
  if (result.isErr()) {
    throw new Error(
      `compile failed at ${result.error.line}:${result.error.column}: ${result.error.description}`
    );
  }
  return result.value;
};

export const runScript = (
  source: string | CompiledScript,
  options: RunOptions = {}
): ExecutionResult => {
  const script =
    typeof source === "string" ? compileOk(source, options.extensions) : source;
  const mailboxes = new Set(options.mailboxes ?? ["INBOX", "Junk", "Lists"]);
  const ids = new Set(options.mailboxIds ?? ["7"]);
  const specialUse = options.specialUse ?? { "\\junk": "Junk" };
  return execute(
    script,
    {
      envelopeFrom:
        options.envelopeFrom === undefined
          ? "coyote@desert.example.org"
          : options.envelopeFrom,
      envelopeTo:
        options.envelopeTo === undefined
          ? "roadrunner@acme.example.com"
          : options.envelopeTo,
      record: makeRecord(options.record),
      spamScore: options.spamScore === undefined ? 1 : options.spamScore,
      ...(options.raw ? { raw: options.raw } : {}),
      ...(options.partHeaders === undefined
        ? {}
        : { partHeaders: options.partHeaders }),
    },
    {
      duplicateSeen: options.duplicateSeen ?? (() => false),
      mailboxExists: (name) => mailboxes.has(name),
      mailboxIdExists: (id) => ids.has(id),
      now: options.now ?? new Date("2026-10-13T12:00:00Z"),
      specialUseExists: (attribute, mailbox) => {
        const path = specialUse[attribute.toLowerCase()];
        return path !== undefined && (mailbox === null || mailbox === path);
      },
      vacationSeen: options.seen ?? (() => false),
      ...(options.zone === undefined
        ? {}
        : { timeZoneOffsetMinutes: options.zone }),
    }
  );
};

/** The actions without positions, for compact assertions. */
export const actionsOf = (result: ExecutionResult): unknown[] =>
  result.actions.map(({ line: _line, column: _column, ...rest }) => rest);

export const compileError = (
  source: string,
  extensions: readonly string[] = SUPPORTED_EXTENSIONS
): { line: number; column: number; description: string } => {
  const result = compile(source, extensions);
  if (result.isOk()) {
    throw new Error("expected a compile error");
  }
  return {
    column: result.error.column,
    description: result.error.description,
    line: result.error.line,
  };
};

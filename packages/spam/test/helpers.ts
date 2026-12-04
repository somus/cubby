import type {
  AuthSummary,
  BodyPart,
  DeliveryRecord,
  MailAddress,
} from "@cubby/model";

import type { ContactsReader } from "../src/index";

export const addr = (
  email: string,
  name: string | null = null
): MailAddress => ({
  email,
  name,
});

export const part = (overrides: Partial<BodyPart> = {}): BodyPart => ({
  charset: "utf-8",
  cid: null,
  disposition: null,
  encoding: "7bit",
  language: null,
  length: 10,
  location: null,
  name: null,
  offset: 0,
  partId: "1",
  size: 10,
  subParts: null,
  type: "text/plain",
  ...overrides,
});

export const passingAuth = (
  overrides: Partial<AuthSummary> = {}
): AuthSummary => ({
  cfSpamScore: 0,
  dkim: "pass",
  dkimDomains: ["sender.example.com"],
  dmarc: "pass",
  dmarcFrom: null,
  dmarcPolicy: "none",
  remoteIp: "192.0.2.1",
  spf: "pass",
  ...overrides,
});

const HEADERS = [
  "From: Alice <alice@sender.example.com>",
  "To: bob@ours.example.org",
  "Subject: hello",
  "Date: Tue, 13 Oct 2026 10:00:00 +0000",
  "Message-ID: <m1@sender.example.com>",
].join("\r\n");

/** A clean, authenticated plain-text message; override what a test needs. */
export const record = (
  overrides: Partial<DeliveryRecord> = {}
): DeliveryRecord => ({
  attachmentNames: [],
  attachmentParts: [],
  auth: passingAuth({ dkimDomains: ["unrelated.example.net"] }),
  bcc: [],
  blobHash: "hash",
  bodyStructure: part(),
  cc: [],
  envelopeFrom: "alice@sender.example.com",
  envelopeTo: "bob@ours.example.org",
  from: [addr("alice@sender.example.com", "Alice")],
  ftsText: "Hi Bob, see you tomorrow.",
  hasAttachment: false,
  headerBlock: HEADERS,
  headerTruncated: false,
  htmlBodyParts: [],
  inReplyTo: [],
  links: [],
  messageId: ["m1@sender.example.com"],
  preview: "Hi Bob, see you tomorrow.",
  receivedAt: "2026-10-13T10:00:01Z",
  references: [],
  replyTo: [],
  sentAt: "2026-10-13T10:00:00Z",
  size: 500,
  subject: "hello",
  textBodyParts: ["1"],
  to: [addr("bob@ours.example.org")],
  ...overrides,
});

/** A contacts reader over fixed addresses; domains are derived from them. */
export const contactsOf = (
  addresses: readonly string[] = [],
  extraDomains: readonly string[] = []
): ContactsReader => {
  const domains = new Set([
    ...addresses.map((a) => a.slice(a.lastIndexOf("@") + 1).toLowerCase()),
    ...extraDomains,
  ]);
  const keys = new Set([...addresses.map((a) => a.toLowerCase()), ...domains]);
  return { domains: () => domains, has: (key) => keys.has(key) };
};

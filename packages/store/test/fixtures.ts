// Builders shared by the fast and Workers test tiers. No Node APIs here.
import type { DeliveryRecord, MailAddress } from "@cubby/model";

export const address = (
  email: string,
  name: string | null = null
): MailAddress => ({ email, name });

/** A minimal valid DeliveryRecord; override any field. */
export const record = (
  overrides: Partial<DeliveryRecord> = {}
): DeliveryRecord => ({
  attachmentNames: [],
  attachmentParts: [],
  auth: null,
  bcc: [],
  blobHash: "hash-default",
  bodyStructure: {
    charset: "utf-8",
    cid: null,
    disposition: null,
    encoding: "7bit",
    language: null,
    length: 5,
    location: null,
    name: null,
    offset: 0,
    partId: "1",
    size: 5,
    subParts: null,
    type: "text/plain",
  },
  cc: [],
  envelopeFrom: "sender@example.com",
  envelopeTo: "me@example.org",
  from: [address("sender@example.com", "Sender")],
  ftsText: "hello world",
  hasAttachment: false,
  headerBlock: "Subject: hello\r\n",
  headerTruncated: false,
  htmlBodyParts: [],
  inReplyTo: [],
  links: [],
  messageId: [],
  preview: "hello",
  receivedAt: "2026-10-01T00:00:00.000Z",
  references: [],
  replyTo: [],
  sentAt: null,
  size: 1000,
  subject: "hello",
  textBodyParts: ["1"],
  to: [address("me@example.org")],
  ...overrides,
});

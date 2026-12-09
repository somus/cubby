// The end of DATA in the SMTP session, before `submit`: the header checked, the sending Account and
// Identity taken from From, the message assembled, and the final MIME put to R2 once, under that
// Account's prefix. The raw upload is never stored. Every refusal carries its reply.
import {
  assembleOutgoing,
  formatDate,
  messageBounds,
  parseMessageIds,
  readSenderFields,
  scanMessage,
} from "@cubby/mime";
import { identityForFrom, MAX_SEND_SIZE } from "@cubby/store";

import { blobAccess } from "../account/blobs";
import { sha256Base32 } from "../encoding";

/**
 * The SIZE the session advertises (RFC 1870) and the most raw bytes it accepts: `MAX_SEND_SIZE` less
 * 1 KiB, so the Message-ID and Date assembly may add (under 200 bytes) always fit.
 */
export const SMTP_SIZE = MAX_SEND_SIZE - 1024;

/** An Identity From may name, of an Account the User is member or admin of. */
export interface SmtpIdentity {
  id: string;
  email: string;
  /** Whether its Domain is ready for sending; refused `451 4.3.5` before the put when false. */
  ready?: boolean;
}

export interface PrepareInput {
  /** The un-stuffed DATA, as the reader produced it. */
  chunks: readonly Uint8Array[];
  /** The client's MAIL FROM; null for `<>`. */
  mailFrom: string | null;
  rcptTo: readonly string[];
  /**
   * `<sessionId>:<transaction>`: joins the retry key of a message without a Message-ID, whose
   * assembly adds a random one, so only the session's own retry is answered as a duplicate.
   */
  transaction: string;
  /**
   * From's Account and its Identities, when From's address is an Address of an Account the User is
   * member or admin of (never through a catch-all); else null, or the reply that Account's
   * preflight refused with.
   */
  resolveFrom: (
    address: string
  ) => Promise<
    { accountId: string; identities: SmtpIdentity[] } | PrepareRefusal | null
  >;
  bucket: R2Bucket;
  now: number;
}

/** What `submit` needs, beside the envelope the session holds. */
export interface Prepared {
  accountId: string;
  identityId: string;
  envelopeFrom: string;
  mimeHash: string;
  size: number;
  messageId: string | null;
  submitKey: string;
  /** The final MIME, for a put again when submit answers `repairBlob`. */
  mime: Uint8Array;
}

export interface PrepareRefusal {
  reply: string;
}

const refuse = (reply: string): PrepareRefusal => ({ reply });

export const FROM_RULE =
  "550 5.7.1 From must be exactly one mailbox: an Identity's address or a +tag subaddress of it";

const join = (chunks: readonly Uint8Array[]): Uint8Array => {
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const raw = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    raw.set(chunk, at);
    at += chunk.byteLength;
  }
  return raw;
};

/**
 * The key `submit` answers a retry by: the Account, the client's MAIL FROM, the sorted recipients
 * and the upload's hash, which covers the client's Message-ID; without one, the transaction too.
 */
const submitKey = (
  accountId: string,
  input: PrepareInput,
  uploadHash: string,
  messageId: string | null
): Promise<string> =>
  sha256Base32(
    new TextEncoder().encode(
      JSON.stringify([
        accountId,
        input.mailFrom?.toLowerCase() ?? null,
        input.rcptTo.map((rcpt) => rcpt.toLowerCase()).toSorted(),
        uploadHash,
        messageId === null ? input.transaction : null,
      ])
    )
  );

/** The client's Message-ID without angle brackets, or null when the header block gives none. */
const clientMessageId = (
  fields: ReturnType<typeof scanMessage>["fields"]
): string | null => {
  const field = fields.find((f) => f.name === "message-id");
  return field ? (parseMessageIds(field.value)[0] ?? null) : null;
};

/**
 * Checks the header, picks the Identity From names, assembles (Bcc and platform fields stripped, a
 * Message-ID on From's Domain and a Date added when absent, everything else byte for byte) and puts
 * the final MIME once. A refusal is the reply to the end of DATA.
 */
export const prepareSubmission = async (
  input: PrepareInput
): Promise<Prepared | PrepareRefusal> => {
  const raw = join(input.chunks);
  if (raw.byteLength > SMTP_SIZE) {
    return refuse("552 5.3.4 Message too big");
  }
  // Only the message's own header is read here, so only it is scanned, once: the header block
  // through its blank line holds every byte the top-level fields and their truncation are decided by.
  const bounds = messageBounds(raw);
  const scanned = scanMessage(raw.subarray(0, bounds.bodyStart));
  const senders = readSenderFields(scanned, { recipientsFromHeader: false });
  if (senders.isErr()) {
    return refuse(
      senders.error._tag === "headerTruncated"
        ? "554 5.6.0 Header too large to check"
        : FROM_RULE
    );
  }
  const from = senders.value.from?.email;
  const resolved = from === undefined ? null : await input.resolveFrom(from);
  if (!resolved) {
    return refuse(FROM_RULE);
  }
  if ("reply" in resolved) {
    return resolved;
  }
  const picked = identityForFrom(senders.value, resolved.identities);
  if (picked.isErr()) {
    return refuse(`550 5.7.1 ${picked.error.description}`);
  }
  const { identity, envelopeFrom } = picked.value;
  const domain = identity.email.split("@")[1] ?? "";
  if (identity.ready === false) {
    // Domain readiness flaps with DNS, so the client may retry.
    return refuse("451 4.3.5 The sending Domain is not ready");
  }
  const assembled = assembleOutgoing(
    raw.subarray(0, bounds.headerEnd),
    raw.subarray(bounds.bodyStart),
    {
      date: formatDate(new Date(input.now)),
      messageId: `${crypto.randomUUID()}@${domain}`,
    }
  );
  if (assembled.raw.byteLength > MAX_SEND_SIZE) {
    return refuse("552 5.3.4 Message too big");
  }
  if (assembled.stripped.length > 0) {
    // Names only: header values may carry addresses or tokens.
    console.log(
      JSON.stringify({
        names: assembled.stripped,
        outcome: "smtpStrippedHeaders",
      })
    );
  }
  const messageId = clientMessageId(scanned.fields);
  const key = await submitKey(
    resolved.accountId,
    input,
    await sha256Base32(raw),
    messageId
  );
  let stored: { hash: string; size: number };
  try {
    stored = await blobAccess(
      input.bucket,
      resolved.accountId,
      () => input.now
    ).storeMessage(assembled.raw);
  } catch (error) {
    // Nothing references the bytes, whether or not they landed; the client retries.
    console.log(
      JSON.stringify({
        error: error instanceof Error ? error.name : "Error",
        outcome: "smtpPutFailed",
      })
    );
    return refuse("451 4.3.0 Try again later");
  }
  return {
    accountId: resolved.accountId,
    envelopeFrom,
    identityId: identity.id,
    messageId,
    mime: assembled.raw,
    mimeHash: stored.hash,
    size: stored.size,
    submitKey: key,
  };
};

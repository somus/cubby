// MDN (RFC 9007). MDN/send: a read receipt a client asks for, sent as a system send with no Email
// or Submission stored (ADR 0023, docs/adr/0023-mdns-are-a-client-request-the-store-limits.md). The
// store holds the policy (`checkMdn`, `queueMdn`): one MDN per Email, none for junk, the hourly
// cap and the send budget. Here: the MDN object, the Disposition-Notification-To address, the
// Identity and the reservation. MDN/parse: reports read from the start of each blob.
import {
  headerValue,
  isReport,
  MDN_VALUE_MAX,
  mdnRecipient,
  parseMdn,
  parseMessageIds,
} from "@cubby/mime";
import type { Disposition, MdnMessage, ParsedMdn } from "@cubby/mime";
import { Result } from "@cubby/result";
import type { DeferredEmailPatch, EmailView, IdentityView } from "@cubby/store";
import { z } from "zod";

import { sizeAtMost } from "../core/buffered";
import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type {
  Args,
  BlobAccess,
  MethodContext,
  MethodResult,
} from "../core/types";
import {
  BlobRef,
  Id,
  IdRef,
  invalidObject,
  MAIL,
  parseArgs,
  requireDependency,
  requireWrite,
  resolveId,
  setPreconditions,
  emailState,
  wire,
} from "./common";
import { parseBlobs } from "./parse-blobs";
import type { BlobParse } from "./parse-blobs";
import { emitEmailSet, planSuccessEdits } from "./submission-set";

export const MDN = "urn:ietf:params:jmap:mdn";

/** The `send` job of an MDN, reserved before it is queued (ADR 0023). */
interface MdnSendJob {
  kind: "mdn";
  mailFrom: string;
  recipients: string[];
  reserved: true;
  reservationDay?: string;
  /**
   * The original message, whose header is returned when `includeOriginalMessage` is true. Not
   * `blobHash`, which names the bytes a system send sends.
   */
  originalHash: string;
  mdn: MdnMessage;
}

/** Printable ASCII of at most `max` characters: what a 7-bit report field may hold unfolded. */
const Printable = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[ -~]*$/u);

/** The fields RFC 8098 §3.2 defines, which `extensionFields` may not name. */
const DEFINED_FIELDS = new Set([
  "disposition",
  "error",
  "final-recipient",
  "mdn-gateway",
  "original-message-id",
  "original-recipient",
  "reporting-ua",
]);
const FieldName = z
  .string()
  .regex(/^[!-9;-~]{1,76}$/u)
  .refine((name) => !DEFINED_FIELDS.has(name.toLowerCase()), {
    message: "names a field RFC 8098 defines",
  });

/**
 * A client's MDN (RFC 9007 §2). The server-set properties are refused, as is the `extension` key
 * of the RFC's own sample (§3.1), which names no property: `extensionFields` is the property.
 */
const MdnObject = z.strictObject({
  disposition: z.strictObject({
    actionMode: z.enum(["manual-action", "automatic-action"]),
    sendingMode: z.enum(["mdn-sent-manually", "mdn-sent-automatically"]),
    type: z.enum(["deleted", "dispatched", "displayed", "processed"]),
  }),
  extensionFields: z
    .record(FieldName, Printable(MDN_VALUE_MAX))
    .refine((fields) => Object.keys(fields).length <= 32, {
      message: "at most 32 extension fields",
    })
    .nullable()
    .optional(),
  finalRecipient: Printable(512).nullable().optional(),
  forEmailId: IdRef,
  includeOriginalMessage: z.boolean().optional(),
  reportingUA: Printable(256).nullable().optional(),
  subject: z.string().max(1000).nullable().optional(),
  textBody: z
    .string()
    .max(64 * 1024)
    .nullable()
    .optional(),
});
type MdnInput = z.infer<typeof MdnObject>;

const SendArgs = z.object({
  accountId: Id,
  identityId: IdRef,
  onSuccessUpdateEmail: z
    .record(IdRef, z.record(z.string(), z.unknown()))
    .nullable()
    .optional(),
  send: z.record(z.string(), z.record(z.string(), z.unknown())),
});

const LABELS: Record<Disposition["type"], string> = {
  deleted: "Deleted",
  dispatched: "Dispatched",
  displayed: "Read",
  processed: "Processed",
};

const EXPLANATIONS: Record<Disposition["type"], string> = {
  deleted:
    "was deleted without being displayed. The recipient may or may not have seen it.",
  dispatched:
    "was sent somewhere else, such as printed or forwarded, without necessarily being displayed.",
  displayed:
    "was displayed on the recipient's screen. There is no guarantee it has been read or understood.",
  processed: "was processed without being displayed to the recipient.",
};

/**
 * The server's subject and text when the client gives none. `recipient` is the address the MDN
 * speaks for, the Identity's, not the requester's.
 */
const defaults = (
  type: Disposition["type"],
  email: EmailView,
  recipient: string
) => {
  const subject = email.subject ?? "(no subject)";
  return {
    subject: `${LABELS[type]}: ${subject}`,
    textBody: `The message you sent to ${recipient} with the subject "${subject}" ${EXPLANATIONS[type]}\n`,
  };
};

/** The Identity's address or a `+tag` of it, compared without case. */
const ownsAsIdentity = (address: string, identity: string): boolean => {
  const [local, domain] = identity.toLowerCase().split("@");
  const [candidate, candidateDomain] = address.toLowerCase().split("@");
  return (
    domain === candidateDomain &&
    local !== undefined &&
    (candidate === local || candidate?.startsWith(`${local}+`) === true)
  );
};

const FINAL_RECIPIENT = /^\s*rfc822\s*;\s*(?<address>[^\s@;]+@[^\s@;]+)\s*$/iu;

/**
 * The Final-Recipient value: the Identity's address by default, or the client's when it names the
 * Identity's address, a `+tag` of it or another Address of the Account (RFC 9007 §5); else null.
 */
const finalRecipientOf = (
  ctx: MethodContext,
  given: string | null | undefined,
  identity: IdentityView
): string | null => {
  if (given === undefined || given === null) {
    return `rfc822;${identity.email}`;
  }
  const address = FINAL_RECIPIENT.exec(given)?.groups?.address;
  const { addresses } = ctx.store.settings();
  return address !== undefined &&
    (ownsAsIdentity(address, identity.email) ||
      addresses.includes(address.toLowerCase()))
    ? given.trim()
    : null;
};

/**
 * The original's Original-Recipient (RFC 8098 §2.3), when it is one printable field that fits a
 * report line; else none is reported, which §3.2.3 allows when it is not reliably available.
 */
const originalRecipientOf = (headerBlock: string): string | null => {
  const values = headerValue(headerBlock, "original-recipient", { all: true });
  const value = values.length === 1 ? values[0]?.trim() : undefined;
  return value !== undefined &&
    value.length <= MDN_VALUE_MAX &&
    /^[ -~]*;[ -~]*$/u.test(value)
    ? value
    : null;
};

/**
 * The original's Message-ID with angle brackets, for Original-Message-ID, In-Reply-To and
 * References; none when it is too long for their lines, rather than a broken field.
 */
const messageIdOf = (email: EmailView): string | null =>
  email.messageId === null || email.messageId.length + 2 > MDN_VALUE_MAX
    ? null
    : `<${email.messageId}>`;

/** What one MDN/send entry produced: its `sent` properties and what its update did. */
interface Sent {
  args: Args;
  outcome: Parameters<typeof emitEmailSet>[2][number];
}

/** The send's Identity may still send: its Address is the Account's and its Domain is ready (S6). */
const identityRefusal = (
  ctx: MethodContext,
  identity: IdentityView
): JmapError | null => {
  const settings = ctx.store.settings();
  const domain = identity.email.split("@")[1]?.toLowerCase() ?? "";
  if (!settings.addresses.includes(identity.email.toLowerCase())) {
    return jmapError(
      "forbiddenFrom",
      `${identity.email} is no longer an Address of this Account`
    );
  }
  return settings.sendingDomains.includes(domain)
    ? null
    : jmapError("forbiddenFrom", `${domain} is not ready for sending`);
};

/** What the checks before the reservation found. */
interface PlannedMdn {
  email: EmailView;
  finalRecipient: string;
  headerBlock: string;
  recipient: string;
  updateEmail: DeferredEmailPatch;
}

/** The original's header block and its one requester, or why no MDN answers it. */
const requesterOf = (
  ctx: MethodContext,
  email: EmailView
): Result<{ headerBlock: string; recipient: string }, JmapError> => {
  const [row] = ctx.db.exec<{ headerBlock: string }>(
    "SELECT headerBlock FROM emails WHERE id = ?",
    Number(email.id)
  );
  const headerBlock = row?.headerBlock ?? "";
  const recipient = mdnRecipient(
    headerValue(headerBlock, "disposition-notification-to", { all: true })
  );
  if (recipient === null) {
    return Result.err(
      jmapError(
        "notFound",
        "the Email asks for no MDN: it has no Disposition-Notification-To field with one address"
      )
    );
  }
  // RFC 8098 §2.1: an MDN is never sent for an MDN, nor for any other report.
  return isReport(headerValue(headerBlock, "content-type"))
    ? Result.err(jmapError("forbidden", "no MDN is sent for a report"))
    : Result.ok({ headerBlock, recipient });
};

/**
 * The MDN's onSuccessUpdateEmail as member-level edits. RFC 9007 §2.1 requires one; the store
 * checks that it sets `$mdnsent`.
 */
const updateOf = (
  ctx: MethodContext,
  email: EmailView,
  patch: Args | undefined
): Result<DeferredEmailPatch, JmapError> => {
  const edits =
    patch === undefined ? Result.ok(null) : planSuccessEdits(ctx, email, patch);
  if (edits.isErr()) {
    return edits;
  }
  return edits.value === null
    ? Result.err(
        jmapError(
          "invalidProperties",
          "onSuccessUpdateEmail must set $mdnsent",
          {
            properties: ["onSuccessUpdateEmail"],
          }
        )
      )
    : Result.ok(edits.value);
};

/** The checks before the reservation: the Email, its request and the MDN's properties. */
const planMdn = (
  ctx: MethodContext,
  object: MdnInput,
  identity: IdentityView,
  patch: Args | undefined
): Result<PlannedMdn, JmapError> => {
  const emailId = resolveId(ctx, object.forEmailId);
  if (emailId === null) {
    return Result.err(jmapError("notFound", "Email not found"));
  }
  const allowed = wire(ctx.store.checkMdn(emailId));
  if (allowed.isErr()) {
    return Result.err(allowed.error);
  }
  const email = allowed.value;
  const requester = requesterOf(ctx, email);
  if (requester.isErr()) {
    return Result.err(requester.error);
  }
  const refused = identityRefusal(ctx, identity);
  if (refused) {
    return Result.err(refused);
  }
  const finalRecipient = finalRecipientOf(ctx, object.finalRecipient, identity);
  if (finalRecipient === null) {
    return Result.err(
      jmapError(
        "forbiddenFrom",
        "finalRecipient must be rfc822;<the Identity's address or another Address of the Account>"
      )
    );
  }
  return updateOf(ctx, email, patch).map((updateEmail) => ({
    ...requester.value,
    email,
    finalRecipient,
    updateEmail,
  }));
};

/** The MDN the job builds: the client's properties, else the server's defaults. */
const messageOf = (
  object: MdnInput,
  planned: PlannedMdn,
  identity: IdentityView
): MdnMessage => {
  const { email, finalRecipient, headerBlock, recipient } = planned;
  const fallback = defaults(object.disposition.type, email, identity.email);
  return {
    disposition: object.disposition,
    extensionFields: object.extensionFields ?? null,
    finalRecipient,
    from: { email: identity.email, name: identity.name || null },
    includeOriginalMessage: object.includeOriginalMessage ?? false,
    originalMessageId: messageIdOf(email),
    originalRecipient: originalRecipientOf(headerBlock),
    reportingUA: object.reportingUA ?? null,
    subject: object.subject ?? fallback.subject,
    textBody: object.textBody ?? fallback.textBody,
    to: recipient,
  };
};

/** Reserves one recipient and queues the MDN; a refused or failed commit releases the reservation. */
const queue = async (
  ctx: MethodContext,
  outbound: NonNullable<MethodContext["outbound"]>,
  planned: PlannedMdn,
  message: MdnMessage
): Promise<Result<Sent["outcome"], JmapError>> => {
  const { email, recipient, updateEmail } = planned;
  const mailFrom = message.from.email;
  const domain = mailFrom.split("@")[1]?.toLowerCase() ?? "";
  const reserved = await outbound.reserve(domain, 1);
  if (reserved.isErr()) {
    return reserved;
  }
  const day = reserved.value?.day;
  let queued: Result<Sent["outcome"], JmapError> = Result.err(
    jmapError("serverFail", "the MDN was not queued")
  );
  try {
    queued = wire(
      ctx.store.queueMdn({
        emailId: email.id,
        recipient,
        sendJob: {
          kind: "mdn",
          mailFrom,
          mdn: message,
          originalHash: email.blobHash,
          recipients: [recipient],
          reserved: true,
          ...(day === undefined ? {} : { reservationDay: day }),
        } satisfies MdnSendJob,
        updateEmail,
      })
    );
  } finally {
    if (queued.isErr()) {
      await outbound.release(domain, 1, day);
    }
  }
  return queued;
};

/** The properties the client did not set, for `sent` (RFC 9007 §2.1). */
const sentProperties = (object: MdnInput, message: MdnMessage): Args => {
  const args: Args = {
    error: null,
    mdnGateway: null,
    originalMessageId: message.originalMessageId,
    originalRecipient: message.originalRecipient,
  };
  for (const key of [
    "extensionFields",
    "finalRecipient",
    "includeOriginalMessage",
    "reportingUA",
    "subject",
    "textBody",
  ] as const) {
    if (object[key] === undefined || object[key] === null) {
      args[key] = message[key];
    }
  }
  return args;
};

/** Sends one MDN: checked, reserved, then queued in one store transaction. */
const sendOne = async (
  ctx: MethodContext,
  outbound: NonNullable<MethodContext["outbound"]>,
  identity: IdentityView,
  raw: Args,
  patch: Args | undefined
): Promise<Result<Sent, JmapError>> => {
  const parsed = MdnObject.safeParse(raw);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const object = parsed.data;
  const planned = planMdn(ctx, object, identity, patch);
  if (planned.isErr()) {
    return planned;
  }
  const message = messageOf(object, planned.value, identity);
  const queued = await queue(ctx, outbound, planned.value, message);
  return queued.map((outcome) => ({
    args: sentProperties(object, message),
    outcome,
  }));
};

export const mdnSend = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(SendArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  // RFC 9007 §2.1: the call uses Identities and makes an implicit Email/set.
  if (!ctx.using?.has(MAIL)) {
    return Result.err(
      jmapError("unknownMethod", `MDN/send needs ${MAIL} in using`)
    );
  }
  const ready = setPreconditions(ctx, {
    allowed: requireWrite(ctx).andThen(() =>
      requireDependency(ctx.outbound, "outbound reservations")
    ),
    count: Object.keys(input.send).length,
    ifInState: null,
    state: "",
  });
  if (ready.isErr()) {
    return ready;
  }
  const identityId = resolveId(ctx, input.identityId);
  const identity =
    identityId === null ? null : ctx.store.getIdentity(identityId);
  if (!(identity && ctx.outbound)) {
    return Result.err(jmapError("invalidArguments", "Identity not found"));
  }
  const oldEmailState = emailState(ctx);
  const sent: Record<string, Args> = {};
  const notSent: Record<string, JmapError> = {};
  const outcomes: Sent["outcome"][] = [];
  for (const [key, object] of Object.entries(input.send)) {
    // oxlint-disable-next-line no-await-in-loop -- each MDN reserves and commits in order
    const result = await sendOne(
      ctx,
      ctx.outbound,
      identity,
      object,
      input.onSuccessUpdateEmail?.[`#${key}`]
    );
    if (result.isErr()) {
      notSent[key] = result.error;
    } else {
      sent[key] = result.value.args;
      outcomes.push(result.value.outcome);
    }
  }
  emitEmailSet(ctx, oldEmailState, outcomes);
  return Result.ok({
    accountId: ctx.accountId,
    notSent: Object.keys(notSent).length > 0 ? notSent : null,
    sent: Object.keys(sent).length > 0 ? sent : null,
  });
};

/** The most blobs one MDN/parse reads. */
const MAX_MDN_PARSE = 50;
/** The bytes read from the start of a blob: an MDN's report sits well within them. */
const MDN_PARSE_READ = 1024 * 1024;

const ParseArgs = z.object({
  accountId: Id,
  blobIds: z.array(BlobRef),
});

/** A stream's bytes. */
const bytesOf = async (stream: ReadableStream<Uint8Array>) =>
  new Uint8Array(await new Response(stream).arrayBuffer());

/**
 * The first MDN_PARSE_READ bytes of a blob, or null when it is not found. A whole object (a stored
 * message or an Upload) past them is read in one range; a part blobId past them is not read, and
 * answers "unread", as its decoded bytes have no range.
 */
const readStart = async (
  blobs: BlobAccess,
  blobId: string
): Promise<Uint8Array | "unread" | null> => {
  const bound = await sizeAtMost(blobs, blobId);
  if (bound === null) {
    return null;
  }
  if (bound === undefined || bound <= MDN_PARSE_READ) {
    return blobs.read(blobId);
  }
  if (!(blobs.open && /^[bu]/u.test(blobId))) {
    return "unread";
  }
  const stream = await blobs.open(blobId, {
    length: MDN_PARSE_READ,
    offset: 0,
  });
  return stream && bytesOf(stream);
};

/** An MDN as RFC 9007 §2 renders it, with the Email its Original-Message-ID names. */
const renderMdn = (ctx: MethodContext, mdn: ParsedMdn): Args => {
  const [messageId] = parseMessageIds(mdn.originalMessageId);
  return {
    disposition: mdn.disposition,
    error: mdn.error,
    extensionFields: mdn.extensionFields,
    finalRecipient: mdn.finalRecipient,
    forEmailId:
      messageId === undefined ? null : ctx.store.emailForMessageId(messageId),
    includeOriginalMessage: mdn.includeOriginalMessage,
    mdnGateway: mdn.mdnGateway,
    originalMessageId: mdn.originalMessageId,
    originalRecipient: mdn.originalRecipient,
    reportingUA: mdn.reportingUA,
    subject: mdn.subject,
    textBody: mdn.textBody,
  };
};

/** One blob of an MDN/parse call: its MDN, or which list it goes in. */
const parseBlob = async (
  ctx: MethodContext,
  blobs: BlobAccess,
  blobId: string
): Promise<BlobParse<Args>> => {
  const bytes = await readStart(blobs, blobId);
  if (bytes === null) {
    return "notFound";
  }
  const mdn = bytes === "unread" ? null : parseMdn(bytes);
  return mdn === null ? "notParsable" : renderMdn(ctx, mdn);
};

export const mdnParse = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(ParseArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  // Each blob read at most 1 MiB.
  return await parseBlobs(
    ctx,
    parsed.value.blobIds,
    MAX_MDN_PARSE,
    (blobs, blobId) => parseBlob(ctx, blobs, blobId)
  );
};

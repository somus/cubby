// HTTP submission (`POST /submit`): one raw message over SMTP submission's path, for a client that
// cannot speak SMTP, a send-only app password included (ADR 0065). The rules, the Account's
// `preflight` and `submit`, `prepareSubmission` and the replies are SMTP's; what MAIL FROM and RCPT
// TO would carry comes from the query, else from the message's own From, To, Cc and Bcc. Each
// refusal is SMTP's text with an HTTP status in place of its reply code.
import {
  messageBounds,
  parseAddressList,
  readSenderFields,
  scanMessage,
} from "@cubby/mime";
import { isMailbox, LIMITS } from "@cubby/smtp";

import type { AccountRpc, InternalContext, VerifiedCaller } from "../contracts";
import { DataBuffer } from "../mail-session/memory";
import { NO_SEND_PERMISSION, SMTP_CONTRACT } from "../smtp/ops";
import type {
  SmtpOp,
  SmtpPreflight,
  SmtpPreflightResult,
  SmtpResult,
} from "../smtp/ops";
import { FROM_RULE, prepareSubmission, SMTP_SIZE } from "../smtp/prepare";
import {
  ASSEMBLY_COPIES,
  FIRST_RESERVATION,
  maySend,
  sendsNothing,
  StaleError,
  submitPrepared,
  UnansweredError,
} from "../smtp/submit";

/** What the route needs from the Worker; the perf suite passes its own. */
export interface SubmitDeps {
  bucket: R2Bucket;
  /** The bytes of buffered messages the isolate may hold, SMTP's (`SMTP_DATA_BYTES`). */
  memoryBudget: number;
  /** The Account an address is an Address of, never through a catch-all; null when none. */
  resolve: (address: string) => Promise<string | null>;
  account: (accountId: string) => Pick<AccountRpc, "smtp">;
  /** The caller's context on one Account (`via: "httpSubmit"`). */
  context: (accountId: string) => InternalContext;
  /** With the outbound sandbox on, whether it lets mail go to a recipient; null when it is off. */
  sandbox: () => Promise<((recipient: string) => boolean) | null>;
  /** Joins the retry key of a message without a Message-ID, as an SMTP transaction does. */
  requestId: string;
}

/** A refusal: an HTTP status, a code and SMTP's text for the same refusal. */
const refusal = (
  status: number,
  code: string,
  message: string,
  retryAfter?: string
): Response =>
  Response.json(
    { code, message },
    {
      status,
      ...(retryAfter === undefined
        ? {}
        : { headers: { "Retry-After": retryAfter } }),
    }
  );

const forbidden = (message: string) => refusal(403, "forbidden", message);
const invalid = (message: string) => refusal(400, "invalidArguments", message);
const unavailable = (message: string) =>
  refusal(503, "unavailable", message, "2");

/**
 * An SMTP reply (`"ddd d.d.d text"`) as HTTP: a temporary one 429 for a budget (`4.7.0`) and 503
 * otherwise; a permanent one 413 for size (`5.3.4`), 403 for a policy refusal (`5.7.x`) and 400
 * otherwise.
 */
export const replyResponse = (line: string): Response => {
  const [code = "", enhanced = "", ...words] = line.split(" ");
  const text = words.join(" ");
  if (code.startsWith("4")) {
    return enhanced === "4.7.0"
      ? refusal(429, "rateLimit", text, "60")
      : unavailable(text);
  }
  if (enhanced === "5.3.4") {
    return refusal(413, "tooLarge", text);
  }
  return enhanced.startsWith("5.7.") ? forbidden(text) : invalid(text);
};

/**
 * The envelope a message's own header gives: From's address, and the addresses of To, Cc and Bcc,
 * each once; else the SMTP reply refusing the header.
 */
export const headerEnvelope = (
  raw: Uint8Array
): { from: string; rcpts: string[] } | { reply: string } => {
  const scanned = scanMessage(raw.subarray(0, messageBounds(raw).bodyStart));
  const senders = readSenderFields(scanned, { recipientsFromHeader: true });
  if (senders.isErr()) {
    const { error } = senders;
    switch (error._tag) {
      case "headerTruncated": {
        return { reply: "554 5.6.0 Header too large to check" };
      }
      case "overlongRecipients": {
        return {
          reply: `554 5.5.4 ${error.field} is too long to take recipients from; give rcpt`,
        };
      }
      default: {
        return { reply: FROM_RULE };
      }
    }
  }
  const from = senders.value.from?.email;
  if (from === undefined) {
    return { reply: FROM_RULE };
  }
  const rcpts = new Map<string, string>();
  for (const name of ["to", "cc", "bcc"]) {
    const value = scanned.fields.findLast((f) => f.name === name)?.value;
    for (const { email } of value === undefined
      ? []
      : parseAddressList(value)) {
      if (!rcpts.has(email.toLowerCase())) {
        rcpts.set(email.toLowerCase(), email);
      }
    }
  }
  return { from, rcpts: [...rcpts.values()] };
};

/** The body, up to `SMTP_SIZE`, in `buffer`'s reservation; else the refusal. */
const readMessage = async (
  request: Request,
  buffer: DataBuffer
): Promise<Uint8Array | Response> => {
  if (request.body === null) {
    return new Uint8Array(0);
  }
  const chunks: Uint8Array[] = [];
  let received = 0;
  const reader = request.body.getReader();
  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- the body is read in order
    const next = await reader.read();
    if (next.done) {
      break;
    }
    received += next.value.byteLength;
    if (received > SMTP_SIZE || !buffer.grow(received)) {
      // oxlint-disable-next-line no-await-in-loop -- the read ends here
      await reader.cancel();
      return received > SMTP_SIZE
        ? refusal(413, "tooLarge", "Message too big")
        : unavailable("Insufficient system storage");
    }
    chunks.push(next.value);
  }
  if (!buffer.grow(received * ASSEMBLY_COPIES)) {
    return unavailable("Insufficient system storage");
  }
  const raw = new Uint8Array(received);
  let at = 0;
  for (const chunk of chunks) {
    raw.set(chunk, at);
    at += chunk.byteLength;
  }
  return raw;
};

/** One op on an Account: a call that fails is unanswered, a stale answer stale. */
const callOf =
  (deps: SubmitDeps, accountId: string) =>
  async (op: SmtpOp): Promise<SmtpResult> => {
    let result: SmtpResult;
    try {
      result = await deps.account(accountId).smtp(deps.context(accountId), op);
    } catch (error) {
      console.log(
        JSON.stringify({
          error: error instanceof Error ? error.name : "Error",
          op: op.op,
          outcome: "submitCallFailed",
          requestId: deps.requestId,
        })
      );
      throw new UnansweredError();
    }
    if ("stale" in result) {
      throw new StaleError();
    }
    return result;
  };

const preflight = (
  deps: SubmitDeps,
  accountId: string,
  mailFrom?: string
): Promise<SmtpPreflightResult> =>
  callOf(
    deps,
    accountId
  )({
    contract: SMTP_CONTRACT,
    op: "preflight",
    ...(mailFrom === undefined ? {} : { mailFrom }),
  }) as Promise<SmtpPreflightResult>;

/** The Account an address names, when the caller may send as it; null otherwise. */
const sendingAccount = async (
  deps: SubmitDeps,
  caller: VerifiedCaller,
  address: string
): Promise<string | null> => {
  let accountId: string | null;
  try {
    accountId = await deps.resolve(address);
  } catch {
    throw new UnansweredError();
  }
  return accountId !== null && maySend(caller, accountId) ? accountId : null;
};

interface Envelope {
  from: string;
  rcpts: string[];
}

/**
 * The query's envelope with the header's in place of what it leaves out, as SMTP's MAIL and RCPT
 * would carry it; else the refusal.
 */
const envelopeOf = (
  raw: Uint8Array,
  given: { from: string | undefined; rcpts: string[] }
): Envelope | Response => {
  let envelope = given;
  if (given.from === undefined || given.rcpts.length === 0) {
    const header = headerEnvelope(raw);
    if ("reply" in header) {
      return replyResponse(header.reply);
    }
    envelope = {
      from: given.from ?? header.from,
      rcpts: given.rcpts.length === 0 ? header.rcpts : given.rcpts,
    };
  }
  const { from = "", rcpts } = envelope;
  if (!isMailbox(from)) {
    return invalid("Bad sender address syntax");
  }
  if (!rcpts.every(isMailbox)) {
    return invalid("Bad recipient address syntax");
  }
  if (rcpts.length === 0) {
    return invalid("No valid recipients");
  }
  return rcpts.length > LIMITS.recipients
    ? invalid("Too many recipients")
    : { from, rcpts };
};

/**
 * MAIL's and RCPT's checks: the sender's Account and its preflight, the recipient budget and the
 * outbound sandbox, every recipient or none.
 */
const mailAccountOf = async (
  deps: SubmitDeps,
  caller: VerifiedCaller,
  { from, rcpts }: Envelope
): Promise<{ accountId: string; preflight: SmtpPreflight } | Response> => {
  const accountId = await sendingAccount(deps, caller, from);
  if (accountId === null) {
    return forbidden("Not authorised to send as this address");
  }
  const mail = await preflight(deps, accountId, from);
  if ("refused" in mail) {
    return replyResponse(`${mail.reply} ${mail.description}`);
  }
  if (mail.remaining === 0) {
    return replyResponse(
      `451 4.7.0 ${mail.retry ?? "Recipient budget reached"}`
    );
  }
  if (rcpts.length > mail.remaining) {
    return replyResponse("451 4.7.0 Recipient budget reached, retry later");
  }
  let allowed: ((recipient: string) => boolean) | null;
  try {
    allowed = await deps.sandbox();
  } catch {
    throw new UnansweredError();
  }
  return allowed !== null && !rcpts.every(allowed)
    ? forbidden("Recipient outside the outbound sandbox")
    : { accountId, preflight: mail };
};

/** What SMTP's MAIL, RCPT, end of DATA and submit do with one message, in that order. */
const send = async (
  deps: SubmitDeps,
  caller: VerifiedCaller,
  raw: Uint8Array,
  given: { from: string | undefined; rcpts: string[] }
): Promise<Response> => {
  const envelope = envelopeOf(raw, given);
  if (envelope instanceof Response) {
    return envelope;
  }
  const mail = await mailAccountOf(deps, caller, envelope);
  if (mail instanceof Response) {
    return mail;
  }
  const prepared = await prepareSubmission({
    bucket: deps.bucket,
    chunks: [raw],
    mailFrom: envelope.from,
    now: Date.now(),
    rcptTo: envelope.rcpts,
    resolveFrom: async (address) => {
      const accountId = await sendingAccount(deps, caller, address);
      if (accountId === null) {
        return null;
      }
      const found =
        accountId === mail.accountId
          ? mail.preflight
          : await preflight(deps, accountId);
      return "refused" in found
        ? { reply: `${found.reply} ${found.description}` }
        : { accountId, identities: found.identities };
    },
    transaction: deps.requestId,
  });
  if ("reply" in prepared) {
    return replyResponse(prepared.reply);
  }
  const committed = await submitPrepared(
    callOf(deps, prepared.accountId),
    deps.bucket,
    {
      from: envelope.from,
      parameters: null,
      rcpts: envelope.rcpts.map((email) => ({ email, parameters: null })),
    },
    prepared
  );
  return "refused" in committed
    ? replyResponse(`${committed.reply} ${committed.description}`)
    : Response.json({ id: committed.submissionId }, { status: 202 });
};

/**
 * SMTP's refusals of the credential, then the type and the query: the query's envelope, else the
 * refusal. A body of another type is 415, so a form or a no-cors request, which cannot send
 * `message/rfc822`, never sends with a browser's cached credentials.
 */
const requestEnvelope = (
  request: Request,
  caller: VerifiedCaller
): { from: string | undefined; rcpts: string[] } | Response => {
  if (caller.kind !== "appPassword") {
    return forbidden("An app password is required");
  }
  if (sendsNothing(caller.scope)) {
    return forbidden(NO_SEND_PERMISSION);
  }
  const type = request.headers.get("content-type")?.split(";")[0];
  if (type?.trim().toLowerCase() !== "message/rfc822") {
    return refusal(
      415,
      "unsupportedMediaType",
      "The request content type is not message/rfc822"
    );
  }
  const query = new URL(request.url).searchParams;
  const [from, ...more] = query.getAll("from");
  return more.length > 0
    ? invalid("At most one from")
    : { from, rcpts: query.getAll("rcpt") };
};

/**
 * `POST /submit`: the request's refusals and its declared size, then the body read into a buffer
 * of SMTP's and sent.
 */
export const submitMessage = async (
  request: Request,
  caller: VerifiedCaller,
  deps: SubmitDeps
): Promise<Response> => {
  const given = requestEnvelope(request, caller);
  if (given instanceof Response) {
    return given;
  }
  const declared = Number(request.headers.get("content-length") ?? Number.NaN);
  if (declared > SMTP_SIZE) {
    return refusal(413, "tooLarge", "Message size exceeds the limit");
  }
  const buffer = DataBuffer.open(
    declared > 0 ? declared : FIRST_RESERVATION,
    deps.memoryBudget,
    caller.userId
  );
  if (buffer === null) {
    return unavailable("Insufficient system storage");
  }
  try {
    const raw = await readMessage(request, buffer);
    return raw instanceof Response ? raw : await send(deps, caller, raw, given);
  } catch (error) {
    if (error instanceof UnansweredError) {
      return unavailable("Try again later");
    }
    if (error instanceof StaleError) {
      return unavailable("Server updated, try again");
    }
    throw error;
  } finally {
    buffer.release();
  }
};

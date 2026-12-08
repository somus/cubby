// One SMTP submission connection (ADR 0036): the state machine over
// packages/smtp's parser and replies, the session caps and timeouts, AUTH against app passwords,
// and per message a `preflight` at MAIL, the DATA chunk list under the isolate's byte budget,
// `prepareSubmission` (header check, assembly, one R2 put) and one `submit`. Commands run strictly
// in order; replies are flushed whenever the parser has no further command (RFC 2920 §3.1).
/* oxlint-disable max-classes-per-file -- the session and the errors that end its commands */
import {
  CommandParser,
  dataRefusalReply,
  decodePlain,
  ehloKeywords,
  ehloReply,
  errorReply,
  LIMITS,
  reply,
  saslChallenge,
  saslText,
} from "@cubby/smtp";
import type {
  Command,
  DataRefusal,
  MailParameters,
  ParseEvent,
  RcptParameters,
} from "@cubby/smtp";

import { blobAccess } from "../account/blobs";
import type { AccountRpc, InternalContext, VerifiedCaller } from "../contracts";
import { accountContext, personalAccount } from "../http/jmap";
import type { SharedDeps } from "../mail-session/deps";
import { attemptLogin } from "../mail-session/login";
import { DataBuffer } from "../mail-session/memory";
import { closeConnection, faultOf, readWithin } from "../mail-session/session";
import type { MailTransport } from "../mail-session/transport";
import { NO_SEND_PERMISSION, SMTP_CONTRACT } from "./ops";
import type {
  SmtpOp,
  SmtpParameters,
  SmtpPreflight,
  SmtpPreflightResult,
  SmtpResult,
} from "./ops";
import { mailSmtpParameters, rcptSmtpParameters } from "./params";
import { prepareSubmission, SMTP_SIZE } from "./prepare";
import type { Prepared, PrepareRefusal } from "./prepare";

/** What a session needs from the Worker; tests and the perf suite pass their own. */
export interface SmtpSessionDeps extends SharedDeps {
  /** The greeting's and EHLO's name: `mail.host`, else the canonical host. */
  host: string;
  /** The Account an address is an Address of, never through a catch-all; null when none. */
  resolve: (address: string) => Promise<string | null>;
  account: (
    caller: VerifiedCaller,
    accountId: string
  ) => Pick<AccountRpc, "smtp">;
  /** With the outbound sandbox on, whether it lets mail go to a recipient; null when it is off. */
  sandbox: () => Promise<((recipient: string) => boolean) | null>;
  bucket: R2Bucket;
  /** The bytes of buffered DATA and IMAP maps the isolate may hold (`SMTP_DATA_BYTES`). */
  memoryBudget: number;
  /** The session's times in milliseconds; `LIMITS`' seconds unless a test shortens them. */
  times: { preAuth: number; idle: number; data: number; session: number };
}

/** The times `LIMITS` sets, in milliseconds. */
export const SMTP_TIMES = {
  data: LIMITS.dataSeconds * 1000,
  idle: LIMITS.idleSeconds * 1000,
  preAuth: LIMITS.preAuthSeconds * 1000,
  session: LIMITS.sessionSeconds * 1000,
};

/** Refused MAILs in one session before it closes. */
const MAX_REFUSED_MAILS = 10;

/** What a DATA reserves before its first chunk when MAIL declared no SIZE. */
const FIRST_RESERVATION = 1024 * 1024;
/**
 * The bytes a message holds while it is assembled: its chunks, the joined copy and the assembled
 * copy (ADR 0036 counts it twice; `prepareSubmission` joins first).
 */
const ASSEMBLY_COPIES = 3;

/** Ends the session with this reply. */
class CloseError extends Error {
  override readonly name = "CloseError";
  readonly code: number;
  readonly enhanced: string;
  constructor(code: number, enhanced: string, text: string) {
    super(text);
    this.code = code;
    this.enhanced = enhanced;
  }
}

/** The Directory or the Account did not answer: the command is answered `451 4.3.0`. */
class UnansweredError extends Error {
  override readonly name = "UnansweredError";
}

/** An Account of another deploy answered `stale`: `421 4.3.0`, after `451 4.3.0` mid-transaction. */
class StaleError extends Error {
  override readonly name = "StaleError";
}

interface Transaction {
  /** MAIL FROM as written; null for `<>`. */
  from: string | null;
  parameters: SmtpParameters;
  /** MAIL's SIZE, which DATA reserves before its first chunk. */
  size: number | null;
  /** MAIL FROM's Account and its preflight; null for `<>`. */
  accountId: string | null;
  preflight: SmtpPreflight | null;
  rcpts: { email: string; parameters: SmtpParameters }[];
}

/** The DATA being read: its chunks, its reservation and when it began. */
interface Data {
  chunks: Uint8Array[];
  buffer: DataBuffer;
  received: number;
  /** The reservation could not grow: the chunks are dropped and the message refused at its end. */
  overflow: boolean;
  started: number;
}

type Auth =
  | { mechanism: "PLAIN" }
  | { mechanism: "LOGIN"; username: string | null };

/** Reply text from stored or generated words: printable ASCII, short enough for one line. */
const printable = (text: string): string =>
  text.replaceAll(/[^ -~]/gu, "?").slice(0, 400);

/** A reply written as `"ddd d.d.d text"`, as refusals carry them. */
const replyLine = (line: string): Uint8Array => {
  const [code = "", enhanced = "", ...words] = line.split(" ");
  return reply(Number(code), enhanced, printable(words.join(" ") || "Refused"));
};

/**
 * Only a member or admin sends as an Account (ADR 0001): a Grant of either role, its owner's
 * implicit one included, so never a read-only app password (ADR 0056). A restricted one without
 * mail:send (ADR 0065) is refused at MAIL before any address is resolved (`#mailRefusal`).
 */
const maySend = (caller: VerifiedCaller, accountId: string): boolean =>
  caller.roles[accountId] === "member" || caller.roles[accountId] === "admin";

export class SmtpSession {
  readonly #transport: MailTransport;
  readonly #deps: SmtpSessionDeps;
  readonly #parser = new CommandParser();
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #started = Date.now();
  #out: Uint8Array[] = [];
  #ehlo: "EHLO" | "HELO" | null = null;
  #auth: Auth | null = null;
  #login: { username: string; password: string } | null = null;
  #caller: VerifiedCaller | null = null;
  #failures = 0;
  #transactions = 0;
  #refusedMails = 0;
  #messages = 0;
  #transaction: Transaction | null = null;
  /** Error lines answered since a refused DATA, or null when none was refused. */
  #junk: number | null = null;
  #sandbox: ((recipient: string) => boolean) | null | undefined;
  #data: Data | null = null;
  #quit = false;
  readonly #handlers: {
    [V in Command["verb"]]: (
      command: Extract<Command, { verb: V }>
    ) => Promise<void> | void;
  } = {
    AUTH: (command) => this.#authenticate(command),
    DATA: () => this.#startData(),
    EHLO: () => this.#hello("EHLO"),
    HELO: () => this.#hello("HELO"),
    HELP: () => this.#reply(reply(214, "2.0.0", "See RFC 5321 and RFC 6409")),
    MAIL: (command) => this.#mail(command.from, command.parameters),
    NOOP: () => this.#reply(reply(250, "2.0.0", "OK")),
    QUIT: () => {
      this.#reply(reply(221, "2.0.0", "Bye"));
      this.#quit = true;
    },
    RCPT: (command) => this.#rcpt(command.to, command.parameters),
    RSET: () => {
      this.#transaction = null;
      this.#reply(reply(250, "2.0.0", "OK"));
    },
    VRFY: () => this.#reply(reply(252, "2.5.0", "Cannot verify the user")),
  };

  constructor(transport: MailTransport, deps: SmtpSessionDeps) {
    this.#transport = transport;
    this.#deps = deps;
    this.#reader = transport.readable.getReader();
    this.#writer = transport.writable.getWriter();
  }

  /** Runs the connection to its end, then closes it. */
  async run(): Promise<void> {
    let reason = "quit";
    try {
      this.#reply(reply(220, null, `${this.#deps.host} ESMTP`));
      reason = await this.#loop();
    } catch (error) {
      reason = await this.#ended(error);
    } finally {
      await this.#close(reason);
    }
  }

  async #loop(): Promise<string> {
    while (!this.#quit) {
      const event = this.#parser.next();
      if (event === null) {
        // oxlint-disable-next-line no-await-in-loop -- replies go once the parser needs input
        await this.#flush();
        // oxlint-disable-next-line no-await-in-loop -- input is read only when the parser needs it
        if (!(await this.#read())) {
          return "closed";
        }
      } else {
        // oxlint-disable-next-line no-await-in-loop -- commands run strictly in order
        await this.#handle(event);
      }
    }
    await this.#flush();
    return "quit";
  }

  async #close(reason: string): Promise<void> {
    this.#data?.buffer.release();
    this.#data = null;
    this.#deps.log({
      messages: this.#messages,
      outcome: "smtpSession",
      reason,
      sessionId: this.#deps.sessionId,
      source: this.#transport.source,
      transactions: this.#transactions,
    });
    await closeConnection(this.#writer, this.#transport);
  }

  /** Writes the reply that ends the session; the reason for the log. */
  async #ended(error: unknown): Promise<string> {
    if (!(error instanceof CloseError)) {
      this.#deps.log({
        ...faultOf(error),
        outcome: "smtpFault",
        sessionId: this.#deps.sessionId,
      });
    }
    const close =
      error instanceof CloseError
        ? error
        : new CloseError(421, "4.3.0", "Internal error, closing connection");
    try {
      this.#reply(reply(close.code, close.enhanced, close.message));
      await this.#flush();
    } catch {
      // The peer is gone.
    }
    return close.message;
  }

  /** When the next read gives up: the session's end, pre-auth, DATA or idle time, whichever first. */
  #deadline(): number {
    const { times } = this.#deps;
    let at = Math.min(this.#started + times.session, Date.now() + times.idle);
    if (this.#caller === null) {
      at = Math.min(at, this.#started + times.preAuth);
    }
    // Idle applies between DATA's chunks too, so a stalled upload frees its slot.
    return this.#data ? Math.min(at, this.#data.started + times.data) : at;
  }

  /** Reads one chunk into the parser; false at the end of input. */
  async #read(): Promise<boolean> {
    const read = await readWithin(this.#reader, this.#deadline() - Date.now());
    if (read === "timeout") {
      throw new CloseError(421, "4.4.2", "Timeout, closing connection");
    }
    if (read.done) {
      return false;
    }
    this.#parser.push(read.value);
    return true;
  }

  #reply(bytes: Uint8Array): void {
    this.#out.push(bytes);
  }

  async #flush(): Promise<void> {
    const out = this.#out;
    this.#out = [];
    for (const bytes of out) {
      // oxlint-disable-next-line no-await-in-loop -- replies in order, under backpressure
      await this.#writer.write(bytes);
    }
  }

  // ---------------------------------------------------------------- dispatch

  async #handle(event: ParseEvent): Promise<void> {
    switch (event.kind) {
      case "command": {
        this.#junk = null;
        await this.#guarded(() => this.#command(event.command));
        return;
      }
      case "error": {
        this.#auth = null;
        this.#reply(errorReply(event));
        if (this.#junk !== null) {
          this.#junk += 1;
          if (this.#junk >= LIMITS.junkLines) {
            throw new CloseError(421, "4.7.0", "Too many errors");
          }
        }
        return;
      }
      case "authResponse": {
        await this.#authResponse(event.response);
        return;
      }
      case "data": {
        this.#chunk(event.bytes);
        return;
      }
      case "dataEnd": {
        await this.#guarded(() => this.#endOfData(event.refusal));
        return;
      }
      case "dataAborted": {
        throw new CloseError(552, "5.3.4", "Message too big");
      }
      default: {
        throw new Error(`unknown event ${String(event satisfies never)}`);
      }
    }
  }

  /**
   * Runs a command, answering an unanswered Directory or Account `451 4.3.0`, and a stale Account
   * by ending the session.
   */
  async #guarded(run: () => Promise<void> | void): Promise<void> {
    const midTransaction = this.#transaction !== null;
    try {
      await run();
    } catch (error) {
      if (error instanceof UnansweredError) {
        this.#reply(reply(451, "4.3.0", "Try again later"));
        return;
      }
      if (error instanceof StaleError) {
        if (midTransaction) {
          this.#reply(reply(451, "4.3.0", "Server updated, try again"));
        }
        throw new CloseError(
          421,
          "4.3.0",
          "Server updated, closing connection"
        );
      }
      throw error;
    }
  }

  #command(command: Command): Promise<void> | void {
    const handler = this.#handlers[command.verb] as (
      command: Command
    ) => Promise<void> | void;
    return handler(command);
  }

  /** EHLO or HELO, again or not, resets the transaction (RFC 5321 §4.1.4). */
  #hello(verb: "EHLO" | "HELO"): void {
    this.#ehlo = verb;
    this.#transaction = null;
    const { host } = this.#deps;
    this.#reply(
      verb === "EHLO"
        ? ehloReply(
            host,
            ehloKeywords({ auth: this.#transport.secure, size: SMTP_SIZE })
          )
        : reply(250, null, host)
    );
  }

  // ---------------------------------------------------------------- AUTH

  #authenticate(
    command: Extract<Command, { verb: "AUTH" }>
  ): Promise<void> | void {
    if (!this.#transport.secure) {
      // AUTH is never advertised without TLS (RFC 4954 §6).
      this.#reply(reply(538, "5.7.11", "Encryption required for AUTH"));
      return;
    }
    if (this.#ehlo !== "EHLO" || this.#caller !== null) {
      this.#reply(reply(503, "5.5.1", "Bad sequence of commands"));
      return;
    }
    const { initialResponse, mechanism } = command;
    if (mechanism === "PLAIN") {
      if (initialResponse === null) {
        this.#challenge({ mechanism }, "");
        return;
      }
      return this.#plain(initialResponse);
    }
    if (initialResponse === null) {
      this.#challenge({ mechanism, username: null }, "Username:");
      return;
    }
    return this.#loginUsername(initialResponse);
  }

  #challenge(auth: Auth, text: string): void {
    this.#auth = auth;
    this.#reply(saslChallenge(text));
    this.#parser.expectAuthResponse();
  }

  async #authResponse(response: Uint8Array | null): Promise<void> {
    const auth = this.#auth;
    this.#auth = null;
    if (response === null || auth === null) {
      this.#reply(reply(501, "5.0.0", "Authentication cancelled"));
      return;
    }
    if (auth.mechanism === "PLAIN") {
      await this.#plain(response);
    } else if (auth.username === null) {
      this.#loginUsername(response);
    } else {
      const password = saslText(response);
      await (password
        ? this.#verify(auth.username, password)
        : this.#malformed());
    }
  }

  #loginUsername(response: Uint8Array): void {
    const username = saslText(response);
    if (username) {
      this.#challenge({ mechanism: "LOGIN", username }, "Password:");
    } else {
      this.#malformed();
    }
  }

  #malformed(): void {
    this.#reply(reply(501, "5.5.4", "Malformed authentication response"));
  }

  /** PLAIN's message; a non-empty authzid other than the username is refused (a User never acts as another). */
  async #plain(response: Uint8Array): Promise<void> {
    const credentials = decodePlain(response);
    if (!credentials) {
      this.#malformed();
      return;
    }
    const { authzid, password, username } = credentials;
    await (authzid === "" || authzid === username
      ? this.#verify(username, password)
      : this.#authFailed(false));
  }

  async #verify(username: string, password: string): Promise<void> {
    let outcome: Awaited<ReturnType<typeof attemptLogin>>;
    try {
      outcome = await attemptLogin(
        this.#deps.limits,
        "smtp",
        this.#transport.remoteAddress,
        username,
        () => this.#deps.verify(username, password)
      );
    } catch {
      // The Directory or the limiter did not answer: no verdict on the credential.
      this.#reply(reply(454, "4.7.0", "Temporary authentication failure"));
      return;
    }
    if (outcome.kind !== "ok") {
      await this.#authFailed(outcome.kind === "limited");
      return;
    }
    this.#caller = outcome.caller;
    this.#login = { password, username };
    this.#deps.metric(
      "login",
      personalAccount(outcome.caller).personalAccountId ?? null
    );
    this.#reply(reply(235, "2.7.0", "Authentication successful"));
  }

  async #authFailed(limited: boolean): Promise<void> {
    this.#deps.metric("failure", null);
    if (limited) {
      await scheduler.wait(this.#deps.limitedDelayMs);
      this.#reply(reply(454, "4.7.0", "Too many failures, try again later"));
    } else {
      this.#reply(reply(535, "5.7.8", "Authentication credentials invalid"));
    }
    this.#failures += 1;
    if (this.#failures >= LIMITS.failedAuths) {
      throw new CloseError(421, "4.7.0", "Too many failed authentications");
    }
  }

  // ---------------------------------------------------------------- the transaction

  /**
   * Before every transaction: whether SMTP is still on and the credential still valid, through the
   * 60 s caches.
   */
  async #revalidate(): Promise<VerifiedCaller> {
    const caller = this.#caller as VerifiedCaller;
    const login = this.#login as { username: string; password: string };
    let checked: [boolean, VerifiedCaller | null];
    try {
      checked = await Promise.all([
        this.#deps.enabled(),
        this.#deps.verify(login.username, login.password),
      ]);
    } catch {
      throw new UnansweredError();
    }
    const [enabled, now] = checked;
    if (!enabled) {
      throw new CloseError(421, "4.3.2", "Service not available");
    }
    if (now === null || now.userId !== caller.userId) {
      throw new CloseError(421, "4.7.0", "Credential revoked");
    }
    this.#caller = now;
    return now;
  }

  #context(caller: VerifiedCaller, accountId: string): InternalContext {
    const base: InternalContext = {
      marker: this.#deps.marker,
      requestId: `${this.#deps.sessionId}:${this.#transactions}`,
      role: null,
      userId: caller.userId,
    };
    return { ...accountContext(base, caller, accountId), via: "smtp" };
  }

  /** One op on an Account: a call that fails is unanswered, a stale contract ends the session. */
  async #op(
    caller: VerifiedCaller,
    accountId: string,
    op: SmtpOp
  ): Promise<SmtpResult> {
    let result: SmtpResult;
    try {
      result = await this.#deps
        .account(caller, accountId)
        .smtp(this.#context(caller, accountId), op);
    } catch (error) {
      this.#deps.log({
        ...faultOf(error),
        op: op.op,
        outcome: "smtpCallFailed",
        sessionId: this.#deps.sessionId,
      });
      throw new UnansweredError();
    }
    if ("stale" in result) {
      throw new StaleError();
    }
    return result;
  }

  #preflight(
    caller: VerifiedCaller,
    accountId: string,
    mailFrom?: string
  ): Promise<SmtpPreflightResult> {
    const op: SmtpOp = {
      contract: SMTP_CONTRACT,
      op: "preflight",
      ...(mailFrom === undefined ? {} : { mailFrom }),
    };
    return this.#op(caller, accountId, op) as Promise<SmtpPreflightResult>;
  }

  /** The Account an address names, when the caller may send as it; null otherwise. */
  async #sendingAccount(
    caller: VerifiedCaller,
    address: string
  ): Promise<string | null> {
    let accountId: string | null;
    try {
      accountId = await this.#deps.resolve(address);
    } catch {
      throw new UnansweredError();
    }
    return accountId !== null && maySend(caller, accountId) ? accountId : null;
  }

  /**
   * MAIL's refusals before any call: the session's state and caps, an app password that is read
   * only or without mail:send whatever the address, and SIZE.
   */
  #mailRefusal(parameters: MailParameters): Uint8Array | null {
    if (this.#caller === null) {
      return reply(530, "5.7.0", "Authentication required");
    }
    if (this.#transaction !== null) {
      return reply(503, "5.5.1", "Bad sequence of commands");
    }
    if (this.#transactions >= LIMITS.transactions) {
      throw new CloseError(421, "4.7.0", "Too many transactions");
    }
    const { scope } = this.#caller;
    if (
      scope?.readOnly === true ||
      scope?.allow?.includes("mail:send") === false
    ) {
      return reply(550, "5.7.1", NO_SEND_PERMISSION);
    }
    return (parameters.size ?? 0) > SMTP_SIZE
      ? reply(552, "5.3.4", "Message size exceeds the limit")
      : null;
  }

  /** MAIL FROM's Account and its preflight, or the reply refusing it. */
  async #mailAccount(
    caller: VerifiedCaller,
    from: string
  ): Promise<{ accountId: string; preflight: SmtpPreflight } | Uint8Array> {
    const accountId = await this.#sendingAccount(caller, from);
    if (accountId === null) {
      return reply(550, "5.7.1", "Not authorised to send as this address");
    }
    const preflight = await this.#preflight(caller, accountId, from);
    if ("refused" in preflight) {
      return replyLine(`${preflight.reply} ${preflight.description}`);
    }
    return preflight.remaining === 0
      ? reply(
          451,
          "4.7.0",
          printable(preflight.retry ?? "Recipient budget reached")
        )
      : { accountId, preflight };
  }

  /** A refused MAIL; past `MAX_REFUSED_MAILS` the session ends, so refusals cannot be probed for ever. */
  #refuseMail(refusal: Uint8Array): void {
    this.#reply(refusal);
    this.#refusedMails += 1;
    if (this.#refusedMails >= MAX_REFUSED_MAILS) {
      throw new CloseError(421, "4.7.0", "Too many refused commands");
    }
  }

  async #mail(from: string | null, parameters: MailParameters): Promise<void> {
    const refusal = this.#mailRefusal(parameters);
    if (refusal !== null) {
      this.#refuseMail(refusal);
      return;
    }
    const caller = await this.#revalidate();
    const account =
      from === null ? null : await this.#mailAccount(caller, from);
    if (account instanceof Uint8Array) {
      this.#refuseMail(account);
      return;
    }
    this.#transactions += 1;
    this.#transaction = {
      accountId: account?.accountId ?? null,
      from,
      parameters: mailSmtpParameters(parameters),
      preflight: account?.preflight ?? null,
      rcpts: [],
      size: parameters.size,
    };
    this.#reply(reply(250, "2.1.0", "Sender OK"));
  }

  async #allowed(recipient: string): Promise<boolean> {
    if (this.#sandbox === undefined) {
      try {
        this.#sandbox = await this.#deps.sandbox();
      } catch {
        throw new UnansweredError();
      }
    }
    return this.#sandbox === null || this.#sandbox(recipient);
  }

  async #rcpt(to: string, parameters: RcptParameters): Promise<void> {
    const transaction = this.#transaction;
    if (transaction === null) {
      this.#reply(reply(503, "5.5.1", "Need MAIL before RCPT"));
      return;
    }
    const { rcpts, preflight } = transaction;
    if (rcpts.length >= LIMITS.recipients) {
      this.#reply(reply(452, "4.5.3", "Too many recipients"));
      return;
    }
    // No message is uploaded that the recipient budget would refuse (docs/smtp-conformance.md P8).
    if (preflight !== null && rcpts.length >= preflight.remaining) {
      this.#reply(reply(451, "4.7.0", "Recipient budget reached, retry later"));
      return;
    }
    if (!(await this.#allowed(to))) {
      this.#reply(
        reply(550, "5.7.1", "Recipient outside the outbound sandbox")
      );
      return;
    }
    rcpts.push({
      email: to,
      // NOTIFY and ORCPT ask for DSNs, which a null reverse path never gets.
      parameters:
        transaction.from === null ? null : rcptSmtpParameters(parameters),
    });
    this.#reply(reply(250, "2.1.5", "Recipient OK"));
  }

  // ---------------------------------------------------------------- DATA

  #startData(): void {
    const transaction = this.#transaction;
    if (transaction === null || transaction.rcpts.length === 0) {
      // A pipelining client may send its message anyway; its lines then arrive as commands.
      this.#junk = 0;
      this.#reply(
        transaction === null
          ? reply(503, "5.5.1", "Bad sequence of commands")
          : reply(554, "5.5.1", "No valid recipients")
      );
      return;
    }
    const declared = transaction.size ?? FIRST_RESERVATION;
    const buffer = DataBuffer.open(
      Math.min(declared, SMTP_SIZE),
      this.#deps.memoryBudget,
      (this.#caller as VerifiedCaller).userId
    );
    if (buffer === null) {
      this.#junk = 0;
      this.#reply(reply(452, "4.3.1", "Insufficient system storage"));
      return;
    }
    this.#data = {
      buffer,
      chunks: [],
      overflow: false,
      received: 0,
      started: Date.now(),
    };
    this.#reply(reply(354, null, "End data with <CR><LF>.<CR><LF>"));
    this.#parser.startData(SMTP_SIZE);
  }

  /** Keeps a chunk while the reservation can grow to hold it; past that, drops the message. */
  #chunk(bytes: Uint8Array): void {
    const data = this.#data;
    if (data === null || data.overflow) {
      return;
    }
    data.received += bytes.byteLength;
    if (data.buffer.grow(data.received)) {
      data.chunks.push(bytes);
    } else {
      data.overflow = true;
      data.chunks = [];
      data.buffer.drop();
    }
  }

  async #endOfData(refusal: DataRefusal | null): Promise<void> {
    const data = this.#data as Data;
    const transaction = this.#transaction as Transaction;
    this.#data = null;
    try {
      if (refusal !== null) {
        this.#reply(dataRefusalReply(refusal));
      } else if (
        data.overflow ||
        !data.buffer.grow(data.received * ASSEMBLY_COPIES)
      ) {
        this.#reply(reply(452, "4.3.1", "Insufficient system storage"));
      } else {
        await this.#send(transaction, data.chunks);
      }
    } finally {
      data.buffer.release();
      this.#transaction = null;
    }
  }

  /** The end of DATA: the message prepared and put, then one `submit`. */
  async #send(transaction: Transaction, chunks: Uint8Array[]): Promise<void> {
    const caller = this.#caller as VerifiedCaller;
    const prepared = await prepareSubmission({
      bucket: this.#deps.bucket,
      chunks,
      mailFrom: transaction.from,
      now: Date.now(),
      rcptTo: transaction.rcpts.map((rcpt) => rcpt.email),
      resolveFrom: (address) => this.#resolveFrom(caller, transaction, address),
      transaction: `${this.#deps.sessionId}:${this.#transactions}`,
    });
    if ("reply" in prepared) {
      this.#reply(replyLine(prepared.reply));
      return;
    }
    await this.#submit(caller, transaction, prepared);
  }

  /** From's Account and its Identities, as `prepareSubmission` takes them. */
  async #resolveFrom(
    caller: VerifiedCaller,
    transaction: Transaction,
    address: string
  ): Promise<
    | { accountId: string; identities: SmtpPreflight["identities"] }
    | PrepareRefusal
    | null
  > {
    const accountId = await this.#sendingAccount(caller, address);
    if (accountId === null) {
      return null;
    }
    const preflight =
      accountId === transaction.accountId && transaction.preflight
        ? transaction.preflight
        : await this.#preflight(caller, accountId);
    return "refused" in preflight
      ? { reply: `${preflight.reply} ${preflight.description}` }
      : { accountId, identities: preflight.identities };
  }

  /**
   * One `submit`, sent again once with the same key when it fails without an answer; after the
   * second, the MIME is discarded and the client retries. `repairBlob` puts the bytes again first.
   */
  async #submit(
    caller: VerifiedCaller,
    transaction: Transaction,
    prepared: Prepared
  ): Promise<void> {
    const { accountId, mimeHash, size } = prepared;
    const op: SmtpOp = {
      contract: SMTP_CONTRACT,
      envelopeFrom: prepared.envelopeFrom,
      identityId: prepared.identityId,
      mailFrom: transaction.from,
      mailParameters: transaction.parameters,
      messageId: prepared.messageId,
      mimeHash,
      op: "submit",
      rcptTo: transaction.rcpts,
      size,
      submitKey: prepared.submitKey,
    };
    let result: SmtpResult;
    try {
      result = await this.#op(caller, accountId, op).catch((error: unknown) => {
        if (error instanceof UnansweredError) {
          return this.#op(caller, accountId, op);
        }
        throw error;
      });
    } catch (error) {
      if (error instanceof UnansweredError) {
        await this.#op(caller, accountId, {
          contract: SMTP_CONTRACT,
          mimeHash,
          op: "discard",
          size,
        }).catch(() => {
          // Unreachable: the object stays in R2 unreferenced, which the blob reconcile reports.
        });
      }
      throw error;
    }
    if ("refused" in result) {
      this.#reply(replyLine(`${result.reply} ${result.description}`));
      return;
    }
    const committed = result as { submissionId: string; repairBlob?: true };
    if (committed.repairBlob) {
      try {
        await blobAccess(this.#deps.bucket, accountId, Date.now).storeMessage(
          prepared.mime
        );
      } catch {
        // The client's retry is answered by the submitKey, with repairBlob again.
        throw new UnansweredError();
      }
    }
    this.#messages += 1;
    this.#deps.log({
      outcome: "smtpQueued",
      sessionId: this.#deps.sessionId,
      size,
      submissionId: committed.submissionId,
    });
    this.#reply(
      reply(250, "2.0.0", `Ok: queued as ${printable(committed.submissionId)}`)
    );
  }
}

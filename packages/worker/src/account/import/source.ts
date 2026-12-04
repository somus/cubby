// The old provider's mailbox as the pull import reads it, and its one implementation: imapflow 2.x
// over `connect()` of `cloudflare:sockets` (its sockets transport, not the runtime's `node:tls`),
// implicit TLS on port 993 with certificate validation (Workers cannot turn it off), LOGIN or
// AUTHENTICATE PLAIN, no IDLE and no logger. imapflow is loaded on the first login, not at isolate
// start.
/* oxlint-disable max-classes-per-file -- the session's two kinds of failure */
import { parseMessageIds } from "@cubby/mime";
import type { ImapFlow, MessageEnvelopeObject, SocketsConnect } from "imapflow";

import type { ListedFolder } from "./plan";

/** What one message's metadata FETCH returns. */
export interface MessageFacts {
  uid: number;
  flags: string[];
  internalDate: Date | string | null;
  /** RFC822.SIZE, as the server reports it; never trusted as a bound by itself. */
  size: number;
  /** The ENVELOPE's Subject, decoded and trimmed, whole. */
  subject: string | null;
  /** The ENVELOPE's Message-ID, without angle brackets. */
  messageId: string | null;
  /** The ENVELOPE's Date, as an ISO time; null when absent or unreadable. */
  sentAt: string | null;
}

export interface FolderState {
  uidValidity: number;
  exists: number;
}

/** One logged-in session; every FETCH set it is given is explicit, never open-ended. */
export interface ImportSource {
  folders: () => Promise<ListedFolder[]>;
  /**
   * Selects the folder read-only: its UIDVALIDITY, optional UIDNEXT and message count; null when it
   * no longer exists.
   */
  open: (folder: string) => Promise<FolderState | null>;
  /** UIDs after `lastUid` in a dense message-sequence window, ascending. */
  uids: (
    sequenceLow: number,
    sequenceHigh: number,
    lastUid: number
  ) => Promise<number[]>;
  /** `UID FETCH <set> (UID FLAGS INTERNALDATE RFC822.SIZE ENVELOPE)`. */
  describe: (uids: readonly number[]) => Promise<MessageFacts[]>;
  /** `UID FETCH <set> (UID BODY.PEEK[])`, one message at a time as they arrive. */
  bodies: (
    uids: readonly number[]
  ) => AsyncIterable<{ uid: number; source: Uint8Array }>;
  /**
   * `UID FETCH <uid> (UID BODY.PEEK[]<start.length>)`: at most `length` bytes of the message from
   * `start`, empty past its end; null when the server answered with no data for it.
   */
  chunk: (
    uid: number,
    start: number,
    length: number
  ) => Promise<Uint8Array | null>;
  /** Ends the session with LOGOUT. */
  close: () => Promise<void>;
  /** Drops the connection at once, failing whatever is in flight: a slice cut short. */
  abort: () => void;
}

export interface ImportLogin {
  host: string;
  port: number;
  username: string;
  password: string;
}

/**
 * A failure retrying will not mend: the provider refused the credentials for good, the host is
 * refused, or the stored password cannot be read. The Import fails with `type`.
 */
export class ImportFatalError extends Error {
  override readonly name = "ImportFatalError";
  readonly type: string;

  constructor(type: string, message: string) {
    super(message);
    this.type = type;
  }
}

/**
 * The server sent a literal, a line or a response over the session's bounds (`PHASES`, `MAX_LINE`). imapflow
 * ends the connection on it, so the slice reconnects and narrows the set down to the offender.
 */
export class ImportOversizeError extends Error {
  override readonly name = "ImportOversizeError";
}

const KIB = 1024;
const MIB = 1024 * KIB;

/** The largest body the grouped FETCH takes; a message declared larger streams in chunks. */
export const MAX_GROUPED = 8 * MIB;
/** One partial FETCH of a streamed message, and one R2 part: R2's minimum part size. */
export const CHUNK_BYTES = 5 * MIB;

/**
 * The session's bounds (imapflow defaults to 1 GiB for lines and literals and 2 GiB for responses).
 * A line is at most 256 KiB, which a LIST entry, an ENVELOPE or one SEARCH window never reaches;
 * imapflow turns every atom into an object of some 200 bytes (2.9.1, measured 2026-10-23: a 256 KiB
 * line of one-digit atoms peaks at 27 MiB of heap). Responses and literals are bounded per phase,
 * with the additional work bounds below.
 */
const MAX_LINE = 256 * KIB;

/**
 * Per phase, the most one response and one literal may hold: metadata and folder lists at most
 * 256 KiB (an ENVELOPE of some 2,500 addresses), a grouped message body `MAX_GROUPED` (a body is
 * one literal), one chunk of a streamed message `CHUNK_BYTES`, and a response a little more for its
 * framing. The bound on the response also bounds how many literals one response can hold.
 */
const PHASES = {
  body: { literal: MAX_GROUPED, response: MAX_GROUPED + MIB },
  chunk: { literal: CHUNK_BYTES, response: CHUNK_BYTES + 64 * KIB },
  small: { literal: 256 * KIB, response: 256 * KIB },
} as const;

/**
 * Non-literal framing one response may contain, even during a body FETCH. It holds a response to
 * some 131k tokens, so imapflow's own `maxResponseTokens` (1M by default, about 175 MiB of heap
 * in 2.9.1) is never what stops one. It also bounds how many literals a response holds: each
 * literal's `{n}` marker is framing, so 256 KiB allows some 37k of them, which imapflow parses in
 * linear time since 2.5.9 (GHSA-q347-wc7v-rfx2; 80k one-byte literals: 2.8 s in 2.5.8, 36 ms in
 * 2.9.1, measured 2026-10-23).
 */
const MAX_NON_LITERAL = 256 * KIB;
/** Bytes all responses to one metadata command may contain together. */
const MAX_METADATA_COMMAND = 512 * KIB;
/** TCP establishment plus the server's login exchange. */
const LOGIN_TIMEOUT = 60_000;

/** How long LOGOUT may take before the connection is dropped. */
const LOGOUT_TIMEOUT = 5000;

const OVERSIZE = new Set([
  "LiteralTooLarge",
  "ResponseTooLarge",
  "LineTooLarge",
]);

/** RFC 5530 codes that refuse the credentials themselves; any other refusal may pass. */
const REFUSED = new Set([
  "AUTHENTICATIONFAILED",
  "AUTHORIZATIONFAILED",
  "EXPIRED",
  "PRIVACYREQUIRED",
  "CONTACTADMIN",
]);

interface ImapErrorFields {
  code?: string;
  authenticationFailed?: boolean;
  serverResponseCode?: string;
  responseStatus?: string;
  responseText?: string;
  mailboxMissing?: boolean;
}

const fields = (error: unknown): ImapErrorFields =>
  typeof error === "object" && error !== null ? (error as ImapErrorFields) : {};

const escaped = (text: string): string =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const secretsOf = (
  login: Pick<ImportLogin, "username" | "password">
): string[] => [
  login.password,
  Buffer.from(login.password).toString("base64"),
  Buffer.from(`\0${login.username}\0${login.password}`).toString("base64"),
  Buffer.from(
    `${login.username}\0${login.username}\0${login.password}`
  ).toString("base64"),
];

/** A server's text for the Import's error: one line, at most 200 characters, never the password. */
const sanitize = (
  text: string,
  login: Pick<ImportLogin, "username" | "password">
): string => {
  let clean = text;
  for (const secret of secretsOf(login)) {
    if (secret) {
      clean = clean.replaceAll(
        new RegExp(escaped(secret), "giu"),
        "[password]"
      );
    }
  }
  return clean
    .replaceAll(
      // oxlint-disable-next-line no-control-regex -- control characters are what it removes
      /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]+/gu,
      " "
    )
    .trim()
    .slice(0, 200);
};

/** A refused login, with the server's own words: definite (`ImportFatalError`) or retried. */
const refusedLogin = (
  code: string | undefined,
  text: string | undefined,
  login: Pick<ImportLogin, "username" | "password">
): Error => {
  const said = sanitize(
    [code ? `[${code}]` : "", text ?? ""].filter(Boolean).join(" "),
    login
  );
  const message = `the server refused the login${said ? `: ${said}` : ""}`;
  if (REFUSED.has(code?.toUpperCase() ?? "")) {
    return new ImportFatalError("authenticationFailed", message);
  }
  return code === undefined
    ? Object.assign(new Error(message), { authenticationFailed: true })
    : Object.assign(new Error(message), { responseStatus: "NO" });
};

/** A NO or BAD that came without a tag, with the server's own words: a server error, retried. */
const taglessAnswer = (
  responseStatus: string | undefined,
  text: string | undefined,
  login: Pick<ImportLogin, "username" | "password">
): Error => {
  const status = responseStatus ?? "NO";
  const said = sanitize(text ?? "", login);
  return Object.assign(
    new Error(
      `the server answered ${status} without a tag${said ? `: ${said}` : ""}`
    ),
    { responseStatus: status }
  );
};

/**
 * A session error as the slice handles it: oversize, a definite refusal of the credentials
 * (`ImportFatalError`), another refused login with the server's own words (Gmail's `[ALERT]`
 * lines), a `NO` or `BAD` without a tag (a server error, even at login), or as it came.
 */
const classify = (
  error: unknown,
  login: Pick<ImportLogin, "username" | "password">
): unknown => {
  const {
    code,
    authenticationFailed,
    serverResponseCode,
    responseStatus,
    responseText,
  } = fields(error);
  if (code !== undefined && OVERSIZE.has(code)) {
    return new ImportOversizeError(
      error instanceof Error ? error.message : code
    );
  }
  // imapflow marks a login answered by any NO or BAD as refused, a tagless one too. A line without
  // a tag answers no command in particular, so it never counts toward the code-less refusal cap.
  if (code === "MissingTag") {
    return taglessAnswer(responseStatus, responseText, login);
  }
  if (authenticationFailed) {
    return refusedLogin(serverResponseCode, responseText, login);
  }
  if (error instanceof Error) {
    error.message = sanitize(error.message, login);
  }
  return error;
};

/** An explicit UID set, `1,2,5` (imapflow passes it through as given). */
const uidSet = (uids: readonly number[]): string => uids.join(",");

/** A Buffer's bytes as a Uint8Array, sharing its memory. */
const bytesOf = (buffer: Buffer): Uint8Array =>
  new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);

/**
 * imapflow reports a broken bound as an `error` event and rejects the pending command with a lost
 * connection; `Broken` keeps the event so the rejection is classified by its cause.
 */
interface Broken {
  error: unknown;
  login: Pick<ImportLogin, "username" | "password">;
}

const causeOf = (broken: Broken, error: unknown): unknown => {
  const { code } = fields(broken.error);
  return code !== undefined && OVERSIZE.has(code) ? broken.error : error;
};

const guarded = async <T>(
  broken: Broken,
  run: () => Promise<T>
): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    throw classify(causeOf(broken, error), broken.login);
  }
};

type Client = ImapFlow;

interface StreamBounds {
  checkResponseSize: (additionalBytes: number, peek?: boolean) => boolean;
  failStream: (error: Error) => false;
  literalWaiting: number;
  maxLiteralSize: number;
  maxResponseSize: number;
  state: number;
}

interface PhaseControl {
  /**
   * Sets the response and literal bounds for the next command, from when it is written. imapflow
   * 2.12.2 (pinned exactly) reads them from its stream on every response, so they can change between
   * commands.
   */
  set: (name: keyof typeof PHASES) => void;
}

/** Extra containment around imapflow 2.12.2's stream hook and command writer, pinned by bun.lock. */
const installBounds = (client: Client): PhaseControl => {
  const stream = (client as unknown as { streamer: StreamBounds }).streamer;
  const check = stream.checkResponseSize.bind(stream);
  let phaseName: keyof typeof PHASES = "small";
  let commandBytes = 0;
  let nonLiteralBytes = 0;
  stream.checkResponseSize = (additionalBytes, peek) => {
    const marker = stream.state === 2;
    const literal = marker ? stream.literalWaiting : 0;
    const framing = Math.max(0, additionalBytes - literal);
    const nextNonLiteral = nonLiteralBytes + framing;
    const nextCommand = commandBytes + additionalBytes;
    if (
      nextNonLiteral > MAX_NON_LITERAL ||
      (phaseName === "small" && nextCommand > MAX_METADATA_COMMAND)
    ) {
      return stream.failStream(
        Object.assign(
          new Error("the server's response broke the import bounds"),
          {
            code: "ResponseTooLarge",
          }
        )
      );
    }
    const accepted = check(additionalBytes, peek);
    if (accepted && !peek) {
      commandBytes = nextCommand;
      nonLiteralBytes = nextNonLiteral;
      // A non-marker line completes this response. Command bytes deliberately continue.
      if (stream.state !== 2) {
        nonLiteralBytes = 0;
      }
    }
    return accepted;
  };
  // The bounds change when imapflow writes the next command, not when it is asked for: a FETCH the
  // slice stopped reading early (a group's budget filled, or the slice ended on a login the turn
  // shares) is still being read and dropped until its tagged answer, and its bodies must not meet
  // the next command's metadata bounds. imapflow writes one command at a time, after the previous
  // one's tagged answer.
  const sender = client as unknown as { send: (data: unknown) => unknown };
  const send = sender.send.bind(client);
  let next: keyof typeof PHASES = phaseName;
  sender.send = (data) => {
    phaseName = next;
    commandBytes = 0;
    nonLiteralBytes = 0;
    stream.maxLiteralSize = PHASES[next].literal;
    stream.maxResponseSize = PHASES[next].response;
    return send(data);
  };
  return {
    set: (name) => {
      next = name;
    },
  };
};

/**
 * The ENVELOPE's Message-ID, Date and Subject as the store keeps an Email's: the id without angle
 * brackets, the Date as an ISO time (null when imapflow could not read it), the decoded Subject
 * trimmed.
 */
const envelopeFacts = (
  envelope: MessageEnvelopeObject = {}
): Pick<MessageFacts, "messageId" | "sentAt" | "subject"> => ({
  messageId: parseMessageIds(envelope.messageId ?? null)[0] ?? null,
  sentAt: envelope.date instanceof Date ? envelope.date.toISOString() : null,
  subject: envelope.subject?.trim() ?? null,
});

/**
 * Facts read for a batch. `X-GM-LABELS` is not fetched: reading each label's folder and merging the
 * duplicates yields the same Mailboxes.
 */
const describeWith = async (
  client: Client,
  uids: readonly number[]
): Promise<MessageFacts[]> => {
  const facts: MessageFacts[] = [];
  for await (const message of client.fetch(
    uidSet(uids),
    { envelope: true, flags: true, internalDate: true, size: true, uid: true },
    { uid: true }
  )) {
    facts.push({
      ...envelopeFacts(message.envelope),
      flags: [...(message.flags ?? [])],
      internalDate: message.internalDate ?? null,
      size: message.size ?? 0,
      uid: message.uid,
    });
  }
  return facts;
};

/**
 * Requests per chunk when the answer is empty or belongs to another request, as in imapflow's
 * `download()` (`MAX_FETCH_ATTEMPTS`).
 */
const CHUNK_ATTEMPTS = 3;

/** A partial FETCH's bytes, `empty` with no answer, or `foreign` when it starts elsewhere. */
const answerAt = (
  response: Awaited<ReturnType<Client["fetchOne"]>>,
  start: number
): Uint8Array | "empty" | "foreign" => {
  if (!response) {
    return "empty";
  }
  const origin = (
    response as { partialOrigins?: Map<string, number> }
  ).partialOrigins?.get("");
  if (origin !== undefined && origin !== start) {
    return "foreign";
  }
  return response.source ? bytesOf(response.source) : new Uint8Array();
};

const foreignAnswers = (): never => {
  throw Object.assign(
    new Error("the server kept answering with data of another request"),
    { responseStatus: "NO" }
  );
};

/**
 * One partial FETCH with the guards of imapflow's `download()` (`fetchExpected`), which cannot be
 * used itself: it ends a message at twice its RFC822.SIZE, while an understated message is exactly
 * what the narrowing streams. Apache James now and then writes an answer after its tagged OK, so the
 * data of one request shows up in the answer to the next: an answer whose range starts elsewhere is
 * dropped and the request repeated, and so is an empty one, as the late data arrives with the
 * repeat. `fetchOne` already drops a row of another UID. An answer without its origin is taken as
 * it is: some servers leave it out. A message that stays empty is gone, unless the connection is.
 */
const chunkWith = async (
  client: Client,
  uid: number,
  start: number,
  length: number
): Promise<Uint8Array | null> => {
  for (let attempt = 1; ; attempt += 1) {
    const answer = answerAt(
      // oxlint-disable-next-line no-await-in-loop -- a repeat follows the answer it replaces
      await client.fetchOne(
        String(uid),
        { source: { maxLength: length, start }, uid: true },
        { uid: true }
      ),
      start
    );
    if (answer instanceof Uint8Array) {
      return answer;
    }
    if (answer === "empty" && !client.usable) {
      throw new Error("the IMAP connection closed during a chunk FETCH");
    }
    if (attempt >= CHUNK_ATTEMPTS) {
      return answer === "empty" ? null : foreignAnswers();
    }
  }
};

const openWith = async (
  client: Client,
  control: PhaseControl,
  folder: string
): Promise<FolderState | null> => {
  control.set("small");
  try {
    const mailbox = await client.mailboxOpen(folder, { readOnly: true });
    return {
      exists: mailbox.exists,
      uidValidity: Number(mailbox.uidValidity),
    };
  } catch (error) {
    if (fields(error).mailboxMissing) {
      return null;
    }
    throw error;
  }
};

const mailboxChanged = (): Error =>
  Object.assign(
    new Error("the mailbox changed while its sequence windows were read"),
    { responseStatus: "NO" }
  );

const sourceOf = (
  client: Client,
  control: PhaseControl,
  broken: Broken,
  logoutTimeout: number
): ImportSource => {
  let generation = 0;
  let selectedGeneration = 0;
  // An expunge shifts sequence numbers, so a window read across one is refused (`mailboxChanged`)
  // and the next slice restarts above the folder's committed `lastUid`.
  client.on("expunge", () => {
    generation += 1;
  });
  return {
    abort: () => {
      client.close();
    },
    bodies: async function* bodies(uids) {
      control.set("body");
      try {
        for await (const message of client.fetch(
          uidSet(uids),
          { source: true, uid: true },
          { uid: true }
        )) {
          if (message.source) {
            yield { source: bytesOf(message.source), uid: message.uid };
          }
        }
      } catch (error) {
        throw classify(causeOf(broken, error), broken.login);
      }
    },
    chunk: (uid, start, length) => {
      control.set("chunk");
      return guarded(broken, () => chunkWith(client, uid, start, length));
    },
    close: async () => {
      const timer = setTimeout(() => client.close(), logoutTimeout);
      try {
        await client.logout();
      } catch {
        client.close();
      } finally {
        clearTimeout(timer);
      }
    },
    describe: (uids) => {
      control.set("small");
      return guarded(broken, () => describeWith(client, uids));
    },
    folders: () =>
      guarded(broken, async () => {
        control.set("small");
        const listed = await client.list();
        return listed.map((entry) => ({
          delimiter: entry.delimiter,
          flags: [...entry.flags],
          path: entry.path,
          specialUse: entry.specialUse ?? null,
        }));
      }),
    open: (folder) =>
      guarded(broken, async () => {
        const opened = await openWith(client, control, folder);
        selectedGeneration = generation;
        return opened;
      }),
    uids: (sequenceLow, sequenceHigh, lastUid) => {
      control.set("small");
      return guarded(broken, async () => {
        if (generation !== selectedGeneration) {
          throw mailboxChanged();
        }
        const found = await client.search(
          { seq: `${sequenceLow}:${sequenceHigh}`, uid: `${lastUid + 1}:*` },
          { uid: true }
        );
        // imapflow answers a SEARCH refused with NO or BAD with false; any other failure (a broken
        // bound, a lost connection, a throttled command) rejects and is classified as it came.
        if (!Array.isArray(found)) {
          throw Object.assign(new Error("the server's SEARCH failed"), {
            responseStatus: "NO",
          });
        }
        if (generation !== selectedGeneration) {
          throw mailboxChanged();
        }
        return found.filter((uid) => uid > lastUid).toSorted((a, b) => a - b);
      });
    },
  };
};

/**
 * Connects and logs in. A definite refusal of the credentials throws `ImportFatalError`; a refusal
 * without one of those codes (a busy server, too many connections) throws as it came, for a retry.
 */
export const imapSource = async (
  login: ImportLogin,
  options: {
    /** `connect` of `cloudflare:sockets`; Node tests pass one over `node:net`. */
    connect: SocketsConnect;
    signal?: AbortSignal;
    /**
     * Tests only: false opens the socket in `starttls` mode, cleartext as long as nothing upgrades
     * it, to an in-process fake server that offers no STARTTLS. The Worker always uses TLS.
     */
    secure?: boolean;
    connectTimeout?: number;
    logoutTimeout?: number;
  }
): Promise<ImportSource> => {
  const { createSocketsTransport, ImapFlow } = await import("imapflow");
  const client = new ImapFlow({
    auth: { pass: login.password, user: login.username },
    clientInfo: { name: "cubby", vendor: "cubby" },
    connectionTimeout: 30_000,
    disableAutoIdle: true,
    disableCompression: true,
    greetingTimeout: 30_000,
    host: login.host,
    logger: false,
    maxLineLength: MAX_LINE,
    maxLiteralSize: PHASES.small.literal,
    maxResponseSize: PHASES.small.response,
    port: login.port,
    secure: options.secure ?? true,
    socketTimeout: 60_000,
    transport: createSocketsTransport(options.connect),
  });
  const control = installBounds(client);
  // An error event with no listener would be thrown from the socket's handler instead.
  const broken: Broken = { error: null, login };
  client.on("error", (error: unknown) => {
    broken.error = error;
  });
  const abort = () => client.close();
  if (options.signal?.aborted) {
    abort();
    throw new Error("the IMAP login was aborted");
  }
  options.signal?.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // oxlint-disable-next-line promise/avoid-new -- rejected by the login timer
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        client.close();
        reject(new Error("the IMAP login did not finish before its deadline"));
      }, options.connectTimeout ?? LOGIN_TIMEOUT);
    });
    await Promise.race([client.connect(), timeout]);
  } catch (error) {
    client.close();
    throw classify(causeOf(broken, error), login);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
  return sourceOf(
    client,
    control,
    broken,
    options.logoutTimeout ?? LOGOUT_TIMEOUT
  );
};

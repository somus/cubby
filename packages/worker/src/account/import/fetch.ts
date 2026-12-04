/* oxlint-disable max-classes-per-file, no-await-in-loop -- the fetch consumes one ordered IMAP stream */
// What one group of a pull-import batch reads: which UIDs to fetch, in groups bounded by the bytes
// the server declares, then the bodies themselves, bounded again by the bytes that actually arrive
// and by the memory the parsed records hold, because a server's RFC822.SIZE is only its word.
import { settleParse, takeParse } from "@cubby/jmap";
import type { ParseAllowance } from "@cubby/jmap";
import { parseDelivery } from "@cubby/mime";
import type { HeldMessage, ImportedMessage } from "@cubby/store";

import { raceTimer } from "../../timeout";
import { keywordsFromFlags, receivedAtOf } from "./plan";
import { RECORD_BUDGET, retainedBytes } from "./prepare";
import { MAX_GROUPED } from "./source";
import type { ImportSource } from "./source";

/**
 * Raw bytes one group holds at most. A message declared larger, over `MAX_GROUPED`, is a group
 * alone and streams.
 */
const GROUP_BYTES = MAX_GROUPED;
/**
 * R2 writes in flight at once. An invocation has at most 6 connections waiting for response headers
 * and the IMAP socket holds one. A put queued for a connection is already racing its
 * `transferDeadline`, so writes past the 5 left would stall out in the queue.
 */
const PUTS_IN_FLIGHT = 5;

/**
 * One UID of a batch: a message to fetch, one skipped from its metadata alone, or one the Account
 * already holds, whose body is not fetched.
 */
export type Entry =
  | {
      uid: number;
      size: number;
      keywords: string[];
      receivedAt: string | null;
      subject: string | null;
      /** What an Email that holds it would match, when it has a Message-ID and an INTERNALDATE. */
      match: HeldMessage | null;
    }
  | Extract<ImportedMessage, { skipped: string } | { held: HeldMessage }>;

export type Wanted = Extract<Entry, { keywords: string[] }>;

/** The most characters of a Subject a skipped message is named by. */
const NAMED_SUBJECT = 200;

/** One batch's UIDs from their metadata: skipped when gone, `\Deleted` or declared over `limit`. */
export const entriesOf = async (
  source: ImportSource,
  uids: readonly number[],
  limit: number
): Promise<Entry[]> => {
  const described = await source.describe(uids);
  const facts = new Map(described.map((fact) => [fact.uid, fact]));
  return uids.map((uid): Entry => {
    const fact = facts.get(uid);
    if (!fact) {
      return { skipped: "expunged", uid };
    }
    const { deleted, keywords } = keywordsFromFlags(fact.flags);
    const subject = fact.subject?.slice(0, NAMED_SUBJECT) ?? null;
    if (deleted) {
      return { size: fact.size, skipped: "deleted", subject, uid };
    }
    if (fact.size > limit) {
      return { size: fact.size, skipped: "tooLarge", subject, uid };
    }
    const receivedAt = receivedAtOf(fact.internalDate);
    return {
      keywords,
      match:
        fact.messageId === null || receivedAt === null
          ? null
          : {
              messageId: fact.messageId,
              receivedAt,
              sentAt: fact.sentAt,
              size: fact.size,
              subject: fact.subject,
            },
      receivedAt,
      size: fact.size,
      subject,
      uid,
    };
  });
};

/** Consecutive entries whose declared sizes together stay within `GROUP_BYTES`. */
export const groupsOf = (entries: readonly Entry[]): Entry[][] => {
  const groups: Entry[][] = [];
  let current: Entry[] = [];
  let bytes = 0;
  for (const entry of entries) {
    if ("keywords" in entry && bytes > 0 && bytes + entry.size > GROUP_BYTES) {
      groups.push(current);
      current = [];
      bytes = 0;
    }
    current.push(entry);
    if ("keywords" in entry) {
      bytes += entry.size;
    }
  }
  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
};

export interface FetchDeps {
  now: () => number;
  /** Stop waiting for another body at this absolute time. */
  deadline: number;
  /**
   * Writes a message under its content hash; `put` is false when an Email already held it.
   * `listed` hears the hash before the write starts, so the object gets its cleanup row even when
   * the write never settles.
   */
  storeMessage: (
    raw: Uint8Array,
    listed: (hash: string) => void
  ) => Promise<{ hash: string; size: number; put: boolean }>;
  /** Tests only: the writes' deadline in milliseconds (`PUT_DEADLINE`). */
  putDeadline?: number;
  /** What the slice may still parse (ADR 0047, ADR 0050), taken by each body before it is parsed. */
  parses: ParseAllowance;
}

/**
 * Where a slice's time went, for its log: waiting on the IMAP server for bodies, and on R2 for
 * writes. The parse is not timed: a Worker's clock does not advance while code runs, so its CPU
 * shows up in the wait measured next.
 */
export interface Phases {
  fetchMs: number;
  /** Body bytes received. */
  fetchedBytes: number;
  putMs: number;
}

/**
 * How long the R2 writes of a group may take to settle once its bodies are in, like
 * `PREPARE_DEADLINE` for `Email/import`: past it the group fails, its lease is released and the
 * objects it listed get their cleanup rows.
 */
const PUT_DEADLINE = 20_000;

const TIMED_OUT = Symbol("timed out");

/** Resolves false after `ms`, unless `promise` settles first (true). */
const within = async (
  promise: Promise<unknown>,
  ms: number
): Promise<boolean> => (await raceTimer(promise, ms, TIMED_OUT)) !== TIMED_OUT;

/** What a group's fetch produced: the messages to commit, and the entries left for another group. */
export interface Fetched {
  messages: ImportedMessage[];
  rest: Entry[];
  /** R2 writes made. */
  puts: number;
  /** A body arrived that the parse allowance could not take: the slice parses no more. */
  spent: boolean;
}

/** No body arrived before the slice's fetch deadline; the connection was dropped. */
export class ImportTooSlowError extends Error {
  override readonly name = "ImportTooSlowError";
}

const nextBefore = <T>(
  next: Promise<IteratorResult<T>>,
  milliseconds: number
): Promise<IteratorResult<T> | null> => raceTimer(next, milliseconds, null);

/** Splits the group at the first message that did not arrive because a budget ran out. */
const cut = (
  group: readonly Entry[],
  fetched: ReadonlyMap<number, ImportedMessage>,
  stopped: boolean
): { messages: ImportedMessage[]; rest: Entry[] } => {
  const messages: ImportedMessage[] = [];
  for (const [at, entry] of group.entries()) {
    const got = fetched.get(entry.uid);
    if (got) {
      messages.push(got);
    } else if (!("keywords" in entry)) {
      messages.push(entry);
    } else if (stopped) {
      return { messages, rest: group.slice(at) };
    } else {
      messages.push({
        skipped: "expunged",
        subject: entry.subject,
        uid: entry.uid,
      });
    }
  }
  return { messages, rest: [] };
};

/** The hash a write stored under, or its failure. */
const hashOf = async (stored: Promise<{ hash: string }>): Promise<string> => {
  const { hash } = await stored;
  return hash;
};

/** One group's fetch: the bodies taken so far, the parses and writes in flight and the budgets held. */
class GroupFetch {
  readonly fetched = new Map<number, ImportedMessage>();
  /**
   * Writes in flight, each with its parse, by a key of their own: a UID the server sends twice cannot
   * hide one.
   */
  readonly #inFlight = new Map<number, Promise<void>>();
  /** Parses waiting for their body's hash, by the same keys. */
  readonly #parsing = new Map<number, Promise<void>>();
  /** UIDs taken, so a UID sent twice is taken once. */
  readonly #taken = new Set<number>();
  readonly #deps: FetchDeps;
  readonly #phases: Phases;
  readonly #written: { hash: string; size: number }[];
  #next = 0;
  puts = 0;
  #raw = 0;
  #records = 0;
  failure: unknown = null;
  /** A body the parse allowance could not take arrived; it and the rest are left. */
  spent = false;

  constructor(
    deps: FetchDeps,
    phases: Phases,
    written: { hash: string; size: number }[]
  ) {
    this.#deps = deps;
    this.#phases = phases;
    this.#written = written;
  }

  /** A budget ran out or a write failed: take no further body. */
  get stopped(): boolean {
    return (
      this.spent || this.#raw >= GROUP_BYTES || this.#records >= RECORD_BUDGET
    );
  }

  /**
   * Takes one body, ignored when its UID was taken already, else written and parsed. The body
   * phase's literal bound holds it to `MAX_GROUPED`. Its parse bound is taken from the allowance
   * first, once the parses in flight gave back what they did not use if need be; a body the
   * allowance cannot take is left, and the group stops there. It waits for a write only once
   * `PUTS_IN_FLIGHT` are in flight; the parses never wait for the writes.
   */
  async take(entry: Wanted, raw: Uint8Array): Promise<void> {
    if (this.#taken.has(entry.uid)) {
      return;
    }
    let bound = takeParse(this.#deps.parses, raw.byteLength, true);
    if (bound === null && this.#parsing.size > 0) {
      await this.#waitParses();
      bound = takeParse(this.#deps.parses, raw.byteLength, true);
    }
    if (bound === null) {
      this.spent = true;
      return;
    }
    this.#taken.add(entry.uid);
    this.#raw += raw.byteLength;
    const key = this.#next;
    this.#next += 1;
    this.#inFlight.set(key, this.#handle(entry, raw, key, bound));
    if (this.#inFlight.size >= PUTS_IN_FLIGHT) {
      await this.#wait(Promise.race(this.#inFlight.values()));
    }
  }

  /** Waits for every write in flight, at most `PUT_DEADLINE`. */
  async settle(): Promise<void> {
    await this.#wait(Promise.all(this.#inFlight.values()));
  }

  /** Waits for the parses in flight, at most `PUT_DEADLINE`; not write time, so not in `putMs`. */
  async #waitParses(): Promise<void> {
    const deadline = this.#deps.putDeadline ?? PUT_DEADLINE;
    if (!(await within(Promise.all(this.#parsing.values()), deadline))) {
      this.failure ??= new Error(
        `Parses waiting for their bodies' hashes did not finish within ${deadline / 1000} s`
      );
    }
  }

  async #wait(writes: Promise<unknown>): Promise<void> {
    const deadline = this.#deps.putDeadline ?? PUT_DEADLINE;
    const at = this.#deps.now();
    const settled = await within(writes, deadline);
    this.#phases.putMs += this.#deps.now() - at;
    if (!settled) {
      this.failure ??= new Error(
        `R2 writes did not settle within ${deadline / 1000} s`
      );
    }
  }

  /**
   * Writes the body and parses it once its hash is known, before the write settles: the parse
   * gives back its allowance and counts its record while R2 still holds the write. It settles once
   * both have.
   */
  async #handle(
    entry: Wanted,
    raw: Uint8Array,
    key: number,
    bound: number
  ): Promise<void> {
    try {
      // Promise.withResolvers is ES2024, past the packages' lib.
      let heard: ((hash: string) => void) | null = null;
      // oxlint-disable-next-line promise/avoid-new -- settled when the write lists its hash
      const listed = new Promise<string>((resolve) => {
        heard = resolve;
      });
      const stored = this.#deps.storeMessage(raw, (hash) => {
        this.#written.push({ hash, size: raw.byteLength });
        heard?.(hash);
      });
      const parsed = this.#parse(
        entry,
        raw,
        key,
        bound,
        Promise.race([listed, hashOf(stored)])
      );
      this.#parsing.set(key, parsed);
      const [write] = await Promise.allSettled([stored, parsed]);
      if (write.status === "rejected") {
        throw write.reason;
      }
      this.puts += Number(write.value.put);
    } catch (error) {
      this.failure ??= error;
    } finally {
      this.#inFlight.delete(key);
    }
  }

  async #parse(
    entry: Wanted,
    raw: Uint8Array,
    key: number,
    bound: number,
    hash: Promise<string>
  ): Promise<void> {
    try {
      const blobId = await hash;
      const receivedAt =
        entry.receivedAt ??
        new Date(Math.floor(this.#deps.now() / 1000) * 1000).toISOString();
      const record = parseDelivery(
        raw,
        { from: null, to: null },
        blobId,
        receivedAt,
        { trustAuth: false }
      );
      settleParse(this.#deps.parses, bound, record, true);
      this.#records += retainedBytes(record);
      this.fetched.set(entry.uid, {
        keywords: entry.keywords,
        record,
        uid: entry.uid,
      });
    } catch (error) {
      this.failure ??= error;
    } finally {
      this.#parsing.delete(key);
    }
  }
}

/** Takes bodies until the stream ends, a group budget fills, a write fails or the deadline passes. */
const receiveBodies = async (
  deps: FetchDeps,
  source: ImportSource,
  wanted: ReadonlyMap<number, Wanted>,
  run: GroupFetch,
  phases: Phases
): Promise<boolean> => {
  if (wanted.size === 0) {
    return false;
  }
  const bodies = source.bodies([...wanted.keys()]);
  const iterator = bodies[Symbol.asyncIterator]();
  while (!run.stopped && run.failure === null) {
    const at = deps.now();
    const next = await nextBefore(iterator.next(), deps.deadline - at);
    phases.fetchMs += deps.now() - at;
    if (next === null) {
      source.abort();
      return true;
    }
    if (next.done) {
      return false;
    }
    phases.fetchedBytes += next.value.source.byteLength;
    const entry = wanted.get(next.value.uid);
    if (entry) {
      await run.take(entry, next.value.source);
    }
  }
  // The loop stopped with the iterator at a yield, before the set ended. imapflow runs one command
  // at a time and reads a FETCH's next response only once the iterator asks for it, so a FETCH left
  // open would hold the session for good. Ending the iterator resolves at once; imapflow then reads
  // and drops the rest of the set before the next command runs, within the body phase's size bounds
  // (the session changes them only as it writes that command) and that command's time bounds: the
  // next group's fetch deadline, or the slice's hard abort.
  await iterator.return?.();
  return false;
};

/**
 * Fetches a group's bodies, writing each to R2 with at most `PUTS_IN_FLIGHT` writes in flight while
 * the next is read, and parses each as an import (no envelope, no trusted authentication results)
 * once its hash is known. It stops taking bodies once those it holds pass `GROUP_BYTES` of raw bytes
 * or `RECORD_BUDGET` of parsed records; a record counts once parsed, so the bodies still hashing,
 * `PUTS_IN_FLIGHT` at most, can take the records past it. A
 * body over `MAX_GROUPED`, whatever the server declared, breaks the session's bound instead
 * (`ImportOversizeError`), for the narrowing. When no body
 * arrives before the deadline it throws `ImportTooSlowError`, or with `skipSlow` skips the group's
 * first message as `tooSlow` and leaves the rest. Every object written is listed in `written` before
 * its write starts; the writes in flight settle, or reach `PUT_DEADLINE`, before it returns or throws.
 */
export const fetchGroup = async (
  deps: FetchDeps,
  source: ImportSource,
  group: readonly Entry[],
  written: { hash: string; size: number }[],
  skipSlow: boolean,
  phases: Phases
): Promise<Fetched> => {
  const wanted = new Map(
    group.flatMap((entry) =>
      "keywords" in entry ? [[entry.uid, entry] as const] : []
    )
  );
  const run = new GroupFetch(deps, phases, written);
  let timedOut = false;
  try {
    timedOut = await receiveBodies(deps, source, wanted, run, phases);
  } finally {
    await run.settle();
  }
  if (run.failure !== null) {
    throw run.failure;
  }
  if (timedOut && run.fetched.size === 0) {
    const [first] = wanted.values();
    if (!(skipSlow && first)) {
      throw new ImportTooSlowError(
        "no message body arrived before the slice deadline"
      );
    }
    run.fetched.set(first.uid, {
      size: first.size,
      skipped: "tooSlow",
      subject: first.subject,
      uid: first.uid,
    });
  }
  return {
    ...cut(group, run.fetched, timedOut || run.stopped),
    puts: run.puts,
    spent: run.spent,
  };
};

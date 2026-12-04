// Email/import's R2 work, done before the Account's serialised section: Upload reads and
// content-hash writes run concurrently and each message is parsed, so the store commits that
// follow, in creation order, hold the Account only for the commits. The Account runs one
// preparation at a time, under its import lease (ADR 0016, docs/adr/0016-import-bounds.md), so the
// budgets below bound the whole Account, not just one request. An Upload over the buffered limit is
// streamed (`BlobAccess.streamUpload`), alone; one that cannot be prepared is refused by the
// commit, never streamed in the queue. Email/import's commit, in @cubby/jmap, takes the result
// through `AccountBinding.preparedImports`.
import {
  emailHolding,
  ImportItem,
  importLimit,
  jmapError,
  MAX_BUFFERED,
  overQuota,
  parseAllowance,
  parseSpent,
  pastImportLimit,
  retryLater,
  settleParse,
  streamRefusal,
  takeParse,
  UNPLANNABLE,
} from "@cubby/jmap";
import type {
  AccountBinding,
  BlobAccess,
  JmapError,
  Limits,
  ParseAllowance,
  PreparedImports,
  PreparedMessage,
  StreamedMessage,
} from "@cubby/jmap";
import { parseDelivery } from "@cubby/mime";
import { Result } from "@cubby/result";
import type {
  AccountStore,
  CopyIn,
  Db,
  ImapViewer,
  Letters,
  QuotaBudget,
} from "@cubby/store";

import { revivedDeleted } from "../blob-holds";

const MIB = 1024 * 1024;
/** R2 operations in flight at once: a Worker invocation holds at most 6 open connections. */
const CONCURRENCY = 6;
/**
 * Upload bytes read at once: one message at the buffered limit. A streamed Upload counts as all of
 * it, so it runs alone and its chunks, retained text and parse state are the only large ones.
 */
const BYTES_IN_FLIGHT = MAX_BUFFERED;
/**
 * Parsed records kept for the commits, counted as `retainedBytes`. A record that would pass it is
 * not kept, and no creation starts once it is reached: the commit does those creations itself.
 */
export const RECORD_BUDGET = 16 * MIB;
/**
 * What `retainedBytes` counts for each object or array, each slot in one, and each string besides
 * its characters. Set from V8 heap measurements of the smallest and most object-heavy records (a
 * one-line message, a 64-deep multipart), so that the count is never below the heap they take.
 */
const OBJECT_BYTES = 80;
const SLOT_BYTES = 16;
const STRING_BYTES = 32;
/**
 * How long a prepared write is trusted. A content-root row is never due for deletion sooner than an
 * hour after it is written, so the blob delete job cannot remove a fresh write within this time.
 */
const MAX_AGE = 30 * 60_000;

/**
 * At least the memory a parsed record holds: each string at two bytes a character, as UTF-16 (V8
 * keeps a Latin-1 string in one), plus a fixed size per string, object and array and per slot in
 * one. Every string, address and body part is counted, not only the header and text.
 */
export const retainedBytes = (value: unknown): number => {
  let bytes = 0;
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === "string") {
      bytes += STRING_BYTES + 2 * next.length;
    } else if (typeof next === "object" && next !== null) {
      const entries = Object.values(next);
      bytes += OBJECT_BYTES + SLOT_BYTES * entries.length;
      for (const entry of entries) {
        pending.push(entry);
      }
    }
  }
  return bytes;
};

/** One distinct Upload content to read; `blobIds` are the Uploads that carry it. */
interface Task {
  blobIds: string[];
  sha256: string;
  size: number;
  /**
   * False when a content root already holds the hash: the object is in R2 and kept; "scratch" for a
   * sharee's APPEND of such a hash, written to a scratch key so it takes a write's time.
   */
  write: boolean | "scratch";
  /** Over the buffered limit: streamed, alone. */
  streamed: boolean;
  /** A streamed hash every root holds at zero refs: written again, so the commit can revive it. */
  revive: boolean;
}

/**
 * Why a planned creation over the buffered limit has no prepared message when nothing recorded a
 * reason: the preparation stopped at its deadline or record budget before this Upload started.
 */
const NOT_PREPARED = retryLater(
  "a message over 16 MiB is imported only when prepared before the commits, and this one was not"
);

/**
 * The preparation of a request that waited `LEASE_WAIT` for the Account's import lease and runs
 * unprepared: it holds nothing, and refuses every creation over the buffered limit retryably.
 */
export const LEASE_WAITED_OUT: PreparedImports = {
  refusal: () =>
    retryLater("the Account was preparing another import for 30 seconds"),
  // oxlint-disable-next-line unicorn/no-useless-undefined -- no prepared message
  take: () => undefined,
  written: [],
};

/** The `emails` of one Email/import call on this Account within the soft limit, or null. */
const importEmails = (
  call: unknown,
  accountId: string,
  limits: Limits
): object | null => {
  if (!Array.isArray(call) || call[0] !== "Email/import") {
    return null;
  }
  const args = call[1] as { accountId?: unknown; emails?: unknown } | null;
  if (
    args?.accountId !== accountId ||
    typeof args.emails !== "object" ||
    args.emails === null ||
    Object.keys(args.emails).length > limits.maxImport
  ) {
    return null;
  }
  return args.emails;
};

/** A literal Upload blobId to plan; `pending` when a Mailbox is a `#creationId` of the request. */
interface Planned {
  blobId: string;
  pending: boolean;
}

/** The literal Upload blobId of one creation into known or created Mailboxes, or null. */
const literalUpload = (
  value: unknown,
  mailboxes: ReadonlySet<string>
): Planned | null => {
  const item = ImportItem.safeParse(value);
  // A `#creationId` blob or Mailbox is known only once the request runs.
  if (!item.success || !item.data.blobId.startsWith("u")) {
    return null;
  }
  const ids = Object.keys(item.data.mailboxIds);
  return ids.every((id) => mailboxes.has(id) || id.startsWith("#"))
    ? {
        blobId: item.data.blobId,
        pending: ids.some((id) => !mailboxes.has(id)),
      }
    : null;
};

/** The literal Upload blobIds of this Account's Email/import calls, in creation order. */
const importedUploads = (
  request: unknown,
  binding: Pick<AccountBinding, "accountId" | "store">,
  limits: Limits
): Planned[] => {
  const calls = (request as { methodCalls?: unknown } | null)?.methodCalls;
  if (!Array.isArray(calls)) {
    return [];
  }
  const items = calls.flatMap((call) =>
    Object.values(importEmails(call, binding.accountId, limits) ?? {})
  );
  if (items.length === 0) {
    return [];
  }
  const mailboxes = new Set(binding.store.listMailboxes().map((m) => m.id));
  return items.flatMap((value) => literalUpload(value, mailboxes) ?? []);
};

/**
 * The task of an Upload whose hash no earlier one planned, by the hash's status, or null: a hash
 * at zero refs that the commit can do itself, a streamed one an Email holds, which the commit
 * answers `alreadyExists` unread, or a new one past the soft limit.
 */
const newTask = (
  blobId: string,
  upload: { sha256: string; size: number },
  binding: Pick<AccountBinding, "db" | "store">,
  budget: QuotaBudget
): Task | null => {
  const streamed = upload.size > MAX_BUFFERED;
  const status = binding.store.blobStatus(upload.sha256);
  const skipped = streamed
    ? status === "referenced" &&
      emailHolding(binding.db, upload.sha256) !== null
    : status === "unreferenced";
  if (skipped) {
    return null;
  }
  if (status === null) {
    if (!budget.fits(upload.size)) {
      return null;
    }
    budget.add(upload.size);
  }
  return {
    blobIds: [blobId],
    revive: status === "unreferenced",
    sha256: upload.sha256,
    size: upload.size,
    streamed,
    write: status !== "referenced",
  };
};

/**
 * Plans the reads from the store alone, before any I/O: each Upload's recorded size and hash, the
 * hash's status, and the quota. One task per distinct hash, so no key is written twice at once. A
 * hash at zero refs is left to the commit, which runs where the blob delete job cannot interleave;
 * a streamed one, which the commit cannot do, is written again and its row revived there. A
 * creation into a Mailbox the request creates is prepared only when streamed, for the same reason.
 */
const plan = (
  uploads: readonly Planned[],
  binding: Pick<AccountBinding, "db" | "store">,
  now: number,
  limit: number
): Task[] => {
  const { store } = binding;
  const budget = store.quotaBudget();
  const tasks = new Map<string, Task>();
  const seen = new Set<string>();
  for (const { blobId, pending } of uploads) {
    const upload = seen.has(blobId) ? null : store.upload(blobId, now);
    seen.add(blobId);
    // Past the import limit the commit answers tooLarge unread; a buffered creation into a
    // Mailbox the request creates is left to the commit.
    if (
      !upload ||
      upload.size > limit ||
      (pending && upload.size <= MAX_BUFFERED)
    ) {
      continue;
    }
    const task = tasks.get(upload.sha256);
    if (task) {
      task.blobIds.push(blobId);
      continue;
    }
    const planned = newTask(blobId, upload, binding, budget);
    if (planned) {
      tasks.set(upload.sha256, planned);
    }
  }
  return [...tasks.values()];
};

/** What a task counts against `BYTES_IN_FLIGHT`: a streamed one all of it. */
const weight = (task: Task): number =>
  task.streamed ? BYTES_IN_FLIGHT : task.size;

/**
 * Runs `run` over `tasks` in order of start, at most `CONCURRENCY` at once and, while more than one
 * runs, with at most `BYTES_IN_FLIGHT` of their weights in flight. `run` never rejects.
 */
const runBounded = async (
  tasks: readonly Task[],
  run: (task: Task) => Promise<void>
): Promise<void> => {
  const running = new Map<Task, Promise<void>>();
  let inFlight = 0;
  const start = async (task: Task): Promise<void> => {
    inFlight += weight(task);
    await run(task);
    inFlight -= weight(task);
    running.delete(task);
  };
  for (const task of tasks) {
    while (
      running.size >= CONCURRENCY ||
      (running.size > 0 && inFlight + weight(task) > BYTES_IN_FLIGHT)
    ) {
      // oxlint-disable-next-line no-await-in-loop -- waits for a slot, in task order
      await Promise.race(running.values());
    }
    running.set(task, start(task));
  }
  await Promise.all(running.values());
};

/** What `prepareImports` will read and write, planned from the store alone. */
export interface ImportPlan {
  blobs: BlobAccess;
  /** The request's parse allowance (ADR 0047), which the preparation's parses come out of. */
  parses: ParseAllowance;
  tasks: readonly Task[];
  /** The literal Uploads of the request's plannable creations, planned into a task or not. */
  planned: ReadonlySet<string>;
  now: () => number;
  plannedAt: number;
}

/**
 * Plans the preparation of a request's Email/import calls, synchronously and without I/O; null when
 * no creation can be planned, so the caller can queue the request at once, as it does a plan with
 * no task, answered by `nothingPrepared`. Only what the commits can use is planned: literal Upload
 * blobIds in known Mailboxes, within the soft limit.
 */
export const planImports = (
  request: unknown,
  binding: Pick<
    AccountBinding,
    "accountId" | "blobs" | "db" | "role" | "store"
  >,
  options: { limits: Limits; now: () => number; parses?: ParseAllowance }
): ImportPlan | null => {
  if (!binding.blobs || binding.role === "reader") {
    return null;
  }
  const plannedAt = options.now();
  const uploads = importedUploads(request, binding, options.limits);
  if (uploads.length === 0) {
    return null;
  }
  return {
    blobs: binding.blobs,
    now: options.now,
    parses: options.parses ?? parseAllowance(),
    planned: new Set(uploads.map(({ blobId }) => blobId)),
    plannedAt,
    tasks: plan(
      uploads,
      binding,
      plannedAt,
      importLimit(options.limits, binding.blobs)
    ),
  };
};

/**
 * The preparation of a plan with no task, which runs without one and takes no lease: nothing is
 * held, and a planned creation over the buffered limit that the commit finds unprepared (its
 * Mailbox created, its holding Email destroyed or quota freed since the plan) is refused
 * retryably, since a retry plans it again.
 */
export const nothingPrepared = ({ planned }: ImportPlan): PreparedImports => ({
  refusal: (blobId) => (planned.has(blobId) ? NOT_PREPARED : UNPLANNABLE),
  // oxlint-disable-next-line unicorn/no-useless-undefined -- no prepared message
  take: () => undefined,
  written: [],
});

/**
 * Reads one task's Upload and writes it under its content hash, listing the write in `written`
 * before the put begins; null when the commit must do it: an unreadable Upload, bytes that do not
 * match the recorded hash, or a preparation `stopped` meanwhile.
 */
const readAndStore = async (
  blobs: BlobAccess,
  task: Task,
  written: { hash: string; size: number }[],
  stopped: () => boolean
): Promise<{ raw: Uint8Array; hash: string; size: number } | null> => {
  const raw = await blobs.read(task.blobIds[0] ?? "");
  if (!raw || stopped()) {
    return null;
  }
  let matches = false;
  const { hash, size } = await blobs.storeMessage(raw, {
    stored: (computed) => {
      // An Upload whose bytes do not match its recorded hash is left to the commit, unwritten.
      matches = computed === task.sha256 && !stopped();
      if (matches && task.write) {
        // Listed before the put settles: a put that fails may still have written.
        written.push({ hash: computed, size: raw.length });
      }
      return !(matches && task.write);
    },
  });
  return matches ? { hash, raw, size } : null;
};

/** A missing or expired Upload, an invalid property here (RFC 8621 §4.8). */
const uploadNotFound = (blobId: string): JmapError =>
  jmapError("invalidProperties", `blob ${blobId} not found`, {
    properties: ["blobId"],
  });

/**
 * Streams one task's Upload into its content-hash key, or only parses and checks it when a root
 * holds the hash, parsing it on the way: the message, or the SetError the commit answers. A missed
 * scaled deadline and bytes that do not match the recorded hash are terminal; any other failure is
 * an R2 fault a retry can get past.
 */
const streamOne = async (
  stream: NonNullable<BlobAccess["streamUpload"]>,
  task: Task,
  written: { hash: string; size: number }[],
  receivedAt: string
): Promise<Result<StreamedMessage, JmapError>> => {
  const blobId = task.blobIds[0] ?? "";
  try {
    const streamed = await stream(
      { blobId, sha256: task.sha256, size: task.size },
      written,
      { receivedAt, store: task.write }
    );
    return streamed ? Result.ok(streamed) : Result.err(uploadNotFound(blobId));
  } catch (error) {
    return Result.err(
      streamRefusal(error, (description) =>
        jmapError(
          "invalidProperties",
          `the Upload does not match its record: ${description}`,
          { properties: ["blobId"] }
        )
      )
    );
  }
};

/**
 * How long a preparation runs. The Account holds its import lease meanwhile, so an R2 operation that
 * never settles must not hold it for good: at the deadline the preparation ends with what it has. A
 * streamed Upload keeps to its own deadline, scaled to its size, which may run past this one.
 */
export const PREPARE_DEADLINE = 20_000;

/**
 * Reads, writes and parses the planned Uploads, outside the Account's serialised section. Creations
 * past the memory budget or the deadline, and any read or write that fails here, are left to the
 * commit, which does them as before and reports any fault itself; one over the buffered limit it
 * refuses instead, with the reason recorded here. Once the first record is refused for the budget,
 * or the deadline passes, no further creation starts. A read or write still running at the
 * deadline keeps nothing and writes nothing new: what it may still write was listed in `written`
 * before its put began. A streamed Upload running then is waited for, until its own deadline.
 */
export const prepareImports = async (
  { blobs, now, parses, planned, plannedAt, tasks }: ImportPlan,
  deadline = PREPARE_DEADLINE
): Promise<PreparedImports> => {
  const prepared = new Map<string, PreparedMessage>();
  const refused = new Map<string, JmapError>();
  const written: { hash: string; size: number }[] = [];
  const receivedAt = new Date(plannedAt).toISOString();
  let kept = 0;
  let stopped = false;
  let streaming: Promise<void> | undefined;
  /** Keeps a task's message within the record budget; false, stopping the preparation, past it. */
  const keep = (task: Task, message: PreparedMessage): boolean => {
    const bytes = retainedBytes(message.record);
    // Other reads ran meanwhile, so the budget is checked again: what is kept never passes it.
    if (kept + bytes > RECORD_BUDGET) {
      stopped = true;
      return false;
    }
    kept += bytes;
    for (const blobId of task.blobIds) {
      prepared.set(blobId, message);
    }
    return true;
  };
  const streamTask = async (
    stream: NonNullable<BlobAccess["streamUpload"]>,
    task: Task,
    taken: number
  ): Promise<void> => {
    const outcome = await streamOne(stream, task, written, receivedAt);
    if (outcome.isOk()) {
      const { hash, record, size } = outcome.value;
      settleParse(parses, taken, record, true);
      const message = { hash, record, size };
      if (
        keep(
          task,
          task.revive ? { ...message, revivedSince: plannedAt } : message
        )
      ) {
        return;
      }
    }
    const error = outcome.isErr()
      ? outcome.error
      : retryLater("the preparation's record budget was full");
    for (const blobId of task.blobIds) {
      refused.set(blobId, error);
    }
  };
  // How many tasks hold a take of the parse allowance, and the tasks waiting for one to settle.
  let holding = 0;
  const waiting: (() => void)[] = [];
  const release = (): void => {
    holding -= 1;
    for (const wake of waiting.splice(0)) {
      wake();
    }
  };
  /**
   * Takes `task`'s bound from the request's parse allowance (ADR 0047). While other tasks hold
   * takes, what they give back once parsed may make room, so a task that does not fit waits for one
   * to settle and tries again; it is refused only when none holds any, or the preparation stopped.
   */
  const takeOrWait = async (task: Task): Promise<number | null> => {
    for (;;) {
      const taken = takeParse(parses, task.size, true);
      if (taken !== null) {
        holding += 1;
        return taken;
      }
      if (holding === 0 || stopped) {
        return null;
      }
      // oxlint-disable-next-line no-await-in-loop, promise/avoid-new -- woken by a settled task
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    }
  };
  const run = runBounded(tasks, async (task) => {
    if (stopped) {
      return;
    }
    // Past the request's parse allowance a creation is refused unread: the commit parses one under
    // the buffered limit itself, which the same allowance refuses.
    const taken = await takeOrWait(task);
    if (taken === null) {
      for (const blobId of task.blobIds) {
        refused.set(blobId, parseSpent());
      }
      return;
    }
    try {
      if (task.streamed) {
        // Planned only when the blob access streams.
        streaming =
          blobs.streamUpload && streamTask(blobs.streamUpload, task, taken);
        await streaming;
        return;
      }
      // A read or write that fails is left to the commit, like one that was not stored.
      const stored = await readAndStore(
        blobs,
        task,
        written,
        () => stopped
      ).catch(() => null);
      if (!stored || stopped) {
        // Not parsed: the commit takes it again if it does.
        parses.bytes += taken;
        return;
      }
      const record = parseDelivery(
        stored.raw,
        { from: null, to: null },
        stored.hash,
        receivedAt,
        { trustAuth: false }
      );
      settleParse(parses, taken, record, true);
      keep(task, { hash: stored.hash, record, size: stored.size });
    } catch {
      // Left to the commit.
    } finally {
      release();
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  // oxlint-disable-next-line promise/avoid-new -- settled by the timer
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, deadline);
  });
  await Promise.race([run, late]);
  clearTimeout(timer);
  stopped = true;
  // A streamed Upload settles by its own deadline, which may pass the preparation's.
  await streaming;
  const fresh = () => now() - plannedAt < MAX_AGE;
  return {
    refusal: (blobId) =>
      fresh()
        ? (refused.get(blobId) ??
          (planned.has(blobId) ? NOT_PREPARED : UNPLANNABLE))
        : retryLater("the preparation is older than 30 minutes"),
    take: (blobId) => (fresh() ? prepared.get(blobId) : undefined),
    written,
  };
};

/**
 * IMAP APPEND's preparation of the Upload `blobId` its literal was streamed into, outside the
 * Account's serialised section: the Upload streamed into its content-hash key and parsed, as
 * Email/import prepares a streamed Upload. Refused unread past the
 * import limit (APPENDLIMIT) or, for bytes the Account does not hold, past the soft limit. A hash
 * every root holds at zero refs is written again and its message carries `revivedSince`, whatever
 * its size: APPEND has no queued commit to leave it to. `written` lists every object the stream may
 * have written, on success or not; the caller retains it (`retainUnheld`) after `commitAppend`.
 * A sharee's APPEND (`viewer`) is prepared as for bytes the Account does not hold, written (a referenced
 * hash to a scratch key, its object left as it is) and held to the soft limit, so neither its time
 * nor its answer tells whether hidden mail holds the bytes (ADR 0057 R11); their commit charges
 * them as new anyway.
 */
export const prepareAppend = async (
  binding: Pick<AccountBinding, "blobs" | "store">,
  blobId: string,
  options: { limits: Limits; now: () => number; viewer: ImapViewer }
): Promise<{
  outcome: Result<PreparedMessage, JmapError>;
  written: { hash: string; size: number }[];
}> => {
  const written: { hash: string; size: number }[] = [];
  const { blobs, store } = binding;
  const plannedAt = options.now();
  const upload = store.upload(blobId, plannedAt);
  const stream = blobs?.streamUpload;
  if (!(upload && stream)) {
    return { outcome: Result.err(uploadNotFound(blobId)), written };
  }
  const limit = importLimit(options.limits, blobs);
  if (upload.size > limit) {
    return { outcome: Result.err(pastImportLimit(limit)), written };
  }
  const status = store.blobStatus(upload.sha256);
  const sharee = options.viewer.kind === "sharee";
  if ((status === null || sharee) && !store.quotaBudget().fits(upload.size)) {
    return { outcome: overQuota(), written };
  }
  const task: Task = {
    blobIds: [blobId],
    revive: status === "unreferenced",
    sha256: upload.sha256,
    size: upload.size,
    streamed: true,
    write: status !== "referenced" || (sharee && "scratch"),
  };
  const streamed = await streamOne(
    stream,
    task,
    written,
    new Date(plannedAt).toISOString()
  );
  if (streamed.isErr()) {
    return { outcome: streamed, written };
  }
  const { hash, record, size } = streamed.value;
  const message = { hash, record, size };
  return {
    outcome: Result.ok(
      task.revive ? { ...message, revivedSince: plannedAt } : message
    ),
    written,
  };
};

/**
 * IMAP APPEND's commit of a `prepareAppend` message, in the Account's serialised section, with
 * Email/import's checks before `appendIn`: refused retryably when the blob delete job removed a
 * revived object since (`revivedDeleted`), and over quota past the soft limit. `receivedAt` is
 * INTERNALDATE, a UTCDate.
 */
export const commitAppend = (
  binding: { db: Db; store: AccountStore },
  message: PreparedMessage,
  place: {
    mailboxId: string;
    flags: { keywords: readonly string[]; deleted: boolean };
    receivedAt: string;
    viewer: ImapViewer;
    letters: Letters;
  }
): ReturnType<AccountStore["appendIn"]> | Result<never, JmapError> => {
  const { db, store } = binding;
  if (revivedDeleted(db, store, message)) {
    return Result.err(
      retryLater("the blob delete job removed the message meanwhile")
    );
  }
  if (!store.quotaBudget().fits(message.size)) {
    return overQuota();
  }
  return store.appendIn(
    { ...message.record, receivedAt: place.receivedAt },
    place.mailboxId,
    place.flags,
    place.viewer,
    place.letters
  );
};

/** A copy's new bytes past the soft limit, as Email/import refuses them. */
const OVER_QUOTA = jmapError(
  "overQuota",
  "the Account is above its storage soft limit"
);

/** One message a cross-Account COPY or MOVE copies: the source's stored message. */
export interface CopySource {
  hash: string;
  size: number;
  /** The parts its parse opens, from the source's stored structure, when the source said. */
  parts?: number | undefined;
  receivedAt: string;
  /** The target holds a live copy of it already: nothing to read (ADR 0040). */
  held: boolean;
}

/**
 * Why one message cannot be copied before it is read: past APPENDLIMIT, or past the soft limit for
 * bytes this Account does not hold, which it then counts.
 */
const copyRefusal = (
  message: CopySource,
  status: ReturnType<AccountStore["blobStatus"]>,
  quota: { budget: QuotaBudget; limit: number }
): JmapError | null => {
  if (message.size > quota.limit) {
    return pastImportLimit(quota.limit);
  }
  if (status === null) {
    if (!quota.budget.fits(message.size)) {
      return OVER_QUOTA;
    }
    quota.budget.add(message.size);
  }
  return null;
};

/**
 * One message streamed from the source's key of its hash into this Account's, written only when
 * no root here holds the hash; a hash every root holds at zero refs carries `revivedSince`.
 */
const streamCopy = async (
  blobs: BlobAccess,
  source: Pick<BlobAccess, "open">,
  message: CopySource,
  run: {
    plannedAt: number;
    status: ReturnType<AccountStore["blobStatus"]>;
    written: { hash: string; size: number }[];
  }
): Promise<Result<PreparedMessage, JmapError>> => {
  const { open } = source;
  const stream = blobs.streamMessage;
  if (!(open && stream)) {
    return Result.err(UNPLANNABLE);
  }
  let streamed: StreamedMessage | null;
  try {
    streamed = await stream(
      {
        open: () => open(`b${message.hash}`),
        sha256: message.hash,
        size: message.size,
      },
      run.written,
      {
        receivedAt: message.receivedAt,
        store: run.status !== "referenced",
        // The source's authentication results are not this Account's to vouch for.
        trustAuth: false,
      }
    );
  } catch (error) {
    return Result.err(
      streamRefusal(error, (description) =>
        jmapError(
          "serverFail",
          `the source's stored message does not match its hash: ${description}`
        )
      )
    );
  }
  if (!streamed) {
    return Result.err(jmapError("blobNotFound", "the source message is gone"));
  }
  const { hash, record, size } = streamed;
  return Result.ok(
    run.status === "unreferenced"
      ? { hash, record, revivedSince: run.plannedAt, size }
      : { hash, record, size }
  );
};

/**
 * The target side of a cross-Account COPY or MOVE (ADR 0040), outside the Account's serialised
 * section: each source message streamed from the source Account's R2 prefix into this Account's
 * key of its hash, or only parsed when a root here holds it, in order, as Email/copy streams one;
 * one the target holds a live copy of (`held`) is not read, its entry null. It stops before a message once `deadline` has passed or the records kept reach
 * `RECORD_BUDGET`, past the first: the caller commits what was prepared and is sent the rest
 * again. It stops with `refused` at a message it cannot copy: past APPENDLIMIT, past the soft
 * limit for bytes this Account does not hold, gone from R2, or a stream that failed. `written`
 * lists every object the streams may have written; the caller retains it after the commit.
 */
export const prepareCopies = async (
  binding: { blobs: BlobAccess; store: AccountStore },
  source: Pick<BlobAccess, "open">,
  messages: readonly CopySource[],
  options: {
    limits: Limits;
    now: () => number;
    deadline?: number;
  }
): Promise<{
  prepared: (PreparedMessage | null)[];
  refused: JmapError | null;
  written: { hash: string; size: number }[];
}> => {
  const { blobs, store } = binding;
  const written: { hash: string; size: number }[] = [];
  const prepared: (PreparedMessage | null)[] = [];
  const plannedAt = options.now();
  const endAt = plannedAt + (options.deadline ?? PREPARE_DEADLINE);
  const limit = importLimit(options.limits, blobs);
  const budget = store.quotaBudget();
  const parses = parseAllowance();
  let kept = 0;
  for (const message of messages) {
    if (
      prepared.length > 0 &&
      (options.now() >= endAt || kept >= RECORD_BUDGET)
    ) {
      break;
    }
    if (message.held) {
      prepared.push(null);
      continue;
    }
    const status = store.blobStatus(message.hash);
    const refused = copyRefusal(message, status, {
      budget,
      limit,
    });
    if (refused !== null) {
      return { prepared, refused, written };
    }
    // Paged by the request's parse allowance (ADR 0047): the first message, at most APPENDLIMIT,
    // always fits it.
    const taken = takeParse(parses, message.size, true, message.parts);
    if (taken === null) {
      break;
    }
    // oxlint-disable-next-line no-await-in-loop -- in order, one message's chunks at a time
    const copied = await streamCopy(blobs, source, message, {
      plannedAt,
      status,
      written,
    });
    if (copied.isErr()) {
      return { prepared, refused: copied.error, written };
    }
    settleParse(parses, taken, copied.value.record, true);
    kept += retainedBytes(copied.value.record);
    prepared.push(copied.value);
  }
  return { prepared, refused: null, written };
};

/**
 * The commit of `prepareCopies`' messages, in the Account's serialised section, with Email/import's
 * checks before `appendCopies`: it stops before a message whose revived object the blob delete
 * job removed since (`revivedDeleted`), or whose new bytes would pass the soft limit, and commits
 * the ones before it; `refused` says why it stopped.
 */
export const commitCopies = (
  binding: { db: Db; store: AccountStore },
  copies: readonly (CopyIn<PreparedMessage | null> & { receivedAt: string })[],
  place: { mailboxId: string; viewer: ImapViewer; letters: Letters }
): {
  committed: ReturnType<AccountStore["appendCopies"]>;
  refused: JmapError | null;
} => {
  const { db, store } = binding;
  const budget = store.quotaBudget();
  let refused: JmapError | null = null;
  let count = 0;
  for (const { record } of copies) {
    if (record === null) {
      // Held when checked: `appendCopies` answers the copy, or stops here if it is gone.
      count += 1;
      continue;
    }
    if (revivedDeleted(db, store, record)) {
      refused = retryLater("the blob delete job removed the message meanwhile");
      break;
    }
    if (store.blobStatus(record.hash) !== "referenced") {
      if (!budget.fits(record.size)) {
        refused = OVER_QUOTA;
        break;
      }
      budget.add(record.size);
    }
    count += 1;
  }
  const committed = store.appendCopies(
    copies.slice(0, count).map((copy) => ({
      blobHash: copy.blobHash,
      keywords: copy.keywords,
      objectIds: copy.objectIds,
      record:
        copy.record === null
          ? null
          : { ...copy.record.record, receivedAt: copy.receivedAt },
    })),
    place.mailboxId,
    place.viewer,
    place.letters
  );
  return { committed, refused };
};

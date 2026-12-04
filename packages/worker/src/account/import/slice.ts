/* oxlint-disable no-await-in-loop -- a slice reads folders, windows, batches and groups in order, saving progress after each */
// One slice of the server-side pull import. It runs in a queue consumer outside the Account (ADR
// 0051): the IMAP session, the R2 writes and the parsing are the consumer's, and each read and
// write of the Import is a step the Account runs as one operation (`ImportAccount`). Progress is
// saved after every group and every UID window, so a slice can stop anywhere and the next one
// resumes from the folder's lastUid.
import {
  StreamDeadlineError,
  streamDeadline,
  takeParse,
  UploadDigestError,
} from "@cubby/jmap";
import type { StreamedMessage } from "@cubby/jmap";
import type {
  ImportCommit,
  ImportedMessage,
  ImportFolderProgress,
  ImportStatus,
  ImportView,
} from "@cubby/store";

import type { UploadRecord } from "../../contracts";
import type { CommitOptions, ImportAccount } from "./account";
import { sliceFailure, stalled } from "./failure";
import { entriesOf, fetchGroup, groupsOf, ImportTooSlowError } from "./fetch";
import type { Entry, FetchDeps, Phases, Wanted } from "./fetch";
import { planFolders } from "./plan";
import { ImportRefusedError } from "./progress";
import { ImportCutShortError, Session } from "./session";
import { ImportFatalError, ImportOversizeError, MAX_GROUPED } from "./source";
import type { ImportSource } from "./source";
import { transferMessage } from "./stream";
import type { TransferDeps, Transferred } from "./stream";

/**
 * A consumer's turn starts no slice, and its slices no group, window or folder, this long after the
 * turn began (ADR 0051).
 */
export const SLICE_BUDGET = 8 * 60_000;
/**
 * A slice still running this long after its turn began is cut short: its session is dropped and
 * nothing starts again, so a server that trickles bytes cannot hold the consumer's invocation,
 * which the platform ends at 15 minutes of wall time.
 */
export const SLICE_ABORT = 11 * 60_000;
/**
 * R2 writes one slice makes at most: every write is a subrequest; `limits.subrequests` is 1,000,000
 * per invocation Worker-wide (wrangler.jsonc), and the steps' RPCs make their own.
 */
const PUTS_PER_SLICE = 5000;
/** UIDs per metadata FETCH. */
export const FETCH_BATCH = 50;
/**
 * UIDs one slice describes at most: about 16 us each looked up and committed as held at 250k
 * Emails in local workerd (2026-10-29), besides imapflow's parse of its ENVELOPE (ADR 0050).
 */
export const DESCRIBED_PER_SLICE = 2000;
/** Messages per sequence-number SEARCH window. */
export const SEARCH_WINDOW = 10_000;
/**
 * The part of a slice a streamed message cannot count on: the login, the folder and the metadata
 * before it. A message whose transfer and stream need more than the rest at the floor rate is never
 * started, so it is skipped as `tooLarge` (only an Operator's `maxSizeUpload` above some 280 MB).
 */
const SLICE_SETUP = 60_000;

export interface SliceDeps extends FetchDeps {
  importId: string;
  /** The largest message imported: the import limit, `maxSizeUpload` up to 25 MiB. */
  maxSize: number;
  /** Starts the R2 multipart upload of a temporary Upload for a streamed message. */
  createUpload: TransferDeps["createUpload"];
  /**
   * Streams a temporary Upload into its message (`BlobAccess.streamUpload`), listing in `written`
   * the hash it puts; a hash an Email already holds is parsed without a put.
   */
  streamUpload: (
    upload: UploadRecord,
    written: { hash: string; size: number }[],
    receivedAt: string
  ) => Promise<StreamedMessage | null>;
  /** When the slice starts no further group, window or folder. */
  deadline: number;
  /** When the slice is cut short (`SLICE_ABORT`). */
  hardDeadline: number;
  /** Logs in with the Import's credential. */
  connect: (view: ImportView, signal: AbortSignal) => Promise<ImportSource>;
  /** The Import's steps in its Account, each one operation there (ADR 0051). */
  account: ImportAccount;
  /** Test only: runs after each group. */
  between?: () => Promise<void>;
  /** R2 writes the slice makes at most (`PUTS_PER_SLICE`). */
  maxPuts?: number;
  /** Test only: groups the slice commits at most (`IMPORT_SLICE_GROUPS` in dev). */
  maxGroups?: number;
  /** Logs a failure the slice survives, such as cleanup rows it could not write. */
  log?: (fields: Record<string, unknown>) => void;
  /**
   * An earlier slice of the turn made progress, so this one does not have the turn to itself: one
   * that runs out of budget before any progress hands over as `more` instead of backing off.
   */
  followsProgress?: boolean;
}

/** What a slice did, and where its time went. */
interface SliceTotals extends Phases {
  imported: number;
  duplicates: number;
  skipped: number;
  /** Groups committed. */
  batches: number;
  /** R2 writes made. */
  puts: number;
  /** Waiting on the Account's commits. */
  commitMs: number;
  /** Waiting on the Account's other steps. */
  stepsMs: number;
}

export interface SliceResult extends SliceTotals {
  /**
   * `more`: the budget ran out or the slice was cut short after progress; `finished`: every folder
   * is done; `paused`: the User or the quota paused it; `stopped`: it was canceled, destroyed or not
   * running; `retry`: it failed or made no progress and backs off; `failed`: it failed for good;
   * `leased`: another slice holds the Import, so this one did nothing.
   */
  outcome:
    | "more"
    | "finished"
    | "paused"
    | "stopped"
    | "retry"
    | "failed"
    | "leased";
  /** Milliseconds until the next slice, or null when none is due. */
  next: number | null;
  /** A group committed or a window or folder advanced in this slice. */
  progressed: boolean;
  /** The slice's own duration. */
  sliceMs: number;
}

type Stop = Pick<SliceResult, "outcome" | "next">;

const MORE: Stop = { next: 1000, outcome: "more" };

const stopFor = (status: ImportStatus | null): Stop =>
  status === "paused" || status === "paused:quota"
    ? { next: null, outcome: "paused" }
    : { next: null, outcome: "stopped" };

/** One slice's state: its totals, its budgets, and the last UID committed in the folder. */
interface Run {
  deps: SliceDeps;
  session: Session;
  totals: SliceTotals;
  /** A group committed or a window or folder advanced in this slice. */
  progressed: boolean;
  cutShort: boolean;
  committedUid: number;
  /** UIDs described (`DESCRIBED_PER_SLICE`). */
  described: number;
  /** A message the parse allowance could not take: the slice starts no further group. */
  parsesSpent: boolean;
}

/** Whether the turn has made no progress before or in this slice: the slice has it to itself. */
const alone = (run: Run): boolean =>
  !run.progressed && !run.deps.followsProgress;

/** Whether the slice may start work. */
const budgetLeft = (run: Run): boolean => {
  const { deps, totals } = run;
  const now = deps.now();
  return (
    !run.cutShort &&
    !run.parsesSpent &&
    now < deps.deadline &&
    now < deps.hardDeadline &&
    totals.puts < (deps.maxPuts ?? PUTS_PER_SLICE) &&
    totals.batches < (deps.maxGroups ?? Number.POSITIVE_INFINITY)
  );
};

const count = (run: Run, outcome: ImportCommit, progressed: boolean): void => {
  run.totals.imported += outcome.created;
  run.totals.duplicates += outcome.duplicates;
  run.totals.skipped += outcome.skipped;
  run.totals.batches += 1;
  run.progressed ||= progressed;
};

/**
 * Cleanup rows for a group that did not commit, and the end of its temporary Upload if it streamed,
 * in a control operation; a failure is logged.
 */
const retainFailed = async (
  run: Run,
  written: readonly { hash: string; size: number }[],
  upload: string | null = null
): Promise<void> => {
  try {
    await run.deps.account.retain(written, upload);
  } catch (error) {
    run.deps.log?.({
      error: error instanceof Error ? error.name : "unknown",
      objects: written.length,
      outcome: "importRetainFailed",
    });
  }
};

type GroupStatus = ImportStatus | "budget" | null;

/**
 * The messages a commit handled: all of them, unless it stopped at the soft limit or before a
 * message matched without its body that no single Email matches any more. The slice then ends, and
 * the next one describes the rest again.
 */
const handledOf = (
  messages: readonly ImportedMessage[],
  outcome: ImportCommit | ImportStatus | null
): readonly ImportedMessage[] =>
  typeof outcome === "object" && outcome !== null
    ? messages.slice(0, outcome.handled)
    : messages;

/**
 * Writes again the objects a commit named (`Committed.rewrite`): the blob delete job removed them
 * lately, maybe after the group wrote them, and an Email now holds them (ADR 0039).
 */
const rewrite = async (
  deps: SliceDeps,
  hashes: readonly string[],
  raws: ReadonlyMap<string, Uint8Array>
): Promise<void> => {
  for (const hash of hashes) {
    const raw = raws.get(hash);
    if (raw) {
      await deps.storeMessage(raw, () => null);
    }
  }
};

/** One commit of a group's pending messages: its outcome and what is left for the next one. */
const commitOnce = async (
  run: Run,
  index: number,
  pending: readonly Entry[]
): Promise<{
  outcome: ImportCommit | ImportStatus | "budget" | null;
  /** Null when the commit stopped before a message it was given. */
  rest: Entry[] | null;
  slow: boolean;
}> => {
  const { deps } = run;
  const written: { hash: string; size: number }[] = [];
  // The group's bodies by hash, to write again any the blob delete job may have removed.
  const raws = new Map<string, Uint8Array>();
  let committed = false;
  try {
    // Before any progress in the turn the group's fetch had the slice to itself: its first message,
    // which the server sends first, is skipped if its body does not arrive, so no message holds the
    // folder. The skip is no progress: a server that never sends a body backs off and fails the
    // Import.
    const fetched = await fetchGroup(
      {
        ...deps,
        storeMessage: async (raw, listed) => {
          const stored = await deps.storeMessage(raw, listed);
          raws.set(stored.hash, raw);
          return stored;
        },
      },
      run.session.source,
      pending,
      written,
      alone(run),
      run.totals
    );
    run.totals.puts += fetched.puts;
    run.parsesSpent ||= fetched.spent;
    if (fetched.messages.length === 0) {
      if (fetched.spent) {
        return { outcome: "budget", rest: null, slow: false };
      }
      throw new ImportRefusedError("the group made no progress", "stalled");
    }
    const slow = fetched.messages.some(
      (message) => "skipped" in message && message.skipped === "tooSlow"
    );
    const outcome = await deps.account.commit(index, fetched.messages, {
      slow,
      written,
    });
    committed = true;
    if (typeof outcome === "object" && outcome !== null) {
      await rewrite(deps, outcome.rewrite, raws);
    }
    const handled = handledOf(fetched.messages, outcome);
    run.committedUid = Math.max(
      run.committedUid,
      ...handled.map((message) => message.uid)
    );
    return {
      outcome,
      rest: handled.length < fetched.messages.length ? null : fetched.rest,
      slow,
    };
  } finally {
    if (!committed && written.length > 0) {
      await retainFailed(run, written);
    }
  }
};

/**
 * Fetches, writes, parses and commits a group, in as many commits as its budgets need. Every object written gets its cleanup row: in the commit's operation, or in
 * a control operation when the group failed. A commit that would hold no message (its first one did
 * not arrive within the budgets) throws a stalled `ImportRefusedError`, for the narrowing.
 */
const runGroup = async (
  run: Run,
  index: number,
  group: readonly Entry[]
): Promise<GroupStatus> => {
  let pending = group.filter((entry) => entry.uid > run.committedUid);
  while (pending.length > 0) {
    if (!budgetLeft(run) && pending.some((entry) => "keywords" in entry)) {
      return "budget";
    }
    const { outcome, rest, slow } = await commitOnce(run, index, pending);
    if (outcome === null || typeof outcome === "string") {
      return outcome;
    }
    count(run, outcome, !slow);
    if (outcome.status !== "running") {
      return outcome.status;
    }
    // The commit stopped before a message matched without its body that no single Email matches
    // any more. Even with nothing handled this counts as progress, and it cannot stall the Import:
    // the next slice's lookup no longer matches that message, so it is fetched, unless another
    // Email that matches it is made and destroyed again between that lookup and that commit.
    if (rest === null) {
      return "budget";
    }
    pending = rest;
    await run.deps.between?.();
  }
  return "running";
};

const asSkipped = (entry: Entry, reason: string): Entry => {
  if ("held" in entry) {
    return {
      size: entry.held.size,
      skipped: reason,
      subject: null,
      uid: entry.uid,
    };
  }
  return "keywords" in entry
    ? {
        size: entry.size,
        skipped: reason,
        subject: entry.subject,
        uid: entry.uid,
      }
    : entry;
};

/** A streamed message's temporary Upload and the objects written from it. */
interface Temporary {
  blobId: string;
  written: { hash: string; size: number }[];
}

/** Its content came from a temporary Upload the commit ended: nothing to write it again from. */
const skippedRewrite = (deps: SliceDeps, hashes: readonly string[]): void => {
  if (hashes.length > 0) {
    deps.log?.({ objects: hashes.length, outcome: "importRewriteSkipped" });
  }
};

/** A streamed message's commit: its temporary Upload's objects and end, and a pause at the soft limit. */
const streamedCommit = (
  progress: boolean,
  temporary: Temporary | null
): CommitOptions =>
  temporary
    ? {
        pauseOnQuota: true,
        slow: !progress,
        upload: temporary.blobId,
        written: temporary.written,
      }
    : { pauseOnQuota: true, slow: !progress, written: [] };

/**
 * Commits a streamed message's group: `message` in place of its entry, with the group's skipped
 * entries. The commit is progress when `progress` says so: a `tooSlow` skip is when bytes had
 * arrived. The objects written from a temporary Upload get their cleanup rows and the Upload ends in
 * the commit's operation, or in a control operation when the commit fails. A message the commit
 * stops at the soft limit pauses the Import until there is room for it and its temporary copy.
 */
const commitStreamed = async (
  run: Run,
  index: number,
  group: readonly Entry[],
  message: ImportedMessage,
  progress: boolean,
  temporary: Temporary | null = null
): Promise<GroupStatus> => {
  const { deps } = run;
  const messages = group
    .filter((entry) => entry.uid > run.committedUid)
    .map((entry) => ("keywords" in entry ? message : entry));
  let committed = false;
  try {
    const outcome = await deps.account.commit(
      index,
      messages,
      streamedCommit(progress, temporary)
    );
    committed = true;
    if (outcome === null || typeof outcome === "string") {
      return outcome;
    }
    skippedRewrite(deps, outcome.rewrite);
    const handled = handledOf(messages, outcome);
    run.committedUid = Math.max(
      run.committedUid,
      ...handled.map((entry) => entry.uid)
    );
    count(run, outcome, progress);
    if (outcome.status !== "running") {
      return outcome.status;
    }
    if (handled.length < messages.length) {
      return "budget";
    }
    await deps.between?.();
    return "running";
  } finally {
    if (!committed && temporary) {
      await retainFailed(run, temporary.written, temporary.blobId);
    }
  }
};

const skippedOf = (
  entry: Wanted,
  skipped: string,
  size: number
): ImportedMessage => ({
  size,
  skipped,
  subject: entry.subject,
  uid: entry.uid,
});

/** The transfer's hooks: R2 writes count against the slice's budget, rows are written in operations. */
const transferDeps = (run: Run): TransferDeps => {
  const { deps } = run;
  return {
    createUpload: deps.createUpload,
    discardUpload: (blobId) => retainFailed(run, [], blobId),
    ...(deps.log ? { log: deps.log } : {}),
    now: deps.now,
    phases: run.totals,
    recordUpload: (upload) => deps.account.recordUpload(upload),
    wrote: () => {
      run.totals.puts += 1;
    },
  };
};

/**
 * Transfers a message into a temporary Upload. A chunk that breaks the session's bound means the
 * server ignored the partial range and sent the whole message: it ended the session, which is
 * opened again, and the message is skipped as `tooLarge`.
 */
const transfer = async (run: Run, entry: Wanted): Promise<Transferred> => {
  const { deps } = run;
  try {
    return await transferMessage(transferDeps(run), run.session.source, {
      declared: entry.size,
      // The stream into the message gets its own deadline for the bytes received, within the slice.
      end: (received) =>
        deps.hardDeadline - streamDeadline(Math.max(received, entry.size)),
      limit: deps.maxSize,
      uid: entry.uid,
    });
  } catch (error) {
    if (!(error instanceof ImportOversizeError)) {
      throw error;
    }
    await run.session.reconnect();
    return { arrived: true, size: entry.size, skipped: "tooLarge" };
  }
};

/**
 * The temporary Upload streamed into its message: the message to commit, or its skip as `tooSlow`
 * past its scaled deadline or `refused` when it does not match its hash. Any other failure throws,
 * after the cleanup.
 */
const streamInto = async (
  run: Run,
  entry: Wanted,
  upload: UploadRecord,
  temporary: Temporary
): Promise<ImportedMessage> => {
  const { deps } = run;
  const at = deps.now();
  try {
    const streamed = await deps.streamUpload(
      upload,
      temporary.written,
      entry.receivedAt ?? new Date(Math.floor(at / 1000) * 1000).toISOString()
    );
    if (streamed === null) {
      throw new Error("the temporary Upload is gone");
    }
    return {
      keywords: entry.keywords,
      record: streamed.record,
      uid: entry.uid,
    };
  } catch (error) {
    if (error instanceof StreamDeadlineError) {
      return skippedOf(entry, "tooSlow", upload.size);
    }
    if (error instanceof UploadDigestError) {
      return skippedOf(entry, "refused", upload.size);
    }
    await retainFailed(run, temporary.written, temporary.blobId);
    throw error;
  } finally {
    run.totals.puts += temporary.written.length;
    // Its R2 read and writes, with its parse.
    run.totals.putMs += deps.now() - at;
  }
};

/**
 * Streams the temporary Upload into its message and commits it; a message the store refuses is
 * skipped as `refused`. One whose stream no longer fits before the hard deadline waits for the next
 * slice, and its temporary Upload ends.
 */
const commitUpload = async (
  run: Run,
  index: number,
  group: readonly Entry[],
  entry: Wanted,
  upload: UploadRecord
): Promise<GroupStatus> => {
  const { deps } = run;
  const temporary: Temporary = { blobId: upload.blobId, written: [] };
  if (deps.now() + streamDeadline(upload.size) > deps.hardDeadline) {
    await retainFailed(run, [], upload.blobId);
    return "budget";
  }
  const message = await streamInto(run, entry, upload, temporary);
  try {
    return await commitStreamed(run, index, group, message, true, temporary);
  } catch (error) {
    if (!(error instanceof ImportRefusedError)) {
      throw error;
    }
    const refused = skippedOf(entry, "refused", upload.size);
    return await commitStreamed(run, index, group, refused, true);
  }
};

/**
 * Commits a message the transfer skipped. One not in by its end ends the slice, whose session the
 * transfer dropped. After other progress it was admitted with less than a slice, so it waits for a
 * slice of its own. With the slice to itself it is skipped as `tooSlow`, which is progress when
 * some of it had arrived, so a server that trickles costs one message a slice, not the Import.
 */
const commitSkipped = async (
  run: Run,
  index: number,
  group: readonly Entry[],
  entry: Wanted,
  { arrived, size, skipped }: Extract<Transferred, { skipped: string }>
): Promise<GroupStatus> => {
  if (skipped !== "tooSlow") {
    return commitStreamed(
      run,
      index,
      group,
      skippedOf(entry, skipped, size),
      true
    );
  }
  if (!alone(run)) {
    return "budget";
  }
  const message = skippedOf(entry, "tooSlow", size);
  const status = await commitStreamed(run, index, group, message, arrived);
  return status === "running" ? "budget" : status;
};

/**
 * A message declared over `MAX_GROUPED`, or one that broke the body bound although it declared
 * less, streamed alone with its group's skipped entries. It starts only when the slice has time
 * left for its transfer and its stream at the floor rate, else it waits for the next slice; a
 * message too large for any slice is skipped as `tooLarge`. The transfer runs outside the import
 * lease and may run past the slice's deadline, until the stream's own time before the hard
 * deadline. A message cut off is fetched again from its start.
 */
const runStreamed = async (
  run: Run,
  index: number,
  group: readonly Entry[],
  entry: Wanted
): Promise<GroupStatus> => {
  const { deps } = run;
  if (entry.uid <= run.committedUid) {
    return runGroup(run, index, group);
  }
  const needs = 2 * streamDeadline(entry.size);
  if (needs > SLICE_ABORT - SLICE_SETUP) {
    const tooLarge = skippedOf(entry, "tooLarge", entry.size);
    return commitStreamed(run, index, group, tooLarge, true);
  }
  if (!budgetLeft(run) || deps.now() + needs > deps.hardDeadline) {
    return "budget";
  }
  // Its parse bound, from the allowance: a message near the import limit only as a slice's first.
  const bound = takeParse(deps.parses, entry.size, true);
  if (bound === null) {
    run.parsesSpent = true;
    return "budget";
  }
  // Room for it and its temporary Upload, before anything is downloaded.
  const roomless = await deps.account.room(entry.size);
  if (roomless !== null) {
    return roomless;
  }
  const transferred = await transfer(run, entry);
  if ("overQuota" in transferred) {
    return deps.account.pause(transferred.overQuota);
  }
  if ("upload" in transferred) {
    return commitUpload(run, index, group, entry, transferred.upload);
  }
  // Skipped before it was parsed: its bound goes back.
  deps.parses.bytes += bound;
  return commitSkipped(run, index, group, entry, transferred);
};

/** The one message of a group that streams, if it is one. */
const streamedOf = (group: readonly Entry[]): Wanted | null => {
  const wanted = group.filter((entry): entry is Wanted => "keywords" in entry);
  const [only] = wanted;
  return wanted.length === 1 && only && only.size > MAX_GROUPED ? only : null;
};

/** Groups one at a time until one does not leave the Import running. */
const runEach = async (
  groups: readonly (readonly Entry[])[],
  step: (group: readonly Entry[]) => Promise<GroupStatus>
): Promise<GroupStatus> => {
  for (const group of groups) {
    const status = await step(group);
    if (status !== "running") {
      return status;
    }
  }
  return "running";
};

type Refusal = "tooLarge" | "refused" | "stalled";

/**
 * The rest of a group the server, the store or the budgets refused, one message at a time; the one
 * that still fails alone is skipped with the reason.
 */
const narrow = async (
  run: Run,
  index: number,
  group: readonly Entry[],
  reason: Refusal
): Promise<GroupStatus> => {
  if (reason === "tooLarge") {
    await run.session.reconnect();
  }
  const left = group.filter((entry) => entry.uid > run.committedUid);
  const wanted = left.filter((entry): entry is Wanted => "keywords" in entry);
  const [only] = wanted;
  // A message whose body broke the bound, whatever it declared, gets one more try in chunks.
  if (reason === "tooLarge" && only && wanted.length === 1) {
    return runStreamed(run, index, left, only);
  }
  if (wanted.length <= 1) {
    return runGroup(
      run,
      index,
      left.map((entry) => asSkipped(entry, reason))
    );
  }
  return runEach(
    left.map((entry) => [entry]),
    // oxlint-disable-next-line no-use-before-define -- the narrowing recurses
    (single) => runGroupNarrowing(run, index, single)
  );
};

const refusalOf = (error: unknown): Refusal | null => {
  if (error instanceof ImportOversizeError) {
    return "tooLarge";
  }
  return error instanceof ImportRefusedError ? error.reason : null;
};

/**
 * `runGroup`, narrowed down to the offender when the server broke a bound (`ImportOversizeError`,
 * which ends the connection), the store refused the group, or the group made no progress: its
 * messages are taken one at a time and the one that fails alone is skipped, so no group is retried
 * forever. A group whose bodies missed the deadline after the slice made progress is left for the
 * next slice.
 */
const runGroupNarrowing = async (
  run: Run,
  index: number,
  group: readonly Entry[]
): Promise<GroupStatus> => {
  const streamed = streamedOf(group);
  if (streamed) {
    return runStreamed(run, index, group, streamed);
  }
  try {
    return await runGroup(run, index, group);
  } catch (error) {
    if (error instanceof ImportTooSlowError) {
      return "budget";
    }
    const reason = refusalOf(error);
    if (reason === null) {
      throw error;
    }
    return narrow(run, index, group, reason);
  }
};

/** A batch's entries, narrowed to single UIDs when the metadata response broke a bound. */
const describeBatch = async (
  run: Run,
  uids: readonly number[]
): Promise<Entry[]> => {
  try {
    return await entriesOf(run.session.source, uids, run.deps.maxSize);
  } catch (error) {
    if (!(error instanceof ImportOversizeError)) {
      throw error;
    }
    await run.session.reconnect();
    const [only] = uids;
    if (uids.length === 1 && only !== undefined) {
      return [{ size: null, skipped: "tooLarge", uid: only }];
    }
    const entries: Entry[] = [];
    for (const uid of uids) {
      entries.push(...(await describeBatch(run, [uid])));
    }
    return entries;
  }
};

/**
 * The batch's entries, each message the Account already holds by Message-ID, Subject, Date, size
 * and received date (`AccountStore.heldImports`) in place of its fetch: a duplicate whose body is
 * never downloaded. A message without a Message-ID or an INTERNALDATE, or matched by none or
 * several Emails, is fetched.
 */
const withHeld = async (run: Run, entries: Entry[]): Promise<Entry[]> => {
  const candidates = entries.flatMap((entry) =>
    "keywords" in entry && entry.match !== null
      ? [{ held: entry.match, uid: entry.uid }]
      : []
  );
  if (candidates.length === 0) {
    return entries;
  }
  const held = await run.deps.account.held(
    candidates.map((candidate) => candidate.held)
  );
  const found = new Map(
    candidates.flatMap((candidate, at) =>
      typeof held[at] === "number" ? [[candidate.uid, candidate] as const] : []
    )
  );
  return entries.map((entry) => found.get(entry.uid) ?? entry);
};

/** The UIDs of one window; a SEARCH answer over the bounds fails the Import. */
const searchWindow = async (
  run: Run,
  folder: string,
  sequenceLow: number,
  sequenceHigh: number
): Promise<number[]> => {
  try {
    return await run.session.source.uids(
      sequenceLow,
      sequenceHigh,
      run.committedUid
    );
  } catch (error) {
    if (error instanceof ImportOversizeError) {
      throw new ImportFatalError(
        "folderTooLarge",
        `the server's search answer for ${folder} broke the session's bounds; skip the folder with folderMap`
      );
    }
    throw error;
  }
};

/** Marks a folder done; a Stop when the Import stopped running meanwhile. */
const finishFolder = async (run: Run, index: number): Promise<Stop | null> => {
  const status = await run.deps.account.patchFolder(
    index,
    { done: true },
    true
  );
  run.progressed = true;
  return status === "running" ? null : stopFor(status);
};

/** Reads one window's UIDs in explicit sets of 50, group by group, while the budget lasts. */
const readWindow = async (
  run: Run,
  index: number,
  uids: readonly number[]
): Promise<Stop | null> => {
  for (let start = 0; start < uids.length; start += FETCH_BATCH) {
    if (!budgetLeft(run) || run.described >= DESCRIBED_PER_SLICE) {
      return MORE;
    }
    const batch = uids.slice(start, start + FETCH_BATCH);
    run.described += batch.length;
    const entries = await withHeld(run, await describeBatch(run, batch));
    const status = await runEach(groupsOf(entries), (group) =>
      runGroupNarrowing(run, index, group)
    );
    if (status === "budget") {
      return MORE;
    }
    if (status !== "running") {
      return stopFor(status);
    }
  }
  return null;
};

/**
 * Reads a folder in dense message-sequence windows. The UID predicate excludes committed messages,
 * while EXISTS, rather than a sparse or missing UIDNEXT, bounds the number of SEARCH commands.
 * Empty windows need no Import-row write.
 */
const readWindows = async (
  run: Run,
  index: number,
  folder: string,
  exists: number
): Promise<Stop | null> => {
  for (let low = 1; low <= exists; low += SEARCH_WINDOW) {
    if (!budgetLeft(run)) {
      return MORE;
    }
    const high = Math.min(low + SEARCH_WINDOW - 1, exists);
    const uids = await searchWindow(run, folder, low, high);
    const stop = await readWindow(run, index, uids);
    if (stop) {
      return stop;
    }
  }
  return null;
};

/**
 * Imports what is left of one folder; a Stop ends the slice, null moves on to the next folder. A
 * folder deleted at the provider since the plan is done; a new UIDVALIDITY renumbered it, so it is
 * read again from the start (duplicates are recognised).
 */
const importFolder = async (
  run: Run,
  index: number,
  folder: ImportFolderProgress
): Promise<Stop | null> => {
  const opened = await run.session.open(folder.folder);
  if (opened === null) {
    return finishFolder(run, index);
  }
  const lastUid =
    folder.uidValidity === opened.uidValidity ? folder.lastUid : 0;
  run.committedUid = lastUid;
  const status = await run.deps.account.patchFolder(index, {
    lastUid,
    total: opened.exists,
    uidValidity: opened.uidValidity,
  });
  if (status !== "running") {
    return stopFor(status);
  }
  return (
    (await readWindows(run, index, folder.folder, opened.exists)) ??
    finishFolder(run, index)
  );
};

/** Logs in, plans the folders on the first slice, then imports folder by folder. */
const runFolders = async (run: Run, view: ImportView): Promise<Stop> => {
  const { deps } = run;
  await run.session.connect();
  let { progress } = view;
  if (progress.length === 0) {
    const planned = planFolders(
      await run.session.source.folders(),
      view.folderMap
    );
    const started = await deps.account.startProgress(planned);
    if (started === null) {
      return { next: null, outcome: "stopped" };
    }
    run.progressed = true;
    progress = started;
  }
  for (const [index, folder] of progress.entries()) {
    if (folder.done) {
      continue;
    }
    if (!budgetLeft(run)) {
      return MORE;
    }
    const stop = await importFolder(run, index, folder);
    if (stop) {
      return stop;
    }
  }
  const finished = await deps.account.complete();
  return finished === "completed"
    ? { next: null, outcome: "finished" }
    : stopFor(finished);
};

/** How a slice that threw ends: cut short after progress in its turn is more; else a failure. */
const ended = (run: Run, error: unknown): Promise<Stop> | Stop => {
  if (run.cutShort && !alone(run)) {
    return MORE;
  }
  const cause =
    run.cutShort || error instanceof ImportCutShortError ? stalled() : error;
  return run.deps.account.fail(sliceFailure(cause));
};

/** A slice that stopped for its budget without progress backs off like a failure. */
const notProgressed = (run: Run, stop: Stop): Promise<Stop> | Stop =>
  stop.outcome === "more" ? ended(run, stalled()) : stop;

/** The Account's steps, each adding the time it waited to the slice's totals. */
const timedAccount = (
  account: ImportAccount,
  now: () => number,
  totals: SliceTotals
): ImportAccount =>
  Object.fromEntries(
    Object.entries(account).map(([name, step]) => [
      name,
      async (...args: unknown[]) => {
        const at = now();
        try {
          return await (step as (...given: unknown[]) => Promise<unknown>)(
            ...args
          );
        } finally {
          if (name === "commit") {
            totals.commitMs += now() - at;
          } else {
            totals.stepsMs += now() - at;
          }
        }
      },
    ])
  ) as unknown as ImportAccount;

/**
 * Runs one slice of the Import: logs in, lists and plans the folders on the first slice, then reads
 * each folder that is not done from its lastUid, window by window, in explicit UID sets of 50 and
 * groups within the byte budgets, until its parse allowance or its 2,000 UIDs described are spent
 * (ADR 0050), or the deadline, the R2 write budget, or the hard deadline that drops the session.
 */
export const runImportSlice = async (
  given: SliceDeps
): Promise<SliceResult> => {
  const started = given.now();
  const totals: SliceTotals = {
    batches: 0,
    commitMs: 0,
    duplicates: 0,
    fetchMs: 0,
    fetchedBytes: 0,
    imported: 0,
    putMs: 0,
    puts: 0,
    skipped: 0,
    stepsMs: 0,
  };
  const deps = {
    ...given,
    account: timedAccount(given.account, given.now, totals),
  };
  const result = (stop: Stop, progressed = false): SliceResult => ({
    ...totals,
    ...stop,
    progressed,
    sliceMs: deps.now() - started,
  });
  const begun = await deps.account.begin();
  if (begun === "leased") {
    return result({ next: null, outcome: "leased" });
  }
  const { view } = begun;
  const run: Run = {
    committedUid: 0,
    cutShort: false,
    deps,
    described: 0,
    parsesSpent: false,
    progressed: false,
    session: new Session(deps.connect, view as ImportView, () => run.cutShort),
    totals,
  };
  if (begun.failed) {
    return result({ next: null, outcome: "failed" });
  }
  if (view?.status !== "running") {
    return result(stopFor(view?.status ?? null));
  }
  const timer = setTimeout(
    () => {
      run.cutShort = true;
      run.session.abort();
    },
    Math.max(0, deps.hardDeadline - deps.now())
  );
  let stop: Stop;
  try {
    const reached = await runFolders(run, view);
    stop = alone(run) ? await notProgressed(run, reached) : reached;
  } catch (error) {
    stop = await ended(run, error);
  } finally {
    clearTimeout(timer);
    await run.session.close();
    await deps.account.finish();
  }
  return result(stop, run.progressed);
};

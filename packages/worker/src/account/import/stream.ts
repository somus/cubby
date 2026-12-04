/* oxlint-disable no-await-in-loop -- a message arrives one partial FETCH after another */
// The pull import's transfer of a message too large for a grouped FETCH, outside the Account's
// import lease: partial FETCHes of `CHUNK_BYTES`, each sent as one part of an R2 multipart upload
// of a temporary Upload and hashed as it arrives, so memory does not grow with the message. The
// Upload's row is written, and its bytes counted against quota, before the upload completes. The
// slice then streams the Upload into its message (`BlobAccess.streamUpload`) under the lease.
import { createHash } from "node:crypto";

import { base32 } from "@cubby/directory";

import { uploadLost } from "../../backup/cby1";
import type { UploadRecord } from "../../contracts";
import { raceTimer } from "../../timeout";
import type { Phases } from "./fetch";
import { CHUNK_BYTES } from "./source";
import type { ImportSource } from "./source";

/**
 * R2 parts uploading at once. A part costs about 1.2 s of latency whatever its size (measured
 * 2026-10-15), so a second hides most of it. Sending one waits for the older when two are out,
 * so the next FETCH overlaps one part.
 */
const PARTS_IN_FLIGHT = 2;

/** A temporary Upload's object, as an R2 multipart upload under `up/<id>`, and its blobId. */
export interface TemporaryUpload {
  blobId: string;
  upload: R2MultipartUpload;
}

export interface TransferDeps {
  now: () => number;
  /** Starts the multipart upload of a new temporary Upload. */
  createUpload: () => Promise<TemporaryUpload>;
  /** Writes the Upload's row, counted against quota; false when it is over the soft limit. */
  recordUpload: (upload: UploadRecord) => Promise<boolean>;
  /** Ends an Upload recorded for an object that was not completed. */
  discardUpload: (blobId: string) => Promise<void>;
  /** Hears each R2 write: the create, every part and the completion. */
  wrote: () => void;
  /** The slice's waits on the server's chunks and on the parts' writes. */
  phases: Phases;
  log?: (fields: Record<string, unknown>) => void;
}

/** One message the transfer was asked for. */
export interface TransferTask {
  uid: number;
  /** RFC822.SIZE; only the server's word. */
  declared: number;
  /** The largest message taken: one larger is skipped as `tooLarge`, whatever it declared. */
  limit: number;
  /** When the transfer gives up, by the bytes received so far; the session is dropped then. */
  end: (received: number) => number;
}

export type Transferred =
  | { upload: UploadRecord }
  | {
      skipped: "expunged" | "refused" | "tooLarge" | "tooSlow";
      size: number;
      /** Bytes of the message had arrived. */
      arrived: boolean;
    }
  | { overQuota: number };

const LATE = Symbol("late");

/** `promise`'s value, or `LATE` once `end` passes first. */
const before = <T>(
  promise: Promise<T>,
  end: number,
  now: () => number
): Promise<T | typeof LATE> => raceTimer(promise, end - now(), LATE);

/** Aborts a multipart upload; one R2 no longer has (`NoSuchUpload`) is gone already. */
const abortUpload = async (
  upload: R2MultipartUpload,
  log: TransferDeps["log"]
): Promise<void> => {
  try {
    await upload.abort();
  } catch (error) {
    if (!uploadLost(error)) {
      // The bucket's lifecycle rule aborts it after a day.
      log?.({
        error: error instanceof Error ? error.name : "unknown",
        outcome: "importUploadAbortFailed",
      });
    }
  }
};

/** One transfer's parts: sent in order, at most `PARTS_IN_FLIGHT` at once. */
class Parts {
  readonly done: R2UploadedPart[] = [];
  readonly #inFlight: Promise<R2UploadedPart>[] = [];
  readonly #upload: R2MultipartUpload;
  readonly #deps: TransferDeps;
  readonly #end: (received: number) => number;
  #sent = 0;

  constructor(
    upload: R2MultipartUpload,
    deps: TransferDeps,
    end: (received: number) => number
  ) {
    this.#upload = upload;
    this.#deps = deps;
    this.#end = end;
  }

  /** Sends one part; false when the end passed waiting for room. */
  async send(bytes: Uint8Array): Promise<boolean> {
    const number = this.done.length + this.#inFlight.length + 1;
    const sending = this.#upload.uploadPart(number, bytes);
    this.#sent += bytes.byteLength;
    // A transfer that stops early leaves its parts unawaited; the abort that follows ends them.
    // oxlint-disable-next-line promise/prefer-await-to-then -- marks a part no one may await as handled
    sending.catch(() => null);
    this.#inFlight.push(sending);
    this.#deps.wrote();
    return this.#inFlight.length < PARTS_IN_FLIGHT || (await this.#settleOne());
  }

  /** Waits for every part; false when the end passed first. */
  async settle(): Promise<boolean> {
    while (this.#inFlight.length > 0) {
      if (!(await this.#settleOne())) {
        return false;
      }
    }
    return true;
  }

  async #settleOne(): Promise<boolean> {
    const oldest = this.#inFlight.shift();
    const at = this.#deps.now();
    const part = oldest
      ? await before(oldest, this.#end(this.#sent), this.#deps.now)
      : LATE;
    this.#deps.phases.putMs += this.#deps.now() - at;
    if (part === LATE) {
      return false;
    }
    this.done.push(part);
    return true;
  }
}

/** How a transfer stopped short of its Upload. */
type Stop = Exclude<Transferred, { upload: UploadRecord }>;

/** Reads the message chunk by chunk into `parts`: its size, or why it stopped. */
const receive = async (
  deps: TransferDeps,
  source: ImportSource,
  task: TransferTask,
  parts: Parts,
  hash: ReturnType<typeof createHash>
): Promise<number | Stop> => {
  const slow = (size: number): Stop => {
    source.abort();
    return { arrived: size > 0, size, skipped: "tooSlow" };
  };
  let total = 0;
  for (;;) {
    const at = deps.now();
    const chunk = await before(
      source.chunk(task.uid, total, CHUNK_BYTES),
      task.end(total),
      deps.now
    );
    deps.phases.fetchMs += deps.now() - at;
    if (chunk === LATE) {
      return slow(total);
    }
    if (chunk === null) {
      return { arrived: total > 0, size: total, skipped: "expunged" };
    }
    total += chunk.byteLength;
    deps.phases.fetchedBytes += chunk.byteLength;
    if (total > task.limit) {
      return { arrived: true, size: total, skipped: "tooLarge" };
    }
    if (chunk.byteLength > 0) {
      hash.update(chunk);
      if (!(await parts.send(chunk))) {
        return slow(total);
      }
    }
    // A short chunk ends the message: every answer but the last is a whole chunk.
    if (chunk.byteLength < CHUNK_BYTES) {
      return total;
    }
  }
};

/**
 * Confirms that a message which came out shorter than it declared really ends there: a partial
 * FETCH at its end must come back empty. Null when it does.
 */
const confirmEnd = async (
  deps: TransferDeps,
  source: ImportSource,
  task: TransferTask,
  total: number
): Promise<Stop | null> => {
  if (total >= task.declared) {
    return null;
  }
  // Nothing at all of a message declared this large is the server's mistake, not a message.
  if (total === 0) {
    return { arrived: false, size: 0, skipped: "refused" };
  }
  const after = await before(
    source.chunk(task.uid, total, CHUNK_BYTES),
    task.end(total),
    deps.now
  );
  if (after === LATE) {
    source.abort();
    return { arrived: true, size: total, skipped: "tooSlow" };
  }
  // No data at all past a short chunk confirms the end too: the short chunk ended the message
  // (RFC 3501 6.4.5), so it is not taken as expunged.
  return after === null || after.byteLength === 0
    ? null
    : { arrived: true, size: total, skipped: "refused" };
};

/**
 * Transfers one message into a temporary Upload, whose row is written before the upload completes:
 * the Upload's record, or why the message is skipped (gone, larger than the limit, shorter than it
 * declared without a confirmed end, or not in by `task.end`, when the session is dropped), or
 * `overQuota`. Whatever does not complete is aborted, and a row written for it is ended. Throws
 * what the session throws (`ImportOversizeError` when a chunk breaks its bound: the server ignored
 * the partial range) and R2 failures.
 */
export const transferMessage = async (
  deps: TransferDeps,
  source: ImportSource,
  task: TransferTask
): Promise<Transferred> => {
  const { blobId, upload } = await deps.createUpload();
  deps.wrote();
  let completed = false;
  let recorded = false;
  try {
    const parts = new Parts(upload, deps, task.end);
    const hash = createHash("sha256");
    const total = await receive(deps, source, task, parts, hash);
    if (typeof total !== "number") {
      return total;
    }
    const stop = await confirmEnd(deps, source, task, total);
    if (stop) {
      return stop;
    }
    if (!(await parts.settle())) {
      return { arrived: true, size: total, skipped: "tooSlow" };
    }
    const record = { blobId, sha256: base32(hash.digest()), size: total };
    if (!(await deps.recordUpload(record))) {
      return { overQuota: total };
    }
    recorded = true;
    if (
      (await before(upload.complete(parts.done), task.end(total), deps.now)) ===
      LATE
    ) {
      return { arrived: true, size: total, skipped: "tooSlow" };
    }
    deps.wrote();
    completed = true;
    return { upload: record };
  } finally {
    if (!completed) {
      await abortUpload(upload, deps.log);
      if (recorded) {
        await deps.discardUpload(blobId);
      }
    }
  }
};

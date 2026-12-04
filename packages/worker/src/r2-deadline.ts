// Deadlines on the R2 calls of the Account and the Directory. Work in the Account's operation queue
// and the Directory's job run awaits them, so one that never settles holds every operation behind
// it; past its deadline a call fails with a retryable 503 instead, and the work moves on.

import { STREAM_FLOOR_RATE } from "@cubby/jmap";

import { StatusError } from "./status-error";
import { raceTimer } from "./timeout";

/**
 * How long the Account or the Directory waits for an R2 head, get, list or delete to answer, and for each chunk of a
 * body it reads, before it gives up with a retryable 503. On 2026-10-25, 15:20 to 17:00 UTC, about
 * 0.5% of staging's R2 operations never settled, the stalls stuck to one object instance, and an
 * Email/parse whose head stalled held every later request to its Account for about 60 s, until the
 * client gave up. A healthy first byte comes within 1.5 s and the slowest stretch of a healthy
 * stream measured is 4 s (`streamDeadline`, ADR 0016), so 8 s is twice past either, and the
 * retryable answer to one stalled call comes inside a 10 s client request timeout.
 */
export const R2_CALL_TIMEOUT_MS = 8000;
/**
 * How long a multipart upload's `complete` has. Not measured: R2 assembles the parts, so it is
 * given more than one call's deadline. A backup that times out here retries the complete, finds
 * the upload gone and starts over (`uploadLost`), which costs a backup, never a wrong one.
 */
const COMPLETE_TIMEOUT_MS = 30_000;
/**
 * Keys per R2 delete call, each call under `R2_CALL_TIMEOUT_MS`. On staging on 2026-11-30 a delete
 * of a list page's 1,000 keys took past 8 s, so an erasure failed and retried after 30 s, every
 * run, for as long as its prefix held a full page; R2 applied each late delete, so it got there,
 * slowly and failing all the way.
 */
const DELETE_BATCH = 100;
const STALLED = Symbol("R2 stalled");
/** The start of the detail of the 503 a call past its deadline throws. */
export const R2_STALLED = "r2Stalled:";

/**
 * The time a whole read or a put of `size` bytes has: the call's deadline plus its bytes at the
 * 1 MB/s floor rate of `streamDeadline`. A healthy put completes in about 1 s (ADR 0016).
 */
export const transferDeadline = (size: number): number =>
  R2_CALL_TIMEOUT_MS + size / STREAM_FLOOR_RATE;

/**
 * `call`'s answer, or a retryable `StatusError` 503 once `ms` pass first; an answer that comes
 * later is dropped. The JMAP host answers it `serverUnavailable`, the edge 503 with Retry-After,
 * and the job runner backs the job off.
 */
export const withinR2 = async <T>(
  call: Promise<T>,
  ms: number,
  what: string
): Promise<T> => {
  const answer = await raceTimer(call, ms, STALLED);
  if (answer === STALLED) {
    throw new StatusError(
      503,
      `${R2_STALLED} R2 ${what} did not answer within ${Math.ceil(ms)} ms`
    );
  }
  return answer;
};

/**
 * `body`, each chunk asked for answered within `R2_CALL_TIMEOUT_MS`; past it the read is cancelled
 * and the stream errors with the retryable 503. Pulled only on demand, so a consumer that reads
 * slowly is never timed: only R2 is.
 */
const idleBounded = (
  body: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> => {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      cancel: (reason) => reader.cancel(reason),
      pull: async (controller) => {
        try {
          const chunk = await withinR2(
            reader.read(),
            R2_CALL_TIMEOUT_MS,
            "body read"
          );
          if (chunk.done) {
            controller.close();
          } else {
            controller.enqueue(chunk.value);
          }
        } catch (error) {
          void Promise.allSettled([reader.cancel(error)]);
          throw error;
        }
      },
    },
    { highWaterMark: 0 }
  );
};

/** The bytes a get returned: its range's length, else the object's size. */
const bodyLength = (object: R2ObjectBody): number => {
  const { range } = object;
  return range && "length" in range && range.length !== undefined
    ? range.length
    : object.size;
};

/** `object` with its body `idleBounded` and each whole read within `transferDeadline`. */
const boundedBody = (object: R2ObjectBody): R2ObjectBody => {
  let body: ReadableStream<Uint8Array> | undefined;
  const whole =
    <T>(read: () => Promise<T>) =>
    (): Promise<T> =>
      withinR2(read(), transferDeadline(bodyLength(object)), "body read");
  const reads: Record<string | symbol, unknown> = {
    arrayBuffer: whole(() => object.arrayBuffer()),
    blob: whole(() => object.blob()),
    bytes: whole(() => object.bytes()),
    json: whole(() => object.json()),
    text: whole(() => object.text()),
  };
  return new Proxy(object, {
    get: (target, property) => {
      if (property === "body") {
        body ??= idleBounded(target.body);
        return body;
      }
      if (property in reads) {
        return reads[property];
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};

/** The byte size of a put's value, or null for a stream, which its source paces. */
const valueSize = (
  value:
    | Parameters<R2Bucket["put"]>[1]
    | Parameters<R2MultipartUpload["uploadPart"]>[1]
): number | null => {
  if (value === null) {
    return 0;
  }
  if (typeof value === "string") {
    // At most three UTF-8 bytes a UTF-16 unit.
    return value.length * 3;
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return value.byteLength;
  }
  return value instanceof Blob ? value.size : null;
};

const boundedUpload = (upload: R2MultipartUpload): R2MultipartUpload =>
  ({
    abort: () => withinR2(upload.abort(), R2_CALL_TIMEOUT_MS, "abort"),
    complete: (parts: R2UploadedPart[]) =>
      withinR2(upload.complete(parts), COMPLETE_TIMEOUT_MS, "complete"),
    key: upload.key,
    uploadId: upload.uploadId,
    uploadPart: (
      partNumber: number,
      value: Parameters<R2MultipartUpload["uploadPart"]>[1],
      options?: R2UploadPartOptions
    ) =>
      withinR2(
        upload.uploadPart(partNumber, value, options),
        transferDeadline(valueSize(value) ?? 0),
        "uploadPart"
      ),
  }) as R2MultipartUpload;

/**
 * `bucket` with a deadline on every call: `R2_CALL_TIMEOUT_MS` for a head, get, list, delete or
 * abort, `transferDeadline` for a put, a part, and a body read whole; a body streams `idleBounded`.
 * A put of a stream is bounded by its source alone, as its length is not known here. The one caller
 * in the Account's operation queue or the Directory's jobs that passes one, `streamObject`
 * (`account/jobs.ts`: the blob delete's copy to the replica and `blob verify`'s restore from it),
 * brings its own `withinR2(transferDeadline(size))`. A get that answers late has its body cancelled;
 * any other late answer is dropped, so a caller that timed out applies nothing of it.
 */
export const boundedBucket = (bucket: R2Bucket): R2Bucket =>
  ({
    createMultipartUpload: async (key: string, options?: R2MultipartOptions) =>
      boundedUpload(
        await withinR2(
          bucket.createMultipartUpload(key, options),
          R2_CALL_TIMEOUT_MS,
          "createMultipartUpload"
        )
      ),
    delete: async (keys: string | string[]) => {
      if (typeof keys === "string") {
        return withinR2(bucket.delete(keys), R2_CALL_TIMEOUT_MS, "delete");
      }
      for (let at = 0; at < keys.length; at += DELETE_BATCH) {
        // oxlint-disable-next-line no-await-in-loop -- one batch at a time, each with its own deadline
        await withinR2(
          bucket.delete(keys.slice(at, at + DELETE_BATCH)),
          R2_CALL_TIMEOUT_MS,
          "delete"
        );
      }
    },
    get: async (key: string, options?: R2GetOptions) => {
      const getting = bucket.get(key, options);
      let object: R2ObjectBody | R2Object | null;
      try {
        object = await withinR2(getting, R2_CALL_TIMEOUT_MS, "get");
      } catch (error) {
        // A body that comes after the deadline is never read.
        void Promise.allSettled([
          // oxlint-disable-next-line promise/prefer-await-to-then -- whenever it comes
          getting.then((late) =>
            late && "body" in late ? late.body.cancel() : null
          ),
        ]);
        throw error;
      }
      return object && "body" in object ? boundedBody(object) : object;
    },
    head: (key: string) =>
      withinR2(bucket.head(key), R2_CALL_TIMEOUT_MS, "head"),
    list: (options?: R2ListOptions) =>
      withinR2(bucket.list(options), R2_CALL_TIMEOUT_MS, "list"),
    put: (
      key: string,
      value: Parameters<R2Bucket["put"]>[1],
      options?: R2PutOptions
    ) => {
      const putting = bucket.put(key, value, options);
      const size = valueSize(value);
      return size === null
        ? putting
        : withinR2(putting, transferDeadline(size), "put");
    },
    resumeMultipartUpload: (key: string, uploadId: string) =>
      boundedUpload(bucket.resumeMultipartUpload(key, uploadId)),
  }) as unknown as R2Bucket;

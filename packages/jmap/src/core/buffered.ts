// Buffered-size limits (ADR 0015, docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md): the
// most bytes one method reads into memory at once. A Durable Object isolate has 128 MB; a method
// that buffers its input whole (Blob/upload, Blob/copy, Email/import, Email/copy, Email/parse, a
// draft build, a submission) holds it plus about one copy, so these limits are checked from known
// sizes before anything is read. The HTTP upload and download endpoints stream, and so do the
// methods past MAX_BUFFERED that can, up to MAX_STREAMED.
import { Result } from "@cubby/result";

import { jmapError } from "./errors";
import type { JmapError } from "./errors";
import type { BlobAccess } from "./types";

const MIB = 1024 * 1024;

/**
 * The most bytes one buffered method holds as one object: RFC 9404 `maxSizeBlobSet` (Blob/upload
 * and Blob/copy results and whole sources), and the largest raw message Email/import, Email/copy,
 * Email/parse and EmailSubmission/set read whole, and that a draft build may generate.
 */
export const MAX_BUFFERED = 16 * MIB;

/**
 * The most bytes a method in the Account's operation queue streams of one message or blob, never
 * holding it, and the most Email/get reads of one message for part headers: the inbound limit, so
 * every delivered message can be read, copied and parsed (ADR 0015). It bounds how long one message
 * holds the queue: these streams run in it, not prepared outside it as an Upload's Email/import is,
 * and 25 MiB holds it about as long as a whole read of a 25 MiB message, some 3 s at R2's measured
 * rate and at most 46 s.
 */
export const MAX_STREAMED = 25 * MIB;

/**
 * The most bytes one method call streams past the buffered limit in the Account's queue: four
 * messages at `MAX_STREAMED`. Email/copy, Email/parse and Blob/copy take up to 500 objects, each
 * streamed in turn while the call holds the queue, so without it one call could hold the queue for
 * 500 streams. Four keep a call to about 13 s at the 8 MB/s measured for the streaming primitive
 * across regions, near an import preparation's 20 s deadline, and to at most four scaled deadlines
 * (4 x 46 s) at the 1 MB/s floor. A creation past it is refused `rateLimit` (a later call takes
 * it); an Email/parse whose blobs to stream pass it together is refused `requestTooLarge` before
 * any is read.
 */
export const STREAMED_PER_CALL = 4 * MAX_STREAMED;

/** One call's share of `STREAMED_PER_CALL`. */
export interface StreamAllowance {
  /** Counts a stream of `size` bytes against the call; false, counting nothing, once it would pass. */
  take: (size: number) => boolean;
}

export const streamAllowance = (): StreamAllowance => {
  let remaining = STREAMED_PER_CALL;
  return {
    take: (size) => {
      if (size > remaining) {
        return false;
      }
      remaining -= size;
      return true;
    },
  };
};

/** Octets in a base64 body the MIME builder writes: 76-character lines, each but the last ending CRLF. */
export const base64Length = (octets: number): number => {
  const characters = Math.ceil(octets / 3) * 4;
  return characters + Math.max(0, Math.ceil(characters / 76) - 1) * 2;
};

/**
 * The most unencoded attachment octets whose base64, written as the MIME builder writes it, fits
 * `octets` with `reserve` left for the header block, part headers, boundaries and text.
 */
export const attachmentsFitting = (octets: number, reserve: number): number => {
  const room = octets - reserve;
  /** Whole base64 lines that fit: 57 bytes become 76 characters and a CRLF. */
  const lines = Math.floor(room / 78);
  return lines * 57 + Math.max(0, Math.floor((room - lines * 78 - 2) / 4) * 3);
};

/** Room a draft keeps beside its attachments: the header block, part headers and boundaries. */
const DRAFT_RESERVE = 64 * 1024;

/**
 * `urn:cubby:ext` `maxSizeAttachmentsPerDraft`: the most decoded bytes of blob-sourced parts one
 * draft may carry, so that their base64 still fits `MAX_BUFFERED` with 64 KiB to spare. A
 * message/rfc822 part goes unencoded and may double, so a draft of them within this limit can
 * still pass `MAX_BUFFERED`; the build's preflight counts it as twice its size and refuses that.
 */
export const MAX_DRAFT_ATTACHMENTS = attachmentsFitting(
  MAX_BUFFERED,
  DRAFT_RESERVE
);

/**
 * At least the decoded size of a blob, found without reading its bytes: the `size` hook's answer
 * when it knows, else the `sizeBound` hook's bound for an encoded part. `null` for an unknown blob,
 * `undefined` when neither hook can tell (a test double); the caller then reads under its own cap.
 */
export const sizeAtMost = async (
  blobs: BlobAccess,
  blobId: string
): Promise<number | null | undefined> => {
  const size = await blobs.size?.(blobId);
  return size === undefined ? blobs.sizeBound?.(blobId) : size;
};

/** The SetError for a raw message over `MAX_BUFFERED`, refused unread by the methods that read it whole. */
const messageTooLarge = (): JmapError =>
  jmapError(
    "tooLarge",
    `a message read whole may be at most ${MAX_BUFFERED} bytes`,
    { maxSize: MAX_BUFFERED }
  );

/** `readMessage` once the blob's `sizeAtMost` is known. */
export const readSized = async (
  blobs: BlobAccess,
  blobId: string,
  bound: number | null | undefined
): Promise<Result<Uint8Array | null, JmapError>> => {
  if (bound === null) {
    return Result.ok(null);
  }
  if (bound !== undefined && bound > MAX_BUFFERED) {
    return Result.err(messageTooLarge());
  }
  const raw = await blobs.read(blobId);
  return raw && raw.length > MAX_BUFFERED
    ? Result.err(messageTooLarge())
    : Result.ok(raw);
};

/**
 * Reads a raw message no larger than `MAX_BUFFERED`, sized first (R2 `head`, or an encoded part's
 * bound) so a larger one is refused before any byte is read; null when the blob is missing, or
 * when there is no reader or blobId to read.
 */
export const readMessage = async (
  blobs: BlobAccess | undefined,
  blobId: string | null
): Promise<Result<Uint8Array | null, JmapError>> =>
  !blobs || blobId === null
    ? Result.ok(null)
    : readSized(blobs, blobId, await sizeAtMost(blobs, blobId));

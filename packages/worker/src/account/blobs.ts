import { createHash } from "node:crypto";
import type { Hash } from "node:crypto";

import { base32, base32Bytes, randomId } from "@cubby/directory";
import {
  StreamDeadlineError,
  streamDeadline,
  UploadDigestError,
} from "@cubby/jmap";
import type { BlobAccess, StreamedMessage } from "@cubby/jmap";
import { decodePart, decodePartBlobId, deliveryParser } from "@cubby/mime";
import type { DeliveryParser, PartRef } from "@cubby/mime";

import { sha256Base32 } from "../encoding";
import { decodePartStream } from "../http/blob-part-stream";
import {
  boundedBucket,
  R2_CALL_TIMEOUT_MS,
  transferDeadline,
  withinR2,
} from "../r2-deadline";

const STORED_ID = /^(?:b[a-z0-9]+|u[A-Za-z0-9_-]+|s[A-Za-z0-9_-]+)$/u;
const TOKEN = /^[A-Za-z0-9_-]+$/u;
const HASH = /^[a-z0-9]+$/u;
const FOLDERS: Record<string, string> = { b: "", s: "share/", u: "up/" };

const IDENTITY_ENCODINGS: ReadonlySet<string> = new Set(["7bit", "8bit"]);

/**
 * The most bytes an encoded part of `length` encoded bytes decodes to: base64 gives 6 bits per
 * alphabet character, quoted-printable at most one byte per encoded byte.
 */
const decodedAtMost = (part: PartRef): number =>
  part.encoding === "base64" ? Math.floor((part.length * 3) / 4) : part.length;

/** The metadata of a message stored under its content hash, `receivedAt` set to `at`. */
const messageMetadata = (
  accountId: string,
  kind: string,
  hash: string,
  size: number,
  at: number
): R2PutOptions => ({
  customMetadata: {
    accountId,
    envelopeTo: "",
    kind,
    receivedAt: new Date(at).toISOString(),
    sha256: hash,
    size: String(size),
  },
  httpMetadata: { contentType: "message/rfc822" },
});

const validPart = (part: PartRef | null): part is PartRef =>
  part !== null &&
  HASH.test(part.hash) &&
  Number.isSafeInteger(part.offset) &&
  Number.isSafeInteger(part.length) &&
  part.offset >= 0 &&
  part.length >= 0;

/** A SHA-256 in lowercase base32: 256 bits in 52 characters. */
const SHA256_BASE32 = /^[a-z2-7]{52}$/u;

/** Refuses a streamed message's record unless its hash and size are well formed. */
const checkRecord = (record: { sha256: string; size: number }): void => {
  if (
    !SHA256_BASE32.test(record.sha256) ||
    !Number.isSafeInteger(record.size) ||
    record.size < 0
  ) {
    throw new UploadDigestError("invalid upload record");
  }
};

/**
 * R2 refused a put whose bytes do not hash to its `sha256` option (`BadDigest`). Step 0 found the
 * error named "Error", with no code, and the error number only as the end of its message.
 */
const BAD_DIGEST = /\(10037\)$/u;

/** One read of a streamed message's source: its bytes and their size. */
interface Opened {
  size: number;
  body: ReadableStream<Uint8Array>;
}

/** Where one streamed message comes from and goes to, and the clock its deadline is kept by. */
interface StreamTarget {
  bucket: R2Bucket;
  /** One read of the source; null when it is missing. */
  open: () => Promise<Opened | null>;
  /** The message key of the recorded hash, or a scratch key (`scratch`). */
  key: string;
  /** Whether `key` is a fresh scratch key, deleted once its put lands and listed nowhere. */
  scratch: boolean;
  metadata: R2PutOptions;
  now: () => number;
}

/** One stream's parser and its deadline check, run after each chunk. */
interface Pass {
  parser: DeliveryParser;
  signal: AbortSignal;
  tick: () => void;
}

/** Rejects with the signal's reason once it aborts. */
const abortion = (signal: AbortSignal): Promise<never> =>
  // oxlint-disable-next-line promise/avoid-new -- settled by the signal
  new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });

/** The source, of its recorded size; null when it is missing. */
const openStreamed = async (
  target: StreamTarget,
  size: number,
  signal: AbortSignal
): Promise<Opened | null> => {
  const object = await target.open();
  if (object !== null && (signal.aborted || object.size !== size)) {
    await object.body.cancel();
    signal.throwIfAborted();
    throw new UploadDigestError(
      `upload is ${object.size} bytes, recorded as ${size}`
    );
  }
  return object;
};

/**
 * Hands each chunk to the put, when there is one, and to the parser (and the hash) while the put
 * takes it, then waits for the put before reading on, so its backpressure reaches the read.
 */
const pump = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  writer: WritableStreamDefaultWriter<Uint8Array> | null,
  hash: Hash | null,
  pass: Pass
): Promise<void> => {
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one chunk at a time, at the put's pace
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    const writing = writer?.write(chunk.value);
    pass.parser.push(chunk.value);
    hash?.update(chunk.value);
    // oxlint-disable-next-line no-await-in-loop -- the put's backpressure reaches the read
    await writing;
    pass.tick();
  }
  await writer?.close();
};

/** A failed put's error as the caller should see it: BadDigest becomes `UploadDigestError`. */
const putFailure = (error: unknown): unknown =>
  error instanceof Error && BAD_DIGEST.test(error.message)
    ? new UploadDigestError("upload does not match its recorded SHA-256", {
        cause: error,
      })
    : error;

/**
 * Reads the Upload once and sends each chunk two ways: into an unconditional put under its
 * recorded hash, which R2 checks with the `sha256` option, and into the parser. An explicit loop
 * rather than `tee()`, which would buffer chunks for the slower branch. False when the Upload is
 * missing.
 */
const putAndParse = async (
  target: StreamTarget,
  upload: { sha256: string; size: number },
  written: { hash: string; size: number }[],
  pass: Pass
): Promise<boolean> => {
  const object = await openStreamed(target, upload.size, pass.signal);
  if (object === null) {
    return false;
  }
  // workerd's put takes a stream only of known length; Node, in tests, has no FixedLengthStream.
  const { readable, writable } =
    typeof FixedLengthStream === "undefined"
      ? new TransformStream<Uint8Array, Uint8Array>()
      : new FixedLengthStream(upload.size);
  const reader = object.body.getReader();
  const writer = writable.getWriter();
  const stop = (reason: unknown): void => {
    void Promise.allSettled([reader.cancel(reason), writer.abort(reason)]);
  };
  /** Ends the other side too when one side fails. */
  const settle = async (side: Promise<unknown>): Promise<void> => {
    try {
      await side;
    } catch (error) {
      stop(error);
      throw error;
    }
  };
  pass.signal.addEventListener("abort", () => stop(pass.signal.reason), {
    once: true,
  });
  // Listed before the put starts: a put that fails may still have written.
  if (!target.scratch) {
    written.push({ hash: upload.sha256, size: upload.size });
  }
  const storing = target.bucket.put(target.key, readable, {
    ...target.metadata,
    sha256: base32Bytes(upload.sha256),
  });
  try {
    await Promise.all([
      settle(storing),
      settle(pump(reader, writer, null, pass)),
    ]);
  } catch (error) {
    pass.signal.throwIfAborted();
    throw putFailure(error);
  } finally {
    if (target.scratch) {
      void Promise.allSettled([
        // oxlint-disable-next-line promise/prefer-await-to-then -- once it lands, if it does
        storing.then(() => target.bucket.delete(target.key)),
      ]);
    }
  }
  return true;
};

/**
 * Reads the Upload once into the parser alone, for a hash whose object R2 already holds. With no
 * put to check the bytes, they are hashed here. False when the Upload is missing.
 */
const parseOnly = async (
  target: StreamTarget,
  upload: { sha256: string; size: number },
  pass: Pass
): Promise<boolean> => {
  const object = await openStreamed(target, upload.size, pass.signal);
  if (object === null) {
    return false;
  }
  const reader = object.body.getReader();
  pass.signal.addEventListener(
    "abort",
    () => {
      void Promise.allSettled([reader.cancel(pass.signal.reason)]);
    },
    { once: true }
  );
  const hash = createHash("sha256");
  await pump(reader, null, hash, pass);
  pass.signal.throwIfAborted();
  if (base32(hash.digest()) !== upload.sha256) {
    throw new UploadDigestError("upload does not match its recorded SHA-256");
  }
  return true;
};

/**
 * `BlobAccess.streamUpload` once the record is checked. The deadline is kept twice: by a timer,
 * and after each chunk by the clock, since workerd's timers can wait while I/O is ready all along.
 */
const streamToMessage = async (
  target: StreamTarget,
  upload: { sha256: string; size: number },
  written: { hash: string; size: number }[],
  options: {
    receivedAt: string;
    store?: boolean | "scratch";
    trustAuth?: boolean;
    deadline?: number;
  }
): Promise<StreamedMessage | null> => {
  const deadline = options.deadline ?? streamDeadline(upload.size);
  const endAt = target.now() + deadline;
  const controller = new AbortController();
  const expire = (): void =>
    controller.abort(new StreamDeadlineError(deadline));
  const pass: Pass = {
    parser: deliveryParser(
      { from: null, to: null },
      upload.sha256,
      options.receivedAt,
      { trustAuth: options.trustAuth ?? false }
    ),
    signal: controller.signal,
    tick: () => {
      if (target.now() > endAt) {
        expire();
      }
      controller.signal.throwIfAborted();
    },
  };
  const timer = setTimeout(expire, deadline);
  try {
    const found = await Promise.race([
      options.store === false
        ? parseOnly(target, upload, pass)
        : putAndParse(target, upload, written, pass),
      abortion(controller.signal),
    ]);
    return found
      ? { hash: upload.sha256, size: upload.size, ...pass.parser.end() }
      : null;
  } finally {
    clearTimeout(timer);
  }
};

/** The whole body of a bounded get (`boundedBucket`), within its deadline. */
const bytesOf = async (object: R2ObjectBody): Promise<Uint8Array> =>
  new Uint8Array(await object.arrayBuffer());

/**
 * The Account's R2 `BlobAccess`. Keys are validated before interpolation; a blobId can never escape
 * this Account's prefix. Every R2 call but a streamed message's or Upload's, which keep their own
 * deadlines (`streamDeadline`; `storeUploadStream`'s on each chunk and its signal), is made through
 * `boundedBucket`, or `put` below, so every body handed out is `idleBounded`.
 */
export const blobAccess = (
  bucket: R2Bucket,
  accountId: string,
  now: () => number = Date.now
): BlobAccess => {
  const prefix = `acct/${accountId}/`;
  const bounded = boundedBucket(bucket);
  const head = (key: string): Promise<R2Object | null> => bounded.head(key);
  const get = (
    key: string,
    options?: R2GetOptions
  ): Promise<R2ObjectBody | null> => bounded.get(key, options);
  /**
   * A put within `transferDeadline(size)`. A put to a fresh key (an Upload, a Share copy) that lands
   * after its deadline is deleted once it settles: no row will name it. A message's key is its
   * hash, which another Email may hold, so a late message put is left to the blob reconcile.
   */
  const put = async (
    key: string,
    value: ReadableStream | Uint8Array,
    options: R2PutOptions,
    size: number,
    fresh: boolean
  ): Promise<void> => {
    const putting = bucket.put(key, value, options);
    try {
      await withinR2(putting, transferDeadline(size), "put");
    } catch (error) {
      if (fresh) {
        // oxlint-disable-next-line promise/prefer-await-to-then -- once it lands, if it does
        void Promise.allSettled([putting.then(() => bucket.delete(key))]);
      }
      throw error;
    }
  };
  /** The R2 key of a `b`, `u` or `s` blobId, else null. */
  const storedKey = (blobId: string): string | null =>
    STORED_ID.test(blobId)
      ? `${prefix}${FOLDERS[blobId[0] ?? ""] ?? ""}${blobId.slice(1)}`
      : null;
  const readRange: BlobAccess["readRange"] = async (hash, offset, length) => {
    if (
      !HASH.test(hash) ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0
    ) {
      return null;
    }
    if (length === 0) {
      return (await head(`${prefix}${hash}`)) ? new Uint8Array() : null;
    }
    const object = await get(`${prefix}${hash}`, {
      range: { length, offset },
    });
    return object ? bytesOf(object) : null;
  };
  /**
   * One read of the source, as a stream of its decoded bytes; null when it is missing. Every
   * transfer encoding a part can carry (7bit, 8bit, base64, quoted-printable) decodes as a stream,
   * so no part is buffered.
   */
  const openSource = async (
    blobId: string
  ): Promise<ReadableStream<Uint8Array> | null> => {
    const part = decodePartBlobId(blobId);
    if (part) {
      if (!validPart(part)) {
        return null;
      }
      if (part.length === 0) {
        return (await head(`${prefix}${part.hash}`))
          ? new Blob([]).stream()
          : null;
      }
      const object = await get(`${prefix}${part.hash}`, {
        range: { length: part.length, offset: part.offset },
      });
      return object ? decodePartStream(object.body, part.encoding) : null;
    }
    const key = storedKey(blobId);
    const object = key === null ? null : await get(key);
    return object ? object.body : null;
  };
  /** For a part blobId: the part, once its message is known to hold its range; else undefined. */
  const storedPart = async (
    blobId: string
  ): Promise<PartRef | null | undefined> => {
    const part = decodePartBlobId(blobId);
    if (!part) {
      return undefined;
    }
    if (!validPart(part)) {
      return null;
    }
    const stored = await head(`${prefix}${part.hash}`);
    return stored && part.offset + part.length <= stored.size ? part : null;
  };
  /**
   * The target of a message streamed into this Account's key of its hash, or with `scratch` into a
   * fresh `up/` key that `putAndParse` deletes once its put settles, the hash's object untouched.
   */
  const streamTarget = (
    record: { sha256: string; size: number },
    open: StreamTarget["open"],
    scratch = false
  ): StreamTarget => ({
    bucket,
    key: scratch ? `${prefix}up/${randomId()}` : `${prefix}${record.sha256}`,
    metadata: messageMetadata(
      accountId,
      "message",
      record.sha256,
      record.size,
      now()
    ),
    now,
    open,
    scratch,
  });
  const headSize = async (blobId: string): Promise<number | null> => {
    const key = storedKey(blobId);
    const object = key === null ? null : await head(key);
    return object ? object.size : null;
  };
  return {
    /**
     * Streams the source into the Share key with the known decoded length: R2 to R2 through a
     * `FixedLengthStream`, reading the source exactly once. A length mismatch fails the put; a put
     * past its deadline ends the pipe too.
     */
    copyToShare: async (blobId, token, meta) => {
      if (!TOKEN.test(token)) {
        throw new Error("Invalid share token");
      }
      if (!Number.isSafeInteger(meta.size) || meta.size < 0) {
        throw new Error("Invalid share size");
      }
      const source = await openSource(blobId);
      if (source === null) {
        throw new Error("Share source disappeared");
      }
      const { readable, writable } = new FixedLengthStream(meta.size);
      const copying = new AbortController();
      try {
        await Promise.all([
          source.pipeTo(writable, { signal: copying.signal }),
          put(
            `${prefix}share/${token}`,
            readable,
            {
              customMetadata: {
                accountId,
                kind: "share",
                name: meta.name,
                shareId: meta.shareId,
                size: String(meta.size),
                type: meta.type,
              },
              httpMetadata: { contentType: meta.type },
            },
            meta.size,
            true
          ),
        ]);
      } catch (error) {
        copying.abort(error);
        throw error;
      }
    },
    deleteShareCopy: async (token) => {
      if (!TOKEN.test(token)) {
        throw new Error("Invalid share token");
      }
      await bounded.delete(`${prefix}share/${token}`);
    },
    /**
     * Streams the source through its decoder and counts the bytes; nothing is held. An unencoded
     * part or whole object answers from `head` without reading.
     */
    measure: async (blobId) => {
      const part = await storedPart(blobId);
      if (part === undefined) {
        return headSize(blobId);
      }
      if (part === null) {
        return null;
      }
      if (IDENTITY_ENCODINGS.has(part.encoding)) {
        return part.length;
      }
      const source = await openSource(blobId);
      if (source === null) {
        return null;
      }
      let size = 0;
      for await (const chunk of source) {
        size += chunk.byteLength;
      }
      return size;
    },
    /** One read of a blob as a stream, a part decoded, or a range of a whole object. */
    open: async (blobId, range) => {
      if (range === undefined) {
        return openSource(blobId);
      }
      const key = storedKey(blobId);
      if (
        key === null ||
        !Number.isSafeInteger(range.offset) ||
        !Number.isSafeInteger(range.length) ||
        range.offset < 0 ||
        range.length <= 0
      ) {
        return null;
      }
      const object = await get(key, { range });
      return object ? object.body : null;
    },
    read: async (blobId) => {
      const part = decodePartBlobId(blobId);
      if (part) {
        const bytes = await readRange(part.hash, part.offset, part.length);
        return bytes === null ? null : decodePart(bytes, part.encoding);
      }
      const key = storedKey(blobId);
      const object = key === null ? null : await get(key);
      return object ? bytesOf(object) : null;
    },
    readRange,
    /**
     * R2 `head` for `b`, `u` and `s`. An unencoded part's decoded size is its length, once the
     * message is known to hold it. An encoded part answers `undefined` (not cheaply known); its
     * `sizeBound` bounds it.
     */
    size: async (blobId) => {
      const part = decodePartBlobId(blobId);
      if (part && validPart(part) && !IDENTITY_ENCODINGS.has(part.encoding)) {
        // oxlint-disable-next-line unicorn/no-useless-undefined -- undefined means "use sizeBound"; null means unknown
        return undefined;
      }
      const stored = await storedPart(blobId);
      if (stored === undefined) {
        return headSize(blobId);
      }
      return stored === null ? null : stored.length;
    },
    /** `size`, else for an encoded part the most its encoded range decodes to, from `head` alone. */
    sizeBound: async (blobId) => {
      const part = await storedPart(blobId);
      if (part === undefined) {
        return headSize(blobId);
      }
      return part === null ? null : decodedAtMost(part);
    },
    storeMessage: async (raw, options) => {
      const hash = await sha256Base32(raw);
      const stored = options?.stored?.(hash) === true;
      if (stored && options?.scratch !== true) {
        return { hash, size: raw.byteLength };
      }
      // A stored hash's object is never written again: its metadata is the first write's.
      const key = stored ? `${prefix}up/${randomId()}` : `${prefix}${hash}`;
      await put(
        key,
        raw,
        messageMetadata(
          accountId,
          options?.kind ?? "message",
          hash,
          raw.byteLength,
          now()
        ),
        raw.byteLength,
        stored
      );
      if (stored) {
        void Promise.allSettled([bounded.delete(key)]);
      }
      return { hash, size: raw.byteLength };
    },
    storeUpload: async (bytes) => {
      const id = randomId();
      const digest = await sha256Base32(bytes);
      await put(
        `${prefix}up/${id}`,
        bytes,
        {
          customMetadata: {
            accountId,
            kind: "upload",
            receivedAt: new Date(now()).toISOString(),
            sha256: digest,
            size: String(bytes.byteLength),
          },
        },
        bytes.byteLength,
        true
      );
      return { blobId: `u${id}`, sha256: digest, size: bytes.byteLength };
    },
    /**
     * Puts the stream into a new Upload through a `FixedLengthStream`, which refuses a stream of
     * another length, hashing each chunk as the put takes it. R2 is timed, never the source, which
     * a client may send at its own pace: the put takes each chunk, and answers once the stream has
     * ended, within `R2_CALL_TIMEOUT_MS`; past it the call fails with the retryable 503. Once that
     * or `signal` ends the transfer, the stream and the put are abandoned, and an object the put
     * lands anyway is deleted once it settles, unawaited: no row will name it.
     */
    storeUploadStream: async (body, size, signal) => {
      const id = randomId();
      const key = `${prefix}up/${id}`;
      const { readable, writable } =
        typeof FixedLengthStream === "undefined"
          ? new TransformStream<Uint8Array, Uint8Array>()
          : new FixedLengthStream(size);
      const reader = body.getReader();
      const writer = writable.getWriter();
      const hash = createHash("sha256");
      let length = 0;
      const pumping = (async () => {
        for (;;) {
          // oxlint-disable-next-line no-await-in-loop -- one chunk at a time, at the put's pace
          const chunk = await reader.read();
          if (chunk.done) {
            break;
          }
          hash.update(chunk.value);
          length += chunk.value.length;
          // oxlint-disable-next-line no-await-in-loop -- the put's backpressure reaches the read
          await withinR2(writer.write(chunk.value), R2_CALL_TIMEOUT_MS, "put");
        }
        await withinR2(writer.close(), R2_CALL_TIMEOUT_MS, "put");
      })();
      const stop = (reason: unknown): void => {
        void Promise.allSettled([reader.cancel(reason), writer.abort(reason)]);
      };
      signal?.addEventListener("abort", () => stop(signal.reason), {
        once: true,
      });
      const putting = bucket.put(key, readable, {
        customMetadata: {
          accountId,
          kind: "upload",
          receivedAt: new Date(now()).toISOString(),
          size: String(size),
        },
      });
      const answered = (async () => {
        await pumping;
        return withinR2(putting, R2_CALL_TIMEOUT_MS, "put");
      })();
      let stored = false;
      try {
        await Promise.all(
          [answered, putting].map((side) =>
            side.catch((error: unknown) => {
              stop(error);
              throw error;
            })
          )
        );
        stored = !signal?.aborted;
      } finally {
        if (!stored) {
          void Promise.allSettled([
            (async () => {
              await Promise.allSettled([putting]);
              await bounded.delete(key);
            })(),
          ]);
        }
      }
      signal?.throwIfAborted();
      if (length !== size) {
        throw new Error(`the stream was ${length} bytes, not ${size}`);
      }
      return { blobId: `u${id}`, sha256: base32(hash.digest()), size };
    },
    streamMessage: async (source, written, options) => {
      checkRecord(source);
      return await streamToMessage(
        streamTarget(source, async () => {
          const body = await source.open();
          return body && { body, size: source.size };
        }),
        source,
        written,
        options
      );
    },
    streamUpload: async (upload, written, options) => {
      checkRecord(upload);
      const source = upload.blobId.startsWith("u")
        ? storedKey(upload.blobId)
        : null;
      return await streamToMessage(
        streamTarget(
          upload,
          async () => (source === null ? null : await bucket.get(source)),
          options.store === "scratch"
        ),
        upload,
        written,
        options
      );
    },
  };
};

// The R2 bucket of the Node tests. It counts operations and bytes, serves an object's body, or a
// range of it, in 64 KiB views of its bytes without copying them, and checks a put's `sha256` option
// as R2 does (`BadDigest`, nothing stored). With `keep: false` a put stores only its size, so a test
// of a large message holds no copy of what it wrote. `sample` runs at every chunk read or written,
// where a streamed path's memory is at its peak between awaits. Multipart uploads keep R2's rules
// (every part but the last of one size, at least `minPart`; `NoSuchUpload` once completed or
// aborted); with `keep: false` a completed object holds the bytes `lend` gave for its hash, so the
// test's own copy is all there is. `list` pages in key order, at most `listPage` keys a page, with
// the last key as the cursor, so later deletes do not move it. A delete of a key in `failDelete`
// fails as R2 can.
import { createHash } from "node:crypto";

const CHUNK = 64 * 1024;
const MIN_PART = 5 * 1024 * 1024;

export interface Stored {
  bytes: Uint8Array | null;
  size: number;
  customMetadata?: Record<string, string>;
  httpMetadata?: R2HTTPMetadata;
  /** When `list` says the object was uploaded, epoch ms. */
  uploaded?: number;
  /** The MD5 a put was given, reported back in `checksums`; not checked. */
  md5?: R2PutOptions["md5"];
}

interface Counts {
  gets: number;
  heads: number;
  puts: number;
  deletes: number;
  bytesRead: number;
  bytesWritten: number;
  /** Multipart uploads created, parts uploaded, completed and aborted. */
  multiparts: number;
  parts: number;
  completes: number;
  aborts: number;
}

interface Multipart {
  key: string;
  state: "open" | "completed" | "aborted";
  parts: Map<number, { bytes: Uint8Array | null; size: number }>;
  customMetadata?: Record<string, string>;
  /** The parts' hash, in the order they were sent. */
  hash: ReturnType<typeof createHash>;
}

type Value =
  | ReadableStream<Uint8Array>
  | ArrayBuffer
  | ArrayBufferView
  | string
  | null
  | Blob;

const noSuchUpload = (): Error =>
  new Error(
    "uploadPart: The specified multipart upload does not exist. (10024)"
  );

const toBytes = (
  digest: ArrayBuffer | ArrayBufferView | string
): Uint8Array => {
  if (typeof digest === "string") {
    return Buffer.from(digest, "hex");
  }
  return ArrayBuffer.isView(digest)
    ? new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength)
    : new Uint8Array(digest);
};

/** Fails as R2 does when a put's `sha256` option does not match its body. */
const checkDigest = (
  digest: Uint8Array,
  expected: R2PutOptions["sha256"]
): void => {
  if (
    expected !== undefined &&
    !Buffer.from(digest).equals(toBytes(expected))
  ) {
    throw new Error(
      "put: The SHA-256 checksum you specified did not match what we received. (10037)"
    );
  }
};

/** The metadata a put stores. */
const metadataOf = (
  options: R2PutOptions | undefined
): Pick<Stored, "customMetadata" | "httpMetadata" | "md5"> => ({
  ...(options?.md5 ? { md5: options.md5 } : {}),
  ...(options?.customMetadata
    ? { customMetadata: options.customMetadata }
    : {}),
  ...(options?.httpMetadata && !(options.httpMetadata instanceof Headers)
    ? { httpMetadata: options.httpMetadata }
    : {}),
});

/** The chunks of a put's value, without copying a byte array. */
const chunksOf = (
  value: Value
): Iterable<Uint8Array> | AsyncIterable<Uint8Array> => {
  if (value === null) {
    return [];
  }
  if (typeof value === "string") {
    return [new TextEncoder().encode(value)];
  }
  if (value instanceof ArrayBuffer) {
    return [new Uint8Array(value)];
  }
  if (ArrayBuffer.isView(value)) {
    return [new Uint8Array(value.buffer, value.byteOffset, value.byteLength)];
  }
  return value instanceof Blob ? value.stream() : value;
};

/** The bytes `range` selects. */
const select = (bytes: Uint8Array, range: R2GetOptions["range"]) => {
  if (!range || range instanceof Headers) {
    return bytes;
  }
  if ("suffix" in range) {
    return bytes.subarray(Math.max(0, bytes.length - range.suffix));
  }
  const offset = range.offset ?? 0;
  return bytes.subarray(
    offset,
    range.length === undefined ? undefined : offset + range.length
  );
};

/** A stream of `bytes` in 64 KiB views, counted into `counts` as they are read. */
const viewStream = (
  bytes: Uint8Array,
  counts: Counts,
  sample: () => void
): ReadableStream<Uint8Array> => {
  let offset = 0;
  return new ReadableStream({
    pull: (controller) => {
      sample();
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const view = bytes.subarray(offset, offset + CHUNK);
      offset += view.length;
      counts.bytesRead += view.length;
      controller.enqueue(view);
    },
  });
};

const objectOf = (key: string, stored: Stored): R2Object =>
  ({
    checksums: stored.md5 ? { md5: stored.md5 } : {},
    ...(stored.customMetadata ? { customMetadata: stored.customMetadata } : {}),
    etag: "etag",
    httpEtag: '"etag"',
    ...(stored.httpMetadata ? { httpMetadata: stored.httpMetadata } : {}),
    key,
    size: stored.size,
    storageClass: "Standard",
    uploaded: new Date(stored.uploaded ?? 0),
    version: "1",
  }) as unknown as R2Object;

export class FakeBucket {
  readonly objects = new Map<string, Stored>();
  readonly counts: Counts = {
    aborts: 0,
    bytesRead: 0,
    bytesWritten: 0,
    completes: 0,
    deletes: 0,
    gets: 0,
    heads: 0,
    multiparts: 0,
    parts: 0,
    puts: 0,
  };
  /** Every get, with its options. */
  readonly getCalls: { key: string; options?: R2GetOptions }[] = [];
  /** Keys deleted, in order. */
  readonly deleted: string[] = [];
  readonly failDelete = new Set<string>();
  readonly uploads = new Map<string, Multipart>();
  readonly #lent = new Map<string, Uint8Array>();
  readonly #keep: boolean;
  readonly #sample: () => void;
  readonly #minPart: number;
  readonly #listPage: number;

  constructor(
    options: {
      keep?: boolean;
      sample?: () => void;
      minPart?: number;
      listPage?: number;
    } = {}
  ) {
    this.#keep = options.keep ?? true;
    this.#sample = options.sample ?? (() => null);
    this.#minPart = options.minPart ?? MIN_PART;
    this.#listPage = options.listPage ?? 1000;
  }

  set(
    key: string,
    bytes: Uint8Array,
    extra: Omit<Stored, "bytes" | "size"> = {}
  ) {
    this.objects.set(key, { bytes, size: bytes.length, ...extra });
  }

  bytes(key: string): Uint8Array | null {
    return this.objects.get(key)?.bytes ?? null;
  }

  text(key: string): string | null {
    const bytes = this.bytes(key);
    return bytes ? new TextDecoder().decode(bytes) : null;
  }

  /** With `keep: false`: the bytes a completed multipart object of the same hash serves. */
  lend(bytes: Uint8Array): void {
    this.#lent.set(createHash("sha256").update(bytes).digest("hex"), bytes);
  }

  /** Multipart uploads neither completed nor aborted. */
  openUploads(): number {
    return [...this.uploads.values()].filter(
      (upload) => upload.state === "open"
    ).length;
  }

  createMultipartUpload(
    key: string,
    options?: R2MultipartOptions
  ): Promise<R2MultipartUpload> {
    this.counts.multiparts += 1;
    const uploadId = `upload-${this.counts.multiparts}`;
    this.uploads.set(uploadId, {
      hash: createHash("sha256"),
      key,
      parts: new Map(),
      state: "open",
      ...(options?.customMetadata
        ? { customMetadata: options.customMetadata as Record<string, string> }
        : {}),
    });
    return Promise.resolve(this.resumeMultipartUpload(key, uploadId));
  }

  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUpload {
    const upload = this.uploads.get(uploadId);
    if (!upload || upload.key !== key) {
      throw new Error("unknown upload");
    }
    return {
      abort: () => {
        if (upload.state !== "open") {
          return Promise.reject(noSuchUpload());
        }
        this.counts.aborts += 1;
        upload.state = "aborted";
        return Promise.resolve();
      },
      complete: (parts: R2UploadedPart[]) => this.#complete(upload, parts),
      key,
      uploadId,
      uploadPart: (partNumber: number, value: Uint8Array) => {
        if (upload.state !== "open") {
          return Promise.reject(noSuchUpload());
        }
        // A part may be sent again; a skipped number is a bug.
        if (partNumber > upload.parts.size + 1) {
          return Promise.reject(new Error("parts sent out of order"));
        }
        this.#sample();
        this.counts.parts += 1;
        this.counts.bytesWritten += value.length;
        upload.hash.update(value);
        upload.parts.set(partNumber, {
          bytes: this.#keep ? Uint8Array.from(value) : null,
          size: value.length,
        });
        return Promise.resolve({ etag: `etag-${partNumber}`, partNumber });
      },
    } as unknown as R2MultipartUpload;
  }

  #complete(upload: Multipart, uploaded: R2UploadedPart[]): Promise<R2Object> {
    if (upload.state !== "open") {
      return Promise.reject(noSuchUpload());
    }
    const parts = uploaded
      .toSorted((a, b) => a.partNumber - b.partNumber)
      .map((part) => {
        const found = upload.parts.get(part.partNumber);
        if (!found || part.etag !== `etag-${part.partNumber}`) {
          throw new Error(`complete: unknown part ${part.partNumber}`);
        }
        return found;
      });
    const sizes = new Set(parts.slice(0, -1).map((part) => part.size));
    const [size] = sizes;
    if (sizes.size > 1 || (size !== undefined && size < this.#minPart)) {
      return Promise.reject(
        new Error("complete: every part but the last must be one size")
      );
    }
    this.counts.completes += 1;
    upload.state = "completed";
    const total = parts.reduce((sum, part) => sum + part.size, 0);
    const stored: Stored = {
      bytes: this.#keep
        ? Buffer.concat(parts.map((part) => part.bytes ?? new Uint8Array()))
        : (this.#lent.get(upload.hash.digest("hex")) ?? null),
      size: total,
      ...(upload.customMetadata
        ? { customMetadata: upload.customMetadata }
        : {}),
    };
    this.objects.set(upload.key, stored);
    return Promise.resolve(objectOf(upload.key, stored));
  }

  get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
    this.counts.gets += 1;
    this.getCalls.push({ key, ...(options ? { options } : {}) });
    const stored = this.objects.get(key);
    if (!stored?.bytes) {
      return Promise.resolve(null);
    }
    const bytes = select(stored.bytes, options?.range);
    const read = () => {
      this.counts.bytesRead += bytes.length;
      return Uint8Array.from(bytes);
    };
    return Promise.resolve({
      ...objectOf(key, stored),
      arrayBuffer: () => Promise.resolve(read().buffer),
      blob: () => Promise.resolve(new Blob([read()])),
      body: viewStream(bytes, this.counts, this.#sample),
      bodyUsed: false,
      bytes: () => Promise.resolve(read()),
      json: <T>() =>
        Promise.resolve(JSON.parse(new TextDecoder().decode(read())) as T),
      ...(options?.range ? { range: options.range as R2Range } : {}),
      text: () => Promise.resolve(new TextDecoder().decode(read())),
    } as unknown as R2ObjectBody);
  }

  head(key: string): Promise<R2Object | null> {
    this.counts.heads += 1;
    const stored = this.objects.get(key);
    return Promise.resolve(stored ? objectOf(key, stored) : null);
  }

  delete(keys: string | string[]): Promise<void> {
    this.counts.deletes += 1;
    for (const key of [keys].flat()) {
      if (this.failDelete.has(key)) {
        return Promise.reject(new Error("R2 delete failed"));
      }
      this.deleted.push(key);
      this.objects.delete(key);
    }
    return Promise.resolve();
  }

  // fallow-ignore-next-line unused-class-member -- the code under test calls it as an R2Bucket
  list(options: R2ListOptions = {}): Promise<R2Objects> {
    const keys = [...this.objects.keys()]
      .filter(
        (key) =>
          key.startsWith(options.prefix ?? "") &&
          (options.cursor === undefined || key > options.cursor) &&
          (options.startAfter === undefined || key > options.startAfter)
      )
      .toSorted();
    const limit = Math.min(options.limit ?? 1000, this.#listPage);
    const page = keys.slice(0, limit);
    const truncated = limit < keys.length;
    return Promise.resolve({
      delimitedPrefixes: [],
      objects: page.map((key) =>
        objectOf(key, this.objects.get(key) as Stored)
      ),
      truncated,
      ...(truncated ? { cursor: page.at(-1) } : {}),
    } as R2Objects);
  }

  async put(
    key: string,
    value: Value,
    options?: R2PutOptions
  ): Promise<R2Object> {
    this.counts.puts += 1;
    const hash = createHash("sha256");
    const kept: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of chunksOf(value)) {
      this.#sample();
      hash.update(chunk);
      size += chunk.length;
      this.counts.bytesWritten += chunk.length;
      if (this.#keep) {
        kept.push(Uint8Array.from(chunk));
      }
    }
    checkDigest(hash.digest(), options?.sha256);
    const stored: Stored = {
      bytes: this.#keep ? new Uint8Array(Buffer.concat(kept)) : null,
      size,
      ...metadataOf(options),
    };
    this.objects.set(key, stored);
    return objectOf(key, stored);
  }
}

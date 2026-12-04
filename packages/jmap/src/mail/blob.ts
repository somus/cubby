/* oxlint-disable unicorn/prefer-code-point -- UTF-16 validity requires inspecting individual code units. */
// Blob/upload and Blob/get (RFC 9404), plus cross-Account Blob/copy (RFC 8620 section 6.3).
import { Result } from "@cubby/result";
import { z } from "zod";

import { StreamDeadlineError, withinDeadline } from "../core/blob-errors";
import type { Deadline } from "../core/blob-errors";
import { jsonSizer, overBudget, RESPONSE_BUDGET } from "../core/budget";
import {
  MAX_BUFFERED,
  MAX_DRAFT_ATTACHMENTS,
  MAX_STREAMED,
  sizeAtMost,
  streamAllowance,
} from "../core/buffered";
import type { StreamAllowance } from "../core/buffered";
import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type {
  AccountBinding,
  Args,
  BlobAccess,
  Limits,
  MethodContext,
  MethodResult,
} from "../core/types";
import {
  BlobId,
  BlobRef,
  Id,
  invalidObject,
  parseArgs,
  requireDependency,
  requireWrite,
  resolveId,
  tooManyIds,
  UnsignedInt,
  setResponse,
} from "./common";

export const BLOB = "urn:ietf:params:jmap:blob";

/** The most `data` sources one Blob/upload object takes, advertised as `maxDataSources` (RFC 9404 §3). */
export const MAX_DATA_SOURCES = 64;

/**
 * `maxSizeBlobSet`: the largest blob created, the largest source read whole, and the most bytes
 * Blob/get returns in one call. The configured value (`maxSizeUpload`) is honoured up to
 * `MAX_BUFFERED`, since every byte of it is held in memory (ADR 0015,
 * docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
 */
const blobSetLimit = (limits: Pick<Limits, "maxSizeBlobSet">): number =>
  Math.min(limits.maxSizeBlobSet ?? MAX_BUFFERED, MAX_BUFFERED);

/**
 * The most decoded bytes of blob-sourced parts one draft may carry (Email/set create): what fits
 * `MAX_BUFFERED` once base64-encoded, or `maxSizeBlobSet` when that is lower. It is advertised as
 * `urn:cubby:ext` `maxSizeAttachmentsPerDraft`, for clients that send large drafts through the
 * opt-in rewrite into Share links; the RFC 8621 `maxSizeAttachmentsPerEmail` is the lower send cap.
 */
export const draftAttachmentLimit = (
  limits: Pick<Limits, "maxSizeBlobSet">
): number => Math.min(blobSetLimit(limits), MAX_DRAFT_ATTACHMENTS);

/**
 * The buffered limits a server whose `maxSizeUpload` is `maxSizeUpload` advertises and enforces:
 * RFC 9404 `maxSizeBlobSet` (also the Account's `Limits.maxSizeBlobSet`), and `urn:cubby:ext`
 * `maxSizeAttachmentsPerDraft` and `maxSizeImport`, the largest message Email/import, Email/copy and
 * IMAP APPEND take (`importLimit`, ADR 0047). The Session and the Account both take them from here.
 */
export const bufferedLimits = (maxSizeUpload: number) => ({
  maxSizeAttachmentsPerDraft: draftAttachmentLimit({
    maxSizeBlobSet: maxSizeUpload,
  }),
  maxSizeBlobSet: blobSetLimit({ maxSizeBlobSet: maxSizeUpload }),
  maxSizeImport: Math.min(maxSizeUpload, MAX_STREAMED),
});

const tooLarge = (limit: number): JmapError =>
  jmapError("tooLarge", `the blob would exceed ${limit} bytes`, {
    maxSize: limit,
  });

/** A whole stored message, `b<hash>`, which `readRange` can serve without reading the rest. */
export const messageHash = (blobId: string): string | null =>
  /^b[a-z\d]+$/u.test(blobId) ? blobId.slice(1) : null;

/**
 * The byte size of a blob, or null when it does not exist. Uses the `size` hook, or `measure` for
 * an encoded part, so nothing is held; without either, the bytes are read.
 */
export const blobSize = async (
  blobs: BlobAccess,
  blobId: string
): Promise<number | null> => {
  const known = await blobs.size?.(blobId);
  if (known !== undefined) {
    return known;
  }
  if (blobs.measure) {
    return blobs.measure(blobId);
  }
  const bytes = await blobs.read(blobId);
  return bytes ? bytes.length : null;
};

/** Whether a blob exists, from its size or bound where the hooks give one. */
const blobExists = async (
  blobs: BlobAccess,
  blobId: string
): Promise<boolean> => {
  const bound = await sizeAtMost(blobs, blobId);
  return bound === undefined
    ? (await blobs.read(blobId)) !== null
    : bound !== null;
};
const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32_768) {
    binary += String.fromCodePoint(...bytes.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
};

const decodeBase64 = (value: string): Uint8Array | null => {
  if (
    !/^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/u.test(
      value
    )
  ) {
    return null;
  }
  try {
    return Uint8Array.from(
      atob(value),
      (character) => character.codePointAt(0) ?? 0
    );
  } catch {
    return null;
  }
};

const validUnicode = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 55_296 && unit <= 56_319) {
      const next = value.charCodeAt(index + 1);
      if (next < 56_320 || next > 57_343) {
        return false;
      }
      index += 1;
    } else if (unit >= 56_320 && unit <= 57_343) {
      return false;
    }
  }
  return true;
};

const InlineSource = z.union([
  z.strictObject({ "data:asText": z.string().nullable() }),
  z.strictObject({ "data:asBase64": z.string().nullable() }),
]);
const BlobSource = z.strictObject({
  blobId: BlobRef,
  length: UnsignedInt.nullable().optional(),
  offset: UnsignedInt.nullable().optional(),
});
const Source = z.union([InlineSource, BlobSource]);
const UploadObject = z.strictObject({
  data: z.array(Source).max(MAX_DATA_SOURCES),
  type: z.string().nullable().optional(),
});
const UploadArgs = z.object({
  accountId: Id,
  create: z.record(z.string(), z.unknown()),
});

const quotaAvailable = (ctx: MethodContext, additional = 0): boolean => {
  const settings = ctx.store.settings();
  return ctx.store.usedBytes() + additional <= settings.quotaSoftBytes;
};

const rangeUnavailable = (): JmapError =>
  jmapError("invalidProperties", "the requested blob range is unavailable", {
    properties: ["data"],
  });

const inlineBytes = (
  source: z.infer<typeof InlineSource>
): Result<Uint8Array, JmapError> => {
  if ("data:asText" in source) {
    const text = source["data:asText"] ?? "";
    return validUnicode(text)
      ? Result.ok(encoder.encode(text))
      : Result.err(
          jmapError("invalidProperties", "data:asText is not valid UTF-8", {
            properties: ["data"],
          })
        );
  }
  const decoded = decodeBase64(source["data:asBase64"] ?? "");
  return decoded
    ? Result.ok(decoded)
    : Result.err(
        jmapError("invalidProperties", "data:asBase64 is invalid", {
          properties: ["data"],
        })
      );
};

/** One data source with its length known; `bytes` is null until a blob source is read. */
interface PlannedSource {
  blobId: string | null;
  offset: number;
  length: number;
  /** The whole source size, when the `size` hook supplied it. */
  size: number | null;
  bytes: Uint8Array | null;
}

/** The range `[offset, offset + length)` of a whole blob, or an error when it is unavailable. */
const rangeOf = (
  bytes: Uint8Array,
  offset: number,
  length: number | null
): Result<Uint8Array, JmapError> => {
  const wanted = length ?? bytes.length - offset;
  return offset > bytes.length || wanted < 0 || wanted > bytes.length - offset
    ? Result.err(rangeUnavailable())
    : Result.ok(bytes.subarray(offset, offset + wanted));
};

/**
 * Plans a blob source the `size` hook cannot size (an encoded part): read only when its
 * `sizeBound` fits the limit, keeping a copy of the range wanted.
 */
const planUnsized = async (
  blobs: BlobAccess,
  source: { id: string; offset: number; length: number | null },
  limit: number,
  notFound: Result<never, JmapError>
): Promise<Result<PlannedSource, JmapError>> => {
  const bound = await blobs.sizeBound?.(source.id);
  if (bound === null) {
    return notFound;
  }
  if (bound !== undefined && bound > limit) {
    return Result.err(tooLarge(limit));
  }
  const whole = await blobs.read(source.id);
  if (!whole) {
    return notFound;
  }
  if (whole.length > limit) {
    return Result.err(tooLarge(limit));
  }
  const bytes = rangeOf(whole, source.offset, source.length);
  return bytes.isErr()
    ? bytes
    : Result.ok({
        blobId: source.id,
        // A copy of the range, so the rest of the source is not kept.
        bytes: Uint8Array.from(bytes.value),
        length: bytes.value.length,
        offset: source.offset,
        size: null,
      });
};

/**
 * Learns a source's length without holding more than `limit` bytes of it: inline data is decoded,
 * a blob source is sized by the `size` hook. A blob the hook cannot size (an encoded part) is read
 * only when its `sizeBound` fits the limit, and its range kept. Any source other than a stored
 * message is read whole, so its whole size must fit the limit even when a small range is wanted.
 */
const planSource = async (
  ctx: MethodContext,
  blobs: BlobAccess,
  source: z.infer<typeof Source>,
  limit: number
): Promise<Result<PlannedSource, JmapError>> => {
  if (!("blobId" in source)) {
    const bytes = inlineBytes(source);
    return bytes.isErr()
      ? bytes
      : Result.ok({
          blobId: null,
          bytes: bytes.value,
          length: bytes.value.length,
          offset: 0,
          size: null,
        });
  }
  const id = resolveId(ctx, source.blobId);
  const notFound = Result.err(
    jmapError("blobNotFound", `blob ${source.blobId} not found`)
  );
  if (!id) {
    return notFound;
  }
  const offset = source.offset ?? 0;
  const length = source.length ?? null;
  const size = await blobs.size?.(id);
  if (size !== undefined) {
    if (size === null) {
      return notFound;
    }
    const wanted = length ?? size - offset;
    if (offset > size || wanted < 0 || wanted > size - offset) {
      return Result.err(rangeUnavailable());
    }
    // Only a stored message can be read in part, so a larger source cannot be used.
    return messageHash(id) === null && size > limit
      ? Result.err(tooLarge(limit))
      : Result.ok({ blobId: id, bytes: null, length: wanted, offset, size });
  }
  return planUnsized(blobs, { id, length, offset }, limit, notFound);
};

/** Reads a planned blob source: a range of a stored message, else the whole blob, whose size planning checked. */
const readSource = async (
  blobs: BlobAccess,
  source: PlannedSource
): Promise<Result<Uint8Array, JmapError>> => {
  if (source.bytes || source.blobId === null) {
    return Result.ok(source.bytes ?? new Uint8Array());
  }
  const hash = messageHash(source.blobId);
  if (hash !== null && source.size !== null) {
    const bytes = await blobs.readRange(hash, source.offset, source.length);
    return bytes && bytes.length === source.length
      ? Result.ok(bytes)
      : Result.err(jmapError("blobNotFound"));
  }
  const whole = await blobs.read(source.blobId);
  return whole
    ? rangeOf(whole, source.offset, source.length)
    : Result.err(jmapError("blobNotFound"));
};

/** A view that is its whole buffer, so a writer may take it as it is. */
const ownsBuffer = (bytes: Uint8Array): boolean =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;

/**
 * The bytes of the planned sources, `total` long: a single source as read, else one buffer filled
 * one source at a time, so no more than the result and one source are held at once.
 */
const assemble = async (
  blobs: BlobAccess,
  planned: PlannedSource[],
  total: number
): Promise<Result<Uint8Array, JmapError>> => {
  const [only] = planned;
  if (planned.length === 1 && only) {
    const bytes = await readSource(blobs, only);
    if (bytes.isErr() || ownsBuffer(bytes.value)) {
      return bytes;
    }
    return Result.ok(Uint8Array.from(bytes.value));
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const source of planned) {
    // oxlint-disable-next-line no-await-in-loop
    const bytes = await readSource(blobs, source);
    if (bytes.isErr()) {
      return bytes;
    }
    // A source given only by its `length` is checked once read.
    if (bytes.value.length !== source.length) {
      return Result.err(rangeUnavailable());
    }
    out.set(bytes.value, offset);
    offset += source.length;
    source.bytes = null;
  }
  return Result.ok(out);
};

const uploadOne = async (
  ctx: MethodContext,
  blobs: BlobAccess,
  raw: unknown
): Promise<Result<Args, JmapError>> => {
  const parsed = UploadObject.safeParse(raw);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  if (!quotaAvailable(ctx)) {
    return Result.err(jmapError("overQuota"));
  }
  const limit = blobSetLimit(ctx.limits);
  const planned: PlannedSource[] = [];
  let total = 0;
  for (const source of parsed.data.data) {
    // Sources are ordered and may refer to an Upload created earlier in this request.
    // oxlint-disable-next-line no-await-in-loop
    const result = await planSource(ctx, blobs, source, limit);
    if (result.isErr()) {
      return result;
    }
    total += result.value.length;
    if (total > limit) {
      return Result.err(tooLarge(limit));
    }
    planned.push(result.value);
  }
  if (!quotaAvailable(ctx, total)) {
    return Result.err(jmapError("overQuota"));
  }
  const bytes = await assemble(blobs, planned, total);
  if (bytes.isErr()) {
    return bytes;
  }
  // A source given only by its `length` is checked once read.
  if (bytes.value.length !== total) {
    return Result.err(rangeUnavailable());
  }
  const stored = await blobs.storeUpload?.(bytes.value);
  if (!stored) {
    return Result.err(
      jmapError("serverFail", "the Upload writer is not configured")
    );
  }
  const recorded = ctx.store.recordUpload(stored);
  if (recorded.isErr()) {
    return Result.err(fromTagged(recorded.error));
  }
  return Result.ok({
    id: stored.blobId,
    size: stored.size,
    type: parsed.data.type ?? "application/octet-stream",
  });
};

const blobUpload = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(UploadArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  for (const check of [
    requireWrite(ctx),
    requireDependency(ctx.blobs?.storeUpload, "the Upload writer"),
    Object.keys(parsed.value.create).length > ctx.limits.maxObjectsInSet
      ? Result.err(
          jmapError(
            "requestTooLarge",
            `at most ${ctx.limits.maxObjectsInSet} objects per call`
          )
        )
      : Result.ok(),
  ]) {
    if (check.isErr()) {
      return check;
    }
  }
  const { blobs } = ctx;
  if (!blobs) {
    return Result.err(
      jmapError("serverFail", "the Upload writer is not configured")
    );
  }
  const created: Record<string, Args> = {};
  const notCreated: Record<string, JmapError> = {};
  for (const [creationId, value] of Object.entries(parsed.value.create)) {
    // Creations are sequential so later data sources can use a creation reference.
    // oxlint-disable-next-line no-await-in-loop
    const result = await uploadOne(ctx, blobs, value);
    if (result.isErr()) {
      notCreated[creationId] = result.error;
    } else {
      created[creationId] = result.value;
      ctx.createdIds.set(creationId, String(result.value.id));
    }
  }
  return Result.ok(
    setResponse({ accountId: ctx.accountId, created, notCreated })
  );
};

const BLOB_PROPERTIES = new Set([
  "data",
  "data:asBase64",
  "data:asText",
  "digest:sha-256",
  "size",
]);
const GetArgs = z.object({
  accountId: Id,
  ids: z.array(BlobRef),
  length: UnsignedInt.nullable().optional(),
  offset: UnsignedInt.nullable().optional(),
  properties: z.array(z.string()).nullable().optional(),
});

/** SHA-256 of the bytes in place: a view over an ArrayBuffer needs no copy. */
const digest = async (bytes: Uint8Array): Promise<string> => {
  const input =
    bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : Uint8Array.from(bytes);
  return base64(new Uint8Array(await crypto.subtle.digest("SHA-256", input)));
};

/** Properties whose value needs the blob's bytes; `size` alone does not. */
const DATA_PROPERTIES = new Set([
  "data",
  "data:asBase64",
  "data:asText",
  "digest:sha-256",
]);

/** A blob's whole size and the selected range of its bytes. */
interface Fetched {
  size: number;
  selected: Uint8Array;
  truncated: boolean;
}

const tooMuchData = (limit: number): JmapError =>
  jmapError(
    "requestTooLarge",
    `Blob/get returns at most ${limit} bytes of data per call; use the download endpoint`
  );

/** The selection of `range` from a blob of `size` bytes. */
const selector =
  (range: { offset: number; length: number | null }) => (size: number) => {
    const { offset, length } = range;
    const available = Math.max(0, size - offset);
    return {
      truncated: offset > size || (length !== null && length > available),
      wanted: Math.min(length ?? available, available),
    };
  };

interface FetchRequest {
  offset: number;
  select: ReturnType<typeof selector>;
  needData: boolean;
  budget: number;
}

/**
 * Fetches from a blob of known size without reading more than the budget: the size alone, or a
 * range of a stored message. Undefined when the blob must be read whole, which then fits.
 */
const fetchSized = async (
  blobs: BlobAccess,
  id: string,
  size: number,
  { budget, needData, offset, select }: FetchRequest
): Promise<Result<Fetched | null, JmapError> | undefined> => {
  const { truncated, wanted } = select(size);
  if (!needData) {
    return Result.ok({ selected: new Uint8Array(), size, truncated });
  }
  if (wanted > budget) {
    return Result.err(tooMuchData(budget));
  }
  const hash = messageHash(id);
  if (hash !== null) {
    const selected =
      wanted === 0
        ? new Uint8Array()
        : await blobs.readRange(hash, offset, wanted);
    return Result.ok(selected ? { selected, size, truncated } : null);
  }
  return size > budget ? Result.err(tooMuchData(budget)) : undefined;
};

/**
 * For a blob `size` cannot answer (an encoded part): null when it is missing, an error when its
 * `sizeBound` passes the budget, else undefined, so it is read whole.
 */
const fitsUnsized = async (
  blobs: BlobAccess,
  id: string,
  budget: number
): Promise<Result<Fetched | null, JmapError> | null | undefined> => {
  const bound = await blobs.sizeBound?.(id);
  if (bound === null) {
    return null;
  }
  return bound !== undefined && bound > budget
    ? Result.err(tooMuchData(budget))
    : undefined;
};

/** Reads a blob whole and selects from it; without the hooks the selection is checked here. */
const fetchWhole = async (
  blobs: BlobAccess,
  id: string,
  { budget, needData, offset, select }: FetchRequest
): Promise<Result<Fetched | null, JmapError>> => {
  const bytes = await blobs.read(id);
  if (!bytes) {
    return Result.ok(null);
  }
  const { truncated, wanted } = select(bytes.length);
  if (needData && wanted > budget) {
    return Result.err(tooMuchData(budget));
  }
  return Result.ok({
    selected: bytes.subarray(offset, offset + wanted),
    size: bytes.length,
    truncated,
  });
};

/**
 * Fetches the range `[offset, offset + length)` of one blob, reading no more than `budget` bytes.
 * A stored message is range-read; another blob is read whole, so its whole size (for an encoded
 * part, its `sizeBound`) must fit. The size alone of an encoded part is measured while streaming.
 */
const fetchBlob = async (
  blobs: BlobAccess,
  id: string,
  range: { offset: number; length: number | null },
  needData: boolean,
  budget: number
): Promise<Result<Fetched | null, JmapError>> => {
  const request = {
    budget,
    needData,
    offset: range.offset,
    select: selector(range),
  };
  const known = await blobs.size?.(id);
  const size =
    known === undefined && !needData ? await blobs.measure?.(id) : known;
  if (size === null) {
    return Result.ok(null);
  }
  const early =
    size === undefined
      ? await fitsUnsized(blobs, id, budget)
      : await fetchSized(blobs, id, size, request);
  if (early !== undefined) {
    return early ?? Result.ok(null);
  }
  return fetchWhole(blobs, id, request);
};

const renderBlob = async (
  id: string,
  blob: Fetched,
  properties: readonly string[]
): Promise<Args> => {
  const { selected } = blob;
  const out: Args = { id };
  let text: string | null = null;
  if (
    properties.some(
      (property) => property === "data" || property === "data:asText"
    )
  ) {
    try {
      text = utf8.decode(selected);
    } catch {
      out.isEncodingProblem = true;
    }
  }
  for (const property of properties) {
    if (property === "size") {
      out.size = blob.size;
    } else if (property === "data:asText") {
      out["data:asText"] = text;
    } else if (property === "data:asBase64") {
      out["data:asBase64"] = base64(selected);
    } else if (property === "data") {
      out[text === null ? "data:asBase64" : "data:asText"] =
        text ?? base64(selected);
    } else if (property === "digest:sha-256") {
      // oxlint-disable-next-line no-await-in-loop
      out[property] = await digest(selected);
    }
  }
  if (blob.truncated) {
    out.isTruncated = true;
  }
  return out;
};

const blobGet = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(GetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { ids, properties, offset = 0, length = null } = parsed.value;
  const tooMany = tooManyIds(ids, ctx.limits.maxObjectsInGet);
  if (tooMany.isErr()) {
    return tooMany;
  }
  const requested = properties ?? ["data", "size"];
  const unknown = requested.filter(
    (property) => !BLOB_PROPERTIES.has(property)
  );
  if (unknown.length > 0) {
    return Result.err(
      jmapError("invalidArguments", `unknown properties: ${unknown.join(", ")}`)
    );
  }
  if (!ctx.blobs) {
    return Result.err(
      jmapError("serverFail", "the blob reader is not configured")
    );
  }
  const needData = requested.some((property) => DATA_PROPERTIES.has(property));
  const range = { length, offset: offset ?? 0 };
  // The bytes read are bounded so the rendered list fits the response budget: base64 grows them
  // by a third, and the rendered list is measured as it grows for anything else (text escapes,
  // several data properties).
  const base64Possible = requested.some(
    (property) => property === "data" || property === "data:asBase64"
  );
  let budget = Math.min(
    blobSetLimit(ctx.limits),
    base64Possible ? Math.floor((RESPONSE_BUDGET * 3) / 4) : RESPONSE_BUDGET
  );
  const size = jsonSizer();
  let rendered = 0;
  const list: Args[] = [];
  const notFound: string[] = [];
  for (const raw of ids) {
    const id = resolveId(ctx, raw);
    // Reads are sequential and share one byte budget, which bounds peak memory and the response.
    const fetched = id
      ? // oxlint-disable-next-line no-await-in-loop
        await fetchBlob(ctx.blobs, id, range, needData, budget)
      : Result.ok(null);
    if (fetched.isErr()) {
      return fetched;
    }
    if (!id || !fetched.value) {
      notFound.push(raw);
    } else {
      budget -= fetched.value.selected.length;
      // oxlint-disable-next-line no-await-in-loop
      const item = await renderBlob(id, fetched.value, requested);
      rendered += size(item) + 1;
      if (rendered > RESPONSE_BUDGET) {
        return Result.err(overBudget());
      }
      list.push(item);
    }
  }
  return Result.ok({ accountId: ctx.accountId, list, notFound });
};

const CopyArgs = z.object({
  accountId: Id,
  blobIds: z.array(BlobId),
  fromAccountId: Id,
});

/**
 * The largest blob a Blob/copy between Accounts creates: up to `MAX_STREAMED` when the source can be
 * read as a stream and this Account can write one (`storeUploadStream`), lowered by a smaller
 * `maxSizeUpload`; else `maxSizeBlobSet`, since the blob is then held whole while it is written.
 */
const copyLimit = (ctx: MethodContext, source: BlobAccess): number => {
  const held = blobSetLimit(ctx.limits);
  return held === MAX_BUFFERED && source.open && ctx.blobs?.storeUploadStream
    ? Math.min(MAX_STREAMED, ctx.limits.maxSizeUpload ?? MAX_STREAMED)
    : held;
};

/** Records copied bytes written as an Upload of this Account; its blobId. */
const recordCopy = (
  ctx: MethodContext,
  stored: { blobId: string; size: number; sha256: string }
): Result<string, JmapError> => {
  const recorded = ctx.store.recordUpload(stored);
  return recorded.isErr()
    ? Result.err(fromTagged(recorded.error))
    : Result.ok(stored.blobId);
};

/** Writes copied bytes as an Upload of this Account and records it; its blobId. */
const storeCopy = async (
  ctx: MethodContext,
  bytes: Uint8Array
): Promise<Result<string, JmapError>> => {
  const stored = await ctx.blobs?.storeUpload?.(bytes);
  if (!stored) {
    return Result.err(
      jmapError("serverFail", "the Upload writer is not configured")
    );
  }
  return recordCopy(ctx, stored);
};

/**
 * The exact size of a blob to copy past the buffered limit, measured for an encoded part, once it
 * fits the copy limit and the soft limit; else the refusal, nothing read but the measure.
 */
const streamedSize = async (
  ctx: MethodContext,
  source: BlobAccess,
  blobId: string,
  size: number | undefined,
  limit: number
): Promise<Result<number, JmapError>> => {
  const exact = size ?? (await source.measure?.(blobId));
  if (exact === null) {
    return Result.err(jmapError("notFound"));
  }
  if (exact === undefined || exact > limit) {
    return Result.err(tooLarge(limit));
  }
  return quotaAvailable(ctx, exact)
    ? Result.ok(exact)
    : Result.err(jmapError("overQuota"));
};

/** `body` with each chunk read within `deadline`; past it the read is cancelled and the stream errors. */
const readWithin = (
  body: ReadableStream<Uint8Array>,
  deadline: Deadline
): ReadableStream<Uint8Array> => {
  const reader = body.getReader();
  return new ReadableStream({
    cancel: (reason) => reader.cancel(reason),
    pull: async (controller) => {
      try {
        const chunk = await deadline.within(reader.read());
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
  });
};

/**
 * Copies a blob over the buffered limit from another Account by streaming it into a new Upload,
 * so it is never held (ADR 0015). Its open, each chunk read and its write keep its scaled deadline;
 * a miss abandons the read and the put, and is too large, terminal. A write that settled is kept.
 * An R2 fault is a refusal a retry can get past.
 */
const streamCopy = async (
  ctx: MethodContext,
  source: BlobAccess,
  blobId: string,
  size: number,
  allowance: StreamAllowance
): Promise<Result<string, JmapError>> => {
  if (!allowance.take(size)) {
    return Result.err(
      jmapError(
        "rateLimit",
        "the call streamed as much as one call may; retry the copy"
      )
    );
  }
  const { open } = source;
  const write = ctx.blobs?.storeUploadStream;
  if (!(open && write)) {
    return Result.err(jmapError("notFound"));
  }
  try {
    const stored = await withinDeadline(size, ctx.now, async (deadline) => {
      const opening = open(blobId);
      let body: ReadableStream<Uint8Array> | null;
      try {
        body = await deadline.within(opening);
      } catch (error) {
        // A source that opens past the deadline is cancelled unread.
        // oxlint-disable-next-line promise/prefer-await-to-then -- whenever it opens
        void Promise.allSettled([opening.then((late) => late?.cancel())]);
        throw error;
      }
      // Only the timer races the write: the clock is checked as each chunk is read, and the write
      // deletes an object it landed once the signal aborts.
      return (
        body &&
        deadline.race(write(readWithin(body, deadline), size, deadline.signal))
      );
    });
    return stored ? recordCopy(ctx, stored) : Result.err(jmapError("notFound"));
  } catch (error) {
    return Result.err(
      error instanceof StreamDeadlineError
        ? jmapError(
            "tooLarge",
            `the blob did not stream within ${Math.ceil(error.deadline / 1000)} s, the time a blob of its size is given`
          )
        : jmapError(
            "rateLimit",
            "reading or writing the blob in R2 failed; retry the copy"
          )
    );
  }
};

/** Copies a blob of at most the copy limit by reading it whole, its known size or bound checked. */
const heldCopy = async (
  ctx: MethodContext,
  source: BlobAccess,
  blobId: string,
  known: { size: number | undefined; bound: number | undefined },
  limit: number
): Promise<Result<string, JmapError>> => {
  if (known.bound !== undefined && known.bound > limit) {
    return Result.err(tooLarge(limit));
  }
  if (known.size !== undefined && !quotaAvailable(ctx, known.size)) {
    return Result.err(jmapError("overQuota"));
  }
  const bytes = await source.read(blobId);
  if (!bytes) {
    return Result.err(jmapError("notFound"));
  }
  if (bytes.length > limit) {
    return Result.err(tooLarge(limit));
  }
  return quotaAvailable(ctx, bytes.length)
    ? storeCopy(ctx, bytes)
    : Result.err(jmapError("overQuota"));
};

/** A blob's size from `size`, and its bound: the size, else `sizeBound` for an encoded part. */
const copySize = async (source: BlobAccess, blobId: string) => {
  const size = await source.size?.(blobId);
  return {
    bound: size === undefined ? await source.sizeBound?.(blobId) : size,
    size,
  };
};

/**
 * Copies one blob from another Account, sized before it is read: its size, or for an encoded part
 * its bound, against the copy limit, and a known size against the quota. One over the buffered
 * limit streams when it can; any other is read whole.
 */
const copyOne = async (
  ctx: MethodContext,
  source: BlobAccess,
  blobId: string,
  allowance: StreamAllowance
): Promise<Result<string, JmapError>> => {
  if (!quotaAvailable(ctx)) {
    return Result.err(jmapError("overQuota"));
  }
  const limit = copyLimit(ctx, source);
  const { bound, size } = await copySize(source, blobId);
  if (size === null || bound === null) {
    return Result.err(jmapError("notFound"));
  }
  if (bound === undefined || bound <= MAX_BUFFERED || limit <= MAX_BUFFERED) {
    return heldCopy(ctx, source, blobId, { bound, size }, limit);
  }
  if (bound > limit) {
    // Refused from its bound, before an encoded part is measured.
    return Result.err(tooLarge(limit));
  }
  const exact = await streamedSize(ctx, source, blobId, size, limit);
  return exact.isErr()
    ? exact
    : streamCopy(ctx, source, blobId, exact.value, allowance);
};

/** Within one Account a blob is already where it is wanted: its blobId is the copy's (RFC 8620 §6.3). */
const copyInPlace = async (
  blobs: BlobAccess,
  blobId: string
): Promise<Result<string, JmapError>> =>
  (await blobExists(blobs, blobId))
    ? Result.ok(blobId)
    : Result.err(jmapError("notFound"));

/**
 * Between Accounts a copy is never deduplicated: every blob copied makes a new Upload. A client
 * retrying names only the blobs in `notCopied` (RFC 8620 §6.3); re-sending the whole call copies the
 * others again and stops at `STREAMED_PER_CALL` at the same blob.
 */
const blobCopy = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(CopyArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { blobIds, fromAccountId } = parsed.value;
  const inPlace = fromAccountId === ctx.accountId;
  const local: AccountBinding | null = inPlace
    ? ctx
    : ctx.account(fromAccountId);
  const remote = local ? null : (ctx.remoteAccount?.(fromAccountId) ?? null);
  // A remote source checks the caller's Role itself before anything is read from it.
  if (!(local || (remote && (await remote.readEmails([]))))) {
    return Result.err(jmapError("fromAccountNotFound"));
  }
  const source = { blobs: local ? local.blobs : remote?.blobs };
  for (const check of [
    requireWrite(ctx),
    requireDependency(source.blobs, "the source Account's blob reader"),
    inPlace
      ? Result.ok()
      : requireDependency(ctx.blobs?.storeUpload, "the Upload writer"),
    tooManyIds(blobIds, ctx.limits.maxObjectsInSet),
  ]) {
    if (check.isErr()) {
      return check;
    }
  }
  const sourceBlobs = source.blobs;
  if (!sourceBlobs) {
    return Result.err(
      jmapError("serverFail", "the source Account's blob reader is missing")
    );
  }
  const copied: Record<string, string> = {};
  const notCopied: Record<string, JmapError> = {};
  const allowance = streamAllowance();
  for (const blobId of blobIds) {
    // oxlint-disable-next-line no-await-in-loop
    const result = await (inPlace
      ? copyInPlace(sourceBlobs, blobId)
      : copyOne(ctx, sourceBlobs, blobId, allowance));
    if (result.isErr()) {
      notCopied[blobId] = result.error;
    } else {
      copied[blobId] = result.value;
    }
  }
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      copied,
      fromAccountId,
      notCopied,
    })
  );
};

export const blobMethods = { copy: blobCopy, get: blobGet, upload: blobUpload };

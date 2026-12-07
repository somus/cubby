import { base32, randomId } from "@cubby/directory";
import { lacking, mayUpload } from "@cubby/jmap";
import { decodePartBlobId } from "@cubby/mime";
import type { PartRef } from "@cubby/mime";

import type {
  AccountObject,
  AccountRpc,
  InternalContext,
  ShareDownloadClaim,
} from "../contracts";
import { sha256Base32 } from "../encoding";
import type { Env } from "../env";
import { errorStatus } from "../status-error";
import { maxSizeUpload } from "../upload-limit";
import {
  decodedStreamSize,
  decodePartStream,
  sliceStream,
} from "./blob-part-stream";
import { account as accountRpc, directory } from "./rpc";
import { serverSettings } from "./server-settings";

const OCTET_STREAM = "application/octet-stream";
const SIMPLE_BLOB_ID = /^[a-z0-9]+$/u;

interface ByteRange {
  end: number;
  start: number;
}

interface ShareResolution {
  accountId: string;
  expiresAt: number;
  shareId: string;
  object?: AccountObject;
}

const shareResolutionCaches = new WeakMap<
  DurableObjectNamespace,
  Map<string, { cachedUntil: number; value: ShareResolution }>
>();

const resolveShare = async (
  env: Env,
  ctx: InternalContext,
  token: string
): Promise<ShareResolution | null> => {
  let cache = shareResolutionCaches.get(env.DIRECTORY);
  if (!cache) {
    cache = new Map();
    shareResolutionCaches.set(env.DIRECTORY, cache);
  }
  const now = Date.now();
  const cached = cache.get(token);
  if (cached && cached.cachedUntil > now && cached.value.expiresAt > now) {
    return cached.value;
  }
  cache.delete(token);
  const value = await directory(env).resolveShareToken(ctx, token);
  if (!value || value.expiresAt <= now) {
    return null;
  }
  if (cache.size >= 1000) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  cache.set(token, {
    cachedUntil: Math.min(value.expiresAt, now + 60_000),
    value,
  });
  return value;
};

const problem = (type: string, status: number): Response =>
  Response.json(
    { type },
    {
      headers: { "content-type": "application/problem+json" },
      status,
    }
  );

const roleAtLeastReader = (ctx: InternalContext): boolean =>
  ctx.role === "reader" || ctx.role === "member" || ctx.role === "admin";

/** Uploading needs member or admin, and of a restricted app password what Blob/upload does. */
const mayWriteBlobs = (ctx: InternalContext): boolean =>
  (ctx.role === "member" || ctx.role === "admin") && mayUpload(ctx.allow);

const contentLength = (request: Request): number | null => {
  const value = request.headers.get("content-length");
  if (value === null || !/^(?:0|[1-9][0-9]*)$/u.test(value)) {
    return null;
  }
  const size = Number(value);
  return Number.isSafeInteger(size) ? size : null;
};

const safeMediaType = (value: string | null | undefined): string => {
  if (!value || /[\r\n]/u.test(value)) {
    return OCTET_STREAM;
  }
  try {
    const headers = new Headers({ "content-type": value });
    if (headers.get("content-type") === null) {
      return OCTET_STREAM;
    }
    return value;
  } catch {
    return OCTET_STREAM;
  }
};

const pipeBytes = async (
  readable: ReadableStream<Uint8Array>,
  writable: WritableStream<ArrayBuffer | ArrayBufferView>
): Promise<void> => {
  const reader = readable.getReader();
  const writer = writable.getWriter();
  try {
    while (true) {
      // oxlint-disable-next-line no-await-in-loop -- stream chunks are sequential and backpressured
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      // oxlint-disable-next-line no-await-in-loop -- preserve backpressure before reading the next chunk
      await writer.write(chunk.value);
    }
    await writer.close();
  } catch (error) {
    await Promise.allSettled([reader.cancel(error), writer.abort(error)]);
    throw error;
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
};

const digestStream = async (
  stream: ReadableStream<Uint8Array>
): Promise<{ bytes: number; sha256: string }> => {
  if (crypto.DigestStream !== undefined) {
    const digest = new crypto.DigestStream("SHA-256");
    await pipeBytes(stream, digest);
    return {
      bytes: Number(digest.bytesWritten),
      sha256: base32(new Uint8Array(await digest.digest)),
    };
  }

  // DigestStream is a Workers API. This branch keeps the fast Node test tier portable.
  const body = await new Response(stream).arrayBuffer();
  return {
    bytes: body.byteLength,
    sha256: await sha256Base32(body),
  };
};

// R2 `put()` takes a stream only of known length. Measured on a deployed Worker, 2026-10-13: the
// edge buffers a chunked request and hands it to the Worker with a Content-Length, so
// `request.body` always qualifies; any other stream, such as a TransformStream's readable side,
// fails at once with "Provided readable stream must have a known length" unless wrapped in a
// `FixedLengthStream`. A tee hashing beside the put matched the stored SHA-256 at 1, 20 and 90 MB;
// a put took about 4 s for 20 MB and 13 s for 90 MB, with or without the tee, within Free-plan
// memory.
const putKnownLength = async (
  bucket: R2Bucket,
  key: string,
  body: ReadableStream<Uint8Array>,
  size: number,
  options: R2PutOptions
): Promise<void> => {
  if (typeof FixedLengthStream === "undefined") {
    await bucket.put(key, body, options);
    return;
  }
  const fixed = new FixedLengthStream(size);
  const piping = pipeBytes(body, fixed.writable);
  const storing = bucket.put(key, fixed.readable, options);
  await Promise.all([piping, storing]);
};

const storeUpload = async (
  env: Env,
  key: string,
  body: ReadableStream<Uint8Array>,
  accountId: string,
  type: string,
  size: number
): Promise<{ sha256: string; size: number }> => {
  const [hashBranch, storageBranch] = body.tee();
  const receivedAt = Date.now().toString();
  const initialMetadata: R2PutOptions = {
    customMetadata: {
      accountId,
      kind: "upload",
      receivedAt,
      size: size.toString(),
    },
    httpMetadata: { contentType: type },
  };
  const hashing = digestStream(hashBranch);
  const storing = putKnownLength(
    env.MAIL,
    key,
    storageBranch,
    size,
    initialMetadata
  );
  const [{ bytes, sha256 }] = await Promise.all([hashing, storing]);
  if (bytes !== size) {
    await env.MAIL.delete(key);
    throw new RangeError("upload length differs from Content-Length");
  }

  // R2 metadata is fixed when put starts, so finalize it with one streaming self-copy.
  const firstPass = await env.MAIL.get(key);
  if (!firstPass) {
    throw new Error("stored upload disappeared before metadata finalization");
  }
  await env.MAIL.put(key, firstPass.body, {
    customMetadata: {
      accountId,
      kind: "upload",
      receivedAt,
      sha256,
      size: size.toString(),
    },
    httpMetadata: { contentType: type },
  });
  return { sha256, size };
};

const uploadLimit = async (env: Env, ctx: InternalContext): Promise<number> =>
  maxSizeUpload(await serverSettings(env, ctx));

/** Implements the RFC 8620 upload endpoint after the HTTP layer has resolved the caller. */
export const upload = async (
  request: Request,
  env: Env,
  ctx: InternalContext,
  accountId: string,
  object?: AccountObject
): Promise<Response> => {
  if (!mayWriteBlobs(ctx)) {
    return problem("forbidden", 403);
  }

  const declaredSize = contentLength(request);
  if (declaredSize === null && request.body !== null) {
    return problem("lengthRequired", 411);
  }
  const size = declaredSize ?? 0;
  if (size > (await uploadLimit(env, ctx))) {
    return problem("tooLarge", 413);
  }

  const account = accountRpc(env, accountId, object);
  if (!(await account.mayUpload(ctx, size))) {
    return problem("overQuota", 403);
  }

  const random = randomId();
  const blobId = `u${random}`;
  const key = `acct/${accountId}/up/${random}`;
  const type = safeMediaType(request.headers.get("content-type"));
  const body = request.body ?? new Blob([]).stream();
  const stored = await storeUpload(env, key, body, accountId, type, size);
  const recorded = await account.recordUpload(ctx, {
    blobId,
    sha256: stored.sha256,
    size: stored.size,
  });
  if (!recorded.ok) {
    await env.MAIL.delete(key);
    return problem(recorded.error, 403);
  }

  return Response.json({
    accountId,
    blobId,
    size: stored.size,
    type,
  });
};

const parseRange = (
  value: string | null,
  size: number
): ByteRange | "invalid" | null => {
  if (value === null) {
    return null;
  }
  const match = /^bytes=(?<start>\d*)-(?<end>\d*)$/u.exec(value);
  if (!match || size === 0) {
    return "invalid";
  }
  const { end: endText = "", start: startText = "" } = match.groups ?? {};
  if (startText === "" && endText === "") {
    return "invalid";
  }

  if (startText === "") {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return "invalid";
    }
    return { end: size - 1, start: Math.max(0, size - suffix) };
  }

  const start = Number(startText);
  const requestedEnd = endText === "" ? size - 1 : Number(endText);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    requestedEnd < start ||
    start >= size
  ) {
    return "invalid";
  }
  return { end: Math.min(requestedEnd, size - 1), start };
};

const contentDisposition = (name: string): string =>
  name === ""
    ? "attachment"
    : `attachment; filename*=UTF-8''${encodeURIComponent(name).replaceAll(
        /['()*]/gu,
        (character) =>
          `%${character.codePointAt(0)?.toString(16).toUpperCase()}`
      )}`;

const responseHeaders = (
  name: string,
  type: string,
  size: number,
  range: ByteRange | null,
  isShare: boolean
): Headers => {
  const headers = new Headers({
    "accept-ranges": "bytes",
    "content-disposition": contentDisposition(name),
    "content-length": (range ? range.end - range.start + 1 : size).toString(),
    "content-type": type,
    "x-content-type-options": "nosniff",
  });
  if (range) {
    headers.set("content-range", `bytes ${range.start}-${range.end}/${size}`);
  }
  if (isShare) {
    headers.set("cache-control", "private, no-store");
  } else {
    // Another site cannot embed a download as an image or script, where cached Basic credentials
    // would let it learn a blob's size or existence. A CORS fetch, as browser clients make with their
    // own Authorization, and opening the link are unaffected.
    headers.set("cross-origin-resource-policy", "same-origin");
  }
  return headers;
};

const rangeNotSatisfiable = (size: number): Response =>
  new Response(null, {
    headers: { "content-range": `bytes */${size}` },
    status: 416,
  });

/** Reads a whole stored object or its already-validated byte range. */
const getStoredObject = (
  bucket: R2Bucket,
  key: string,
  range: ByteRange | null
): Promise<R2ObjectBody | null> =>
  bucket.get(
    key,
    range
      ? { range: { length: range.end - range.start + 1, offset: range.start } }
      : undefined
  );

/** Serves a whole object with the metadata returned by the same R2 read. */
const readWholeStoredObject = async (
  bucket: R2Bucket,
  key: string,
  view: { isShare: boolean; name: string; type: string }
): Promise<Response> => {
  const object = await getStoredObject(bucket, key, null);
  return object
    ? new Response(object.body, {
        headers: responseHeaders(
          view.name,
          view.type,
          object.size,
          null,
          view.isShare
        ),
        status: 200,
      })
    : new Response(null, { status: 404 });
};

const readStoredObject = async (
  request: Request,
  env: Env,
  key: string,
  name: string,
  type: string,
  isShare: boolean
): Promise<Response> => {
  const rangeHeader = request.headers.get("range");
  if (request.method !== "HEAD" && rangeHeader === null) {
    return readWholeStoredObject(env.MAIL, key, { isShare, name, type });
  }
  const object = await env.MAIL.head(key);
  if (!object) {
    return new Response(null, { status: 404 });
  }
  const range = parseRange(rangeHeader, object.size);
  if (range === "invalid") {
    return rangeNotSatisfiable(object.size);
  }
  const headers = responseHeaders(name, type, object.size, range, isShare);
  if (request.method === "HEAD") {
    return new Response(null, { headers, status: range ? 206 : 200 });
  }
  const body = await getStoredObject(env.MAIL, key, range);
  if (!body) {
    return new Response(null, { status: 404 });
  }
  return new Response(body.body, {
    headers,
    status: range ? 206 : 200,
  });
};

const readUnencodedPart = async (
  request: Request,
  env: Env,
  key: string,
  part: PartRef,
  name: string,
  type: string
): Promise<Response> => {
  const range = parseRange(request.headers.get("range"), part.length);
  if (range === "invalid") {
    return rangeNotSatisfiable(part.length);
  }
  const length = range ? range.end - range.start + 1 : part.length;
  const headers = responseHeaders(name, type, part.length, range, false);
  if (request.method === "HEAD") {
    return new Response(null, { headers, status: range ? 206 : 200 });
  }
  const object = await env.MAIL.get(key, {
    range: {
      length,
      offset: part.offset + (range?.start ?? 0),
    },
  });
  return object
    ? new Response(object.body, { headers, status: range ? 206 : 200 })
    : new Response(null, { status: 404 });
};

const readEncodedPart = async (
  request: Request,
  env: Env,
  key: string,
  part: PartRef,
  name: string,
  type: string
): Promise<Response> => {
  const firstPass = await env.MAIL.get(key, {
    range: { length: part.length, offset: part.offset },
  });
  if (!firstPass) {
    return new Response(null, { status: 404 });
  }
  const decodedSize = await decodedStreamSize(firstPass.body, part.encoding);
  const range = parseRange(request.headers.get("range"), decodedSize);
  if (range === "invalid") {
    return rangeNotSatisfiable(decodedSize);
  }
  const headers = responseHeaders(name, type, decodedSize, range, false);
  if (request.method === "HEAD") {
    return new Response(null, { headers, status: range ? 206 : 200 });
  }
  const secondPass = await env.MAIL.get(key, {
    range: { length: part.length, offset: part.offset },
  });
  if (!secondPass) {
    return new Response(null, { status: 404 });
  }
  const decoded = decodePartStream(secondPass.body, part.encoding);
  const body = range
    ? sliceStream(decoded, range.start, range.end - range.start + 1)
    : decoded;
  return new Response(body, { headers, status: range ? 206 : 200 });
};

const readPart = async (
  request: Request,
  env: Env,
  accountId: string,
  blobId: string,
  name: string,
  type: string
): Promise<Response> => {
  const part = decodePartBlobId(blobId);
  if (!part) {
    return new Response(null, { status: 404 });
  }
  const key = `acct/${accountId}/${part.hash}`;
  const stored = await env.MAIL.head(key);
  if (
    !stored ||
    part.offset > stored.size ||
    part.length > stored.size - part.offset
  ) {
    return new Response(null, { status: 404 });
  }
  if (part.encoding === "7bit" || part.encoding === "8bit") {
    return readUnencodedPart(request, env, key, part, name, type);
  }
  return readEncodedPart(request, env, key, part, name, type);
};

/** A card's photo (a `k` blobId), which its Account object reads from the card. */
const readCardMedia = async (
  request: Request,
  env: Env,
  ctx: InternalContext,
  target: { accountId: string; object: AccountObject | undefined },
  blobId: string,
  name: string,
  type: string
): Promise<Response> => {
  const bytes = await accountRpc(
    env,
    target.accountId,
    target.object
  ).readCardMedia(ctx, blobId);
  if (!bytes) {
    return new Response(null, { status: 404 });
  }
  const size = bytes.length;
  const range = parseRange(request.headers.get("range"), size);
  if (range === "invalid") {
    return rangeNotSatisfiable(size);
  }
  return new Response(range ? bytes.slice(range.start, range.end + 1) : bytes, {
    headers: responseHeaders(name, type, size, range, false),
    status: range ? 206 : 200,
  });
};

/**
 * A sharee's download of a stored message (`b<hash>`) or one of its parts (`p...`), once the
 * Account says a visible Email is that message; 404 otherwise, as for a blob that does not exist.
 */
const readShareeMessage = async (
  request: Request,
  env: Env,
  ctx: InternalContext,
  target: { accountId: string; object: AccountObject | undefined },
  blobId: string,
  as: { name: string; type: string }
): Promise<Response> => {
  const hash = blobId.startsWith("b")
    ? blobId.slice(1)
    : decodePartBlobId(blobId)?.hash;
  if (
    hash === undefined ||
    !SIMPLE_BLOB_ID.test(hash) ||
    !(await accountRpc(env, target.accountId, target.object).shareeMayRead(
      ctx,
      hash
    ))
  ) {
    return new Response(null, { status: 404 });
  }
  return blobId.startsWith("p")
    ? readPart(request, env, target.accountId, blobId, as.name, as.type)
    : readStoredObject(
        request,
        env,
        `acct/${target.accountId}/${hash}`,
        as.name,
        as.type,
        false
      );
};

/** Streams an authenticated Account-scoped blob after the HTTP layer has resolved the Grant. */
export const download = (
  request: Request,
  env: Env,
  ctx: InternalContext,
  accountId: string,
  blobId: string,
  name: string,
  object?: AccountObject
): Promise<Response> => {
  const type = safeMediaType(new URL(request.url).searchParams.get("type"));
  // A restricted app password reads with `read` (ADR 0065).
  if (lacking(ctx.allow, ["read"]) !== null) {
    return Promise.resolve(problem("forbidden", 403));
  }
  if (!roleAtLeastReader(ctx)) {
    // A sharee may read a photo of a card they see, and a message they see or its parts (ADR
    // 0033), which the Account checks; no other blob of the Account exists for them.
    if (ctx.access !== "shares") {
      return Promise.resolve(problem("forbidden", 403));
    }
    return blobId.startsWith("k")
      ? readCardMedia(
          request,
          env,
          ctx,
          { accountId, object },
          blobId,
          name,
          type
        )
      : readShareeMessage(request, env, ctx, { accountId, object }, blobId, {
          name,
          type,
        });
  }
  if (blobId.startsWith("p")) {
    return readPart(request, env, accountId, blobId, name, type);
  }
  if (blobId.startsWith("k")) {
    return readCardMedia(
      request,
      env,
      ctx,
      { accountId, object },
      blobId,
      name,
      type
    );
  }

  const prefix = blobId.slice(0, 1);
  const value = blobId.slice(1);
  if (!SIMPLE_BLOB_ID.test(value)) {
    return Promise.resolve(new Response(null, { status: 404 }));
  }
  let key: string;
  if (prefix === "b") {
    key = `acct/${accountId}/${value}`;
  } else if (prefix === "u") {
    key = `acct/${accountId}/up/${value}`;
  } else if (prefix === "s") {
    key = `acct/${accountId}/share/${value}`;
  } else {
    return Promise.resolve(new Response(null, { status: 404 }));
  }
  return readStoredObject(request, env, key, name, type, false);
};

/**
 * A Share is served on the Cubby origin to anyone holding its link, so a type a browser renders as
 * a document (`text/*`, XHTML, SVG) goes out as `application/octet-stream`; with `nosniff` and an
 * attachment disposition it downloads and never runs as a page of this origin.
 */
const publicShareType = (value: string): string => {
  const type = safeMediaType(value);
  const essence = type.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return essence.startsWith("text/") ||
    essence === "application/xhtml+xml" ||
    essence === "image/svg+xml"
    ? OCTET_STREAM
    : type;
};

/** A disabled (soft-deleted) Account refuses every call with a 410; its Shares are gone. */
const claimDownload = async (
  account: AccountRpc,
  ctx: InternalContext,
  shareId: string
): Promise<ShareDownloadClaim> => {
  try {
    return await account.claimShareDownload(ctx, shareId);
  } catch (error) {
    if (errorStatus(error) === 410) {
      return { ok: false, reason: "notFound" };
    }
    throw error;
  }
};

/**
 * Resolves and serves a public Share token; the token is the sole external credential. The
 * Directory token cache only routes the request: the Account's claim, awaited before any byte is
 * streamed, is authoritative for expiry, revocation and `maxDownloads`.
 * Every GET, ranged or not, claims one download. HEAD is refused: answering it without a claim
 * would disclose an exhausted Share's name and size, and claiming on it would spend a download.
 */
export const share = async (
  request: Request,
  env: Env,
  ctx: InternalContext,
  token: string,
  name: string
): Promise<Response> => {
  if (request.method === "HEAD") {
    return new Response(null, { headers: { allow: "GET" }, status: 405 });
  }
  if (!SIMPLE_BLOB_ID.test(token)) {
    return new Response(null, { status: 404 });
  }
  const resolved = await resolveShare(env, ctx, token);
  if (!resolved || resolved.expiresAt <= Date.now()) {
    return new Response(null, { status: 404 });
  }
  const key = `acct/${resolved.accountId}/share/${token}`;
  const object = await env.MAIL.head(key);
  if (!object) {
    return new Response(null, { status: 404 });
  }
  const range = parseRange(request.headers.get("range"), object.size);
  if (range === "invalid") {
    return rangeNotSatisfiable(object.size);
  }
  const publicContext: InternalContext = { ...ctx, role: null, userId: null };
  const account = accountRpc(env, resolved.accountId, resolved.object);
  const claim = await claimDownload(account, publicContext, resolved.shareId);
  if (!claim.ok || claim.token !== token) {
    return new Response(null, { status: 404 });
  }
  const body = await getStoredObject(env.MAIL, key, range);
  if (!body) {
    return new Response(null, { status: 404 });
  }
  // The stored Share name is authoritative; the route parameter only shapes the public URL.
  return new Response(body.body, {
    headers: responseHeaders(
      claim.name || name,
      publicShareType(claim.type),
      object.size,
      range,
      true
    ),
    status: range ? 206 : 200,
  });
};

// Methods over a stored message or blob past the buffered limit (ADR 0015,
// docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md): Email/get reads part headers from
// the ranges between the largest leaf bodies, never the whole message, and answers none once those
// ranges pass MAX_STREAMED; Email/copy and Email/import of a stored message stream it, up to
// MAX_STREAMED, through BlobAccess.streamMessage; Email/parse parses one streamed read and reads
// body values in ranges; Blob/copy streams a blob into a new Upload (storeUploadStream).
import { createHash } from "node:crypto";

import {
  decodePartBlobId,
  deliveryParser,
  encodePartBlobId,
} from "@cubby/mime";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_BUFFERED,
  StreamDeadlineError,
  streamDeadline,
  UploadDigestError,
} from "../src";
import type { BlobAccess, JmapError } from "../src";
import { MAX_STREAMED, STREAMED_PER_CALL } from "../src/core/buffered";
import { BLOB } from "../src/mail/blob";
import {
  account,
  call,
  config,
  contentHash,
  ok,
  request,
  T0,
  USING,
} from "./harness";
import type { Account } from "./harness";

const MIB = 1024 * 1024;

const opened: Account[] = [];
afterEach(() => {
  for (const a of opened.splice(0)) {
    a.db.close();
  }
});

/**
 * An Account whose blob access sizes a blob as the Worker's does, without reading it: a whole
 * object or an unencoded part by its length, an encoded part not at all (its `sizeBound` bounds it).
 */
const open = (id = "a1"): Account => {
  const a = account(id);
  opened.push(a);
  const blobs: BlobAccess = a.blobs;
  blobs.size = (blobId) => {
    const part = decodePartBlobId(blobId);
    const whole = part
      ? a.blobs.messages.get(part.hash)
      : (a.blobs.messages.get(blobId.slice(1)) ?? a.blobs.uploads.get(blobId));
    const known = !part || part.encoding === "7bit" || part.encoding === "8bit";
    let size: number | null | undefined = whole
      ? (part?.length ?? whole.length)
      : null;
    if (!known) {
      size = undefined;
    }
    return Promise.resolve(size);
  };
  return a;
};

const HEAD = `From: sender@example.org\r\nSubject: big\r\nMessage-ID: <big@example.org>\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\nX-Tag: text\r\n\r\nhello\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\nX-Tag: attachment\r\n\r\n`;
const TAIL =
  "\r\n--b\r\nContent-Type: text/plain\r\nX-Tag: after\r\n\r\nbye\r\n--b--\r\n";

/** A message of exactly `size` bytes: a text part, a base64 attachment filling it, a text part. */
const attachment = (size: number): string => {
  const room = size - HEAD.length - TAIL.length;
  const line = `${"QUJD".repeat(19)}\r\n`;
  const body = line.repeat(Math.floor(room / line.length));
  return `${HEAD}${body}${"A".repeat(room - body.length)}${TAIL}`;
};

/** A message of exactly `size` bytes in text parts of at most 200 KiB: no leaf body is skipped. */
const smallParts = (size: number): string => {
  const head = `Subject: parts\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n`;
  const part = "--b\r\nContent-Type: text/plain\r\nX-Tag: part\r\n\r\n";
  const close = "\r\n--b--\r\n";
  const fill = 200 * 1024;
  const pieces: string[] = [head];
  let used = head.length + close.length;
  while (used + part.length + fill + 2 < size) {
    pieces.push(part, "x".repeat(fill), "\r\n");
    used += part.length + fill + 2;
  }
  pieces.push(part, "y".repeat(size - used - part.length), close);
  return pieces.join("");
};

const getHeaders = (a: Account, id: string) =>
  ok(a, "Email/get", {
    bodyProperties: ["partId", "header:X-Tag:asText"],
    ids: [id],
    properties: ["bodyStructure"],
  }).then(
    (result) =>
      (result.list as { bodyStructure: { subParts: unknown[] } }[])[0]
        ?.bodyStructure.subParts
  );

describe("Email/get part headers of a stored message", () => {
  it("reads a delivered 20 MiB message's part headers from the ranges around its attachment", async () => {
    const a = open();
    const raw = attachment(20 * MIB);
    const id = await a.deliverRaw(raw);
    expect(await getHeaders(a, id)).toMatchObject([
      { "header:X-Tag:asText": "text", partId: "1" },
      { "header:X-Tag:asText": "attachment", partId: "2" },
      { "header:X-Tag:asText": "after", partId: "3" },
    ]);
    // The header, the first part and the part after the attachment; never the attachment.
    expect(a.blobs.opened).toBe(HEAD.length + TAIL.length);
  });

  it("reads a message whose header ranges come to MAX_STREAMED, and none of one a byte past it", async () => {
    const a = open();
    const at = await a.deliverRaw(smallParts(MAX_STREAMED));
    const subParts = await getHeaders(a, at);
    expect(subParts?.length).toBeGreaterThan(100);
    expect(subParts?.[0]).toMatchObject({
      "header:X-Tag:asText": "part",
      partId: "1",
    });
    expect(a.blobs.opened).toBe(MAX_STREAMED);

    const past = await a.deliverRaw(smallParts(MAX_STREAMED + 1));
    const unread = await getHeaders(a, past);
    expect(unread?.[0]).toMatchObject({
      "header:X-Tag:asText": null,
      partId: "1",
    });
    expect(a.blobs.opened).toBe(MAX_STREAMED);
  });
});

/**
 * Pushes a stream through the delivery parser, as the Worker's primitive does, and checks it
 * against its hash: its bytes and record, or `UploadDigestError`.
 */
const parseChecked = async (
  body: ReadableStream<Uint8Array>,
  source: { sha256: string },
  options: { receivedAt: string; trustAuth?: boolean }
) => {
  const parser = deliveryParser(
    { from: null, to: null },
    source.sha256,
    options.receivedAt,
    { trustAuth: options.trustAuth === true }
  );
  const hash = createHash("sha256");
  const kept: Uint8Array[] = [];
  for await (const chunk of body) {
    parser.push(chunk);
    hash.update(chunk);
    kept.push(chunk);
  }
  if (hash.digest("hex") !== source.sha256) {
    throw new UploadDigestError("upload does not match its recorded SHA-256");
  }
  return { bytes: Buffer.concat(kept), parsed: parser.end() };
};

/** Where a fault strikes the fake stream: before its put, or after the put landed. */
type Fault = "before" | "after" | null;

/**
 * Gives the Account a `streamMessage` that behaves as the Worker's: it lists the hash before its
 * put, pushes the source through the delivery parser chunk by chunk, checks the hash and stores
 * nothing when it differs. `fault` makes it fail as R2 would, `error` names what it throws.
 */
const streaming = (
  a: Account,
  fault: () => { at: Fault; error?: Error } = () => ({ at: null })
) => {
  const counts = { puts: 0, streams: 0, trustAuth: [] as boolean[] };
  const blobs: BlobAccess = a.blobs;
  blobs.streamMessage = async (source, written, options) => {
    counts.streams += 1;
    counts.trustAuth.push(options.trustAuth === true);
    const body = await source.open();
    if (!body) {
      return null;
    }
    const store = options.store !== false;
    const { at, error = new Error("R2 put failed") } = fault();
    if (store) {
      written.push({ hash: source.sha256, size: source.size });
    }
    if (at === "before") {
      throw error;
    }
    const { bytes, parsed } = await parseChecked(body, source, options);
    if (store) {
      counts.puts += 1;
      a.blobs.messages.set(source.sha256, bytes);
    }
    if (at === "after") {
      throw error;
    }
    return { hash: source.sha256, size: source.size, ...parsed };
  };
  return counts;
};

const copyOf = (target: Account, source: Account, id: string) =>
  ok([target, source], "Email/copy", {
    create: { c: { id, mailboxIds: { [target.role("inbox")]: true } } },
    fromAccountId: source.id,
  }) as Promise<{
    created: Record<string, { id: string; size: number }> | null;
    notCreated: Record<string, JmapError> | null;
  }>;

const pair = async (size: number) => {
  const target = open("target");
  const source = open("source");
  const raw = attachment(size);
  const id = await source.deliverRaw(raw);
  return { hash: contentHash(raw), id, raw, source, target };
};

describe("Email/copy of a stored message over the buffered limit", () => {
  it("streams a 20 MiB message into the target's key of its hash and commits it, read once", async () => {
    const { hash, id, raw, source, target } = await pair(20 * MIB);
    const counts = streaming(target);
    const result = await copyOf(target, source, id);
    const created = result.created?.c;
    expect(created?.size).toBe(raw.length);
    expect(counts).toEqual({ puts: 1, streams: 1, trustAuth: [true] });
    expect(source.blobs.opened).toBe(raw.length);
    expect(target.blobs.messages.get(hash)?.length).toBe(raw.length);
    expect(target.store.getEmail(created?.id ?? "")).toMatchObject({
      blobHash: hash,
      size: raw.length,
      subject: "big",
    });
  });

  it("takes a message at MAX_STREAMED and refuses one a byte over it unread, with maxSize MAX_STREAMED", async () => {
    const at = await pair(MAX_STREAMED);
    streaming(at.target);
    const taken = await copyOf(at.target, at.source, at.id);
    expect(taken.created?.c?.size).toBe(MAX_STREAMED);

    const over = await pair(MAX_STREAMED + 1);
    const counts = streaming(over.target);
    const result = await copyOf(over.target, over.source, over.id);
    expect(result.notCreated?.c).toMatchObject({
      maxSize: MAX_STREAMED,
      type: "tooLarge",
    });
    expect(counts.streams).toBe(0);
    expect(over.source.blobs.opened).toBe(0);
  });

  it("answers a message an Email of the target holds alreadyExists, unread", async () => {
    const { id, raw, source, target } = await pair(20 * MIB);
    const existing = await target.deliverRaw(raw);
    const counts = streaming(target);
    const result = await copyOf(target, source, id);
    expect(result.notCreated?.c).toMatchObject({
      existingId: existing,
      type: "alreadyExists",
    });
    expect(counts.streams).toBe(0);
  });

  it("writes again a hash the target keeps at zero refs, and revives its row", async () => {
    const { hash, id, raw, source, target } = await pair(20 * MIB);
    const destroyed = await target.deliverRaw(raw);
    target.store.destroyEmail(destroyed).unwrap();
    expect(target.store.blobStatus(hash)).toBe("unreferenced");
    const counts = streaming(target);
    const result = await copyOf(target, source, id);
    expect(result.created?.c?.size).toBe(raw.length);
    // A refcount-0 row may have no object behind it, so only a referenced hash skips the put.
    expect(counts.puts).toBe(1);
    expect(target.store.blobStatus(hash)).toBe("referenced");
  });

  it("parses without a put when a root of the target references the hash", async () => {
    const { hash, id, raw, source, target } = await pair(20 * MIB);
    target.db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) VALUES (?, ?, 1, NULL)",
      hash,
      raw.length
    );
    expect(target.store.blobStatus(hash)).toBe("referenced");
    const counts = streaming(target);
    const result = await copyOf(target, source, id);
    expect(result.created?.c?.size).toBe(raw.length);
    expect(counts.puts).toBe(0);
  });

  it("refuses over quota, unread", async () => {
    const { id, source, target } = await pair(20 * MIB);
    target.store.writeSettings({
      ...target.store.settings(),
      quotaSoftBytes: target.store.usedBytes() + MIB,
    });
    const counts = streaming(target);
    const result = await copyOf(target, source, id);
    expect(result.notCreated?.c).toMatchObject({ type: "overQuota" });
    expect(counts.streams).toBe(0);
  });

  it("answers rateLimit for an R2 fault, keeps a row for a put that landed, and a retry copies it", async () => {
    const { hash, id, source, target } = await pair(20 * MIB);
    let at: Fault = "after";
    streaming(target, () => ({ at }));
    const failed = await copyOf(target, source, id);
    expect(failed.notCreated?.c).toMatchObject({ type: "rateLimit" });
    // Listed before its put, the write is kept for the blob delete job.
    expect(target.store.blobStatus(hash)).toBe("unreferenced");
    at = null;
    const retried = await copyOf(target, source, id);
    expect(retried.created?.c).toBeDefined();
    expect(target.store.blobStatus(hash)).toBe("referenced");
  });

  it("writes the message on the retry of a copy whose put failed before landing", async () => {
    const { hash, id, raw, source, target } = await pair(20 * MIB);
    let at: Fault = "before";
    const counts = streaming(target, () => ({ at }));
    const failed = await copyOf(target, source, id);
    expect(failed.notCreated?.c).toMatchObject({ type: "rateLimit" });
    // The write was listed, so its hash has a cleanup row, but no object.
    expect(target.store.blobStatus(hash)).toBe("unreferenced");
    expect(target.blobs.messages.has(hash)).toBe(false);
    at = null;
    const retried = await copyOf(target, source, id);
    expect(retried.created?.c).toBeDefined();
    expect(counts.puts).toBe(1);
    expect(target.blobs.messages.get(hash)?.length).toBe(raw.length);
  });

  it("answers tooLarge naming the deadline, and serverFail for a source that does not match its hash", async () => {
    const late = await pair(20 * MIB);
    streaming(late.target, () => ({
      at: "before",
      error: new StreamDeadlineError(41_000),
    }));
    const missed = await copyOf(late.target, late.source, late.id);
    expect(missed.notCreated?.c).toMatchObject({ type: "tooLarge" });
    expect(missed.notCreated?.c?.description).toMatch(/within 41 s/u);

    const damaged = await pair(20 * MIB);
    streaming(damaged.target);
    damaged.source.blobs.messages.set(
      damaged.hash,
      new TextEncoder().encode(attachment(20 * MIB).replace("hello", "jello"))
    );
    const result = await copyOf(damaged.target, damaged.source, damaged.id);
    expect(result.notCreated?.c).toMatchObject({ type: "serverFail" });
    expect(damaged.target.store.getEmail("1")).toBeNull();
  });

  it("keeps the buffered limit for a blob access that cannot stream", async () => {
    const { id, source, target } = await pair(20 * MIB);
    const result = await copyOf(target, source, id);
    expect(result.notCreated?.c).toMatchObject({
      maxSize: MAX_BUFFERED,
      type: "tooLarge",
    });
    expect(source.blobs.opened).toBe(0);
  });
});

const importStored = (a: Account, hash: string) =>
  ok(a, "Email/import", {
    emails: {
      e: { blobId: `b${hash}`, mailboxIds: { [a.role("inbox")]: true } },
    },
  }) as Promise<{
    created: Record<string, { id: string; size: number }> | null;
    notCreated: Record<string, JmapError> | null;
  }>;

describe("Email/import of a stored message over the buffered limit", () => {
  it("parses a destroyed 20 MiB Email's message from its own key, with no put, and revives its row", async () => {
    const a = open();
    const raw = attachment(20 * MIB);
    const hash = contentHash(raw);
    a.store.destroyEmail(await a.deliverRaw(raw)).unwrap();
    const counts = streaming(a);
    const result = await importStored(a, hash);
    expect(result.created?.e?.size).toBe(raw.length);
    expect(counts).toEqual({ puts: 0, streams: 1, trustAuth: [false] });
    expect(a.blobs.opened).toBe(raw.length);
    expect(a.store.blobStatus(hash)).toBe("referenced");
  });

  it("answers one an Email holds alreadyExists unread, and one past MAX_STREAMED tooLarge unread", async () => {
    const a = open();
    const raw = attachment(20 * MIB);
    const held = await a.deliverRaw(raw);
    const over = attachment(MAX_STREAMED + 1);
    const destroyed = await a.deliverRaw(over);
    a.store.destroyEmail(destroyed).unwrap();
    const counts = streaming(a);
    const duplicate = await importStored(a, contentHash(raw));
    expect(duplicate.notCreated?.e).toMatchObject({
      existingId: held,
      type: "alreadyExists",
    });
    const tooLarge = await importStored(a, contentHash(over));
    expect(tooLarge.notCreated?.e).toMatchObject({
      maxSize: MAX_STREAMED,
      type: "tooLarge",
    });
    expect(counts.streams).toBe(0);
    expect(a.blobs.opened).toBe(0);
  });

  it("imports a destroyed one at MAX_STREAMED, and answers invalidProperties for a missing one", async () => {
    const a = open();
    const raw = attachment(MAX_STREAMED);
    const hash = contentHash(raw);
    const destroyed = await a.deliverRaw(raw);
    a.store.destroyEmail(destroyed).unwrap();
    streaming(a);
    const imported = await importStored(a, hash);
    expect(imported.created?.e?.size).toBe(MAX_STREAMED);
    const missing = await importStored(a, "0".repeat(64));
    expect(missing.notCreated?.e).toMatchObject({
      properties: ["blobId"],
      type: "invalidProperties",
    });
  });
});

const PARSE_PROPERTIES = {
  bodyProperties: ["partId", "blobId", "size", "header:X-Tag:asText"],
  fetchTextBodyValues: true,
  properties: ["subject", "bodyValues", "textBody", "attachments"],
};

interface Parsed {
  notFound: string[] | null;
  notParsable: string[] | null;
  parsed: Record<
    string,
    {
      subject: string;
      bodyValues: Record<string, { value: string }>;
      textBody: Record<string, unknown>[];
      attachments: Record<string, unknown>[];
    }
  > | null;
}

const parse = (a: Account, blobIds: string[]) =>
  ok(a, "Email/parse", { blobIds, ...PARSE_PROPERTIES }).then(
    (result) => result as unknown as Parsed
  );

describe("Email/parse of a blob over the buffered limit", () => {
  it("parses a delivered 20 MiB message from one streamed read, with body values in a range and part headers", async () => {
    const a = open();
    const raw = attachment(20 * MIB);
    const hash = contentHash(raw);
    await a.deliverRaw(raw);
    const { read } = a.blobs;
    let reads = 0;
    a.blobs.read = (blobId) => {
      reads += 1;
      return read(blobId);
    };
    const result = await parse(a, [`b${hash}`]);
    const email = result.parsed?.[`b${hash}`];
    expect(email?.subject).toBe("big");
    expect(Object.values(email?.bodyValues ?? {})).toEqual([
      expect.objectContaining({ value: "hello" }),
      expect.objectContaining({ value: "bye" }),
    ]);
    expect(email?.textBody[0]).toMatchObject({
      "header:X-Tag:asText": "text",
      partId: "1",
    });
    expect(email?.attachments[0]).toMatchObject({
      "header:X-Tag:asText": "attachment",
      partId: "2",
    });
    expect(String(email?.attachments[0]?.blobId)).toMatch(/^p/u);
    // One read of the message, then the two text values' ranges; nothing read whole.
    expect(a.blobs.opened).toBe(raw.length + "hello".length + "bye".length);
    expect(reads).toBe(0);
  });

  it("parses an Upload and an unencoded attached message over the buffered limit", async () => {
    const a = open();
    const upload = a.recordUpload(attachment(20 * MIB));
    const inner = attachment(18 * MIB);
    const outer = `Subject: forward\r\nContent-Type: multipart/mixed; boundary="o"\r\n\r\n--o\r\nContent-Type: message/rfc822\r\n\r\n${inner}\r\n--o--\r\n`;
    const hash = contentHash(outer);
    await a.deliverRaw(outer);
    const part = encodePartBlobId(hash, {
      encoding: "7bit",
      length: inner.length,
      offset: outer.indexOf("From: sender"),
    });
    // Each a request of its own: together they pass one request's parse allowance (ADR 0047).
    const result = await parse(a, [upload]);
    expect(result.parsed?.[upload]?.subject).toBe("big");
    const second = await parse(a, [part]);
    const attached = second.parsed?.[part];
    expect(attached?.subject).toBe("big");
    expect(Object.values(attached?.bodyValues ?? {})[0]).toMatchObject({
      value: "hello",
    });
    expect(attached?.attachments[0]).toMatchObject({
      "header:X-Tag:asText": "attachment",
    });
  });

  it("parses a blob at MAX_STREAMED and answers one a byte past it, or an encoded part past 16 MiB, notParsable unread", async () => {
    const a = open();
    const at = a.recordUpload(attachment(MAX_STREAMED));
    const past = a.recordUpload(attachment(MAX_STREAMED + 1));
    const encoded = encodePartBlobId(contentHash("x"), {
      encoding: "base64",
      length: 30 * MIB,
      offset: 0,
    });
    const blobs: BlobAccess = a.blobs;
    blobs.sizeBound = (blobId) =>
      Promise.resolve(blobId === encoded ? 22 * MIB : null);
    const result = await parse(a, [at, past, encoded]);
    expect(Object.keys(result.parsed ?? {})).toEqual([at]);
    expect(result.notParsable).toEqual([past, encoded]);
    expect(a.blobs.opened).toBeLessThan(MAX_STREAMED + 1024);
  });
});

/**
 * Gives the Account a `storeUploadStream` that writes an Upload as the Worker's does, hashing the
 * stream as it goes, or fails as R2 would while `fail` says so; its `storeUpload`, which takes bytes
 * held whole, fails.
 */
const uploadStreams = (a: Account, fail: () => boolean = () => false) => {
  const counts = { bytes: 0, writes: 0 };
  const blobs: BlobAccess = a.blobs;
  blobs.storeUpload = () => Promise.reject(new Error("held whole"));
  blobs.storeUploadStream = async (body, size) => {
    counts.writes += 1;
    const hash = createHash("sha256");
    const kept: Uint8Array[] = [];
    for await (const chunk of body) {
      hash.update(chunk);
      kept.push(chunk);
      counts.bytes += chunk.length;
    }
    if (fail()) {
      throw new Error("R2 put failed");
    }
    const blobId = `ucopy${counts.writes}`;
    a.blobs.uploads.set(blobId, Buffer.concat(kept));
    return { blobId, sha256: hash.digest("hex"), size };
  };
  return counts;
};

interface Copied {
  copied: Record<string, string> | null;
  notCopied: Record<string, JmapError> | null;
}

const blobCopy = (target: Account, source: Account, blobIds: string[]) =>
  request(
    [target, source],
    [
      [
        "Blob/copy",
        { accountId: target.id, blobIds, fromAccountId: source.id },
        "c0",
      ],
    ],
    { using: [...USING, BLOB] }
  ).then((response) => response.methodResponses[0]?.[1] as unknown as Copied);

describe("Blob/copy of a blob over the buffered limit", () => {
  it("streams a delivered 24 MiB message and its 18 MiB decoded attachment into new Uploads, read once each", async () => {
    const target = open("target");
    const source = open("source");
    const raw = attachment(24 * MIB);
    const hash = contentHash(raw);
    await source.deliverRaw(raw);
    const body = raw.slice(HEAD.length, raw.length - TAIL.length);
    const part = encodePartBlobId(hash, {
      encoding: "base64",
      length: body.length,
      offset: HEAD.length,
    });
    const decoded = (await source.blobs.read(part)) ?? new Uint8Array();
    const sourceBlobs: BlobAccess = source.blobs;
    // As the Worker's: an encoded part is bounded from its encoded length, measured by decoding.
    sourceBlobs.sizeBound = (blobId) =>
      Promise.resolve(
        blobId === part ? Math.floor((body.length * 3) / 4) : raw.length
      );
    sourceBlobs.measure = async (blobId) => {
      const bytes = await source.blobs.read(blobId);
      return bytes?.length ?? null;
    };
    const counts = uploadStreams(target);
    const result = await blobCopy(target, source, [`b${hash}`, part]);
    expect(result.notCopied).toBeNull();
    const [whole, attached] = [
      result.copied?.[`b${hash}`] ?? "",
      result.copied?.[part] ?? "",
    ];
    expect(target.store.upload(whole)).toMatchObject({
      sha256: hash,
      size: raw.length,
    });
    expect(target.store.upload(attached)).toMatchObject({
      sha256: createHash("sha256").update(decoded).digest("hex"),
      size: decoded.length,
    });
    expect(counts).toEqual({ bytes: raw.length + decoded.length, writes: 2 });
  });

  it("copies a blob at MAX_STREAMED and refuses one a byte over it unread, with maxSize MAX_STREAMED", async () => {
    const target = open("target");
    const source = open("source");
    const at = source.recordUpload(attachment(MAX_STREAMED));
    const over = source.recordUpload(attachment(MAX_STREAMED + 1));
    const counts = uploadStreams(target);
    const result = await blobCopy(target, source, [at, over]);
    expect(Object.keys(result.copied ?? {})).toEqual([at]);
    expect(result.notCopied?.[over]).toMatchObject({
      maxSize: MAX_STREAMED,
      type: "tooLarge",
    });
    expect(counts.bytes).toBe(MAX_STREAMED);
  });

  it("refuses over quota unread, and answers rateLimit for an R2 fault, which a retry gets past", async () => {
    const target = open("target");
    const source = open("source");
    const blobId = source.recordUpload(attachment(20 * MIB));
    let failing = true;
    const counts = uploadStreams(target, () => failing);
    const failed = await blobCopy(target, source, [blobId]);
    expect(failed.notCopied?.[blobId]).toMatchObject({ type: "rateLimit" });
    failing = false;
    const retried = await blobCopy(target, source, [blobId]);
    expect(Object.keys(retried.copied ?? {})).toEqual([blobId]);

    target.store.writeSettings({
      ...target.store.settings(),
      quotaSoftBytes: target.store.usedBytes() + MIB,
    });
    const { writes } = counts;
    const over = await blobCopy(target, source, [blobId]);
    expect(over.notCopied?.[blobId]).toMatchObject({ type: "overQuota" });
    expect(counts.writes).toBe(writes);
  });

  it("refuses an encoded part bounded past the copy limit unread, without measuring it", async () => {
    const target = open("target");
    const source = open("source");
    const part = encodePartBlobId(contentHash("x"), {
      encoding: "base64",
      length: 40 * MIB,
      offset: 0,
    });
    const blobs: BlobAccess = source.blobs;
    let measured = 0;
    blobs.sizeBound = () => Promise.resolve(30 * MIB);
    blobs.measure = () => {
      measured += 1;
      return Promise.resolve(MIB);
    };
    const counts = uploadStreams(target);
    const result = await blobCopy(target, source, [part]);
    expect(result.notCopied?.[part]).toMatchObject({
      maxSize: MAX_STREAMED,
      type: "tooLarge",
    });
    expect(measured).toBe(0);
    expect(source.blobs.opened).toBe(0);
    expect(counts.writes).toBe(0);
  });

  it("keeps the buffered limit for a blob access that cannot stream", async () => {
    const target = open("target");
    const source = open("source");
    const blobId = source.recordUpload(attachment(20 * MIB));
    const blobs: BlobAccess = target.blobs;
    blobs.storeUpload = () => Promise.reject(new Error("not read whole"));
    const result = await blobCopy(target, source, [blobId]);
    expect(result.notCopied?.[blobId]).toMatchObject({
      maxSize: MAX_BUFFERED,
      type: "tooLarge",
    });
  });
});

describe("a message at or under the buffered limit", () => {
  it("is written again when its hash has only a refcount-0 row, which may have no object", async () => {
    const a = open();
    const raw = "Subject: small\r\n\r\nbody\r\n";
    const hash = contentHash(raw);
    // The cleanup row of a write that never landed: no object behind it.
    a.store.retainUnreferencedBlob(hash, raw.length, T0 + 3_600_000);
    const blobId = a.recordUpload(raw);
    const result = await ok(a, "Email/import", {
      emails: { e: { blobId, mailboxIds: { [a.role("inbox")]: true } } },
    });
    expect(result.created).toMatchObject({ e: { size: raw.length } });
    expect(a.blobs.stored).toBe(1);
    expect(a.blobs.messages.has(hash)).toBe(true);
    expect(a.store.blobStatus(hash)).toBe("referenced");
  });
});

/** Pretends every blob of `a` is `size` bytes, as an object too large to hold in a test would be. */
const pretendSize = (a: Account, size: number) => {
  const blobs: BlobAccess = a.blobs;
  const real = blobs.size;
  blobs.size = async (blobId) =>
    (await real?.(blobId)) === null ? null : size;
};

describe("one call's streamed bytes", () => {
  it("copies four messages at MAX_STREAMED in one Email/copy and refuses the fifth rateLimit, unread", async () => {
    const target = open("target");
    const source = open("source");
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one message at a time
      ids.push(await source.deliverRaw(`Subject: m${i}\r\n\r\nbody ${i}\r\n`));
    }
    pretendSize(source, MAX_STREAMED);
    const counts = streaming(target);
    const inbox = { [target.role("inbox")]: true };
    const create = Object.fromEntries(
      ids.map((id, i) => [`c${i}`, { id, mailboxIds: inbox }])
    );
    const result = (await ok([target, source], "Email/copy", {
      create,
      fromAccountId: source.id,
    })) as { created: object | null; notCreated: Record<string, JmapError> };
    // Each is taken at its size with the parts its stored structure shows and given back what its
    // parse did not use (ADR 0047), so the call's STREAMED_PER_CALL stops it at four.
    expect(Object.keys(result.created ?? {})).toEqual(["c0", "c1", "c2", "c3"]);
    expect(result.notCreated.c4).toMatchObject({ type: "rateLimit" });
    expect(counts.streams).toBe(4);
    // A later call takes it.
    const retried = await copyOf(target, source, ids[4] ?? "");
    expect(retried.created?.c).toBeDefined();
  });

  it("refuses an Email/parse of five blobs at MAX_STREAMED requestTooLarge, unread, and parses one", async () => {
    const a = open();
    const blobIds = Array.from({ length: 5 }, (_, i) =>
      a.recordUpload(`Subject: p${i}\r\n\r\nbody\r\n`)
    );
    pretendSize(a, MAX_STREAMED);
    const [name, error] = await call(a, "Email/parse", {
      blobIds,
      ...PARSE_PROPERTIES,
    });
    expect([name, error]).toEqual([
      "error",
      {
        description: `one call may stream at most ${STREAMED_PER_CALL} bytes of blobs past ${MAX_BUFFERED} bytes; this one would stream ${5 * MAX_STREAMED}`,
        type: "requestTooLarge",
      },
    ]);
    expect(a.blobs.opened).toBe(0);
    // One request's parse allowance takes one message at MAX_STREAMED (ADR 0047).
    const [two, refused] = await call(a, "Email/parse", {
      blobIds: blobIds.slice(0, 2),
      ...PARSE_PROPERTIES,
    });
    expect([two, refused.type]).toEqual(["error", "requestTooLarge"]);
    const result = await parse(a, blobIds.slice(0, 1));
    expect(Object.keys(result.parsed ?? {})).toEqual(blobIds.slice(0, 1));
    expect(result.notParsable).toBeNull();
  });

  it("copies four blobs at MAX_STREAMED in one Blob/copy and refuses the fifth rateLimit", async () => {
    const target = open("target");
    const source = open("source");
    const blobIds = Array.from({ length: 5 }, (_, i) =>
      source.recordUpload(`blob ${i}`)
    );
    pretendSize(source, MAX_STREAMED);
    const counts = uploadStreams(target);
    const result = await blobCopy(target, source, blobIds);
    expect(Object.keys(result.copied ?? {})).toEqual(blobIds.slice(0, 4));
    expect(result.notCopied?.[blobIds[4] ?? ""]).toMatchObject({
      type: "rateLimit",
    });
    expect(counts.writes).toBe(4);
  });

  it("lists a blob whose streamed parse misses its scaled deadline notParsable", async () => {
    const a = open();
    const blobId = a.recordUpload(attachment(20 * MIB));
    // Each reading of the clock is an hour later: the first chunk is past the deadline.
    let clock = T0;
    const response = await request(
      a,
      [["Email/parse", { accountId: a.id, blobIds: [blobId] }, "c0"]],
      {
        config: config({
          now: () => {
            clock += 3_600_000;
            return clock;
          },
        }),
      }
    );
    expect(response.methodResponses[0]?.[1]).toMatchObject({
      notParsable: [blobId],
    });
    expect(a.blobs.opened).toBeLessThan(MIB);
  });

  it("lists a blob notParsable at its scaled deadline when its open or a ranged body read stalls", async () => {
    const a = open();
    const blobId = a.recordUpload("Subject: stall\r\n\r\nbody\r\n");
    pretendSize(a, 20 * MIB);
    const blobs: BlobAccess = a.blobs;
    const { open: real } = a.blobs;
    // oxlint-disable-next-line promise/avoid-new -- never settles
    const never = new Promise<never>(() => {
      // Neither resolved nor rejected.
    });
    // A ranged read whose stream never yields a byte.
    const stalled = new ReadableStream<Uint8Array>({ pull: () => never });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (const stall of ["open", "range"]) {
        blobs.open = (id, range) => {
          if (stall === "open") {
            return never;
          }
          return range ? Promise.resolve(stalled) : real(id, range);
        };
        const parsing = parse(a, [blobId]);
        // oxlint-disable-next-line no-await-in-loop -- one stall at a time
        await vi.advanceTimersByTimeAsync(streamDeadline(20 * MIB));
        // oxlint-disable-next-line no-await-in-loop
        expect(await parsing).toMatchObject({ notParsable: [blobId] });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a Blob/copy whose source's open or read stalls tooLarge naming the deadline, cancels the source and leaves no Upload", async () => {
    const target = open("target");
    const source = open("source");
    const blobId = source.recordUpload("Subject: stall\r\n\r\nbody\r\n");
    pretendSize(source, 20 * MIB);
    const counts = uploadStreams(target);
    const blobs: BlobAccess = source.blobs;
    let cancelled = 0;
    // oxlint-disable-next-line promise/avoid-new -- never settles
    const never = new Promise<never>(() => {
      // Neither resolved nor rejected.
    });
    // A read that yields one MiB and then nothing.
    const stalled = () =>
      new ReadableStream<Uint8Array>({
        cancel: () => {
          cancelled += 1;
        },
        pull: () => never,
        start: (controller) => controller.enqueue(new Uint8Array(MIB)),
      });
    // A source that opens only past the deadline.
    const late: { open?: (body: ReadableStream<Uint8Array>) => void } = {};
    // oxlint-disable-next-line promise/avoid-new -- opened by the test past the deadline
    const opening = new Promise<ReadableStream<Uint8Array>>((resolve) => {
      late.open = resolve;
    });
    const seconds = Math.ceil(streamDeadline(20 * MIB) / 1000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (const stall of ["open", "read"]) {
        blobs.open = () =>
          stall === "open" ? opening : Promise.resolve(stalled());
        const copying = blobCopy(target, source, [blobId]);
        // oxlint-disable-next-line no-await-in-loop -- one stall at a time
        await vi.advanceTimersByTimeAsync(streamDeadline(20 * MIB));
        // oxlint-disable-next-line no-await-in-loop
        const result = await copying;
        expect(result.copied).toBeNull();
        expect(result.notCopied?.[blobId]).toMatchObject({
          description: `the blob did not stream within ${seconds} s, the time a blob of its size is given`,
          type: "tooLarge",
        });
        if (stall === "open") {
          late.open?.(stalled());
        }
      }
    } finally {
      vi.useRealTimers();
    }
    // Only the stalled read reached the write, which took its first MiB and stored nothing; the
    // source that opened late and the stalled read were both cancelled.
    expect(counts).toEqual({ bytes: MIB, writes: 1 });
    await vi.waitFor(() => expect(cancelled).toBe(2));
    expect(target.blobs.uploads.size).toBe(0);
    expect(
      target.db.exec<{ n: number }>("SELECT COUNT(*) AS n FROM uploads")
    ).toEqual([{ n: 0 }]);
  });

  it("aborts a Blob/copy write still running at the deadline, and keeps one that settles past it by the clock", async () => {
    const target = open("target");
    const source = open("source");
    const blobId = source.recordUpload("Subject: copy\r\n\r\nbody\r\n");
    pretendSize(source, 20 * MIB);
    uploadStreams(target);
    const blobs: BlobAccess = target.blobs;
    let clock = T0;
    let stall = true;
    const counts = { aborted: 0, writes: 0 };
    // A write that takes its whole stream, then either commits until the signal aborts it (the
    // Worker's write then deletes what landed) or settles an hour later by the clock.
    blobs.storeUploadStream = async (body, size, signal) => {
      counts.writes += 1;
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      if (stall) {
        // oxlint-disable-next-line promise/avoid-new -- settled by the signal
        await new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              counts.aborted += 1;
              reject(signal.reason);
            },
            { once: true }
          );
        });
      }
      clock += 3_600_000;
      const id = `ucopy${counts.writes}`;
      target.blobs.uploads.set(id, bytes);
      return {
        blobId: id,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        size,
      };
    };
    const copy = () =>
      request(
        [target, source],
        [
          [
            "Blob/copy",
            {
              accountId: target.id,
              blobIds: [blobId],
              fromAccountId: source.id,
            },
            "c0",
          ],
        ],
        { config: config({ now: () => clock }), using: [...USING, BLOB] }
      ).then(
        (response) => response.methodResponses[0]?.[1] as unknown as Copied
      );
    const uploads = () =>
      target.db.exec<{ n: number }>("SELECT COUNT(*) AS n FROM uploads");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const copying = copy();
      await vi.advanceTimersByTimeAsync(streamDeadline(20 * MIB));
      const refused = await copying;
      expect(refused.notCopied?.[blobId]).toMatchObject({
        type: "tooLarge",
      });
    } finally {
      vi.useRealTimers();
    }
    expect(counts).toEqual({ aborted: 1, writes: 1 });
    expect(target.blobs.uploads.size).toBe(0);
    expect(uploads()).toEqual([{ n: 0 }]);

    stall = false;
    const kept = await copy();
    expect(Object.keys(kept.copied ?? {})).toEqual([blobId]);
    expect(counts).toEqual({ aborted: 1, writes: 2 });
    expect(target.blobs.uploads.size).toBe(1);
    expect(uploads()).toEqual([{ n: 1 }]);
  });
});

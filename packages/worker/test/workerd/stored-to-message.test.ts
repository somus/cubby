/// <reference types="@cloudflare/vitest-plugin/types" />
// BlobAccess.open and streamMessage against workerd's FixedLengthStream and the R2 binding
// (Miniflare): a stored message of one Account streamed into another's key of its hash, checked by
// `sha256`; a parse without a put; ranged and decoded reads.
import { UploadDigestError } from "@cubby/jmap";
import { encodePartBlobId, parseDeliverySafe } from "@cubby/mime";
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";

import { corpus } from "../../../mime/test/fixtures/corpus";
import { blobAccess } from "../../src/account/blobs";
import { sha256Base32 } from "../../src/encoding";
import type { Env } from "../../src/env";

const bucket = (env as unknown as Env).MAIL;
const AT = "2026-10-19T00:00:00.000Z";
const NOW = Date.parse("2026-10-19T12:00:00Z");
const MiB = 1024 * 1024;

let accounts = 0;

/** `raw` stored under a fresh source Account's key of its hash, and a fresh target Account. */
const stored = async (raw: Uint8Array) => {
  accounts += 1;
  const from = `from-${accounts}`;
  const to = `to-${accounts}`;
  const hash = await sha256Base32(raw);
  await bucket.put(`acct/${from}/${hash}`, raw);
  const source = blobAccess(bucket, from, () => NOW);
  const target = blobAccess(bucket, to, () => NOW);
  const { open } = source;
  const { streamMessage } = target;
  if (!(open && streamMessage)) {
    throw new Error("blobAccess did not provide open and streamMessage");
  }
  return {
    hash,
    open,
    source: { open: () => open(`b${hash}`), sha256: hash, size: raw.length },
    streamMessage,
    to,
  };
};

const bytesOf = async (stream: ReadableStream<Uint8Array> | null) =>
  stream ? new Uint8Array(await new Response(stream).arrayBuffer()) : null;

describe("blobAccess.streamMessage in workerd", () => {
  test("streams another Account's message into this one's key of its hash, with its authentication results", async () => {
    const raw = corpus().find((f) => f.name.includes("cloudflare"))?.raw;
    if (!raw) {
      throw new Error("no fixture with Cloudflare's headers");
    }
    const { hash, source, streamMessage, to } = await stored(raw);
    const written: { hash: string; size: number }[] = [];
    const result = await streamMessage(source, written, {
      receivedAt: AT,
      trustAuth: true,
    });

    expect(result).toEqual({
      hash,
      size: raw.length,
      ...parseDeliverySafe(raw, { from: null, to: null }, hash, AT, {
        trustAuth: true,
      }),
    });
    expect(result?.record.auth).not.toBeNull();
    expect(written).toEqual([{ hash, size: raw.length }]);
    const copy = await bucket.get(`acct/${to}/${hash}`);
    expect(await bytesOf(copy?.body ?? null)).toEqual(raw);
    expect(copy?.customMetadata).toMatchObject({
      accountId: to,
      kind: "message",
      sha256: hash,
    });
  });

  test("refuses a source that does not match its hash with BadDigest, storing nothing, and parses only with store: false", async () => {
    const raw = new TextEncoder().encode(
      `Subject: copy\r\n\r\n${"x".repeat(2 * MiB)}\r\n`
    );
    const { hash, source, streamMessage, to } = await stored(raw);
    const damaged = {
      ...source,
      open: () => Promise.resolve(new Blob([raw.toReversed()]).stream()),
    };
    await expect(
      streamMessage(damaged, [], { receivedAt: AT })
    ).rejects.toBeInstanceOf(UploadDigestError);
    expect(await bucket.head(`acct/${to}/${hash}`)).toBeNull();

    const written: { hash: string; size: number }[] = [];
    const parsed = await streamMessage(source, written, {
      receivedAt: AT,
      store: false,
    });
    expect(parsed?.record.subject).toBe("copy");
    expect(written).toEqual([]);
    expect(await bucket.head(`acct/${to}/${hash}`)).toBeNull();
    await expect(
      streamMessage(damaged, [], { receivedAt: AT, store: false })
    ).rejects.toBeInstanceOf(UploadDigestError);
  });

  test("answers null for a missing source", async () => {
    const { source, streamMessage } = await stored(
      new TextEncoder().encode("Subject: x\r\n\r\nx")
    );
    expect(
      await streamMessage(
        { ...source, open: () => Promise.resolve(null) },
        [],
        { receivedAt: AT }
      )
    ).toBeNull();
  });
});

describe("blobAccess.open in workerd", () => {
  test("reads a range of a whole object, cut at its end, and a part decoded", async () => {
    const body = btoa("decoded attachment bytes");
    const head = `Subject: p\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
    const raw = new TextEncoder().encode(`${head}${body}`);
    const { hash, open } = await stored(raw);
    expect(
      await bytesOf(await open(`b${hash}`, { length: 7, offset: 0 }))
    ).toEqual(raw.subarray(0, 7));
    expect(
      await bytesOf(
        await open(`b${hash}`, { length: 1000, offset: head.length })
      )
    ).toEqual(raw.subarray(head.length));
    const part = encodePartBlobId(hash, {
      encoding: "base64",
      length: body.length,
      offset: head.length,
    });
    expect(
      new TextDecoder().decode(
        (await bytesOf(await open(part))) ?? new Uint8Array()
      )
    ).toBe("decoded attachment bytes");
    expect(await open(part, { length: 1, offset: 0 })).toBeNull();
    expect(await open("bmissing", { length: 1, offset: 0 })).toBeNull();
  });
});

describe("blobAccess.storeUploadStream in workerd", () => {
  test("writes a stream into a new Upload with its hash, and refuses one of another length, storing nothing", async () => {
    const raw = new TextEncoder().encode(`copied ${"y".repeat(3 * MiB)}`);
    accounts += 1;
    const accountId = `upload-${accounts}`;
    const { storeUploadStream } = blobAccess(bucket, accountId, () => NOW);
    if (!storeUploadStream) {
      throw new Error("blobAccess did not provide storeUploadStream");
    }
    const upload = await storeUploadStream(
      new Blob([raw]).stream(),
      raw.length
    );
    expect(upload).toEqual({
      blobId: expect.stringMatching(/^u/u),
      sha256: await sha256Base32(raw),
      size: raw.length,
    });
    const object = await bucket.get(
      `acct/${accountId}/up/${upload.blobId.slice(1)}`
    );
    expect(await bytesOf(object?.body ?? null)).toEqual(raw);
    expect(object?.customMetadata).toEqual({
      accountId,
      kind: "upload",
      receivedAt: new Date(NOW).toISOString(),
      size: String(raw.length),
    });

    // Miniflare's R2 service logs the dropped connection of each refused put as an uncaught
    // exception of its own; the rejections here are handled.
    for (const size of [raw.length - 1, raw.length + 1]) {
      // oxlint-disable-next-line no-await-in-loop -- one length at a time
      await expect(
        storeUploadStream(new Blob([raw]).stream(), size)
      ).rejects.toThrow();
    }
    const listed = await bucket.list({ prefix: `acct/${accountId}/up/` });
    expect(listed.objects).toHaveLength(1);
  });
});

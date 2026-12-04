/// <reference types="@cloudflare/vitest-plugin/types" />
// BlobAccess.streamUpload, the Upload-to-message primitive, against workerd's FixedLengthStream and the R2 binding (Miniflare):
// a streamed put checked by `sha256`, a mismatch refused with BadDigest, and the parse on the way.
import { StreamDeadlineError, UploadDigestError } from "@cubby/jmap";
import { parseDeliverySafe } from "@cubby/mime";
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";

import { meterScan } from "../../../mime/src/scan";
import type { ScanMeter } from "../../../mime/src/scan";
import {
  base64,
  bytes,
  entity,
  multipartBody,
  utf8,
} from "../../../mime/test/fixtures/build";
import { corpus } from "../../../mime/test/fixtures/corpus";
import { edgeCases, randomMessage } from "../../../mime/test/fixtures/generate";
import { blobAccess } from "../../src/account/blobs";
import { sha256Base32 } from "../../src/encoding";
import type { Env } from "../../src/env";

const bucket = (env as unknown as Env).MAIL;
const AT = "2026-10-19T00:00:00.000Z";
const NOW = Date.parse("2026-10-19T12:00:00Z");
const MiB = 1024 * 1024;

let uploads = 0;

/**
 * An Upload of `raw` in R2 under a fresh Account, recorded with `raw`'s size and hash, and the
 * Account's `streamUpload` on the clock `now`.
 */
const uploaded = async (raw: Uint8Array, now: () => number = () => NOW) => {
  uploads += 1;
  const accountId = `stream-${uploads}`;
  await bucket.put(`acct/${accountId}/up/u${uploads}`, raw);
  const { streamUpload } = blobAccess(bucket, accountId, now);
  if (!streamUpload) {
    throw new Error("blobAccess did not provide streamUpload");
  }
  return {
    accountId,
    streamUpload,
    upload: {
      blobId: `uu${uploads}`,
      sha256: await sha256Base32(raw),
      size: raw.length,
    },
  };
};

const streamed = async (raw: Uint8Array) => {
  const { accountId, streamUpload, upload } = await uploaded(raw);
  const written: { hash: string; size: number }[] = [];
  const result = await streamUpload(upload, written, { receivedAt: AT });
  return { accountId, result, upload, written };
};

/** `bucket`, recording at each put how many hashes `written` listed by then. */
const listedAtPut = (written: readonly unknown[]) => {
  const listed: number[] = [];
  const recording = new Proxy(bucket, {
    get: (target, property) => {
      if (property === "put") {
        return (...args: Parameters<R2Bucket["put"]>) => {
          listed.push(written.length);
          return target.put(...args);
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { listed, recording };
};

const importRecord = (raw: Uint8Array, hash: string) =>
  parseDeliverySafe(raw, { from: null, to: null }, hash, AT, {
    trustAuth: false,
  });

describe("blobAccess.streamUpload in workerd", () => {
  test("stores the Upload under its hash, listed before the put, with the message metadata, and parses it", async () => {
    const [fixture] = corpus();
    const raw = fixture?.raw ?? new Uint8Array();
    const { accountId, upload } = await uploaded(raw);
    const written: { hash: string; size: number }[] = [];
    const { listed, recording } = listedAtPut(written);
    const { streamUpload } = blobAccess(recording, accountId, () => NOW);
    const result = await streamUpload?.(upload, written, { receivedAt: AT });

    // The hash is listed before the put, so a GC that runs meanwhile does not take the object.
    expect(listed).toEqual([1]);

    expect(result).toEqual({
      hash: upload.sha256,
      size: raw.length,
      ...importRecord(raw, upload.sha256),
    });
    expect(written).toEqual([{ hash: upload.sha256, size: raw.length }]);
    const stored = await bucket.get(`acct/${accountId}/${upload.sha256}`);
    expect(new Uint8Array((await stored?.arrayBuffer()) ?? [])).toEqual(raw);
    expect(stored?.checksums.sha256).toBeDefined();
    expect(stored?.customMetadata).toEqual({
      accountId,
      envelopeTo: "",
      kind: "message",
      receivedAt: new Date(NOW).toISOString(),
      sha256: upload.sha256,
      size: String(raw.length),
    });
    expect(stored?.httpMetadata).toEqual({ contentType: "message/rfc822" });
  });

  test("gives the import path's record for every fixture", async () => {
    const fixtures = [
      ...corpus(),
      ...edgeCases(),
      ...Array.from({ length: 20 }, (_, i) => ({
        name: `random ${i + 1}`,
        raw: randomMessage(i + 1),
      })),
    ];
    for (const { name, raw } of fixtures) {
      // oxlint-disable-next-line no-await-in-loop -- one fixture at a time
      const { result, upload } = await streamed(raw);
      expect(result, name).toEqual({
        hash: upload.sha256,
        size: raw.length,
        ...importRecord(raw, upload.sha256),
      });
    }
  });

  test("refuses bytes that do not match the recorded hash with BadDigest, storing nothing", async () => {
    const raw = utf8("Subject: one\r\n\r\nbody\r\n");
    const other = utf8("Subject: two\r\n\r\nbody\r\n");
    const { accountId, streamUpload, upload } = await uploaded(raw);
    const wrong = { ...upload, sha256: await sha256Base32(other) };
    const written: { hash: string; size: number }[] = [];

    const failed = streamUpload(wrong, written, { receivedAt: AT });
    await expect(failed).rejects.toBeInstanceOf(UploadDigestError);
    // Miniflare checks `sha256` as R2 does, and its error carries the number as R2's does.
    await expect(failed).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/\(10037\)$/u) },
    });
    expect(written).toEqual([{ hash: wrong.sha256, size: raw.length }]);
    expect(await bucket.head(`acct/${accountId}/${wrong.sha256}`)).toBeNull();

    // An object already under the key is kept as it was.
    await bucket.put(`acct/${accountId}/${wrong.sha256}`, other);
    const before = await bucket.head(`acct/${accountId}/${wrong.sha256}`);
    await expect(
      streamUpload(wrong, [], { receivedAt: AT })
    ).rejects.toBeInstanceOf(UploadDigestError);
    const after = await bucket.head(`acct/${accountId}/${wrong.sha256}`);
    expect(after?.etag).toBe(before?.etag);
    expect(after?.uploaded).toEqual(before?.uploaded);
  });

  test("parses only with store: false, putting nothing and checking the hash", async () => {
    const [fixture] = corpus();
    const raw = fixture?.raw ?? new Uint8Array();
    const { accountId, streamUpload, upload } = await uploaded(raw);
    const written: { hash: string; size: number }[] = [];

    expect(
      await streamUpload(upload, written, { receivedAt: AT, store: false })
    ).toEqual({
      hash: upload.sha256,
      size: raw.length,
      ...importRecord(raw, upload.sha256),
    });
    const wrong = { ...upload, sha256: await sha256Base32(utf8("other")) };
    await expect(
      streamUpload(wrong, written, { receivedAt: AT, store: false })
    ).rejects.toBeInstanceOf(UploadDigestError);
    expect(written).toEqual([]);
    expect(await bucket.list({ prefix: `acct/${accountId}/` })).toMatchObject({
      objects: [{ key: `acct/${accountId}/up/${upload.blobId.slice(1)}` }],
    });
  });

  test("stops a stream past its deadline by the clock while I/O keeps its timer waiting", async () => {
    // Each reading of the clock is an hour later; the timer is an hour away. The put's stream is
    // aborted at the first chunk, so nothing is stored. Miniflare's R2 service logs the client's
    // disconnect as an uncaught exception of its own; the put's rejection here is handled.
    let clock = NOW;
    const raw = utf8(`Subject: x\r\n\r\n${"x".repeat(4 * MiB)}`);
    const { accountId, streamUpload, upload } = await uploaded(raw, () => {
      clock += 3_600_000;
      return clock;
    });
    for (const store of [true, false]) {
      const written: { hash: string; size: number }[] = [];
      // oxlint-disable-next-line no-await-in-loop -- one mode at a time
      await expect(
        streamUpload(upload, written, {
          deadline: 3_600_000 - 1,
          receivedAt: AT,
          store,
        })
      ).rejects.toEqual(new StreamDeadlineError(3_600_000 - 1));
      expect(written).toHaveLength(store ? 1 : 0);
    }
    expect(await bucket.head(`acct/${accountId}/${upload.sha256}`)).toBeNull();
  });

  test("streams a 30 MiB message holding the retention caps and header budgets at most", async () => {
    // Plain and HTML bodies, a 9 MiB text attachment that is never kept, and a PDF to 30 MiB.
    const head = multipartBody("m", [
      entity(
        ["Content-Type: text/plain; charset=utf-8"],
        "See https://example.com/a\r\n"
      ),
      entity(
        ["Content-Type: text/html"],
        `<p><a href="https://example.com/b">b</a>${"<b>y</b> ".repeat(20_000)}</p>`
      ),
      entity(
        [
          'Content-Type: text/plain; name="log.txt"',
          "Content-Disposition: attachment",
        ],
        "text attachment line\r\n".repeat((9 * MiB) / 22)
      ),
    ]).replace(/--m--\r\n$/u, "");
    const pdf = base64(
      bytes(Math.floor(((30 * MiB - head.length) * 3) / 4.1), 5)
    );
    const raw = utf8(
      entity(
        ["Subject: big", "Content-Type: multipart/mixed; boundary=m"],
        `${head}--m\r\n${entity(["Content-Type: application/pdf", "Content-Transfer-Encoding: base64"], pdf)}\r\n--m--\r\n`
      )
    );
    expect(raw.length).toBeGreaterThan(29 * MiB);

    const meter: ScanMeter = { held: 0, input: 0, work: 0 };
    meterScan(meter);
    let run: Awaited<ReturnType<typeof streamed>>;
    try {
      run = await streamed(raw);
    } finally {
      meterScan(null);
    }

    // 257 KB measured: the header and the small bodies. A retained attachment would pass 1 MiB.
    expect(meter.input).toBe(raw.length);
    expect(meter.held).toBeLessThan(MiB);
    expect(run.result).toEqual({
      hash: run.upload.sha256,
      size: raw.length,
      ...importRecord(raw, run.upload.sha256),
    });
    const stored = await bucket.head(
      `acct/${run.accountId}/${run.upload.sha256}`
    );
    expect(stored?.size).toBe(raw.length);
  });
});

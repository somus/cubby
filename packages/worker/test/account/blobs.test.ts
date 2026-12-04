import { createHash } from "node:crypto";

import { base32 } from "@cubby/directory";
import { StreamDeadlineError, UploadDigestError } from "@cubby/jmap";
import { encodePartBlobId } from "@cubby/mime";
import { afterEach, describe, expect, it, vi } from "vitest";

import { blobAccess } from "../../src/account/blobs";
import { R2_CALL_TIMEOUT_MS } from "../../src/r2-deadline";
import { errorStatus } from "../../src/status-error";
import { FakeBucket } from "../support/fake-bucket";

const NOW = Date.parse("2026-10-13T12:00:00Z");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const bytesOf = async (
  value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob
): Promise<Uint8Array> => {
  if (value === null) {
    return new Uint8Array();
  }
  if (typeof value === "string") {
    return encoder.encode(value);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return new Uint8Array(await new Response(value).arrayBuffer());
};

const setup = (): {
  access: ReturnType<typeof blobAccess>;
  fake: FakeBucket;
} => {
  const fake = new FakeBucket();
  return {
    access: blobAccess(fake as unknown as R2Bucket, "account-1", () => NOW),
    fake,
  };
};

/** workerd's FixedLengthStream: a pass-through that fails when the byte count differs. */
class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(expected: number) {
    let seen = 0;
    super({
      flush: (controller) => {
        if (seen !== expected) {
          controller.error(
            new Error(`expected ${expected} bytes, saw ${seen}`)
          );
        }
      },
      transform: (chunk, controller) => {
        seen += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const part = (encoding: "8bit" | "base64", length: number) =>
  encodePartBlobId("abc234", { encoding, length, offset: 2 });

describe("blobAccess", () => {
  it("rejects non-canonical ids and unsafe ranges before reading R2", async () => {
    const { access, fake } = setup();

    const invalidIds = [
      "",
      "bABC",
      "b../other",
      "uwith/slash",
      "sshare%2Fescape",
      "phash.01.2.7bit",
    ];
    expect(
      await Promise.all(invalidIds.map((blobId) => access.read(blobId)))
    ).toEqual(invalidIds.map(() => null));
    expect(await access.readRange("../hash", 0, 1)).toBeNull();
    expect(await access.readRange("hash", -1, 1)).toBeNull();
    expect(await access.readRange("hash", 0.5, 1)).toBeNull();
    expect(await access.readRange("hash", 0, -1)).toBeNull();
    expect(fake.getCalls).toEqual([]);
  });

  it("reads canonical message, upload and share ids and exact ranges", async () => {
    const { access, fake } = setup();
    fake.set("acct/account-1/abc234", encoder.encode("message"));
    fake.set("acct/account-1/up/upload_1", encoder.encode("upload"));
    fake.set("acct/account-1/share/share-1", encoder.encode("share"));

    expect(decoder.decode((await access.read("babc234")) ?? undefined)).toBe(
      "message"
    );
    expect(decoder.decode((await access.read("uupload_1")) ?? undefined)).toBe(
      "upload"
    );
    expect(decoder.decode((await access.read("sshare-1")) ?? undefined)).toBe(
      "share"
    );
    expect(
      decoder.decode((await access.readRange("abc234", 1, 3)) ?? undefined)
    ).toBe("ess");
    expect(fake.getCalls.at(-1)).toEqual({
      key: "acct/account-1/abc234",
      options: { range: { length: 3, offset: 1 } },
    });
    expect(await access.readRange("abc234", 0, 0)).toEqual(new Uint8Array());
    expect(await access.readRange("missing", 0, 0)).toBeNull();
  });

  it("reads and transfer-decodes a ranged part", async () => {
    const { access, fake } = setup();
    fake.set("acct/account-1/hash234", encoder.encode("xxSGVsbG8=yy"));
    const blobId = encodePartBlobId("hash234", {
      encoding: "base64",
      length: 8,
      offset: 2,
    });

    expect(decoder.decode((await access.read(blobId)) ?? undefined)).toBe(
      "Hello"
    );
    expect(fake.getCalls).toEqual([
      {
        key: "acct/account-1/hash234",
        options: { range: { length: 8, offset: 2 } },
      },
    ]);
  });

  it("hashes writes and records recovery metadata under Account-scoped keys", async () => {
    const { access, fake } = setup();
    const message = await access.storeMessage(encoder.encode("hello"));

    expect(message).toEqual({
      hash: "ftze3os7wcrq4jxihmvmlopctynrmhs4d6tuexttaqzwfe4ltasa",
      size: 5,
    });
    expect(fake.objects.get(`acct/account-1/${message.hash}`)).toEqual({
      bytes: encoder.encode("hello"),
      customMetadata: {
        accountId: "account-1",
        envelopeTo: "",
        kind: "message",
        receivedAt: "2026-10-13T12:00:00.000Z",
        sha256: message.hash,
        size: "5",
      },
      httpMetadata: { contentType: "message/rfc822" },
      size: 5,
    });

    if (!access.storeUpload) {
      throw new Error("blobAccess did not provide storeUpload");
    }
    const upload = await access.storeUpload(encoder.encode("upload bytes"));
    expect(upload.blobId).toMatch(/^u[a-z2-7]{26}$/u);
    expect(upload.sha256).toMatch(/^[a-z2-7]{52}$/u);
    expect(upload.size).toBe(12);
    expect(
      fake.objects.get(`acct/account-1/up/${upload.blobId.slice(1)}`)
        ?.customMetadata
    ).toEqual({
      accountId: "account-1",
      kind: "upload",
      receivedAt: "2026-10-13T12:00:00.000Z",
      sha256: upload.sha256,
      size: "12",
    });
  });

  it("labels stored objects with the requested kind", async () => {
    const { access, fake } = setup();
    const sieve = await access.storeMessage(encoder.encode("require [];"), {
      kind: "sieve",
    });
    expect(
      fake.objects.get(`acct/account-1/${sieve.hash}`)?.customMetadata?.kind
    ).toBe("sieve");
  });

  it("skips the put of a hash the caller says is stored, keeping the first write", async () => {
    const { access, fake } = setup();
    const first = await access.storeMessage(encoder.encode("hello"), {
      kind: "sieve",
    });
    const asked: string[] = [];
    const again = await access.storeMessage(encoder.encode("hello"), {
      stored: (hash) => {
        asked.push(hash);
        return true;
      },
    });
    expect(again).toEqual(first);
    expect(asked).toEqual([first.hash]);
    expect(
      fake.objects.get(`acct/account-1/${first.hash}`)?.customMetadata?.kind
    ).toBe("sieve");
    const fresh = await access.storeMessage(encoder.encode("new"), {
      stored: () => false,
    });
    expect(fake.objects.has(`acct/account-1/${fresh.hash}`)).toBe(true);
  });

  it("sizes blobs with head, unencoded parts by their length, and leaves encoded parts unknown", async () => {
    const { access, fake } = setup();
    fake.set("acct/account-1/abc234", encoder.encode("message bytes"));
    fake.set("acct/account-1/up/upload_1", encoder.encode("upload"));
    fake.set("acct/account-1/share/share-1", encoder.encode("share"));
    const { size } = access;
    if (!size) {
      throw new Error("blobAccess did not provide size");
    }

    expect(await size("babc234")).toBe(13);
    expect(await size("uupload_1")).toBe(6);
    expect(await size("sshare-1")).toBe(5);
    expect(await size("bmissing")).toBeNull();
    expect(await size("b../x")).toBeNull();
    expect(await size(part("8bit", 5))).toBe(5);
    expect(await size(part("8bit", 50))).toBeNull();
    expect(await size(part("base64", 4))).toBeUndefined();
    expect(fake.getCalls).toEqual([]);
  });

  it("bounds an encoded part from its encoded length with head alone, and measures it by streaming", async () => {
    const { access, fake } = setup();
    // "Hello" in base64 over two lines, then "=41=42c" in quoted-printable.
    fake.set(
      "acct/account-1/abc234",
      encoder.encode("xxSGVs\r\nbG8==41=42cyy")
    );
    fake.set("acct/account-1/up/upload_1", encoder.encode("upload"));
    const { measure, sizeBound } = access;
    if (!(measure && sizeBound)) {
      throw new Error("blobAccess did not provide sizeBound and measure");
    }
    const base64 = part("base64", 10);
    const qp = encodePartBlobId("abc234", {
      encoding: "qp",
      length: 7,
      offset: 12,
    });

    expect(await sizeBound(base64)).toBe(7);
    expect(await sizeBound(qp)).toBe(7);
    expect(await sizeBound(part("8bit", 5))).toBe(5);
    expect(await sizeBound("uupload_1")).toBe(6);
    expect(await sizeBound(part("base64", 50))).toBeNull();
    expect(await sizeBound("bmissing")).toBeNull();
    expect(fake.getCalls).toEqual([]);

    expect(await measure(base64)).toBe(5);
    expect(await measure(qp)).toBe(3);
    expect(await measure(part("base64", 50))).toBeNull();
    expect(await measure("uupload_1")).toBe(6);
    expect(fake.getCalls).toHaveLength(2);
  });

  it("bounds every encoded part at or above what it decodes to, and measures exactly that", async () => {
    const { access, fake } = setup();
    const { measure, sizeBound } = access;
    if (!(measure && sizeBound)) {
      throw new Error("blobAccess did not provide sizeBound and measure");
    }
    // A fixed pseudo-random stream, so the cases are the same on every run.
    let seed = 7;
    const pick = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const alphabets = {
      base64:
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/====\r\n \t*.-",
      qp: "abc=0123456789ABCDEF=\r\n \t=XY",
    };
    for (let round = 0; round < 200; round += 1) {
      const encoding = round % 2 === 0 ? "base64" : "qp";
      const chars = alphabets[encoding];
      const body = Array.from(
        { length: 1 + pick(400) },
        () => chars[pick(chars.length)]
      ).join("");
      const hash = `case${round}`;
      fake.set(`acct/account-1/${hash}`, encoder.encode(`xx${body}yy`));
      const blobId = encodePartBlobId(hash, {
        encoding,
        length: body.length,
        offset: 2,
      });
      // oxlint-disable-next-line no-await-in-loop -- one case at a time
      const decoded = await access.read(blobId);
      // oxlint-disable-next-line no-await-in-loop
      const bound = await sizeBound(blobId);
      // oxlint-disable-next-line no-await-in-loop
      const measured = await measure(blobId);
      expect(bound).toBeGreaterThanOrEqual(decoded?.length ?? Infinity);
      expect(measured).toBe(decoded?.length);
    }
  });

  it("streams a Share copy with the known size, decoding a part from one read", async () => {
    vi.stubGlobal("FixedLengthStream", TestFixedLengthStream);
    const { access, fake } = setup();
    fake.set("acct/account-1/hash234", encoder.encode("xxSGVs\r\nbG8=yy"));
    const copy = access.copyToShare;
    if (!copy) {
      throw new Error("blobAccess did not provide copyToShare");
    }
    const blobId = encodePartBlobId("hash234", {
      encoding: "base64",
      length: 10,
      offset: 2,
    });
    const meta = { name: "a.txt", shareId: "s1", size: 5, type: "text/plain" };

    await copy(blobId, "token-1", meta);
    expect(fake.objects.get("acct/account-1/share/token-1")).toEqual({
      bytes: encoder.encode("Hello"),
      customMetadata: {
        accountId: "account-1",
        kind: "share",
        name: "a.txt",
        shareId: "s1",
        size: "5",
        type: "text/plain",
      },
      httpMetadata: { contentType: "text/plain" },
      size: 5,
    });
    expect(fake.getCalls).toHaveLength(1);

    await expect(copy("bnothere", "token-2", meta)).rejects.toThrow(
      "Share source disappeared"
    );
    await expect(
      copy(blobId, "token-3", { ...meta, size: 6 })
    ).rejects.toThrow();
    await expect(copy(blobId, "../x", meta)).rejects.toThrow(
      "Invalid share token"
    );

    const remove = access.deleteShareCopy;
    if (!remove) {
      throw new Error("blobAccess did not provide deleteShareCopy");
    }
    await remove("token-1");
    expect(fake.objects.has("acct/account-1/share/token-1")).toBe(false);
    await expect(remove("../x")).rejects.toThrow("Invalid share token");
  });
});

const AT = "2026-10-19T00:00:00.000Z";

/** An Upload of `raw` in the fake bucket, recorded with `raw`'s size and hash. */
const uploaded = (raw: Uint8Array, now: () => number = () => NOW) => {
  const fake = new FakeBucket();
  fake.set("acct/account-1/up/upload_1", raw);
  const { streamUpload } = blobAccess(
    fake as unknown as R2Bucket,
    "account-1",
    now
  );
  if (!streamUpload) {
    throw new Error("blobAccess did not provide streamUpload");
  }
  const sha256 = base32(createHash("sha256").update(raw).digest());
  return {
    fake,
    streamUpload,
    upload: { blobId: "uupload_1", sha256, size: raw.length },
  };
};

describe("blobAccess.streamUpload", () => {
  it("answers null for a missing or non-Upload blobId, and refuses a malformed record", async () => {
    const { fake, streamUpload, upload } = uploaded(
      encoder.encode("Subject: x\r\n\r\nx")
    );
    const written: { hash: string; size: number }[] = [];
    for (const blobId of ["umissing", "bxyz", "u../x"]) {
      expect(
        // oxlint-disable-next-line no-await-in-loop -- one id at a time
        await streamUpload({ ...upload, blobId }, written, { receivedAt: AT })
      ).toBeNull();
    }
    for (const bad of [{ sha256: "../x" }, { size: -1 }, { size: 0.5 }]) {
      // oxlint-disable-next-line no-await-in-loop -- one record at a time
      await expect(
        streamUpload({ ...upload, ...bad }, written, { receivedAt: AT })
      ).rejects.toBeInstanceOf(UploadDigestError);
    }
    expect(written).toEqual([]);
    expect([...fake.objects.keys()]).toEqual(["acct/account-1/up/upload_1"]);
  });

  it("passes an R2 fault other than BadDigest on", async () => {
    const { fake, streamUpload, upload } = uploaded(
      encoder.encode("Subject: x\r\n\r\nbody")
    );
    const fault = new Error("put: We encountered an internal error. (10001)");
    fake.put = async (_key, value) => {
      await new Response(value as ReadableStream).arrayBuffer();
      throw fault;
    };
    await expect(streamUpload(upload, [], { receivedAt: AT })).rejects.toBe(
      fault
    );
  });

  it("refuses an Upload whose size differs from its record before any put", async () => {
    const raw = encoder.encode("Subject: x\r\n\r\nbody");
    const { fake, streamUpload, upload } = uploaded(raw);
    const written: { hash: string; size: number }[] = [];
    await expect(
      streamUpload({ ...upload, size: raw.length + 1 }, written, {
        receivedAt: AT,
      })
    ).rejects.toBeInstanceOf(UploadDigestError);
    expect(written).toEqual([]);
    expect(fake.objects.has(`acct/account-1/${upload.sha256}`)).toBe(false);
  });

  it("gives up at the deadline on a get that never settles", async () => {
    const { fake, streamUpload, upload } = uploaded(
      encoder.encode("Subject: x\r\n\r\nx")
    );
    // oxlint-disable-next-line promise/avoid-new -- a get that never settles
    fake.get = () => new Promise(() => {});
    const written: { hash: string; size: number }[] = [];
    await expect(
      streamUpload(upload, written, { deadline: 10, receivedAt: AT })
    ).rejects.toEqual(new StreamDeadlineError(10));
    expect(written).toEqual([]);
  });

  it("aborts the put's stream at the deadline when the put stalls", async () => {
    const raw = encoder.encode(`Subject: x\r\n\r\n${"x".repeat(1_048_576)}`);
    const { fake, streamUpload, upload } = uploaded(raw);
    let body: ReadableStream | null = null;
    fake.put = (_key, value) => {
      body = value as ReadableStream;
      // oxlint-disable-next-line promise/avoid-new -- a put that never settles
      return new Promise(() => {});
    };
    const written: { hash: string; size: number }[] = [];
    await expect(
      streamUpload(upload, written, { deadline: 10, receivedAt: AT })
    ).rejects.toBeInstanceOf(StreamDeadlineError);
    expect(written).toEqual([{ hash: upload.sha256, size: raw.length }]);
    await expect(new Response(body).arrayBuffer()).rejects.toBeInstanceOf(
      StreamDeadlineError
    );
  });

  it("allows 20 s plus the size at 1 MB/s", async () => {
    vi.useFakeTimers();
    try {
      const { fake, streamUpload, upload } = uploaded(encoder.encode("x"));
      // oxlint-disable-next-line promise/avoid-new -- a get that never settles
      fake.get = () => new Promise(() => {});
      const failed = streamUpload({ ...upload, size: 5_000_000 }, [], {
        receivedAt: AT,
      });
      const failure = expect(failed).rejects.toEqual(
        new StreamDeadlineError(25_000)
      );
      let settled = false;
      failed.catch(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(24_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
    } finally {
      vi.useRealTimers();
    }
  });
});

/** The Upload objects the bucket holds. */
/** `promise`'s outcome so far: "pending", "resolved" or its rejection. */
const outcome = (promise: Promise<unknown>): (() => unknown) => {
  let settled: unknown = "pending";
  void (async () => {
    try {
      await promise;
      settled = "resolved";
    } catch (error) {
      settled = error;
    }
  })();
  return () => settled;
};

const uploads = (fake: FakeBucket) =>
  [...fake.objects.keys()].filter((key) => key.includes("/up/"));

describe("blobAccess.storeUploadStream", () => {
  const raw = encoder.encode(`copied ${"y".repeat(1_048_576)}`);

  it("abandons a put stalled on its stream once the signal aborts, storing nothing", async () => {
    const { access, fake } = setup();
    let cancelled = 0;
    const body = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelled += 1;
      },
      start: (controller) => {
        controller.enqueue(raw.subarray(0, 1024));
        controller.enqueue(raw.subarray(1024));
      },
    });
    let puts = 0;
    // A put that never reads its stream, so the write waits on its backpressure.
    fake.put = async (key, value) => {
      puts += 1;
      await (value as ReadableStream).getReader().closed;
      return { key } as R2Object;
    };
    const controller = new AbortController();
    const storing = access.storeUploadStream?.(
      body,
      raw.length,
      controller.signal
    );
    await vi.waitFor(() => expect(puts).toBe(1));
    controller.abort(new StreamDeadlineError(10));
    await expect(storing).rejects.toEqual(new StreamDeadlineError(10));
    expect(cancelled).toBe(1);
    await vi.waitFor(() => expect(fake.deleted).toHaveLength(1));
    expect(uploads(fake)).toEqual([]);
  });

  it("deletes an object the put landed as the signal aborted", async () => {
    const { access, fake } = setup();
    const put = fake.put.bind(fake);
    let read = false;
    const commit: { land?: (value: null) => void } = {};
    // oxlint-disable-next-line promise/avoid-new -- settled by the test
    const committed = new Promise<null>((resolve) => {
      commit.land = resolve;
    });
    // A put that reads its whole stream, then commits only when the test lets it.
    fake.put = async (key, value, options) => {
      const bytes = await bytesOf(value);
      read = true;
      await committed;
      return put(key, bytes, options);
    };
    const controller = new AbortController();
    const storing = access.storeUploadStream?.(
      new Blob([raw]).stream(),
      raw.length,
      controller.signal
    );
    await vi.waitFor(() => expect(read).toBe(true));
    controller.abort(new StreamDeadlineError(10));
    commit.land?.(null);
    await expect(storing).rejects.toEqual(new StreamDeadlineError(10));
    await vi.waitFor(() => expect(fake.counts.deletes).toBe(1));
    expect(uploads(fake)).toEqual([]);
  });

  describe("past R2's deadline", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("fails a put that stops taking its stream at R2_CALL_TIMEOUT_MS, and deletes it once it lands", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { access, fake } = setup();
      const put = fake.put.bind(fake);
      const late: { land?: () => void } = {};
      // oxlint-disable-next-line promise/avoid-new -- settled by the test, late
      const landing = new Promise<void>((resolve) => {
        late.land = resolve;
      });
      // A put that never reads its stream, then lands after the deadline.
      fake.put = async (key, _value, options) => {
        await landing;
        return put(key, "late", options);
      };
      const stored = outcome(
        access.storeUploadStream?.(new Blob([raw]).stream(), raw.length) ??
          Promise.resolve()
      );
      await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS - 1);
      expect(stored()).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      expect(errorStatus(stored())).toBe(503);
      expect(String(stored())).toContain("r2Stalled");
      late.land?.();
      await vi.waitFor(() => expect(fake.deleted).toHaveLength(1));
      expect(uploads(fake)).toEqual([]);
    });

    it("fails a put that never answers once its stream has ended", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { access, fake } = setup();
      let read = false;
      // A put that reads its whole stream and never answers.
      fake.put = async (_key, value) => {
        for await (const _chunk of value as ReadableStream<Uint8Array>) {
          // Taken.
        }
        read = true;
        // oxlint-disable-next-line promise/avoid-new -- an R2 put that never answers
        return new Promise<R2Object>(() => {});
      };
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(raw);
          controller.close();
        },
      });
      const stored = outcome(
        access.storeUploadStream?.(body, raw.length) ?? Promise.resolve()
      );
      // The whole stream is taken before the deadline: only the answer is late.
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toBe(true);
      await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS - 1);
      expect(stored()).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      expect(errorStatus(stored())).toBe(503);
    });

    it("never times a source that sends slower than the deadline", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { access, fake } = setup();
      let sent = 0;
      // A client that sends one chunk every two deadlines.
      const body = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          if (sent > 0) {
            // oxlint-disable-next-line promise/avoid-new -- the client's pace
            await new Promise((resolve) => {
              setTimeout(resolve, 2 * R2_CALL_TIMEOUT_MS);
            });
          }
          const chunk = raw.subarray(sent, sent + 512 * 1024);
          sent += chunk.length;
          if (chunk.length === 0) {
            controller.close();
          } else {
            controller.enqueue(chunk);
          }
        },
      });
      const stored = outcome(
        access.storeUploadStream?.(body, raw.length) ?? Promise.resolve()
      );
      await vi.advanceTimersByTimeAsync(10 * R2_CALL_TIMEOUT_MS);
      expect(stored()).toBe("resolved");
      expect(fake.bytes(uploads(fake)[0] ?? "")).toEqual(raw);
    });
  });
});

describe("blobAccess's R2 deadlines", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fails a head that never settles with a retryable 503 at R2_CALL_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    const { access, fake } = setup();
    // oxlint-disable-next-line promise/avoid-new -- a head that never settles
    fake.head = () => new Promise(() => {});
    const result = outcome(access.size?.("bstalled") ?? Promise.resolve());
    await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS - 1);
    expect(result()).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(errorStatus(result())).toBe(503);
    expect(String(result())).toContain("r2Stalled");
  });

  it("errors a body whose next chunk never comes, and cancels the read", async () => {
    vi.useFakeTimers();
    const { access, fake } = setup();
    fake.set("acct/account-1/stalled", encoder.encode("never read"));
    let cancelled: unknown = null;
    fake.get = () =>
      Promise.resolve({
        body: new ReadableStream<Uint8Array>({
          cancel: (reason) => {
            cancelled = reason;
          },
          start: (controller) => {
            controller.enqueue(encoder.encode("first"));
          },
        }),
        size: 10,
      } as unknown as R2ObjectBody);
    const stream = await access.open?.("bstalled");
    const reader = (stream as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe("first");
    const second = outcome(reader.read());
    await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS);
    expect(errorStatus(second())).toBe(503);
    expect(errorStatus(cancelled)).toBe(503);
  });

  it("deletes an Upload whose put lands after its deadline", async () => {
    vi.useFakeTimers();
    const { access, fake } = setup();
    const put = fake.put.bind(fake);
    let start: (() => void) | undefined;
    let land: (() => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- settled by the put
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    // oxlint-disable-next-line promise/avoid-new -- settled by the test, late
    const landing = new Promise<void>((resolve) => {
      land = resolve;
    });
    fake.put = async (key, value, options) => {
      start?.();
      await landing;
      return put(key, value, options);
    };
    const stored = outcome(
      access.storeUpload?.(encoder.encode("late")) ?? Promise.resolve()
    );
    // The put starts once the bytes are hashed.
    await started;
    await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS + 1);
    expect(errorStatus(stored())).toBe(503);
    land?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(uploads(fake)).toEqual([]);
    expect(fake.deleted).toHaveLength(1);
  });
});

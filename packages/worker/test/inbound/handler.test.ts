import { base32 } from "@cubby/directory";
import { afterEach, describe, expect, test, vi } from "vitest";

import type {
  AccountRpc,
  DeliverResult,
  DirectoryRpc,
} from "../../src/contracts";
import type { Env } from "../../src/env";
import { DELIVERY_DEADLINE_MS } from "../../src/http/rpc-call";
import {
  email,
  normalizeRecipient,
  smtpRejectReason,
} from "../../src/inbound/handler";

afterEach(() => vi.restoreAllMocks());

const raw = new TextEncoder().encode(
  "From: Sender <sender@example.net>\r\nTo: User <user@example.com>\r\nSubject: private\r\n\r\nbody"
);
const maxInboundBytes = 25 * 1024 * 1024;

const defaultResolution: Awaited<ReturnType<DirectoryRpc["resolveRecipient"]>> =
  {
    accountId: "account-1",
    catchAll: false,
    found: true,
    quotaHardBytes: 100_000,
    usageBytes: 10,
  };
const defaultResult: DeliverResult = {
  blobWasNew: true,
  emailId: "email-1",
  outcome: "stored",
  threadId: "thread-1",
};

const harness = (
  resolution: Awaited<
    ReturnType<DirectoryRpc["resolveRecipient"]>
  > = defaultResolution,
  result: DeliverResult | Error = defaultResult
) => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const resolveRecipient = vi.fn(() => Promise.resolve(resolution));
  const deliver = vi.fn(() =>
    result instanceof Error ? Promise.reject(result) : Promise.resolve(result)
  );
  const put = vi.fn(() => Promise.resolve({} as R2Object | null));
  const head = vi.fn(() => Promise.resolve(null as R2Object | null));
  const remove = vi.fn(() => Promise.resolve());
  const send = vi.fn(() => Promise.resolve({}));
  const writeDataPoint = vi.fn();
  const directory = { resolveRecipient } as unknown as DirectoryRpc;
  const account = { deliver } as unknown as AccountRpc;
  const env = {
    ACCOUNT: { get: () => account, idFromName: (id: string) => id },
    DELIVERY_RETRY: { send },
    DIRECTORY: { get: () => directory, idFromName: (id: string) => id },
    INTERNAL_MARKER: "server-secret",
    MAIL: { delete: remove, head, put },
    METRICS: { writeDataPoint },
  } as unknown as Env;
  const rejects: string[] = [];
  const message = {
    from: "Sender@Example.NET",
    headers: new Headers(),
    raw: new Blob([raw]).stream(),
    rawSize: raw.byteLength,
    setReject: (reason: string) => rejects.push(reason),
    to: "User+News@Example.COM",
  } as unknown as ForwardableEmailMessage;
  return {
    account,
    deliver,
    env,
    head,
    message,
    put,
    rejects,
    remove,
    resolveRecipient,
    send,
    writeDataPoint,
  };
};

const execution = {} as ExecutionContext;

/** The metric points written, as `metric:outcome:reason` with the Account and Domain blobs. */
const points = (writeDataPoint: ReturnType<typeof vi.fn>) =>
  writeDataPoint.mock.calls.map(([point]) => {
    const { blobs, indexes } = point as {
      blobs: string[];
      indexes: string[];
    };
    return [indexes[0], ...blobs].join(":");
  });

describe("inbound email handler", () => {
  test("normalizes the recipient before the uncached Directory lookup", async () => {
    const h = harness({ found: false, reason: "unknown" });
    await email(h.message, h.env, execution);
    expect(normalizeRecipient("A+B+C@EXAMPLE.COM")).toBe("a@example.com");
    expect(h.resolveRecipient).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "server-secret", role: null }),
      "user@example.com"
    );
    expect(h.rejects).toEqual(["Address does not exist"]);
    expect(h.put).not.toHaveBeenCalled();
  });

  test("rejects hard-quota crossings before reading or storing the body", async () => {
    const h = harness({
      accountId: "account-1",
      catchAll: false,
      found: true,
      quotaHardBytes: raw.byteLength,
      usageBytes: 1,
    });
    const pull = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ pull });
    h.message = { ...h.message, raw: stream } as ForwardableEmailMessage;
    await email(h.message, h.env, execution);
    expect(h.rejects).toEqual(["Mailbox is full"]);
    // Only the start-up pull may have run; the handler never locked or read the stream.
    expect(stream.locked).toBe(false);
    expect(pull.mock.calls.length).toBeLessThanOrEqual(1);
    expect(h.put).not.toHaveBeenCalled();
    expect(h.deliver).not.toHaveBeenCalled();
  });

  test("stores the hashed raw message with replay metadata before delivering", async () => {
    const h = harness();
    await email(h.message, h.env, execution);
    const hash = base32(
      new Uint8Array(await crypto.subtle.digest("SHA-256", raw))
    );
    expect(h.put).toHaveBeenCalledWith(
      `acct/account-1/${hash}`,
      raw,
      expect.objectContaining({
        customMetadata: expect.objectContaining({
          accountId: "account-1",
          envelopeTo: "User+News@Example.COM",
          kind: "message",
          sha256: hash,
          size: String(raw.byteLength),
        }),
      })
    );
    expect(h.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "server-secret" }),
      expect.objectContaining({
        blobHash: hash,
        envelopeFrom: "Sender@Example.NET",
        envelopeTo: "User+News@Example.COM",
      }),
      {
        mailFrom: "Sender@Example.NET",
        rcptTo: "User+News@Example.COM",
        retry: false,
      },
      { deliveryId: expect.any(String) }
    );
    expect(h.rejects).toEqual([]);
  });

  test("refuses a lying raw stream with a permanent too-large reject once it passes 25 MiB", async () => {
    const h = harness();
    const cancel = vi.fn();
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel,
      pull(controller) {
        if (sent) {
          controller.enqueue(new Uint8Array([1]));
        } else {
          sent = true;
          controller.enqueue(new Uint8Array(maxInboundBytes));
        }
      },
    });
    h.message = {
      ...h.message,
      raw: stream,
      rawSize: 1,
    } as ForwardableEmailMessage;
    await expect(email(h.message, h.env, execution)).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledOnce();
    expect(h.rejects).toEqual(["Message exceeds the 25 MiB size limit"]);
    expect(h.put).not.toHaveBeenCalled();
    expect(h.deliver).not.toHaveBeenCalled();
  });

  test("refuses a declared oversize message without reading it", async () => {
    const h = harness({
      accountId: "account-1",
      catchAll: false,
      found: true,
      quotaHardBytes: Number.MAX_SAFE_INTEGER,
      usageBytes: 0,
    });
    const pull = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ pull });
    h.message = {
      ...h.message,
      raw: stream,
      rawSize: maxInboundBytes + 1,
    } as ForwardableEmailMessage;
    await expect(email(h.message, h.env, execution)).resolves.toBeUndefined();
    expect(h.rejects).toEqual(["Message exceeds the 25 MiB size limit"]);
    expect(stream.locked).toBe(false);
    expect(h.put).not.toHaveBeenCalled();
  });

  test("writes the object only when absent so a duplicate keeps the first recipient's metadata", async () => {
    const h = harness();
    h.put.mockResolvedValueOnce(null);
    h.head.mockResolvedValueOnce({} as R2Object);
    await email(h.message, h.env, execution);
    expect(h.put).toHaveBeenCalledWith(
      expect.any(String),
      raw,
      expect.objectContaining({ onlyIf: { etagDoesNotMatch: "*" } })
    );
    expect(h.deliver).toHaveBeenCalledOnce();
  });

  test("treats a null R2 put with no object behind it as a failed commit", async () => {
    const h = harness();
    h.put.mockResolvedValueOnce(null);
    await expect(email(h.message, h.env, execution)).rejects.toThrow(
      "did not commit"
    );
    expect(h.deliver).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  test("queues a durable retry when Account delivery throws", async () => {
    const h = harness(undefined, new Error("unavailable"));
    await email(h.message, h.env, execution);
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "account-1",
        envelope: expect.objectContaining({ retry: false }),
        size: raw.byteLength,
      })
    );
    expect(h.rejects).toEqual([]);
  });

  test("propagates retry enqueue failure after the R2 commit", async () => {
    const h = harness(undefined, new Error("unavailable"));
    vi.mocked(h.send).mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(email(h.message, h.env, execution)).rejects.toThrow(
      "queue unavailable"
    );
  });

  test("never deletes the object on discard or reject, even when the blob was new", async () => {
    const h = harness(undefined, {
      blobWasNew: true,
      outcome: "reject",
      reason: "Blocked by policy",
    });
    await email(h.message, h.env, execution);
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.rejects).toEqual(["Blocked by policy"]);

    const discard = harness(undefined, {
      blobWasNew: true,
      outcome: "discard",
    });
    await email(discard.message, discard.env, execution);
    expect(discard.remove).not.toHaveBeenCalled();
    expect(discard.rejects).toEqual([]);
  });

  test("flattens and caps the Sieve reject reason before setReject", async () => {
    const h = harness(undefined, {
      blobWasNew: false,
      outcome: "reject",
      reason: `Line one\r\n\r\nline two\n${"x".repeat(600)}`,
    });
    await email(h.message, h.env, execution);
    const [reason = ""] = h.rejects;
    expect(reason).not.toMatch(/[\r\n]/u);
    expect(reason.startsWith("Line one line two x")).toBe(true);
    expect(reason).toHaveLength(512);
    expect(smtpRejectReason("\r\n")).toBe("Message rejected");
    expect(smtpRejectReason("é".repeat(600))).toHaveLength(512);
  });

  test("logs only hashed envelope values", async () => {
    const h = harness();
    await email(h.message, h.env, execution);
    const output = vi.mocked(console.log).mock.calls.join(" ");
    expect(output).toContain("envelopeFromHash");
    expect(output).not.toContain("Sender@Example.NET");
    expect(output).not.toContain("User+News@Example.COM");
    expect(output).not.toContain("private");
  });

  test("writes the raw bytes again, unconditionally, when the Account asks for a repair", async () => {
    const h = harness(defaultResolution, {
      ...defaultResult,
      repairBlob: true,
      sieveAction: "fileinto",
      spamBand: "clean",
    });
    await email(h.message, h.env, execution);
    expect(h.put).toHaveBeenCalledTimes(2);
    const [first, second] = h.put.mock.calls as unknown as [
      string,
      Uint8Array,
      R2PutOptions,
    ][];
    expect(first?.[2].onlyIf).toBeDefined();
    expect(second?.[0]).toBe(first?.[0]);
    expect(second?.[1]).toEqual(raw);
    expect(second?.[2]).toEqual({
      customMetadata: first?.[2].customMetadata,
      httpMetadata: { contentType: "message/rfc822" },
    });
  });

  test("a repair keeps the metadata of an object that is still there", async () => {
    const h = harness(defaultResolution, {
      ...defaultResult,
      repairBlob: true,
    });
    const first = { accountId: "account-1", envelopeTo: "first@example.com" };
    h.head.mockResolvedValueOnce({
      customMetadata: first,
    } as unknown as R2Object);
    await email(h.message, h.env, execution);
    expect(h.put).toHaveBeenLastCalledWith(expect.any(String), raw, {
      customMetadata: first,
      httpMetadata: { contentType: "message/rfc822" },
    });
  });

  test("a queued retry carries this delivery's receivedAt", async () => {
    const h = harness(undefined, new Error("unavailable"));
    await email(h.message, h.env, execution);
    const [call] = h.put.mock.calls as unknown as [
      string,
      Uint8Array,
      R2PutOptions,
    ][];
    const metadata = call?.[2].customMetadata as Record<string, string>;
    expect(metadata.receivedAt).toEqual(expect.any(String));
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({ receivedAt: metadata.receivedAt })
    );
  });

  test("rejects as mailbox full when the Account's storage is full, without a retry", async () => {
    const h = harness(
      undefined,
      new Error("507 overQuota: the Account's storage is full")
    );
    await email(h.message, h.env, execution);
    expect(h.rejects).toEqual(["Mailbox is full"]);
    expect(h.send).not.toHaveBeenCalled();
    expect(points(h.writeDataPoint)).toEqual([
      "deliveries:account-1:example.com:rejected:mailboxFull",
    ]);
  });

  test("a queued retry carries the delivery id of the failed direct call", async () => {
    const h = harness(undefined, new Error("unavailable"));
    await email(h.message, h.env, execution);
    // The options are the last argument of the direct call.
    const options = (h.deliver.mock.calls[0] as unknown as unknown[]).at(
      -1
    ) as { deliveryId: string };
    expect(options.deliveryId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryId: options.deliveryId })
    );
  });

  test("a direct call that does not answer is retried under its delivery id at the delivery deadline", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const at = { called: 0, sent: 0 };
      h.deliver.mockImplementation(() => {
        at.called = Date.now();
        // oxlint-disable-next-line promise/avoid-new -- a call that never answers
        return new Promise(() => {});
      });
      h.send.mockImplementation(() => {
        at.sent = Date.now();
        return Promise.resolve({});
      });
      const done = email(h.message, h.env, execution);
      await vi.waitFor(() => expect(h.deliver).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(DELIVERY_DEADLINE_MS);
      await done;
      expect(at.sent - at.called).toBe(DELIVERY_DEADLINE_MS);
      const options = (h.deliver.mock.calls[0] as unknown as unknown[]).at(
        -1
      ) as { deliveryId: string };
      expect(h.send).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryId: options.deliveryId })
      );
      expect(h.rejects).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("counts each rejection by its reason, never by the Sieve text", async () => {
    const unknown = harness({ found: false, reason: "unknown" });
    await email(unknown.message, unknown.env, execution);
    expect(points(unknown.writeDataPoint)).toEqual([
      "deliveries:::rejected:unknownRecipient",
    ]);

    const full = harness({
      accountId: "account-1",
      catchAll: false,
      found: true,
      quotaHardBytes: raw.byteLength,
      usageBytes: 1,
    });
    await email(full.message, full.env, execution);
    expect(points(full.writeDataPoint)).toEqual([
      "deliveries:account-1:example.com:rejected:mailboxFull",
    ]);

    const sieve = harness(undefined, {
      blobWasNew: false,
      outcome: "reject",
      reason: "Not wanted from alice@example.net",
    });
    await email(sieve.message, sieve.env, execution);
    expect(points(sieve.writeDataPoint)).toEqual([
      "deliveries:account-1:example.com:rejected:sieve",
    ]);
  });

  test("counts a queued retry into the retry queue with its first-queued time", async () => {
    const h = harness(undefined, new Error("unavailable"));
    await email(h.message, h.env, execution);
    expect(points(h.writeDataPoint)).toEqual([
      "deliveries:account-1:example.com:retried:",
      "deliveryErrors:account-1:example.com:transient:",
      "deliveryQueue:account-1:example.com:enqueued:",
    ]);
    const [[queued]] = h.send.mock.calls as unknown as [
      [{ receivedAt: string }],
    ];
    expect(h.writeDataPoint.mock.calls[2]?.[0]).toMatchObject({
      doubles: [1, Math.floor(Date.parse(queued.receivedAt) / 1000)],
    });
  });

  test("records the Sieve action in the delivery log and metrics", async () => {
    const h = harness(defaultResolution, {
      ...defaultResult,
      sieveAction: "fileinto",
    });
    await email(h.message, h.env, execution);
    expect(h.put).toHaveBeenCalledOnce();
    expect(vi.mocked(console.log).mock.calls.join(" ")).toContain(
      '"sieveAction":"fileinto"'
    );
    expect(h.writeDataPoint).toHaveBeenCalledWith({
      blobs: ["account-1", "example.com", "fileinto", ""],
      doubles: [1, 0],
      indexes: ["sieveActions"],
    });
  });
});

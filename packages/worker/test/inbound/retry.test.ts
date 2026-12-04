import { afterEach, describe, expect, test, vi } from "vitest";

import type { AccountRpc } from "../../src/contracts";
import type { Env } from "../../src/env";
import { consumeDeliveryRetries } from "../../src/inbound/retry";

afterEach(() => vi.restoreAllMocks());

const bytes = new TextEncoder().encode("From: a@example.net\r\n\r\nbody");
const body = {
  accountId: "account-1",
  blobHash: "a".repeat(52),
  deliveryId: "delivery-1",
  envelope: {
    mailFrom: "a@example.net",
    rcptTo: "b@example.com",
    retry: false,
  },
  receivedAt: "2026-01-01T00:00:05.000Z",
  size: bytes.byteLength,
};

const harness = (
  outcome: "stored" | "reject" = "stored",
  attempts = 1,
  facts: { repairBlob?: true; sieveAction?: string } = {}
) => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const deliver = vi.fn(() =>
    Promise.resolve(
      outcome === "stored"
        ? ({
            blobWasNew: true,
            emailId: "e",
            outcome,
            threadId: "t",
            ...facts,
          } as const)
        : ({ blobWasNew: true, outcome, reason: "no", ...facts } as const)
    )
  );
  const ack = vi.fn();
  const retry = vi.fn();
  const remove = vi.fn(() => Promise.resolve());
  const put = vi.fn(() => Promise.resolve({}));
  const message = {
    ack,
    attempts,
    body,
    id: "message-1",
    retry,
    timestamp: new Date("2026-01-01T00:00:00Z"),
  } as unknown as Message<unknown>;
  const env = {
    ACCOUNT: {
      get: () => ({ deliver }) as unknown as AccountRpc,
      idFromName: (id: string) => id,
    },
    INTERNAL_MARKER: "marker",
    MAIL: {
      delete: remove,
      get: vi.fn(() =>
        Promise.resolve({
          arrayBuffer: () => Promise.resolve(bytes.buffer),
          customMetadata: { receivedAt: "2025-12-31T00:00:00Z" },
        })
      ),
      head: vi.fn(() => Promise.resolve(null)),
      put,
    },
    METRICS: { writeDataPoint: vi.fn() },
  } as unknown as Env;
  const batch = {
    messages: [message],
    queue: "cubby-delivery-retry",
  } as unknown as MessageBatch<unknown>;
  return { ack, batch, deliver, env, put, remove, retry };
};

describe("delivery retry consumer", () => {
  test("re-parses the blob, marks the envelope as retry, and acknowledges success", async () => {
    const h = harness();
    await consumeDeliveryRetries(h.batch, h.env);
    expect(h.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "marker" }),
      expect.objectContaining({ blobHash: body.blobHash }),
      { ...body.envelope, retry: true },
      // The delivery id the email handler assigned.
      { deliveryId: "delivery-1" }
    );
    expect(h.ack).toHaveBeenCalledOnce();
    expect(h.retry).not.toHaveBeenCalled();
  });

  test("counts the message out of the retry queue with its first-queued time once it settles", async () => {
    const settled = harness();
    await consumeDeliveryRetries(settled.batch, settled.env);
    expect(vi.mocked(settled.env.METRICS.writeDataPoint)).toHaveBeenCalledWith({
      blobs: ["account-1", "", "dequeued", ""],
      doubles: [1, Date.parse("2026-01-01T00:00:05.000Z") / 1000],
      indexes: ["deliveryQueue"],
    });

    // A message that goes back to the queue is still in it.
    const failed = harness("stored", 2);
    failed.deliver.mockRejectedValueOnce(new Error("unavailable"));
    await consumeDeliveryRetries(failed.batch, failed.env);
    expect(
      vi
        .mocked(failed.env.METRICS.writeDataPoint)
        .mock.calls.map(([point]) => point?.indexes?.[0])
    ).toEqual(["deliveryErrors"]);
  });

  test.each(["deliveryId", "receivedAt"] as const)(
    "acknowledges a message without its %s as invalid",
    async (missing) => {
      const h = harness();
      const { [missing]: _left, ...rest } = body;
      (h.batch.messages[0] as unknown as { body: unknown }).body = rest;
      await consumeDeliveryRetries(h.batch, h.env);
      expect(h.deliver).not.toHaveBeenCalled();
      expect(h.ack).toHaveBeenCalledOnce();
    }
  );

  test("turns a retry-path Sieve reject into a logged discard and never deletes the blob", async () => {
    const h = harness("reject");
    await consumeDeliveryRetries(h.batch, h.env);
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.ack).toHaveBeenCalledOnce();
    expect(vi.mocked(console.log).mock.calls.join(" ")).toContain(
      "retryDiscard"
    );
  });

  test("acknowledges a redelivered retry whose blob is missing with an alert", async () => {
    const h = harness("stored", 4);
    vi.mocked(h.env.MAIL.get).mockResolvedValueOnce(null);
    await consumeDeliveryRetries(h.batch, h.env);
    expect(h.ack).toHaveBeenCalledOnce();
    expect(h.retry).not.toHaveBeenCalled();
    expect(h.deliver).not.toHaveBeenCalled();
    expect(
      JSON.parse(String(vi.mocked(console.error).mock.calls[0]?.[0]))
    ).toMatchObject({
      level: "alert",
      outcome: "deliveryRetryBlobMissing",
    });
  });

  test.each([
    [1, 30],
    [2, 60],
    [6, 960],
    [40, 43_200],
  ])(
    "on attempt %i a transient Account failure retries after %i seconds",
    async (attempts, delaySeconds) => {
      const h = harness("stored", attempts);
      h.deliver.mockRejectedValueOnce(
        Object.assign(new Error("overloaded"), { overloaded: true })
      );
      await consumeDeliveryRetries(h.batch, h.env);
      expect(h.retry).toHaveBeenCalledWith({ delaySeconds });
      expect(h.ack).not.toHaveBeenCalled();
      expect(
        JSON.parse(String(vi.mocked(console.error).mock.calls[0]?.[0]))
      ).toMatchObject({
        errorClass: "transient",
        outcome: "deliveryRetryFailed",
      });
    }
  );

  test("still retries a deterministic Account error but counts it separately", async () => {
    const h = harness("stored", 3);
    h.deliver.mockRejectedValueOnce(
      Object.assign(new Error("invalid record"), { remote: true })
    );
    await consumeDeliveryRetries(h.batch, h.env);
    expect(h.retry).toHaveBeenCalledWith({ delaySeconds: 120 });
    expect(vi.mocked(h.env.METRICS.writeDataPoint)).toHaveBeenCalledWith(
      expect.objectContaining({
        blobs: ["account-1", "", "deterministic", ""],
        indexes: ["deliveryErrors"],
      })
    );
  });

  test("repairs the blob with its stored metadata and logs the Sieve action", async () => {
    const h = harness("stored", 1, { repairBlob: true, sieveAction: "keep" });
    await consumeDeliveryRetries(h.batch, h.env);
    expect(h.put).toHaveBeenCalledWith(
      `acct/account-1/${body.blobHash}`,
      bytes,
      {
        customMetadata: { receivedAt: "2025-12-31T00:00:00Z" },
        httpMetadata: { contentType: "message/rfc822" },
      }
    );
    expect(vi.mocked(console.log).mock.calls.join(" ")).toContain(
      '"sieveAction":"keep"'
    );
    expect(h.ack).toHaveBeenCalledOnce();
  });

  test("parses with the receivedAt the message carries, over the object's metadata", async () => {
    const h = harness();
    await consumeDeliveryRetries(h.batch, h.env);
    expect(h.deliver).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ receivedAt: "2026-01-01T00:00:05.000Z" }),
      expect.anything(),
      expect.anything()
    );
  });

  test("acknowledges a retry for a disabled Account instead of retrying", async () => {
    const h = harness();
    h.deliver.mockRejectedValueOnce(
      Object.assign(new Error("410 Account disabled"), { remote: true })
    );
    await consumeDeliveryRetries(h.batch, h.env);
    expect(h.ack).toHaveBeenCalledOnce();
    expect(h.retry).not.toHaveBeenCalled();
  });

  test("retries the message when the repair write fails", async () => {
    const h = harness("stored", 1, { repairBlob: true });
    h.put.mockImplementationOnce(() => Promise.reject(new Error("R2 down")));
    await consumeDeliveryRetries(h.batch, h.env);
    expect(h.ack).not.toHaveBeenCalled();
    expect(h.retry).toHaveBeenCalledOnce();
  });
});

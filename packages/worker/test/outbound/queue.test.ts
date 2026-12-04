import { afterEach, describe, expect, test, vi } from "vitest";

import type { Env } from "../../src/env";
import { failureClass, retryDelaySeconds } from "../../src/outbound/backoff";
import { queue } from "../../src/outbound/queue";

afterEach(() => vi.restoreAllMocks());

const message = (body: unknown, attempts = 1) => ({
  ack: vi.fn(),
  attempts,
  body,
  id: "queue-message",
  retry: vi.fn(),
  timestamp: new Date("2026-01-01T00:00:00Z"),
});

const run = async (name: string, body: unknown) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const one = message(body);
  const writeDataPoint = vi.fn();
  const ackAll = vi.fn();
  const retryAll = vi.fn();
  await queue(
    {
      ackAll,
      messages: [one],
      queue: name,
      retryAll,
    } as unknown as MessageBatch<unknown>,
    {
      INTERNAL_MARKER: "marker",
      METRICS: { writeDataPoint },
    } as unknown as Env,
    {} as ExecutionContext
  );
  return { ackAll, one, retryAll, writeDataPoint };
};

const metricOutcomes = (writeDataPoint: ReturnType<typeof vi.fn>) =>
  writeDataPoint.mock.calls.map(([point]) => {
    const { blobs, indexes } = point as { blobs: string[]; indexes: string[] };
    return `${indexes[0]}:${blobs[2]}`;
  });

describe("queue dispatcher", () => {
  test.each(["production", "staging", "dev"])(
    "routes the %s delivery DLQ by suffix and raises an alert",
    async (environment) => {
      const { ackAll, one, retryAll, writeDataPoint } = await run(
        `cubby-${environment}-delivery-dlq`,
        {
          accountId: "account-1",
          blobHash: "a".repeat(52),
          deliveryId: "delivery-1",
          envelope: { mailFrom: "a@x.test", rcptTo: "b@y.test", retry: false },
          receivedAt: "2026-10-12T00:00:00.000Z",
          size: 10,
        }
      );
      expect(one.ack).toHaveBeenCalledOnce();
      expect(one.retry).not.toHaveBeenCalled();
      expect(ackAll).not.toHaveBeenCalled();
      expect(retryAll).not.toHaveBeenCalled();
      // The message left the retry queue for the dead-letter queue, so it is counted out of it.
      expect(metricOutcomes(writeDataPoint)).toEqual([
        "deliveries:deadLettered",
        "deliveryQueue:dequeued",
      ]);
      const [logged] = vi.mocked(console.error).mock.calls[0] ?? [];
      expect(JSON.parse(String(logged))).toMatchObject({
        accountId: "account-1",
        level: "alert",
        outcome: "deliveryDeadLettered",
      });
      expect(String(logged)).not.toContain("b@y.test");
    }
  );

  test("routes the delivery-retry queue by suffix", async () => {
    const { one } = await run("cubby-production-delivery-retry", {
      bad: true,
    });
    // An invalid body is acknowledged by the delivery-retry consumer itself.
    expect(one.ack).toHaveBeenCalledOnce();
    expect(vi.mocked(console.error).mock.calls.join(" ")).toContain(
      "invalidDeliveryRetryMessage"
    );
  });

  test("routes the send-events queue by suffix", async () => {
    const { one } = await run("cubby-dev-send-events", { bad: true });
    expect(one.ack).toHaveBeenCalledOnce();
    expect(vi.mocked(console.error).mock.calls.join(" ")).toContain(
      "invalidSendEvent"
    );
  });

  test("routes the send-events DLQ by suffix and raises an alert", async () => {
    const { one, writeDataPoint } = await run("cubby-staging-send-events-dlq", {
      payload: { messageId: "provider-1", recipient: "user@example.net" },
      type: "cf.email.sending.message.delivered",
    });
    expect(one.ack).toHaveBeenCalledOnce();
    expect(metricOutcomes(writeDataPoint)).toEqual(["sendEvents:deadLettered"]);
    const logged = String(vi.mocked(console.error).mock.calls[0]?.[0]);
    expect(JSON.parse(logged)).toMatchObject({
      level: "alert",
      outcome: "sendEventDeadLettered",
      providerMessageId: "provider-1",
    });
    expect(logged).not.toContain("user@example.net");
  });

  test("acknowledges an unknown queue with a log and a metric instead of retrying forever", async () => {
    const { ackAll, retryAll, writeDataPoint } = await run("other", {});
    expect(ackAll).toHaveBeenCalledOnce();
    expect(retryAll).not.toHaveBeenCalled();
    expect(writeDataPoint).toHaveBeenCalledWith({
      blobs: ["", "", "dropped", "other"],
      doubles: [1, 0],
      indexes: ["queueUnknown"],
    });
    expect(vi.mocked(console.error).mock.calls.join(" ")).toContain(
      "unknownQueue"
    );
  });
});

describe("queue backoff", () => {
  test("starts at 30 seconds, doubles per attempt and caps at 12 hours", () => {
    expect([1, 2, 3, 4, 5].map(retryDelaySeconds)).toEqual([
      30, 60, 120, 240, 480,
    ]);
    expect(retryDelaySeconds(11)).toBe(30_720);
    expect(retryDelaySeconds(12)).toBe(43_200);
    expect(retryDelaySeconds(100)).toBe(43_200);
    expect(retryDelaySeconds(0)).toBe(30);
  });

  test("classifies errors thrown by Durable Object code as deterministic", () => {
    expect(
      failureClass(Object.assign(new Error("bad record"), { remote: true }))
    ).toBe("deterministic");
    expect(
      failureClass(
        Object.assign(new Error("overloaded"), {
          overloaded: true,
          remote: true,
        })
      )
    ).toBe("transient");
    expect(
      failureClass(Object.assign(new Error("reset"), { retryable: true }))
    ).toBe("transient");
    expect(failureClass(new Error("network"))).toBe("transient");
    expect(failureClass("string")).toBe("transient");
  });
});

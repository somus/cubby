import { afterEach, describe, expect, test, vi } from "vitest";

import type { AccountRpc, DirectoryRpc } from "../../src/contracts";
import type { Env } from "../../src/env";
import { consumeSendEvents } from "../../src/outbound/events";

afterEach(() => vi.restoreAllMocks());

const event = {
  extra: true,
  metadata: {
    eventSchemaVersion: 1,
    eventTimestamp: "2026-06-01T02:48:57.132Z",
  },
  payload: {
    delivery: { smtpResponse: "250 2.0.0 OK", status: "delivered" },
    messageId: "provider-1",
    recipient: "user@example.net",
    sender: "sender@example.com",
    subject: "ignored",
  },
  source: { domain: "example.com", type: "email.sending" },
  type: "cf.email.sending.message.delivered",
};

const defaultRoute: Awaited<ReturnType<DirectoryRpc["resolveOutbound"]>> = {
  accountId: "account-1",
  recipients: ["user@example.net"],
  submissionId: "submission-1",
};

const harness = (
  route: Awaited<ReturnType<DirectoryRpc["resolveOutbound"]>> = defaultRoute
) => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const resolveOutbound = vi.fn(() => Promise.resolve(route));
  const sendEvent = vi.fn(() => Promise.resolve());
  const ack = vi.fn();
  const retry = vi.fn();
  const message = {
    ack,
    attempts: 1,
    body: event,
    id: "event-1",
    retry,
    timestamp: new Date("2026-06-02T00:00:00Z"),
  } as unknown as Message<unknown>;
  const env = {
    ACCOUNT: {
      get: () => ({ sendEvent }) as unknown as AccountRpc,
      idFromName: (id: string) => id,
    },
    DIRECTORY: {
      get: () => ({ resolveOutbound }) as unknown as DirectoryRpc,
      idFromName: (id: string) => id,
    },
    INTERNAL_MARKER: "marker",
    METRICS: { writeDataPoint: vi.fn() },
  } as unknown as Env;
  const batch = {
    messages: [message],
    queue: "cubby-send-events",
  } as unknown as MessageBatch<unknown>;
  return { ack, batch, env, message, resolveOutbound, retry, sendEvent };
};

describe("Email Sending event consumer", () => {
  test("accepts the documented extensible event shape and routes it by provider id", async () => {
    const h = harness();
    await consumeSendEvents(h.batch, h.env);
    expect(h.resolveOutbound).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "marker" }),
      "provider-1"
    );
    expect(h.sendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "marker" }),
      {
        at: Date.parse("2026-06-01T02:48:57.132Z"),
        detail: "250 2.0.0 OK",
        kind: "delivered",
        providerMessageId: "provider-1",
        recipient: "user@example.net",
      },
      "submission-1"
    );
    expect(h.ack).toHaveBeenCalledOnce();
  });

  test("maps Cloudflare complained events to the contract's complaint kind", async () => {
    const h = harness();
    h.message = {
      ...h.message,
      body: { ...event, type: "cf.email.sending.message.complained" },
    } as Message<unknown>;
    const batch = {
      messages: [h.message],
      queue: "cubby-send-events",
    } as unknown as MessageBatch<unknown>;
    await consumeSendEvents(batch, h.env);
    expect(h.sendEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "complaint" }),
      "submission-1"
    );
  });

  test("acknowledges malformed and unknown-id events because retries cannot repair them", async () => {
    const malformed = harness();
    malformed.message = {
      ...malformed.message,
      body: { type: "invalid" },
    } as Message<unknown>;
    await consumeSendEvents(
      { messages: [malformed.message] } as unknown as MessageBatch<unknown>,
      malformed.env
    );
    expect(malformed.ack).toHaveBeenCalledOnce();
    expect(malformed.resolveOutbound).not.toHaveBeenCalled();

    const unknown = harness(null);
    await consumeSendEvents(unknown.batch, unknown.env);
    expect(unknown.ack).toHaveBeenCalledOnce();
    expect(unknown.sendEvent).not.toHaveBeenCalled();
  });

  test("retries an unknown provider id under an hour old, since its outbound row may still be on its way", async () => {
    const h = harness(null);
    const recent = {
      ...event,
      metadata: {
        eventTimestamp: new Date(Date.now() - 60_000).toISOString(),
      },
    };
    const message = {
      ...h.message,
      attempts: 2,
      body: recent,
    } as Message<unknown>;
    await consumeSendEvents(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      h.env
    );
    expect(h.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(h.ack).not.toHaveBeenCalled();
  });

  test("retries an event under an hour old for a recipient not yet recorded for its provider id", async () => {
    const h = harness({ ...defaultRoute, recipients: ["other@example.net"] });
    const message = {
      ...h.message,
      attempts: 2,
      body: {
        ...event,
        metadata: {
          eventTimestamp: new Date(Date.now() - 60_000).toISOString(),
        },
      },
    } as Message<unknown>;
    await consumeSendEvents(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      h.env
    );
    expect(h.sendEvent).not.toHaveBeenCalled();
    expect(h.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(h.ack).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("outboundEventEarly")
    );
  });

  test("acknowledges an event over an hour old for a recipient the provider id was not recorded for", async () => {
    const h = harness({ ...defaultRoute, recipients: ["other@example.net"] });
    await consumeSendEvents(h.batch, h.env);
    expect(h.sendEvent).not.toHaveBeenCalled();
    expect(h.ack).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("outboundEventRecipientMismatch")
    );
  });

  test("matches the event recipient case-insensitively", async () => {
    const h = harness();
    h.message = {
      ...h.message,
      body: {
        ...event,
        payload: { ...event.payload, recipient: "User@Example.NET" },
      },
    } as Message<unknown>;
    await consumeSendEvents(
      { messages: [h.message] } as unknown as MessageBatch<unknown>,
      h.env
    );
    expect(h.sendEvent).toHaveBeenCalledOnce();
  });

  test("acknowledges an event for a disabled Account instead of retrying", async () => {
    const h = harness();
    h.sendEvent.mockRejectedValueOnce(
      Object.assign(new Error("410 Account disabled"), { remote: true })
    );
    await consumeSendEvents(h.batch, h.env);
    expect(h.ack).toHaveBeenCalledOnce();
    expect(h.retry).not.toHaveBeenCalled();
  });

  test("requests Queue backoff when Directory or Account RPC throws", async () => {
    const h = harness();
    h.resolveOutbound.mockRejectedValueOnce(new Error("unavailable"));
    await consumeSendEvents(h.batch, h.env);
    expect(h.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(h.ack).not.toHaveBeenCalled();
  });

  test("backs off exponentially on message.attempts and counts deterministic failures", async () => {
    const h = harness();
    h.message = { ...h.message, attempts: 5 } as Message<unknown>;
    h.sendEvent.mockRejectedValueOnce(
      Object.assign(new Error("invalid event"), { remote: true })
    );
    await consumeSendEvents(
      { messages: [h.message] } as unknown as MessageBatch<unknown>,
      h.env
    );
    expect(h.retry).toHaveBeenCalledWith({ delaySeconds: 480 });
    expect(vi.mocked(h.env.METRICS.writeDataPoint)).toHaveBeenCalledWith(
      expect.objectContaining({
        blobs: ["", "", "failed", "deterministic"],
        indexes: ["sendEvents"],
      })
    );
  });
});

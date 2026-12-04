/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";

import type { AccountRpc } from "../../src/contracts";
import type { Env } from "../../src/env";
import { consumeDeliveryRetries } from "../../src/inbound/retry";

const namespace = (rpc: unknown): DurableObjectNamespace =>
  ({
    get: () => rpc,
    idFromName: (name: string) => ({ name }),
  }) as unknown as DurableObjectNamespace;

describe("delivery retry queue in workerd", () => {
  test("reads and re-parses the committed R2 object", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const bindings = env as unknown as Env;
    const hash = "a".repeat(52);
    const key = `acct/workerd-queue/${hash}`;
    const raw = new TextEncoder().encode("From: a@example.net\r\n\r\nhello");
    await bindings.MAIL.put(key, raw, {
      customMetadata: { receivedAt: "2026-01-01T00:00:00.000Z" },
    });
    const deliver = vi.fn<AccountRpc["deliver"]>(() =>
      Promise.resolve({
        blobWasNew: true,
        emailId: "email-1",
        outcome: "stored",
        threadId: "thread-1",
      })
    );
    const testEnv = {
      ...bindings,
      ACCOUNT: namespace({ deliver }),
      INTERNAL_MARKER: "workerd-marker",
      METRICS: { writeDataPoint: () => {} },
    } as unknown as Env;
    const ack = vi.fn();
    const retry = vi.fn();
    const message = {
      ack,
      attempts: 1,
      body: {
        accountId: "workerd-queue",
        blobHash: hash,
        deliveryId: "delivery-1",
        envelope: {
          mailFrom: "a@example.net",
          rcptTo: "b@example.com",
          retry: false,
        },
        receivedAt: "2026-01-01T00:00:00.000Z",
        size: raw.byteLength,
      },
      id: "retry-1",
      retry,
      timestamp: new Date("2026-01-01T00:00:00.000Z"),
    } as unknown as Message<unknown>;

    try {
      await consumeDeliveryRetries(
        { messages: [message] } as unknown as MessageBatch<unknown>,
        testEnv
      );
      expect(deliver).toHaveBeenCalledWith(
        expect.objectContaining({ marker: "workerd-marker" }),
        expect.objectContaining({ blobHash: hash }),
        expect.objectContaining({ retry: true }),
        { deliveryId: "delivery-1" }
      );
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
    } finally {
      await bindings.MAIL.delete(key);
      vi.restoreAllMocks();
    }
  });
});

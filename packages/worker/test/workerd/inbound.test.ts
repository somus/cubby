/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";

import type { AccountRpc, DirectoryRpc } from "../../src/contracts";
import type { Env } from "../../src/env";
import { email } from "../../src/inbound/handler";

const namespace = (rpc: unknown): DurableObjectNamespace =>
  ({
    get: () => rpc,
    idFromName: (name: string) => ({ name }),
  }) as unknown as DurableObjectNamespace;

describe("inbound delivery in workerd", () => {
  test("commits raw bytes and metadata to R2 before Account delivery", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const bindings = env as unknown as Env;
    let deliveredHash = "";
    const account = {
      deliver: (_ctx, record) => {
        deliveredHash = record.blobHash;
        return Promise.resolve({
          blobWasNew: true,
          emailId: "email-1",
          outcome: "stored" as const,
          threadId: "thread-1",
        });
      },
    } satisfies Pick<AccountRpc, "deliver">;
    const directory = {
      resolveRecipient: () =>
        Promise.resolve({
          accountId: "workerd-inbound",
          catchAll: false,
          found: true as const,
          quotaHardBytes: 1_000_000,
          usageBytes: 0,
        }),
    } satisfies Pick<DirectoryRpc, "resolveRecipient">;
    const testEnv = {
      ...bindings,
      ACCOUNT: namespace(account),
      DELIVERY_RETRY: { send: () => Promise.resolve({}) },
      DIRECTORY: namespace(directory),
      INTERNAL_MARKER: "workerd-marker",
      METRICS: { writeDataPoint: () => {} },
    } as unknown as Env;
    const raw = new TextEncoder().encode(
      "From: sender@example.net\r\nTo: user@example.com\r\n\r\nhello"
    );
    const message = {
      from: "sender@example.net",
      headers: new Headers(),
      raw: new Blob([raw]).stream(),
      rawSize: raw.byteLength,
      setReject: vi.fn(),
      to: "User+tag@Example.com",
    } as unknown as ForwardableEmailMessage;

    try {
      await email(message, testEnv, {} as ExecutionContext);
      // The same bytes for a second recipient of the Account must not replace the metadata.
      await email(
        {
          ...message,
          raw: new Blob([raw]).stream(),
          to: "second@example.com",
        } as unknown as ForwardableEmailMessage,
        testEnv,
        {} as ExecutionContext
      );
      const object = await bindings.MAIL.head(
        `acct/workerd-inbound/${deliveredHash}`
      );
      expect(object?.customMetadata).toMatchObject({
        accountId: "workerd-inbound",
        envelopeTo: "User+tag@Example.com",
        kind: "message",
        sha256: deliveredHash,
        size: String(raw.byteLength),
      });
    } finally {
      if (deliveredHash) {
        await bindings.MAIL.delete(`acct/workerd-inbound/${deliveredHash}`);
      }
      vi.restoreAllMocks();
    }
  });
});

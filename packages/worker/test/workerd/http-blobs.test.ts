/// <reference types="@cloudflare/vitest-plugin/types" />
import { base32 } from "@cubby/directory";
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";

import type {
  AccountRpc,
  DirectoryRpc,
  InternalContext,
  UploadRecord,
} from "../../src/contracts";
import type { Env } from "../../src/env";
import { download, upload } from "../../src/http/blobs";

const namespace = (rpc: unknown): DurableObjectNamespace =>
  ({
    get: () => rpc,
    idFromName: (name: string) => ({ name }),
  }) as unknown as DurableObjectNamespace;

const context: InternalContext = {
  marker: "workerd-marker",
  requestId: "workerd-blobs",
  role: "member",
  userId: "user-1",
};

describe("blob HTTP handlers in workerd", () => {
  test("streams an upload through DigestStream into R2 and serves a Range", async () => {
    expect(crypto.DigestStream).toBeTypeOf("function");
    const recorded: UploadRecord[] = [];
    const account = {
      mayUpload: () => Promise.resolve(true),
      recordUpload: (_ctx: InternalContext, value: UploadRecord) => {
        recorded.push(value);
        return Promise.resolve({ ok: true as const });
      },
    } as unknown as AccountRpc;
    const directory = {
      serverSettings: () => Promise.resolve({}),
    } as unknown as DirectoryRpc;
    const bindings = env as unknown as Env;
    const testEnv = {
      ...bindings,
      ACCOUNT: namespace(account),
      DIRECTORY: namespace(directory),
      INTERNAL_MARKER: context.marker,
    } as Env;
    const raw = new TextEncoder().encode("hello-workerd");
    let key: string | null = null;

    try {
      const response = await upload(
        new Request("https://mail.example/jmap/upload/account-1", {
          body: raw,
          headers: {
            "content-length": raw.byteLength.toString(),
            "content-type": "text/plain",
          },
          method: "POST",
        }),
        testEnv,
        context,
        "account-1"
      );
      expect(response.status).toBe(200);
      const result = (await response.json()) as {
        blobId: string;
        size: number;
      };
      key = `acct/account-1/up/${result.blobId.slice(1)}`;

      const expectedHash = base32(
        new Uint8Array(await crypto.subtle.digest("SHA-256", raw))
      );
      const stored = await bindings.MAIL.head(key);
      expect(stored?.size).toBe(raw.byteLength);
      expect(stored?.customMetadata).toMatchObject({
        accountId: "account-1",
        kind: "upload",
        sha256: expectedHash,
        size: raw.byteLength.toString(),
      });
      expect(recorded).toEqual([
        {
          blobId: result.blobId,
          sha256: expectedHash,
          size: raw.byteLength,
        },
      ]);

      const ranged = await download(
        new Request(
          `https://mail.example/jmap/download/account-1/${result.blobId}/file.txt?type=text/plain`,
          { headers: { range: "bytes=6-12" } }
        ),
        testEnv,
        context,
        "account-1",
        result.blobId,
        "file.txt"
      );
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get("content-range")).toBe("bytes 6-12/13");
      expect(await ranged.text()).toBe("workerd");
    } finally {
      if (key) {
        await bindings.MAIL.delete(key);
      }
    }
  });

  test("streams an encoded MIME part twice to serve a decoded Range", async () => {
    const bindings = env as unknown as Env;
    const key = "acct/account-encoded/hash";
    await bindings.MAIL.put(key, "xxSGVsbG8=yy");
    try {
      const response = await download(
        new Request(
          "https://mail.example/jmap/download/account-encoded/phash.2.8.base64/greeting.txt?type=text/plain",
          { headers: { range: "bytes=1-3" } }
        ),
        bindings,
        context,
        "account-encoded",
        "phash.2.8.base64",
        "greeting.txt"
      );

      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe("bytes 1-3/5");
      expect(response.headers.get("content-length")).toBe("3");
      expect(await response.text()).toBe("ell");
    } finally {
      await bindings.MAIL.delete(key);
    }
  });
});

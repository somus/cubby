import { describe, expect, test, vi } from "vitest";

import type {
  AccountRpc,
  DirectoryRpc,
  InternalContext,
  ShareDownloadClaim,
} from "../../src/contracts";
import type { Env } from "../../src/env";
import { download, share, upload } from "../../src/http/blobs";
import { FakeBucket } from "../support/fake-bucket";

const namespace = (rpc: unknown): DurableObjectNamespace =>
  ({
    get: () => rpc,
    idFromName: (name: string) => ({ name }),
  }) as unknown as DurableObjectNamespace;

const context = (role: InternalContext["role"]): InternalContext => ({
  marker: "internal",
  requestId: "request-1",
  role,
  userId: "user-1",
});

const setup = (overrides: Partial<AccountRpc> = {}) => {
  const bucket = new FakeBucket();
  const account: AccountRpc = {
    addShareNotification: vi.fn(),
    applySettings: vi.fn(),
    availability: vi.fn(),
    cancelHeldSends: vi.fn(),
    claimShareDownload: vi.fn(),
    currentState: vi.fn(),
    dav: vi.fn(),
    deleteAll: vi.fn(),
    deliver: vi.fn(),
    destroyCardsForCopy: vi.fn(),
    destroyEventsForCopy: vi.fn(),
    destroyForCopy: vi.fn(),
    emailPush: vi.fn(),
    floorUser: vi.fn(),
    forgetSharee: vi.fn(),
    forgetUser: vi.fn(),
    imap: vi.fn(),
    importStep: vi.fn(),
    jmap: vi.fn(),
    listObjectShares: vi.fn(),
    mayUpload: vi.fn(() => Promise.resolve(true)),
    move: vi.fn(),
    moveExport: vi.fn(),
    ping: vi.fn(),
    readCardMedia: vi.fn(),
    readCardsForCopy: vi.fn(),
    readEventsForCopy: vi.fn(),
    readForCopy: vi.fn(),
    recordUpload: vi.fn(() => Promise.resolve({ ok: true as const })),
    registerHub: vi.fn(),
    revokeObjectShare: vi.fn(),
    runBackup: vi.fn(),
    sendEvent: vi.fn(),
    shareeMayRead: vi.fn(),
    smtp: vi.fn(),
    startIdentity: vi.fn(),
    unregisterHub: vi.fn(),
    ...overrides,
  };
  const directory = {
    resolveShareToken: vi.fn(),
    serverSettings: vi.fn(() => Promise.resolve({})),
  } as unknown as DirectoryRpc;
  const env = {
    ACCOUNT: namespace(account),
    DIRECTORY: namespace(directory),
    INTERNAL_MARKER: "internal",
    MAIL: bucket as unknown as R2Bucket,
  } as unknown as Env;
  return { account, bucket, directory, env };
};

const claimed = (overrides: Partial<ShareDownloadClaim> = {}) =>
  vi.fn(() =>
    Promise.resolve({
      downloadCount: 1,
      expiresAt: Date.now() + 60_000,
      maxDownloads: 3,
      name: "private.html",
      ok: true,
      shareId: "share-1",
      size: 13,
      token: "token",
      type: "text/html",
      ...overrides,
    } as ShareDownloadClaim)
  );

const shareSetup = (claim: AccountRpc["claimShareDownload"]) => {
  const harness = setup({ claimShareDownload: claim });
  vi.mocked(harness.directory.resolveShareToken).mockResolvedValue({
    accountId: "acct-1",
    expiresAt: Date.now() + 60_000,
    shareId: "share-1",
  });
  harness.bucket.set(
    "acct/acct-1/share/token",
    new TextEncoder().encode("<b>secret</b>")
  );
  return harness;
};

describe("blob HTTP handlers", () => {
  test("streams an upload, records it, and writes recovery metadata", async () => {
    const { account, bucket, env } = setup();
    const response = await upload(
      new Request("https://mail.example/jmap/upload/acct-1", {
        body: "hello",
        headers: { "content-length": "5", "content-type": "text/plain" },
        method: "POST",
      }),
      env,
      context("member"),
      "acct-1"
    );

    expect(response.status).toBe(200);
    const result = (await response.json()) as {
      accountId: string;
      blobId: string;
      size: number;
      type: string;
    };
    expect(result).toMatchObject({
      accountId: "acct-1",
      size: 5,
      type: "text/plain",
    });
    expect(result.blobId).toMatch(/^u[a-z2-7]{26}$/u);
    const key = `acct/acct-1/up/${result.blobId.slice(1)}`;
    const stored = bucket.objects.get(key);
    expect(bucket.text(key)).toBe("hello");
    expect(stored?.customMetadata).toMatchObject({
      accountId: "acct-1",
      kind: "upload",
      size: "5",
    });
    expect(stored?.customMetadata?.sha256).toMatch(/^[a-z2-7]{52}$/u);
    expect(bucket.counts.puts).toBe(2);
    expect(account.recordUpload).toHaveBeenCalledWith(
      context("member"),
      expect.objectContaining({
        blobId: result.blobId,
        sha256: stored?.customMetadata?.sha256,
        size: 5,
      })
    );
  });

  test("rejects reader uploads before touching the Account or bucket", async () => {
    const { account, bucket, env } = setup();
    const response = await upload(
      new Request("https://mail.example/jmap/upload/acct-1", {
        body: "no",
        headers: { "content-length": "2" },
        method: "POST",
      }),
      env,
      context("reader"),
      "acct-1"
    );

    expect(response.status).toBe(403);
    expect(account.mayUpload).not.toHaveBeenCalled();
    expect(bucket.objects.size).toBe(0);
  });

  test("requires the edge-resolved length for a streaming upload", async () => {
    const { account, bucket, env } = setup();
    const response = await upload(
      new Request("https://mail.example/jmap/upload/acct-1", {
        body: "unknown",
        method: "POST",
      }),
      env,
      context("member"),
      "acct-1"
    );

    expect(response.status).toBe(411);
    expect(await response.json()).toEqual({ type: "lengthRequired" });
    expect(account.mayUpload).not.toHaveBeenCalled();
    expect(bucket.counts.puts).toBe(0);
  });

  test("deletes an upload when the final quota transaction refuses it", async () => {
    const { bucket, env } = setup({
      recordUpload: vi.fn(() =>
        Promise.resolve({
          error: "overQuota" as const,
          ok: false as const,
        })
      ),
    });
    const response = await upload(
      new Request("https://mail.example/jmap/upload/acct-1", {
        body: "too much",
        headers: { "content-length": "8" },
        method: "POST",
      }),
      env,
      context("admin"),
      "acct-1"
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ type: "overQuota" });
    expect(bucket.objects.size).toBe(0);
  });

  test("starts R2 storage before the hashing branch completes", async () => {
    const { bucket, env } = setup();
    const body = new TransformStream<Uint8Array, Uint8Array>();
    const pending = upload(
      new Request("https://mail.example/jmap/upload/acct-1", {
        body: body.readable,
        duplex: "half",
        headers: { "content-length": "5" },
        method: "POST",
      } as RequestInit & { duplex: "half" }),
      env,
      context("member"),
      "acct-1"
    );

    await vi.waitFor(() => expect(bucket.counts.puts).toBe(1));
    const writer = body.writable.getWriter();
    await writer.write(new TextEncoder().encode("hello"));
    await writer.close();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(bucket.counts.puts).toBe(2);
  });

  test("rejects an upload above the default HTTP upload cap before quota checks", async () => {
    const { account, bucket, env } = setup();
    const response = await upload(
      new Request("https://mail.example/jmap/upload/acct-1", {
        body: "x",
        headers: { "content-length": "100000001" },
        method: "POST",
      }),
      env,
      context("member"),
      "acct-1"
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ type: "tooLarge" });
    expect(account.mayUpload).not.toHaveBeenCalled();
    expect(bucket.counts.puts).toBe(0);
  });

  test("serves whole objects with byte ranges", async () => {
    const { bucket, env } = setup();
    bucket.set("acct/acct-1/hash", new TextEncoder().encode("0123456789"));
    const response = await download(
      new Request(
        "https://mail.example/jmap/download/acct-1/bhash/file.bin?type=application/pdf",
        { headers: { range: "bytes=2-5" } }
      ),
      env,
      context("reader"),
      "acct-1",
      "bhash",
      "file.bin"
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(response.headers.get("content-length")).toBe("4");
    expect(response.headers.get("content-type")).toBe("application/pdf");
    // No other site can embed a download; a CORS fetch is unaffected.
    expect(response.headers.get("cross-origin-resource-policy")).toBe(
      "same-origin"
    );
    expect(await response.text()).toBe("2345");
    expect(bucket.counts).toMatchObject({ gets: 1, heads: 1 });
  });

  test("reads an un-ranged whole object once and heads it without a body read", async () => {
    const getHarness = setup();
    getHarness.bucket.set(
      "acct/acct-1/hash",
      new TextEncoder().encode("0123456789")
    );
    const get = await download(
      new Request(
        "https://mail.example/jmap/download/acct-1/bhash/file.bin?type=application/pdf"
      ),
      getHarness.env,
      context("reader"),
      "acct-1",
      "bhash",
      "file.bin"
    );

    expect(get.status).toBe(200);
    expect(get.headers.get("content-length")).toBe("10");
    expect(await get.text()).toBe("0123456789");
    expect(getHarness.bucket.counts).toMatchObject({ gets: 1, heads: 0 });

    const headHarness = setup();
    headHarness.bucket.set(
      "acct/acct-1/hash",
      new TextEncoder().encode("0123456789")
    );
    const head = await download(
      new Request(
        "https://mail.example/jmap/download/acct-1/bhash/file.bin?type=application/pdf",
        { method: "HEAD" }
      ),
      headHarness.env,
      context("reader"),
      "acct-1",
      "bhash",
      "file.bin"
    );

    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("10");
    expect(await head.text()).toBe("");
    expect(headHarness.bucket.counts).toMatchObject({ gets: 0, heads: 1 });
  });

  test("serves an empty name as a plain attachment disposition", async () => {
    const { bucket, env } = setup();
    bucket.set("acct/acct-1/hash", new TextEncoder().encode("0123456789"));
    const response = await download(
      new Request(
        "https://mail.example/jmap/download/acct-1/bhash/?type=message/rfc822"
      ),
      env,
      context("reader"),
      "acct-1",
      "bhash",
      ""
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe("attachment");
    expect(await response.text()).toBe("0123456789");
  });

  test("decodes MIME parts before applying the requested range", async () => {
    const { bucket, env } = setup();
    bucket.set("acct/acct-1/hash", new TextEncoder().encode("xxSGVsbG8=yy"));
    const response = await download(
      new Request(
        "https://mail.example/jmap/download/acct-1/phash.2.8.base64/greeting.txt?type=text/plain",
        { headers: { range: "bytes=1-3" } }
      ),
      env,
      context("member"),
      "acct-1",
      "phash.2.8.base64",
      "greeting.txt"
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 1-3/5");
    expect(response.headers.get("cross-origin-resource-policy")).toBe(
      "same-origin"
    );
    expect(await response.text()).toBe("ell");
  });

  test("sizes a quoted-printable part by what it streams, so a range fits the body", async () => {
    const { bucket, env } = setup();
    // Longer than the decoder's hold with no line break: the stream keeps most of it as text.
    const raw = new TextEncoder().encode(`abc${" ".repeat(200_000)}\r\nxyz`);
    bucket.set("acct/acct-1/hash", raw);
    const blobId = `phash.0.${raw.length}.qp`;
    const response = await download(
      new Request("https://mail.example/file", {
        headers: { range: "bytes=0-" },
      }),
      env,
      context("member"),
      "acct-1",
      blobId,
      "spaces.txt"
    );

    const body = new Uint8Array(await response.arrayBuffer());
    expect(response.status).toBe(206);
    expect(body.byteLength).toBeGreaterThan(8);
    expect(response.headers.get("content-range")).toBe(
      `bytes 0-${body.byteLength - 1}/${body.byteLength}`
    );
    expect(new TextDecoder().decode(body.subarray(-5))).toBe("\r\nxyz");
  });

  test("returns 416 for an unsatisfiable range", async () => {
    const { bucket, env } = setup();
    bucket.set("acct/acct-1/hash", new TextEncoder().encode("small"));
    const response = await download(
      new Request("https://mail.example/file", {
        headers: { range: "bytes=10-20" },
      }),
      env,
      context("reader"),
      "acct-1",
      "bhash",
      "file.bin"
    );

    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */5");
  });

  test("claims a public Share download before streaming and hides active text content", async () => {
    const { account, directory, env } = shareSetup(claimed());

    const response = await share(
      new Request("https://mail.example/s/token/name"),
      env,
      context("admin"),
      "token",
      "name"
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<b>secret</b>");
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream"
    );
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''private.html"
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    // A public Share link may be used anywhere.
    expect(response.headers.get("cross-origin-resource-policy")).toBeNull();
    expect(account.claimShareDownload).toHaveBeenCalledWith(
      expect.objectContaining({ role: null, userId: null }),
      "share-1"
    );

    const again = await share(
      new Request("https://mail.example/s/token/name", {
        headers: { range: "bytes=3-8" },
      }),
      env,
      context(null),
      "token",
      "name"
    );
    expect(again.status).toBe(206);
    expect(again.headers.get("content-range")).toBe("bytes 3-8/13");
    expect(await again.text()).toBe("secret");
    expect(directory.resolveShareToken).toHaveBeenCalledTimes(1);
    expect(account.claimShareDownload).toHaveBeenCalledTimes(2);
  });

  test("returns 404 when the Account refuses the claim", async () => {
    const { env } = shareSetup(
      vi.fn(() =>
        Promise.resolve({ ok: false as const, reason: "exhausted" as const })
      )
    );

    const response = await share(
      new Request("https://mail.example/s/token/name"),
      env,
      context(null),
      "token",
      "name"
    );

    expect(response.status).toBe(404);
  });

  test("refuses HEAD without claiming and checks the range before claiming", async () => {
    const { account, env } = shareSetup(claimed());

    const head = await share(
      new Request("https://mail.example/s/token/name", { method: "HEAD" }),
      env,
      context(null),
      "token",
      "name"
    );
    expect(head.status).toBe(405);

    const unsatisfiable = await share(
      new Request("https://mail.example/s/token/name", {
        headers: { range: "bytes=50-60" },
      }),
      env,
      context(null),
      "token",
      "name"
    );
    expect(unsatisfiable.status).toBe(416);
    expect(account.claimShareDownload).not.toHaveBeenCalled();
  });

  test("maps a disabled Share Account to 404", async () => {
    const { env } = shareSetup(
      vi.fn(() => Promise.reject(new Error("410 Account disabled")))
    );

    const response = await share(
      new Request("https://mail.example/s/token/name"),
      env,
      context(null),
      "token",
      "name"
    );

    expect(response.status).toBe(404);
  });
});

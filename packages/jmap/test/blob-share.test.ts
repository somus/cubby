/* oxlint-disable no-await-in-loop, prefer-destructuring -- response tuple assertions stay local and readable. */
import { createHash } from "node:crypto";

import { Result } from "@cubby/result";
import { describe, expect, it } from "vitest";

import { DEFAULT_LIMITS, RESPONSE_BUDGET } from "../src";
import type { JmapError, JmapResponse, ServerConfig } from "../src";
import { BLOB, MAX_DATA_SOURCES } from "../src/mail/blob";
import { stateOf } from "../src/mail/common";
import { CUBBY_EXT } from "../src/mail/share";
import { getChanges } from "../src/mail/state";
import { account, config, request, T0, USING } from "./harness";
import type { Account, Call } from "./harness";

const invoke = (
  accounts: Account | Account[],
  calls: Call[],
  serverConfig?: ServerConfig
): Promise<JmapResponse> =>
  request(accounts, calls, {
    ...(serverConfig ? { config: serverConfig } : {}),
    using: [...USING, BLOB, CUBBY_EXT],
  });

const first = (response: JmapResponse): [string, Record<string, unknown>] => {
  const value = response.methodResponses[0];
  if (!value) {
    throw new Error("missing response");
  }
  return [value[0], value[1]];
};

/**
 * Installs the optional writers and the `size` hook. Method-layer reads go through `blobs.read` and
 * are counted; the hooks read the in-memory bytes directly, as R2 would without a Worker read.
 */
const installBlobWrites = (a: Account) => {
  let next = 0;
  const shares = new Map<string, { blobId: string; bytes: Uint8Array }>();
  const deleted: string[] = [];
  const blobs = a.binding.blobs;
  if (!blobs) {
    throw new Error("missing test BlobAccess");
  }
  const bytesOf = blobs.read;
  const counts = { reads: 0 };
  blobs.read = (blobId) => {
    counts.reads += 1;
    return bytesOf(blobId);
  };
  blobs.size = async (blobId) => {
    const bytes = await bytesOf(blobId);
    return bytes ? bytes.length : null;
  };
  blobs.deleteShareCopy = (token) => {
    deleted.push(token);
    shares.delete(token);
    return Promise.resolve();
  };
  blobs.storeUpload = (bytes) => {
    next += 1;
    const blobId = `ujmap${next}`;
    a.blobs.uploads.set(blobId, Uint8Array.from(bytes));
    return Promise.resolve({
      blobId,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    });
  };
  blobs.copyToShare = async (blobId, token, meta) => {
    const bytes = await bytesOf(blobId);
    if (!bytes || bytes.length !== meta.size) {
      throw new Error("test source disappeared or changed size");
    }
    shares.set(token, { blobId, bytes: Uint8Array.from(bytes) });
  };
  a.binding.shareBaseUrl = "https://mail.example.test";
  return { counts, deleted, shares };
};

describe("Blob", () => {
  it("uploads composed data and gets ranges, encodings and sha-256", async () => {
    const a = account();
    installBlobWrites(a);
    const quotaState = stateOf(a.store, "Quota");
    const uploaded = await invoke(a, [
      [
        "Blob/upload",
        {
          accountId: a.id,
          create: {
            first: {
              data: [{ "data:asText": "hello world" }],
              type: "text/plain",
            },
            second: {
              data: [
                { "data:asText": "say " },
                { blobId: "#first", length: 5, offset: 0 },
                { "data:asBase64": "IQ==" },
              ],
            },
          },
        },
        "u",
      ],
    ]);
    const [, upload] = first(uploaded);
    const created = upload.created as Record<
      string,
      { id: string; size: number; type: string }
    >;
    expect(created.first).toMatchObject({ size: 11, type: "text/plain" });
    expect(created.second).toMatchObject({
      size: 10,
      type: "application/octet-stream",
    });
    expect(a.store.usage().usedBytes).toBe(21);
    expect(
      getChanges(a.store, "Quota", quotaState, 10).unwrap().updated
    ).toEqual(["storage"]);

    const got = await invoke(a, [
      [
        "Blob/get",
        {
          accountId: a.id,
          ids: [created.second?.id],
          length: 5,
          offset: 4,
          properties: ["data", "data:asBase64", "digest:sha-256", "size"],
        },
        "g",
      ],
    ]);
    expect((first(got)[1].list as Record<string, unknown>[])[0]).toMatchObject({
      "data:asBase64": "aGVsbG8=",
      "data:asText": "hello",
      "digest:sha-256": createHash("sha256").update("hello").digest("base64"),
      size: 10,
    });

    a.blobs.uploads.set("ubinary", Uint8Array.of(0xff));
    const binary = first(
      await invoke(a, [
        [
          "Blob/get",
          {
            accountId: a.id,
            ids: ["ubinary"],
            length: 2,
            properties: ["data:asText"],
          },
          "b",
        ],
      ])
    )[1];
    expect((binary.list as Record<string, unknown>[])[0]).toMatchObject({
      "data:asText": null,
      isEncodingProblem: true,
      isTruncated: true,
    });
  });

  it("reports upload validation, role and quota errors", async () => {
    const reader = account("reader", "reader");
    installBlobWrites(reader);
    expect(
      first(
        await invoke(reader, [
          ["Blob/upload", { accountId: reader.id, create: {} }, "r"],
        ])
      )[1].type
    ).toBe("accountReadOnly");

    const a = account();
    installBlobWrites(a);
    const rangeSource = a.blobs.upload("abc");
    const invalid = first(
      await invoke(a, [
        [
          "Blob/upload",
          {
            accountId: a.id,
            create: {
              bad64: { data: [{ "data:asBase64": "***" }] },
              badLength: {
                data: [{ blobId: rangeSource, length: 4, offset: 0 }],
              },
              badOffset: {
                data: [{ blobId: rangeSource, length: 0, offset: 4 }],
              },
              // One past the advertised maxDataSources (RFC 9404 §3).
              tooMany: {
                data: Array.from({ length: MAX_DATA_SOURCES + 1 }, () => ({
                  "data:asBase64": "IQ==",
                })),
              },
            },
          },
          "i",
        ],
      ])
    )[1];
    expect(
      (invalid.notCreated as Record<string, { type: string }>).bad64?.type
    ).toBe("invalidProperties");
    expect(
      (invalid.notCreated as Record<string, { type: string }>).tooMany?.type
    ).toBe("invalidProperties");
    expect(
      (invalid.notCreated as Record<string, { type: string }>).badLength?.type
    ).toBe("invalidProperties");
    expect(
      (invalid.notCreated as Record<string, { type: string }>).badOffset?.type
    ).toBe("invalidProperties");
    const missing = first(
      await invoke(a, [
        [
          "Blob/upload",
          {
            accountId: a.id,
            create: { missing: { data: [{ blobId: "umissing" }] } },
          },
          "m",
        ],
      ])
    )[1];
    expect(
      (missing.notCreated as Record<string, { type: string }>).missing?.type
    ).toBe("blobNotFound");
    const settings = a.store.settings();
    a.store.writeSettings({ ...settings, quotaSoftBytes: 0 });
    const quota = first(
      await invoke(a, [
        [
          "Blob/upload",
          {
            accountId: a.id,
            create: { x: { data: [{ "data:asText": "x" }] } },
          },
          "q",
        ],
      ])
    )[1];
    expect((quota.notCreated as Record<string, { type: string }>).x?.type).toBe(
      "overQuota"
    );
  });

  it("copies blobs across Accounts and enforces target write access", async () => {
    const target = account("target", "member");
    const source = account("source", "reader");
    installBlobWrites(target);
    const sourceId = source.blobs.upload("copy me");
    const copied = first(
      await invoke(
        [target, source],
        [
          [
            "Blob/copy",
            {
              accountId: target.id,
              blobIds: [sourceId, "umissing"],
              fromAccountId: source.id,
            },
            "c",
          ],
        ]
      )
    )[1];
    expect((copied.copied as Record<string, string>)[sourceId]).toMatch(
      /^ujmap/u
    );
    expect(
      (copied.notCopied as Record<string, { type: string }>).umissing?.type
    ).toBe("notFound");

    target.binding.role = "reader";
    expect(
      first(
        await invoke(
          [target, source],
          [
            [
              "Blob/copy",
              {
                accountId: target.id,
                blobIds: [sourceId],
                fromAccountId: source.id,
              },
              "r",
            ],
          ]
        )
      )[1].type
    ).toBe("accountReadOnly");

    target.binding.role = "member";
    expect(
      first(
        await invoke(target, [
          [
            "Blob/copy",
            {
              accountId: target.id,
              blobIds: [sourceId],
              fromAccountId: "unknown",
            },
            "f",
          ],
        ])
      )[1].type
    ).toBe("fromAccountNotFound");

    target.store.writeSettings({
      ...target.store.settings(),
      quotaSoftBytes: target.store.usage().usedBytes,
    });
    const overQuota = first(
      await invoke(
        [target, source],
        [
          [
            "Blob/copy",
            {
              accountId: target.id,
              blobIds: [sourceId],
              fromAccountId: source.id,
            },
            "q",
          ],
        ]
      )
    )[1];
    expect(
      (overQuota.notCopied as Record<string, { type: string }>)[sourceId]?.type
    ).toBe("overQuota");
  });

  it("reports missing Blob dependencies and invalid method arguments", async () => {
    const missingWriter = account("missing-writer");
    expect(
      first(
        await invoke(missingWriter, [
          ["Blob/upload", { accountId: missingWriter.id, create: {} }, "u"],
        ])
      )[1].type
    ).toBe("serverFail");

    const missingReader = account("missing-reader");
    delete missingReader.binding.blobs;
    expect(
      first(
        await invoke(missingReader, [
          ["Blob/get", { accountId: missingReader.id, ids: ["u1"] }, "g"],
        ])
      )[1].type
    ).toBe("serverFail");

    const a = account("blob-args");
    installBlobWrites(a);
    expect(
      first(
        await invoke(a, [
          [
            "Blob/get",
            {
              accountId: a.id,
              ids: [],
              properties: ["digest:md5"],
            },
            "p",
          ],
        ])
      )[1].type
    ).toBe("invalidArguments");

    const limited = config({
      limits: {
        ...DEFAULT_LIMITS,
        maxObjectsInGet: 1,
        maxObjectsInSet: 1,
      },
    });
    expect(
      first(
        await invoke(
          a,
          [
            [
              "Blob/upload",
              {
                accountId: a.id,
                create: { a: { data: [] }, b: { data: [] } },
              },
              "large",
            ],
          ],
          limited
        )
      )[1].type
    ).toBe("requestTooLarge");
    expect(
      first(
        await invoke(
          a,
          [["Blob/get", { accountId: a.id, ids: ["u1", "u2"] }, "large"]],
          limited
        )
      )[1].type
    ).toBe("requestTooLarge");
  });
});

const blobSetLimited = (maxSizeBlobSet: number) =>
  config({ limits: { ...DEFAULT_LIMITS, maxSizeBlobSet } });

describe("Blob size bounds", () => {
  it("refuses an upload over maxSizeBlobSet before reading its sources", async () => {
    const a = account("upload-bounds");
    const { counts } = installBlobWrites(a);
    const big = a.blobs.upload("0123456789");
    const upload = first(
      await invoke(
        a,
        [
          [
            "Blob/upload",
            {
              accountId: a.id,
              create: {
                fits: { data: [{ "data:asText": "12345678" }] },
                inline: {
                  data: [{ "data:asText": "123456" }, { "data:asText": "789" }],
                },
                sliced: { data: [{ blobId: big, length: 4, offset: 6 }] },
                sourced: { data: [{ blobId: big }] },
              },
            },
            "u",
          ],
        ],
        blobSetLimited(8)
      )
    )[1];
    const notCreated = upload.notCreated as Record<string, JmapError>;
    expect(notCreated.inline).toMatchObject({ maxSize: 8, type: "tooLarge" });
    expect(notCreated.sourced).toMatchObject({ maxSize: 8, type: "tooLarge" });
    // A slice of an Upload larger than the limit cannot be range-read, so it is refused unread.
    expect(notCreated.sliced).toMatchObject({ type: "tooLarge" });
    expect(Object.keys(upload.created as object)).toEqual(["fits"]);
    expect(counts.reads).toBe(0);
  });

  it("slices a stored message with readRange and checks quota before reading", async () => {
    const a = account("upload-range");
    const { counts } = installBlobWrites(a);
    const emailId = await a.deliverRaw("Subject: hi\r\n\r\nhello there");
    const hash = a.store.getEmail(emailId)?.blobHash ?? "";
    const upload = first(
      await invoke(a, [
        [
          "Blob/upload",
          {
            accountId: a.id,
            create: {
              part: { data: [{ blobId: `b${hash}`, length: 5, offset: 15 }] },
            },
          },
          "u",
        ],
      ])
    )[1];
    const part = (upload.created as Record<string, { id: string }>).part;
    expect(a.blobs.uploads.get(part?.id ?? "")).toEqual(
      new TextEncoder().encode("hello")
    );
    expect(counts.reads).toBe(0);

    a.store.writeSettings({
      ...a.store.settings(),
      quotaSoftBytes: a.store.usage().usedBytes + 4,
    });
    const over = first(
      await invoke(a, [
        [
          "Blob/upload",
          {
            accountId: a.id,
            create: { x: { data: [{ blobId: `b${hash}`, length: 5 }] } },
          },
          "q",
        ],
      ])
    )[1];
    expect((over.notCreated as Record<string, JmapError>).x?.type).toBe(
      "overQuota"
    );
    expect(counts.reads).toBe(0);
  });

  it("refuses a Blob/copy over maxSizeBlobSet without reading the source", async () => {
    const target = account("copy-target", "member");
    const source = account("copy-source", "reader");
    installBlobWrites(target);
    const { counts } = installBlobWrites(source);
    const small = source.blobs.upload("tiny");
    const big = source.blobs.upload("0123456789");
    const result = first(
      await invoke(
        [target, source],
        [
          [
            "Blob/copy",
            {
              accountId: target.id,
              blobIds: [small, big],
              fromAccountId: source.id,
            },
            "c",
          ],
        ],
        blobSetLimited(8)
      )
    )[1];
    expect(Object.keys(result.copied as object)).toEqual([small]);
    expect((result.notCopied as Record<string, JmapError>)[big]).toMatchObject({
      maxSize: 8,
      type: "tooLarge",
    });
    expect(counts.reads).toBe(1);
  });

  it("copies within one Account by returning the same blobIds", async () => {
    const a = account("copy-same", "member");
    const { counts } = installBlobWrites(a);
    const blobId = a.blobs.upload("stay");
    const usage = a.store.usage().usedBytes;
    const result = first(
      await invoke(a, [
        [
          "Blob/copy",
          {
            accountId: a.id,
            blobIds: [blobId, "umissing"],
            fromAccountId: a.id,
          },
          "c",
        ],
      ])
    )[1];
    expect(result).toMatchObject({
      copied: { [blobId]: blobId },
      fromAccountId: a.id,
      notCopied: { umissing: { type: "notFound" } },
    });
    expect(a.store.usage().usedBytes).toBe(usage);
    expect(counts.reads).toBe(0);
  });

  it("range-reads stored messages in Blob/get and bounds the data per call", async () => {
    const a = account("get-bounds");
    const { counts } = installBlobWrites(a);
    const emailId = await a.deliverRaw("Subject: hi\r\n\r\nhello there");
    const blobId = `b${a.store.getEmail(emailId)?.blobHash ?? ""}`;
    const upload = a.blobs.upload("0123456789");
    const get = (args: Record<string, unknown>, limit = 8) =>
      invoke(
        a,
        [["Blob/get", { accountId: a.id, ...args }, "g"]],
        blobSetLimited(limit)
      ).then(first);

    const [, ranged] = await get({
      ids: [blobId],
      length: 5,
      offset: 15,
      properties: ["data:asText", "size"],
    });
    expect(ranged.list).toEqual([
      { "data:asText": "hello", id: blobId, size: 26 },
    ]);
    const [, sizes] = await get({
      ids: [blobId, upload],
      properties: ["size"],
    });
    expect(sizes.list).toEqual([
      { id: blobId, size: 26 },
      { id: upload, size: 10 },
    ]);
    expect(counts.reads).toBe(0);

    const [name, whole] = await get({ ids: [upload] });
    expect([name, whole.type]).toEqual(["error", "requestTooLarge"]);
    const [, shared] = await get(
      { ids: [blobId, blobId], length: 5, properties: ["data:asText"] },
      9
    );
    expect(shared.type).toBe("requestTooLarge");
    expect(counts.reads).toBe(0);

    // A size the hook cannot know cheaply (undefined) is learnt by reading, as without the hook.
    const blobs = a.binding.blobs;
    if (!blobs) {
      throw new Error("missing test BlobAccess");
    }
    // oxlint-disable-next-line unicorn/no-useless-undefined -- the hook's "not cheaply known" answer
    blobs.size = () => Promise.resolve(undefined);
    const [, uncertain] = await get({ ids: [upload], length: 4 });
    expect(uncertain.list).toEqual([
      { "data:asText": "0123", id: upload, size: 10 },
    ]);
    expect(counts.reads).toBe(1);

    // Without the size hook the blob is read first and the selection still bounded.
    delete blobs.size;
    const [, unsized] = await get({ ids: [upload], length: 4 });
    expect(unsized.list).toEqual([
      { "data:asText": "0123", id: upload, size: 10 },
    ]);
    expect(counts.reads).toBe(2);
  });

  it("bounds Blob/get data so its result fits the response budget", async () => {
    const a = account("get-budget");
    const { counts } = installBlobWrites(a);
    const large = a.blobs.upload("x".repeat(RESPONSE_BUDGET + 1));
    // Under the budget as bytes, past it once base64 adds a third.
    const encoded = a.blobs.upload("y".repeat(13 * 1024 * 1024));
    const get = (args: Record<string, unknown>) =>
      invoke(a, [["Blob/get", { accountId: a.id, ...args }, "g"]]).then(first);
    const refusal = async (args: Record<string, unknown>) => {
      const [, result] = await get(args);
      return result.type;
    };
    expect(await refusal({ ids: [large], properties: ["data:asText"] })).toBe(
      "requestTooLarge"
    );
    expect(
      await refusal({ ids: [encoded], properties: ["data:asBase64"] })
    ).toBe("requestTooLarge");
    expect(counts.reads).toBe(0);
    // Text is measured as rendered: each control character is written as a six-byte escape.
    const escaped = a.blobs.upload("\u0001".repeat(3 * 1024 * 1024));
    expect(await refusal({ ids: [escaped], properties: ["data:asText"] })).toBe(
      "requestTooLarge"
    );
    const [name, plain] = await get({ ids: [encoded], properties: ["size"] });
    expect([name, plain.list]).toEqual([
      "Blob/get",
      [{ id: encoded, size: 13 * 1024 * 1024 }],
    ]);
  });
});

describe("Share", () => {
  it("creates, gets, queries, updates, tracks changes and destroys Shares", async () => {
    const a = account();
    const { counts, shares } = installBlobWrites(a);
    const blobId = a.blobs.upload("shared bytes");
    const initial = stateOf(a.store, "Share");
    const quotaState = stateOf(a.store, "Quota");
    const set = first(
      await invoke(a, [
        [
          "Share/set",
          {
            accountId: a.id,
            create: {
              s: {
                blobId,
                expiresAt: new Date(T0 + 2 * 86_400_000).toISOString(),
                maxDownloads: 4,
                name: "notes.txt",
                type: "text/plain",
              },
            },
          },
          "s",
        ],
      ])
    )[1];
    const share = (set.created as Record<string, Record<string, unknown>>).s;
    const id = String(share?.id);
    const createdState = String(set.newState);
    expect(share).toMatchObject({
      blobId,
      createdAt: "2026-10-01T00:00:00Z",
      downloadCount: 0,
      name: "notes.txt",
      size: 12,
      url: expect.stringMatching(
        /^https:\/\/mail\.example\.test\/s\/[a-f\d]{32}\/notes\.txt$/u
      ),
    });
    expect(shares.size).toBe(1);
    expect(counts.reads).toBe(0);
    expect(a.store.usage().usedBytes).toBe(12);
    expect(
      getChanges(a.store, "Quota", quotaState, 10).unwrap().updated
    ).toEqual(["storage"]);

    const got = first(
      await invoke(a, [["Share/get", { accountId: a.id, ids: [id] }, "g"]])
    )[1];
    expect((got.list as Record<string, unknown>[])[0]).toMatchObject({
      blobId,
      id,
    });
    const query = first(
      await invoke(a, [
        [
          "Share/query",
          {
            accountId: a.id,
            calculateTotal: true,
            sort: [{ property: "createdAt" }],
          },
          "q",
        ],
      ])
    )[1];
    expect(query).toMatchObject({ ids: [id], total: 1 });
    const changed = first(
      await invoke(a, [
        ["Share/changes", { accountId: a.id, sinceState: initial }, "c"],
      ])
    )[1];
    expect(changed.created).toEqual([id]);

    const updated = first(
      await invoke(a, [
        [
          "Share/set",
          { accountId: a.id, update: { [id]: { maxDownloads: 0 } } },
          "u",
        ],
      ])
    )[1];
    expect(updated.updated).toEqual({ [id]: null });
    const updatedChanges = first(
      await invoke(a, [
        ["Share/changes", { accountId: a.id, sinceState: createdState }, "uc"],
      ])
    )[1];
    expect(updatedChanges.updated).toEqual([id]);
    const destroyed = first(
      await invoke(a, [["Share/set", { accountId: a.id, destroy: [id] }, "d"]])
    )[1];
    expect(destroyed.destroyed).toEqual([id]);
    expect(
      getChanges(a.store, "Quota", String(updated.newState), 10).unwrap()
        .updated
    ).toEqual(["storage"]);
    const destroyedChanges = first(
      await invoke(a, [
        [
          "Share/changes",
          { accountId: a.id, sinceState: String(updated.newState) },
          "dc",
        ],
      ])
    )[1];
    expect(destroyedChanges.destroyed).toEqual([id]);
    expect(a.store.usage().usedBytes).toBe(0);
  });

  it("enforces role, validation, dependencies, quota and uploadUrl availability", async () => {
    const reader = account("share-reader", "reader");
    installBlobWrites(reader);
    for (const [method, args] of [
      ["Share/get", { ids: null }],
      ["Share/changes", { sinceState: stateOf(reader.store, "Share") }],
      ["Share/query", {}],
      ["Share/set", { create: {} }],
      ["Share/uploadUrl", { name: "x", size: 1, type: "text/plain" }],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop
      expect(
        first(
          await invoke(reader, [
            [method, { accountId: reader.id, ...args }, "r"],
          ])
        )[1].type
      ).toBe("forbidden");
    }

    const a = account();
    installBlobWrites(a);
    const blobId = a.blobs.upload("x");
    const invalid = first(
      await invoke(a, [
        [
          "Share/set",
          {
            accountId: a.id,
            create: {
              x: {
                blobId,
                expiresAt: new Date(T0 + 366 * 86_400_000).toISOString(),
                name: "x",
                type: "text/plain",
              },
            },
          },
          "i",
        ],
      ])
    )[1];
    expect(
      (invalid.notCreated as Record<string, { type: string }>).x?.type
    ).toBe("invalidProperties");
    expect(
      first(
        await invoke(a, [
          [
            "Share/uploadUrl",
            { accountId: a.id, name: "x", size: 1, type: "text/plain" },
            "u",
          ],
        ])
      )[1].type
    ).toBe("serverUnavailable");

    a.binding.shareUploadUrl = (input) =>
      Promise.resolve(
        Result.ok({ uploadUrl: `https://upload.example/${input.name}` })
      );
    expect(
      first(
        await invoke(a, [
          [
            "Share/uploadUrl",
            { accountId: a.id, name: "x", size: 1, type: "text/plain" },
            "h",
          ],
        ])
      )[1].uploadUrl
    ).toBe("https://upload.example/x");

    const unavailable = account("share-deps");
    const unavailableBlob = unavailable.blobs.upload("x");
    const dependency = first(
      await invoke(unavailable, [
        [
          "Share/set",
          {
            accountId: unavailable.id,
            create: {
              x: { blobId: unavailableBlob, name: "x", type: "text/plain" },
            },
          },
          "d",
        ],
      ])
    )[1];
    expect(
      (dependency.notCreated as Record<string, { type: string }>).x?.type
    ).toBe("serverFail");

    const missingBlob = first(
      await invoke(a, [
        [
          "Share/set",
          {
            accountId: a.id,
            create: {
              missing: { blobId: "umissing", name: "x", type: "text/plain" },
            },
          },
          "m",
        ],
      ])
    )[1];
    expect(
      (missingBlob.notCreated as Record<string, { type: string }>).missing?.type
    ).toBe("blobNotFound");

    const unsupported = first(
      await invoke(a, [
        ["Share/query", { accountId: a.id, filter: { name: "x" } }, "f"],
      ])
    )[1];
    expect(unsupported.type).toBe("unsupportedFilter");
    expect(
      first(
        await invoke(a, [
          [
            "Share/query",
            {
              accountId: a.id,
              sort: [{ property: "name" }],
            },
            "s",
          ],
        ])
      )[1].type
    ).toBe("unsupportedSort");
    expect(
      first(
        await invoke(a, [
          ["Share/query", { accountId: a.id, anchor: "missing" }, "a"],
        ])
      )[1].type
    ).toBe("anchorNotFound");
    expect(
      first(
        await invoke(a, [
          [
            "Share/get",
            { accountId: a.id, ids: [], properties: ["token"] },
            "g",
          ],
        ])
      )[1].type
    ).toBe("invalidArguments");

    const stale = first(
      await invoke(a, [
        [
          "Share/set",
          { accountId: a.id, create: {}, ifInState: "wrong" },
          "stale",
        ],
      ])
    )[1];
    expect(stale.type).toBe("stateMismatch");
    expect(
      first(
        await invoke(a, [
          [
            "Share/changes",
            { accountId: a.id, sinceState: "wrong" },
            "changes",
          ],
        ])
      )[1].type
    ).toBe("cannotCalculateChanges");
    const missingObjects = first(
      await invoke(a, [
        [
          "Share/set",
          {
            accountId: a.id,
            destroy: ["missing"],
            update: { missing: { maxDownloads: null } },
          },
          "n",
        ],
      ])
    )[1];
    expect(
      (missingObjects.notUpdated as Record<string, { type: string }>).missing
        ?.type
    ).toBe("notFound");
    expect(
      (missingObjects.notDestroyed as Record<string, { type: string }>).missing
        ?.type
    ).toBe("notFound");

    const limited = config({
      limits: { ...DEFAULT_LIMITS, maxObjectsInGet: 1, maxObjectsInSet: 1 },
    });
    expect(
      first(
        await invoke(
          a,
          [
            [
              "Share/set",
              {
                accountId: a.id,
                destroy: ["one", "two"],
              },
              "large",
            ],
          ],
          limited
        )
      )[1].type
    ).toBe("requestTooLarge");
    expect(
      first(
        await invoke(
          a,
          [["Share/get", { accountId: a.id, ids: ["one", "two"] }, "large"]],
          limited
        )
      )[1].type
    ).toBe("requestTooLarge");

    const settings = a.store.settings();
    a.store.writeSettings({ ...settings, quotaSoftBytes: 0 });
    const over = first(
      await invoke(a, [
        [
          "Share/set",
          {
            accountId: a.id,
            create: { q: { blobId, name: "x", type: "text/plain" } },
          },
          "q",
        ],
      ])
    )[1];
    expect((over.notCreated as Record<string, { type: string }>).q?.type).toBe(
      "overQuota"
    );
  });

  it("keeps earlier creations when a copy fails and deletes a copy whose commit fails", async () => {
    const a = account("share-failures");
    const { deleted, shares } = installBlobWrites(a);
    const blobId = a.blobs.upload("payload");
    const blobs = a.binding.blobs;
    const copy = blobs?.copyToShare;
    if (!(blobs && copy)) {
      throw new Error("missing copy hook");
    }
    let copies = 0;
    blobs.copyToShare = (source, token, meta) => {
      copies += 1;
      return copies === 2
        ? Promise.reject(new Error("R2 unavailable"))
        : copy(source, token, meta);
    };
    const set = first(
      await invoke(a, [
        [
          "Share/set",
          {
            accountId: a.id,
            create: {
              one: { blobId, name: "one.txt", type: "text/plain" },
              two: { blobId, name: "two.txt", type: "text/plain" },
            },
          },
          "s",
        ],
      ])
    )[1];
    expect(Object.keys(set.created as object)).toEqual(["one"]);
    expect((set.notCreated as Record<string, { type: string }>).two?.type).toBe(
      "serverFail"
    );
    expect(a.store.listShares()).toHaveLength(1);

    // The limit drops while the copy is in flight, so the commit is refused after the R2 write.
    blobs.copyToShare = async (source, token, meta) => {
      await copy(source, token, meta);
      a.store.writeSettings({ ...a.store.settings(), shareLimit: 1 });
    };
    const refused = first(
      await invoke(a, [
        [
          "Share/set",
          {
            accountId: a.id,
            create: {
              three: { blobId, name: "three.txt", type: "text/plain" },
            },
          },
          "r",
        ],
      ])
    )[1];
    expect(
      (refused.notCreated as Record<string, { type: string }>).three?.type
    ).toBe("overQuota");
    expect(deleted).toHaveLength(1);
    expect(shares.size).toBe(1);
    expect(a.store.listShares()).toHaveLength(1);
  });

  it("counts only unexpired Shares against the limit", async () => {
    const a = account("share-limit");
    installBlobWrites(a);
    expect(a.store.settings().shareLimit).toBe(500);
    a.store.writeSettings({ ...a.store.settings(), shareLimit: 1 });
    a.db.run(
      `INSERT INTO shares (id, blobHash, token, name, type, size, expiresAt, maxDownloads,
         downloadCount, createdAt, createdChange, updatedChange)
       VALUES ('expired', 'u0', 'expired-token', 'old', 'text/plain', 0, ?, NULL, 0, ?, 0, 0)`,
      T0 - 1,
      T0 - 2
    );
    const blobId = a.blobs.upload("fresh");
    const create = (name: string) =>
      invoke(a, [
        [
          "Share/set",
          {
            accountId: a.id,
            create: { s: { blobId, name, type: "text/plain" } },
          },
          "s",
        ],
      ]);
    const set = first(await create("fresh.txt"))[1];
    expect(Object.keys(set.created as object)).toEqual(["s"]);
    const full = first(await create("second.txt"))[1];
    expect((full.notCreated as Record<string, { type: string }>).s?.type).toBe(
      "overQuota"
    );
  });
});

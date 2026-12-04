/* oxlint-disable prefer-destructuring -- response tuple assertions stay local and readable. */
// Buffered-size limits (ADR 0015, docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md):
// every method that holds a blob or message whole sizes it first and refuses one past its limit
// unread, with the same numbers the Session advertises.
import { createHash } from "node:crypto";

import { encodePartBlobId } from "@cubby/mime";
import { Result } from "@cubby/result";
import { MAX_SEND_SIZE } from "@cubby/store";
import { afterEach, describe, expect, it } from "vitest";

import {
  bufferedLimits,
  DEFAULT_LIMITS,
  MAX_BUFFERED,
  MAX_DRAFT_ATTACHMENTS,
} from "../src";
import type { JmapError, JmapResponse, ServerConfig } from "../src";
import { base64Length, MAX_STREAMED } from "../src/core/buffered";
import { BLOB } from "../src/mail/blob";
import { CUBBY_EXT } from "../src/mail/share";
import { account, config, ok, request, USING } from "./harness";
import type { Account, Call } from "./harness";

const opened: Account[] = [];

afterEach(() => {
  for (const item of opened.splice(0)) {
    item.db.close();
  }
});

const open = (...args: Parameters<typeof account>): Account => {
  const a = account(...args);
  opened.push(a);
  return a;
};

const invoke = (
  accounts: Account | Account[],
  calls: Call[],
  serverConfig?: ServerConfig
): Promise<JmapResponse> =>
  request(accounts, calls, {
    ...(serverConfig ? { config: serverConfig } : {}),
    using: [...USING, BLOB, CUBBY_EXT],
  });

const first = async (
  response: Promise<JmapResponse>
): Promise<[string, Record<string, unknown>]> => {
  const { methodResponses } = await response;
  const [value] = methodResponses;
  if (!value) {
    throw new Error("missing response");
  }
  return [value[0], value[1]];
};

const limited = (maxSizeBlobSet: number) =>
  config({ limits: { ...DEFAULT_LIMITS, maxSizeBlobSet } });

/**
 * Installs the sizing hooks as the Worker's R2 access answers them: `size` from `head`, unknown for
 * an encoded part; `sizeBound` three quarters of a base64 part's encoded length; `measure` its
 * decoded length. `pretend` gives a blob a size its bytes do not have, as an object too large to
 * hold in a test would. Reads through `read` are counted; the hooks never count as reads.
 */
const hooks = (a: Account, pretend: Record<string, number> = {}) => {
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
    if (blobId in pretend) {
      return pretend[blobId];
    }
    if (blobId.startsWith("p") && !blobId.endsWith("bit")) {
      return;
    }
    const bytes = await bytesOf(blobId);
    return bytes?.length ?? null;
  };
  blobs.sizeBound = async (blobId) => {
    if (blobId in pretend) {
      return pretend[blobId] ?? null;
    }
    const length = Number(blobId.split(".")[2]);
    return (await bytesOf(blobId)) === null
      ? null
      : Math.floor((length * 3) / 4);
  };
  blobs.measure = async (blobId) => {
    const bytes = await bytesOf(blobId);
    return bytes?.length ?? null;
  };
  blobs.storeUpload = (bytes) => {
    const blobId = `ujmap${a.blobs.uploads.size + 1}`;
    a.blobs.uploads.set(blobId, Uint8Array.from(bytes));
    return Promise.resolve({
      blobId,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    });
  };
  return counts;
};

/** A message with one base64 attachment of `octets` decoded bytes; returns the Email id and part blobId. */
const withAttachment = async (a: Account, octets: number) => {
  const data = Buffer.from("z".repeat(octets)).toString("base64");
  const lines = data.match(/.{1,76}/gu)?.join("\r\n") ?? "";
  const head =
    'Subject: att\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n';
  const emailId = await a.deliverRaw(`${head}${lines}\r\n--b--\r\n`);
  const hash = a.store.getEmail(emailId)?.blobHash ?? "";
  const partId = encodePartBlobId(hash, {
    encoding: "base64",
    length: lines.length,
    offset: head.length,
  });
  return { emailId, hash, lines, partId };
};

/** Octets of n bytes in base64, 76-character lines each ending CRLF. */
const lines = (n: number) => {
  const characters = 4 * Math.ceil(n / 3);
  return characters + 2 * Math.ceil(characters / 76);
};

describe("buffered limits", () => {
  it("advertises the limits it enforces, never above MAX_BUFFERED", () => {
    expect(DEFAULT_LIMITS.maxSizeBlobSet).toBe(MAX_BUFFERED);
    expect(MAX_BUFFERED).toBe(16 * 1024 * 1024);
    expect(bufferedLimits(100_000_000)).toEqual({
      maxSizeAttachmentsPerDraft: MAX_DRAFT_ATTACHMENTS,
      maxSizeBlobSet: MAX_BUFFERED,
      maxSizeImport: MAX_STREAMED,
    });
    expect(bufferedLimits(1_000_000)).toEqual({
      maxSizeAttachmentsPerDraft: 1_000_000,
      maxSizeBlobSet: 1_000_000,
      maxSizeImport: 1_000_000,
    });
    // The largest draft attachments whose base64 lines, each with its CRLF, fit beside a 64 KiB
    // reserve, and not one byte more.
    const room = MAX_BUFFERED - 64 * 1024;
    expect(lines(MAX_DRAFT_ATTACHMENTS)).toBeLessThanOrEqual(room);
    expect(lines(MAX_DRAFT_ATTACHMENTS + 1)).toBeGreaterThan(room);
    expect(base64Length(MAX_DRAFT_ATTACHMENTS)).toBe(
      lines(MAX_DRAFT_ATTACHMENTS) - 2
    );
  });

  it("refuses an upload past MAX_BUFFERED, whatever maxSizeBlobSet is configured, unread", async () => {
    const a = open("clamp");
    const big = a.blobs.upload("big");
    const counts = hooks(a, { [big]: MAX_BUFFERED + 1 });
    const [, result] = await first(
      invoke(
        a,
        [
          [
            "Blob/upload",
            { accountId: a.id, create: { x: { data: [{ blobId: big }] } } },
            "u",
          ],
        ],
        limited(100_000_000)
      )
    );
    expect((result.notCreated as Record<string, JmapError>).x).toMatchObject({
      maxSize: MAX_BUFFERED,
      type: "tooLarge",
    });
    expect(counts.reads).toBe(0);
  });

  it("concatenates sources up to the limit and refuses one byte more before reading", async () => {
    const a = open("concat");
    const counts = hooks(a);
    const four = a.blobs.upload("0123");
    const six = a.blobs.upload("456789");
    const seven = a.blobs.upload("4567890");
    const [, result] = await first(
      invoke(
        a,
        [
          [
            "Blob/upload",
            {
              accountId: a.id,
              create: {
                at: { data: [{ blobId: four }, { blobId: six }] },
                over: { data: [{ blobId: four }, { blobId: seven }] },
              },
            },
            "u",
          ],
        ],
        limited(10)
      )
    );
    const created = result.created as Record<
      string,
      { id: string; size: number }
    >;
    expect(created.at?.size).toBe(10);
    expect(a.blobs.uploads.get(created.at?.id ?? "")).toEqual(
      new TextEncoder().encode("0123456789")
    );
    expect((result.notCreated as Record<string, JmapError>).over).toMatchObject(
      { maxSize: 10, type: "tooLarge" }
    );
    // Only the two sources that fit were read.
    expect(counts.reads).toBe(2);
  });

  it("bounds an encoded part by its encoded length and refuses it unread, even for a small range", async () => {
    const a = open("encoded");
    const { partId } = await withAttachment(a, 300);
    const counts = hooks(a);
    const upload = (limit: number, source: Record<string, unknown>) =>
      first(
        invoke(
          a,
          [
            [
              "Blob/upload",
              { accountId: a.id, create: { x: { data: [source] } } },
              "u",
            ],
          ],
          limited(limit)
        )
      );
    // 300 decoded bytes in 410 encoded ones (400 characters and 5 line breaks): bounded at 307.
    for (const source of [
      { blobId: partId },
      { blobId: partId, length: 4, offset: 0 },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time
      const [, refused] = await upload(300, source);
      expect((refused.notCreated as Record<string, JmapError>).x).toMatchObject(
        { maxSize: 300, type: "tooLarge" }
      );
    }
    expect(counts.reads).toBe(0);

    const [, fits] = await upload(307, {
      blobId: partId,
      length: 4,
      offset: 2,
    });
    const created = (fits.created as Record<string, { id: string }>).x;
    expect(a.blobs.uploads.get(created?.id ?? "")).toEqual(
      new TextEncoder().encode("zzzz")
    );
    expect(counts.reads).toBe(1);
  });

  it("copies an encoded part between Accounts only when its bound fits", async () => {
    const target = open("copy-target", "member");
    const source = open("copy-source", "reader");
    hooks(target);
    const { partId } = await withAttachment(source, 300);
    const counts = hooks(source);
    const copy = (limit: number) =>
      first(
        invoke(
          [target, source],
          [
            [
              "Blob/copy",
              {
                accountId: target.id,
                blobIds: [partId],
                fromAccountId: source.id,
              },
              "c",
            ],
          ],
          limited(limit)
        )
      );
    const [, refused] = await copy(300);
    expect(
      (refused.notCopied as Record<string, JmapError>)[partId]
    ).toMatchObject({ maxSize: 300, type: "tooLarge" });
    expect(counts.reads).toBe(0);
    // 410 encoded bytes (400 characters and 5 line breaks) bound the part at 307.
    const [, copied] = await copy(307);
    expect(Object.keys(copied.copied as object)).toEqual([partId]);
    expect(counts.reads).toBe(1);
  });

  it("answers an encoded part's size by measuring, and refuses its data past the budget unread", async () => {
    const a = open("get-encoded");
    const { partId } = await withAttachment(a, 300);
    const counts = hooks(a);
    const get = (properties: string[]) =>
      first(
        invoke(
          a,
          [["Blob/get", { accountId: a.id, ids: [partId], properties }, "g"]],
          limited(300)
        )
      );
    const [, size] = await get(["size"]);
    expect(size.list).toEqual([{ id: partId, size: 300 }]);
    const [name, data] = await get(["data:asText"]);
    expect([name, data.type]).toEqual(["error", "requestTooLarge"]);
    expect(counts.reads).toBe(0);
  });

  it("shares an encoded part of any size, measured while streaming, never read whole", async () => {
    const a = open("share-encoded");
    const { partId } = await withAttachment(a, 300);
    const counts = hooks(a);
    const copies: number[] = [];
    const { blobs } = a.binding;
    if (!blobs) {
      throw new Error("missing test BlobAccess");
    }
    blobs.copyToShare = (_blobId, _token, meta) => {
      copies.push(meta.size);
      return Promise.resolve();
    };
    a.binding.shareBaseUrl = "https://mail.example.test";
    const [, result] = await first(
      invoke(
        a,
        [
          [
            "Share/set",
            {
              accountId: a.id,
              create: {
                s: {
                  blobId: partId,
                  name: "a.bin",
                  type: "application/octet-stream",
                },
              },
            },
            "s",
          ],
        ],
        limited(10)
      )
    );
    expect((result.created as Record<string, { size: number }>).s?.size).toBe(
      300
    );
    expect(copies).toEqual([300]);
    expect(counts.reads).toBe(0);
  });

  it("refuses a Sieve script source whose encoded part is bounded past 64 KiB, unread", async () => {
    const a = open("sieve-encoded");
    // 70,000 decoded bytes in about 94,600 encoded ones: bounded at about 70,900.
    const { partId } = await withAttachment(a, 70_000);
    const counts = hooks(a);
    const result = await ok(a, "SieveScript/set", {
      create: { s: { blobId: partId, name: "big" } },
    });
    expect((result.notCreated as Record<string, JmapError>).s).toMatchObject({
      maxSize: 65_536,
      type: "tooLarge",
    });
    expect(counts.reads).toBe(0);
  });

  it("refuses an oversized Upload in Email/import unread", async () => {
    const a = open("import");
    const big = a.recordUpload("Subject: big\r\n\r\nbody");
    const small = a.recordUpload("Subject: small\r\n\r\nbody");
    a.db.run(
      "UPDATE uploads SET size = ? WHERE blobId = ?",
      MAX_BUFFERED + 1,
      big
    );
    const counts = hooks(a, { [big]: MAX_BUFFERED + 1 });
    const inbox = { [a.role("inbox")]: true };
    const body = {
      methodCalls: [
        [
          "Email/import",
          {
            accountId: a.id,
            emails: {
              big: { blobId: big, mailboxIds: inbox },
              small: { blobId: small, mailboxIds: inbox },
            },
          },
          "i",
        ],
      ],
    };
    const result = await ok(
      a,
      "Email/import",
      body.methodCalls[0]?.[1] as Record<string, unknown>
    );
    expect((result.notCreated as Record<string, JmapError>).big).toMatchObject({
      maxSize: MAX_BUFFERED,
      type: "tooLarge",
    });
    expect(Object.keys(result.created as object)).toEqual(["small"]);
    expect(counts.reads).toBe(1);
  });

  it("refuses to copy an Email whose message is past MAX_BUFFERED, unread", async () => {
    const target = open("email-copy-target", "member");
    const source = open("email-copy-source");
    hooks(target);
    const emailId = await source.deliverRaw("Subject: old\r\n\r\nlarge once");
    const hash = source.store.getEmail(emailId)?.blobHash ?? "";
    const counts = hooks(source, { [`b${hash}`]: MAX_BUFFERED + 1 });
    const result = await ok([target, source], "Email/copy", {
      create: {
        c: { id: emailId, mailboxIds: { [target.role("inbox")]: true } },
      },
      fromAccountId: source.id,
    });
    expect((result.notCreated as Record<string, JmapError>).c).toMatchObject({
      maxSize: MAX_BUFFERED,
      type: "tooLarge",
    });
    expect(counts.reads).toBe(0);
  });

  it("answers an Email/parse blob past MAX_STREAMED as notParsable, unread", async () => {
    const a = open("parse");
    const big = a.blobs.upload("Subject: big\r\n\r\nbody");
    const small = a.blobs.upload("Subject: small\r\n\r\nbody");
    const counts = hooks(a, { [big]: MAX_STREAMED + 1 });
    const result = await ok(a, "Email/parse", {
      blobIds: [big, small, "umissing"],
      properties: ["subject"],
    });
    expect(result).toMatchObject({
      notFound: ["umissing"],
      notParsable: [big],
      parsed: { [small]: { subject: "small" } },
    });
    expect(counts.reads).toBe(1);
  });

  it("reads nothing for part headers whose ranges pass MAX_STREAMED", async () => {
    const a = open("old-large");
    const emailId = a.deliver({ size: MAX_STREAMED + 1 });
    const counts = hooks(a);
    const result = await ok(a, "Email/get", {
      bodyProperties: ["partId", "headers"],
      ids: [emailId],
      properties: ["bodyStructure", "size"],
    });
    expect((result.list as Record<string, unknown>[])[0]).toMatchObject({
      bodyStructure: { headers: [], partId: "1" },
      size: MAX_STREAMED + 1,
    });
    expect(counts.reads).toBe(0);
    expect(a.blobs.opened).toBe(0);
  });
});

const sendingAccount = (id: string) => {
  const a = open(id);
  a.db.run(
    "INSERT OR REPLACE INTO meta(key,value) VALUES ('settings_json', ?)",
    JSON.stringify({
      ...a.store.settings(),
      addresses: ["me@example.org"],
      sendingDomains: ["example.org"],
    })
  );
  const identity = a.store.createIdentity({ email: "me@example.org" }).unwrap();
  a.binding.outbound = {
    release: () => Promise.resolve(),
    reserve: () => Result.ok(),
  };
  return { a, identity };
};
const submitDraft = (
  a: Account,
  identityId: string,
  emailId: string,
  link: boolean
) =>
  ok(a, "EmailSubmission/set", {
    create: {
      s: {
        emailId,
        identityId,
        ...(link ? { "urn:cubby:ext:linkLargeAttachments": true } : {}),
      },
    },
  });

describe("submission preflight", () => {
  it("refuses a body past the send limit from the header block, without reading the draft", async () => {
    const { a, identity } = sendingAccount("send-body");
    const emailId = await a.deliverRaw(
      `From: me@example.org\r\nTo: to@example.net\r\nSubject: big\r\n\r\n${"x".repeat(MAX_SEND_SIZE + 1)}`,
      [a.role("drafts")],
      ["$draft"]
    );
    const counts = hooks(a);
    const result = await submitDraft(a, identity, emailId, false);
    expect((result.notCreated as Record<string, JmapError>).s).toMatchObject({
      maxSize: MAX_SEND_SIZE,
      type: "tooLarge",
    });
    expect(counts.reads).toBe(0);
  });

  it("refuses a draft past MAX_BUFFERED unread, even with the rewrite", async () => {
    const { a, identity } = sendingAccount("send-buffered");
    const emailId = await a.deliverRaw(
      "From: me@example.org\r\nTo: to@example.net\r\nSubject: old\r\n\r\nonce large",
      [a.role("drafts")],
      ["$draft"]
    );
    const hash = a.store.getEmail(emailId)?.blobHash ?? "";
    const counts = hooks(a, { [`b${hash}`]: MAX_BUFFERED + 1 });
    const result = await submitDraft(a, identity, emailId, true);
    // maxSize is the largest message that can be sent (RFC 8621 §7.5).
    expect((result.notCreated as Record<string, JmapError>).s).toMatchObject({
      description: expect.stringContaining(String(MAX_BUFFERED)),
      maxSize: MAX_SEND_SIZE,
      type: "tooLarge",
    });
    expect(counts.reads).toBe(0);
  });
});

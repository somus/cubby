import { MAX_DEPTH, MAX_PARTS } from "@cubby/mime";
import { MAX_SEND_SIZE } from "@cubby/store";
import { describe, expect, it } from "vitest";

import { MAX_BUFFERED, MAX_DRAFT_ATTACHMENTS } from "../src/core/buffered";
import type { BlobAccess } from "../src/core/types";
import { mimeBuilder } from "../src/mail/email-build";
import { MAX_SEND_ATTACHMENTS } from "../src/mail/submission-rewrite";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const blobs = (entries: Readonly<Record<string, string>> = {}): BlobAccess => ({
  read: (blobId) =>
    Promise.resolve(entries[blobId] ? encoder.encode(entries[blobId]) : null),
  readRange: () => Promise.resolve(null),
  storeMessage: () => Promise.reject(new Error("not used")),
});

/**
 * Counts reads and size lookups; `sized: false` makes every blob unsized (an encoded part) with no
 * bound, `bounds` gives unsized blobs the `sizeBound` an encoded part has.
 */
const counted = (
  entries: Readonly<Record<string, number>>,
  sized = true,
  bounds?: Readonly<Record<string, number>>
) => {
  const counts = { reads: 0, sizes: 0 };
  const access: BlobAccess = {
    read: (blobId) => {
      counts.reads += 1;
      const size = entries[blobId];
      return Promise.resolve(
        size === undefined ? null : new Uint8Array(size).fill(0x61)
      );
    },
    readRange: () => Promise.resolve(null),
    size: (blobId) => {
      counts.sizes += 1;
      // oxlint-disable-next-line unicorn/no-useless-undefined -- undefined means "read it"
      return Promise.resolve(sized ? (entries[blobId] ?? null) : undefined);
    },
    ...(bounds
      ? {
          sizeBound: (blobId: string) => {
            counts.sizes += 1;
            return Promise.resolve(bounds[blobId] ?? null);
          },
        }
      : {}),
    storeMessage: () => Promise.reject(new Error("not used")),
  };
  return { access, counts };
};

/** The raw message a successful build produces. */
const builtRaw = async (email: Record<string, unknown>) => {
  const result = await mimeBuilder.build(email, blobs({ u1: "blob" }));
  return decoder.decode(result.unwrap());
};

/** A draft with a text body plus `email`. */
const withText = (email: Record<string, unknown>) =>
  mimeBuilder.build(
    {
      bodyValues: { text: { value: "body" } },
      textBody: [{ partId: "text" }],
      ...email,
    },
    blobs()
  );

/** The header block of a draft with a text body plus `email`. */
const header = async (email: Record<string, unknown>) => {
  const result = await withText(email);
  const raw = decoder.decode(result.unwrap());
  return raw.slice(0, raw.indexOf("\r\n\r\n") + 2);
};

/** The properties an invalidProperties refusal names, or null. */
const refusedProperties = async (email: Record<string, unknown>) => {
  const result = await withText(email);
  return result.isErr() && result.error.type === "invalidProperties"
    ? result.error.properties
    : null;
};

/** The error of a build expected to fail, or null. */
const refusedWith = async (email: Record<string, unknown>) => {
  const result = await mimeBuilder.build(email, blobs({ u1: "blob" }));
  return result.isErr() ? result.error : null;
};

/** A build of one attachment of `type` whose blob is `message`. */
const attach = (message: string, type = "message/rfc822") =>
  mimeBuilder.build(
    { attachments: [{ blobId: "m1", name: "forwarded.eml", type }] },
    blobs({ m1: message })
  );

/** The message/rfc822 part, from its Content-Type on, of a successful `attach`. */
const attached = async (message: string) => {
  const result = await attach(message);
  const raw = decoder.decode(result.unwrap());
  return raw.slice(raw.indexOf("Content-Type: message/rfc822"));
};

/** The raw message a build produces and the generated size its preflight admitted. */
const planned = async (email: Record<string, unknown>, access: BlobAccess) => {
  let size = 0;
  const result = await mimeBuilder.build(email, access, {
    admit: (generated) => {
      size = generated;
      return null;
    },
  });
  return { raw: decoder.decode(result.unwrap()), size };
};

describe("mimeBuilder", () => {
  it("builds typed and custom headers and preserves a draft Bcc", async () => {
    const result = await mimeBuilder.build(
      {
        bcc: [{ email: "hidden@example.com", name: "Hidden" }],
        bodyValues: { text: { value: "Hello" } },
        from: [{ email: "sender@example.com", name: "Sender" }],
        "header:X-Draft-Source:asText": "compose",
        inReplyTo: ["parent@example.com"],
        messageId: ["draft@example.com"],
        references: ["root@example.com", "parent@example.com"],
        replyTo: [{ email: "reply@example.com", name: null }],
        sentAt: "2026-10-13T10:00:00Z",
        subject: "Draft subject",
        textBody: [{ partId: "text", type: "text/plain" }],
        to: [{ email: "reader@example.com", name: "Reader" }],
      },
      blobs()
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    const raw = decoder.decode(result.value);
    expect(raw).toContain('From: "Sender" <sender@example.com>\r\n');
    expect(raw).toContain('Bcc: "Hidden" <hidden@example.com>\r\n');
    expect(raw).toContain("Message-ID: <draft@example.com>\r\n");
    expect(raw).toContain("In-Reply-To: <parent@example.com>\r\n");
    expect(raw).toContain(
      "References: <root@example.com> <parent@example.com>\r\n"
    );
    expect(raw).toContain("Date: Tue, 13 Oct 2026 10:00:00 +0000\r\n");
    expect(raw).toContain("X-Draft-Source: compose\r\n");
    // The body is the bodyValue exactly: no line break the client did not send.
    expect(raw.endsWith("\r\n\r\nHello")).toBe(true);
  });

  it("builds alternative bodies and a base64 attachment as multipart/mixed", async () => {
    const result = await mimeBuilder.build(
      {
        attachments: [
          {
            blobId: "u1",
            name: "notes.txt",
            type: "text/plain",
          },
        ],
        bodyValues: {
          html: { value: "<p>Hello</p>" },
          text: { value: "Hello" },
        },
        htmlBody: [{ partId: "html", type: "text/html" }],
        messageId: ["multipart@example.com"],
        textBody: [{ partId: "text", type: "text/plain" }],
      },
      blobs({ u1: "attachment bytes" })
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    const raw = decoder.decode(result.value);
    expect(raw).toContain("Content-Type: multipart/mixed;");
    expect(raw).toContain("Content-Type: multipart/alternative;");
    expect(raw).toContain(
      'Content-Disposition: attachment; filename="notes.txt"'
    );
    expect(raw).toContain("YXR0YWNobWVudCBieXRlcw==");
    expect(raw).toContain("<p>Hello</p>");
  });

  it("defaults an htmlBody part to text/html", async () => {
    const result = await mimeBuilder.build(
      {
        bodyValues: { html: { value: "<p>Hello</p>" } },
        htmlBody: [{ partId: "html" }],
        messageId: ["html@example.com"],
      },
      blobs()
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    expect(decoder.decode(result.value)).toContain(
      'Content-Type: text/html; charset="utf-8"'
    );
  });

  it("rejects a non-UTF-8 charset for inline bodyValues", async () => {
    const result = await mimeBuilder.build(
      {
        bodyValues: { text: { value: "encoded as UTF-8" } },
        textBody: [
          { charset: "iso-8859-1", partId: "text", type: "text/plain" },
        ],
      },
      blobs()
    );

    expect(result.isErr()).toBe(true);
    if (result.isOk()) {
      return;
    }
    expect(result.error).toMatchObject({
      properties: ["textBody/0/charset"],
      type: "invalidProperties",
    });
  });

  it("returns invalidProperties for a null bodyValues entry", async () => {
    const result = await mimeBuilder.build(
      {
        bodyValues: { text: null },
        textBody: [{ partId: "text" }],
      },
      blobs()
    );

    expect(result.isErr()).toBe(true);
    if (result.isOk()) {
      return;
    }
    expect(result.error).toMatchObject({
      properties: ["bodyValues"],
      type: "invalidProperties",
    });
  });

  it("uses the From domain for a generated Message-ID", async () => {
    const result = await mimeBuilder.build(
      { from: [{ email: "author@Example.COM", name: null }] },
      blobs()
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    expect(decoder.decode(result.value)).toMatch(
      /Message-ID: <[0-9a-f-]+@example\.com>\r\n/u
    );
  });

  it("serializes an explicit bodyStructure", async () => {
    const result = await mimeBuilder.build(
      {
        bodyStructure: {
          subParts: [
            { partId: "plain", type: "text/plain" },
            { partId: "html", type: "text/html" },
          ],
          type: "multipart/alternative",
        },
        bodyValues: {
          html: { value: "<b>structured</b>" },
          plain: { value: "structured" },
        },
        messageId: ["structured@example.com"],
      },
      blobs()
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    const raw = decoder.decode(result.value);
    expect(raw).toContain("Content-Type: multipart/alternative;");
    expect(raw).toContain("structured\r\n");
    expect(raw).toContain("<b>structured</b>\r\n");
  });

  it("caps bodyStructure nesting at the MIME parser limit", async () => {
    let bodyStructure: Record<string, unknown> = {
      partId: "leaf",
      type: "text/plain",
    };
    for (let depth = 0; depth <= MAX_DEPTH; depth += 1) {
      bodyStructure = {
        subParts: [bodyStructure],
        type: "multipart/mixed",
      };
    }
    const result = await mimeBuilder.build({ bodyStructure }, blobs());

    expect(result.isErr()).toBe(true);
    if (result.isOk()) {
      return;
    }
    expect(result.error).toMatchObject({ type: "invalidProperties" });
    expect(result.error.description).toContain(`${MAX_DEPTH} levels`);
  });

  it("caps bodyStructure parts at the MIME parser limit", async () => {
    const result = await mimeBuilder.build(
      {
        bodyStructure: {
          subParts: Array.from({ length: MAX_PARTS }, (_, index) => ({
            partId: String(index),
            type: "text/plain",
          })),
          type: "multipart/mixed",
        },
      },
      blobs()
    );

    expect(result.isErr()).toBe(true);
    if (result.isOk()) {
      return;
    }
    expect(result.error).toMatchObject({ type: "invalidProperties" });
    expect(result.error.description).toContain(`${MAX_PARTS} MIME parts`);
  });

  it("returns blobNotFound for a missing attachment", async () => {
    const result = await mimeBuilder.build(
      {
        attachments: [{ blobId: "u404", name: "missing.bin" }],
      },
      blobs()
    );

    expect(result.isErr()).toBe(true);
    if (result.isOk()) {
      return;
    }
    expect(result.error).toEqual({
      description: "blob u404 not found",
      notFound: ["u404"],
      type: "blobNotFound",
    });
  });

  it("rejects header injection before reading blobs", async () => {
    let reads = 0;
    const access = blobs({ u1: "secret" });
    const result = await mimeBuilder.build(
      {
        attachments: [{ blobId: "u1" }],
        "header:X-Note": "safe\r\nBcc: injected@example.com",
      },
      {
        ...access,
        read: (blobId) => {
          reads += 1;
          return access.read(blobId);
        },
      }
    );

    expect(result.isErr()).toBe(true);
    if (result.isOk()) {
      return;
    }
    expect(result.error.type).toBe("invalidProperties");
    expect(result.error.properties).toEqual(["header:X-Note"]);
    expect(reads).toBe(0);
  });

  describe("attachment budget", () => {
    it("fits attachments of the advertised maxSizeAttachmentsPerEmail, with text, under the send cap", async () => {
      const half = Math.floor(MAX_SEND_ATTACHMENTS / 2);
      const { access } = counted({
        u1: half,
        u2: MAX_SEND_ATTACHMENTS - half,
      });
      const result = await mimeBuilder.build(
        {
          attachments: ["u1", "u2"].map((blobId) => ({
            blobId,
            name: `${blobId}.bin`,
            type: "application/octet-stream",
          })),
          bodyValues: { text: { value: "x".repeat(32 * 1024) } },
          subject: "Largest attachments a client is told it may send",
          textBody: [{ partId: "text" }],
        },
        access
      );
      expect(result.unwrap().length).toBeLessThanOrEqual(MAX_SEND_SIZE);
    });

    it("refuses attachments over the draft limit with tooLarge before reading any blob", async () => {
      const { access, counts } = counted({ u1: 512 });
      const result = await mimeBuilder.build(
        {
          attachments: [0, 1, 2].map((i) => ({
            blobId: "u1",
            name: `${i}.txt`,
          })),
        },
        access,
        { maxSizeAttachments: 1024 }
      );

      expect(result.isErr()).toBe(true);
      if (result.isOk()) {
        return;
      }
      expect(result.error).toMatchObject({ maxSize: 1024, type: "tooLarge" });
      expect(counts).toEqual({ reads: 0, sizes: 1 });
    });

    it("reads a blob attached many times once", async () => {
      const { access, counts } = counted({ u1: 1024 });
      const result = await mimeBuilder.build(
        {
          attachments: Array.from({ length: 100 }, (_, i) => ({
            blobId: "u1",
            name: `${i}.bin`,
          })),
        },
        access,
        { maxSizeAttachments: 100 * 1024 }
      );

      expect(result.isOk()).toBe(true);
      expect(counts).toEqual({ reads: 1, sizes: 1 });
    });

    it("sizes an unsized blob by reading it once, and stops at the limit", async () => {
      const fits = counted({ p1: 600, p2: 300 }, false);
      const ok = await mimeBuilder.build(
        { attachments: [{ blobId: "p1" }, { blobId: "p2" }] },
        fits.access,
        { maxSizeAttachments: 1000 }
      );
      expect(ok.isOk()).toBe(true);
      expect(fits.counts.reads).toBe(2);

      const over = counted({ p1: 600, p2: 600, p3: 600 }, false);
      const refused = await mimeBuilder.build(
        { attachments: [{ blobId: "p1" }, { blobId: "p2" }, { blobId: "p3" }] },
        over.access,
        { maxSizeAttachments: 1000 }
      );
      expect(refused.isErr()).toBe(true);
      expect(over.counts.reads).toBe(2);
    });

    it("counts a bodyValue once per part that uses it against the generated size", async () => {
      const value = "x".repeat(6_000_000);
      const result = await mimeBuilder.build(
        {
          bodyStructure: {
            subParts: [0, 1, 2].map(() => ({
              partId: "big",
              type: "text/plain",
            })),
            type: "multipart/mixed",
          },
          bodyValues: { big: { value } },
        },
        blobs(),
        { maxSizeAttachments: 1 }
      );

      expect(result.isErr()).toBe(true);
      if (result.isOk()) {
        return;
      }
      expect(result.error).toMatchObject({
        maxSize: MAX_BUFFERED,
        type: "tooLarge",
      });
    });

    it("refuses an encoded part whose bound passes the limit without reading it", async () => {
      // 900 decoded bytes at most, though the part may decode to fewer.
      const { access, counts } = counted({ p1: 600 }, false, { p1: 900 });
      const refused = await mimeBuilder.build(
        { attachments: [{ blobId: "p1" }] },
        access,
        { maxSizeAttachments: 800 }
      );
      expect(refused.isErr() && refused.error).toMatchObject({
        maxSize: 800,
        type: "tooLarge",
      });
      expect(counts.reads).toBe(0);

      const fits = await mimeBuilder.build(
        { attachments: [{ blobId: "p1" }] },
        access,
        { maxSizeAttachments: 900 }
      );
      expect(fits.isOk()).toBe(true);
      expect(counts.reads).toBe(1);
    });

    it("counts every occurrence of a repeated attachment, and its base64, before reading", async () => {
      const third = Math.floor(MAX_DRAFT_ATTACHMENTS / 3);
      const { access, counts } = counted({ u1: third + 1 });
      const refused = await mimeBuilder.build(
        {
          attachments: [0, 1, 2].map((i) => ({ blobId: "u1", name: `${i}` })),
        },
        access
      );
      expect(refused.isErr() && refused.error).toMatchObject({
        maxSize: MAX_DRAFT_ATTACHMENTS,
        type: "tooLarge",
      });
      expect(counts.reads).toBe(0);

      // Within the attachment limit, but its base64 and the text are past MAX_BUFFERED.
      const half = counted({ u1: Math.floor(MAX_DRAFT_ATTACHMENTS / 2) });
      const generated = await mimeBuilder.build(
        {
          attachments: [0, 1].map((i) => ({ blobId: "u1", name: `${i}` })),
          bodyValues: { text: { value: "x".repeat(70_000) } },
          textBody: [{ partId: "text" }],
        },
        half.access
      );
      expect(generated.isErr() && generated.error).toMatchObject({
        maxSize: MAX_BUFFERED,
        type: "tooLarge",
      });
      expect(half.counts.reads).toBe(0);
    });

    it("builds attachments at the advertised draft limit within MAX_BUFFERED, and no more", async () => {
      const { access, counts } = counted({ u1: MAX_DRAFT_ATTACHMENTS });
      const email = {
        attachments: [{ blobId: "u1", name: "large.bin" }],
        bodyValues: { text: { value: "see attached" } },
        from: [{ email: "me@example.com" }],
        subject: "Large",
        textBody: [{ partId: "text" }],
      };
      const built = await mimeBuilder.build(email, access);
      const raw = built.unwrap();
      expect(raw.length).toBeLessThanOrEqual(MAX_BUFFERED);
      // base64 grows the attachment by about 1.37: 76 characters and a CRLF per 57 bytes.
      expect(raw.length).toBeGreaterThan((MAX_DRAFT_ATTACHMENTS * 78) / 57);
      const text = decoder.decode(raw);
      const body = text.slice(
        text.indexOf("\r\n\r\n", text.indexOf("large.bin")) + 4,
        text.lastIndexOf("\r\n--")
      );
      expect(body.split("\r\n").every((line) => line.length <= 76)).toBe(true);
      expect(Buffer.from(body, "base64").length).toBe(MAX_DRAFT_ATTACHMENTS);
      expect(counts.reads).toBe(1);

      const over = counted({ u1: MAX_DRAFT_ATTACHMENTS + 1 });
      const refused = await mimeBuilder.build(email, over.access, {
        maxSizeAttachments: MAX_BUFFERED,
      });
      expect(refused.isErr() && refused.error).toMatchObject({
        maxSize: MAX_DRAFT_ATTACHMENTS,
        type: "tooLarge",
      });
      expect(over.counts.reads).toBe(0);
    });

    it("writes base64 as the platform encodes it, in 76-character lines", async () => {
      for (const length of [0, 1, 2, 3, 56, 57, 58, 114, 1000]) {
        const bytes = Uint8Array.from(
          { length },
          (_, i) => (i * 37 + 11) % 256
        );
        // oxlint-disable-next-line no-await-in-loop -- each length is its own build
        const raw = await mimeBuilder.build(
          { attachments: [{ blobId: "u1", name: "b.bin" }] },
          {
            ...blobs(),
            read: () => Promise.resolve(bytes),
          }
        );
        const text = decoder.decode(raw.unwrap());
        const start = text.indexOf("\r\n\r\n", text.indexOf("b.bin")) + 4;
        const body = text.slice(start, text.indexOf("\r\n--", start));
        const expected =
          Buffer.from(bytes)
            .toString("base64")
            .match(/.{1,76}/gu)
            ?.join("\r\n") ?? "";
        expect(body).toBe(expected);
      }
    });
  });

  describe("bodyValues round trip (RFC 8621 §4.1.4)", () => {
    it("writes each LF as CRLF and adds no trailing line break", async () => {
      const single = await mimeBuilder.build(
        {
          bodyValues: { text: { value: "one\ntwo" } },
          textBody: [{ partId: "text" }],
        },
        blobs()
      );
      expect(
        decoder.decode(single.unwrap()).endsWith("\r\n\r\none\r\ntwo")
      ).toBe(true);
    });

    it("ends a multipart part exactly where its value ends", async () => {
      const raw = await builtRaw({
        bodyValues: {
          html: { value: "<p>x</p>" },
          text: { value: "kept\n" },
        },
        htmlBody: [{ partId: "html" }],
        textBody: [{ partId: "text" }],
      });
      const boundary = /boundary="(?<b>[^"]+)"/u.exec(raw)?.groups?.b ?? "";
      expect(raw).toContain(`\r\n\r\nkept\r\n\r\n--${boundary}\r\n`);
      expect(raw).toContain(`\r\n\r\n<p>x</p>\r\n--${boundary}--\r\n`);
    });
  });

  describe("header:<name> properties (RFC 8621 §4.1.2, §4.6)", () => {
    it("accepts every parsed form, including fields with their own property", async () => {
      const raw = await header({
        "header:Date:asDate": "1969-02-14T12:02:00Z",
        "header:From:asAddresses": [{ email: "a@example.com", name: "A" }],
        "header:List-Post:asURLs": ["mailto:list@example.com"],
        "header:Message-ID:asMessageIds": ["own@example.com"],
        "header:Subject:asText": "Hi",
        "header:To:asGroupedAddresses": [
          { addresses: [{ email: "b@example.com" }], name: "Team" },
          { addresses: [{ email: "c@example.com" }], name: null },
        ],
        "header:X-Raw": " kept as given",
      });
      expect(raw).toContain("Date: Fri, 14 Feb 1969 12:02:00 +0000\r\n");
      expect(raw).toContain('From: "A" <a@example.com>\r\n');
      expect(raw).toContain("List-Post: <mailto:list@example.com>\r\n");
      expect(raw).toContain("Message-ID: <own@example.com>\r\n");
      expect(raw).not.toMatch(/Message-ID: <[0-9a-f-]+@/u);
      expect(raw).toContain("Subject: Hi\r\n");
      expect(raw).toContain('To: "Team": b@example.com;, c@example.com\r\n');
      expect(raw).toContain("X-Raw: kept as given\r\n");
    });

    it("writes one field per :all entry and folds long lists", async () => {
      const raw = await header({
        "header:X-Foo:all": ["cat", "dog"],
        "header:X-Links:asURLs": [
          "http://example.net",
          `http://example.org/${"a".repeat(35)}`,
        ],
      });
      expect(raw).toContain("X-Foo: cat\r\nX-Foo: dog\r\n");
      expect(raw).toContain(
        `X-Links: <http://example.net>,\r\n <http://example.org/${"a".repeat(35)}>\r\n`
      );
    });

    it("keeps a header:Bcc on the draft", async () => {
      expect(
        await header({ "header:Bcc:asAddresses": [{ email: "h@example.com" }] })
      ).toContain("Bcc: h@example.com\r\n");
    });

    it("refuses a list for a single-valued form, a repeated field and a forbidden form", async () => {
      expect(await refusedProperties({ "header:foo": ["a", "b"] })).toEqual([
        "header:foo",
      ]);
      expect(
        await refusedProperties({ "header:Subject": "raw", subject: "typed" })
      ).toEqual(["header:Subject"]);
      expect(
        await refusedProperties({ "header:X-A": "1", "header:x-a:asText": "2" })
      ).toEqual(["header:x-a:asText"]);
      expect(
        await refusedProperties({
          "header:Subject:asAddresses": [{ email: "a@b.c" }],
        })
      ).toEqual(["header:Subject:asAddresses"]);
    });

    it("refuses more than one :all entry for a field RFC 5322 §3.6 allows once", async () => {
      for (const [name, entry] of [
        ["Date:asDate", "2026-10-13T10:00:00Z"],
        ["From:asAddresses", [{ email: "a@example.com" }]],
        ["Sender:asAddresses", [{ email: "a@example.com" }]],
        ["Reply-To:asAddresses", [{ email: "a@example.com" }]],
        ["To:asAddresses", [{ email: "a@example.com" }]],
        ["Cc:asAddresses", [{ email: "a@example.com" }]],
        ["Bcc:asAddresses", [{ email: "a@example.com" }]],
        ["Message-ID:asMessageIds", ["a@example.com"]],
        ["In-Reply-To:asMessageIds", ["a@example.com"]],
        ["References:asMessageIds", ["a@example.com"]],
        ["Subject:asText", "A"],
        ["subject", "A"],
      ] as const) {
        const property = `header:${name}:all`;
        // oxlint-disable-next-line no-await-in-loop -- one refusal per field
        expect(await refusedProperties({ [property]: [entry, entry] })).toEqual(
          [property]
        );
        // oxlint-disable-next-line no-await-in-loop -- one entry is still allowed
        const one = await withText({ [property]: [entry] });
        expect(one.isOk()).toBe(true);
      }
      expect(
        await refusedWith({
          bodyStructure: { "header:Subject:all": ["A", "B"], partId: "text" },
          bodyValues: { text: { value: "x" } },
        })
      ).toMatchObject({
        properties: ["bodyStructure/header:Subject:all"],
        type: "invalidProperties",
      });
      // Other fields keep one field per entry.
      const comments = await header({ "header:Comments:all": ["a", "b"] });
      expect(comments).toContain("Comments: a\r\nComments: b\r\n");
    });

    it("refuses a Raw value with a whitespace-only folded line or a control character", async () => {
      for (const value of [
        "a\r\n \r\n b",
        "\r\n\t\r\n\tX-Evil: y",
        "a\r\n ",
        "a\u0000b",
        "a\u001Bb",
        "a\u007Fb",
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one refusal per value
        expect(await refusedProperties({ "header:X-Raw": value })).toEqual([
          "header:X-Raw",
        ]);
      }
      const folded = await header({ "header:X-Raw": "a\r\n\tb c" });
      expect(folded).toContain("X-Raw: a\r\n\tb c\r\n");
    });

    it("refuses Content-* on the Email and fields the platform owns", async () => {
      expect(await refusedProperties({ "header:Content-foo": "bar" })).toEqual([
        "header:Content-foo",
      ]);
      for (const name of [
        "Received",
        "Authentication-Results",
        "DKIM-Signature",
        "ARC-Seal",
        "MIME-Version",
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one refusal per field
        expect(await refusedProperties({ [`header:${name}`]: "x" })).toEqual([
          `header:${name}`,
        ]);
      }
      const allowed = await withText({ "header:X-Content-foo": "bar" });
      expect(allowed.isOk()).toBe(true);
    });

    it("writes root bodyStructure fields into the message header and part fields into the part", async () => {
      const raw = await builtRaw({
        bodyStructure: {
          "header:From": "Foo <test@example.org>",
          "header:Subject": "root subject",
          subParts: [
            { "header:X-Part": "inner", partId: "text" },
            { partId: "html", type: "text/html" },
          ],
          type: "multipart/alternative",
        },
        bodyValues: {
          html: { value: "<p>x</p>" },
          text: { value: "x" },
        },
      });
      const head = raw.slice(0, raw.indexOf("\r\n\r\n"));
      expect(head).toContain("From: Foo <test@example.org>");
      expect(head).toContain("Subject: root subject");
      expect(head).not.toContain("X-Part");
      expect(raw).toContain("X-Part: inner\r\n");
    });

    it("refuses a root bodyStructure field the Email already sets", async () => {
      const result = await mimeBuilder.build(
        {
          bodyStructure: { "header:foo": "bar", partId: "text" },
          bodyValues: { text: { value: "ok" } },
          "header:foo": "bar",
        },
        blobs()
      );
      expect(result.isErr() && result.error.properties).toEqual([
        "bodyStructure/header:foo",
      ]);
    });
  });

  describe("create constraints (RFC 8621 §4.6)", () => {
    const text = { bodyValues: { text: { value: "x" } } };

    it.each([
      [
        "Content-Transfer-Encoding on a part",
        {
          ...text,
          bodyStructure: {
            "header:Content-Transfer-Encoding": "7BIT",
            partId: "text",
          },
        },
        ["bodyStructure/header:Content-Transfer-Encoding"],
      ],
      [
        "a truncated or mis-encoded bodyValue",
        {
          bodyStructure: { partId: "text" },
          bodyValues: {
            text: { isEncodingProblem: true, isTruncated: true, value: "x" },
          },
        },
        ["bodyValues/text/isEncodingProblem", "bodyValues/text/isTruncated"],
      ],
      ["headers on the Email", { headers: [] }, ["headers"]],
      [
        "headers on a part",
        { ...text, bodyStructure: { headers: [], partId: "text" } },
        ["bodyStructure/headers"],
      ],
      [
        "Content-* on the Email",
        { "header:Content-foo": "bar" },
        ["header:Content-foo"],
      ],
      [
        "bodyStructure with the shorthand properties",
        {
          ...text,
          attachments: [{ blobId: "u1" }],
          bodyStructure: { partId: "text" },
          htmlBody: [{ partId: "text", type: "text/html" }],
          textBody: [{ partId: "text" }],
        },
        ["textBody", "htmlBody", "attachments"],
      ],
      [
        "size with partId",
        { ...text, bodyStructure: { partId: "text", size: 2 } },
        ["bodyStructure/size"],
      ],
      [
        "two htmlBody parts",
        {
          ...text,
          htmlBody: [
            { partId: "text", type: "text/html" },
            { partId: "text", type: "text/html" },
          ],
        },
        ["htmlBody"],
      ],
      [
        "two textBody parts",
        { ...text, textBody: [{ partId: "text" }, { partId: "text" }] },
        ["textBody"],
      ],
      [
        "a textBody part of another type",
        { ...text, textBody: [{ partId: "text", type: "text/html" }] },
        ["textBody"],
      ],
      [
        "partId and blobId together",
        { ...text, bodyStructure: { blobId: "u1", partId: "text" } },
        ["bodyStructure/partId", "bodyStructure/blobId"],
      ],
      [
        "a partId missing from bodyValues",
        { bodyStructure: { partId: "absent" } },
        ["bodyStructure/partId"],
      ],
    ])("refuses %s", async (_name, email, properties) => {
      expect(await refusedWith(email)).toMatchObject({
        properties,
        type: "invalidProperties",
      });
    });

    it("accepts false or null bodyValue flags and an attachment from a bodyValue", async () => {
      expect(
        await refusedWith({
          attachments: [{ partId: "data", type: "application/json" }],
          bodyValues: {
            data: { value: "{}" },
            text: { isEncodingProblem: false, isTruncated: null, value: "x" },
          },
          textBody: [{ partId: "text" }],
        })
      ).toBeNull();
    });

    it("lists every missing blob in notFound", async () => {
      expect(
        await refusedWith({
          attachments: [
            { blobId: "u404" },
            { blobId: "u1" },
            { blobId: "u405" },
          ],
        })
      ).toMatchObject({ notFound: ["u404", "u405"], type: "blobNotFound" });
    });
  });

  describe("a message/rfc822 attachment", () => {
    it("is written as 7bit when every byte is ASCII", async () => {
      const part = await attached("Subject: hi\r\n\r\nbody\r\n");
      expect(part).toContain(
        'Content-Type: message/rfc822; name="forwarded.eml"\r\nContent-Transfer-Encoding: 7bit\r\n'
      );
      expect(part).toContain("\r\n\r\nSubject: hi\r\n\r\nbody\r\n");
    });

    it("is written as 8bit when a byte is not ASCII", async () => {
      const part = await attached("Subject: café\r\n\r\nbody\r\n");
      expect(part).toContain("Content-Transfer-Encoding: 8bit\r\n");
      expect(part).toContain("Subject: café\r\n");
    });

    it("has its bare LF line breaks written as CRLF", async () => {
      const part = await attached("Subject: hi\n\nline one\r\nline two\n");
      expect(part).toContain(
        "\r\n\r\nSubject: hi\r\n\r\nline one\r\nline two\r\n"
      );
    });

    it("writes an LF at its first byte as CRLF", async () => {
      const part = await attached("\nSubject: hi\r\n");
      expect(part).toContain("\r\n\r\n\r\nSubject: hi\r\n");
      expect(part).not.toMatch(/[^\r]\n/u);
    });

    it("takes the type case-insensitively", async () => {
      const result = await attach("Subject: hi\n", "Message/RFC822");
      const raw = decoder.decode(result.unwrap());
      expect(raw).toContain(
        "Content-Type: message/rfc822;" +
          ' name="forwarded.eml"\r\nContent-Transfer-Encoding: 7bit\r\n'
      );
      expect(raw).toContain("Subject: hi\r\n");
    });

    it.each([
      { found: "a NUL byte", message: "Subject: hi\r\n\r\na\0b\r\n" },
      { found: "a bare CR", message: "Subject: hi\r\n\r\na\rb\r\n" },
      { found: "a bare CR", message: "Subject: hi\r\n\r\nend\r" },
      {
        found: "a line over 998 octets",
        message: `Subject: hi\r\n\r\n${"x".repeat(999)}\r\n`,
      },
      {
        found: "a line over 998 octets",
        message: `Subject: hi\r\n\r\n${"x".repeat(999)}`,
      },
    ])(
      "is refused when it has $found: $message.length octets",
      async ({ found, message }) => {
        const result = await attach(message);
        expect(result.isErr() && result.error).toMatchObject({
          description: expect.stringContaining(found),
          properties: ["attachments/0"],
          type: "invalidProperties",
        });
      }
    );

    it("from a bodyValue is written unencoded, generating the size planned for it", async () => {
      const { raw, size } = await planned(
        {
          attachments: [{ partId: "fwd", type: "message/rfc822" }],
          bodyValues: { fwd: { value: "Subject: café\n\nbody\n" } },
        },
        blobs()
      );
      const body = "Subject: café\r\n\r\nbody\r\n";
      expect(raw).toContain(
        `Content-Transfer-Encoding: 8bit\r\nContent-Disposition: attachment\r\n\r\n${body}`
      );
      expect(size).toBe(encoder.encode(body).length);
    });

    it("counts toward the generated size as twice its blob, against base64 for other types", async () => {
      const { access } = counted({ m1: 900 });
      const message = await planned(
        { attachments: [{ blobId: "m1", type: "message/rfc822" }] },
        access
      );
      expect(message.size).toBe(1800);
      const other = await planned(
        { attachments: [{ blobId: "m1", type: "application/octet-stream" }] },
        access
      );
      // 1,200 base64 characters in 76-character lines joined by CRLF.
      expect(other.size).toBe(1230);
    });

    it("is refused unread when twice its size passes MAX_BUFFERED, though its base64 would not", async () => {
      const { access, counts } = counted({ m1: 9 * 1024 * 1024 });
      const result = await mimeBuilder.build(
        { attachments: [{ blobId: "m1", type: "message/rfc822" }] },
        access
      );
      expect(result.isErr() && result.error).toMatchObject({
        maxSize: MAX_BUFFERED,
        type: "tooLarge",
      });
      expect(counts.reads).toBe(0);
    });

    it("accepts a line of exactly 998 octets", async () => {
      const result = await attach(`Subject: hi\r\n\r\n${"x".repeat(998)}\r\n`);
      expect(result.isOk()).toBe(true);
    });

    it("leaves other blob parts base64", async () => {
      const result = await attach("Subject: hi\r\n", "message/global");
      const raw = decoder.decode(result.unwrap());
      expect(raw).toContain(
        'Content-Type: message/global; name="forwarded.eml"\r\nContent-Transfer-Encoding: base64\r\n'
      );
    });
  });
});

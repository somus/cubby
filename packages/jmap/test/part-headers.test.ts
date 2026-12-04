import {
  allPartHeaders,
  classifyParts,
  partHeaders,
  scanMessage,
} from "@cubby/mime";
import type { BodyPart } from "@cubby/model";
import { describe, expect, it } from "vitest";

import {
  MESSAGE_HEADERS,
  meterHeaders,
  PART_HEADER,
} from "../../mime/src/headers";
import type { HeaderMeter } from "../../mime/src/headers";
import { corpus } from "../../mime/test/fixtures/corpus";
import { renderEmail } from "../src/mail/email-render";
import type { EmailSource } from "../src/mail/email-render";
import { headerList, headerPropertyValue } from "../src/mail/header-forms";

const OPTIONS = {
  bodyProperties: [
    "partId",
    "headers",
    "header:Content-Type:asText",
    "header:X-Tag:all",
  ],
  fetchAllBodyValues: false,
  fetchHTMLBodyValues: false,
  fetchTextBodyValues: false,
  maxBodyValueBytes: 0,
};

const sourceOf = (raw: Uint8Array): EmailSource => {
  const scan = scanMessage(raw);
  return {
    bodyStructure: scan.root,
    hasAttachment: false,
    headerBlock: scan.fields.map((field) => field.raw).join(""),
    metadata: {},
    partBlobId: () => null,
    partHeaders: () => Promise.resolve(allPartHeaders(raw)),
    preview: "",
    readPart: () => Promise.resolve(null),
    typed: {
      bcc: [],
      cc: [],
      from: [],
      replyTo: [],
      sentAt: null,
      subject: null,
      to: [],
    },
  };
};

/** The renderer's original per-leaf lookup, including containers' empty headers. */
const referenceParts = (raw: Uint8Array, root: BodyPart) => {
  const byId = new Map<string, Record<string, unknown>>();
  const render = (part: BodyPart): Record<string, unknown> => {
    const fields =
      part.partId === null ? [] : (partHeaders(raw, part.partId) ?? []);
    const out = {
      "header:Content-Type:asText": headerPropertyValue(fields, {
        all: false,
        form: "Text",
        name: "Content-Type",
      }),
      "header:X-Tag:all": headerPropertyValue(fields, {
        all: true,
        form: "Raw",
        name: "X-Tag",
      }),
      headers: headerList(fields),
      partId: part.partId,
    };
    if (part.partId !== null) {
      byId.set(part.partId, out);
    }
    return { ...out, subParts: part.subParts?.map(render) ?? null };
  };
  const bodyStructure = render(root);
  const bodies = classifyParts(root);
  return {
    attachments: bodies.attachments.map((id) => byId.get(id)),
    bodyStructure,
    htmlBody: bodies.htmlBody.map((id) => byId.get(id)),
    textBody: bodies.textBody.map((id) => byId.get(id)),
  };
};

const multipart = (count: number, header: string): Uint8Array =>
  new TextEncoder().encode(
    `Content-Type: multipart/mixed; boundary=b\r\n\r\n${`--b\r\n${header}\r\nbody\r\n`.repeat(
      count
    )}--b--\r\n`
  );

const BUDGET_CASES = [
  {
    name: "part field budget",
    raw: multipart(2, "X-Tag: value\r\n".repeat(PART_HEADER.fields + 1)),
  },
  {
    name: "part byte budget",
    raw: multipart(2, `X-Tag: ${"é".repeat(PART_HEADER.bytes)}\r\n`),
  },
  {
    name: "message field budget",
    raw: multipart(
      Math.ceil(MESSAGE_HEADERS.fields / PART_HEADER.fields) + 1,
      "X-Tag: value\r\n".repeat(PART_HEADER.fields)
    ),
  },
  {
    name: "message byte budget",
    raw: multipart(
      MESSAGE_HEADERS.bytes / PART_HEADER.bytes + 1,
      `X-Tag: ${"x".repeat(PART_HEADER.bytes)}\r\n`
    ),
  },
];

describe("rendered part headers", () => {
  it.each([...corpus(), ...BUDGET_CASES])(
    "matches the per-part renderer for $name",
    async ({ raw }) => {
      const source = sourceOf(raw);
      const expected = referenceParts(raw, source.bodyStructure);
      expect(await renderEmail(source, Object.keys(expected), OPTIONS)).toEqual(
        expected
      );
    }
  );

  it.each([1, 10, 100])("scans once for %i leaves", async (count) => {
    const raw = multipart(count, "Content-Type: text/plain\r\nX-Tag: a\r\n");
    const source = sourceOf(raw);
    const once: HeaderMeter = { read: 0, scanned: 0 };
    meterHeaders(once);
    try {
      partHeaders(raw, "1");
    } finally {
      meterHeaders(null);
    }
    const actual: HeaderMeter = { read: 0, scanned: 0 };
    let reads = 0;
    // Isolate collection from the renderer's separate stored-header parsing.
    source.partHeaders = () => {
      reads += 1;
      meterHeaders(actual);
      try {
        return Promise.resolve(allPartHeaders(raw));
      } finally {
        meterHeaders(null);
      }
    };
    await renderEmail(source, ["bodyStructure"], OPTIONS);
    expect(reads).toBe(1);
    expect(once.scanned).toBeGreaterThan(0);
    expect(actual).toEqual(once);
  });

  it("returns empty part headers when the raw message is missing", async () => {
    const source = sourceOf(multipart(2, "X-Tag: value\r\n"));
    source.partHeaders = () => Promise.resolve(new Map());
    const output = await renderEmail(source, ["textBody"], OPTIONS);
    expect(output.textBody).toEqual(
      ["1", "2"].map((partId) => ({
        "header:Content-Type:asText": null,
        "header:X-Tag:all": [],
        headers: [],
        partId,
      }))
    );
  });
});

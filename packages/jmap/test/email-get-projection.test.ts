import { describe, expect, it, vi } from "vitest";

import { RESPONSE_BUDGET } from "../src/core/budget";
import {
  DEFAULT_BODY_PROPERTIES,
  DEFAULT_EMAIL_PROPERTIES,
} from "../src/mail/email-render";
import { account, call, config, ok, request } from "./harness";
import type { Account } from "./harness";

// Far larger than any other input of an Email, so loading the header block or the body structure
// where it is not needed stands out in the bytes read.
const PAD = 8192;
// What a request reads beyond the value it answers: ids, state and the JSON around a value.
const SLACK = 1024;
// Keywords of more bytes than SLACK, so reading them where they are not asked stands out too.
const KEYWORDS = [
  "$seen",
  ...Array.from({ length: 32 }, (_, i) => `pad${i}-${"k".repeat(64)}`),
];

const RAW = [
  "From: Ann <ann@example.com>",
  "To: Bob <bob@example.com>",
  "Cc: Team: carol@example.com;",
  "Bcc: dan@example.com",
  "Reply-To: replies@example.com",
  "Sender: list@example.com",
  "Subject: Café",
  "Date: Thu, 01 Oct 2026 09:30:00 +0200",
  "Message-ID: <message@example.com>",
  "In-Reply-To: <parent@example.com>",
  "References: <root@example.com> <parent@example.com>",
  "List-Unsubscribe: <https://example.com/unsubscribe>",
  "X-Custom: one",
  "X-Custom: two",
  `X-Pad: ${"h".repeat(PAD)}`,
  'Content-Type: multipart/mixed; boundary="outer"',
  "",
  "--outer",
  'Content-Type: multipart/alternative; boundary="inner"',
  "",
  "--inner",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Language: en",
  "",
  "Hello, café.",
  "--inner",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<p>Hello, café.</p>",
  "--inner--",
  "--outer",
  'Content-Type: application/pdf; name="plan.pdf"',
  'Content-Disposition: attachment; filename="plan.pdf"',
  "Content-ID: <plan@example.com>",
  `Content-Location: ${"p".repeat(PAD)}.pdf`,
  "Content-Transfer-Encoding: base64",
  "",
  "JVBERi0xLjQK",
  "--outer--",
  "",
].join("\r\n");

const HEADER_FORMS = [
  "header:X-Custom",
  "header:X-Custom:asText:all",
  "header:From:asAddresses",
  "header:Cc:asGroupedAddresses",
  "header:Date:asDate",
  "header:Message-ID:asMessageIds",
  "header:List-Unsubscribe:asURLs",
  "header:X-Missing:all",
];
const BODY_PROPERTIES = [
  ...DEFAULT_BODY_PROPERTIES,
  "subParts",
  "headers",
  "header:Content-Type:asText",
];
const ALL_PROPERTIES = [
  ...DEFAULT_EMAIL_PROPERTIES,
  "headers",
  "bodyStructure",
  ...HEADER_FORMS,
];

// The property whose value another is read from: a header form from the header block, a body
// part list from the body structure.
const SOURCE: Record<string, string> = {
  attachments: "bodyStructure",
  htmlBody: "bodyStructure",
  inReplyTo: "headers",
  messageId: "headers",
  references: "headers",
  sender: "headers",
  textBody: "bodyStructure",
  ...Object.fromEntries(HEADER_FORMS.map((property) => [property, "headers"])),
};

interface Work {
  /** Message bytes read from blobs. */
  blobBytes: number;
  /** String bytes of the rows SQL handed back. */
  sqlBytes: number;
  statements: number;
}

/** What `fn` costs: SQL statements, the string bytes they return, and blob bytes read. */
const measure = async <T>(
  a: Account,
  fn: () => Promise<T>
): Promise<[T, Work]> => {
  const work: Work = { blobBytes: 0, sqlBytes: 0, statements: 0 };
  const tally = (row: object) => {
    for (const value of Object.values(row)) {
      if (typeof value === "string") {
        work.sqlBytes += Buffer.byteLength(value);
      }
    }
  };
  const counted = function* counted<R>(rows: Iterable<R>): Iterable<R> {
    for (const row of rows) {
      tally(row as object);
      yield row;
    }
  };
  const { db, blobs } = a;
  const { exec, iterate, iterateRaw } = db;
  const { opened, read, readRange } = blobs;
  db.exec = <R>(...args: Parameters<typeof exec>): R[] => {
    work.statements += 1;
    const rows = exec<R>(...args);
    for (const row of rows) {
      tally(row as object);
    }
    return rows;
  };
  db.iterate = <R>(...args: Parameters<typeof iterate>): Iterable<R> => {
    work.statements += 1;
    return counted(iterate<R>(...args));
  };
  db.iterateRaw = <R extends Parameters<typeof iterate>[1][]>(
    ...args: Parameters<typeof iterateRaw>
  ): Iterable<R> => {
    work.statements += 1;
    return counted(iterateRaw<R>(...args));
  };
  blobs.read = async (blobId) => {
    const bytes = await read(blobId);
    work.blobBytes += bytes?.length ?? 0;
    return bytes;
  };
  blobs.readRange = async (hash, offset, length) => {
    const bytes = await readRange(hash, offset, length);
    work.blobBytes += bytes?.length ?? 0;
    return bytes;
  };
  try {
    const value = await fn();
    work.blobBytes += blobs.opened - opened;
    return [value, work];
  } finally {
    Object.assign(db, { exec, iterate, iterateRaw });
    Object.assign(blobs, { read, readRange });
  }
};

/** The UTF-8 bytes of a value as JSON. */
const jsonBytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value) ?? "");

const pick = (value: Record<string, unknown>, properties: string[]) =>
  Object.fromEntries(properties.map((p) => [p, value[p]]));

describe("Email/get projection", () => {
  it.each(ALL_PROPERTIES)(
    "reads only what %s is answered from",
    async (property) => {
      const a = account();
      const id = await a.deliverRaw(RAW, undefined, KEYWORDS);
      const full = await ok(a, "Email/get", {
        ids: [id],
        properties: ALL_PROPERTIES,
      });
      const email = (full.list as Record<string, unknown>[])[0] ?? {};
      const get = (properties: string[]) => () =>
        ok(a, "Email/get", { ids: [id], properties });
      const [, idOnly] = await measure(a, get(["id"]));
      const [result, work] = await measure(a, get([property]));
      expect(result.list).toEqual([pick(email, ["id", property])]);
      // An id alone reads no padded input.
      expect(idOnly.sqlBytes).toBeLessThan(SLACK);
      expect(work.sqlBytes - idOnly.sqlBytes).toBeLessThanOrEqual(
        jsonBytes(email[SOURCE[property] ?? property]) + SLACK
      );
      expect(work.blobBytes).toBe(0);
      // Keywords and Mailboxes are their own reads, made only for their property.
      if (property === "keywords" || property === "mailboxIds") {
        expect(work.statements).toBeGreaterThan(idOnly.statements);
      } else {
        expect(work.statements).toBe(idOnly.statements);
      }
      a.db.close();
    }
  );

  it.each(BODY_PROPERTIES)(
    "maps BodyPart %s for structures and flat lists",
    async (property) => {
      const a = account();
      const id = await a.deliverRaw(RAW);
      const properties = [
        "bodyStructure",
        "textBody",
        "htmlBody",
        "attachments",
      ];
      const full = await ok(a, "Email/get", {
        bodyProperties: BODY_PROPERTIES,
        ids: [id],
        properties,
      });
      const [, structure] = await measure(a, () =>
        ok(a, "Email/get", { ids: [id], properties: ["bodyStructure"] })
      );
      const [result, work] = await measure(a, () =>
        ok(a, "Email/get", {
          bodyProperties: [property],
          ids: [id],
          properties,
        })
      );
      const projectPart = (
        part: Record<string, unknown>
      ): Record<string, unknown> => ({
        ...pick(part, [property]),
        subParts: part.subParts
          ? (part.subParts as Record<string, unknown>[]).map(projectPart)
          : null,
      });
      const original = (full.list as Record<string, unknown>[])[0] as Record<
        string,
        unknown
      >;
      expect(result.list).toEqual([
        {
          attachments: (original.attachments as Record<string, unknown>[]).map(
            (part) => pick(part, [property])
          ),
          bodyStructure: projectPart(
            original.bodyStructure as Record<string, unknown>
          ),
          htmlBody: (original.htmlBody as Record<string, unknown>[]).map(
            (part) => pick(part, [property])
          ),
          id,
          textBody: (original.textBody as Record<string, unknown>[]).map(
            (part) => pick(part, [property])
          ),
        },
      ]);
      // The part lists come from the body structure alone, whichever BodyPart property is asked.
      expect(work.sqlBytes).toBeLessThanOrEqual(structure.sqlBytes + SLACK);
      a.db.close();
    }
  );

  it("parses a requested address column once even when the property repeats", async () => {
    const a = account();
    const id = await a.deliverRaw(RAW);
    const [row] = a.db.exec<{ fromJson: string }>(
      "SELECT fromJson FROM emails WHERE id = ?",
      Number(id)
    );
    const parse = vi.spyOn(JSON, "parse");
    try {
      const result = await ok(a, "Email/get", {
        ids: [id],
        properties: ["from", "from"],
      });
      expect(result.list).toEqual([
        { from: [{ email: "ann@example.com", name: "Ann" }], id },
      ]);
      expect(
        parse.mock.calls.filter(([json]) => json === row?.fromJson)
      ).toHaveLength(1);
    } finally {
      parse.mockRestore();
      a.db.close();
    }
  });

  it.each(["fetchAllBodyValues", "fetchTextBodyValues", "fetchHTMLBodyValues"])(
    "loads MIME for %s only when bodyValues is requested",
    async (flag) => {
      const a = account();
      const id = await a.deliverRaw(RAW);
      const [, structure] = await measure(a, () =>
        ok(a, "Email/get", { ids: [id], properties: ["bodyStructure"] })
      );
      const [result, work] = await measure(a, () =>
        ok(a, "Email/get", {
          [flag]: true,
          bodyProperties: [],
          ids: [id],
          properties: ["bodyValues"],
        })
      );
      // Body values read the MIME through the body structure, and not the header block.
      expect(work.blobBytes).toBeGreaterThan(0);
      expect(work.sqlBytes).toBeLessThanOrEqual(structure.sqlBytes + SLACK);
      const values = ((result.list as Record<string, unknown>[])[0]
        ?.bodyValues ?? {}) as Record<string, unknown>;
      const expected: Record<string, string[]> = {
        fetchAllBodyValues: ["1.1", "1.2"],
        fetchHTMLBodyValues: ["1.2"],
        fetchTextBodyValues: ["1.1"],
      };
      expect(Object.keys(values)).toEqual(expected[flag]);
      const [metadata, metadataWork] = await measure(a, () =>
        ok(a, "Email/get", {
          [flag]: true,
          bodyProperties: ["headers"],
          ids: [id],
          properties: [],
        })
      );
      expect(metadata.list).toEqual([{ id }]);
      // Without bodyValues the flags read no MIME and no padded column.
      expect(metadataWork.blobBytes).toBe(0);
      expect(metadataWork.sqlBytes).toBeLessThan(SLACK);
      a.db.close();
    }
  );

  it("materializes no MIME or address bytes for 500 metadata-only ids and preserves id resolution", async () => {
    const a = account();
    const ids = Array.from({ length: 500 }, () =>
      a.deliver({ headerBlock: `X-Pad: ${"x".repeat(4096)}\r\n` })
    );
    let unusedBytes = 0;
    const { exec } = a.db;
    a.db.exec = <T>(...args: Parameters<typeof exec>): T[] => {
      const [sql] = args;
      const rows = exec<T>(...args);
      if (sql.includes("JOIN emails e ON e.id = j.value")) {
        for (const row of rows as Record<string, unknown>[]) {
          for (const [column, value] of Object.entries(row)) {
            if (column === "headerBlock" || column.endsWith("Json")) {
              unusedBytes += Buffer.byteLength(String(value));
            }
          }
        }
      }
      return rows;
    };
    const result = await ok(a, "Email/get", {
      ids: ids.toReversed(),
      properties: ["id", "keywords", "preview"],
    });
    expect(unusedBytes).toBe(0);
    expect((result.list as { id: string }[]).map((email) => email.id)).toEqual(
      ids.toReversed()
    );
    const response = await request(
      a,
      [
        [
          "Email/get",
          {
            accountId: a.id,
            ids: [ids[2], "#same", "9999", "#missing", "bad", ids[0], ids[2]],
            properties: [],
          },
          "get",
        ],
      ],
      { createdIds: { missing: "9999", same: ids[2] as string } }
    );
    expect(response.methodResponses[0]?.[1]).toMatchObject({
      list: [{ id: ids[2] }, { id: ids[0] }],
      notFound: ["9999", "#missing", "bad"],
    });
    a.db.close();
  });

  it("still enforces the response budget for requested headers and exact UTF-8 boundaries", async () => {
    const a = account();
    const id = a.deliver({ headerBlock: 'X-Pad: é"\\\r\n' });
    const calls: [string, Record<string, unknown>, string][] = [
      [
        "Email/get",
        { accountId: a.id, ids: [id], properties: ["headers"] },
        "get",
      ],
    ];
    const response = await request(a, calls);
    const bytes = Buffer.byteLength(JSON.stringify(response.methodResponses));
    const exact = await request(a, calls, {
      config: config({ responseBudget: bytes }),
    });
    const short = await request(a, calls, {
      config: config({ responseBudget: bytes - 1 }),
    });
    expect(exact.methodResponses).toEqual(response.methodResponses);
    expect(short.methodResponses[0]).toMatchObject([
      "error",
      { type: "requestTooLarge" },
      "get",
    ]);
    const large = a.deliver({
      headerBlock: `X-Pad: ${"x".repeat(RESPONSE_BUDGET / 2)}\r\n`,
    });
    const another = a.deliver({
      headerBlock: `X-Pad: ${"x".repeat(RESPONSE_BUDGET / 2)}\r\n`,
    });
    expect(
      await call(a, "Email/get", {
        ids: [large, another],
        properties: ["headers"],
      })
    ).toMatchObject(["error", { type: "requestTooLarge" }]);
    a.db.close();
  });
});

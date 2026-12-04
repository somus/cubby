import { gzipSync } from "node:zlib";

import { describe, expect, test } from "vitest";

import {
  callError,
  listedMailboxes,
  notCreated,
  notCreatedAfter,
  responses,
  unescapeWire,
  wireInvocations,
} from "../../src/meli/wire";

/** Bytes as isahc logs them: printable ASCII as is, quotes and backslashes escaped, the rest hex. */
const escape = (bytes: Uint8Array) =>
  [...bytes]
    .map((byte) =>
      byte < 0x20 || byte > 0x7e
        ? `\\x${byte.toString(16).padStart(2, "0")}`
        : String.fromCodePoint(byte).replace(/["\\]/u, (char) => `\\${char}`)
    )
    .join("");

const line = (direction: ">>" | "<<", data: string) =>
  `Wed, 14 Oct 2026 14:00 [TRACE]: isahc::wire: ${direction} ${data}`;

/** A request as meli's log has it: the JSON body on one line. */
const request = (body: unknown) =>
  line(">>", escape(Buffer.from(JSON.stringify(body), "utf-8")));

/** One chunk of a chunked body, escaped. */
const chunk = (part: Uint8Array) =>
  `${part.length.toString(16)}\\r\\n${escape(part)}\\r\\n`;

/** A response as meli's log has it: status, headers and a gzip body in two chunks, a line each. */
const response = (body: unknown) => {
  const gzip = gzipSync(JSON.stringify(body));
  const half = Math.floor(gzip.length / 2);
  return [
    line("<<", String.raw`HTTP/1.1 200 OK\r\n`),
    line("<<", String.raw`Content-Encoding: gzip\r\n`),
    line("<<", String.raw`Transfer-Encoding: chunked\r\n`),
    line("<<", String.raw`\r\n`),
    line("<<", chunk(gzip.subarray(0, half))),
    line("<<", chunk(gzip.subarray(half))),
    line("<<", String.raw`0\r\n\r\n`),
  ].join("\n");
};

const LOG = [
  "Wed, 14 Oct 2026 14:00 [DEBUG]: unrelated line",
  request({
    methodCalls: [
      [
        "EmailSubmission/set",
        { create: { k1: { emailId: "6", undoStatus: "final" } } },
        "m90",
      ],
    ],
  }),
  response({
    methodResponses: [
      [
        "EmailSubmission/set",
        {
          notCreated: {
            k1: {
              description: '✖ Unrecognized key: "undoStatus"',
              properties: ["undoStatus"],
              type: "invalidProperties",
            },
          },
        },
        "m90",
      ],
    ],
  }),
  request({
    methodCalls: [
      ["Mailbox/set", { create: { Later: {} }, ifInState: "1.7" }, "m108"],
    ],
  }),
  response({
    methodResponses: [
      ["error", { type: "stateMismatch" }, "m108"],
      [
        "Email/get",
        {
          list: [
            { mailboxIds: { "1": true, "7": true }, subject: "Grüße" },
            { mailboxIds: { "4": true }, subject: "Other" },
          ],
        },
        "m109",
      ],
    ],
  }),
  response({
    methodResponses: [
      [
        "Email/import",
        {
          notCreated: {
            k2: { existingId: "6", type: "alreadyExists" },
          },
        },
        "m110",
      ],
    ],
  }),
  // A read cut short: the status line and part of an uncompressed body.
  line(
    "<<",
    String.raw`HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{\"methodRes`
  ),
].join("\n");

describe("meli's wire log", () => {
  test("unescapes quotes, backslashes, line breaks and UTF-8 bytes", () => {
    expect(unescapeWire(String.raw`{\"a\":\"\\\"\xc3\xbc\"}\r\n`)).toBe(
      '{"a":"\\"ü"}\r\n'
    );
  });

  test("reads the calls sent and the gzip responses received, skipping partial ones", () => {
    const { received, sent } = wireInvocations(LOG);
    expect(sent.map(([name, , id]) => `${name} ${id}`)).toEqual([
      "EmailSubmission/set m90",
      "Mailbox/set m108",
    ]);
    expect(received.map(([name, , id]) => `${name} ${id}`)).toEqual([
      "EmailSubmission/set m90",
      "error m108",
      "Email/get m109",
      "Email/import m110",
    ]);
  });

  test("names each refused create, the error answering a call, and where an Email was listed", () => {
    expect(notCreated(LOG, "EmailSubmission/set")).toEqual([
      "invalidProperties [undoStatus]",
    ]);
    expect(notCreated(LOG, "Email/import")).toEqual(["alreadyExists"]);
    expect(notCreatedAfter(LOG, "EmailSubmission/set", "Email/import")).toEqual(
      ["alreadyExists"]
    );
    expect(notCreatedAfter(LOG, "Email/import", "Email/get")).toBeUndefined();
    expect(responses(LOG, "Email/get")).toBe(1);
    expect(callError(LOG, "Mailbox/set", "Later")).toBe("stateMismatch");
    expect(callError(LOG, "Mailbox/set", "Other")).toBeUndefined();
    expect(listedMailboxes(LOG, "Grüße")).toEqual([["1", "7"]]);
  });
});

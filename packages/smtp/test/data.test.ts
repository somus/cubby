import { describe, expect, it } from "vitest";

import { LIMITS } from "../src/index";
import type { ParseEvent } from "../src/index";
import { bytes, decode, run } from "./helpers";

const DATA = "DATA\r\n";

/** The stored text and the end event of one DATA, with what followed it. */
const message = (
  body: string,
  maxSize?: number
): { stored: string; end: ParseEvent | undefined; after: ParseEvent[] } => {
  const options = maxSize === undefined ? {} : { maxSize };
  const events = run(`${DATA}${body}`, options).events.slice(1);
  const data = events[0]?.kind === "data" ? events.shift() : undefined;
  return {
    after: events.slice(1),
    end: events[0],
    stored: data?.kind === "data" ? decode(data.bytes) : "",
  };
};

describe("end of data", () => {
  it("ends at CRLF . CRLF and keeps the last line's CRLF", () => {
    expect(message("Subject: x\r\n\r\nhi\r\n.\r\nQUIT\r\n")).toEqual({
      after: [{ command: { verb: "QUIT" }, kind: "command" }],
      end: { kind: "dataEnd", refusal: null, size: 18 },
      stored: "Subject: x\r\n\r\nhi\r\n",
    });
  });

  it("takes an empty message", () => {
    expect(message(".\r\n")).toMatchObject({
      end: { refusal: null, size: 0 },
      stored: "",
    });
  });

  it("un-stuffs a leading dot, whatever ended the line before", () => {
    expect(message("..a\r\n..\nb\n...\r\n.\r\n").stored).toBe(
      ".a\r\n.\r\nb\r\n..\r\n"
    );
  });

  it("stores bare LF line ends as CRLF", () => {
    expect(message("a\nb\r\n\n\r\n.\r\n")).toMatchObject({
      end: { refusal: null, size: 10 },
      stored: "a\r\nb\r\n\r\n\r\n",
    });
  });
});

describe("smuggling shapes and malformed data", () => {
  it.each([
    ["LF . LF", "a\n.\nb\r\n.\r\n"],
    ["CRLF . LF", "a\r\n.\nb\r\n.\r\n"],
    ["LF . CRLF", "a\n.\r\nb\r\n.\r\n"],
    ["a lone . LF first", ".\nb\r\n.\r\n"],
  ])(
    "%s neither ends data nor is stored, and refuses the message",
    (_, body) => {
      const { end, after } = message(`${body}MAIL FROM:<u@example.com>\r\n`);
      expect(end).toMatchObject({ kind: "dataEnd", refusal: "smuggling" });
      expect(after).toMatchObject([{ command: { verb: "MAIL" } }]);
    }
  );

  it.each([
    ["a bare CR", "a\rb\r\n.\r\n", "bareCr"],
    ["CR . CR", "a\r.\r\n.\r\n", "bareCr"],
    ["a bare CR after a dot", ".\rx\r\n.\r\n", "bareCr"],
    ["a NUL", "a\0b\r\n.\r\n", "nul"],
    [
      "a line past 64 KiB",
      `${"x".repeat(LIMITS.dataLine + 1)}\r\n.\r\n`,
      "longLine",
    ],
  ])("refuses %s at the end of data", (_, body, refusal) => {
    const { end, stored } = message(body);
    expect(end).toMatchObject({ kind: "dataEnd", refusal });
    expect(stored).toBe("");
  });

  it("reads a lone dot after a DATA line ended by a bare LF as LF . CRLF", () => {
    expect(run("DATA\n.\r\nx\r\n.\r\n").events.slice(1)).toEqual([
      { kind: "dataEnd", refusal: "smuggling", size: 3 },
    ]);
    expect(run("DATA\nx\r\n.\r\n").events.at(-1)).toEqual({
      kind: "dataEnd",
      refusal: null,
      size: 3,
    });
  });

  it("takes a line of exactly 64 KiB", () => {
    const line = "x".repeat(LIMITS.dataLine);
    expect(message(`${line}\r\n.\r\n`).end).toMatchObject({ refusal: null });
    expect(message(`.${line.slice(1)}\r\n.\r\n`).end).toMatchObject({
      refusal: null,
    });
  });
});

describe("size", () => {
  it("refuses a message stored past its size, and reads it to the end", () => {
    expect(message("abc\r\n.\r\n", 5)).toMatchObject({
      end: { refusal: null, size: 5 },
    });
    expect(message("abcd\r\n.\r\nNOOP\r\n", 5)).toEqual({
      after: [{ command: { verb: "NOOP" }, kind: "command" }],
      end: { kind: "dataEnd", refusal: "size", size: 6 },
      stored: "",
    });
  });

  it("stops one byte past the hard cap and reads nothing more", () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x61);
    const { events, parser } = run(`${DATA}`, { maxSize: 10 });
    expect(events).toHaveLength(1);
    let last: ParseEvent | null = null;
    for (let i = 0; i <= LIMITS.dataHard / chunk.length; i += 1) {
      parser.push(chunk);
      for (let e = parser.next(); e; e = parser.next()) {
        last = e;
      }
    }
    expect(last).toEqual({ kind: "dataAborted" });
    expect(parser.queued).toBe(33 * chunk.length - LIMITS.dataHard - 1);
    parser.push(chunk);
    expect(parser.next()).toBeNull();
  });

  it("drops what arrives once DATA is aborted", () => {
    const chunk = new Uint8Array(LIMITS.dataHard / 4).fill(0x61);
    const { parser } = run(`${DATA}`, { maxSize: 10 });
    for (const piece of [chunk, chunk, chunk, chunk, new Uint8Array([0x61])]) {
      parser.push(piece);
      while (parser.next()) {
        // Draining.
      }
    }
    expect(parser.queued).toBe(0);
    parser.push(new Uint8Array([0x61]));
    expect(parser.queued).toBe(0);
    expect(parser.next()).toBeNull();
  });
});

describe("memory", () => {
  it("keeps a stored chunk's buffer to its size, plus a byte for a held CR", () => {
    const { parser } = run(DATA);
    const line = "x".repeat(70);
    for (const piece of [`${line}\r\n`.repeat(100), `${line}\n`.repeat(100)]) {
      parser.push(bytes(piece));
      const event = parser.next();
      expect(event?.kind).toBe("data");
      const stored = (event as { bytes: Uint8Array }).bytes;
      expect(stored.length).toBe(7200);
      expect(stored.buffer.byteLength).toBeLessThanOrEqual(stored.length + 1);
    }
  });
});

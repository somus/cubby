// Fuzzing and properties: hostile input never throws and respects the caps, chunking never
// changes the result, the work is linear, replies never carry input, and DATA round-trips: a
// stuffed body comes back as its stored form, and no smuggling shape ends data early.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { CommandParser, errorReply } from "../src/index";
import type { ParseEvent } from "../src/index";
import {
  Session,
  bytes,
  concat,
  decode,
  normalise,
  run,
  stuff,
} from "./helpers";

const CORPUS = [
  "EHLO client.example\r\n",
  "AUTH PLAIN AHVzZXIAcGFzcw==\r\n",
  "AUTH LOGIN\r\ndXNlcg==\r\ncGFzcw==\r\n",
  "MAIL FROM:<u@example.com> SIZE=100 BODY=8BITMIME RET=FULL ENVID=a+2Bb AUTH=<>\r\n",
  "MAIL FROM:<>\r\n",
  'RCPT TO:<"q x"@example.org> NOTIFY=SUCCESS,DELAY ORCPT=rfc822;r+40x@example.org\r\n',
  "DATA\r\nSubject: x\r\n\r\n..dot\r\nbare\nlf\r\n.\r\n",
  "DATA\r\na\n.\nb\r\n.\r\n",
  "RSET\r\nNOOP x\r\nVRFY y\r\nHELP\r\nQUIT\r\n",
];

const SPECIAL = [...'<>:@.,;=+ \r\n"\\*0AZaz'].map(
  (c) => c.codePointAt(0) ?? 0
);

/** A corpus transcript with random bytes inserted, removed or replaced. */
const mutated = fc
  .tuple(
    fc.constantFrom(...CORPUS),
    fc.array(
      fc.tuple(
        fc.nat(),
        fc.constantFrom("insert", "delete", "replace"),
        fc.oneof(fc.constantFrom(...SPECIAL), fc.integer({ max: 255, min: 0 }))
      ),
      { maxLength: 6 }
    )
  )
  .map(([text, edits]) => {
    const out = [...bytes(text)];
    for (const [at, op, b] of edits) {
      const i = at % (out.length + 1);
      if (op === "insert") {
        out.splice(i, 0, b);
      } else if (op === "delete") {
        out.splice(i, 1);
      } else {
        out[i] = b;
      }
    }
    return new Uint8Array(out);
  });

const hostile = fc.oneof(
  fc.uint8Array({ maxLength: 400 }),
  mutated,
  fc.array(mutated, { maxLength: 5 }).map((parts) => concat(parts))
);

const chunkings = fc.array(fc.integer({ max: 50, min: 1 }), {
  maxLength: 6,
  minLength: 1,
});

/** Feeds input in the given chunk sizes as an accepting session would, checking the caps. */
const feed = (
  input: Uint8Array,
  chunks: number[],
  maxSize = 64
): ParseEvent[] => {
  const parser = new CommandParser();
  const session = new Session(parser, maxSize);
  const events: ParseEvent[] = [];
  const drain = (): void => {
    for (let event = parser.next(); event; event = parser.next()) {
      expect(events.at(-1)?.kind).not.toBe("dataAborted");
      events.push(event);
      session.answer(event);
      if (event.kind === "error") {
        // A reply is generated text: one line of printable ASCII, whatever the input.
        expect(decode(errorReply(event))).toMatch(/^\d{3} [ -~]+\r\n$/u);
      }
    }
  };
  let at = 0;
  for (let i = 0; at < input.length; i += 1) {
    const piece = input.subarray(at, at + (chunks[i % chunks.length] ?? 1));
    parser.push(piece);
    drain();
    // Every byte is parsed before more is asked for, so a session never holds more than a chunk.
    if (events.at(-1)?.kind !== "dataAborted") {
      expect(parser.queued).toBe(0);
    }
    at += piece.length;
  }
  drain();
  return events;
};

/**
 * Events with each message's data joined. A refused message's data is dropped: the reader stops
 * emitting at the refusal, which a chunk boundary can place after some data went out.
 */
const joined = (events: ParseEvent[]): unknown[] => {
  const out: unknown[] = [];
  let data: number[] = [];
  for (const event of events) {
    if (event.kind === "data") {
      data.push(...event.bytes);
      continue;
    }
    const refused =
      event.kind === "dataAborted" ||
      (event.kind === "dataEnd" && event.refusal !== null);
    if (data.length > 0 && !refused) {
      out.push({ data, kind: "data" });
    }
    data = [];
    out.push(event);
  }
  return out;
};

describe("hostile input", () => {
  it("never throws, ends after a closing event, holds the queue cap and answers in one line", () => {
    fc.assert(
      fc.property(hostile, chunkings, (input, chunks) => {
        feed(input, chunks);
      }),
      { numRuns: 3000 }
    );
  });

  it("gives the same events however the input is chunked", () => {
    fc.assert(
      fc.property(hostile, chunkings, (input, chunks) => {
        expect(joined(feed(input, chunks))).toEqual(
          joined(feed(input, [input.length]))
        );
      }),
      { numRuns: 2000 }
    );
  });

  it("does work linear in its input for adversarial shapes", () => {
    const shapes: ((n: number) => string)[] = [
      (n) => "x".repeat(n),
      (n) => "\r".repeat(n),
      (n) => "NOOP x\r\n".repeat(n),
      (n) => `MAIL FROM:<${'"'.repeat(n)}>\r\n`,
      (n) => `MAIL FROM:<u@example.com>${" SIZE=1".repeat(n)}\r\n`,
      (n) => `AUTH PLAIN ${"A".repeat(n)}\r\n`,
      (n) => `NOOP${" ".repeat(n)}x\r\n`,
      (n) => `AUTH ${"\t".repeat(n)}x\r\n`,
      (n) => `AUTH PLAIN x${" ".repeat(n)}\r\n`,
      (n) => `RCPT TO:<${"a.".repeat(n)}a@example.com>\r\n`,
      (n) => `DATA\r\n${"\n.\n".repeat(n)}\r\n.\r\n`,
      (n) => `DATA\r\n${".\r".repeat(n)}\r\n.\r\n`,
      (n) => `DATA\r\n${"..\r\n".repeat(n)}.\r\n`,
    ];
    for (const shape of shapes) {
      for (const n of [100, 1000, 10_000]) {
        const input = bytes(shape(n));
        for (const chunk of [input.length, 7]) {
          const { parser } = run(input, { chunk });
          // A byte is looked at once, and a command line's bytes once more as its trailing
          // blanks are dropped and it is parsed.
          expect(parser.work, shape(1)).toBeLessThanOrEqual(
            2 * input.length + 10
          );
        }
      }
    }
  });
});

/** Bodies of lines ending at CRLF or a bare LF, many of them starting with dots. */
const body = fc
  .array(fc.constantFrom("a", ".", "..", " ", "x.y", "\r\n", "\n"), {
    maxLength: 60,
  })
  .map((parts) => bytes(parts.join("")));

/** The stored bytes and end events of one DATA fed in chunks, and what followed it. */
const transfer = (wire: Uint8Array, chunks: number[]): ParseEvent[] => {
  const events = feed(
    concat([bytes("DATA\r\n"), wire]),
    chunks,
    1_000_000
  ).slice(1);
  return joined(events) as ParseEvent[];
};

describe("DATA", () => {
  it("un-stuffs a stuffed body to its stored form, ending at the terminator", () => {
    fc.assert(
      fc.property(body, chunkings, (text, chunks) => {
        const parser = new CommandParser();
        const wire = concat([
          bytes("DATA\r\n"),
          stuff(text),
          bytes("NOOP\r\n"),
        ]);
        const stored: Uint8Array[] = [];
        const events: ParseEvent[] = [];
        let at = 0;
        for (let i = 0; at < wire.length; i += 1) {
          const piece = wire.subarray(
            at,
            at + (chunks[i % chunks.length] ?? 1)
          );
          parser.push(piece);
          at += piece.length;
          for (let e = parser.next(); e; e = parser.next()) {
            if (e.kind === "data") {
              stored.push(e.bytes);
            } else {
              events.push(e);
            }
            if (e.kind === "command" && e.command.verb === "DATA") {
              parser.startData(1_000_000);
            }
          }
        }
        const expected = normalise(text);
        expect(concat(stored)).toEqual(expected);
        expect(events.slice(1)).toEqual([
          { kind: "dataEnd", refusal: null, size: expected.length },
          { command: { verb: "NOOP" }, kind: "command" },
        ]);
      }),
      { numRuns: 2000 }
    );
  });

  it("never ends data at a smuggling shape, and refuses the message", () => {
    // Each shape is followed by a plain line, so no two shapes join into a real CRLF "." CRLF.
    const shape = fc
      .constantFrom("\n.\n", "\r\n.\n", "\n.\r\n", "\r.\r")
      .map((s) => `${s}y\r\n`);
    fc.assert(
      fc.property(
        body,
        fc.array(fc.tuple(fc.nat(), shape), { maxLength: 4, minLength: 1 }),
        chunkings,
        (text, inserts, chunks) => {
          // The stuffed lines without the terminator; shapes go in at line starts only, so no
          // shape exposes a stuffed line's dot.
          const lines = stuff(text).subarray(0, -3);
          const starts = [0];
          for (const [i, b] of lines.entries()) {
            if (b === 0x0a) {
              starts.push(i + 1);
            }
          }
          const out = [...lines];
          const placed = inserts
            .map(([at, s]): [number, string] => [
              starts[at % starts.length] ?? 0,
              s,
            ])
            .toSorted((a, b) => b[0] - a[0]);
          // From the last position back, so each insert leaves the earlier positions in place.
          for (const [at, s] of placed) {
            out.splice(at, 0, ...bytes(s));
          }
          const wire = concat([
            new Uint8Array(out),
            bytes("\r\n.\r\nNOOP\r\n"),
          ]);
          const events = transfer(wire, chunks);
          expect(events.filter((e) => e.kind === "dataEnd")).toHaveLength(1);
          expect(events.at(-2)).toMatchObject({ kind: "dataEnd" });
          expect(["smuggling", "bareCr"]).toContain(
            (events.at(-2) as { refusal: string }).refusal
          );
          expect(events.at(-1)).toEqual({
            command: { verb: "NOOP" },
            kind: "command",
          });
        }
      ),
      { numRuns: 2000 }
    );
  });

  it("refuses a body with a bare CR or a NUL", () => {
    fc.assert(
      fc.property(
        body,
        fc.nat(),
        fc.constantFrom(0x0d, 0x00),
        chunkings,
        (text, at, b, chunks) => {
          const stuffed = stuff(text);
          // Anywhere before the terminator but before an LF, where a CR would make CRLF.
          const places = [...stuffed.keys()].filter(
            (i) => i < stuffed.length - 3 && stuffed[i] !== 0x0a
          );
          const place = places[at % Math.max(1, places.length)];
          fc.pre(place !== undefined);
          const out = [...stuffed];
          out.splice(place ?? 0, 0, b);
          const events = transfer(
            concat([new Uint8Array(out), bytes("NOOP\r\n")]),
            chunks
          );
          expect(events.at(-2)).toMatchObject({
            kind: "dataEnd",
            refusal: b === 0 ? "nul" : "bareCr",
          });
          expect(events.at(-1)).toMatchObject({ command: { verb: "NOOP" } });
        }
      ),
      { numRuns: 2000 }
    );
  });
});

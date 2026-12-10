// Fuzzing and properties: hostile input never throws and respects the caps, chunking never
// changes the result, the work is linear, and no serialized value breaks out of its line.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  CommandParser,
  LIMITS,
  ResponseWriter,
  displayFlags,
  encodeMailboxName,
  statusResponse,
} from "../src/index";
import type { ParseEvent, SearchKey } from "../src/index";
import { bytes, run } from "./helpers";

const CORPUS = [
  "a LOGIN fred {3+}\r\nx y\r\n",
  "a1 UID FETCH 1:* (FLAGS BODY.PEEK[HEADER.FIELDS (From Subject)]<0.100>) (CHANGEDSINCE 5 VANISHED)\r\n",
  "a SEARCH RETURN (MIN COUNT) CHARSET UTF-8 OR (SEEN FROM {1}\r\nx) NOT 1:5,7 UID $\r\n",
  'a APPEND INBOX (\\Seen $Junk) " 5-Oct-2026 10:00:00 +0200" {5}\r\nhello\r\n',
  "a IDLE\r\nDONE\r\n",
  "a SELECT x (QRESYNC (1 2 1:5 (1:2 3:4)))\r\n",
  'a LIST (SUBSCRIBED) "" (% "a b") RETURN (CHILDREN STATUS (MESSAGES))\r\n',
  "a UID STORE 1,3 (UNCHANGEDSINCE 7) +FLAGS.SILENT (\\Deleted foo)\r\n",
  "a AUTHENTICATE PLAIN\r\ndGVzdA==\r\n",
  'a ID ("name" "x")\r\n',
  "a FETCH 1:4 (ENVELOPE PREVIEW (LAZY) UID)\r\n",
  "a UID FETCH 1 PREVIEW (LAZY) (CHANGEDSINCE 3)\r\n",
  "a STATUS x (MESSAGES SIZE)\r\n",
];

const SPECIAL = [...'(){}[]<>"\\ \r\n*%$+-:,.0123456789'].map(
  (c) => c.codePointAt(0) ?? 0
);

/** A corpus command with random bytes inserted, removed or replaced. */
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
  fc.array(mutated, { maxLength: 5 }).map((parts) => {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  })
);

/** Runs input through a parser in the given chunk sizes, checking the caps on the way. */
const feed = (
  input: Uint8Array,
  chunks: number[],
  authenticated: boolean
): ParseEvent[] => {
  const parser = new CommandParser({ appendLimit: 2000 });
  if (authenticated) {
    parser.markAuthenticated();
  }
  const events: ParseEvent[] = [];
  let ended = false;
  const drain = (): void => {
    for (let event = parser.next(); event; event = parser.next()) {
      expect(ended).toBe(false);
      events.push(event);
      if (event.kind === "bye" || (event.kind === "bad" && event.close)) {
        ended = true;
      }
      if (event.kind === "append") {
        parser.acceptAppend();
      }
    }
  };
  let at = 0;
  let i = 0;
  while (at < input.length) {
    const size = Math.max(
      1,
      chunks[i % Math.max(1, chunks.length)] ?? input.length
    );
    const piece = input.subarray(at, at + size);
    parser.push(piece);
    drain();
    // Every byte is parsed before more is asked for, so a session never holds more than a chunk.
    if (!ended) {
      expect(parser.queued).toBe(0);
    }
    at += size;
    i += 1;
  }
  drain();
  return events;
};

/** Events with APPEND chunks joined, so chunkings compare equal. */
const joined = (events: ParseEvent[]): unknown[] => {
  const out: unknown[] = [];
  let data: number[] | null = null;
  for (const event of events) {
    if (event.kind === "appendData") {
      data = [...(data ?? []), ...event.bytes];
      continue;
    }
    if (data) {
      out.push({ data, kind: "appendData" });
      data = null;
    }
    out.push(event);
  }
  return out;
};

describe("hostile input", () => {
  it("never throws, ends after a closing event, and holds the queue cap", () => {
    fc.assert(
      fc.property(
        hostile,
        fc.array(fc.integer({ max: 50, min: 1 }), { maxLength: 6 }),
        fc.boolean(),
        (input, chunks, authenticated) => {
          feed(input, chunks, authenticated);
        }
      ),
      { numRuns: 3000 }
    );
  });

  it("gives the same events however the input is chunked", () => {
    fc.assert(
      fc.property(
        hostile,
        fc.array(fc.integer({ max: 50, min: 1 }), {
          maxLength: 6,
          minLength: 1,
        }),
        (input, chunks) => {
          expect(joined(feed(input, chunks, true))).toEqual(
            joined(feed(input, [input.length], true))
          );
        }
      ),
      { numRuns: 2000 }
    );
  });

  it("does work linear in its input for adversarial shapes", () => {
    const shapes: ((n: number) => string)[] = [
      (n) => `a SEARCH ${"(".repeat(n)}`,
      (n) => `a SEARCH ${"NOT ".repeat(n)}SEEN\r\n`,
      (n) => `${"a NOOP x\r\n".repeat(n)}`,
      (n) => `a LOGIN ${"{0+}\r\n ".repeat(n)}\r\n`,
      (n) => `a BOGUS {0+}\r\n`.repeat(n),
      (n) => `a FETCH 1 (${"BODY[1.2.3.HEADER.FIELDS (A B)] ".repeat(n)})\r\n`,
      (n) => `a FETCH 1 (${"PREVIEW (LAZY LAZY) ".repeat(n)}UID)\r\n`,
      (n) => `a STORE ${"1:*,".repeat(n)}1 FLAGS x\r\n`,
      (n) => `a LOGIN "${"\\\\".repeat(n)}" x\r\n`,
      (n) => `a STORE 1 FLAGS (${"a ".repeat(n)}a)\r\n`,
      (n) => `a SEARCH (${"1 ".repeat(n)}1)\r\n`,
      (n) => `a LIST "" (${"% ".repeat(n)}%)\r\n`,
    ];
    for (const shape of shapes) {
      for (const n of [100, 1000, 10_000]) {
        const input = bytes(shape(n));
        for (const chunk of [input.length, 7]) {
          const { parser } = run(input, { chunk });
          // A byte is looked at by the token that takes it and, when it ends a token, once
          // before; a chunk boundary costs one look more. So at most two looks per byte.
          expect(parser.work, shape(1)).toBeLessThanOrEqual(
            2 * input.length + Math.ceil(input.length / chunk) + 10
          );
        }
      }
    }
  });
});

/**
 * The lines of serialized output with literal contents removed; throws if a CR or LF appears
 * anywhere but a line's end or a literal.
 */
const linesOutsideLiterals = (data: Uint8Array): string[] => {
  const lines: string[] = [];
  let line = "";
  let i = 0;
  while (i < data.length) {
    const b = data[i] as number;
    if (b === 0x0d) {
      if (data[i + 1] !== 0x0a) {
        throw new Error(`bare CR at ${i}`);
      }
      const literal = /\{(?<size>\d+)\}$/u.exec(line)?.groups?.size;
      i += 2;
      if (literal !== undefined) {
        i += Number(literal);
        line += "{}";
        continue;
      }
      lines.push(line);
      line = "";
      continue;
    }
    if (b === 0x0a) {
      throw new Error(`bare LF at ${i}`);
    }
    line += String.fromCodePoint(b);
    i += 1;
  }
  if (line !== "") {
    throw new Error("unterminated line");
  }
  return lines;
};

const nasty = fc.string({
  unit: fc.oneof(
    fc.constantFrom(
      '"',
      "\\",
      "\r",
      "\n",
      "\0",
      "{",
      "}",
      " ",
      "*",
      "\r\n",
      "{5}\r\n",
      "é"
    ),
    fc.string({ maxLength: 1, minLength: 1, unit: "grapheme" })
  ),
});

describe("the serializer", () => {
  it("never yields CR or LF outside a literal, whatever the values", () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(nasty, fc.uint8Array({ maxLength: 40 })), {
          maxLength: 6,
        }),
        nasty,
        fc.array(nasty, { maxLength: 4 }),
        fc.boolean(),
        (values, text, keywords, utf8) => {
          const w = new ResponseWriter(utf8);
          w.untagged().atom("X");
          for (const value of values) {
            w.string(value).nstring(typeof value === "string" ? value : null);
            if (typeof value === "string") {
              w.string(encodeMailboxName(value));
            }
          }
          w.atoms(displayFlags(keywords, true)).end();
          statusResponse(w, "a1", "NO", null, text);
          expect(linesOutsideLiterals(w.take())).toHaveLength(2);
        }
      ),
      { numRuns: 2000 }
    );
  });

  it("writes strings the parser reads back unchanged", () => {
    const value = nasty.filter((s) => !s.includes("\0") && s.length > 0);
    fc.assert(
      fc.property(value, value, fc.boolean(), (user, password, utf8) => {
        const w = new ResponseWriter(utf8);
        w.tagged("a").atom("LOGIN").string(user).string(password).end();
        const { events } = run(w.take());
        expect(events.filter((e) => e.kind !== "continue")).toEqual([
          {
            command: { name: "LOGIN", password, tag: "a", user },
            kind: "command",
          },
        ]);
      }),
      { numRuns: 1000 }
    );
  });
});

/** Generated SEARCH keys with the text a client would send for them. */
const searchKey: fc.Arbitrary<[string, SearchKey]> = fc.letrec<{
  key: [string, SearchKey];
}>((tie) => ({
  key: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    fc
      .constantFrom("SEEN", "UNSEEN", "DELETED", "ALL", "FLAGGED")
      .map((k): [string, SearchKey] => [
        k.toLowerCase(),
        { kind: k } as SearchKey,
      ]),
    fc
      .tuple(
        fc.constantFrom("FROM", "SUBJECT", "BODY"),
        fc.stringMatching(/^[a-z]{1,6}$/u)
      )
      .map(([k, v]): [string, SearchKey] => [
        `${k} "${v}"`,
        { kind: k, value: v } as SearchKey,
      ]),
    fc
      .integer({ max: 1_000_000, min: 0 })
      .map((n): [string, SearchKey] => [
        `LARGER ${n}`,
        { kind: "LARGER", size: n },
      ]),
    fc
      .tuple(fc.integer({ max: 500, min: 1 }), fc.integer({ max: 500, min: 1 }))
      .map(([a, b]): [string, SearchKey] => [
        `UID ${a}:${b}`,
        { kind: "UID", set: { kind: "set", ranges: [[a, b]] } },
      ]),
    tie("key").map(([t, k]): [string, SearchKey] => [
      `NOT ${t}`,
      { key: k, kind: "NOT" },
    ]),
    fc
      .tuple(tie("key"), tie("key"))
      .map(([[a, x], [b, y]]): [string, SearchKey] => [
        `OR ${a} ${b}`,
        { kind: "OR", left: x, right: y },
      ]),
    fc
      .array(tie("key"), { maxLength: 3, minLength: 1 })
      .map((keys): [string, SearchKey] => [
        `(${keys.map(([t]) => t).join(" ")})`,
        { keys: keys.map(([, k]) => k), kind: "AND" },
      ])
  ),
})).key;

/** How deeply a key nests lists, NOT and OR. */
const depth = (k: SearchKey): number => {
  switch (k.kind) {
    case "NOT": {
      return 1 + depth(k.key);
    }
    case "OR": {
      return 1 + Math.max(depth(k.left), depth(k.right));
    }
    case "AND": {
      return 1 + Math.max(...k.keys.map(depth));
    }
    default: {
      return 0;
    }
  }
};

describe("generated commands", () => {
  it("parse to the SEARCH keys they were generated from", () => {
    fc.assert(
      fc.property(searchKey, ([text, key]) => {
        const { events } = run(`t UID SEARCH ${text}\r\n`);
        if (depth(key) > LIMITS.depth) {
          expect(events[0]).toMatchObject({
            kind: "bad",
            text: "Nested too deeply",
          });
          return;
        }
        expect(events).toEqual([
          {
            command: {
              charset: null,
              key,
              name: "SEARCH",
              returns: null,
              tag: "t",
              uid: true,
            },
            kind: "command",
          },
        ]);
      }),
      { numRuns: 1000 }
    );
  });
});

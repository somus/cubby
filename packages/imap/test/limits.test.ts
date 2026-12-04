import { describe, expect, it } from "vitest";

import { CommandParser, LIMITS } from "../src/index";
import { bytes, errors, run } from "./helpers";

const nest = (n: number): string => `${"(".repeat(n)}SEEN${")".repeat(n)}`;

describe("caps", () => {
  it("closes after BAD when a command line passes 64 KiB, before reading the rest", () => {
    const long = `a LOGIN ${"x".repeat(LIMITS.line)} y\r\nb NOOP\r\n`;
    const { events, parser } = run(long);
    expect(events).toEqual([
      {
        close: true,
        code: null,
        kind: "bad",
        tag: "a",
        text: "Command line too long",
      },
    ]);
    expect(parser.next()).toBeNull();
  });

  it("counts a command's lines together, but not its literals", () => {
    const literal = "y".repeat(60 * 1024);
    expect(
      run(
        `a LOGIN {${literal.length}+}\r\n${literal} ${"z".repeat(60 * 1024)}\r\n`
      ).events.at(-1)
    ).toMatchObject({ kind: "command" });
    const half = "x".repeat(LIMITS.line / 2);
    expect(
      errors(`a SEARCH TEXT ${half} TEXT {1+}\r\nq TEXT ${half}\r\n`)
    ).toMatchObject([{ close: true, text: "Command line too long" }]);
  });

  it("closes when a bad line it is skipping passes the cap", () => {
    expect(errors(`a BOGUS ${"x".repeat(LIMITS.line)}\r\n`)).toMatchObject([
      { close: false, tag: "a" },
      { close: true, kind: "bad" },
    ]);
  });

  it("allows 2 KiB of literals per command before authentication", () => {
    const k = "k".repeat(LIMITS.preAuthLiteral);
    // LOGIN with two full literals fits.
    expect(
      run(`a LOGIN {${k.length}+}\r\n${k} {${k.length}+}\r\n${k}\r\n`, {
        authenticated: false,
      }).events
    ).toMatchObject([{ kind: "command" }]);
    // Many full literals in one ID or SEARCH end the connection at the third, unread.
    const id = `a ID (${Array.from({ length: 3500 }, () => `{1+}\r\nk {1024+}\r\n${k}`).join(" ")} "z" NIL)\r\n`;
    const search = `a SEARCH${Array.from({ length: 4000 }, () => ` TEXT {1024+}\r\n${k}`).join("")}\r\n`;
    for (const input of [id, search]) {
      const { events, parser } = run(input, {
        authenticated: false,
        chunk: 4096,
      });
      expect(events).toEqual([{ kind: "bye", text: "Literal too large" }]);
      expect(parser.work).toBeLessThan(4 * LIMITS.preAuthLiteral + 200);
    }
  });

  it("allows 1 KiB literals before authentication", () => {
    const ok = "p".repeat(LIMITS.preAuthLiteral);
    expect(
      run(`a LOGIN fred {${ok.length}+}\r\n${ok}\r\n`, { authenticated: false })
        .events
    ).toMatchObject([{ kind: "command" }]);
    // A synchronizing one past it is BAD and the connection closes; no + is sent.
    expect(
      run(`a LOGIN fred {${ok.length + 1}}\r\n`, { authenticated: false })
        .events
    ).toEqual([
      {
        close: true,
        code: "TOOBIG",
        kind: "bad",
        tag: "a",
        text: "Literal too large",
      },
    ]);
    // A non-synchronizing one past it is BYE, never read.
    expect(
      run(`a LOGIN fred {${ok.length + 1}+}\r\n`, { authenticated: false })
        .events
    ).toEqual([{ kind: "bye", text: "Literal too large" }]);
  });

  it("allows 64 KiB per literal and 256 KiB per command after authentication", () => {
    const max = LIMITS.literal;
    // Over the single-literal cap: synchronizing is BAD [TOOBIG] and the session goes on.
    expect(run(`a LOGIN {${max + 1}}\r\nb NOOP\r\n`).events).toMatchObject([
      { close: false, code: "TOOBIG", kind: "bad", tag: "a" },
      { command: { tag: "b" }, kind: "command" },
    ]);
    expect(run(`a LOGIN {${max + 1}+}\r\n`).events).toEqual([
      { kind: "bye", text: "Literal too large" },
    ]);
    // Four full literals fill the per-command cap; a fifth byte does not fit.
    const lit = "s".repeat(max);
    const four = Array.from({ length: 4 }, () => `{${max}+}\r\n${lit}`).join(
      " "
    );
    expect(
      run(`a SEARCH TEXT ${four.replaceAll(" ", " TEXT ")}\r\n`).events.at(-1)
    ).toMatchObject({
      kind: "command",
    });
    expect(
      run(`a SEARCH TEXT ${four.replaceAll(" ", " TEXT ")} TEXT {1+}\r\n`)
        .events
    ).toEqual([{ kind: "bye", text: "Literal too large" }]);
  });

  it("refuses a non-synchronizing APPEND past APPENDLIMIT with BYE, unread", () => {
    expect(run("a APPEND x {101+}\r\n", { appendLimit: 100 }).events).toEqual([
      { kind: "bye", text: "Message too large" },
    ]);
    // A synchronizing one reaches the session, which answers NO [TOOBIG] before any +.
    expect(
      run("a APPEND x {101}\r\n", { accept: false, appendLimit: 100 }).events
    ).toMatchObject([{ kind: "append", size: 101, synchronizing: true }]);
    // Before authentication the 1 KiB cap applies to it too.
    expect(
      run("a APPEND x {1025+}\r\n", { authenticated: false }).events
    ).toEqual([{ kind: "bye", text: "Message too large" }]);
  });

  it("refuses nesting past 16 levels in lists, NOT and OR", () => {
    expect(run(`a SEARCH ${nest(LIMITS.depth)}\r\n`).events[0]).toMatchObject({
      kind: "command",
    });
    expect(errors(`a SEARCH ${nest(LIMITS.depth + 1)}\r\n`)).toMatchObject([
      { text: "Nested too deeply" },
    ]);
    expect(
      errors(`a SEARCH ${"NOT ".repeat(LIMITS.depth + 1)}SEEN\r\n`)
    ).toHaveLength(1);
    expect(
      errors(`a SEARCH ${"OR SEEN ".repeat(LIMITS.depth + 1)}SEEN\r\n`)
    ).toHaveLength(1);
  });

  it("lets go of every chunk it has parsed while streaming an APPEND", () => {
    const parser = new CommandParser({ appendLimit: 20_000_000 });
    parser.markAuthenticated();
    const chunk = new Uint8Array(64 * 1024).fill(0x41);
    const total = 200 * chunk.length;
    parser.push(bytes(`a APPEND x {${total}+}\r\n`));
    expect(parser.next()).toMatchObject({ kind: "append" });
    parser.acceptAppend();
    let streamed = 0;
    for (let i = 0; i < 200; i += 1) {
      parser.push(chunk);
      for (let event = parser.next(); event; event = parser.next()) {
        if (event.kind === "appendData") {
          streamed += event.bytes.length;
        }
      }
      expect(parser.queued).toBe(0);
      expect(parser.retained).toBe(0);
    }
    expect(streamed).toBe(total);
  });

  it("parses nothing past an APPEND the session has not decided", () => {
    const parser = new CommandParser({ appendLimit: 1000 });
    parser.markAuthenticated();
    parser.push(bytes("a APPEND x {3}\r\n"));
    expect(parser.next()).toMatchObject({ kind: "append" });
    const filler = new Uint8Array(256 * 1024).fill(0x41);
    parser.push(filler);
    expect(parser.queued).toBe(filler.length);
  });
});

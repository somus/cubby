import { CommandParser } from "../src/index";
import type { Command, ParseEvent } from "../src/index";

const encoder = new TextEncoder();

export const bytes = (text: string): Uint8Array => encoder.encode(text);

export const decode = (data: Uint8Array): string =>
  new TextDecoder().decode(data);

export const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

export interface RunOptions {
  /** Bytes per push; the whole input at once when absent. */
  chunk?: number | undefined;
  /** The stored size DATA is capped at. */
  maxSize?: number;
}

/** Answers the parser as a session that accepts every command would. */
export class Session {
  /** SASL responses still to come in the AUTH under way. */
  private responses = 0;
  private readonly parser: CommandParser;
  private readonly maxSize: number;

  constructor(parser: CommandParser, maxSize: number) {
    this.parser = parser;
    this.maxSize = maxSize;
  }

  answer(event: ParseEvent): void {
    if (event.kind === "authResponse") {
      this.expectResponses(this.responses - 1);
    } else if (event.kind === "command" && event.command.verb === "DATA") {
      this.parser.startData(this.maxSize);
    } else if (event.kind === "command" && event.command.verb === "AUTH") {
      // PLAIN takes one response and LOGIN two, the first of either possibly the initial one.
      const { mechanism, initialResponse } = event.command;
      const total = mechanism === "LOGIN" ? 2 : 1;
      this.expectResponses(initialResponse ? total - 1 : total);
    }
  }

  private expectResponses(count: number): void {
    this.responses = count;
    if (count > 0) {
      this.parser.expectAuthResponse();
    }
  }
}

/** Feeds input as a session would; `data` events of one message are joined into one. */
export const run = (
  input: string | Uint8Array,
  options: RunOptions = {}
): { events: ParseEvent[]; parser: CommandParser } => {
  const parser = new CommandParser();
  const session = new Session(parser, options.maxSize ?? 1_000_000);
  const data = typeof input === "string" ? bytes(input) : input;
  const step = Math.max(1, options.chunk ?? data.length);
  const events: ParseEvent[] = [];
  let pending: Uint8Array[] = [];
  const drain = (): void => {
    for (let event = parser.next(); event; event = parser.next()) {
      if (event.kind === "data") {
        pending.push(event.bytes);
        continue;
      }
      if (pending.length > 0) {
        events.push({ bytes: concat(pending), kind: "data" });
        pending = [];
      }
      events.push(event);
      session.answer(event);
    }
  };
  for (let at = 0; at < data.length; at += step) {
    parser.push(data.subarray(at, at + step));
    drain();
  }
  drain();
  if (pending.length > 0) {
    events.push({ bytes: concat(pending), kind: "data" });
  }
  return { events, parser };
};

/** The single command a line parses to; fails the test otherwise. */
export const command = (line: string): Command => {
  const { events } = run(`${line}\r\n`);
  const [event] = events;
  if (events.length !== 1 || event?.kind !== "command") {
    throw new Error(`expected one command, got ${JSON.stringify(events)}`);
  }
  return event.command;
};

/**
 * A client's dot-stuffing (RFC 5321 §4.5.2) of a body whose lines end at CRLF or a bare LF: a dot
 * before every line starting with one, the last line ended with CRLF, then "." CRLF.
 */
export const stuff = (body: Uint8Array): Uint8Array => {
  const out: number[] = [];
  let lineStart = true;
  for (const b of body) {
    if (lineStart && b === 0x2e) {
      out.push(0x2e);
    }
    out.push(b);
    lineStart = b === 0x0a;
  }
  if (!lineStart) {
    out.push(0x0d, 0x0a);
  } else if (out.length > 0 && out.at(-2) !== 0x0d) {
    // Data ends only after CRLF, so the last line end is sent as one.
    out.splice(-1, 0, 0x0d);
  }
  out.push(0x2e, 0x0d, 0x0a);
  return new Uint8Array(out);
};

/** The stored form of such a body: every bare LF made CRLF, a CRLF closing an open last line. */
export const normalise = (body: Uint8Array): Uint8Array => {
  const out: number[] = [];
  let previous = -1;
  for (const b of body) {
    if (b === 0x0a && previous !== 0x0d) {
      out.push(0x0d);
    }
    out.push(b);
    previous = b;
  }
  if (out.length > 0 && previous !== 0x0a) {
    out.push(0x0d, 0x0a);
  }
  return new Uint8Array(out);
};

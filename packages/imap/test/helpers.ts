import { CommandParser } from "../src/index";
import type { Command, ParseEvent } from "../src/index";

const encoder = new TextEncoder();

export interface RunOptions {
  authenticated?: boolean;
  appendLimit?: number;
  /** Bytes per push; the whole input at once when absent. */
  chunk?: number | undefined;
  /** Takes every APPEND, enters IDLE and AUTHENTICATE exchanges, as a session would. */
  accept?: boolean;
}

export const bytes = (text: string): Uint8Array => encoder.encode(text);

const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** What a session that accepts everything tells the parser after an event. */
const answer = (parser: CommandParser, event: ParseEvent): void => {
  if (event.kind === "append") {
    parser.acceptAppend();
    return;
  }
  if (event.kind !== "command") {
    return;
  }
  const { command } = event;
  if (command.name === "IDLE") {
    parser.expectDone(command.tag);
  } else if (
    command.name === "AUTHENTICATE" &&
    command.initialResponse === null
  ) {
    parser.expectAuthenticateResponse(command.tag);
  }
};

/**
 * Feeds input to a parser as a session would, and returns every event. APPEND data chunks are
 * joined into one `appendData` event per message so chunking does not change the result.
 */
export const run = (
  input: string | Uint8Array,
  options: RunOptions = {}
): { events: ParseEvent[]; parser: CommandParser } => {
  const parser = new CommandParser({
    appendLimit: options.appendLimit ?? 1_000_000,
  });
  if (options.authenticated ?? true) {
    parser.markAuthenticated();
  }
  const data = typeof input === "string" ? bytes(input) : input;
  const step = options.chunk ?? Math.max(1, data.length);
  const events: ParseEvent[] = [];
  let pending: Uint8Array[] = [];
  const drain = (): void => {
    for (let event = parser.next(); event; event = parser.next()) {
      if (event.kind === "appendData") {
        pending.push(new Uint8Array(event.bytes));
        continue;
      }
      if (pending.length > 0) {
        events.push({ bytes: concat(pending), kind: "appendData" });
        pending = [];
      }
      events.push(event);
      if (options.accept ?? true) {
        answer(parser, event);
      }
    }
  };
  for (let at = 0; at < data.length; at += step) {
    parser.push(data.subarray(at, at + step));
    drain();
  }
  drain();
  return { events, parser };
};

/** The single command a line parses to; fails the test otherwise. */
export const command = (line: string, options: RunOptions = {}): Command => {
  const { events } = run(line, options);
  const commands = events.filter((e) => e.kind === "command");
  if (events.length !== commands.length || commands.length !== 1) {
    throw new Error(`expected one command, got ${JSON.stringify(events)}`);
  }
  return (commands[0] as { command: Command }).command;
};

/** The events other than commands and continuations, for checking errors. */
export const errors = (input: string, options: RunOptions = {}): ParseEvent[] =>
  run(input, options).events.filter(
    (e) => e.kind === "bad" || e.kind === "bye"
  );

export const decode = (data: Uint8Array): string =>
  new TextDecoder().decode(data);

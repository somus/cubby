import { Result } from "@cubby/result";

import type { Position } from "./ast";
import { invalidSieve } from "./errors";
import type { InvalidSieve } from "./errors";

export type Token =
  | (Position & { type: "identifier"; value: string })
  | (Position & { type: "tag"; value: string })
  | (Position & { type: "number"; value: number })
  | (Position & { type: "string"; value: string })
  | (Position & {
      type: "[" | "]" | "(" | ")" | "{" | "}" | "," | ";" | "eof";
    });

const QUANTIFIERS: Record<string, number> = {
  g: 1024 * 1024 * 1024,
  k: 1024,
  m: 1024 * 1024,
};

const PUNCTUATION = new Set(["[", "]", "(", ")", "{", "}", ",", ";"]);

const isAlpha = (c: string): boolean =>
  (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_";
const isDigit = (c: string): boolean => c >= "0" && c <= "9";
const isWhitespace = (c: string): boolean =>
  c === " " || c === "\t" || c === "\r" || c === "\n";

/** Splits RFC 5228 §8.1 lexical tokens. Accepts LF as well as CRLF line endings. */
class Lexer {
  private readonly source: string;
  private index = 0;
  private line = 1;
  private column = 1;

  constructor(source: string) {
    this.source = source;
  }

  run(): Result<Token[], InvalidSieve> {
    const tokens: Token[] = [];
    for (;;) {
      const skipped = this.skipWhitespaceAndComments();
      if (skipped) {
        return Result.err(skipped);
      }
      const start = { column: this.column, line: this.line };
      if (this.index >= this.source.length) {
        tokens.push({ ...start, type: "eof" });
        return Result.ok(tokens);
      }
      const token = this.next(start);
      if (token.isErr()) {
        return Result.err(token.error);
      }
      tokens.push(token.value);
    }
  }

  private peek(offset = 0): string {
    return this.source[this.index + offset] ?? "";
  }

  private advance(): string {
    const c = this.source[this.index] ?? "";
    this.index += 1;
    if (c === "\n") {
      this.line += 1;
      this.column = 1;
    } else {
      this.column += 1;
    }
    return c;
  }

  private position(): Position {
    return { column: this.column, line: this.line };
  }

  private skipWhitespaceAndComments(): InvalidSieve | null {
    for (;;) {
      const c = this.peek();
      if (isWhitespace(c)) {
        this.advance();
      } else if (c === "#") {
        while (this.index < this.source.length && this.peek() !== "\n") {
          this.advance();
        }
      } else if (c === "/" && this.peek(1) === "*") {
        const start = this.position();
        this.advance();
        this.advance();
        for (;;) {
          if (this.index >= this.source.length) {
            return invalidSieve(start, "unterminated bracket comment");
          }
          if (this.peek() === "*" && this.peek(1) === "/") {
            this.advance();
            this.advance();
            break;
          }
          this.advance();
        }
      } else {
        return null;
      }
    }
  }

  private next(start: Position): Result<Token, InvalidSieve> {
    const c = this.peek();
    if (PUNCTUATION.has(c)) {
      this.advance();
      return Result.ok({
        ...start,
        type: c as "[" | "]" | "(" | ")" | "{" | "}" | "," | ";",
      });
    }
    if (c === '"') {
      return this.quotedString(start);
    }
    if (isDigit(c)) {
      return this.number(start);
    }
    if (c === ":") {
      this.advance();
      if (!isAlpha(this.peek())) {
        return Result.err(invalidSieve(start, "expected a tag name after ':'"));
      }
      return Result.ok({ ...start, type: "tag", value: this.identifier() });
    }
    if (isAlpha(c)) {
      const name = this.identifier();
      if (name.toLowerCase() === "text" && this.peek() === ":") {
        this.advance();
        return this.multiLineString(start);
      }
      return Result.ok({ ...start, type: "identifier", value: name });
    }
    return Result.err(
      invalidSieve(start, `unexpected character ${JSON.stringify(c)}`)
    );
  }

  private identifier(): string {
    let out = "";
    while (isAlpha(this.peek()) || isDigit(this.peek())) {
      out += this.advance();
    }
    return out;
  }

  private number(start: Position): Result<Token, InvalidSieve> {
    let digits = "";
    while (isDigit(this.peek())) {
      digits += this.advance();
    }
    let value = Number(digits);
    const quantifier = QUANTIFIERS[this.peek().toLowerCase()];
    if (quantifier !== undefined) {
      this.advance();
      value *= quantifier;
    }
    if (isAlpha(this.peek())) {
      return Result.err(invalidSieve(this.position(), "invalid number"));
    }
    if (!Number.isSafeInteger(value)) {
      return Result.err(invalidSieve(start, "number too large"));
    }
    return Result.ok({ ...start, type: "number", value });
  }

  /** RFC 5228 §2.4.2: "\\" and "\"" are escapes; any other backslash is dropped. */
  private quotedString(start: Position): Result<Token, InvalidSieve> {
    this.advance();
    let out = "";
    for (;;) {
      if (this.index >= this.source.length) {
        return Result.err(invalidSieve(start, "unterminated string"));
      }
      const c = this.advance();
      if (c === '"') {
        return Result.ok({ ...start, type: "string", value: out });
      }
      if (c === "\\") {
        if (this.index >= this.source.length) {
          return Result.err(invalidSieve(start, "unterminated string"));
        }
        out += this.advance();
      } else if (c === "\r" && this.peek() === "\n") {
        // Line breaks inside quoted strings are kept as CRLF.
        out += "\r";
      } else if (c === "\n") {
        out += out.endsWith("\r") ? "\n" : "\r\n";
      } else {
        out += c;
      }
    }
  }

  /**
   * RFC 5228 §2.4.2 multi-line literal: `text:` then optional white space and a hash comment, a
   * line break, lines up to a line holding a single ".", with dot-stuffing removed. Lines are
   * joined with CRLF.
   */
  private multiLineString(start: Position): Result<Token, InvalidSieve> {
    while (this.peek() === " " || this.peek() === "\t") {
      this.advance();
    }
    if (this.peek() === "#") {
      while (this.index < this.source.length && this.peek() !== "\n") {
        this.advance();
      }
    }
    if (this.peek() === "\r" && this.peek(1) === "\n") {
      this.advance();
    }
    if (this.peek() !== "\n") {
      return Result.err(
        invalidSieve(this.position(), "expected a line break after 'text:'")
      );
    }
    this.advance();
    let out = "";
    for (;;) {
      if (this.index >= this.source.length) {
        return Result.err(
          invalidSieve(start, "unterminated multi-line string")
        );
      }
      let line = "";
      while (this.index < this.source.length && this.peek() !== "\n") {
        line += this.advance();
      }
      const atEnd = this.index >= this.source.length;
      if (!atEnd) {
        this.advance();
      }
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      if (line === ".") {
        return Result.ok({ ...start, type: "string", value: out });
      }
      if (atEnd) {
        return Result.err(
          invalidSieve(start, "unterminated multi-line string")
        );
      }
      out += `${line.startsWith(".") ? line.slice(1) : line}\r\n`;
    }
  }
}

export const tokenize = (source: string): Result<Token[], InvalidSieve> =>
  new Lexer(source).run();

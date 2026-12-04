// A strict single mailbox (RFC 5322 §3.4 `mailbox`, with RFC 6532 UTF-8), for the submission
// checks on From, Sender and Resent-*: exactly one mailbox, no group, nothing after it.

import type { MailAddress } from "@cubby/model";

import { decodeWords } from "./rfc2047";

const ATEXT = /[\w!#$%&'*+\-/=?^`{|}~\u0080-\u{10FFFF}]/u;
const QTEXT = /[!#-[\]-~\u0080-\u{10FFFF}]/u;
const DTEXT = /[!-Z^-~]/u;
const WSP = /[ \t\r\n]/u;

/** A cursor over the value; every step returns the next position, or -1 on a syntax error. */
class Cursor {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  at(i: number): string {
    return this.text[i] ?? "";
  }

  /** Skips folding white space and (nested) comments. */
  cfws(start: number): number {
    let i = start;
    for (;;) {
      while (WSP.test(this.at(i))) {
        i += 1;
      }
      if (this.at(i) !== "(") {
        return i;
      }
      let depth = 0;
      do {
        const c = this.at(i);
        if (c === "") {
          return -1;
        }
        if (c === "\\") {
          i += 1;
        } else if (c === "(") {
          depth += 1;
        } else if (c === ")") {
          depth -= 1;
        }
        i += 1;
      } while (depth > 0);
    }
  }

  /** One or more atext characters; with `dots`, also `.` (dot-atom, or obs-phrase words). */
  atom(start: number, dots: boolean): number {
    const allowed = (c: string): boolean =>
      ATEXT.test(c) || (dots && c === ".");
    let i = start;
    while (allowed(this.at(i))) {
      i += 1;
    }
    return i === start ? -1 : i;
  }

  dotAtom(start: number): number {
    const end = this.atom(start, true);
    if (end === -1) {
      return -1;
    }
    const value = this.text.slice(start, end);
    return value.startsWith(".") || value.endsWith(".") || value.includes("..")
      ? -1
      : end;
  }

  quoted(start: number): number {
    if (this.at(start) !== '"') {
      return -1;
    }
    let i = start + 1;
    for (;;) {
      const c = this.at(i);
      if (c === '"') {
        return i + 1;
      }
      if (c === "\\" && this.at(i + 1) !== "") {
        i += 2;
      } else if (QTEXT.test(c) || WSP.test(c)) {
        i += 1;
      } else {
        return -1;
      }
    }
  }

  domainLiteral(start: number): number {
    if (this.at(start) !== "[") {
      return -1;
    }
    let i = start + 1;
    while (DTEXT.test(this.at(i)) || WSP.test(this.at(i))) {
      i += 1;
    }
    return this.at(i) === "]" ? i + 1 : -1;
  }

  /** addr-spec; returns the end and the address as written, without surrounding CFWS. */
  addrSpec(start: number): { end: number; email: string } | null {
    const localStart = this.cfws(start);
    if (localStart === -1) {
      return null;
    }
    let localEnd = this.dotAtom(localStart);
    if (localEnd === -1) {
      localEnd = this.quoted(localStart);
    }
    const at = localEnd === -1 ? -1 : this.cfws(localEnd);
    if (at === -1 || this.at(at) !== "@") {
      return null;
    }
    const domainStart = this.cfws(at + 1);
    if (domainStart === -1) {
      return null;
    }
    let domainEnd = this.dotAtom(domainStart);
    if (domainEnd === -1) {
      domainEnd = this.domainLiteral(domainStart);
    }
    const end = domainEnd === -1 ? -1 : this.cfws(domainEnd);
    if (end === -1) {
      return null;
    }
    return {
      email: `${this.text.slice(localStart, localEnd)}@${this.text.slice(domainStart, domainEnd)}`,
      end,
    };
  }

  /** display-name words (atoms with obs-phrase dots, or quoted strings), possibly none. */
  phrase(start: number): { end: number; words: string[] } | null {
    const words: string[] = [];
    let i = this.cfws(start);
    while (i !== -1) {
      let end = this.atom(i, true);
      if (end === -1) {
        end = this.quoted(i);
      }
      if (end === -1) {
        return { end: i, words };
      }
      const word = this.text.slice(i, end);
      words.push(
        word.startsWith('"')
          ? word.slice(1, -1).replaceAll(/\\(?<c>.)/gu, "$<c>")
          : word
      );
      i = this.cfws(end);
    }
    return null;
  }
}

/**
 * Parses a field value that must hold exactly one mailbox: `addr-spec` or
 * `[display-name] <addr-spec>`, with comments and folding white space. Groups, a second
 * address or anything after the mailbox give null. Encoded-word display names are decoded.
 */
export const parseMailbox = (value: string): MailAddress | null => {
  const cursor = new Cursor(value);
  const bare = cursor.addrSpec(0);
  if (bare && bare.end === value.length) {
    return { email: bare.email, name: null };
  }
  const phrase = cursor.phrase(0);
  if (!phrase || cursor.at(phrase.end) !== "<") {
    return null;
  }
  const inner = cursor.addrSpec(phrase.end + 1);
  if (!inner || cursor.at(inner.end) !== ">") {
    return null;
  }
  if (cursor.cfws(inner.end + 1) !== value.length) {
    return null;
  }
  const name = decodeWords(phrase.words.join(" ")).trim();
  return { email: inner.email, name: name === "" ? null : name };
};

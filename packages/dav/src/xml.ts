// A bounded, namespace-aware XML parser for DAV request bodies (ADR 0061). It reads UTF-8 only,
// resolves every prefix to its namespace, and refuses a DOCTYPE and with it every entity beyond the
// five predefined ones. The body, the depth and the element count are capped (`LIMITS`), and the
// meter counts the characters it examines, so a test can show the work linear in the input.
import { Result } from "@cubby/result";

import { DavLimitExceeded, MalformedXml } from "./errors";
import { LIMITS } from "./limits";
import { NS } from "./names";
import type { Name } from "./names";

/** An attribute by its expanded name; an unprefixed attribute is in no namespace (""). */
export interface XmlAttribute extends Name {
  readonly value: string;
}

/**
 * An element by its expanded name. Adjacent text, CDATA and character references are one string
 * child; comments and processing instructions are dropped. Whitespace between elements is kept.
 */
export interface XmlElement extends Name {
  readonly attributes: readonly XmlAttribute[];
  readonly children: readonly XmlNode[];
}

export type XmlNode = XmlElement | string;

/** Characters the parser examined, across every pass over the body. */
export interface XmlMeter {
  work: number;
}

/** Bound to the `xmlns` prefix; no element or attribute may be in it, and no prefix bound to it. */
const XMLNS = "http://www.w3.org/2000/xmlns/";

/** Character references and entity names are short; a longer run before `;` is malformed. */
const MAX_REFERENCE = 12;

const PREDEFINED: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["apos", "'"],
  ["gt", ">"],
  ["lt", "<"],
  ["quot", '"'],
]);

const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;

/** The code point at `at`, or -1 past the end. Scanning steps by code unit; every check is on ASCII or a whole range. */
const codeAt = (s: string, at: number): number => s.codePointAt(at) ?? -1;

const isWhitespace = (c: number): boolean =>
  c === SPACE || c === LF || c === TAB || c === CR;

/** XML 1.0's Char production, given whole code points. */
const isXmlChar = (c: number): boolean =>
  c === TAB ||
  c === LF ||
  c === CR ||
  (c >= SPACE && c <= 0xd7_ff) ||
  (c >= 0xe0_00 && c <= 0xff_fd) ||
  (c >= 0x1_00_00 && c <= 0x10_ff_ff);

/** XML 1.0's NameStartChar, with every non-ASCII character from U+00C0 accepted but × and ÷. */
const isNameStart = (c: number): boolean =>
  (c >= 0x61 && c <= 0x7a) ||
  (c >= 0x41 && c <= 0x5a) ||
  c === 0x5f ||
  c === 0x3a ||
  (c >= 0xc0 && c !== 0xd7 && c !== 0xf7);

/** XML 1.0's NameChar, with every non-ASCII character accepted. */
const isNameChar = (c: number): boolean =>
  isNameStart(c) ||
  (c >= 0x30 && c <= 0x39) ||
  c === 0x2d ||
  c === 0x2e ||
  c >= 0x80;

interface RawAttribute {
  readonly qname: string;
  readonly value: string;
}

interface Frame {
  readonly qname: string;
  readonly ns: string;
  readonly name: string;
  readonly attributes: XmlAttribute[];
  readonly children: XmlNode[];
  /** Prefixes this element declared, unbound when it closes. */
  readonly declared: string[];
  /** Character data not yet made a child. */
  readonly text: string[];
}

/** Makes the character data read so far one text child. */
const flush = (frame: Frame): void => {
  if (frame.text.length > 0) {
    const text = frame.text.join("");
    frame.text.length = 0;
    if (text !== "") {
      frame.children.push(text);
    }
  }
};

class Parser {
  private pos = 0;
  private elements = 0;
  /** Each prefix's bindings in scope, innermost last; "" is the default namespace. */
  private readonly bindings = new Map<string, string[]>([["xml", [NS.xml]]]);
  private readonly s: string;
  private readonly meter: XmlMeter;

  constructor(s: string, meter: XmlMeter) {
    this.s = s;
    this.meter = meter;
  }

  document(): XmlElement {
    if (this.s.startsWith("<?xml", 0) && this.isSpaceAt(5)) {
      this.declaration();
    }
    this.misc();
    if (this.s.startsWith("<!DOCTYPE", this.pos)) {
      this.fail("a DOCTYPE is not accepted");
    }
    if (!this.s.startsWith("<", this.pos)) {
      this.fail("no root element");
    }
    const root = this.root();
    this.misc();
    if (this.pos < this.s.length) {
      this.fail("content after the root element");
    }
    return root;
  }

  private code(at: number): number {
    return codeAt(this.s, at);
  }

  private fail(description: string): never {
    throw new MalformedXml({ description, offset: this.pos });
  }

  private isSpaceAt(at: number): boolean {
    return isWhitespace(this.code(at));
  }

  /** Skips whitespace and reports whether there was any. */
  private skipSpace(): boolean {
    const start = this.pos;
    while (this.pos < this.s.length && this.isSpaceAt(this.pos)) {
      this.pos += 1;
    }
    this.meter.work += this.pos - start + 1;
    return this.pos > start;
  }

  /** The index of `token` at or after `from`, or a failure naming what is unterminated. */
  private find(token: string, from: number, what: string): number {
    const at = this.s.indexOf(token, from);
    if (at === -1) {
      this.meter.work += this.s.length - from;
      this.fail(`unterminated ${what}`);
    }
    this.meter.work += at - from + token.length;
    return at;
  }

  /** The XML declaration: version 1.x, and UTF-8 if an encoding is named. */
  private declaration(): void {
    const end = this.find("?>", 5, "XML declaration");
    const text = this.s.slice(5, end);
    this.meter.work += text.length;
    if (!/^\s+version\s*=\s*(?:"1\.\d+"|'1\.\d+')/u.test(text)) {
      this.fail("the XML declaration must name version 1.x");
    }
    const encoding = /\sencoding\s*=\s*(?:"(?<d>[^"]*)"|'(?<s>[^']*)')/u.exec(
      text
    );
    const name = encoding?.groups?.d ?? encoding?.groups?.s;
    if (name !== undefined && name.toLowerCase() !== "utf-8") {
      this.fail("the body must be UTF-8");
    }
    this.pos = end + 2;
  }

  /** Whitespace, comments and processing instructions, outside the root element. */
  private misc(): void {
    for (;;) {
      this.skipSpace();
      if (this.s.startsWith("<!--", this.pos)) {
        this.comment();
      } else if (this.s.startsWith("<?", this.pos)) {
        this.instruction();
      } else {
        return;
      }
    }
  }

  private comment(): void {
    const end = this.find("--", this.pos + 4, "comment");
    if (this.code(end + 2) !== 0x3e) {
      this.pos = end;
      this.fail("-- inside a comment");
    }
    this.pos = end + 3;
  }

  private instruction(): void {
    this.pos += 2;
    const target = this.name();
    if (target.toLowerCase() === "xml") {
      this.fail("an XML declaration must come first");
    }
    if (!this.s.startsWith("?>", this.pos) && !this.skipSpace()) {
      this.fail("malformed processing instruction");
    }
    this.pos = this.find("?>", this.pos, "processing instruction") + 2;
  }

  /** A Name at the position; fails when there is none. */
  private name(): string {
    const start = this.pos;
    if (this.pos >= this.s.length || !isNameStart(this.code(this.pos))) {
      this.fail("a name was expected");
    }
    this.pos += 1;
    while (this.pos < this.s.length && isNameChar(this.code(this.pos))) {
      this.pos += 1;
    }
    this.meter.work += this.pos - start;
    return this.s.slice(start, this.pos);
  }

  /** Text with the five predefined entities and character references replaced. */
  private references(raw: string, offset: number): string {
    let amp = raw.indexOf("&");
    this.meter.work += raw.length;
    if (amp === -1) {
      return raw;
    }
    const out: string[] = [];
    let from = 0;
    while (amp !== -1) {
      out.push(raw.slice(from, amp));
      let semi = amp + 1;
      while (
        semi < raw.length &&
        semi - amp <= MAX_REFERENCE &&
        codeAt(raw, semi) !== 0x3b
      ) {
        semi += 1;
      }
      this.meter.work += semi - amp;
      if (codeAt(raw, semi) !== 0x3b) {
        this.pos = offset + amp;
        this.fail("malformed reference");
      }
      out.push(this.reference(raw.slice(amp + 1, semi), offset + amp));
      from = semi + 1;
      amp = raw.indexOf("&", from);
    }
    out.push(raw.slice(from));
    return out.join("");
  }

  private reference(body: string, offset: number): string {
    const named = PREDEFINED.get(body);
    if (named !== undefined) {
      return named;
    }
    const hex = /^#x(?<d>[\da-f]+)$/iu.exec(body)?.groups?.d;
    const dec = /^#(?<d>\d+)$/u.exec(body)?.groups?.d;
    if (hex === undefined && dec === undefined) {
      this.pos = offset;
      this.fail(`the entity &${body}; is not declared`);
    }
    const code = hex === undefined ? Number(dec) : Number.parseInt(hex, 16);
    if (!isXmlChar(code)) {
      this.pos = offset;
      this.fail("a character reference to a character XML does not allow");
    }
    return String.fromCodePoint(code);
  }

  private bind(prefix: string, uri: string, declared: string[]): void {
    if (prefix === "xmlns") {
      this.fail("the xmlns prefix cannot be declared");
    }
    if ((prefix === "xml") !== (uri === NS.xml) || uri === XMLNS) {
      this.fail(
        `the namespace ${uri} cannot be bound to ${prefix || "the default"}`
      );
    }
    if (prefix !== "" && uri === "") {
      this.fail(`the prefix ${prefix} cannot be undeclared`);
    }
    const stack = this.bindings.get(prefix);
    if (stack) {
      stack.push(uri);
    } else {
      this.bindings.set(prefix, [uri]);
    }
    declared.push(prefix);
  }

  /** A QName's namespace and local name; `element` says whether an unprefixed name takes the default. */
  private resolve(qname: string, element: boolean): Name {
    const colon = qname.indexOf(":");
    if (colon === -1) {
      return {
        name: qname,
        ns: element ? (this.bindings.get("")?.at(-1) ?? "") : "",
      };
    }
    const prefix = qname.slice(0, colon);
    const name = qname.slice(colon + 1);
    if (
      prefix === "" ||
      name === "" ||
      name.includes(":") ||
      !isNameStart(codeAt(name, 0))
    ) {
      this.fail(`${qname} is not a qualified name`);
    }
    const ns = this.bindings.get(prefix)?.at(-1);
    if (ns === undefined) {
      this.fail(`the prefix ${prefix} is not declared`);
    }
    return { name, ns };
  }

  /** A start tag at `<`, its namespaces bound; `empty` for one that ends in `/>`. */
  private startTag(depth: number): { frame: Frame; empty: boolean } {
    if (depth > LIMITS.depth) {
      throw new DavLimitExceeded({ limit: "depth" });
    }
    this.elements += 1;
    if (this.elements > LIMITS.elements) {
      throw new DavLimitExceeded({ limit: "elements" });
    }
    this.pos += 1;
    const qname = this.name();
    const { empty, raw } = this.rawAttributes();
    const declared = this.declare(raw);
    const { name, ns } = this.resolve(qname, true);
    if (ns === XMLNS) {
      this.fail("no element is in the xmlns namespace");
    }
    return {
      empty,
      frame: {
        attributes: this.attributes(raw),
        children: [],
        declared,
        name,
        ns,
        qname,
        text: [],
      },
    };
  }

  /** The attributes of a start tag as written, up to its `>` or `/>`. */
  private rawAttributes(): { empty: boolean; raw: RawAttribute[] } {
    const raw: RawAttribute[] = [];
    const seen = new Set<string>();
    for (;;) {
      const space = this.skipSpace();
      if (this.s.startsWith("/>", this.pos)) {
        this.pos += 2;
        return { empty: true, raw };
      }
      if (this.s.startsWith(">", this.pos)) {
        this.pos += 1;
        return { empty: false, raw };
      }
      if (!space) {
        this.fail("whitespace, > or /> was expected");
      }
      raw.push(this.attribute(seen));
    }
  }

  /** Binds the namespace declarations among `raw`, returning the prefixes bound. */
  private declare(raw: readonly RawAttribute[]): string[] {
    const declared: string[] = [];
    for (const a of raw) {
      if (a.qname === "xmlns") {
        this.bind("", a.value, declared);
      } else if (a.qname.startsWith("xmlns:")) {
        this.bind(a.qname.slice(6), a.value, declared);
      }
    }
    return declared;
  }

  /** The attributes but the namespace declarations, by expanded name, none repeated. */
  private attributes(raw: readonly RawAttribute[]): XmlAttribute[] {
    const attributes: XmlAttribute[] = [];
    const expanded = new Set<string>();
    for (const a of raw) {
      if (a.qname === "xmlns" || a.qname.startsWith("xmlns:")) {
        continue;
      }
      const n = this.resolve(a.qname, false);
      const key = `{${n.ns}}${n.name}`;
      if (expanded.has(key)) {
        this.fail(`the attribute ${key} is repeated`);
      }
      expanded.add(key);
      attributes.push({ name: n.name, ns: n.ns, value: a.value });
    }
    return attributes;
  }

  private attribute(seen: Set<string>): RawAttribute {
    const qname = this.name();
    if (seen.has(qname)) {
      this.fail(`the attribute ${qname} is repeated`);
    }
    seen.add(qname);
    this.skipSpace();
    if (this.code(this.pos) !== 0x3d) {
      this.fail("= was expected");
    }
    this.pos += 1;
    this.skipSpace();
    const quote = this.s[this.pos];
    if (quote !== '"' && quote !== "'") {
      this.fail("a quoted attribute value was expected");
    }
    const start = this.pos + 1;
    const end = this.find(quote, start, "attribute value");
    const literal = this.s.slice(start, end);
    if (literal.includes("<")) {
      this.pos = start + literal.indexOf("<");
      this.fail("< inside an attribute value");
    }
    this.meter.work += literal.length;
    // Attribute-value normalization (XML 1.0 §3.3.3): literal whitespace is a space, while a
    // character reference keeps the character it names. Line ends are LF by now.
    const value = this.references(literal.replaceAll(/[\t\n]/gu, " "), start);
    this.pos = end + 1;
    return { qname, value };
  }

  private endTag(frame: Frame): void {
    this.pos += 2;
    const qname = this.name();
    this.skipSpace();
    if (qname !== frame.qname || this.code(this.pos) !== 0x3e) {
      this.fail(`</${frame.qname}> was expected`);
    }
    this.pos += 1;
  }

  /** The root element and everything in it, read without recursion. */
  private root(): XmlElement {
    const stack: Frame[] = [];
    let done = this.open(stack);
    while (!done) {
      done = this.next(stack);
    }
    return done;
  }

  /** Opens the start tag at the position; returns the element if it is the root and empty. */
  private open(stack: Frame[]): XmlElement | null {
    const { empty, frame } = this.startTag(stack.length + 1);
    stack.push(frame);
    return empty ? this.closeInnermost(stack) : null;
  }

  /**
   * Closes the innermost element and adds it to its parent, after the parent's text so far;
   * returns it if it is the root.
   */
  private closeInnermost(stack: Frame[]): XmlElement | null {
    const frame = stack.pop();
    if (!frame) {
      throw new Error("dav xml: closed an element that was not open");
    }
    flush(frame);
    for (const prefix of frame.declared) {
      this.bindings.get(prefix)?.pop();
    }
    const done: XmlElement = {
      attributes: frame.attributes,
      children: frame.children,
      name: frame.name,
      ns: frame.ns,
    };
    const parent = stack.at(-1);
    if (!parent) {
      return done;
    }
    flush(parent);
    parent.children.push(done);
    return null;
  }

  /** Reads the innermost element's text and the markup after it; returns the root once it closes. */
  private next(stack: Frame[]): XmlElement | null {
    const top = stack.at(-1);
    if (!top) {
      throw new Error("dav xml: content read with no open element");
    }
    this.text(top);
    if (this.s.startsWith("</", this.pos)) {
      this.endTag(top);
      return this.closeInnermost(stack);
    }
    if (this.s.startsWith("<!--", this.pos)) {
      this.comment();
    } else if (this.s.startsWith("<![CDATA[", this.pos)) {
      const close = this.find("]]>", this.pos + 9, "CDATA section");
      top.text.push(this.s.slice(this.pos + 9, close));
      this.pos = close + 3;
    } else if (this.s.startsWith("<?", this.pos)) {
      this.instruction();
    } else if (this.s.startsWith("<!", this.pos)) {
      this.fail("unexpected markup");
    } else {
      return this.open(stack);
    }
    return null;
  }

  /** Character data up to the next `<`, which must come before the end. */
  private text(top: Frame): void {
    const lt = this.s.indexOf("<", this.pos);
    const end = lt === -1 ? this.s.length : lt;
    this.meter.work += end - this.pos;
    if (end > this.pos) {
      top.text.push(this.references(this.s.slice(this.pos, end), this.pos));
      this.pos = end;
    }
    if (lt === -1) {
      this.fail(`<${top.qname}> is not closed`);
    }
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/** The decoded body with line ends made LF, or the offset of a character XML does not allow. */
const prepare = (
  body: Uint8Array,
  meter: XmlMeter
): Result<string, MalformedXml> => {
  let text: string;
  try {
    text = decoder.decode(body);
  } catch {
    return Result.err(
      new MalformedXml({ description: "the body is not UTF-8", offset: 0 })
    );
  }
  meter.work += body.length;
  if (text.includes("\r")) {
    text = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
    meter.work += 2 * text.length;
  }
  for (let i = 0; i < text.length; i += 1) {
    const c = codeAt(text, i);
    // The decoder leaves no lone surrogate, so only the controls and U+FFFE and U+FFFF remain.
    if (
      (c < SPACE && c !== TAB && c !== LF) ||
      c === 0xff_fe ||
      c === 0xff_ff
    ) {
      return Result.err(
        new MalformedXml({
          description: "a character XML does not allow",
          offset: i,
        })
      );
    }
  }
  meter.work += text.length;
  return Result.ok(text);
};

/**
 * Parses a DAV request body to its root element. An empty body is malformed here; the methods
 * that allow one (PROPFIND, MKCALENDAR) check for it before parsing.
 */
export const parseXml = (
  body: Uint8Array,
  counter?: XmlMeter
): Result<XmlElement, DavLimitExceeded | MalformedXml> => {
  const meter = counter ?? { work: 0 };
  if (body.length > LIMITS.body) {
    return Result.err(new DavLimitExceeded({ limit: "body" }));
  }
  const text = prepare(body, meter);
  if (text.isErr()) {
    return Result.err(text.error);
  }
  try {
    return Result.ok(new Parser(text.value, meter).document());
  } catch (error) {
    if (error instanceof MalformedXml || error instanceof DavLimitExceeded) {
      return Result.err(error);
    }
    throw error;
  }
};

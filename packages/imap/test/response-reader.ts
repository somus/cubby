// A strict reader of response data, as a client parses it, and the RFC 9051 grammar of `body` and
// `envelope` checked over what it reads. Test-only: it throws on anything the grammar does not allow.

export type Value =
  | { kind: "atom"; text: string }
  | { kind: "string"; bytes: Uint8Array }
  | { kind: "list"; items: Value[]; adjacent: boolean[] };

const ATOM_SPECIAL = new Set([...'(){ %*"\\]'].map((c) => c.codePointAt(0)));

interface Read {
  value: Value;
  end: number;
}

/** A parenthesised list at `pos`; lists may follow lists with no SP, as `1*body` does. */
const readList = (b: Uint8Array, pos: number): Read => {
  const items: Value[] = [];
  const adjacent: boolean[] = [];
  let i = pos + 1;
  if (b[i] === 0x29) {
    return { end: i + 1, value: { adjacent, items, kind: "list" } };
  }
  for (;;) {
    // oxlint-disable-next-line no-use-before-define -- lists nest
    const item = readValue(b, i);
    items.push(item.value);
    i = item.end;
    if (b[i] === 0x29) {
      return { end: i + 1, value: { adjacent, items, kind: "list" } };
    }
    if (b[i] === 0x20) {
      adjacent.push(false);
      i += 1;
    } else if (b[i] === 0x28 && item.value.kind === "list") {
      adjacent.push(true);
    } else {
      throw new Error(`SP or ) expected at ${i}`);
    }
  }
};

/** A quoted string at `pos`: no CR, LF or NUL, and only `\"` and `\\` escaped. */
const NOT_QUOTED = new Set([undefined, 0x0d, 0x0a, 0]);

/** The byte a quoted string holds at `i`, and how many bytes it took: 2 for an escape. */
const quotedByte = (b: Uint8Array, i: number): [number, number] => {
  const d = b[i];
  if (NOT_QUOTED.has(d)) {
    throw new Error(`bad quoted string at ${i}`);
  }
  if (d !== 0x5c) {
    return [d as number, 1];
  }
  const e = b[i + 1];
  if (e !== 0x22 && e !== 0x5c) {
    throw new Error(`bad escape at ${i}`);
  }
  return [e, 2];
};

const readQuoted = (b: Uint8Array, pos: number): Read => {
  const out: number[] = [];
  let i = pos + 1;
  while (b[i] !== 0x22) {
    const [byte, taken] = quotedByte(b, i);
    out.push(byte);
    i += taken;
  }
  return {
    end: i + 1,
    value: { bytes: Uint8Array.from(out), kind: "string" },
  };
};

/** A literal `{n}` CRLF and its n bytes at `pos`. */
const readLiteral = (b: Uint8Array, pos: number): Read => {
  const close = b.indexOf(0x7d, pos);
  const size = Number(new TextDecoder().decode(b.subarray(pos + 1, close)));
  if (
    !Number.isInteger(size) ||
    b[close + 1] !== 0x0d ||
    b[close + 2] !== 0x0a
  ) {
    throw new Error(`bad literal at ${pos}`);
  }
  const start = close + 3;
  if (start + size > b.length) {
    throw new Error("literal past the end");
  }
  return {
    end: start + size,
    value: { bytes: b.slice(start, start + size), kind: "string" },
  };
};

const isAtomChar = (c: number | undefined): boolean =>
  c !== undefined && c > 0x20 && c < 0x7f && !ATOM_SPECIAL.has(c);

/** Reads one value at `pos`; returns it and where it ends. */
const readValue = (b: Uint8Array, pos: number): Read => {
  const c = b[pos];
  if (c === 0x28) {
    return readList(b, pos);
  }
  if (c === 0x22) {
    return readQuoted(b, pos);
  }
  if (c === 0x7b) {
    return readLiteral(b, pos);
  }
  let i = pos;
  while (isAtomChar(b[i])) {
    i += 1;
  }
  if (i === pos) {
    throw new Error(`value expected at ${pos}`);
  }
  return {
    end: i,
    value: { kind: "atom", text: new TextDecoder().decode(b.subarray(pos, i)) },
  };
};

/** Reads `* <n> FETCH (...)` CRLF, the whole of `b`, into the FETCH list. */
export const readFetch = (b: Uint8Array): Value[] => {
  const head = new TextEncoder().encode("* 1 FETCH ");
  if (!head.every((x, i) => b[i] === x)) {
    throw new Error("not a FETCH response");
  }
  const { value, end } = readValue(b, head.length);
  if (
    end !== b.length - 2 ||
    b[end] !== 0x0d ||
    b[end + 1] !== 0x0a ||
    value.kind !== "list"
  ) {
    throw new Error("the response does not end its line after the list");
  }
  return value.items;
};

const isNil = (v: Value | undefined): boolean =>
  v?.kind === "atom" && v.text === "NIL";
const isString = (v: Value | undefined): boolean => v?.kind === "string";
const isNstring = (v: Value | undefined): boolean => isNil(v) || isString(v);
const isNumber = (v: Value | undefined): boolean =>
  v?.kind === "atom" && /^\d+$/u.test(v.text);
const text = (v: Value | undefined): string =>
  v?.kind === "string" ? new TextDecoder().decode(v.bytes).toUpperCase() : "";

const assert = (ok: boolean, what: string): void => {
  if (!ok) {
    throw new Error(what);
  }
};

const checkParams = (v: Value | undefined): void => {
  if (isNil(v)) {
    return;
  }
  assert(
    v?.kind === "list" && v.items.length > 0 && v.items.length % 2 === 0,
    "body-fld-param"
  );
  if (v?.kind === "list") {
    assert(v.items.every(isString), "body-fld-param strings");
  }
};

const isStringList = (v: Value | undefined): boolean =>
  v?.kind === "list" && v.items.length > 0 && v.items.every(isString);

const checkDisposition = (dsp: Value | undefined): void => {
  if (isNil(dsp)) {
    return;
  }
  assert(
    dsp?.kind === "list" && dsp.items.length === 2 && isString(dsp.items[0]),
    "body-fld-dsp"
  );
  checkParams(dsp?.kind === "list" ? dsp.items[1] : undefined);
};

const checkExtension = (items: Value[], at: number): void => {
  checkDisposition(items[at]);
  const lang = items[at + 1];
  assert(isNstring(lang) || isStringList(lang), "body-fld-lang");
  assert(isNstring(items[at + 2]), "body-fld-loc");
  assert(items.length === at + 3, "body extension length");
};

/** A list of `1*address` or NIL. */
const checkAddresses = (v: Value | undefined): void => {
  if (isNil(v)) {
    return;
  }
  assert(v?.kind === "list" && v.items.length > 0, "address list");
  if (v?.kind !== "list") {
    return;
  }
  assert(v.adjacent.every(Boolean), "addresses without SP between them");
  for (const a of v.items) {
    assert(
      a.kind === "list" && a.items.length === 4 && a.items.every(isNstring),
      "address"
    );
  }
};

export const checkEnvelope = (v: Value | undefined): void => {
  assert(v?.kind === "list" && v.items.length === 10, "envelope");
  if (v?.kind !== "list") {
    return;
  }
  const [date, subject, ...rest] = v.items;
  assert(isNstring(date) && isNstring(subject), "env-date, env-subject");
  for (const list of rest.slice(0, 6)) {
    checkAddresses(list);
  }
  assert(
    isNstring(rest[6]) && isNstring(rest[7]),
    "env-in-reply-to, env-message-id"
  );
};

/** Checks a `body` as BODYSTRUCTURE (`extended`) or BODY gives it. */
export const checkBody = (v: Value | undefined, extended: boolean): void => {
  assert(v?.kind === "list", "body");
  if (v?.kind !== "list") {
    return;
  }
  const { items, adjacent } = v;
  if (items[0]?.kind === "list") {
    let n = 0;
    while (items[n]?.kind === "list") {
      checkBody(items[n], extended);
      n += 1;
    }
    assert(adjacent.slice(0, n - 1).every(Boolean), "1*body without SP");
    assert(isString(items[n]), "media-subtype");
    if (extended) {
      checkParams(items[n + 1]);
      checkExtension(items, n + 2);
    } else {
      assert(items.length === n + 1, "multipart BODY length");
    }
    return;
  }
  assert(
    adjacent.every((a) => !a),
    "SP between body fields"
  );
  const [type, subtype, params, id, desc, enc, octets] = items;
  assert(isString(type) && isString(subtype), "media type");
  checkParams(params);
  assert(
    isNstring(id) && isNstring(desc) && isString(enc) && isNumber(octets),
    "body-fields"
  );
  let at = 7;
  if (text(type) === "MESSAGE" && text(subtype) === "RFC822") {
    checkEnvelope(items[7]);
    checkBody(items[8], extended);
    assert(isNumber(items[9]), "body-fld-lines");
    at = 10;
  } else if (text(type) === "TEXT") {
    assert(isNumber(items[7]), "body-fld-lines");
    at = 8;
  }
  if (extended) {
    assert(isNstring(items[at]), "body-fld-md5");
    checkExtension(items, at + 1);
  } else {
    assert(items.length === at, "BODY length");
  }
};

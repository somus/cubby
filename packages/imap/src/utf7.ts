/* oxlint-disable no-bitwise, unicorn/prefer-code-point -- modified base64 is bit manipulation over UTF-16 code units, not code points */
// Modified UTF-7 for Mailbox names (RFC 3501 §5.1.3), which rev1 clients see; names are UTF-8
// in the store. Printable US-ASCII but `&` stands for itself, `&` is `&-`, and every other run
// of UTF-16 code units is `&` + base64 of their big-endian bytes, with `,` for `/` and no
// padding, + `-`.

const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+,";

const VALUE: ReadonlyMap<string, number> = new Map(
  [...ALPHABET].map((c, i): [string, number] => [c, i])
);

const printable = (unit: number): boolean => unit >= 0x20 && unit <= 0x7e;

const encodeRun = (units: readonly number[]): string => {
  let out = "&";
  let bits = 0;
  let count = 0;
  for (const unit of units) {
    bits = (bits << 16) | unit;
    count += 16;
    while (count >= 6) {
      count -= 6;
      out += ALPHABET[(bits >>> count) & 63];
    }
    bits &= (1 << count) - 1;
  }
  if (count > 0) {
    out += ALPHABET[(bits << (6 - count)) & 63];
  }
  return `${out}-`;
};

/** A Mailbox name in modified UTF-7. */
export const encodeMailboxName = (name: string): string => {
  let out = "";
  let run: number[] = [];
  for (let i = 0; i < name.length; i += 1) {
    const unit = name.charCodeAt(i);
    if (printable(unit)) {
      if (run.length > 0) {
        out += encodeRun(run);
        run = [];
      }
      out += unit === 0x26 ? "&-" : name[i];
    } else {
      run.push(unit);
    }
  }
  return run.length > 0 ? out + encodeRun(run) : out;
};

/** The code units of one shift's base64, or null when it is not the canonical form. */
const decodeRun = (text: string): number[] | null => {
  const units: number[] = [];
  let bits = 0;
  let count = 0;
  for (const c of text) {
    const value = VALUE.get(c);
    if (value === undefined) {
      return null;
    }
    bits = ((bits << 6) | value) & 0x3f_ff_ff;
    count += 6;
    if (count >= 16) {
      count -= 16;
      const unit = (bits >>> count) & 0xff_ff;
      if (printable(unit)) {
        return null;
      }
      units.push(unit);
    }
  }
  // Leftover bits are padding: fewer than six, all zero.
  if (count >= 6 || (bits & ((1 << count) - 1)) !== 0 || units.length === 0) {
    return null;
  }
  return units;
};

/** Whether code units pair every surrogate. */
const wellFormed = (units: readonly number[]): boolean => {
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i] as number;
    if (unit >= 0xd8_00 && unit <= 0xdb_ff) {
      const next = units[i + 1];
      if (next === undefined || next < 0xdc_00 || next > 0xdf_ff) {
        return false;
      }
      i += 1;
    } else if (unit >= 0xdc_00 && unit <= 0xdf_ff) {
      return false;
    }
  }
  return true;
};

/** One shift's text decoded, or null when it is not the canonical form of a shift. */
const decodeShift = (text: string): string | null => {
  const units = decodeRun(text);
  if (units === null || !wellFormed(units)) {
    return null;
  }
  let out = "";
  for (const unit of units) {
    out += String.fromCharCode(unit);
  }
  return out;
};

const PRINTABLE = /^[\u0020-\u007E]*$/u;
/** A run without `&`, a shift `&...-`, or a lone `&` that is never closed. */
const TOKEN = /[^&]+|&[^-]*-|&/gu;

/**
 * A modified UTF-7 name decoded; null when it is not the canonical encoding of a name: a byte
 * outside printable US-ASCII, an unterminated or empty shift, a shifted printable character, two
 * adjacent shifts, non-zero padding or an unpaired surrogate.
 */
export const decodeMailboxName = (text: string): string | null => {
  if (!PRINTABLE.test(text)) {
    return null;
  }
  let out = "";
  let afterShift = false;
  for (const [token] of text.matchAll(TOKEN)) {
    const shift = token.startsWith("&") && token !== "&-";
    const piece = shift
      ? decodeShift(token.slice(1, -1))
      : token.replace("&-", "&");
    if (piece === null || (shift && afterShift)) {
      return null;
    }
    out += piece;
    afterShift = shift;
  }
  return out;
};

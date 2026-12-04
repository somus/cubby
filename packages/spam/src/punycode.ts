// RFC 3492 Punycode for single domain labels. Used to move domains between their
// ASCII (xn--) form, which DNS and the stores use, and their Unicode form, which the
// confusables skeleton needs.

const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;
const MAX_CODE_POINT = 0x10_ff_ff;

const adapt = (delta: number, points: number, first: boolean): number => {
  let d = first ? Math.floor(delta / DAMP) : Math.floor(delta / 2);
  d += Math.floor(d / points);
  let k = 0;
  while (d > Math.floor(((BASE - T_MIN) * T_MAX) / 2)) {
    d = Math.floor(d / (BASE - T_MIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - T_MIN + 1) * d) / (d + SKEW));
};

const digitValue = (code: number): number => {
  if (code >= 48 && code <= 57) {
    return code - 22;
  }
  if (code >= 65 && code <= 90) {
    return code - 65;
  }
  if (code >= 97 && code <= 122) {
    return code - 97;
  }
  return BASE;
};

const digitChar = (digit: number): string =>
  String.fromCodePoint(digit < 26 ? digit + 97 : digit + 22);

const threshold = (k: number, bias: number): number => {
  if (k <= bias) {
    return T_MIN;
  }
  if (k >= bias + T_MAX) {
    return T_MAX;
  }
  return k - bias;
};

/** Decodes the part after `xn--`; null when it is not valid Punycode. */
export const decodeLabel = (input: string): string | null => {
  const output: number[] = [];
  const basicEnd = input.lastIndexOf("-");
  for (let j = 0; j < Math.max(basicEnd, 0); j += 1) {
    const code = input.codePointAt(j) ?? 0;
    if (code >= 0x80) {
      return null;
    }
    output.push(code);
  }
  let n = INITIAL_N;
  let bias = INITIAL_BIAS;
  let i = 0;
  // Decoding starts after the last delimiter, even one at position 0 (-1 when none).
  let pos = basicEnd + 1;
  while (pos < input.length) {
    const oldI = i;
    let w = 1;
    for (let k = BASE; ; k += BASE) {
      if (pos >= input.length) {
        return null;
      }
      const digit = digitValue(input.codePointAt(pos) ?? 0);
      pos += 1;
      if (digit >= BASE) {
        return null;
      }
      i += digit * w;
      const t = threshold(k, bias);
      if (digit < t) {
        break;
      }
      w *= BASE - t;
      if (i > MAX_CODE_POINT * 64) {
        return null;
      }
    }
    const length = output.length + 1;
    bias = adapt(i - oldI, length, oldI === 0);
    n += Math.floor(i / length);
    i %= length;
    if (n > MAX_CODE_POINT) {
      return null;
    }
    output.splice(i, 0, n);
    i += 1;
  }
  return String.fromCodePoint(...output);
};

/** Encodes one Unicode label to the part after `xn--`. */
export const encodeLabel = (label: string): string => {
  const points = [...label].map((c) => c.codePointAt(0) ?? 0);
  let output = points
    .filter((c) => c < 0x80)
    .map((c) => String.fromCodePoint(c))
    .join("");
  const basicLength = output.length;
  let handled = basicLength;
  if (basicLength > 0) {
    output += "-";
  }
  let n = INITIAL_N;
  let delta = 0;
  let bias = INITIAL_BIAS;
  while (handled < points.length) {
    let next = MAX_CODE_POINT + 1;
    for (const c of points) {
      if (c >= n && c < next) {
        next = c;
      }
    }
    delta += (next - n) * (handled + 1);
    n = next;
    for (const c of points) {
      if (c < n) {
        delta += 1;
      }
      if (c === n) {
        let q = delta;
        for (let k = BASE; ; k += BASE) {
          const t = threshold(k, bias);
          if (q < t) {
            break;
          }
          output += digitChar(t + ((q - t) % (BASE - t)));
          q = Math.floor((q - t) / (BASE - t));
        }
        output += digitChar(q);
        bias = adapt(delta, handled + 1, handled === basicLength);
        delta = 0;
        handled += 1;
      }
    }
    delta += 1;
    n += 1;
  }
  return output;
};

// Small MIME builders for the generated test corpus. Nothing here parses; it only writes.

export const CRLF = "\r\n";

/** Deterministic pseudo-random bytes (Park-Miller), so fixtures are stable. */
export const bytes = (n: number, seed: number): Uint8Array => {
  const m = 2_147_483_647;
  let a = (seed % (m - 1)) + 1;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    a = (a * 48_271) % m;
    out[i] = Math.floor(a / 8_388_608) % 256;
  }
  return out;
};

export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Base64 with 76-character lines joined by CRLF. */
export const base64 = (data: Uint8Array): string => {
  let bin = "";
  for (const b of data) {
    bin += String.fromCodePoint(b);
  }
  const enc = btoa(bin);
  return (enc.match(/.{1,76}/gu) ?? []).join(CRLF);
};

/** Quoted-printable of `data`, treating CRLF (or LF) as hard line breaks. */
export const qp = (data: Uint8Array): string => {
  const lines: string[] = [];
  let line = "";
  const push = (tok: string): void => {
    if (line.length + tok.length > 75) {
      lines.push(`${line}=`);
      line = "";
    }
    line += tok;
  };
  for (let i = 0; i < data.length; i += 1) {
    const b = data[i] as number;
    if (b === 0x0d && data[i + 1] === 0x0a) {
      continue;
    }
    if (b === 0x0a) {
      lines.push(line);
      line = "";
      continue;
    }
    const next = data[i + 1];
    const trailingSpace =
      (b === 0x20 || b === 0x09) &&
      (next === undefined || next === 0x0a || next === 0x0d);
    if (b >= 0x21 && b <= 0x7e && b !== 0x3d) {
      push(String.fromCodePoint(b));
    } else if ((b === 0x20 || b === 0x09) && !trailingSpace) {
      push(String.fromCodePoint(b));
    } else {
      push(`=${b.toString(16).toUpperCase().padStart(2, "0")}`);
    }
  }
  lines.push(line);
  return lines.join(CRLF);
};

/** An entity: header lines, blank line, body. */
export const entity = (headers: readonly string[], body: string): string =>
  `${headers.join(CRLF)}${CRLF}${CRLF}${body}`;

export interface MultipartOptions {
  preamble?: string;
  epilogue?: string;
  close?: boolean;
}

/** A multipart body: parts separated by `--boundary` lines, closed unless told not to. */
export const multipartBody = (
  boundary: string,
  parts: readonly string[],
  opts: MultipartOptions = {}
): string => {
  let out = opts.preamble === undefined ? "" : `${opts.preamble}${CRLF}`;
  for (const p of parts) {
    out += `--${boundary}${CRLF}${p}${CRLF}`;
  }
  if (opts.close ?? true) {
    out += `--${boundary}--${CRLF}`;
    if (opts.epilogue !== undefined) {
      out += opts.epilogue;
    }
  }
  return out;
};

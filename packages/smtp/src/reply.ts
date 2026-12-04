// The reply serializer (RFC 5321 §4.2) with enhanced status codes (RFC 2034, RFC 3463). Reply
// text is generated, never echoed from input: a line holding anything but printable ASCII is the
// caller's bug, so it throws rather than write a reply a client could misread.
import type { CommandFailure } from "./command";
import type { DataRefusal } from "./data";

const encoder = new TextEncoder();

/** `class.subject.detail`, each up to three digits without leading zeros (RFC 3463 §2). */
const ENHANCED = /^[245]\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/u;
const TEXT = /^[ -~]+$/u;
/** RFC 5321 §4.5.3.1.5: a reply line of 512 octets with its CRLF. */
const LINE_MAX = 510;

/**
 * A reply of one line per text, every line but the last marked `-`. `enhanced` goes at the start
 * of each line (RFC 2034 §4); it is null for the greeting, EHLO's reply and 3xx replies, which
 * carry none, and must match the reply's class otherwise.
 */
export const reply = (
  code: number,
  enhanced: string | null,
  text: string | readonly string[]
): Uint8Array => {
  const lines = typeof text === "string" ? [text] : text;
  const kind = Math.floor(code / 100);
  if (
    !Number.isInteger(code) ||
    kind < 2 ||
    kind > 5 ||
    lines.length === 0 ||
    (enhanced !== null &&
      (kind === 3 || !ENHANCED.test(enhanced) || enhanced[0] !== String(kind)))
  ) {
    throw new Error(`invalid reply ${code} ${enhanced}`);
  }
  const prefix = enhanced === null ? "" : `${enhanced} `;
  let out = "";
  for (const [i, line] of lines.entries()) {
    const full = `${code}${i === lines.length - 1 ? " " : "-"}${prefix}${line}`;
    if (!TEXT.test(line) || full.length > LINE_MAX) {
      throw new Error(`invalid reply text for ${code}`);
    }
    out += `${full}\r\n`;
  }
  return encoder.encode(out);
};

/** A SASL challenge: `334` and the base64 of `text`, empty for PLAIN's (RFC 4954 §4). */
export const saslChallenge = (text: string): Uint8Array =>
  encoder.encode(`334 ${btoa(text)}\r\n`);

/** EHLO's keywords; AUTH only on a secure transport. */
export const ehloKeywords = (options: {
  auth: boolean;
  size: number;
}): string[] => [
  "PIPELINING",
  `SIZE ${options.size}`,
  "8BITMIME",
  "ENHANCEDSTATUSCODES",
  "DSN",
  ...(options.auth ? ["AUTH PLAIN LOGIN"] : []),
];

/** EHLO's reply: the server's name, then one keyword per line. */
export const ehloReply = (
  host: string,
  keywords: readonly string[]
): Uint8Array => reply(250, null, [host, ...keywords]);

/** The reply to a line that is not a command. */
export const errorReply = ({ verb, error }: CommandFailure): Uint8Array => {
  switch (error) {
    case "unknown": {
      return reply(500, "5.5.2", "Command not recognized");
    }
    case "notImplemented": {
      return reply(502, "5.5.1", "Command not implemented");
    }
    case "tooLong": {
      return verb === "AUTH"
        ? reply(500, "5.5.6", "Authentication exchange line is too long")
        : reply(500, "5.5.2", "Line too long");
    }
    case "bareCr": {
      return reply(500, "5.5.2", "Bare CR in command line");
    }
    case "syntax": {
      return reply(501, "5.5.4", "Syntax error in arguments");
    }
    case "base64": {
      return reply(501, "5.5.2", "Cannot decode the response as base64");
    }
    case "parameter": {
      return reply(555, "5.5.4", "Parameter not recognized");
    }
    case "mechanism": {
      return reply(504, "5.5.4", "Mechanism not supported");
    }
    case "badAddress": {
      return verb === "MAIL"
        ? reply(553, "5.1.7", "Bad sender address syntax")
        : reply(553, "5.1.3", "Bad recipient address syntax");
    }
    case "nonAscii": {
      return reply(553, "5.6.7", "Non-ASCII addresses are not supported");
    }
    default: {
      throw new Error(`unknown parse failure ${String(error satisfies never)}`);
    }
  }
};

/** Each refused message's reply, saying which rule it broke. */
const DATA_REFUSALS: Readonly<
  Record<DataRefusal, [code: number, enhanced: string, text: string]>
> = {
  bareCr: [554, "5.6.0", "Message has a bare CR"],
  longLine: [554, "5.6.0", "Message has a line over 64 KiB"],
  nul: [554, "5.6.0", "Message has a NUL byte"],
  size: [552, "5.3.4", "Message too big"],
  smuggling: [554, "5.6.0", "Message has a lone dot beside a bare LF"],
};

/** The reply to a refused message at the end of data. */
export const dataRefusalReply = (refusal: DataRefusal): Uint8Array =>
  reply(...DATA_REFUSALS[refusal]);

// The command grammar of RFC 5321 §4.1 for the submission server's commands, one line at a time,
// with AUTH from RFC 4954. A line arrives without its line end and trailing blanks, which the
// parser drops; verbs and keywords match in any case. Arguments a reply must never echo (NOOP's, HELP's, VRFY's) are dropped here.
import { mailParameters, rcptParameters } from "./params";
import type { MailParameters, RcptParameters } from "./params";
import { decodeBase64 } from "./sasl";

export type Command =
  /** The EHLO or HELO name, logged and never trusted. */
  | { verb: "EHLO" | "HELO"; domain: string }
  /** The initial response's bytes, empty for `=`; null when the client sent none. */
  | {
      verb: "AUTH";
      mechanism: "PLAIN" | "LOGIN";
      initialResponse: Uint8Array | null;
    }
  /** The reverse path as written, without a source route; null for `<>`. */
  | { verb: "MAIL"; from: string | null; parameters: MailParameters }
  | { verb: "RCPT"; to: string; parameters: RcptParameters }
  | { verb: "DATA" | "RSET" | "QUIT" | "NOOP" | "HELP" | "VRFY" };

export type Verb = Command["verb"];

/**
 * Why a line is not a command, each with its reply in `errorReply`: `unknown` is no command we
 * know, `notImplemented` one we refuse (EXPN, BDAT, STARTTLS and the like), `tooLong` a line past
 * its cap, `bareCr` a CR not before LF, `syntax` bad arguments, `base64` an AUTH response or
 * initial response that is not base64, `parameter` an unknown MAIL or RCPT
 * parameter, `mechanism` an AUTH mechanism other than PLAIN and LOGIN, `badAddress` a path that
 * breaks RFC 5321 §4.1.2 or names an unqualified Domain, `nonAscii` an 8-bit byte in a path
 * (SMTPUTF8 is not offered).
 */
export type CommandError =
  | "unknown"
  | "notImplemented"
  | "tooLong"
  | "bareCr"
  | "syntax"
  | "base64"
  | "parameter"
  | "mechanism"
  | "badAddress"
  | "nonAscii";

export interface CommandFailure {
  /** The command the line named, when it named one we know. */
  verb: Verb | null;
  error: CommandError;
}

const NOT_IMPLEMENTED: ReadonlySet<string> = new Set([
  "ATRN",
  "BDAT",
  "ETRN",
  "EXPN",
  "SAML",
  "SEND",
  "SOML",
  "STARTTLS",
  "TURN",
]);

const ATEXT = "A-Za-z0-9!#$%&'*+/=?^_`{|}~-";
const DOT_STRING = new RegExp(`^[${ATEXT}]+(?:\\.[${ATEXT}]+)*$`, "u");
/** `Quoted-string` with `qtextSMTP` and `quoted-pairSMTP`. */
const QUOTED = /^"(?:[ !#-[\]-~]|\\[ -~])*"$/u;
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;
const DIGITS = /^\d+$/u;
const MECHANISM = /^[A-Za-z0-9_-]{1,20}$/u;
/** The EHLO name: one word of visible ASCII. */
const EHLO_NAME = /^[!-~]{1,255}$/u;
const NON_ASCII = /[\u0080-\u00FF]/u;

/** RFC 5321 §4.5.3.1: the longest local part, Domain and path. */
const LOCAL_MAX = 64;
const DOMAIN_MAX = 255;
const PATH_MAX = 256;

/** A qualified Domain has two labels or more, and a top-level label not all digits (RFC 3696 §2). */
const isDomain = (domain: string, qualified: boolean): boolean => {
  const labels = domain.split(".");
  return (
    domain.length <= DOMAIN_MAX &&
    (!qualified || (labels.length > 1 && !DIGITS.test(labels.at(-1) ?? ""))) &&
    labels.every((label) => LABEL.test(label))
  );
};

/** `Mailbox`: a local part and a qualified Domain; address literals are refused. */
export const isMailbox = (mailbox: string): boolean => {
  const at = mailbox.lastIndexOf("@");
  const local = mailbox.slice(0, Math.max(0, at));
  return (
    at > 0 &&
    local.length <= LOCAL_MAX &&
    (DOT_STRING.test(local) || QUOTED.test(local)) &&
    isDomain(mailbox.slice(at + 1), true)
  );
};

/** The index of the `>` closing a path that opens at `start`, outside quotes; -1 if none. */
const pathEnd = (text: string, start: number): number => {
  let quoted = false;
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i];
    if (quoted && c === "\\") {
      i += 1;
    } else if (c === '"') {
      quoted = !quoted;
    } else if (c === ">" && !quoted) {
      return i;
    }
  }
  return -1;
};

/** A path's mailbox after its source route, accepted and ignored (RFC 5321 §4.1.1.3); null if invalid. */
const routedMailbox = (inner: string): string | null => {
  const colon = inner.startsWith("@") ? inner.indexOf(":") : -1;
  const route = colon === -1 ? [] : inner.slice(0, colon).split(",");
  const mailbox = inner.slice(colon + 1);
  const valid =
    inner.length + 2 <= PATH_MAX &&
    route.every((r) => r.startsWith("@") && isDomain(r.slice(1), false)) &&
    isMailbox(mailbox);
  return valid ? mailbox : null;
};

/** The words after a path: none, or SP-separated parameters. */
const parameterWords = (rest: string): string[] | null => {
  if (rest === "") {
    return [];
  }
  const words = rest.split(" ").filter((w) => w !== "");
  return rest.startsWith(" ") ? words : null;
};

/**
 * After `prefix` (`FROM:` or `TO:`, in any case), the text inside a path's brackets and the
 * words after them; null when the arguments are not a path and parameters.
 */
const bracketed = (
  args: string,
  prefix: string
): { inner: string; words: string[] } | null => {
  const text = args.slice(prefix.length);
  // A space after the colon breaks the grammar, but common clients send one.
  const start = text.search(/[^ ]/u);
  const end =
    args.slice(0, prefix.length).toUpperCase() === prefix && text[start] === "<"
      ? pathEnd(text, start)
      : -1;
  const words = end === -1 ? null : parameterWords(text.slice(end + 1));
  return words ? { inner: text.slice(start + 1, end), words } : null;
};

type Path =
  | { mailbox: string | null; words: string[] }
  | { error: "syntax" | "badAddress" | "nonAscii" };

/** `FROM:` or `TO:`, the path and its parameter words; `<>` gives a null mailbox for MAIL. */
const path = (verb: "MAIL" | "RCPT", args: string): Path => {
  const found = bracketed(args, verb === "MAIL" ? "FROM:" : "TO:");
  if (!found) {
    return { error: "syntax" };
  }
  const { inner, words } = found;
  if (NON_ASCII.test(inner)) {
    return { error: "nonAscii" };
  }
  if (inner === "" && verb === "MAIL") {
    return { mailbox: null, words };
  }
  const mailbox = routedMailbox(inner);
  return mailbox === null ? { error: "badAddress" } : { mailbox, words };
};

/** MAIL's or RCPT's arguments. */
const transaction = (
  verb: "MAIL" | "RCPT",
  args: string
): Command | CommandFailure => {
  const parsed = path(verb, args);
  if ("error" in parsed) {
    return { error: parsed.error, verb };
  }
  const read = verb === "MAIL" ? mailParameters : rcptParameters;
  const parameters = read(parsed.words);
  if (typeof parameters === "string") {
    return { error: parameters === "unknown" ? "parameter" : "syntax", verb };
  }
  return "size" in parameters
    ? { from: parsed.mailbox, parameters, verb: "MAIL" }
    : { parameters, to: parsed.mailbox ?? "", verb: "RCPT" };
};

const auth = (args: string): Command | CommandFailure => {
  const [name = "", response, ...extra] = args.split(" ");
  if (!MECHANISM.test(name) || extra.length > 0) {
    return { error: "syntax", verb: "AUTH" };
  }
  const mechanism = name.toUpperCase();
  if (mechanism !== "PLAIN" && mechanism !== "LOGIN") {
    return { error: "mechanism", verb: "AUTH" };
  }
  if (response === undefined) {
    return { initialResponse: null, mechanism, verb: "AUTH" };
  }
  const initialResponse =
    response === "=" ? new Uint8Array(0) : decodeBase64(response);
  return initialResponse
    ? { initialResponse, mechanism, verb: "AUTH" }
    : { error: "base64", verb: "AUTH" };
};

/** One command line, without its line end, as a command or the reason it is not one. */
export const parseCommand = (text: string): Command | CommandFailure => {
  const space = text.indexOf(" ");
  const name = (space === -1 ? text : text.slice(0, space)).toUpperCase();
  const args = space === -1 ? "" : text.slice(space + 1);
  switch (name) {
    case "EHLO":
    case "HELO": {
      return EHLO_NAME.test(args)
        ? { domain: args, verb: name }
        : { error: "syntax", verb: name };
    }
    case "AUTH": {
      return auth(args);
    }
    case "MAIL":
    case "RCPT": {
      return transaction(name, args);
    }
    case "DATA":
    case "RSET":
    case "QUIT": {
      return args === "" ? { verb: name } : { error: "syntax", verb: name };
    }
    case "VRFY": {
      return args === "" ? { error: "syntax", verb: name } : { verb: name };
    }
    case "NOOP":
    case "HELP": {
      return { verb: name };
    }
    default: {
      return {
        error: NOT_IMPLEMENTED.has(name) ? "notImplemented" : "unknown",
        verb: null,
      };
    }
  }
};

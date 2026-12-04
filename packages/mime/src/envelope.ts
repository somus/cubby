// IMAP's ENVELOPE (RFC 9051 §7.5.2) from a header as read: each value as written, unfolded, with
// encoded words left for the client to decode, as IMAP servers send them. Address lists are read
// leniently, one pass and no backtracking: whatever a list holds becomes addresses, groups or
// nothing, never an error.

import type { ImapAddress, ImapEnvelope } from "@cubby/model";

import { ADDRESS_LIST_CAP } from "./address";
import { lastValue } from "./headers";
import type { HeaderField } from "./headers";

/** What an address without a local part or a domain shows in their place, as Dovecot sends. */
const MISSING_MAILBOX = "MISSING_MAILBOX";
const MISSING_DOMAIN = "MISSING_DOMAIN";

const GROUP_END: ImapAddress = { host: null, mailbox: null, name: null };

/** One mailbox of a list while it is read. */
interface Mailbox {
  /** Display-name words, quoted strings unquoted. */
  words: string[];
  /** The text outside comments and angle brackets, as written. */
  plain: string;
  /** The text inside angle brackets, when there were any. */
  angle: string | null;
  /** The last comment, the name of a mailbox with no display name. */
  comment: string | null;
}

/** A list while it is read: the addresses so far, the mailbox and word being read. */
interface ListState {
  text: string;
  out: ImapAddress[];
  group: boolean;
  mailbox: Mailbox;
  word: string;
}

const emptyMailbox = (): Mailbox => ({
  angle: null,
  comment: null,
  plain: "",
  words: [],
});

/**
 * The address part of a mailbox, inside angle brackets or else as written, and the obsolete source
 * route (`@a,@b:user@host`, RFC 5322 obs-route) that may lead it, without its colon or white
 * space, as Dovecot sends it.
 */
const addrSpec = (m: Mailbox): { addr: string; route?: string } => {
  if (m.angle === null) {
    return { addr: m.plain.trim() };
  }
  const angle = m.angle.trim();
  const colon = angle.indexOf(":");
  return angle.startsWith("@") && colon !== -1
    ? {
        addr: angle.slice(colon + 1).trim(),
        route: angle.slice(0, colon).replaceAll(/\s/gu, ""),
      }
    : { addr: angle };
};

/** A mailbox's display name, or its comment when it has none. */
const nameOf = (m: Mailbox): string | null =>
  (m.angle === null ? "" : m.words.join(" ")) || m.comment;

/**
 * The address of a mailbox read, or null when it holds nothing but a comment. A quoted local part
 * keeps its quotes: RFC 3501 names addr-mailbox the RFC 2822 local-part without saying it is
 * unquoted, so it stays as written (Dovecot sends it unquoted).
 */
const addressOf = (m: Mailbox): ImapAddress | null => {
  const { addr, ...route } = addrSpec(m);
  const name = nameOf(m);
  if (addr === "" && (m.angle === null || !name)) {
    return null;
  }
  const at = addr.lastIndexOf("@");
  return {
    host: (at === -1 ? "" : addr.slice(at + 1)) || MISSING_DOMAIN,
    mailbox: (at === -1 ? addr : addr.slice(0, at)) || MISSING_MAILBOX,
    name: name || null,
    ...route,
  };
};

/** Where the quoted string or comment opened at `start` ends (past its close), and its text. */
const delimited = (
  value: string,
  start: number,
  close: string
): { end: number; text: string } => {
  let depth = 1;
  let text = "";
  let i = start + 1;
  for (; i < value.length; i += 1) {
    const c = value[i] as string;
    if (c === "\\" && i + 1 < value.length) {
      i += 1;
      text += value[i];
    } else if (c === close && (depth -= 1) === 0) {
      return { end: i + 1, text };
    } else {
      // Comments nest; quoted strings do not.
      depth += Number(close === ")" && c === "(");
      text += c;
    }
  }
  return { end: i, text };
};

const endWord = (s: ListState): void => {
  if (s.word !== "") {
    s.mailbox.words.push(s.word);
    s.word = "";
  }
};

const endMailbox = (s: ListState): void => {
  endWord(s);
  const address = addressOf(s.mailbox);
  if (address) {
    s.out.push(address);
  }
  s.mailbox = emptyMailbox();
};

/** Each reader takes the character at `i` and what follows it, and returns where reading goes on. */
type Reader = (s: ListState, i: number) => number;

const plainChar: Reader = (s, i) => {
  s.word += s.text[i];
  s.mailbox.plain += s.text[i];
  return i + 1;
};

const space: Reader = (s, i) => {
  endWord(s);
  s.mailbox.plain += s.text[i];
  return i + 1;
};

const READERS: Record<string, Reader> = {
  "\t": space,
  "\n": space,
  "\r": space,
  " ": space,
  '"': (s, i) => {
    const q = delimited(s.text, i, '"');
    s.mailbox.plain += s.text.slice(i, q.end);
    s.word += q.text;
    return q.end;
  },
  "(": (s, i) => {
    const q = delimited(s.text, i, ")");
    endWord(s);
    s.mailbox.comment = q.text.trim() || s.mailbox.comment;
    return q.end;
  },
  ",": (s, i) => {
    endMailbox(s);
    return i + 1;
  },
  ":": (s, i) => {
    if (s.group) {
      return plainChar(s, i);
    }
    endWord(s);
    s.out.push({ host: null, mailbox: s.mailbox.words.join(" "), name: null });
    s.group = true;
    s.mailbox = emptyMailbox();
    return i + 1;
  },
  ";": (s, i) => {
    if (!s.group) {
      return plainChar(s, i);
    }
    endMailbox(s);
    s.out.push({ ...GROUP_END });
    s.group = false;
    return i + 1;
  },
  "<": (s, i) => {
    // An angle address without its close runs to the end, so the list is walked once.
    const close = s.text.indexOf(">", i + 1);
    const end = close === -1 ? s.text.length : close;
    endWord(s);
    s.mailbox.angle = s.text.slice(i + 1, end);
    return end + 1;
  },
};

/** An address list (RFC 5322 §3.4) as ENVELOPE addresses, groups as RFC 9051 marks them. */
export const envelopeAddresses = (value: string | null): ImapAddress[] => {
  if (value === null) {
    return [];
  }
  const s: ListState = {
    group: false,
    mailbox: emptyMailbox(),
    out: [],
    text: value.slice(0, ADDRESS_LIST_CAP),
    word: "",
  };
  for (let i = 0; i < s.text.length;) {
    i = (READERS[s.text[i] as string] ?? plainChar)(s, i);
  }
  endMailbox(s);
  if (s.group) {
    s.out.push({ ...GROUP_END });
  }
  return s.out;
};

/** The ENVELOPE of a header read into `fields`; a header holding a field twice gives the last. */
export const imapEnvelope = (fields: readonly HeaderField[]): ImapEnvelope => {
  const list = (name: string): ImapAddress[] =>
    envelopeAddresses(lastValue(fields, name));
  return {
    bcc: list("bcc"),
    cc: list("cc"),
    date: lastValue(fields, "date"),
    from: list("from"),
    inReplyTo: lastValue(fields, "in-reply-to"),
    messageId: lastValue(fields, "message-id"),
    replyTo: list("reply-to"),
    sender: list("sender"),
    subject: lastValue(fields, "subject"),
    to: list("to"),
  };
};

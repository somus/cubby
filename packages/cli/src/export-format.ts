// The bytes `account export` writes and `push-mbox` / `push-maildir` read back.

/**
 * The first line of the header block an export puts before each mbox message. Only a message whose
 * first line after the `From ` line is this header loses the block on import.
 */
export const EXPORT_MARKER = "X-Cubby-Export";

export const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/**
 * Keywords Dovecot's mbox keeps in `X-Status` letters; `$seen` is `Status: R`. `D` (IMAP \Deleted)
 * is never written: `$deleted` is an ordinary Keyword, and Dovecot would expunge a `D` message.
 */
const X_STATUS: readonly (readonly [string, string])[] = [
  ["A", "$answered"],
  ["F", "$flagged"],
  ["T", "$draft"],
];

/**
 * Keywords a Maildir info suffix (`:2,`) carries as uppercase flags, in ASCII order. `T` (trashed,
 * IMAP \Deleted) is left out for the reason `X_STATUS` leaves out `D`.
 */
export const MAILDIR_FLAGS: readonly (readonly [string, string])[] = [
  ["D", "$draft"],
  ["F", "$flagged"],
  ["P", "$forwarded"],
  ["R", "$answered"],
  ["S", "$seen"],
];

/** A JMAP keyword (RFC 8621 §4.1.1): visible ASCII without `( ) { ] % * " \`, case-insensitive. */
const isKeyword = (value: string): boolean =>
  /^[!#$&'+-[^-z|}~]{1,255}$/u.test(value);

const two = (value: number) => String(value).padStart(2, "0");

/** `From ` line date: asctime of the UTC time, as the reader parses it back. */
export const asctime = (iso: string): string => {
  const date = new Date(iso);
  return `${DAYS[date.getUTCDay()]} ${MONTHS[date.getUTCMonth()]} ${String(date.getUTCDate()).padStart(2, " ")} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} ${date.getUTCFullYear()}`;
};

/** The `From ` line sender: the Return-Path address, or MAILER-DAEMON when there is none to use. */
export const envelopeSender = (
  returnPath: string | null | undefined
): string => {
  const address =
    /<(?<inner>[^<>]*)>/u.exec(returnPath ?? "")?.groups?.inner ??
    returnPath?.trim();
  return address && /^[!-~]+$/u.test(address) ? address : "MAILER-DAEMON";
};

export interface ExportBlock {
  /** The message's own length in bytes, so the reader can drop a line ending the export added. */
  size: number;
  /** The Mailbox path, one entry per level. */
  mailbox: readonly string[];
  keywords: readonly string[];
}

/**
 * The block before an exported mbox message: the marker, then Dovecot's `Status`, `X-Status` and
 * `X-Keywords`, always all four lines in this order, each ending in LF.
 */
export const renderBlock = (block: ExportBlock): string => {
  const keywords = new Set(block.keywords);
  const xStatus = X_STATUS.filter(([, keyword]) => keywords.has(keyword))
    .map(([letter]) => letter)
    .join("");
  const system = new Set(["$seen", ...X_STATUS.map(([, keyword]) => keyword)]);
  const others = [...keywords].filter((keyword) => !system.has(keyword));
  const marker = `${EXPORT_MARKER}: size=${block.size}; mailbox=${block.mailbox.map(encodeURIComponent).join("/")}`;
  return [
    marker,
    `Status: ${keywords.has("$seen") ? "RO" : "O"}`,
    `X-Status:${xStatus ? ` ${xStatus}` : ""}`,
    `X-Keywords:${others.length > 0 ? ` ${others.join(" ")}` : ""}`,
  ]
    .map((line) => `${line}\n`)
    .join("");
};

const MARKER_LINE =
  /^X-Cubby-Export: size=(?<size>\d+); mailbox=(?<mailbox>[^;\s]+)\r?\n?$/u;

/** The four block lines' headers, in order. */
export const BLOCK_HEADERS = [
  EXPORT_MARKER,
  "Status",
  "X-Status",
  "X-Keywords",
] as const;

/** Reads the four block lines back; undefined when they are not an export's block. */
export const parseBlock = (
  lines: readonly string[]
): ExportBlock | undefined => {
  const [marker = "", status = "", xStatus = "", xKeywords = ""] = lines;
  const groups = MARKER_LINE.exec(marker)?.groups;
  const values = [status, xStatus, xKeywords].map(
    (line, index) =>
      new RegExp(
        `^${BLOCK_HEADERS[index + 1]}:(?<value>.*?)\\r?\\n?$`,
        "u"
      ).exec(line)?.groups?.value
  );
  if (!groups || values.some((value) => value === undefined)) {
    return undefined;
  }
  let mailbox: string[];
  try {
    mailbox = (groups.mailbox ?? "").split("/").map(decodeURIComponent);
  } catch {
    return undefined;
  }
  const [statusValue = "", xStatusValue = "", keywordValue = ""] =
    values as string[];
  const keywords = new Set(
    keywordValue
      .split(/\s+/u)
      .filter((keyword) => isKeyword(keyword))
      .map((keyword) => keyword.toLowerCase())
  );
  if (statusValue.includes("R")) {
    keywords.add("$seen");
  }
  for (const [letter, keyword] of X_STATUS) {
    if (xStatusValue.includes(letter)) {
      keywords.add(keyword);
    }
  }
  return {
    keywords: [...keywords].toSorted(),
    mailbox,
    size: Number(groups.size),
  };
};

/**
 * IMAP modified UTF-7 (RFC 3501 §5.1.3), as `push-maildir` decodes folder names, with `.` and `/`
 * also base64-encoded so a Mailbox name never splits into two Maildir++ levels or two directories.
 */
export const encodeModifiedUtf7 = (name: string): string => {
  let out = "";
  let run = "";
  const flush = () => {
    if (run) {
      // UTF-16BE: the UTF-16LE encoding with each pair of bytes swapped.
      const bytes = Buffer.from(run, "utf16le").swap16();
      out += `&${bytes.toString("base64").replace(/[=]+$/u, "").replaceAll("/", ",")}-`;
      run = "";
    }
  };
  for (const char of name) {
    const code = char.codePointAt(0) as number;
    if (code >= 0x20 && code <= 0x7e && char !== "." && char !== "/") {
      flush();
      out += char === "&" ? "&-" : char;
    } else {
      run += char;
    }
  }
  flush();
  return out;
};

/** A file or folder name safe on common file systems, at most 200 bytes of UTF-8. */
const safeSegment = (segment: string): string => {
  // oxlint-disable-next-line no-control-regex -- control characters are what this removes
  let safe = segment.replaceAll(/[\u0000-\u001F\u007F/\\:*?"<>|]/gu, "_");
  safe = safe.replace(/^\./u, "_").replace(/[ .]+$/u, "");
  while (Buffer.byteLength(safe) > 200) {
    safe = [...safe].slice(0, -1).join("");
  }
  return safe || "_";
};

/**
 * Names for the Mailbox paths, in the order given: `mbox` makes `Parent.Child.mbox` with unsafe
 * characters replaced, and `vcf` an AddressBook's `Name.vcf` the same way; `maildir` makes the
 * Maildir++ folder `.Parent.Child` in modified UTF-7, or the root (`""`) for the Inbox. Names that
 * differ only in case get ` (2)`, ` (3)`, ... in order, as a case-insensitive file system would
 * otherwise merge them.
 */
export const exportNames = (
  mailboxes: readonly { path: readonly string[]; inbox: boolean }[],
  format: "mbox" | "maildir" | "vcf"
): string[] => {
  const taken = new Set<string>();
  return mailboxes.map(({ path, inbox }) => {
    if (format === "maildir" && inbox) {
      taken.add("");
      return "";
    }
    const name = (suffix: string) => {
      const last = `${path.at(-1) ?? ""}${suffix}`;
      const segments = [...path.slice(0, -1), last];
      return format === "maildir"
        ? `.${segments.map(encodeModifiedUtf7).join(".")}`
        : `${segments.map(safeSegment).join(".")}.${format}`;
    };
    let candidate = name("");
    for (let count = 2; taken.has(candidate.toLowerCase()); count += 1) {
      candidate = name(` (${count})`);
    }
    taken.add(candidate.toLowerCase());
    return candidate;
  });
};

/**
 * A Maildir info suffix: the system flags, then a lowercase letter per other keyword as the folder's
 * `dovecot-keywords` numbers them (`a` is 0). `letters` gains a keyword not yet numbered while fewer
 * than 26 are; the keywords left without a letter are returned as dropped.
 */
export const maildirInfo = (
  keywords: readonly string[],
  letters: Map<string, string>
): { info: string; dropped: string[] } => {
  const set = new Set(keywords);
  const system = MAILDIR_FLAGS.filter(([, keyword]) => set.has(keyword)).map(
    ([flag]) => flag
  );
  const known = new Set(MAILDIR_FLAGS.map(([, keyword]) => keyword));
  const custom: string[] = [];
  const dropped: string[] = [];
  for (const keyword of [...set].filter((value) => !known.has(value))) {
    if (!letters.has(keyword) && letters.size < 26) {
      letters.set(keyword, String.fromCodePoint(0x61 + letters.size));
    }
    const letter = letters.get(keyword);
    if (letter) {
      custom.push(letter);
    } else {
      dropped.push(keyword);
    }
  }
  return {
    dropped,
    info: `2,${system.join("")}${custom.toSorted().join("")}`,
  };
};

/** The `dovecot-keywords` file for a folder's letters: `<number> <keyword>` per line. */
export const dovecotKeywords = (letters: ReadonlyMap<string, string>): string =>
  [...letters]
    .map(
      ([keyword, letter]) =>
        `${(letter.codePointAt(0) ?? 0x61) - 0x61} ${keyword}\n`
    )
    .join("");

/** Keyword names by letter index from a `dovecot-keywords` file; invalid JMAP keywords are left out. */
export const parseDovecotKeywords = (text: string): (string | undefined)[] => {
  const names: (string | undefined)[] = [];
  for (const line of text.split("\n")) {
    const groups = /^(?<index>\d+) (?<name>\S+)\s*$/u.exec(line)?.groups;
    const index = Number(groups?.index);
    if (groups?.name && index < 26 && isKeyword(groups.name)) {
      names[index] = groups.name.toLowerCase();
    }
  }
  return names;
};

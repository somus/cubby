/* oxlint-disable no-await-in-loop, func-style, jsdoc/require-yields -- files and lines are read in order so memory stays bounded by one message; generators need function declarations */
// Reads local mail stores for `account push-mbox` and `account push-maildir`.
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  BLOCK_HEADERS,
  EXPORT_MARKER,
  MAILDIR_FLAGS,
  MONTHS,
  parseBlock,
  parseDovecotKeywords,
} from "./export-format";
import type { ExportBlock } from "./export-format";
import { gmailFolder, parseGmailLabels } from "./gmail";

/** One message found in a local store, ready to upload unless `skipped` is set. */
export interface SourceMessage {
  /** Human-readable position for progress and skip reports. */
  label: string;
  /** Mailbox path segments; `["INBOX"]` is the Inbox. */
  folder: string[];
  size: number;
  keywords: string[];
  receivedAt?: string;
  /** A Takeout message's `X-Gmail-Labels`, when the reader was asked for them and the header is present. */
  gmailLabels?: string[];
  /** Raw RFC 5322 bytes; absent when skipped. */
  data?: Uint8Array;
  skipped?: "tooLarge";
}

export interface SourceOptions {
  /** Messages above this many bytes are reported as skipped and not held in memory. */
  maxSize: number;
  /** Read each mbox message's `X-Gmail-Labels` (a Google Takeout export). */
  gmailLabels?: boolean;
  /** Place a Cubby export's mbox message by the Mailbox path its export block names. */
  exportMailbox?: boolean;
}

const asctime =
  /(?<month>[A-Za-z]{3})\s+(?<day>\d{1,2})\s+(?<hour>\d{1,2}):(?<minute>\d{2})(?::(?<second>\d{2}))?(?:\s+(?<zone>[+-]\d{4}))?\s+(?<year>\d{4})\s*$/u;

/** Parses the asctime date at the end of an mbox `From ` line as UTC, or at the offset Takeout writes before the year. */
export const parseFromLineDate = (line: string): string | undefined => {
  const groups = asctime.exec(line.trimEnd())?.groups;
  const month = MONTHS.findIndex(
    (name) => name.toLowerCase() === groups?.month?.toLowerCase()
  );
  if (!groups || month === -1) {
    return undefined;
  }
  const date = new Date(
    Date.UTC(
      Number(groups.year),
      month,
      Number(groups.day),
      Number(groups.hour),
      Number(groups.minute),
      Number(groups.second ?? 0)
    )
  );
  const zone = groups.zone ?? "+0000";
  const offset =
    (zone.startsWith("-") ? -1 : 1) *
    (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3))) *
    60_000;
  return Number.isNaN(date.getTime())
    ? undefined
    : new Date(date.getTime() - offset).toISOString();
};

const STATUS_KEYWORDS: Record<string, string> = {
  A: "$answered",
  F: "$flagged",
  R: "$seen",
  T: "$draft",
};

/** Keywords from mbox `Status` / `X-Status` headers (R seen, A answered, F flagged, T draft). */
const statusKeywords = (value: string): string[] =>
  [...value.trim()].flatMap((letter) => {
    const keyword = STATUS_KEYWORDS[letter];
    return keyword ? [keyword] : [];
  });

const LF = 0x0a;
const decoder = new TextDecoder("latin1");
const utf8 = new TextDecoder();
const FROM = [0x46, 0x72, 0x6f, 0x6d, 0x20];

const startsWithFrom = (line: Uint8Array, offset: number): boolean =>
  FROM.every((byte, index) => line[offset + index] === byte);

/** Whether a line matches `^>*From `: mboxrd writes such a line with one more `>`, and reading drops one. */
export const isFromLine = (line: Uint8Array): boolean => {
  let quoted = 0;
  while (line[quoted] === 0x3e) {
    quoted += 1;
  }
  return startsWithFrom(line, quoted);
};

const isBlank = (line: Uint8Array): boolean =>
  line.length === 0 ||
  (line.length === 1 && (line[0] === LF || line[0] === 0x0d)) ||
  (line.length === 2 && line[0] === 0x0d && line[1] === LF);

/**
 * Splits a file into lines that keep their terminators. A line's chunks are joined once, at its
 * end, so a long line costs its length, not its length squared. A line past `maxLine` bytes is
 * kept as its first `maxLine + 1` bytes and the rest is read past, so memory stays within the
 * bound and the caller still sees the line as too long.
 */
export async function* lines(
  file: string,
  maxLine = Number.POSITIVE_INFINITY
): AsyncGenerator<Uint8Array> {
  let pending: Uint8Array[] = [];
  let held = 0;
  /** Holds the part of a line that fits within one byte past the bound. */
  const hold = (part: Uint8Array) => {
    const room = Math.min(part.length, maxLine + 1 - held);
    if (room > 0) {
      pending.push(Uint8Array.from(part.subarray(0, room)));
      held += room;
    }
  };
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    let start = 0;
    let index = chunk.indexOf(LF, start);
    while (index !== -1) {
      const end = chunk.subarray(start, index + 1);
      if (held === 0) {
        yield end;
      } else {
        hold(end);
        yield Buffer.concat(pending);
      }
      pending = [];
      held = 0;
      start = index + 1;
      index = chunk.indexOf(LF, start);
    }
    hold(chunk.subarray(start));
  }
  if (held > 0) {
    yield Buffer.concat(pending);
  }
}

const encoder = new TextEncoder();
const startsWith = (line: Uint8Array, prefix: string): boolean =>
  encoder.encode(prefix).every((byte, index) => line[index] === byte);

class MessageBuffer {
  chunks: Uint8Array[] = [];
  size = 0;
  keywords = new Set<string>();
  inHeaders = true;
  /** The unfolded `X-Gmail-Labels` value, when read; `inLabels` while its folded lines continue. */
  labels: string | undefined;
  inLabels = false;
  /** A Cubby export's block, read from the message's first four lines and left out of its bytes. */
  exported: ExportBlock | undefined;
  /** The block's lines while they are read; a line that does not fit returns them to the message. */
  block: Uint8Array[] | undefined;
  lines = 0;
  readonly label: string;
  readonly receivedAt: string | undefined;
  readonly maxSize: number;
  readonly readLabels: boolean;
  readonly readExportMailbox: boolean;
  constructor(
    label: string,
    receivedAt: string | undefined,
    options: SourceOptions
  ) {
    this.label = label;
    this.receivedAt = receivedAt;
    this.maxSize = options.maxSize;
    this.readLabels = options.gmailLabels === true;
    this.readExportMailbox = options.exportMailbox === true;
  }

  push(line: Uint8Array) {
    this.lines += 1;
    if (this.lines === 1 && startsWith(line, `${EXPORT_MARKER}:`)) {
      this.block = [Uint8Array.from(line)];
      return;
    }
    if (this.block) {
      const header = BLOCK_HEADERS[this.block.length];
      if (header !== undefined && startsWith(line, `${header}:`)) {
        this.block.push(Uint8Array.from(line));
        if (this.block.length === BLOCK_HEADERS.length) {
          this.exported = parseBlock(
            this.block.map((value) => decoder.decode(value))
          );
          this.endBlock(this.exported !== undefined);
        }
        return;
      }
      this.endBlock(false);
    }
    this.append(line);
  }

  /** Drops the block once read whole, or returns its lines to the message when they were no block. */
  endBlock(read: boolean) {
    const held = this.block ?? [];
    this.block = undefined;
    if (!read) {
      for (const line of held) {
        this.append(line);
      }
    }
  }

  append(line: Uint8Array) {
    if (this.inHeaders) {
      if (isBlank(line)) {
        this.inHeaders = false;
      } else {
        this.header(line);
      }
    }
    this.size += line.length;
    if (this.size <= this.maxSize) {
      this.chunks.push(Uint8Array.from(line));
    } else {
      this.chunks = [];
    }
  }

  /** Reads Status, X-Status and, when asked, X-Gmail-Labels with its folded lines. */
  header(line: Uint8Array) {
    const continued = line[0] === 0x20 || line[0] === 0x09;
    if (continued && this.inLabels) {
      this.labels += ` ${utf8.decode(line).trim()}`;
      return;
    }
    this.inLabels = false;
    const text = decoder.decode(line).trimEnd();
    const header = /^(?:x-)?status:(?<value>.*)$/isu.exec(text);
    for (const keyword of statusKeywords(header?.groups?.value ?? "")) {
      this.keywords.add(keyword);
    }
    if (this.readLabels && /^x-gmail-labels:/iu.test(text)) {
      const value = utf8.decode(line).trim().slice("x-gmail-labels:".length);
      // A repeated header adds its labels.
      this.labels =
        this.labels === undefined ? value : `${this.labels},${value}`;
      this.inLabels = true;
    }
  }

  /**
   * The message as read. An exported message takes its Keywords from the block alone and ignores its
   * own `Status` and `X-Gmail-Labels` (its export file is its Mailbox). The line ending an export
   * added to a message without a final newline is dropped again, so the bytes are the original's.
   */
  finish(folder: string[]): SourceMessage {
    this.endBlock(false);
    const size = this.originalSize();
    const base = {
      ...this.placement(folder),
      label: this.label,
      size,
      ...(this.receivedAt === undefined ? {} : { receivedAt: this.receivedAt }),
    };
    if (this.size > this.maxSize) {
      return { ...base, skipped: "tooLarge" };
    }
    const data = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      data.set(chunk, offset);
      offset += chunk.length;
    }
    return { ...base, data: data.subarray(0, size) };
  }

  /** The message's folder and Keywords: from an export's block, else from its own headers. */
  placement(
    folder: string[]
  ): Pick<SourceMessage, "folder" | "keywords" | "gmailLabels"> {
    const { exported, labels } = this;
    if (exported) {
      return {
        folder: this.readExportMailbox ? [...exported.mailbox] : folder,
        keywords: [...exported.keywords],
      };
    }
    const keywords = [...this.keywords].toSorted();
    return labels === undefined
      ? { folder, keywords }
      : { folder, gmailLabels: parseGmailLabels(labels), keywords };
  }

  /**
   * An exported message's size from its block when the one byte read past it is the LF the
   * export added to a message without a final newline; otherwise the size read.
   */
  originalSize(): number {
    const size = this.exported?.size ?? this.size;
    return this.size === size + 1 && this.chunks.at(-1)?.at(-1) === LF
      ? size
      : this.size;
  }
}

/**
 * Streams an mbox file (mboxrd; mboxo reads the same way). A line starting with `From ` opens a message
 * when it is the first line or follows a blank line; the blank line before it belongs to the separator.
 * Lines `>From `, `>>From `, ... lose one `>`. Memory holds at most one message of `maxSize` bytes.
 */
export async function* readMbox(
  file: string,
  folder: string[],
  options: SourceOptions
): AsyncGenerator<SourceMessage> {
  let current: MessageBuffer | undefined;
  let held: Uint8Array | undefined;
  let previousBlank = true;
  let count = 0;
  for await (const line of lines(file)) {
    if (previousBlank && startsWithFrom(line, 0)) {
      if (current) {
        yield current.finish(folder);
      }
      count += 1;
      current = new MessageBuffer(
        `${path.basename(file)} message ${count}`,
        parseFromLineDate(decoder.decode(line)),
        options
      );
      held = undefined;
      previousBlank = false;
      continue;
    }
    if (!current) {
      // Text before the first `From ` line is not mail.
      previousBlank = isBlank(line);
      continue;
    }
    if (held) {
      current.push(held);
      held = undefined;
    }
    previousBlank = isBlank(line);
    if (previousBlank) {
      held = line;
      continue;
    }
    current.push(
      line[0] === 0x3e && isFromLine(line) ? line.subarray(1) : line
    );
  }
  if (current) {
    // A trailing blank line at end of file is the final separator.
    yield current.finish(folder);
  }
}

const FLAG_KEYWORDS = new Map(MAILDIR_FLAGS);

/**
 * Junk verdicts as keywords, dropped from a third-party Maildir as the server's IMAP pull drops them
 * (`VERDICTS` in packages/worker/src/account/import/plan.ts); `$junk` comes from a Junk folder.
 */
const VERDICTS = new Set(["$junk", "$notjunk", "junk", "nonjunk", "notjunk"]);

/**
 * Keywords from a Maildir file name's `:2,<flags>` info suffix: D, F, P, R and S, and a lowercase
 * letter for the keyword the folder's `dovecot-keywords` numbers with it (`a` is 0). Other flags,
 * and letters without a keyword, are ignored, and so are Junk verdicts unless the file is one
 * `account export` wrote (`<seconds>.<Email id>.cubby:2,...`).
 */
export const maildirKeywords = (
  name: string,
  keywordNames: readonly (string | undefined)[] = []
): string[] => {
  const info = /[:;!]2,(?<flags>[A-Za-z]*)$/u.exec(name)?.groups?.flags ?? "";
  const exported = /^\d+\.[\w-]+\.cubby[:;!]2,/u.test(name);
  const keywords = [...info].flatMap((flag) => {
    const keyword =
      FLAG_KEYWORDS.get(flag) ??
      keywordNames[(flag.codePointAt(0) ?? 0) - 0x61];
    return keyword && (exported || !VERDICTS.has(keyword)) ? [keyword] : [];
  });
  return [...new Set(keywords)].toSorted();
};

/** The folder's `dovecot-keywords` by letter; none when it has no such file. */
const folderKeywords = async (
  directory: string
): Promise<(string | undefined)[]> => {
  try {
    return parseDovecotKeywords(
      await readFile(path.join(directory, "dovecot-keywords"), "utf-8")
    );
  } catch {
    return [];
  }
};

const isDirectory = async (file: string) => {
  try {
    const info = await stat(file);
    return info.isDirectory();
  } catch {
    return false;
  }
};

const hasMaildir = async (directory: string) =>
  (await isDirectory(path.join(directory, "cur"))) ||
  (await isDirectory(path.join(directory, "new")));

const utf16 = new TextDecoder("utf-16be", { fatal: true });

/**
 * Decodes an IMAP modified UTF-7 mailbox name (RFC 3501 §5.1.3), as offlineimap keeps them on disk by
 * default and mbsync before 1.5: `&APw-` is "ü", `&-` is "&". A name that is not valid modified UTF-7
 * (a UTF-8 name with a bare `&`, as from mbsync 1.5 or later) is returned unchanged.
 */
export const decodeModifiedUtf7 = (name: string): string => {
  let decoded = "";
  let index = 0;
  while (index < name.length) {
    const start = name.indexOf("&", index);
    if (start === -1) {
      return decoded + name.slice(index);
    }
    const end = name.indexOf("-", start);
    const encoded = end === -1 ? "" : name.slice(start + 1, end);
    if (end === -1 || !/^[A-Za-z0-9+,]*$/u.test(encoded)) {
      return name;
    }
    decoded += name.slice(index, start);
    if (encoded === "") {
      decoded += "&";
    } else {
      const bytes = Buffer.from(encoded.replaceAll(",", "/"), "base64");
      if (
        bytes.length === 0 ||
        bytes.length % 2 !== 0 ||
        encoded.length !== Math.ceil((bytes.length * 8) / 6)
      ) {
        return name;
      }
      try {
        decoded += utf16.decode(bytes);
      } catch {
        return name;
      }
    }
    index = end + 1;
  }
  return decoded;
};

const isView = (folder: string[]) => gmailFolder(folder)?.view === true;

/**
 * The Maildir folders under `root`: the root itself as INBOX, then Maildir++ `.Name` and `.Parent.Child`
 * folders with modified UTF-7 names decoded, and Gmail's views (All Mail, Starred, Important) last, so mail in a real folder is filed there
 * before the view's copy arrives as a duplicate.
 */
export const maildirFolders = async (
  root: string
): Promise<{ directory: string; folder: string[] }[]> => {
  const folders: { directory: string; folder: string[] }[] = [];
  if (await hasMaildir(root)) {
    folders.push({ directory: root, folder: ["INBOX"] });
  }
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries.toSorted((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    const directory = path.join(root, entry.name);
    if (
      entry.name.length > 1 &&
      entry.name.startsWith(".") &&
      entry.name !== ".." &&
      entry.isDirectory() &&
      (await hasMaildir(directory))
    ) {
      const folder = entry.name
        .slice(1)
        .split(".")
        .filter(Boolean)
        .map(decodeModifiedUtf7);
      if (folder.length > 0) {
        folders.push({ directory, folder });
      }
    }
  }
  return folders.toSorted(
    (a, b) => Number(isView(a.folder)) - Number(isView(b.folder))
  );
};

/** Reads `cur/` and `new/` of every Maildir folder; files in `new/` are unseen unless flagged. */
export async function* readMaildir(
  root: string,
  options: SourceOptions
): AsyncGenerator<SourceMessage> {
  for (const { directory, folder } of await maildirFolders(root)) {
    const keywordNames = await folderKeywords(directory);
    for (const sub of ["cur", "new"]) {
      const base = path.join(directory, sub);
      if (!(await isDirectory(base))) {
        continue;
      }
      const entries = await readdir(base, { withFileTypes: true });
      const names = entries
        .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .toSorted();
      for (const name of names) {
        const file = path.join(base, name);
        const info = await stat(file);
        const seconds = /^(?<time>\d{9,})\./u.exec(name)?.groups?.time;
        const message: SourceMessage = {
          folder,
          keywords: maildirKeywords(name, keywordNames),
          label: path.relative(root, file),
          receivedAt: new Date(
            seconds === undefined ? info.mtimeMs : Number(seconds) * 1000
          ).toISOString(),
          size: info.size,
        };
        yield info.size > options.maxSize
          ? { ...message, skipped: "tooLarge" }
          : { ...message, data: new Uint8Array(await readFile(file)) };
      }
    }
  }
}

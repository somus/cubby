#!/usr/bin/env bun
// Measures how many SQLite bytes an Email costs in the Account store, and projects how many Emails
// an Account holds before the 10 GB Durable Object limit and the storage Quota (ADR 0004,
// docs/adr/0004-store-indexes-at-delivery-and-bounds-history.md). Each message goes through the
// import path's own parse (`parseDelivery`, `trustAuth: false`) and `AccountStore.deliver` into a
// fresh SQLite file, so the bytes are those of the real schema, indexes, FTS and change log. The
// raw message, which lives in R2, is not in the SQLite figure; it is reported beside it, since the
// Quota counts both. The source is a real sample (an mbox file or a Maildir, read by the CLI's
// readers) or a synthetic corpus: the Email/import corpus, or plain text of a given size.
/* oxlint-disable no-await-in-loop, func-style, jsdoc/require-yields -- messages are read and delivered one at a time, on purpose; generators need function declarations */
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { readMaildir, readMbox } from "@cubby/cli/src/mail-source";
import type { SourceMessage } from "@cubby/cli/src/mail-source";
import { base32 } from "@cubby/directory";
import { parseDelivery } from "@cubby/mime";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";

import { generateBatch } from "./import-corpus";
import type { CorpusProfile } from "./import-corpus";
import { CACHE_DIR } from "./paths";

/** The SQLite storage limit of one Durable Object on the Workers Paid plan. */
const DO_LIMIT = 10_000_000_000;
/** The default soft limit, where writes start failing, and the highest an Operator may set. */
const QUOTA_SOFT_DEFAULT = 5_000_000_000;
const QUOTA_CEILING = 8_000_000_000;
/**
 * Messages the CLI would skip: the server's buffered limit (`maxSizeBlobSet`, ADR 0015,
 * docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
 */
const MAX_MESSAGE = 16 * 1024 * 1024;
const NOW = Date.parse("2026-10-15T00:00:00Z");
const BATCH = 500;

/** One message to deliver, from a sample or a generator. */
interface Input {
  raw: Uint8Array;
  inbox: boolean;
  keywords: string[];
  receivedAt: string;
}

interface Report {
  source: string;
  read: number;
  stored: number;
  duplicates: number;
  skipped: number;
  rawBytes: number;
  medianRawBytes: number;
  headerBytes: number;
  baselineBytes: number;
  activeBytes: number;
  allocatedBytes: number;
  sqliteBytesPerEmail: number;
  rawBytesPerEmail: number;
  /** SQLite pages per table and index, largest first, when SQLite has dbstat. */
  tables: { name: string; bytes: number; bytesPerEmail: number }[] | null;
  projection: {
    emailsAtDoLimit: number;
    emailsAtDefaultSoftQuota: number;
    emailsAtQuotaCeiling: number;
  };
  wallMs: number;
}

/** The blob hash the Worker gives a message: SHA-256 in lowercase base32, 52 characters. */
const blobHash = (raw: Uint8Array): string =>
  base32(new Uint8Array(createHash("sha256").update(raw).digest()));

const PROSE =
  "Please review the attached invoice for the development project. The account balance and payment details are included for your records. We discussed the delivery schedule, revised proposal, technical requirements, support response and meeting agenda. Let me know whether the next release is ready for testing. ";

/**
 * Plain-text messages with about `headerBytes` of header and `bodyBytes` of body, three to a
 * subject, as the review's footprint scenarios built them. The body repeats one paragraph, which
 * flatters the full-text index; a real sample's vocabulary costs more.
 */
async function* textMessages(
  count: number,
  headerBytes: number,
  bodyBytes: number
): AsyncGenerator<Input> {
  const body = PROSE.repeat(Math.ceil(bodyBytes / PROSE.length)).slice(
    0,
    bodyBytes
  );
  const encoder = new TextEncoder();
  for (let i = 1; i <= count; i += 1) {
    const receivedAt = new Date(NOW + i * 1000).toISOString();
    const head = [
      `From: Sender ${i % 20} <sender${i % 20}@example.test>`,
      "To: Me <me@example.test>",
      `Subject: Project invoice ${Math.floor((i - 1) / 3)}`,
      `Message-ID: <m${i}@example.test>`,
      `Date: ${new Date(NOW + i * 1000).toUTCString()}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
    ].join("\r\n");
    const pad = Math.max(0, headerBytes - head.length - 10);
    yield {
      inbox: true,
      keywords: i % 3 === 0 ? [] : ["$seen"],
      raw: encoder.encode(`${head}X-Pad: ${"x".repeat(pad)}\r\n\r\n${body}`),
      receivedAt,
    };
  }
}

/** The Email/import measurement's corpus, generated `BATCH` messages at a time. */
async function* corpusMessages(
  count: number,
  profile: CorpusProfile,
  seed: number
): AsyncGenerator<Input> {
  for (let start = 0; start < count; start += BATCH) {
    const batch = generateBatch(
      seed + start,
      Math.min(BATCH, count - start),
      `f${start}`,
      profile
    );
    for (const [index, message] of batch.entries()) {
      yield {
        inbox: true,
        keywords: index % 3 === 0 ? [] : ["$seen"],
        raw: message.raw,
        receivedAt: message.receivedAt,
      };
    }
  }
}

const readSample = (
  format: "mbox" | "maildir",
  source: string
): AsyncGenerator<SourceMessage> => {
  const options = { maxSize: MAX_MESSAGE };
  return format === "mbox"
    ? readMbox(source, ["INBOX"], options)
    : readMaildir(source, options);
};

/** A read message as an Input, or null when the reader skipped it as too large. */
const sampleInput = (message: SourceMessage): Input | null =>
  message.data
    ? {
        inbox: message.folder.join("/") === "INBOX",
        keywords: message.keywords,
        raw: message.data,
        receivedAt: message.receivedAt ?? new Date(NOW).toISOString(),
      }
    : null;

/** A real sample, read the way `cubby account push-mbox` and `push-maildir` read it. */
async function* sampleMessages(
  format: "mbox" | "maildir",
  source: string,
  skipped: { count: number }
): AsyncGenerator<Input> {
  for await (const message of readSample(format, source)) {
    const input = sampleInput(message);
    if (input) {
      yield input;
    } else {
      skipped.count += 1;
    }
  }
}

const pragma = (db: NodeDb, name: string): number => {
  const [row] = db.exec<Record<string, number>>(`PRAGMA ${name}`);
  return Number(row?.[name] ?? 0);
};

/** Bytes in use (pages minus the free list) and bytes allocated (every page). */
const size = (db: NodeDb) => {
  const pageSize = pragma(db, "page_size");
  const pages = pragma(db, "page_count");
  return {
    active: (pages - pragma(db, "freelist_count")) * pageSize,
    allocated: pages * pageSize,
  };
};

const tableSizes = (db: NodeDb): { name: string; bytes: number }[] | null => {
  try {
    return db.exec<{ name: string; bytes: number }>(
      "SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 12"
    );
  } catch {
    return null;
  }
};

const median = (values: number[]): number => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

/** How many Emails of `bytes` each fit under `limit`. */
const fit = (limit: number, bytes: number): number =>
  bytes === 0 ? 0 : Math.floor(limit / bytes);

/** The header block's length: up to the first empty line, CRLF or bare LF. */
const headerLength = (raw: Uint8Array): number => {
  const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.length);
  const crlf = bytes.indexOf("\r\n\r\n");
  const lf = bytes.indexOf("\n\n");
  const end = Math.min(
    crlf === -1 ? Infinity : crlf + 4,
    lf === -1 ? Infinity : lf + 2
  );
  return Number.isFinite(end) ? end : raw.length;
};

interface Tally {
  read: number;
  duplicates: number;
  headerBytes: number;
  sizes: number[];
}

const tallyMessage = (
  tally: Tally,
  raw: Uint8Array,
  created: boolean
): void => {
  if (created) {
    tally.sizes.push(raw.length);
    tally.headerBytes += headerLength(raw);
  } else {
    tally.duplicates += 1;
  }
  if (tally.read % 5000 === 0) {
    console.error(`${tally.read} read`);
  }
};

/** A fresh store at `file`, migrated and initialized like a new Account. */
const openStore = async (file: string) => {
  await rm(file, { force: true });
  const db = openNodeDb(file);
  migrate(db);
  const store = new AccountStore(db, { now: () => NOW });
  store.initialize("footprint");
  return { db, store };
};

/** Parses and delivers each input as Email/import would, counting what was stored. */
const deliverAll = async (
  source: string,
  inputs: AsyncIterable<Input>,
  store: AccountStore
): Promise<Tally> => {
  const inbox = store.mailboxIdByRole("inbox");
  const archive = store.mailboxIdByRole("archive");
  const tally: Tally = { duplicates: 0, headerBytes: 0, read: 0, sizes: [] };
  for await (const input of inputs) {
    tally.read += 1;
    const record = parseDelivery(
      input.raw,
      { from: null, to: null },
      blobHash(input.raw),
      input.receivedAt,
      { trustAuth: false }
    );
    const outcome = store.deliver(record, {
      keywords: input.keywords,
      mailboxIds: [input.inbox ? inbox : archive],
    });
    if (outcome.isErr()) {
      throw new Error(
        `${source} message ${tally.read}: ${outcome.error.message}`
      );
    }
    tallyMessage(tally, input.raw, outcome.value.created);
  }
  return tally;
};

/** Delivers every input into a fresh store at `file` and measures what it took. */
const measure = async (
  source: string,
  inputs: AsyncIterable<Input>,
  file: string,
  skipped: { count: number }
): Promise<Report> => {
  const { db, store } = await openStore(file);
  const baseline = size(db).active;
  const started = performance.now();
  const tally = await deliverAll(source, inputs, store);
  // The FTS index as a long-lived Account would hold it: merged, not in delivery-sized segments.
  db.run("INSERT INTO fts(fts) VALUES('optimize')");
  const after = size(db);
  const tables = tableSizes(db);
  db.close();
  const stored = tally.sizes.length;
  const per = (bytes: number) =>
    stored === 0 ? 0 : Math.round(bytes / stored);
  const rawBytes = tally.sizes.reduce((sum, value) => sum + value, 0);
  const sqlite = per(after.active - baseline);
  const raw = per(rawBytes);
  return {
    activeBytes: after.active,
    allocatedBytes: after.allocated,
    baselineBytes: baseline,
    duplicates: tally.duplicates,
    headerBytes: per(tally.headerBytes),
    medianRawBytes: median(tally.sizes),
    projection: {
      emailsAtDefaultSoftQuota: fit(QUOTA_SOFT_DEFAULT, sqlite + raw),
      emailsAtDoLimit: fit(DO_LIMIT, sqlite),
      emailsAtQuotaCeiling: fit(QUOTA_CEILING, sqlite + raw),
    },
    rawBytes,
    rawBytesPerEmail: raw,
    read: tally.read,
    skipped: skipped.count,
    source,
    sqliteBytesPerEmail: sqlite,
    stored,
    tables:
      tables?.map((table) => ({ ...table, bytesPerEmail: per(table.bytes) })) ??
      null,
    wallMs: Math.round(performance.now() - started),
  };
};

const usage = `usage: bun run --cwd packages/conformance footprint <source> [--count N] [--seed N]
sources (one or more, each measured into its own store):
  --mbox <file>          a real mbox file (mboxrd/mboxo, as cubby account push-mbox reads it)
  --maildir <dir>        a real Maildir tree (as cubby account push-maildir reads it)
  --corpus default|large the Email/import measurement's synthetic corpus, --count messages
  --text <header>:<body> synthetic plain text with that many header and body bytes, --count messages
--count defaults to 5000. Results go to .conformance/footprint/<time>/results.json.`;

interface Job {
  source: string;
  inputs: (skipped: { count: number }) => AsyncIterable<Input>;
}

const TEXT_SIZE = /^(?<header>\d+):(?<body>\d+)$/u;

const sampleJobs = (format: "mbox" | "maildir", paths: string[]): Job[] =>
  paths.map((source) => ({
    inputs: (skipped: { count: number }) =>
      sampleMessages(format, source, skipped),
    source: `${format} ${source}`,
  }));

const corpusJob = (profile: string, count: number, seed: number): Job | null =>
  profile === "default" || profile === "large"
    ? {
        inputs: () => corpusMessages(count, profile, seed),
        source: `corpus ${profile} x${count}`,
      }
    : null;

const textJob = (text: string, count: number): Job | null => {
  const match = TEXT_SIZE.exec(text)?.groups;
  return match
    ? {
        inputs: () =>
          textMessages(count, Number(match.header), Number(match.body)),
        source: `text ${text} x${count}`,
      }
    : null;
};

const validNumbers = (count: number, seed: number): boolean =>
  Number.isInteger(count) && count > 0 && Number.isInteger(seed);

/** The jobs when there is at least one and every one was understood. */
const complete = (list: (Job | null)[]): Job[] | null =>
  list.length > 0 && list.every((job) => job !== null) ? (list as Job[]) : null;

/** The sources named on the command line, or null to print the usage. */
const jobs = (): Job[] | null => {
  const { values } = parseArgs({
    options: {
      corpus: { default: [], multiple: true, type: "string" },
      count: { default: "5000", type: "string" },
      help: { type: "boolean" },
      maildir: { default: [], multiple: true, type: "string" },
      mbox: { default: [], multiple: true, type: "string" },
      seed: { default: "1", type: "string" },
      text: { default: [], multiple: true, type: "string" },
    },
  });
  const count = Number(values.count);
  const seed = Number(values.seed);
  const list = [
    ...sampleJobs("mbox", values.mbox),
    ...sampleJobs("maildir", values.maildir),
    ...values.corpus.map((profile) => corpusJob(profile, count, seed)),
    ...values.text.map((text) => textJob(text, count)),
  ];
  return values.help || !validNumbers(count, seed) ? null : complete(list);
};

const line = (report: Report): string =>
  [
    report.source,
    `${report.stored} stored (${report.duplicates} dup, ${report.skipped} skipped)`,
    `SQLite ${report.sqliteBytesPerEmail} B/Email`,
    `raw ${report.rawBytesPerEmail} B/Email (median ${report.medianRawBytes}, header ${report.headerBytes})`,
    `10 GB DO: ${report.projection.emailsAtDoLimit} Emails`,
    `5 GB soft Quota: ${report.projection.emailsAtDefaultSoftQuota}`,
    `8 GB ceiling: ${report.projection.emailsAtQuotaCeiling}`,
  ].join(" | ");

const main = async () => {
  const list = jobs();
  if (!list) {
    console.log(usage);
    process.exitCode = 2;
    return;
  }
  const dir = path.join(CACHE_DIR, "footprint", String(Date.now()));
  await mkdir(dir, { recursive: true });
  const reports: Report[] = [];
  for (const [index, job] of list.entries()) {
    const skipped = { count: 0 };
    const report = await measure(
      job.source,
      job.inputs(skipped),
      path.join(dir, `store-${index}.sqlite`),
      skipped
    );
    reports.push(report);
    console.log(line(report));
  }
  const out = path.join(dir, "results.json");
  await writeFile(out, `${JSON.stringify(reports, null, 2)}\n`);
  console.log(`results: ${out}`);
};

await main();

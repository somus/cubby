/* oxlint-disable no-await-in-loop, func-style, jsdoc/require-yields -- Mailboxes and pages are walked in order, so memory holds one Mailbox's ids and a few streams; generators need function declarations */
// `account export`: walk an Account over JMAP and write one mbox file or Maildir folder per Mailbox.
import { createWriteStream } from "node:fs";
import {
  mkdir,
  readdir,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { Result } from "@cubby/result";
import { z } from "zod";

import { invalid, readJson, transportProblem } from "./client";
import type { CliProblem, Profile } from "./client";
import {
  asctime,
  dovecotKeywords,
  envelopeSender,
  exportNames,
  maildirInfo,
  renderBlock,
} from "./export-format";
import { CORE, httpProblem, jmapClient, methodError } from "./jmap-client";
import type { JmapRuntime, Mailbox, MethodResponse } from "./jmap-client";
import { isFromLine, lines } from "./mail-source";

/** Downloads in flight at once. */
const CONCURRENCY = 4;
/** Ids per Email/query page; the server may answer fewer and says so in `limit`. */
const QUERY_PAGE = 500;
/** Emails per Email/get, or the Session's maxObjectsInGet when lower. */
const GET_BATCH = 100;
/** Tries of one download that fails in transit, each restarting its file. */
const DOWNLOAD_ATTEMPTS = 3;
const PROGRESS_EVERY = 1000;
/** The longest file or folder name most file systems take, in bytes. */
const MAX_NAME_BYTES = 255;
const LF = 0x0a;
const QUOTE = Uint8Array.of(0x3e);
const EMPTY: MethodResponse = ["", {}, ""];

export type ExportFormat = "mbox" | "maildir";

export interface ExportOptions {
  out: string;
  format: ExportFormat;
  /** Mailbox paths (`/`-separated) to export; every Mailbox when empty. */
  mailboxes: readonly string[];
}

export interface ExportReport {
  accountId: string;
  format: ExportFormat;
  out: string;
  mailboxes: number;
  written: number;
  /** Emails destroyed between the query and their download, skipped. */
  vanished: number;
  /** Keywords a Maildir folder could not give a letter: Dovecot numbers 26 per folder. */
  keywordsDropped: number;
  files: { mailbox: string; file: string; emails: number }[];
}

const RETURN_PATH = "header:Return-Path";
const emailSchema = z.object({
  blobId: z.string(),
  id: z.string(),
  keywords: z.record(z.string(), z.boolean()),
  receivedAt: z.string(),
  [RETURN_PATH]: z.string().nullable().optional(),
  size: z.number().int().nonnegative(),
});
type Email = z.infer<typeof emailSchema>;

const keywordsOf = (email: Email) =>
  Object.entries(email.keywords)
    .filter(([, set]) => set)
    .map(([keyword]) => keyword)
    .toSorted();

interface Target {
  mailbox: Mailbox;
  path: string[];
  /** The mbox file or the Maildir folder, inside the output directory. */
  file: string;
}

/** What one export walks with, and the report it fills. */
interface Walk {
  client: ReturnType<typeof jmapClient>;
  accountId: string;
  origin: string;
  downloadUrl: string;
  getBatch: number;
  format: ExportFormat;
  out: string;
  /**
   * Downloads of mbox messages wait here until their turn to be appended. Only an mbox export has
   * it: a Maildir++ folder name starts with `.` and could be this name, an mbox file name never.
   */
  scratch: string;
  report: ExportReport;
  progress: (line: string) => void;
}

/**
 * A problem that ends the export: thrown inside the walk, returned as its result. `retry` marks a
 * download that failed in transit, which is tried again up to DOWNLOAD_ATTEMPTS times.
 */
export class StopError extends Error {
  readonly problem: CliProblem;
  readonly retry: boolean;

  constructor(problem: CliProblem, retry = false) {
    super(problem.message);
    this.name = "StopError";
    this.problem = problem;
    this.retry = retry;
  }
}

export const unwrap = <T>(result: Result<T, CliProblem>): T => {
  if (result.isErr()) {
    throw new StopError(result.error);
  }
  return result.value;
};

const fileProblem = (error: unknown): CliProblem => ({
  code: "fileError",
  message: error instanceof Error ? error.message : "File system error",
  status: 500,
});

/** A file system error names its syscall; a network error does not. */
const isFileError = (error: unknown): boolean =>
  typeof (error as NodeJS.ErrnoException | undefined)?.syscall === "string";

export const problemOf = (error: unknown): CliProblem => {
  if (error instanceof StopError) {
    return error.problem;
  }
  if (isFileError(error)) {
    return fileProblem(error);
  }
  throw error;
};

/** An abort signal that fires once nothing arrived for `ms`; `touch` restarts the wait. */
const idleTimer = (ms: number) => {
  const controller = new AbortController();
  const fire = () =>
    controller.abort(new DOMException("No data received", "TimeoutError"));
  let timer = setTimeout(fire, ms);
  return {
    signal: controller.signal,
    stop: () => clearTimeout(timer),
    touch: () => {
      clearTimeout(timer);
      timer = setTimeout(fire, ms);
    },
  };
};

type Settled<R> = { value: R } | { error: unknown };

/**
 * Runs `start` on each item with at most CONCURRENCY in flight and yields the results in item
 * order. When the consumer stops, the tasks still in flight are awaited before it returns.
 */
async function* inOrder<T, R>(
  items: AsyncIterable<T>,
  start: (item: T) => Promise<R>
): AsyncGenerator<R> {
  const queue: Promise<Settled<R>>[] = [];
  const run = async (item: T): Promise<Settled<R>> => {
    try {
      return { value: await start(item) };
    } catch (error) {
      return { error };
    }
  };
  const take = async (): Promise<R> => {
    const settled = await (queue.shift() as Promise<Settled<R>>);
    if ("error" in settled) {
      throw settled.error;
    }
    return settled.value;
  };
  try {
    for await (const item of items) {
      queue.push(run(item));
      if (queue.length >= CONCURRENCY) {
        yield await take();
      }
    }
    while (queue.length > 0) {
      yield await take();
    }
  } finally {
    await Promise.all(queue);
  }
}

/** A new directory, or an empty one; export never writes beside earlier files. */
export const prepareOut = async (
  out: string
): Promise<Result<void, CliProblem>> => {
  let entries: string[] = [];
  try {
    entries = await readdir(out);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return Result.err(fileProblem(error));
    }
  }
  if (entries.length > 0) {
    return Result.err(
      invalid(
        `${out} is not empty; export writes into a new or empty directory`
      )
    );
  }
  try {
    await mkdir(out, { recursive: true });
    return Result.ok();
  } catch (error) {
    return Result.err(fileProblem(error));
  }
};

/**
 * The Mailboxes to export in path order, each with its file or folder; `--mailbox` names that match
 * nothing, and names too long for a file system, are refused before anything is written.
 */
const planTargets = (
  accountId: string,
  mailboxes: readonly Mailbox[],
  options: ExportOptions
): Result<Target[], CliProblem> => {
  const byId = new Map(mailboxes.map((mailbox) => [mailbox.id, mailbox]));
  const pathOf = (mailbox: Mailbox): string[] => {
    const names: string[] = [];
    let current: Mailbox | undefined = mailbox;
    while (current && names.length <= byId.size) {
      names.unshift(current.name);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return names;
  };
  // Joined with NUL, which no name holds, a parent sorts right before its children.
  const all = mailboxes
    .map((mailbox) => ({ key: pathOf(mailbox).join("\u0000"), mailbox }))
    .toSorted((a, b) => (a.key < b.key ? -1 : 1))
    .map(({ key, mailbox }) => ({ mailbox, path: key.split("\u0000") }));
  const missing = options.mailboxes.filter(
    (name) => !all.some((entry) => entry.path.join("/") === name)
  );
  if (missing.length > 0) {
    return Result.err({
      code: "notFound",
      message: `Account ${accountId} has no Mailbox ${missing.join(", ")}`,
      status: 404,
    });
  }
  const selected =
    options.mailboxes.length === 0
      ? all
      : all.filter((entry) => options.mailboxes.includes(entry.path.join("/")));
  const names = exportNames(
    selected.map((entry) => ({
      inbox: entry.mailbox.role === "inbox",
      path: entry.path,
    })),
    options.format
  );
  const long = names.findIndex(
    (name) => Buffer.byteLength(name) > MAX_NAME_BYTES
  );
  if (long !== -1) {
    return Result.err(
      invalid(
        `Mailbox ${selected[long]?.path.join("/")} needs a name of ${Buffer.byteLength(names[long] ?? "")} bytes, over the ${MAX_NAME_BYTES} a file system takes; leave it out with --mailbox`
      )
    );
  }
  return Result.ok(
    selected.map((entry, index) => ({
      ...entry,
      file: path.join(options.out, names[index] ?? ""),
    }))
  );
};

/** A /query the export pages through: the ids that match `filter`, oldest first by `sort`. */
export interface IdQuery {
  client: ReturnType<typeof jmapClient>;
  accountId: string;
  method: "Email/query" | "ContactCard/query";
  filter: Record<string, string>;
  sort: string;
  using?: readonly string[];
}

/**
 * One page of the query: from the top, or after `anchor`. Null when the anchor no longer matches;
 * `full` when the page holds as many ids as the server's limit.
 */
const queryPage = async (
  query: IdQuery,
  anchor: string | undefined
): Promise<{ ids: string[]; full: boolean } | null> => {
  const from =
    anchor === undefined ? { position: 0 } : { anchor, anchorOffset: 1 };
  const responses = unwrap(
    await query.client.api(
      [
        [
          query.method,
          {
            accountId: query.accountId,
            filter: query.filter,
            limit: QUERY_PAGE,
            sort: [{ isAscending: true, property: query.sort }],
            ...from,
          },
          "q",
        ],
      ],
      query.client.timeoutMs,
      query.using
    )
  );
  const [name, args] = responses[0] ?? EMPTY;
  if (args.type === "anchorNotFound") {
    return null;
  }
  const page = z.array(z.string()).safeParse(args.ids);
  if (name !== query.method || !page.success) {
    throw new StopError(methodError(responses[0], query.method));
  }
  const limit = typeof args.limit === "number" ? args.limit : QUERY_PAGE;
  return { full: page.data.length >= limit, ids: page.data };
};

/**
 * Every id the query matches, oldest first, in pages anchored on the last id of the page before.
 * When that object no longer matches, the walk starts over from the top; ids already listed are not
 * listed again.
 */
export const listIds = async (query: IdQuery): Promise<string[]> => {
  const ids = new Set<string>();
  let anchor: string | undefined;
  for (;;) {
    const page = await queryPage(query, anchor);
    for (const id of page?.ids ?? []) {
      ids.add(id);
    }
    if (page && !page.full) {
      return [...ids];
    }
    anchor = page?.ids.at(-1);
  }
};

/** The Emails among `ids` that still exist, in order, read a batch at a time. */
async function* emailsOf(walk: Walk, ids: string[]): AsyncGenerator<Email> {
  for (let from = 0; from < ids.length; from += walk.getBatch) {
    const batch = ids.slice(from, from + walk.getBatch);
    const responses = unwrap(
      await walk.client.api([
        [
          "Email/get",
          {
            accountId: walk.accountId,
            ids: batch,
            properties: [
              "id",
              "blobId",
              "size",
              "receivedAt",
              "keywords",
              RETURN_PATH,
            ],
          },
          "g",
        ],
      ])
    );
    const [name, args] = responses[0] ?? EMPTY;
    const list = z.array(emailSchema).safeParse(args.list);
    if (name !== "Email/get" || !list.success) {
      throw new StopError(methodError(responses[0], "Email/get"));
    }
    walk.report.vanished += batch.length - list.data.length;
    const found = new Map(list.data.map((email) => [email.id, email]));
    yield* batch.flatMap((id) => found.get(id) ?? []);
  }
}

async function* touched(
  body: AsyncIterable<Uint8Array>,
  touch: () => void
): AsyncGenerator<Uint8Array> {
  for await (const chunk of body) {
    touch();
    yield chunk;
  }
}

/** A failure once the response has begun: its body broke off, or sent nothing for the timeout. */
const brokeOff = (error: unknown, timeoutMs: number): CliProblem => {
  const problem = transportProblem(error, timeoutMs);
  return {
    ...problem,
    message:
      problem.code === "timeout"
        ? `A download sent nothing for ${Math.round(timeoutMs / 1000)} s; use --timeout to wait longer`
        : "A download broke off before it ended",
  };
};

/**
 * A response's body into `file`, or false on 404. A body that fails to arrive, whether a blob or
 * an error answer, is a problem in transit and tried again.
 */
const receive = async (
  walk: Walk,
  response: Response,
  file: string,
  touch: () => void
): Promise<boolean> => {
  try {
    if (response.status === 404) {
      await response.body?.cancel();
      return false;
    }
    if (!response.ok || !response.body) {
      const body = await readJson(response);
      throw new StopError(
        httpProblem(response.status, body.isOk() ? body.value : null)
      );
    }
    await pipeline(touched(response.body, touch), createWriteStream(file));
    return true;
  } catch (error) {
    if (error instanceof StopError || isFileError(error)) {
      throw error;
    }
    throw new StopError(brokeOff(error, walk.client.timeoutMs), true);
  }
};

/** One try at a blob: its bytes into `file`, or false when the server no longer has it. */
const fetchBlob = async (
  walk: Walk,
  url: URL,
  file: string
): Promise<boolean> => {
  let idle: ReturnType<typeof idleTimer> | undefined;
  try {
    const sent = await walk.client.fetchRetrying(
      url,
      {
        accept: "message/rfc822",
        body: undefined,
        method: "GET",
        type: "application/json",
      },
      () => {
        idle?.stop();
        idle = idleTimer(walk.client.timeoutMs);
        return idle.signal;
      }
    );
    if (sent.isErr()) {
      throw new StopError(sent.error, true);
    }
    return await receive(walk, sent.value, file, () => idle?.touch());
  } finally {
    idle?.stop();
  }
};

/** A message's blob into `file`, tried again after a failure in transit; false when it is gone. */
const download = async (
  walk: Walk,
  email: Email,
  file: string
): Promise<boolean> => {
  const url = new URL(
    walk.downloadUrl
      .replaceAll("{accountId}", encodeURIComponent(walk.accountId))
      .replaceAll("{blobId}", encodeURIComponent(email.blobId))
      .replaceAll("{name}", "message.eml")
      .replaceAll("{type}", encodeURIComponent("message/rfc822")),
    walk.origin
  );
  if (url.origin !== walk.origin) {
    throw new StopError({
      code: "invalidResponse",
      message: "The Session's downloadUrl names another origin",
      status: 502,
    });
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      const found = await fetchBlob(walk, url, file);
      if (!found) {
        await rm(file, { force: true });
      }
      return found;
    } catch (error) {
      if (!(error instanceof StopError && error.retry)) {
        throw error;
      }
      if (attempt === DOWNLOAD_ATTEMPTS) {
        throw new StopError({
          ...error.problem,
          message: `Email ${email.id}: ${error.message}, ${DOWNLOAD_ATTEMPTS} tries`,
        });
      }
      walk.progress(`Email ${email.id}: ${error.message}; trying again`);
    }
  }
};

/**
 * One mbox entry: the `From ` line, the export block, the message with every `^>*From ` line quoted
 * mboxrd-style, an LF when it had no final one, and the blank separator line.
 */
async function* mboxEntry(
  email: Email,
  mailbox: readonly string[],
  file: string
): AsyncGenerator<Uint8Array | string> {
  yield `From ${envelopeSender(email[RETURN_PATH])} ${asctime(email.receivedAt)}\n${renderBlock({ keywords: keywordsOf(email), mailbox, size: email.size })}`;
  let ended = true;
  for await (const line of lines(file)) {
    if (isFromLine(line)) {
      yield QUOTE;
    }
    yield line;
    ended = line.at(-1) === LF;
  }
  yield ended ? "\n" : "\n\n";
}

/**
 * Downloads four at a time into the scratch directory and appends each entry in Email order, to
 * `<file>.partial` until the Mailbox is complete, so a failed export leaves no truncated mbox under
 * the Mailbox's own name.
 */
const exportMbox = async (
  walk: Walk,
  target: Target,
  ids: string[],
  count: () => void
): Promise<void> => {
  async function* entries(): AsyncGenerator<Uint8Array | string> {
    const downloads = inOrder(emailsOf(walk, ids), async (email) => {
      const file = path.join(walk.scratch, email.id);
      return (await download(walk, email, file)) ? { email, file } : null;
    });
    for await (const done of downloads) {
      if (done) {
        yield* mboxEntry(done.email, target.path, done.file);
        await rm(done.file);
        count();
      } else {
        walk.report.vanished += 1;
      }
    }
  }
  const partial = `${target.file}.partial`;
  await pipeline(
    Readable.from(entries()),
    createWriteStream(partial, { flags: "wx" })
  );
  await rename(partial, target.file);
};

/** One Maildir message: downloaded into `tmp/`, then moved into `cur/` under its flags. */
const writeMaildirMessage = async (
  walk: Walk,
  email: Email,
  folder: string,
  letters: Map<string, string>
): Promise<number | null> => {
  // Letters are numbered here, in Email order, so the same Account gives the same names.
  const { info, dropped } = maildirInfo(keywordsOf(email), letters);
  const received = new Date(email.receivedAt);
  const name = `${Math.floor(received.getTime() / 1000)}.${email.id}.cubby`;
  const temporary = path.join(folder, "tmp", name);
  if (!(await download(walk, email, temporary))) {
    return null;
  }
  const file = path.join(folder, "cur", `${name}:${info}`);
  await rename(temporary, file);
  await utimes(file, received, received);
  return dropped.length;
};

const exportMaildir = async (
  walk: Walk,
  target: Target,
  ids: string[],
  count: () => void
): Promise<void> => {
  await Promise.all(
    ["cur", "new", "tmp"].map((sub) =>
      mkdir(path.join(target.file, sub), { recursive: true })
    )
  );
  const letters = new Map<string, string>();
  const written = inOrder(emailsOf(walk, ids), (email) =>
    writeMaildirMessage(walk, email, target.file, letters)
  );
  for await (const dropped of written) {
    if (dropped === null) {
      walk.report.vanished += 1;
    } else {
      walk.report.keywordsDropped += dropped;
      count();
    }
  }
  if (letters.size > 0) {
    await writeFile(
      path.join(target.file, "dovecot-keywords"),
      dovecotKeywords(letters)
    );
  }
};

const exportTarget = async (walk: Walk, target: Target): Promise<void> => {
  const label = target.path.join("/");
  const ids = await listIds({
    accountId: walk.accountId,
    client: walk.client,
    filter: { inMailbox: target.mailbox.id },
    method: "Email/query",
    sort: "receivedAt",
  });
  let done = 0;
  const count = () => {
    done += 1;
    walk.report.written += 1;
    if (done % PROGRESS_EVERY === 0) {
      walk.progress(`${label}: ${done} of ${ids.length}`);
    }
  };
  await (walk.format === "mbox"
    ? exportMbox(walk, target, ids, count)
    : exportMaildir(walk, target, ids, count));
  walk.report.files.push({
    emails: done,
    file: path.relative(walk.out, target.file) || ".",
    mailbox: label,
  });
  walk.progress(`Exported ${label}: ${done} Emails`);
};

/**
 * Exports an Account: reads the Session and the Mailboxes, then for each Mailbox lists its Emails by
 * `receivedAt`, reads them with Email/get, and downloads each message's blob into the Mailbox's
 * mbox file or Maildir folder. The walk is live: an Email destroyed meanwhile is skipped and counted
 * as vanished.
 */
export const exportAccount = async (
  profile: Profile,
  accountId: string,
  options: ExportOptions,
  runtime: JmapRuntime = {}
): Promise<Result<ExportReport, CliProblem>> => {
  const client = jmapClient(profile, runtime);
  const session = await client.session(accountId);
  if (session.isErr()) {
    return session;
  }
  const mailboxes = await client.mailboxes(accountId);
  if (mailboxes.isErr()) {
    return mailboxes;
  }
  const targets = planTargets(accountId, mailboxes.value, options);
  if (targets.isErr()) {
    return targets;
  }
  const prepared = await prepareOut(options.out);
  if (prepared.isErr()) {
    return prepared;
  }
  const { capabilities, downloadUrl } = session.value.session;
  const walk: Walk = {
    accountId,
    client,
    downloadUrl,
    format: options.format,
    getBatch: Math.min(
      GET_BATCH,
      capabilities[CORE].maxObjectsInGet ?? GET_BATCH
    ),
    origin: new URL(profile.url).origin,
    out: options.out,
    progress: (line) => runtime.progress?.(line),
    report: {
      accountId,
      files: [],
      format: options.format,
      keywordsDropped: 0,
      mailboxes: targets.value.length,
      out: options.out,
      vanished: 0,
      written: 0,
    },
    scratch: path.join(options.out, ".cubby-export-tmp"),
  };
  walk.progress(
    `Exporting ${targets.value.length} Mailboxes of Account ${accountId} to ${options.out}`
  );
  const mbox = options.format === "mbox";
  try {
    if (mbox) {
      await mkdir(walk.scratch);
    }
    for (const target of targets.value) {
      await exportTarget(walk, target);
    }
  } catch (error) {
    return Result.err({ ...problemOf(error), details: walk.report });
  } finally {
    if (mbox) {
      await rm(walk.scratch, { force: true, recursive: true });
    }
  }
  return Result.ok(walk.report);
};

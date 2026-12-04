#!/usr/bin/env bun
// Measures what one Email/import call costs at several batch sizes, against `wrangler dev` or, with
// `--origin`, a deployed server. For each size and repetition it uploads a fresh, deterministic
// batch (import-corpus.ts), calls Email/import once, and records the call's wall time, the response
// size, how a concurrent Mailbox/get on the same Account fared, and whether threading and dedup
// came out right; locally also the workerd processes' CPU time and peak RSS over the call. If the
// Worker carries the measurement's local-only instrumentation, the Account DO's own counters (R2
// operations, SQLite rows, time per step) come back in the response and are recorded too. Batches
// above the server's import cap answer `requestTooLarge`; raise the cap locally to measure them.
// One request parses within an allowance (ADR 0047): past it the call answers creations `rateLimit`
// for a later request, counted apart; such a creation, and a repeat of one, is left out of the
// dedup check.
/* oxlint-disable no-await-in-loop -- batches are measured one at a time, on purpose */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { generateBatch } from "./import-corpus";
import type { CorpusMessage, CorpusProfile } from "./import-corpus";
import { CACHE_DIR } from "./paths";
import { seedFixtures } from "./seed";
import { startDevServer } from "./server";
import { createTls } from "./tls";

const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

interface Sample {
  size: number;
  rep: number;
  messages: number;
  bytes: number;
  uploadMs: number;
  wallMs: number;
  /** CPU seconds of the workerd processes over the call, in ms; null against a remote server. */
  workerdCpuMs: number | null;
  /** Peak RSS of the workerd processes during the call, and before it, in MB; null if remote. */
  peakRssMb: number | null;
  baseRssMb: number | null;
  responseBytes: number;
  /** The longest a concurrent Mailbox/get on the same Account waited during the import. */
  probeMaxMs: number;
  /** Concurrent Mailbox/get calls that answered during the import, and their median wait. */
  probes: number;
  probeMedianMs: number | null;
  /** Concurrent Mailbox/get calls that failed, with how long each waited. */
  probeErrors: string[];
  created: number;
  alreadyExists: number;
  /** Creations left for a later request, past the request's parse allowance. */
  rateLimited: number;
  otherErrors: number;
  threadsOk: boolean;
  threads: number;
  splitThreads: number;
  mergedThreads: number;
  dedupOk: boolean;
  /** The Account DO's own counters, when the local-only instrumentation is present. */
  inside: Record<string, unknown> | null;
}

const usage = `Usage: bun packages/conformance/src/import-measure.ts [--sizes 50,100,200,500] [--reps 3] [--seed 1] [--corpus default|large] [--origin https://mail.example.org]

--origin measures a deployed server instead of wrangler dev. It imports into the Account of the
app password in IMPORT_MEASURE_TOKEN (a disposable test Account: every batch stays there), and
records no workerd CPU or memory; read those from Workers Logs.`;

interface PsRow {
  comm: string;
  pid: number;
  ppid: number;
}

/** Adds to `mine` every row whose parent is in it; true if any was added. */
const adoptChildren = (rows: PsRow[], mine: Set<number>): boolean => {
  let grew = false;
  for (const row of rows) {
    if (mine.has(row.ppid) && !mine.has(row.pid)) {
      mine.add(row.pid);
      grew = true;
    }
  }
  return grew;
};

/** Every descendant of this process whose command is workerd. */
const workerdPids = async (): Promise<number[]> => {
  const out = await new Response(
    Bun.spawn(["ps", "-A", "-o", "pid=,ppid=,comm="]).stdout
  ).text();
  const rows = out
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .map(([pid, ppid, ...comm]) => ({
      comm: comm.join(" "),
      pid: Number(pid),
      ppid: Number(ppid),
    }));
  const mine = new Set([process.pid]);
  while (adoptChildren(rows, mine)) {
    // Until no row is added.
  }
  return rows
    .filter((row) => mine.has(row.pid) && row.comm.includes("workerd"))
    .map((row) => row.pid);
};

interface Usage {
  cpuMs: number;
  rssMb: number;
}

/** Summed CPU time (ms) and RSS (MB) of the given processes. */
const usageOf = async (pids: number[]): Promise<Usage> => {
  const out = await new Response(
    Bun.spawn(["ps", "-o", "time=,rss=", "-p", pids.join(",")]).stdout
  ).text();
  let cpuMs = 0;
  let rssKb = 0;
  for (const line of out.trim().split("\n")) {
    const [time = "0:0", rss = "0"] = line.trim().split(/\s+/u);
    // macOS `ps` prints [[hh:]mm:]ss.cc.
    const parts = time.split(":").map(Number);
    let seconds = 0;
    for (const part of parts) {
      seconds = seconds * 60 + part;
    }
    cpuMs += seconds * 1000;
    rssKb += Number(rss);
  }
  return { cpuMs, rssMb: rssKb / 1024 };
};

/** A JMAP response; the instrumented Account DO adds `_measure`. */
interface JmapBody {
  methodResponses: [string, Record<string, unknown>, string][];
  _measure?: Record<string, unknown>;
}

interface ImportResponse {
  created?: Record<string, { id: string; threadId: string }>;
  notCreated?: Record<string, { type: string; existingId?: string }>;
}

interface Api {
  call: (methodCalls: unknown[]) => Promise<{ text: string; body: JmapBody }>;
  upload: (bytes: Uint8Array) => Promise<string>;
}

type Request = (pathname: string, init?: RequestInit) => Promise<Response>;

const api = (request: Request, token: string, accountId: string): Api => {
  const auth = { authorization: `Bearer ${token}` };
  return {
    call: async (methodCalls) => {
      const response = await request("/jmap/api", {
        body: JSON.stringify({ methodCalls, using: USING }),
        headers: { ...auth, "content-type": "application/json" },
        method: "POST",
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`JMAP HTTP ${response.status}: ${text.slice(0, 500)}`);
      }
      return { body: JSON.parse(text) as JmapBody, text };
    },
    upload: async (bytes) => {
      const response = await request(`/jmap/upload/${accountId}`, {
        body: bytes,
        headers: { ...auth, "content-type": "message/rfc822" },
        method: "POST",
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(
          `upload HTTP ${response.status}: ${text.slice(0, 500)}`
        );
      }
      return (JSON.parse(text) as { blobId: string }).blobId;
    },
  };
};

/** The `list` of the first method response (a /get). */
const listOf = (body: JmapBody): unknown[] =>
  (body.methodResponses[0]?.[1].list as unknown[] | undefined) ?? [];

/** Uploads every message, four at a time (the Session's maxConcurrentUpload). */
const uploadAll = async (
  client: Api,
  messages: CorpusMessage[]
): Promise<string[]> => {
  const ids: string[] = Array.from({ length: messages.length }, () => "");
  let next = 0;
  const worker = async () => {
    while (next < messages.length) {
      const index = next;
      next += 1;
      ids[index] = await client.upload((messages[index] as CorpusMessage).raw);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return ids;
};

type Created = NonNullable<ImportResponse["created"]>;
type NotCreated = NonNullable<ImportResponse["notCreated"]>;

/** Whether a repeat was refused as its original. */
const refusedAs = (
  error: NotCreated[string] | undefined,
  original: Created[string] | undefined
): boolean =>
  error?.type === "alreadyExists" && error.existingId === original?.id;

/** Whether creation `index` was left for a later request (`rateLimit`). */
const limited = (notCreated: NotCreated, index: number | null): boolean =>
  index !== null && notCreated[`m${index}`]?.type === "rateLimit";

/** Whether one message came out right: an original created, a repeat refused as its original. */
const dedupOkFor = (
  message: CorpusMessage,
  index: number,
  created: Created,
  notCreated: NotCreated
): boolean =>
  message.duplicateOf === null
    ? `m${index}` in created
    : refusedAs(notCreated[`m${index}`], created[`m${message.duplicateOf}`]);

/** Each created Email's Thread, read back after the call: a merge later in the batch moves earlier Emails. */
const readThreads = async (
  client: Api,
  accountId: string,
  ids: string[]
): Promise<Map<string, string>> => {
  const threadOf = new Map<string, string>();
  for (let start = 0; start < ids.length; start += 500) {
    const { body } = await client.call([
      [
        "Email/get",
        {
          accountId,
          ids: ids.slice(start, start + 500),
          properties: ["threadId"],
        },
        "g",
      ],
    ]);
    for (const email of listOf(body) as {
      id: string;
      threadId: string;
    }[]) {
      threadOf.set(email.id, email.threadId);
    }
  }
  return threadOf;
};

const addTo = (map: Map<string, Set<string>>, key: string, value: string) => {
  const set = map.get(key) ?? new Set();
  set.add(value);
  map.set(key, set);
};

/** The JMAP Thread of message `index`, if it was created and read back. */
const threadIdOf = (
  index: number,
  created: Created,
  threadOf: Map<string, string>
): string | undefined => {
  const entry = created[`m${index}`];
  return entry ? threadOf.get(entry.id) : undefined;
};

/** A generated thread spread over several Threads is split; a Thread holding several is merged. */
const checkThreads = (
  messages: CorpusMessage[],
  created: Created,
  threadOf: Map<string, string>
) => {
  const byThread = new Map<string, Set<string>>();
  const owners = new Map<string, Set<string>>();
  for (const [index, message] of messages.entries()) {
    const threadId = threadIdOf(index, created, threadOf);
    if (threadId) {
      addTo(byThread, message.thread, threadId);
      addTo(owners, threadId, message.thread);
    }
  }
  const split = [...byThread.values()].filter((set) => set.size > 1).length;
  const merged = [...owners.values()].filter((set) => set.size > 1).length;
  return {
    mergedThreads: merged,
    splitThreads: split,
    threads: byThread.size,
    threadsOk: split === 0 && merged === 0,
  };
};

/** Checks the Email/import answer against the corpus: dedup, then threading through Email/get. */
const verify = async (
  client: Api,
  accountId: string,
  messages: CorpusMessage[],
  response: ImportResponse
) => {
  const created = response.created ?? {};
  const notCreated = response.notCreated ?? {};
  const alreadyExists = Object.values(notCreated).filter(
    (error) => error.type === "alreadyExists"
  ).length;
  const rateLimited = Object.values(notCreated).filter(
    (error) => error.type === "rateLimit"
  ).length;
  const threadOf = await readThreads(
    client,
    accountId,
    Object.values(created).map((entry) => entry.id)
  );
  return {
    ...checkThreads(messages, created, threadOf),
    alreadyExists,
    created: Object.keys(created).length,
    dedupOk: messages.every(
      (message, index) =>
        limited(notCreated, index) ||
        limited(notCreated, message.duplicateOf) ||
        dedupOkFor(message, index, created, notCreated)
    ),
    otherErrors: Object.keys(notCreated).length - alreadyExists - rateLimited,
    rateLimited,
  };
};

const median = (values: number[]): number | null => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length === 0
    ? null
    : (sorted[Math.floor(sorted.length / 2)] as number);
};

interface MeasureOptions {
  size: number;
  rep: number;
  seed: number;
  corpus: CorpusProfile;
  /** Prefixed to every Message-ID and subject, so a remote Account's earlier runs never dedup. */
  run: string;
  /** The workerd processes to sample; null against a remote server. */
  pids: number[] | null;
}

interface Mailboxes {
  inbox: string;
  archive: string;
}

/** The Email/import `emails` of a batch: every other one seen, every fourth filed in Archive. */
const importEmails = (
  messages: CorpusMessage[],
  blobIds: string[],
  mailboxes: Mailboxes
) =>
  Object.fromEntries(
    messages.map((message, index) => [
      `m${index}`,
      {
        blobId: blobIds[index],
        keywords: index % 2 === 0 ? { $seen: true } : {},
        mailboxIds: {
          [index % 4 === 0 ? mailboxes.archive : mailboxes.inbox]: true,
        },
        receivedAt: message.receivedAt,
      },
    ])
  );

/** While `running.importing`, the peak RSS of `pids`, sampled every 50 ms; null if remote. */
const sampleRss = async (
  pids: number[] | null,
  running: { importing: boolean }
): Promise<{ before: Usage | null; peak: Promise<number> }> => {
  if (!pids) {
    return { before: null, peak: Promise.resolve(0) };
  }
  const before = await usageOf(pids);
  const peak = (async () => {
    let rss = before.rssMb;
    while (running.importing) {
      const now = await usageOf(pids);
      rss = Math.max(rss, now.rssMb);
      await Bun.sleep(50);
    }
    return rss;
  })();
  return { before, peak };
};

interface Probes {
  probeMaxMs: number;
  probeErrors: string[];
  probeWaits: number[];
}

/** One Mailbox/get, timed into `probes`. */
const probeOnce = async (
  client: Api,
  accountId: string,
  inbox: string,
  probes: Probes,
  running: { importing: boolean }
) => {
  const sent = performance.now();
  try {
    await client.call([
      ["Mailbox/get", { accountId, ids: [inbox], properties: ["id"] }, "p"],
    ]);
    if (running.importing) {
      probes.probeWaits.push(performance.now() - sent);
    }
  } catch (error) {
    probes.probeErrors.push(
      `${Math.round(performance.now() - sent)} ms: ${String(error).slice(0, 120)}`
    );
  }
  probes.probeMaxMs = Math.max(probes.probeMaxMs, performance.now() - sent);
};

/**
 * A second client's Mailbox/get during the import shows how long the Account is held: the Account
 * DO runs one operation at a time.
 */
const probe = async (
  client: Api,
  accountId: string,
  inbox: string,
  running: { importing: boolean }
): Promise<Probes> => {
  const probes: Probes = { probeErrors: [], probeMaxMs: 0, probeWaits: [] };
  await Bun.sleep(50);
  while (running.importing) {
    await probeOnce(client, accountId, inbox, probes, running);
    await Bun.sleep(100);
  }
  return probes;
};

/** The workerd processes' CPU time over the call and their RSS before it and at peak; null if remote. */
const processUsage = (
  before: Usage | null,
  after: Usage | null,
  peakRss: number
) => {
  if (!before || !after) {
    return { baseRssMb: null, peakRssMb: null, workerdCpuMs: null };
  }
  return {
    baseRssMb: before.rssMb,
    peakRssMb: Math.max(peakRss, after.rssMb),
    workerdCpuMs: after.cpuMs - before.cpuMs,
  };
};

const measure = async (
  client: Api,
  accountId: string,
  mailboxes: Mailboxes,
  options: MeasureOptions
): Promise<Sample> => {
  const { size, rep, pids } = options;
  const messages = generateBatch(
    options.seed * 1_000_003 + size * 31 + rep,
    size,
    `${options.run}r${rep}n${size}`,
    options.corpus
  );
  const bytes = messages.reduce((sum, message) => sum + message.raw.length, 0);
  const uploadStart = performance.now();
  const blobIds = await uploadAll(client, messages);
  const uploadMs = performance.now() - uploadStart;
  const emails = importEmails(messages, blobIds, mailboxes);
  const running = { importing: true };
  const { before, peak } = await sampleRss(pids, running);
  const probes = probe(client, accountId, mailboxes.inbox, running);
  const start = performance.now();
  const { body, text } = await client.call([
    ["Email/import", { accountId, emails }, "i"],
  ]);
  const wallMs = performance.now() - start;
  running.importing = false;
  const [peakRss, { probeWaits, ...probed }] = await Promise.all([
    peak,
    probes,
  ]);
  const after = pids ? await usageOf(pids) : null;
  const [name, response] = body.methodResponses[0] ?? ["", {}];
  if (name !== "Email/import") {
    throw new Error(`Email/import of ${size} answered ${text.slice(0, 300)}`);
  }
  const checked = await verify(
    client,
    accountId,
    messages,
    response as ImportResponse
  );
  // The instrumented Account DO adds its counters to the response; they are not part of its size.
  const { _measure: inside = null, ...rest } = body;
  return {
    ...checked,
    ...probed,
    ...processUsage(before, after, peakRss),
    bytes,
    inside,
    messages: size,
    probeMedianMs: median(probeWaits),
    probes: probeWaits.length,
    rep,
    responseBytes: new TextEncoder().encode(JSON.stringify(rest)).length,
    size,
    uploadMs,
    wallMs,
  };
};

const round = (value: unknown): string =>
  typeof value === "number" ? String(Math.round(value)) : "-";

/** The Account of `token` on a deployed server, from its Session. */
const remoteAccount = async (
  request: Request,
  token: string
): Promise<string> => {
  const response = await request("/jmap/session", {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(`Session HTTP ${response.status}`);
  }
  const session = (await response.json()) as {
    primaryAccounts?: Record<string, string>;
  };
  const accountId = session.primaryAccounts?.["urn:ietf:params:jmap:mail"];
  if (!accountId) {
    throw new Error("the Session names no mail Account");
  }
  return accountId;
};

interface Options {
  sizes: number[];
  reps: number;
  seed: number;
  corpus: CorpusProfile;
  origin: string | undefined;
}

/** The command line, or null after printing the usage for --help. */
const parseOptions = (): Options | null => {
  const { values } = parseArgs({
    options: {
      corpus: { default: "default", type: "string" },
      help: { type: "boolean" },
      origin: { type: "string" },
      reps: { default: "3", type: "string" },
      seed: { default: "1", type: "string" },
      sizes: { default: "50,100,200,500", type: "string" },
    },
  });
  if (values.help) {
    console.log(usage);
    return null;
  }
  if (values.corpus !== "default" && values.corpus !== "large") {
    throw new Error(`unknown corpus ${values.corpus}\n${usage}`);
  }
  return {
    corpus: values.corpus,
    origin: values.origin,
    reps: Number(values.reps),
    seed: Number(values.seed),
    sizes: values.sizes.split(",").map(Number),
  };
};

/** The server measured, and how to reach and stop it. */
interface Target {
  request: Request;
  token: string;
  accountId: string;
  pids: number[] | null;
  run: string;
  logPath: string | null;
  stop: () => Promise<void>;
}

/** A deployed server, through the app password in IMPORT_MEASURE_TOKEN. */
const remoteTarget = async (
  originUrl: string,
  started: number
): Promise<Target> => {
  const { origin } = new URL(originUrl);
  const { IMPORT_MEASURE_TOKEN: token } = process.env;
  if (!token) {
    throw new Error(`--origin needs IMPORT_MEASURE_TOKEN\n${usage}`);
  }
  const request: Request = (pathname, init) =>
    fetch(`${origin}${pathname}`, init);
  const target = {
    accountId: await remoteAccount(request, token),
    logPath: null,
    pids: null,
    request,
    run: `x${started.toString(36)}`,
    stop: () => Promise.resolve(),
    token,
  };
  console.log(`measuring ${origin}, Account ${target.accountId}`);
  return target;
};

/** `wrangler dev`, seeded with the conformance fixtures. */
const localTarget = async (dir: string): Promise<Target> => {
  const tls = await createTls(path.join(dir, "tls"), []);
  const server = await startDevServer({ dir, tls });
  try {
    const fixtures = await seedFixtures(server);
    return {
      accountId: fixtures.primary.accountId,
      logPath: server.logPath,
      pids: await workerdPids(),
      request: server.request,
      // Fresh local state each run: the same seed gives the same bytes.
      run: "",
      stop: server.stop,
      token: fixtures.primary.appPassword,
    };
  } catch (error) {
    await server.stop();
    throw error;
  }
};

/** The Account's Inbox and Archive. */
const readMailboxes = async (
  client: Api,
  accountId: string
): Promise<Mailboxes> => {
  const { body } = await client.call([
    ["Mailbox/get", { accountId, properties: ["role"] }, "m"],
  ]);
  const roles = new Map(
    (listOf(body) as { id: string; role: string }[]).map((mailbox) => [
      mailbox.role,
      mailbox.id,
    ])
  );
  return {
    archive: roles.get("archive") ?? "",
    inbox: roles.get("inbox") ?? "",
  };
};

const probeSummary = (sample: Sample): string =>
  `concurrent Mailbox/get ${sample.probes} answered, median ${round(sample.probeMedianMs)} ms, up to ${round(sample.probeMaxMs)} ms${sample.probeErrors.length > 0 ? ` (failed: ${sample.probeErrors.join("; ")})` : ""}`;

const threadSummary = (sample: Sample): string =>
  `threads ${sample.threads} ${sample.threadsOk ? "ok" : `WRONG (split ${sample.splitThreads}, merged ${sample.mergedThreads})`} dedup ${sample.dedupOk ? "ok" : "WRONG"}`;

/** One line per sample; workerd CPU and memory only when measured locally. */
const sampleLine = (sample: Sample, local: boolean): string =>
  [
    `n=${sample.size} rep=${sample.rep}`,
    `${(sample.bytes / 1e6).toFixed(1)} MB`,
    `wall ${round(sample.wallMs)} ms`,
    ...(local
      ? [
          `workerd cpu ${round(sample.workerdCpuMs)} ms`,
          `rss ${round(sample.baseRssMb)}->${round(sample.peakRssMb)} MB`,
        ]
      : []),
    `response ${sample.responseBytes} B`,
    probeSummary(sample),
    `created ${sample.created} dup ${sample.alreadyExists} later ${sample.rateLimited} err ${sample.otherErrors}`,
    threadSummary(sample),
    sample.inside ? `DO ${JSON.stringify(sample.inside)}` : "no DO counters",
  ].join(" | ");

/** Every size, `reps` times over, written to `dir`/results.json. */
const measureAll = async (target: Target, options: Options, dir: string) => {
  const { accountId } = target;
  const client = api(target.request, target.token, accountId);
  const mailboxes = await readMailboxes(client, accountId);
  const samples: Sample[] = [];
  for (let rep = 1; rep <= options.reps; rep += 1) {
    for (const size of options.sizes) {
      const sample = await measure(client, accountId, mailboxes, {
        corpus: options.corpus,
        pids: target.pids,
        rep,
        run: target.run,
        seed: options.seed,
        size,
      });
      samples.push(sample);
      console.log(sampleLine(sample, target.pids !== null));
    }
  }
  const out = path.join(dir, "results.json");
  await writeFile(out, `${JSON.stringify(samples, null, 2)}\n`);
  console.log(
    `results: ${out}${target.logPath ? `\nwrangler log: ${target.logPath}` : ""}`
  );
};

const main = async () => {
  const options = parseOptions();
  if (!options) {
    return;
  }
  const started = Date.now();
  const dir = path.join(CACHE_DIR, "import-measure", String(started));
  await mkdir(dir, { recursive: true });
  const target = options.origin
    ? await remoteTarget(options.origin, started)
    : await localTarget(dir);
  const stop = async () => {
    await target.stop();
    process.exit(130);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await measureAll(target, options, dir);
  } finally {
    await target.stop();
  }
};

await main();

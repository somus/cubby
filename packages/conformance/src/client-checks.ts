// What the real-client runs (aerc, meli) share: finding the client, its sandboxed home and
// environment, the messages delivered before it starts, the client process, and named checks with
// the same semantics as the jmap-client crate: checks run in order, each stops at its first failed
// step and reports that error, and a check whose prerequisite did not pass is reported as a skip
// naming it, so every run reports every check.
/* oxlint-disable no-await-in-loop -- checks drive one client, one after another */
import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { runEnv } from "./env";
import {
  checkNoAllMailbox,
  checkSent,
  deliver,
  poll,
  ROLE_MAILBOXES,
} from "./mail";
import { inboundFixtures, liveFixture, SENDER } from "./messages";
import type { FixtureMessage } from "./messages";
import { CACHE_DIR } from "./paths";
import { log, must, SuiteUnavailableError } from "./suite";
import type { RunContext } from "./suite";
import type { ActualResult } from "./table";
import { startTui } from "./tui";
import type { Tui, TuiOptions } from "./tui";

export interface ClientCheck {
  id: string;
  /** Checks that must pass first; if one did not, this one is skipped. */
  needs?: string[];
  /** Why the check cannot run against this client at all; it is then reported as a skip. */
  unsupported?: string;
  /** Throws to fail. */
  run: () => Promise<void>;
}

/** Observations about how the client presents the server, logged and kept in `notes.txt`. */
export interface Notes {
  add: (text: string) => Promise<void>;
}

const createNotes = (label: string, file: string): Notes => ({
  add: async (text) => {
    log(`${label} note: ${text}`);
    await appendFile(file, `${text}\n`);
  },
});

/** A file's text, or undefined while it does not exist (a client's log, a file it saved). */
export const readText = async (file: string): Promise<string | undefined> => {
  try {
    return await readFile(file, "utf-8");
  } catch {
    return undefined;
  }
};

/**
 * The environment a client runs with: the allowlisted one from `src/env.ts`, with HOME, the XDG
 * directories and TMPDIR all under `home`, so nothing is read from or written to the Operator's
 * own config. Creates `home`.
 */
export const clientEnv = async (
  home: string,
  extra: Record<string, string | undefined> = {}
): Promise<Record<string, string>> => {
  await mkdir(path.join(home, "tmp"), { recursive: true });
  return runEnv({
    HOME: home,
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    TERM: "xterm-256color",
    TMPDIR: path.join(home, "tmp"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_DATA_HOME: path.join(home, "data"),
    ...extra,
  });
};

/**
 * Finds the client `name` on PATH and asks it for its version, in a scratch home under
 * `.conformance/probe/` like a run's; warns when it is not the release `pinned` (its version line,
 * or that line's first words). Throws SuiteUnavailableError when the client is not installed.
 */
export const findClient = async (
  name: string,
  versionFlag: string,
  pinned: string
): Promise<string> => {
  const binary = Bun.which(name);
  if (!binary) {
    throw new SuiteUnavailableError(
      `${name} is not on PATH; install it (for example \`brew install ${name}\`)`
    );
  }
  const home = path.join(CACHE_DIR, "probe", name);
  await rm(home, { force: true, recursive: true });
  const env = await clientEnv(home);
  const version = await must([binary, versionFlag], home, env);
  if (version !== pinned && !version.startsWith(`${pinned} `)) {
    log(
      `WARNING: ${version} is not ${pinned}, which the table was made with; differences may come from the client.`
    );
  }
  log(`Using ${version}`);
  return binary;
};

/** What every client run starts from. */
export interface ClientStage {
  label: string;
  /** The client's home, under the run directory. */
  home: string;
  notes: Notes;
  /** The four messages delivered before the client starts, in order. */
  inbound: FixtureMessage[];
  plain: FixtureMessage;
  html: FixtureMessage;
  attachment: FixtureMessage;
  nonAscii: FixtureMessage;
  /** The message the live-update check delivers while the client runs. */
  live: FixtureMessage;
}

/** Creates the client's home and delivers the four inbound messages to the primary User. */
export const setStage = async (
  context: RunContext,
  client: string
): Promise<ClientStage> => {
  const { dir, fixtures, mode, server } = context;
  const { primary } = fixtures;
  const label = `[${client} ${mode}]`;
  const home = path.join(dir, client);
  await mkdir(home, { recursive: true });
  const inbound = inboundFixtures(primary.address);
  for (const message of inbound) {
    await deliver(server, { from: SENDER, to: primary.address }, message.raw);
  }
  const [plain, html, attachment, nonAscii] = inbound as [
    FixtureMessage,
    FixtureMessage,
    FixtureMessage,
    FixtureMessage,
  ];
  return {
    attachment,
    home,
    html,
    inbound,
    label,
    live: liveFixture(primary.address),
    nonAscii,
    notes: createNotes(label, path.join(dir, "notes.txt")),
    plain,
  };
};

/** The client's process, which checks start (and restart); the current one, wherever asked for. */
export interface ClientProcess {
  /** Starts the client; the harness stops it on Ctrl-C, writing its transcript. */
  start: (options: TuiOptions) => Tui;
  current: () => Tui;
  waitFor: (
    test: (screen: string) => boolean,
    what: string,
    timeoutMs?: number
  ) => Promise<string>;
  stop: () => Promise<void>;
}

export const clientProcess = (
  context: RunContext,
  name: string
): ClientProcess => {
  let tui: Tui | undefined;
  const current = () => {
    if (!tui) {
      throw new Error(`${name} is not running`);
    }
    return tui;
  };
  return {
    current,
    start: (options) => {
      tui = startTui(options);
      context.track(tui.stop);
      return tui;
    },
    stop: async () => {
      await tui?.stop();
    },
    waitFor: (test, what, timeoutMs) =>
      current().waitForScreen(test, what, timeoutMs),
  };
};

/** Whether `folders` has every role Mailbox, by the server's names. */
const hasRoleMailboxes = (folders: string[]): boolean =>
  ROLE_MAILBOXES.every((name) => folders.includes(name));

/** Whether every one of `subjects` is in one of `rows`. */
export const listsAll = (rows: string[], subjects: string[]): boolean =>
  subjects.every((subject) => rows.some((row) => row.includes(subject)));

/** Whether `rows` is exactly one row, the one with `subject`. */
export const listsOnly = (rows: string[], subject: string): boolean =>
  rows.length === 1 && rows[0]?.includes(subject) === true;

/** Names listed more than once, ignoring case when `caseless`. */
export const duplicates = (names: string[], caseless = false): string[] => {
  const keys = names.map((name) => (caseless ? name.toLowerCase() : name));
  return names.filter((_, index) => keys.indexOf(keys[index] ?? "") !== index);
};

/** Throws when a folder is listed more than once, ignoring case when `caseless`. */
export const checkListedOnce = (folders: string[], caseless = false): void => {
  const twice = duplicates(folders, caseless);
  if (twice.length > 0) {
    throw new Error(
      `folders listed twice${caseless ? " (ignoring case)" : ""}: ${twice.join(", ")}`
    );
  }
};

/**
 * The mailbox-tree check: waits until the client's `sidebar` lists every role Mailbox, notes the
 * folders as `label`, and throws when one is listed twice.
 */
export const checkMailboxTree = async (
  run: { client: ClientProcess; stage: ClientStage },
  sidebar: (screen: string) => string[],
  label: string
): Promise<void> => {
  const text = await run.client.waitFor(
    (current) => hasRoleMailboxes(sidebar(current)),
    "the role Mailboxes in the sidebar"
  );
  const folders = sidebar(text);
  await run.stage.notes.add(`${label}: ${folders.join(" | ")}`);
  checkListedOnce(folders);
};

/**
 * The no-all-mail check: Cubby keeps no All Mail Mailbox (ADR 0011, docs/adr/0011-no-stored-all-mail-mailbox.md), so the
 * server lists none and neither do the client's `folders`.
 */
export const checkNoAllMail = async (
  context: RunContext,
  stage: ClientStage,
  folders: string[]
): Promise<void> => {
  await checkNoAllMailbox(context.server, context.fixtures.primary);
  const listed = folders.filter((name) => name.toLowerCase() === "all mail");
  if (listed.length > 0) {
    throw new Error(`the sidebar lists ${listed.join(", ")}`);
  }
  await stage.notes.add(
    `no All Mail Mailbox on the server or in the sidebar: ${folders.join(" | ")}`
  );
};

/** Waits for the attachment the client saved into `dir` and checks its bytes. */
export const checkSavedReport = async (
  dir: string,
  client: string
): Promise<void> => {
  const content = await poll(
    () => readText(path.join(dir, "report.txt")),
    `${client} did not save report.txt`
  );
  if (content !== "Revenue: 42\nCosts: 17\n") {
    throw new Error(`report.txt was saved as ${JSON.stringify(content)}`);
  }
};

/** Checks the message the client sent to the secondary User (`checkSent`) and notes the copies. */
export const checkSentCopies = async (
  context: RunContext,
  stage: ClientStage,
  subject: string
): Promise<void> => {
  const { primary, secondary } = context.fixtures;
  const copies = await checkSent(context.server, primary, secondary, subject);
  await stage.notes.add(
    `sent copy in ${copies.sent.join(" + ")}; received copy in ${copies.received.join(" + ")}`
  );
};

/**
 * The checks to run: those `selected` and, transitively, the checks they need, in order. With no
 * selection, all of them.
 */
export const selectChecks = (
  checks: ClientCheck[],
  selected?: (id: string) => boolean
): ClientCheck[] => {
  if (!selected) {
    return checks;
  }
  const wanted = new Set(
    checks.filter((check) => selected(check.id)).map((check) => check.id)
  );
  for (const check of checks.toReversed()) {
    if (wanted.has(check.id)) {
      for (const id of check.needs ?? []) {
        wanted.add(id);
      }
    }
  }
  return checks.filter((check) => wanted.has(check.id));
};

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The first of `check`'s prerequisites that did not pass, if any. */
const blockedBy = (
  check: ClientCheck,
  results: Map<string, ActualResult>
): string | undefined =>
  (check.needs ?? []).find((id) => results.get(id)?.status !== "pass");

const runOne = async (
  label: string,
  check: ClientCheck
): Promise<ActualResult> => {
  if (check.unsupported !== undefined) {
    return { error: check.unsupported, required: true, status: "skip" };
  }
  try {
    await check.run();
    return { required: true, status: "pass" };
  } catch (error) {
    const text = message(error);
    log(`${label} ${check.id} failed: ${text}`);
    return { error: text, failures: [text], required: true, status: "fail" };
  }
};

/**
 * Runs the checks `selected` picks (all when undefined) and the checks they need, in order, and
 * returns one result per selected check.
 */
export const runChecks = async (
  label: string,
  checks: ClientCheck[],
  selected?: (id: string) => boolean
): Promise<Map<string, ActualResult>> => {
  const results = new Map<string, ActualResult>();
  for (const check of selectChecks(checks, selected)) {
    const blocked = blockedBy(check, results);
    results.set(
      check.id,
      blocked === undefined
        ? await runOne(label, check)
        : {
            error: `needs ${blocked}, which did not pass`,
            required: true,
            status: "skip",
          }
    );
  }
  return new Map(
    [...results].filter(([id]) => selected === undefined || selected(id))
  );
};

/**
 * Runs a client's checks as `runChecks` does, with `--filter` as a glob over check ids, then stops
 * the client and says where its log and last screen are.
 */
export const runClientChecks = async (
  context: RunContext,
  stage: ClientStage,
  run: { checks: ClientCheck[]; client: ClientProcess; logPath: string }
): Promise<Map<string, ActualResult>> => {
  const glob =
    context.filter === undefined ? undefined : new Bun.Glob(context.filter);
  try {
    return await runChecks(
      stage.label,
      run.checks,
      glob && ((id) => glob.match(id))
    );
  } finally {
    await run.client.stop();
    log(
      `${stage.label} log ${run.logPath}, final screen ${path.join(stage.home, "terminal.log.screen")}`
    );
  }
};

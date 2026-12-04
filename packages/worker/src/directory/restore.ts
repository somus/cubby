/* oxlint-disable no-await-in-loop -- a dump's frames are read and replayed in order */
// Directory restore (docs/ops/directory-restore.md): a CBY1 Directory dump, a day's
// or a switch's snapshot (`./backup.ts`), replayed into a new, separately named, empty Directory
// object, which stays replay-only until a deploy names it in `DIRECTORY_NAME`, and the read-only
// report of what the live Directory has that the replay lacks.
//
// The replay runs in steps, one a request, each a counted amount of work (ADR 0054), with its
// position saved in the replay mark. A first pass reads the dump frame by frame and inserts every
// row but those of tables whose foreign keys name a table later in the dump (addresses before
// domains, credentials and Grants before users); a second pass reads it again for those, once every
// row they name is in, so a dangling key fails the replay instead of the commit. A step commits its
// rows and its position in one transaction, at frames that close every row they started, so a step
// that fails or is cut short leaves the replay where the last one left it and a rerun goes on from
// there. It accepts only a dump at this build's schema versions. It is checked by the backup's
// skip-rule digest: chained over the dump's frames as read, and over a dump of the replayed tables
// made as the nightly backup makes one, a backup slice a step.
import { LATEST_SCHEMA_VERSION } from "@cubby/directory";
import type { Db, SqlValue } from "@cubby/directory";

import { tablePlans } from "../backup/cby1";
import { Cby1Reader, UNREADABLE } from "../backup/cby1-read";
import type { Cby1Cursor, Cby1Frame, Cby1Row } from "../backup/cby1-read";
import type { InternalContext } from "../contracts";
import { R2_STALLED } from "../r2-deadline";
import { errorDetail, StatusError } from "../status-error";
import {
  chain,
  directoryDigestSlice,
  directoryDump,
  startDirectoryDigest,
} from "./backup";
import type { DirectoryBackupState } from "./backup";
import { WORKER_SCHEMA_VERSION } from "./worker-schema";

/** The storage key whose presence makes a Directory object replay-only while it is not the live one. */
export const REPLAY_KEY = "restore.replay";

/** Tables a fresh Directory already holds rows of, its schema versions: the dump's replace them. */
const SEEDED = new Set(["meta", "do_meta"]);

/** What a replay compares across the live Directory and the replayed one. */
export interface DirectoryFacts {
  accounts: { id: string; generation: number }[];
  /** Each User's row as JSON, by id. */
  users: Record<string, string>;
  appPasswords: string[];
  grants: string[];
  /** Session token hashes. */
  sessions: string[];
}

export interface DirectoryReplay {
  /** When the dump started (its header's `createdAt`). */
  createdAt: number;
  frames: number;
  /** Rows replayed per table. */
  rows: Record<string, number>;
  /** SHA-256 chained over the dump's frames as read: the digest its backup recorded. */
  dumpDigest: string;
  /** The same chain over the replayed tables, dumped as a nightly backup dumps them. */
  digest: string;
}

/**
 * Where a replay stands, saved in the replay mark after each step: the pass (`rows`, then `held`
 * for the held tables' rows, then `digest`), the reader's position in the pass, and what the first
 * pass has counted and chained.
 */
export interface ReplayState {
  from: string;
  /**
   * The Directory and Worker schema versions of the build that started it: a step by a build at
   * other versions is refused, so a replay never mixes the rows of two schemas.
   */
  schema: { directory: number; worker: number };
  phase: "rows" | "held" | "digest" | "done";
  cursor: Cby1Cursor | null;
  createdAt: number | null;
  /** Data frames of the dump, the trailer's included; 0 until the first pass has read them. */
  frames: number;
  rows: Record<string, number>;
  dumpDigest: string;
  /** The digest dump of the replayed tables, while the `digest` pass runs. */
  dump: DirectoryBackupState | null;
  digest: string | null;
}

/** The replay mark's value: what it replays, since when, and where it stands. */
export interface ReplayMark {
  from: string;
  startedAt: number;
  replay: ReplayState;
  /** Set once a switch's post-steps ran on the target. */
  prepared?: boolean;
}

/** How far a replay has come, for a step's answer. */
export interface ReplayProgress {
  phase: ReplayState["phase"];
  /** Data frames read in this pass, or dumped by the digest. */
  frame: number;
  /** The dump's data frames, once the first pass has read them. */
  frames: number | null;
  /** Rows the first pass has counted so far. */
  rows: number;
}

/**
 * A replay step's answer: refused before it touched the target, failed with its reason (the replay
 * stays where the last step left it), pending with its progress, or done. `startedAt` names the
 * replay (its mark's), for the restore's audit row.
 */
export type ReplayAnswer =
  | {
      refused:
        | "backupNotFound"
        | "liveDirectory"
        | "targetNotEmpty"
        | "replayRunning"
        | "replaySchema";
    }
  | { failed: string }
  | { pending: ReplayProgress }
  | (DirectoryReplay & {
      facts: DirectoryFacts;
      objectId: string;
      startedAt: number;
    });

/** The calls a Directory restore or switch makes on its target object (`./directory-do.ts`). */
export interface DirectoryReplayRpc {
  /**
   * One step of the replay of `from`, a nightly backup's day or a snapshot's key
   * (`directoryDump`), into this object: started in an empty object when the dump exists,
   * continued in one whose mark names the same `from`, refused in any other that holds data or a
   * mark.
   */
  replayStep: (ctx: InternalContext, from: string) => Promise<ReplayAnswer>;
  discardReplay: (
    ctx: InternalContext
  ) => Promise<
    | { refused: "liveDirectory" | "notReplay" | "replayRunning" }
    | { discarded: true }
  >;
  /**
   * A switch's post-steps on its replayed target, once: the AUTOINCREMENT marks raised to the live
   * Directory's, and the switch audited there. The replay mark stays until activation.
   */
  prepareSwitch: (
    ctx: InternalContext,
    step: { from: string; into: string; sequences: Record<string, number> }
  ) => Promise<{ refused: "liveDirectory" | "notReplay" } | { prepared: true }>;
  /** Whether the object carries a replay mark, and whether it holds data. */
  switchState: (
    ctx: InternalContext
  ) => Promise<{ marked: boolean; holdsData: boolean }>;
}

/** A dump the replay cannot take; the replay fails with the reason. */
class ReplayError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`directory replay failed: ${reason}`);
    this.name = "ReplayError";
    this.reason = reason;
  }
}

/**
 * Why a replay failed, for its answer: its own reason, the reader's fixed one or an R2 call's
 * `r2Stalled`. Any other error gives only its name, since its message may quote a decrypted row.
 */
export const replayFailure = (error: unknown): string => {
  if (error instanceof ReplayError) {
    return error.reason;
  }
  if (!(error instanceof Error)) {
    return "Error";
  }
  // A read past its R2 deadline names only the call: worth a replay again.
  if (
    error instanceof StatusError &&
    errorDetail(error).startsWith(R2_STALLED)
  ) {
    return errorDetail(error);
  }
  return error.message.startsWith(UNREADABLE) ? error.message : error.name;
};

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Whether any table holds a row a fresh Directory does not. */
export const holdsData = (db: Db): boolean =>
  tablePlans(db).some(
    (plan) =>
      !SEEDED.has(plan.name) &&
      db.exec(`SELECT 1 FROM ${plan.quoted} LIMIT 1`).length > 0
  );

/** Tables with a foreign key to a table after them in name order, the dump's table order. */
const heldTables = (db: Db): Set<string> =>
  new Set(
    tablePlans(db)
      .map((plan) => plan.name)
      .filter((name) =>
        db
          .exec<{ table: string }>(
            `SELECT "table" FROM pragma_foreign_key_list(?)`,
            name
          )
          .some(({ table }) => table > name)
      )
  );

const insertRows = (db: Db, rows: readonly Cby1Row[]): void => {
  for (const { table, row } of rows) {
    const names = Object.keys(row);
    db.run(
      `INSERT ${SEEDED.has(table) ? "OR REPLACE " : ""}INTO ${quote(table)} (${names.map(quote).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
      ...names.map((name) => row[name] ?? null)
    );
  }
};

/** The dump's header, checked: a Directory dump at the schema versions this build has. */
const dumpCreatedAt = (header: Record<string, unknown> | undefined): number => {
  const { createdAt, kind, schemaVersion, workerSchemaVersion } = header ?? {};
  if (kind !== "directory" || typeof createdAt !== "number") {
    throw new ReplayError("notDirectoryDump");
  }
  if (
    schemaVersion !== LATEST_SCHEMA_VERSION ||
    workerSchemaVersion !== WORKER_SCHEMA_VERSION
  ) {
    throw new ReplayError(
      `dumpSchema:${String(schemaVersion)}/${String(workerSchemaVersion)}, this build ${LATEST_SCHEMA_VERSION}/${WORKER_SCHEMA_VERSION}`
    );
  }
  return createdAt;
};

/**
 * What one step of a replay pass reads before it stops: 6,000 rows or 2 MiB of plaintext, the
 * frame that passes either included, and on to the frame that closes any row split across frames.
 * Inserting costs more as a table and its indexes grow: at 233,000 rows in local workerd
 * (2026-11-03) a step of the first pass took 48 to 260 ms through the target's RPC, of the second
 * 48 to 214 ms; 12,000 rows and 4 MiB took up to 332 ms, 8,000 and 3 MiB up to 363.
 */
export const REPLAY_STEP = { bytes: 2 * 1024 * 1024, rows: 6000 };

/** The schema versions this build replays at. */
export const replaySchema = (): ReplayState["schema"] => ({
  directory: LATEST_SCHEMA_VERSION,
  worker: WORKER_SCHEMA_VERSION,
});

/** A replay of `from` at its start. */
export const startReplay = (from: string): ReplayState => ({
  createdAt: null,
  cursor: null,
  digest: null,
  dump: null,
  dumpDigest: "",
  frames: 0,
  from,
  phase: "rows",
  rows: {},
  schema: replaySchema(),
});

export const replayProgress = (state: ReplayState): ReplayProgress => ({
  frame:
    state.phase === "digest"
      ? (state.dump?.frames ?? 0)
      : (state.cursor?.frame ?? 0),
  frames: state.frames > 0 ? state.frames : null,
  phase: state.phase,
  rows: Object.values(state.rows).reduce((sum, count) => sum + count, 0),
});

/** Commits a step's rows with the replay's new state, which `save` records, in one transaction. */
const commit = (
  db: Db,
  rows: readonly Cby1Row[],
  state: ReplayState,
  save: (state: ReplayState) => void
): void => {
  db.transaction(() => {
    insertRows(db, rows);
    save(state);
  });
};

/** The first pass's account of one frame: its rows counted by table, its lines chained, its header. */
const countFrame = async (
  next: ReplayState,
  frame: Cby1Frame
): Promise<void> => {
  for (const line of frame.rows) {
    next.rows[line.table] = (next.rows[line.table] ?? 0) + 1;
  }
  if (frame.index === 0) {
    next.createdAt = dumpCreatedAt(frame.header);
  }
  next.dumpDigest = await chain(next.dumpDigest, frame.lines);
};

/**
 * Ends a pass at the dump's end: the first checks the header and the trailer and moves to the held
 * tables' pass, the second to the digest.
 */
const endPass = async (
  db: Db,
  secret: string,
  next: ReplayState,
  trailer: Record<string, unknown> | undefined,
  frames: number
): Promise<void> => {
  next.cursor = null;
  if (next.phase === "rows") {
    if (next.createdAt === null || trailer?.frames !== frames) {
      throw new ReplayError("dumpIncomplete");
    }
    next.frames = frames;
    next.phase = "held";
    return;
  }
  next.dump = await startDirectoryDigest(db, secret, next.createdAt ?? 0);
  next.phase = "digest";
};

/** The reader of the dump a replay names, opened at its saved position. */
const openDump = async (
  bucket: R2Bucket,
  secret: string,
  state: ReplayState
): Promise<Cby1Reader> => {
  const dump = directoryDump(state.from);
  if (!dump) {
    throw new ReplayError("notDirectoryDump");
  }
  const reader = new Cby1Reader(
    bucket,
    dump.key,
    "directory",
    dump.date,
    state.cursor
  );
  await reader.open(secret);
  return reader;
};

/**
 * One step of a pass over the dump: reads frames from the saved position and inserts the rows of
 * the pass (all but the held tables', or only theirs), committing them with the new position at
 * each frame that closes its rows, until `REPLAY_STEP` is spent or the dump ends. The first pass
 * also counts and chains the frames and checks the header and the trailer.
 */
const passStep = async (
  db: Db,
  bucket: R2Bucket,
  secret: string,
  state: ReplayState,
  save: (state: ReplayState) => void
): Promise<ReplayState> => {
  const first = state.phase === "rows";
  const reader = await openDump(bucket, secret, state);
  const held = heldTables(db);
  const next: ReplayState = { ...state, rows: { ...state.rows } };
  let rows: Cby1Row[] = [];
  let read = 0;
  let bytes = 0;
  for (;;) {
    const frame = await reader.next();
    if (frame === null || frame.trailer) {
      await endPass(db, secret, next, frame?.trailer, reader.cursor.frame);
      commit(db, rows, next, save);
      return next;
    }
    if (first) {
      await countFrame(next, frame);
    }
    rows.push(...frame.rows.filter((line) => held.has(line.table) !== first));
    read += frame.rows.length;
    bytes += frame.lines.length;
    if (frame.splitOpen) {
      continue;
    }
    next.cursor = reader.cursor;
    commit(db, rows, next, save);
    rows = [];
    if (read >= REPLAY_STEP.rows || bytes >= REPLAY_STEP.bytes) {
      return next;
    }
  }
};

/**
 * One step of a replay into `db`, an empty Directory at the latest schema when it started: a step
 * of either pass over the dump, or one slice of the digest of the replayed tables. `save` records
 * the new state and is called inside the transaction that commits the step's rows.
 */
export const replayStep = async (
  db: Db,
  bucket: R2Bucket,
  secret: string,
  state: ReplayState,
  save: (state: ReplayState) => void
): Promise<ReplayState> => {
  if (state.phase === "rows" || state.phase === "held") {
    return passStep(db, bucket, secret, state, save);
  }
  if (state.phase === "done") {
    return state;
  }
  if (state.dump === null) {
    // A digest pass always starts with its dump (`endPass`): a state without one cannot advance.
    throw new ReplayError("replayStateInvalid");
  }
  const slice = await directoryDigestSlice(db, secret, state.dump);
  const next: ReplayState =
    "next" in slice
      ? { ...state, dump: slice.next }
      : { ...state, digest: slice.digest, dump: null, phase: "done" };
  save(next);
  return next;
};

/** A finished replay's figures. */
export const replayDone = (state: ReplayState): DirectoryReplay => ({
  createdAt: state.createdAt ?? 0,
  digest: state.digest ?? "",
  dumpDigest: state.dumpDigest,
  frames: state.frames,
  rows: state.rows,
});

const ids = (db: Db, sql: string): string[] =>
  db.exec<{ id: string }>(sql).map((row) => row.id);

export const directoryFacts = (db: Db): DirectoryFacts => ({
  accounts: db.exec<{ id: string; generation: number }>(
    "SELECT id, generation FROM accounts ORDER BY id"
  ),
  appPasswords: ids(db, "SELECT id FROM app_passwords ORDER BY id"),
  grants: ids(db, "SELECT id FROM grants ORDER BY id"),
  sessions: ids(db, "SELECT hash AS id FROM session_tokens"),
  users: Object.fromEntries(
    db
      .exec<Record<string, SqlValue>>("SELECT * FROM users ORDER BY id")
      .map((row) => [String(row.id), JSON.stringify(row)])
  ),
});

/**
 * What differs between two sets of keys, seen from the live side: `added` since the dump (the
 * restore loses them) and `removed` since (revoked or deleted, the restore brings them back).
 */
const difference = (live: readonly string[], dump: readonly string[]) => {
  const inDump = new Set(dump);
  const inLive = new Set(live);
  return {
    added: live.filter((key) => !inDump.has(key)),
    removed: dump.filter((key) => !inLive.has(key)),
  };
};

/**
 * The post-step report of a replay, read-only: what the live Directory holds that a Directory
 * restored from the dump would lose or bring back. Accounts the live Directory names at a later
 * generation (moved or restored since the dump) would be routed to former objects until their
 * generations are raised.
 */
export const postStepReport = (
  live: DirectoryFacts,
  dump: DirectoryFacts,
  since: number
) => {
  const generations = new Map(
    dump.accounts.map((row) => [row.id, row.generation])
  );
  const sessions = difference(live.sessions, dump.sessions);
  return {
    accounts: difference(
      live.accounts.map((row) => row.id),
      dump.accounts.map((row) => row.id)
    ),
    appPasswords: difference(live.appPasswords, dump.appPasswords),
    generationsAhead: live.accounts.flatMap((row) => {
      const before = generations.get(row.id);
      return before !== undefined && row.generation > before
        ? [
            {
              accountId: row.id,
              dumpGeneration: before,
              liveGeneration: row.generation,
            },
          ]
        : [];
    }),
    grants: difference(live.grants, dump.grants),
    sessions: {
      added: sessions.added.length,
      removed: sessions.removed.length,
    },
    since: new Date(since).toISOString(),
    users: {
      ...difference(Object.keys(live.users), Object.keys(dump.users)),
      changed: Object.keys(live.users).filter(
        (id) => id in dump.users && dump.users[id] !== live.users[id]
      ),
    },
  };
};

/** Whether a report lists nothing: no Account at a later generation, nothing added, removed or changed. */
export const reportIsEmpty = (
  report: ReturnType<typeof postStepReport>
): boolean => {
  const { accounts, appPasswords, generationsAhead, grants, sessions, users } =
    report;
  return (
    generationsAhead.length === 0 &&
    sessions.added + sessions.removed === 0 &&
    users.changed.length === 0 &&
    [accounts, appPasswords, grants, users].every(
      (list) => list.added.length + list.removed.length === 0
    )
  );
};

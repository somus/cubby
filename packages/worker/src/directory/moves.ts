/* oxlint-disable no-await-in-loop -- a move's steps run in order, one Account at a time */
// Moving an Account to a new Durable Object (docs/ops/account-move.md), and restoring one
// (docs/ops/account-restore.md), driven by the Directory's alarm. One `do_moves` row per Account
// records the phase; each phase is one or two idempotent steps on the objects (`MoveCommand`), so
// a crash anywhere resumes by running the phase again. Exactly one object serves the Account at
// any time: the source until its commit (held, it answers reads and refuses writes), the target
// from then on (the source refers every call to it). The Directory repoints the Account after the
// commit; until then callers reach the target through the source's refusal.
//
// A restore from a dump, or its undo from a former object, is a move whose target builds its store
// from that source instead of copying the held object (`kind` `restore`); a point-in-time recovery
// (`kind` `pitr`) runs on the Account's own object: `marking`, `restoring` (the object restarts on
// its recovered storage), `finishing`, then `restored`.
import type { Db, DirectoryStore } from "@cubby/directory";

import type {
  AccountRpc,
  InternalContext,
  MoveCommand,
  MoveState,
} from "../contracts";
import type { Env } from "../env";
import { accountObjectName } from "../http/rpc";
import { settingsSnapshot } from "./settings";
import { migrateWorkerTables } from "./worker-schema";

const SECOND = 1000;
/** How long a former object keeps its storage after the commit before the job wipes it. */
export const MOVE_GRACE_MS = 24 * 3_600_000;
/**
 * The longest a move may hold its source before its commit: past it the move is given up, so a
 * copy that cannot finish (a fault the target retries for ever, a target that never answers) does
 * not keep the Account read-only. A 250,000-Email Account copies in a few minutes.
 */
export const MOVE_DEADLINE_MS = 2 * 3_600_000;
/** How often the job asks a copying target how far it is. */
const POLL_MS = 2 * SECOND;
/** Failed steps back off from this, doubling, to at most five minutes. */
const BACKOFF_MS = 5 * SECOND;
const MAX_BACKOFF_MS = 5 * 60 * SECOND;
/** Moves advanced per alarm run, and phases one move may pass in a run. */
const MOVES_PER_RUN = 4;
const STEPS_PER_RUN = 6;

export type MovePhase =
  | "holding"
  | "copying"
  | "committing"
  | "grace"
  | "aborting"
  | "failed"
  | "marking"
  | "restoring"
  | "finishing"
  | "restored";

export type MoveKind = "move" | "restore" | "pitr";

/** Phases in which the source is held, the target not yet serving, or a recovery under way. */
const ACTIVE: ReadonlySet<MovePhase> = new Set([
  "holding",
  "copying",
  "committing",
  "aborting",
  "marking",
  "restoring",
  "finishing",
]);

/** Phases that end a row; it stays as the record until the next move or restore replaces it. */
const ENDED: ReadonlySet<MovePhase> = new Set(["failed", "restored"]);

/** A point-in-time recovery's request and what it recorded on the way. */
export interface PitrOptions {
  /** Names the recovery in the object's marker, so a repeat of a step knows its own. */
  id: string;
  /** The time to recover to, or a bookmark (an undo's). */
  at?: number;
  bookmark?: string;
  /** A bookmark of the object just before the recovery, to undo it with, and its time. */
  undoBookmark?: string;
  undoAt?: number;
  /** What the recovered store lacked that the live object had (from the finish). */
  applied?: { sendsDropped: number; emailsDropped: number };
  /** Restarts that found the object still on its marked storage. */
  restarts?: number;
}

/** What a restore restores from, and the former objects whose wipe a row carries. */
export interface MoveOptions {
  dump?: { key: string; date: string };
  /** An undo: the former generation copied back, and when its storage was frozen. */
  undo?: { generation: number; since: number };
  recoverNewer?: boolean;
  pitr?: PitrOptions;
  /**
   * Former objects of earlier moves or restores still in their grace when this row replaced
   * theirs: each is wiped with this row's own former object, or at this row's `wipeAt`.
   */
  wipes?: { generation: number; to: number }[];
}

export interface MoveRow {
  accountId: string;
  kind: MoveKind;
  optionsJson: string | null;
  phase: MovePhase;
  fromGeneration: number;
  toGeneration: number;
  region: string;
  startedAt: number;
  updatedAt: number;
  committedAt: number | null;
  wipeAt: number | null;
  attempts: number;
  nextAttemptAt: number;
  progressJson: string | null;
  error: string | null;
  requestedBy: string | null;
}

export const isActiveMove = (row: MoveRow | null): boolean =>
  row !== null && ACTIVE.has(row.phase);

export const moveRow = (db: Db, accountId: string): MoveRow | null => {
  migrateWorkerTables(db);
  return (
    db.exec<MoveRow>(
      "SELECT * FROM do_moves WHERE accountId = ?",
      accountId
    )[0] ?? null
  );
};

const optionsOf = (row: MoveRow): MoveOptions =>
  row.optionsJson === null ? {} : (JSON.parse(row.optionsJson) as MoveOptions);

/** What the admin API shows of a row's options: not the wipes it carries or its retry count. */
const optionsView = (options: MoveOptions) => {
  const { pitr, wipes: _wipes, ...rest } = options;
  if (!pitr) {
    return rest;
  }
  const { restarts: _restarts, ...shown } = pitr;
  return { ...rest, pitr: shown };
};

/** The move as the admin API shows it. */
export const moveView = (row: MoveRow) => ({
  accountId: row.accountId,
  attempts: row.attempts,
  committedAt: row.committedAt,
  error: row.error,
  fromGeneration: row.fromGeneration,
  kind: row.kind,
  options: optionsView(optionsOf(row)),
  phase: row.phase,
  progress: row.progressJson
    ? (JSON.parse(row.progressJson) as MoveState["progress"])
    : null,
  region: row.region,
  startedAt: row.startedAt,
  toGeneration: row.toGeneration,
  updatedAt: row.updatedAt,
  wipeAt: row.wipeAt,
});

/**
 * The former objects a new row takes over from the one it replaces: that row's own former object,
 * when it is still in its grace, and those it carried.
 */
const carriedWipes = (previous: MoveRow | null): MoveOptions["wipes"] => {
  if (previous === null) {
    return [];
  }
  const own =
    previous.phase === "grace" &&
    previous.fromGeneration !== previous.toGeneration
      ? [{ generation: previous.fromGeneration, to: previous.toGeneration }]
      : [];
  return [...own, ...(optionsOf(previous).wipes ?? [])];
};

/**
 * Records a new move or restore of a placed Account, replacing an ended row (a failed move's
 * generation stays burnt). A move or restore from a dump goes to the next unused generation; a
 * point-in-time recovery stays on the current one. A restore may replace a row in its grace: the
 * former objects it held are wiped with this row's. The caller has checked the Account and any
 * move in progress.
 */
export const recordMove = (
  db: Db,
  input: {
    accountId: string;
    generation: number;
    region: string;
    now: number;
    requestedBy: string | null;
    kind?: MoveKind;
    options?: MoveOptions;
  }
): MoveRow => {
  migrateWorkerTables(db);
  const previous = moveRow(db, input.accountId);
  const kind = input.kind ?? "move";
  const to =
    kind === "pitr"
      ? input.generation
      : Math.max(input.generation, previous?.toGeneration ?? 0) + 1;
  const wipes = carriedWipes(previous);
  const options: MoveOptions = {
    ...input.options,
    ...(wipes && wipes.length > 0 ? { wipes } : {}),
  };
  db.run(
    `INSERT INTO do_moves (accountId, phase, fromGeneration, toGeneration, region, startedAt,
       updatedAt, attempts, nextAttemptAt, requestedBy, kind, optionsJson)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
     ON CONFLICT (accountId) DO UPDATE SET phase = excluded.phase,
       fromGeneration = excluded.fromGeneration, toGeneration = excluded.toGeneration,
       region = excluded.region, startedAt = excluded.startedAt, updatedAt = excluded.updatedAt,
       committedAt = NULL, wipeAt = NULL, attempts = 0, nextAttemptAt = excluded.nextAttemptAt,
       progressJson = NULL, error = NULL, requestedBy = excluded.requestedBy,
       kind = excluded.kind, optionsJson = excluded.optionsJson`,
    input.accountId,
    kind === "pitr" ? "marking" : "holding",
    input.generation,
    to,
    input.region,
    input.now,
    input.now,
    input.now,
    input.requestedBy,
    kind,
    Object.keys(options).length > 0 ? JSON.stringify(options) : null
  );
  return moveRow(db, input.accountId) as MoveRow;
};

/** A plain stub on one generation's object: a move step goes to exactly that object. */
const objectStub = (
  env: Env,
  accountId: string,
  generation: number,
  hint?: DurableObjectLocationHint
): AccountRpc =>
  env.ACCOUNT.get(
    env.ACCOUNT.idFromName(accountObjectName(accountId, generation)),
    hint ? { locationHint: hint } : undefined
  ) as unknown as AccountRpc;

/** What one step did: the next phase, and when the job looks at the move again. */
interface Advance {
  phase: MovePhase | "done";
  delay?: number;
  progress?: MoveState["progress"];
  error?: string;
  /** Replaces the row's options. */
  options?: MoveOptions;
  /** Sets (or, with null, clears) when the row's former objects are wiped. */
  wipeAt?: number | null;
}

/** What a phase's steps reach: the Directory's database and store, the objects, the context. */
interface StepContext {
  db: Db;
  store: DirectoryStore;
  env: Env;
  ctx: InternalContext;
  now: number;
}

const sourceOf = (env: Env, row: MoveRow): AccountRpc =>
  objectStub(env, row.accountId, row.fromGeneration);

/** The target; the first call to it creates it, with the move's hint. */
const targetOf = (env: Env, row: MoveRow): AccountRpc =>
  objectStub(
    env,
    row.accountId,
    row.toGeneration,
    row.region as DurableObjectLocationHint
  );

/**
 * The phase a copying target's state leads to; any state but these three gives the move up. A
 * target already `active` was activated by a commit this row does not remember (a Directory
 * restored from before it): the commit's steps are repeated, which finish the repoint.
 */
const afterCopy = (state: MoveState): Advance => {
  if (state.state === "copied" || state.state === "active") {
    return { phase: "committing", progress: state.progress };
  }
  if (state.state === "copying") {
    return { delay: POLL_MS, phase: "copying", progress: state.progress };
  }
  return {
    error: state.error ?? `unexpectedTarget:${state.state}`,
    phase: "aborting",
    ...(state.progress ? { progress: state.progress } : {}),
  };
};

/** The restore step a restore's target is asked, from a dump or for an undo. */
const restoreCommand = (row: MoveRow): MoveCommand => {
  const { dump, undo, recoverNewer } = optionsOf(row);
  const live = accountObjectName(row.accountId, row.fromGeneration);
  return {
    live,
    recoverNewer: recoverNewer === true,
    step: "restore",
    to: row.toGeneration,
    ...(dump ? { dump } : {}),
    ...(undo
      ? {
          since: undo.since,
          source: accountObjectName(row.accountId, undo.generation),
        }
      : {}),
  };
};

/**
 * How long a restore's build may go without progress (rows replayed, pages, slices, its stage or
 * scan) before it is given up, and the longest it may take at all. A large Account's replay and
 * scan may pass a move's two hours; one that stops moving is given up long before.
 */
const RESTORE_STALL_MS = 30 * 60 * SECOND;
const RESTORE_CAP_MS = 4 * 3_600_000;
/** How often a restore re-takes its source's hold, well inside the source's three-hour lapse. */
const HOLD_REFRESH_MS = 30 * 60 * SECOND;

type Progress = NonNullable<MoveState["progress"]> & {
  /** When the build last moved, and when the source's hold was last taken. */
  at?: number;
  heldAt?: number;
};

const progressOfRow = (row: MoveRow): Progress | null =>
  row.progressJson === null ? null : (JSON.parse(row.progressJson) as Progress);

/** A restore given up: no progress for `RESTORE_STALL_MS`, or past `RESTORE_CAP_MS`. */
const restoreOverdue = (
  row: MoveRow,
  last: Progress | null,
  now: number
): Advance | null => {
  if (now - row.startedAt > RESTORE_CAP_MS) {
    return { error: "deadline", phase: "aborting" };
  }
  return now - (last?.at ?? row.startedAt) > RESTORE_STALL_MS
    ? { error: "stalled", phase: "aborting" }
    : null;
};

/** A build's progress with when it last moved and when the hold was last taken. */
const stampProgress = (
  row: MoveRow,
  last: Progress | null,
  progress: NonNullable<MoveState["progress"]>,
  now: number,
  heldAt: number
): Progress => {
  const { at: _at, heldAt: _held, ...before } = last ?? {};
  const moved = JSON.stringify(before) !== JSON.stringify(progress);
  return {
    ...progress,
    at: moved ? now : (last?.at ?? row.startedAt),
    heldAt,
  };
};

/**
 * A restore's build: the target is asked (`restore`) and its progress kept with when it last
 * moved. The source's hold is taken again every `HOLD_REFRESH_MS`, so a long build keeps it.
 */
const buildRestore = async (
  { ctx, env, now }: StepContext,
  row: MoveRow
): Promise<Advance> => {
  const last = progressOfRow(row);
  const late = restoreOverdue(row, last, now);
  if (late) {
    return late;
  }
  let heldAt = last?.heldAt ?? row.startedAt;
  if (now - heldAt > HOLD_REFRESH_MS) {
    await sourceOf(env, row).move(ctx, { step: "hold", to: row.toGeneration });
    heldAt = now;
  }
  const advance = afterCopy(
    await targetOf(env, row).move(ctx, restoreCommand(row))
  );
  return advance.progress
    ? {
        ...advance,
        progress: stampProgress(row, last, advance.progress, now, heldAt),
      }
    : advance;
};

/** A move still holding its source past the deadline is given up. */
const overdue = (row: MoveRow, now: number): Advance | null =>
  now - row.startedAt > MOVE_DEADLINE_MS
    ? { error: "deadline", phase: "aborting" }
    : null;

/** What a restore restored from, for its audit rows. */
const sourceView = (row: MoveRow) => {
  const { dump, undo, recoverNewer } = optionsOf(row);
  return {
    ...(dump ? { dump: dump.date } : {}),
    ...(undo ? { undo: undo.generation } : {}),
    ...(recoverNewer ? { recoverNewer } : {}),
  };
};

/** The scan's report a restore's target last answered, if any. */
const reportOf = (row: MoveRow) =>
  row.progressJson === null
    ? null
    : ((JSON.parse(row.progressJson) as MoveState["progress"])?.report ?? null);

/** Where a commit repoints: a restore keeps the hint and first-use record, a move its region. */
const repointOf = (store: DirectoryStore, row: MoveRow, now: number) => {
  if (row.kind !== "restore") {
    return {
      at: now,
      colo: null,
      continent: null,
      locationHint: row.region,
      via: "move",
    };
  }
  const current = store.getAccount(row.accountId);
  const kept = current.isOk() ? current.value : null;
  return {
    at: now,
    colo: kept?.placement?.colo ?? null,
    continent: kept?.placement?.continent ?? null,
    locationHint: kept?.locationHint ?? null,
    via: "restore",
  };
};

/** A commit's audit row: a move's region, or what a restore restored from and found. */
const commitAudit = (row: MoveRow, from: number, to: number) =>
  row.kind === "restore"
    ? {
        action: "restore/commit",
        after: {
          from,
          report: reportOf(row) as Record<string, number> | null,
          source: sourceView(row),
          to,
        },
      }
    : { action: "move/commit", after: { from, region: row.region, to } };

/** The commit: the source's commit point, the target's activation, then the repoint. */
const commit = async (
  { ctx, db, env, now, store }: StepContext,
  row: MoveRow
): Promise<Advance> => {
  const { accountId, fromGeneration: from, toGeneration: to } = row;
  const committed = await sourceOf(env, row).move(ctx, { step: "commit", to });
  // A source no longer held (its hold lapsed while the job stalled) refuses the commit.
  if (committed.state !== "committed") {
    return { error: "sourceNotHeld", phase: "aborting" };
  }
  const target = targetOf(env, row);
  await target.move(ctx, { step: "activate", to });
  // Settings the source refused while it was held reach the target now, not at the outbox's
  // next retry; the outbox's own rows for the Account are due again at once.
  const settings = settingsSnapshot(store, accountId);
  if (settings) {
    await target.applySettings(ctx, settings);
  }
  db.run(
    "UPDATE do_outbox SET nextAttemptAt = ? WHERE nextAttemptAt > ? AND json_extract(payload, '$.accountId') = ?",
    now,
    now,
    accountId
  );
  db.transaction(() => {
    store.repointAccount(accountId, to, repointOf(store, row, now)).unwrap();
    store.appendAudit({
      ...commitAudit(row, from, to),
      actorUserId: null,
      requestId: ctx.requestId,
      resourceId: accountId,
      resourceType: "accounts",
    });
  });
  return {
    delay: MOVE_GRACE_MS,
    phase: "grace",
    wipeAt: now + MOVE_GRACE_MS,
  };
};

/** The recovery's options; a `pitr` row always has them. */
const pitrOf = (row: MoveRow): PitrOptions => {
  const { pitr } = optionsOf(row);
  if (!pitr) {
    throw new Error("a point-in-time recovery without its options");
  }
  return pitr;
};

const withPitr = (row: MoveRow, pitr: PitrOptions): MoveOptions => ({
  ...optionsOf(row),
  pitr,
});

/**
 * Giving the move up: the source serves again and the target is emptied. A source that answers it
 * has committed already (a Directory restored from before the commit) cannot be released: the
 * move is finished instead.
 */
const abort = async (
  { ctx, env, now, store }: StepContext,
  row: MoveRow
): Promise<Advance> => {
  const to = row.toGeneration;
  if (row.kind === "pitr") {
    // Only a recovery nothing armed is given up: its mark goes, and writes are taken at once.
    await sourceOf(env, row).move(ctx, {
      id: pitrOf(row).id,
      step: "pitrUnmark",
      to,
    });
  } else {
    const released = await sourceOf(env, row).move(ctx, {
      step: "release",
      to,
    });
    if (released.state === "committed") {
      return { error: "committedBeforeAbort", phase: "committing" };
    }
    await targetOf(env, row).move(ctx, { step: "discard", to });
  }
  store.appendAudit({
    action: row.kind === "move" ? "move/fail" : "restore/fail",
    actorUserId: null,
    after: {
      error: row.error,
      from: row.fromGeneration,
      region: row.region,
      to,
    },
    requestId: ctx.requestId,
    resourceId: row.accountId,
    resourceType: "accounts",
  });
  // The former objects this row carried keep their grace.
  return {
    phase: "failed",
    ...(optionsOf(row).wipes?.length ? { wipeAt: now + MOVE_GRACE_MS } : {}),
  };
};

/** Wipes the former objects a row carried from the rows it replaced. */
const wipeCarried = async (
  env: Env,
  ctx: InternalContext,
  row: MoveRow
): Promise<void> => {
  for (const { generation, to } of optionsOf(row).wipes ?? []) {
    await objectStub(env, row.accountId, generation).move(ctx, {
      step: "wipe",
      to,
    });
  }
};

/** After the grace, the former object (and any carried) is wiped and the move is over. */
const wipe = async (
  { ctx, env, now }: StepContext,
  row: MoveRow
): Promise<Advance> => {
  const wipeAt = row.wipeAt ?? now;
  if (now < wipeAt) {
    return { delay: wipeAt - now, phase: "grace" };
  }
  if (row.fromGeneration !== row.toGeneration) {
    await sourceOf(env, row).move(ctx, { step: "wipe", to: row.toGeneration });
  }
  await wipeCarried(env, ctx, row);
  return { phase: "done" };
};

/** An ended row whose carried former objects are due: they are wiped, and the row stays. */
const wipeEnded = async (
  { ctx, env, now }: StepContext,
  row: MoveRow
): Promise<Advance> => {
  if (row.wipeAt === null || now < row.wipeAt) {
    return { phase: row.phase };
  }
  await wipeCarried(env, ctx, row);
  const { wipes: _wiped, ...options } = optionsOf(row);
  return { options, phase: row.phase, wipeAt: null };
};

/** How far back a recovery reaches: Durable Objects keep 30 days of history. */
export const PITR_WINDOW_MS = 30 * 86_400_000;
/** Unanswered recovery attempts after which the recovery raises an alert. */
const PITR_STALLED = 10;
/** How long a recovery may keep marking (a mark that lapses is taken again) before it gives up. */
const PITR_MARK_DEADLINE_MS = 10 * 60 * SECOND;

/**
 * The mark: the object records the recovery's id, stops taking writes, and answers its live facts
 * and an undo bookmark, which the row keeps across the restart.
 */
const mark = async (
  { ctx, env, now }: StepContext,
  row: MoveRow
): Promise<Advance> => {
  if (now - row.startedAt > PITR_MARK_DEADLINE_MS) {
    return { error: "markDeadline", phase: "aborting" };
  }
  const pitr = pitrOf(row);
  const marked = await sourceOf(env, row).move(ctx, {
    id: pitr.id,
    since: pitr.at ?? now - PITR_WINDOW_MS,
    step: "pitrMark",
    to: row.toGeneration,
  });
  return {
    options: withPitr(row, {
      ...pitr,
      ...(marked.undoBookmark ? { undoBookmark: marked.undoBookmark } : {}),
      undoAt: now,
    }),
    phase: "restoring",
  };
};

/**
 * What a `pitrRestore` refusal leads to. Only two answers are definitive: a bookmark the platform
 * refused (nothing was armed) and a lapsed mark on the marked storage (mark again). Any other fault
 * may come after the recovery was armed, so the job keeps asking: `restarting`.
 */
const recoveryRefusal = (error: unknown): Advance | "restarting" => {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("pitrBookmark")) {
    return { error: message.slice(0, 300), phase: "aborting" };
  }
  return message.includes("pitrMarkLapsed")
    ? { phase: "marking" }
    : "restarting";
};

/**
 * One `pitrRestore` call: `finishing` once the object runs on recovered storage (it has applied the
 * live facts then), `aborting` for a bookmark the platform refuses, `marking` again when the mark's
 * pause lapsed, else `restarting` (the call failed as the object restarted).
 */
const askRecovery = async (
  env: Env,
  ctx: InternalContext,
  row: MoveRow,
  pitr: PitrOptions
): Promise<Advance | "restarting"> => {
  try {
    const answered = await sourceOf(env, row).move(ctx, {
      id: pitr.id,
      step: "pitrRestore",
      to: row.toGeneration,
      ...(pitr.bookmark ? { bookmark: pitr.bookmark } : {}),
      ...(pitr.at === undefined ? {} : { at: pitr.at }),
    });
    return answered.state === "restored"
      ? {
          phase: "finishing",
          ...(answered.applied
            ? { options: withPitr(row, { ...pitr, applied: answered.applied }) }
            : {}),
        }
      : "restarting";
  } catch (error) {
    return recoveryRefusal(error);
  }
};

/**
 * The recovery: the object arranges it and restarts, which fails this call; the next call reaches
 * the restarted object, whose recovered storage predates the mark. Once a recovery may be armed
 * it is never given up: the job keeps asking, at once and then backing off to a minute, and a
 * recovery still unanswered after `PITR_STALLED` attempts raises `pitrRecoveryStalled:<id>`.
 */
const recoverObject = async (
  { ctx, env }: StepContext,
  row: MoveRow
): Promise<Advance> => {
  const pitr = pitrOf(row);
  const answered = await askRecovery(env, ctx, row, pitr);
  if (answered !== "restarting") {
    return answered;
  }
  const restarts = (pitr.restarts ?? 0) + 1;
  if (restarts === PITR_STALLED) {
    console.error(
      JSON.stringify({
        accountId: row.accountId,
        id: pitr.id,
        level: "alert",
        outcome: "pitrRecoveryStalled",
        restarts,
      })
    );
  }
  return {
    delay:
      restarts > 1 ? Math.min(60 * SECOND, SECOND * 2 ** (restarts - 2)) : 0,
    options: withPitr(row, { ...pitr, restarts }),
    phase: "restoring",
  };
};

/** The audit row of a finished recovery. */
const recoveryAudit = (row: MoveRow, pitr: PitrOptions, requestId: string) => ({
  action: "restore/pitr",
  actorUserId: null,
  after: {
    applied: pitr.applied ?? null,
    at: pitr.at ?? null,
    bookmark: pitr.bookmark ?? null,
    generation: row.toGeneration,
    undoBookmark: pitr.undoBookmark ?? null,
  },
  requestId,
  resourceId: row.accountId,
  resourceType: "accounts",
});

/**
 * The recovered object has taken the live facts (or takes them now) and announced its new states;
 * the Directory pushes the Account's settings to it, as a restore's commit does.
 */
const finishRecovery = async (
  { ctx, env, now, store }: StepContext,
  row: MoveRow
): Promise<Advance> => {
  const { restarts: _restarts, ...pitr } = pitrOf(row);
  const object = sourceOf(env, row);
  const finished = await object.move(ctx, {
    id: pitr.id,
    step: "pitrFinish",
    to: row.toGeneration,
  });
  const settings = settingsSnapshot(store, row.accountId);
  if (settings) {
    await object.applySettings(ctx, settings);
  }
  const kept: PitrOptions = finished.applied
    ? { ...pitr, applied: finished.applied }
    : pitr;
  store.appendAudit(recoveryAudit(row, kept, ctx.requestId));
  const carries = (optionsOf(row).wipes ?? []).length > 0;
  return {
    options: withPitr(row, kept),
    phase: carries ? "grace" : "restored",
    ...(carries ? { delay: MOVE_GRACE_MS, wipeAt: now + MOVE_GRACE_MS } : {}),
  };
};

/** Each phase's steps; a failed move has none. */
const PHASES: Readonly<
  Record<MovePhase, (step: StepContext, row: MoveRow) => Promise<Advance>>
> = {
  aborting: abort,
  committing: commit,
  copying: async (step, row) =>
    row.kind === "restore"
      ? buildRestore(step, row)
      : (overdue(row, step.now) ??
        afterCopy(
          await targetOf(step.env, row).move(step.ctx, {
            source: accountObjectName(row.accountId, row.fromGeneration),
            step: "import",
            to: row.toGeneration,
          })
        )),
  failed: wipeEnded,
  finishing: finishRecovery,
  grace: wipe,
  holding: async ({ ctx, env, now }, row) => {
    const late = overdue(row, now);
    if (late) {
      return late;
    }
    await sourceOf(env, row).move(ctx, {
      step: "hold",
      to: row.toGeneration,
    });
    return { phase: "copying" };
  },
  marking: mark,
  restored: wipeEnded,
  restoring: recoverObject,
};

/** When the job looks at a row again; an ended row wakes it only for the wipes it carries. */
const nextAttemptOf = (
  advance: Advance,
  wipeAt: number | null,
  now: number
): number =>
  ENDED.has(advance.phase as MovePhase)
    ? (wipeAt ?? now)
    : now + (advance.delay ?? 0);

const jsonOrNull = (value: unknown): string | null =>
  value === undefined ? null : JSON.stringify(value);

/**
 * Saves a step's outcome, only if the move is still in the phase the step ran for: a cancel that
 * landed while the step awaited an object wins, and the next run gives the move up.
 */
const save = (db: Db, row: MoveRow, advance: Advance, now: number): void => {
  if (advance.phase === "done") {
    db.run(
      "DELETE FROM do_moves WHERE accountId = ? AND phase = ?",
      row.accountId,
      row.phase
    );
    return;
  }
  const committed = advance.phase === "grace" && row.phase === "committing";
  const wipeAt = advance.wipeAt === undefined ? row.wipeAt : advance.wipeAt;
  const next = nextAttemptOf(advance, wipeAt, now);
  db.run(
    `UPDATE do_moves SET phase = ?, updatedAt = ?, attempts = 0, nextAttemptAt = ?,
       progressJson = COALESCE(?, progressJson), error = COALESCE(?, error),
       committedAt = CASE WHEN ? THEN ? ELSE committedAt END,
       wipeAt = ?, optionsJson = COALESCE(?, optionsJson)
     WHERE accountId = ? AND phase = ?`,
    advance.phase,
    now,
    next,
    jsonOrNull(advance.progress),
    advance.error ?? null,
    committed ? 1 : 0,
    now,
    wipeAt,
    jsonOrNull(advance.options),
    row.accountId,
    row.phase
  );
};

/**
 * Rows the job advances: every one not ended, and ended ones carrying a wipe. The partial index
 * `do_moves_pending` (worker-schema.ts) has this WHERE; a change here leaves the index unused.
 */
const PENDING = "(phase NOT IN ('failed', 'restored') OR wipeAt IS NOT NULL)";

/**
 * Runs one move's phases while they are due, a bounded number in a run. A step that throws is
 * retried with backoff, its error kept.
 */
const advanceOne = async (step: StepContext, first: MoveRow): Promise<void> => {
  const { db, now } = step;
  let row: MoveRow | null = first;
  for (let steps = 0; row && steps < STEPS_PER_RUN; steps += 1) {
    const current: MoveRow = row;
    try {
      save(db, current, await PHASES[current.phase](step, current), now);
    } catch (error) {
      db.run(
        "UPDATE do_moves SET attempts = attempts + 1, nextAttemptAt = ?, error = ?, updatedAt = ? WHERE accountId = ? AND phase = ?",
        now + Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** current.attempts),
        error instanceof Error ? error.message.slice(0, 300) : String(error),
        now,
        current.accountId,
        current.phase
      );
      return;
    }
    row = moveRow(db, current.accountId);
    if (row?.nextAttemptAt !== now || ENDED.has(row.phase)) {
      return;
    }
  }
};

/**
 * Advances the due moves, a bounded number of steps each; a step that throws is retried with
 * backoff. Returns when the job should run again for them, or null when no move is pending.
 */
export const advanceMoves = async (
  db: Db,
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  now: number
): Promise<number | null> => {
  migrateWorkerTables(db);
  const due = db.exec<MoveRow>(
    `SELECT * FROM do_moves WHERE ${PENDING} AND nextAttemptAt <= ? ORDER BY nextAttemptAt LIMIT ?`,
    now,
    MOVES_PER_RUN
  );
  for (const row of due) {
    await advanceOne({ ctx, db, env, now, store }, row);
  }
  const [next] = db.exec<{ at: number | null }>(
    `SELECT min(nextAttemptAt) AS at FROM do_moves WHERE ${PENDING}`
  );
  return next?.at ?? null;
};

/**
 * Erasure of an Account whose former object is still in its grace: that object is wiped now, as
 * the erasure empties its successor. A move still in progress makes erasure wait.
 */
export const eraseMovedObjects = async (
  db: Db,
  env: Env,
  ctx: InternalContext,
  accountId: string
): Promise<"none" | "wait" | "wiped"> => {
  const row = moveRow(db, accountId);
  if (row === null) {
    return "none";
  }
  if (isActiveMove(row)) {
    return "wait";
  }
  if (row.phase === "grace" && row.fromGeneration !== row.toGeneration) {
    await objectStub(env, accountId, row.fromGeneration).move(ctx, {
      step: "wipe",
      to: row.toGeneration,
    });
  }
  await wipeCarried(env, ctx, row);
  db.run("DELETE FROM do_moves WHERE accountId = ?", accountId);
  return "wiped";
};

/**
 * Gives up a move that has not committed (`DELETE /admin/accounts/:id/move`): the job releases the
 * source and empties the target. Null when there is no such move.
 */
export const cancelMove = (
  db: Db,
  accountId: string,
  now: number
): MoveRow | null => {
  const changed = db.run(
    "UPDATE do_moves SET phase = 'aborting', error = 'canceled', nextAttemptAt = ?, updatedAt = ? WHERE accountId = ? AND phase IN ('holding', 'copying', 'marking')",
    now,
    now,
    accountId
  ).changes;
  return changed === 0 ? null : moveRow(db, accountId);
};

/**
 * Accounts whose point-in-time recovery has gone `PITR_STALLED` attempts without an answer from the
 * object: an alert condition, since the recovery is never given up once it may be armed.
 */
export const stalledRecoveries = (db: Db): string[] => {
  migrateWorkerTables(db);
  return db
    .exec<{ accountId: string }>(
      "SELECT accountId FROM do_moves WHERE phase = 'restoring' AND json_extract(optionsJson, '$.pitr.restarts') >= ?",
      PITR_STALLED
    )
    .map((row) => row.accountId);
};

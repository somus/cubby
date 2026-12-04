// The admin routes of backups and restores (docs/ops/account-restore.md), all Operator only and
// audited:
//
// - `GET /admin/accounts/:id/backups`: the Account's dumps in R2;
// - `POST /admin/accounts/:id/backup`: makes the Account's nightly backup job due now;
// - `POST /admin/accounts/:id/restore` with `{ from, recoverNewer? }` (a dump's day), `{ at }` (a
//   point in time), `{ bookmark }` (a recovery's undo bookmark) or `{ undo: true }` (back to the
//   object a restore replaced, during its grace); the Directory's alarm drives it
//   (`../directory/moves.ts`);
// - `GET` and `DELETE /admin/accounts/:id/restore`: the restore's state, and giving it up before
//   its commit;
//
// - `POST /admin/directory/restore` with `{ from, into }`: one step of the replay of the
//   Directory's dump `from` names (a day, or a switch's snapshot key) into a new Directory object
//   named `into`, never the live one (`../directory/restore.ts`, ADR 0054). It answers 202 with
//   `pending: true` and the replay's progress until the last step, then the replay's digests and the
//   post-step report; the client repeats it until then. `DELETE` with `{ into }` deletes that
//   object's storage;
// - a switch to another Directory object: `POST /admin/directory/freeze`, then
//   `POST /admin/directory/switch` with `{ into }`, repeated while it answers 202 (snapshot, replay,
//   live digest, a step a request; then checks and post-steps), a deploy naming `into`, and
//   `POST /admin/directory/activate`; `DELETE /admin/directory/freeze` with `{ into }` rolls back.
//   `GET /admin/directory` is the answering object's state.
import type { AccountView, Db, DirectoryStore } from "@cubby/directory";

import { sequences } from "../account/move";
import { UNREADABLE } from "../backup/cby1-read";
import type { InternalContext } from "../contracts";
import {
  directoryBackupSlice,
  directoryDigestSlice,
  directoryDump,
  startDirectoryDigest,
  startDirectorySnapshot,
} from "../directory/backup";
import type { DirectoryBackupState } from "../directory/backup";
import {
  cancelMove,
  isActiveMove,
  moveRow,
  moveView,
  PITR_WINDOW_MS,
  recordMove,
} from "../directory/moves";
import type { MoveKind, MoveOptions, MoveRow } from "../directory/moves";
import { enqueueEffects } from "../directory/outbox";
import {
  directoryFacts,
  postStepReport,
  reportIsEmpty,
} from "../directory/restore";
import type { DirectoryReplayRpc, ReplayAnswer } from "../directory/restore";
import type { Env } from "../env";
import { account, directoryName, directoryStub, objectOf } from "../http/rpc";
import { regionOfColo } from "../metrics/placement";
import { boundedBucket } from "../r2-deadline";
import { problem } from "./http";
import type {
  AdminRequest,
  AdminResponse,
  DirectoryObject,
  SwitchState,
} from "./types";

type Json = Record<string, unknown>;

const DATE = /^\d{4}-\d{2}-\d{2}$/u;

/** The R2 key of an Account's dump of one day. */
const backupObjectKey = (accountId: string, date: string): string =>
  `acct/${accountId}/backup/${date}.jsonl.gz`;

/** Whether the caller is an Operator. */
export const isOperator = (
  store: DirectoryStore,
  ctx: InternalContext
): boolean =>
  ctx.userId !== null &&
  store.getUser(ctx.userId).unwrapOr(null)?.isOperator === true;

const accountState = (row: AccountView) => ({
  generation: row.generation,
  id: row.id,
  locationHint: row.locationHint,
  placement: row.placement,
});

/** Why an Account cannot be restored now; null when it can. */
const refusal = (row: AccountView): AdminResponse | null => {
  if (row.disabled || row.erasing) {
    return problem(409, "accountDisabled", "A deleted Account is not restored");
  }
  if (row.hold) {
    return problem(
      409,
      "accountHeld",
      "Restore is refused under hold; lift it with `cubby account unhold` first"
    );
  }
  if (row.placement === null) {
    return problem(
      409,
      "accountUnplaced",
      "The Account has never been used: it has no store, and no backup, to restore"
    );
  }
  return null;
};

/** `GET /admin/accounts/:id/backups`: the dumps under `acct/<id>/backup/`, oldest first. */
const listBackups = async (env: Env, accountId: string) => {
  const prefix = `acct/${accountId}/backup/`;
  const backups: { date: string; size: number; uploaded: string }[] = [];
  let cursor: string | undefined;
  do {
    // oxlint-disable-next-line no-await-in-loop -- one listing page after another
    const page = await boundedBucket(env.MAIL).list({
      prefix,
      ...(cursor ? { cursor } : {}),
    });
    for (const object of page.objects) {
      const date = object.key.slice(prefix.length).replace(/\.jsonl\.gz$/u, "");
      if (DATE.test(date)) {
        backups.push({
          date,
          size: object.size,
          uploaded: object.uploaded.toISOString(),
        });
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return backups;
};

/** What a restore request asks for, or the problem with it. */
type Requested =
  | { kind: "restore"; options: MoveOptions; after: Json }
  | { kind: "pitr"; options: MoveOptions; after: Json };

const timeOf = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== "string") {
    return null;
  }
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
};

/** A point in time to recover to, checked against the 30-day window and the object's start. */
const pointInTime = (
  row: AccountView,
  value: unknown,
  now: number
): Requested | AdminResponse => {
  const at = timeOf(value);
  if (at === null) {
    return problem(400, "invalidArguments", "at must be an ISO 8601 time");
  }
  if (at >= now || at < now - PITR_WINDOW_MS) {
    return problem(
      400,
      "invalidArguments",
      "at must be in the past 30 days (point-in-time recovery's window)"
    );
  }
  const since = row.placement?.at ?? 0;
  if (at < since) {
    return problem(
      409,
      "pitrBeforeObject",
      `The Account's current object started at ${new Date(since).toISOString()}${row.generation > 0 ? ` (generation ${row.generation}, made by a move or restore)` : ""}; earlier history is not in it`
    );
  }
  return {
    after: { at: new Date(at).toISOString() },
    kind: "pitr",
    options: { pitr: { at, id: crypto.randomUUID() } },
  };
};

/** A restore from a day's dump. */
const fromDump = async (
  env: Env,
  row: AccountView,
  body: Json
): Promise<Requested | AdminResponse> => {
  if (typeof body.from !== "string" || !DATE.test(body.from)) {
    return problem(400, "invalidArguments", "from must be YYYY-MM-DD");
  }
  const key = backupObjectKey(row.id, body.from);
  if ((await boundedBucket(env.MAIL).head(key)) === null) {
    return problem(
      404,
      "backupNotFound",
      `No backup of ${row.id} for ${body.from}; list them with \`cubby account backups ${row.id}\``
    );
  }
  const recoverNewer = body.recoverNewer === true;
  return {
    after: { from: body.from, ...(recoverNewer ? { recoverNewer } : {}) },
    kind: "restore",
    options: { dump: { date: body.from, key }, recoverNewer },
  };
};

/** A recovery to a bookmark, as an earlier recovery's undo bookmark. */
const toBookmark = (value: unknown): Requested | AdminResponse =>
  typeof value === "string" && value !== ""
    ? {
        after: { bookmark: value },
        kind: "pitr",
        options: { pitr: { bookmark: value, id: crypto.randomUUID() } },
      }
    : problem(400, "invalidArguments", "bookmark must be a string");

/** Back to the object a restore in its grace replaced. */
const undoOf = (
  row: AccountView,
  previous: MoveRow | null,
  now: number,
  recoverNewer: boolean
): Requested | AdminResponse => {
  if (
    previous?.phase !== "grace" ||
    previous.kind !== "restore" ||
    previous.toGeneration !== row.generation
  ) {
    return problem(
      409,
      "noRestoreToUndo",
      "Only a restore in its 24-hour grace can be undone"
    );
  }
  return {
    after: { undo: previous.fromGeneration },
    kind: "restore",
    options: {
      recoverNewer,
      undo: {
        generation: previous.fromGeneration,
        since: previous.committedAt ?? now,
      },
    },
  };
};

/** Why a request body does not name one source to restore from; null when it does. */
const sourceProblem = (body: Json): AdminResponse | null => {
  const asked = ["from", "at", "bookmark", "undo"].filter(
    (key) => body[key] !== undefined
  );
  if (asked.length !== 1) {
    return problem(
      400,
      "invalidArguments",
      "Give exactly one of from (a backup's day), at (a point in time), bookmark or undo"
    );
  }
  return body.recoverNewer !== undefined &&
    body.from === undefined &&
    body.undo === undefined
    ? problem(
        400,
        "invalidArguments",
        "recoverNewer applies to a restore from a backup or an undo"
      )
    : null;
};

/** The restore a request body asks for. */
const requested = (
  env: Env,
  row: AccountView,
  previous: MoveRow | null,
  body: Json,
  now: number
): Promise<Requested | AdminResponse> | Requested | AdminResponse => {
  const wrong = sourceProblem(body);
  if (wrong) {
    return wrong;
  }
  if (body.from !== undefined) {
    return fromDump(env, row, body);
  }
  if (body.at !== undefined) {
    return pointInTime(row, body.at, now);
  }
  return body.bookmark === undefined
    ? undoOf(row, previous, now, body.recoverNewer === true)
    : toBookmark(body.bookmark);
};

/** The region a restore's target is created in: the Account's hint, else where it runs. */
const regionOf = (row: AccountView): string =>
  row.locationHint ?? regionOfColo(row.placement?.colo ?? null) ?? "";

/** Who asked, for the audit rows. */
const audit = (
  store: DirectoryStore,
  ctx: InternalContext,
  request: AdminRequest,
  action: string,
  after: Json
) =>
  store.appendAudit({
    action,
    actorUserId: ctx.userId,
    after: after as never,
    ...(request.clientIp === undefined ? {} : { clientIp: request.clientIp }),
    requestId: ctx.requestId,
    resourceId: request.id as string,
    resourceType: "accounts",
  });

/** Why a move or restore the Account has under way stops a new restore; null when none does. */
const pendingRefusal = (previous: MoveRow | null): AdminResponse | null => {
  if (previous !== null && isActiveMove(previous)) {
    return problem(
      409,
      "moveInProgress",
      `A ${previous.kind} of the Account is in progress (${previous.phase}); wait for it or cancel it`
    );
  }
  return previous?.phase === "grace" && previous.kind === "move"
    ? problem(
        409,
        "moveInGrace",
        `The Account moved; its former object is wiped at ${new Date(previous.wipeAt ?? Date.now()).toISOString()}, after which it can be restored`
      )
    : null;
};

/** `POST /admin/accounts/:id/restore`. */
const startRestore = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db,
  row: AccountView
): Promise<AdminResponse> => {
  const previous = moveRow(db, row.id);
  const refused = refusal(row) ?? pendingRefusal(previous);
  if (refused) {
    return refused;
  }
  const now = Date.now();
  const asked = await requested(
    env,
    row,
    previous,
    (request.body ?? {}) as Json,
    now
  );
  if ("status" in asked) {
    return asked;
  }
  const recorded = db.transaction(() => {
    const current = store.getAccount(row.id);
    if (current.isErr() || refusal(current.value)) {
      return null;
    }
    const created = recordMove(db, {
      accountId: row.id,
      generation: row.generation,
      kind: asked.kind satisfies MoveKind,
      now,
      options: asked.options,
      region: regionOf(row),
      requestedBy: ctx.userId,
    });
    audit(store, ctx, request, "restore", {
      ...asked.after,
      from: created.fromGeneration,
      to: created.toGeneration,
    });
    return created;
  });
  if (recorded === null) {
    return problem(409, "accountDisabled", "The Account changed meanwhile");
  }
  return {
    body: { account: accountState(row), restore: moveView(recorded) },
    status: 202,
  };
};

/** `DELETE /admin/accounts/:id/restore`: gives up a restore before its commit. */
const stopRestore = (
  store: DirectoryStore,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): AdminResponse => {
  const accountId = request.id as string;
  const current = moveRow(db, accountId);
  if (current === null || current.kind === "move") {
    return problem(
      409,
      "noRestoreToCancel",
      "The Account has no restore to cancel"
    );
  }
  const stopped = cancelMove(db, accountId, Date.now());
  if (stopped === null) {
    return isActiveMove(current) || current.phase === "grace"
      ? problem(
          409,
          "restoreCommitted",
          "The restore has reached its commit (or the recovery its restart) and will finish; undo it during its grace instead"
        )
      : problem(
          409,
          "noRestoreToCancel",
          "The Account has no restore to cancel"
        );
  }
  audit(store, ctx, request, "restore/cancel", {});
  return { body: { restore: moveView(stopped) }, status: 202 };
};

/** `POST /admin/accounts/:id/backup`: the nightly backup job runs now. */
const backupNow = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  row: AccountView
): Promise<AdminResponse> => {
  if (row.placement === null) {
    return problem(
      409,
      "accountUnplaced",
      "The Account has never been used: it has nothing to back up"
    );
  }
  const due = await account(env, row.id, objectOf(row)).runBackup(ctx);
  audit(store, ctx, request, "backup", { dueAt: due.dueAt });
  return { body: { accountId: row.id, dueAt: due.dueAt }, status: 202 };
};

/** `GET /admin/accounts/:id/restore`. */
const restoreStatus = (db: Db, row: AccountView): AdminResponse => {
  const current = moveRow(db, row.id);
  return {
    body: {
      account: accountState(row),
      restore:
        current === null || current.kind === "move" ? null : moveView(current),
    },
    status: 200,
  };
};

/** The routes of `/admin/accounts/:id/restore`. */
const restoreRoutes = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db,
  row: AccountView
): Promise<AdminResponse> | AdminResponse => {
  if (request.method === "GET") {
    return restoreStatus(db, row);
  }
  if (request.method === "POST") {
    return startRestore(store, env, ctx, request, db, row);
  }
  return request.method === "DELETE"
    ? stopRestore(store, ctx, request, db)
    : problem(405, "invalidMethod", "Use GET, POST or DELETE for restore");
};

/** The Account backup and restore routes. */
const accountRoute = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): Promise<AdminResponse> => {
  if (!isOperator(store, ctx)) {
    return problem(403, "forbidden", "This operation requires an Operator");
  }
  const found = store.getAccount(request.id as string);
  if (found.isErr()) {
    return problem(404, "notFound", `Unknown Account ${request.id ?? ""}`);
  }
  const route = `${request.method} ${request.action ?? ""}`;
  if (route === "GET backups") {
    return {
      body: {
        accountId: found.value.id,
        backups: await listBackups(env, found.value.id),
      },
      status: 200,
    };
  }
  if (route === "POST backup") {
    return backupNow(store, env, ctx, request, found.value);
  }
  if (request.action !== "restore") {
    return problem(405, "invalidMethod", "Use GET backups or POST backup");
  }
  return restoreRoutes(store, env, ctx, request, db, found.value);
};

/** A Directory object name a restore may create: lowercase letters, digits and dashes. */
const OBJECT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/u;

const REPLAY_REFUSALS: Record<
  | "liveDirectory"
  | "notReplay"
  | "replayRunning"
  | "replaySchema"
  | "targetNotEmpty",
  string
> = {
  liveDirectory:
    "That object is the live Directory (DIRECTORY_NAME); a restore never replays into it or deletes it",
  notReplay:
    "That Directory holds data and has no replay mark: it is not a restore's target",
  replayRunning:
    "A step of the replay into that object is running; repeat the request once it has answered",
  replaySchema:
    "The replay into that object was started by a build at other schema versions; delete it and replay again",
  targetNotEmpty:
    "That Directory object holds data or another dump's replay: pick a new name, or delete it first",
};

const replayTarget = (env: Env, into: string): DirectoryReplayRpc =>
  directoryStub(env, into) as unknown as DirectoryReplayRpc;

/** A replay step's answer once the replay is done. */
type ReplayDone = Extract<ReplayAnswer, { objectId: string }>;

/** Runs one replay step of `from` into `into`: done, still pending, or the problem it made. */
const replayInto = async (
  env: Env,
  ctx: InternalContext,
  from: string,
  into: string
): Promise<
  AdminResponse | ReplayDone | Extract<ReplayAnswer, { pending: unknown }>
> => {
  const replayed = await replayTarget(env, into).replayStep(ctx, from);
  if ("refused" in replayed) {
    return replayed.refused === "backupNotFound"
      ? problem(404, "backupNotFound", `No Directory backup for ${from}`)
      : problem(409, replayed.refused, REPLAY_REFUSALS[replayed.refused]);
  }
  if ("failed" in replayed) {
    // A dump deleted under the replay fails every rerun the same way.
    return problem(
      422,
      "replayFailed",
      replayed.failed === `${UNREADABLE}missing`
        ? `The replay step failed (${replayed.failed}): the dump is gone, so the replay cannot go on; delete ${into} and replay a newer dump`
        : `The replay step failed (${replayed.failed}); repeat it to go on from the last step, or delete ${into} to replay another dump`
    );
  }
  return replayed;
};

/** A step's answer while the work goes on: 202, `pending`, and how far it has come. */
const pendingAnswer = (body: Json): AdminResponse => ({
  body: { pending: true, ...body },
  status: 202,
});

/** `POST /admin/directory/restore`: one step of the replay of a dump into a new, named Directory object. */
const replayDirectory = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  db: Db,
  from: unknown,
  into: string
): Promise<AdminResponse> => {
  const dump = typeof from === "string" ? directoryDump(from) : null;
  if (typeof from !== "string" || dump === null) {
    return problem(
      400,
      "invalidArguments",
      "from must be a backup's day (YYYY-MM-DD) or a snapshot's key (directory/snapshot/<stamp>.jsonl.gz)"
    );
  }
  // The target checks that the dump exists at the replay's first step (`backupNotFound`).
  const replayed = await replayInto(env, ctx, from, into);
  if ("status" in replayed) {
    return replayed;
  }
  if ("pending" in replayed) {
    return pendingAnswer({ from, into, ...replayed.pending });
  }
  const { facts, startedAt, ...replay } = replayed;
  const matches = replay.digest === replay.dumpDigest;
  // Once a replay: a rerun after an answer that was lost audits it, one after an answer that
  // arrived finds the row. `startedAt` is the target's clock and the row's time this object's, so
  // the match decides, not a time bound; the target's name bounds the read (`audit_resource`).
  const audited = store
    .listAudit({
      action: "directory/restore",
      resourceId: into,
      resourceType: "directory",
    })
    .some((row) => (row.after as Json | null)?.replayStartedAt === startedAt);
  if (!audited) {
    store.appendAudit({
      action: "directory/restore",
      actorUserId: ctx.userId,
      after: {
        digest: replay.digest,
        from,
        into,
        matches,
        replayStartedAt: startedAt,
      },
      requestId: ctx.requestId,
      resourceId: into,
      resourceType: "directory",
    });
  }
  return {
    body: {
      ...replay,
      from,
      into,
      matches,
      report: postStepReport(directoryFacts(db), facts, replay.createdAt),
    },
    status: 200,
  };
};

/** `DELETE /admin/directory/restore`: deletes a restore's target object. */
const discardDirectory = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  into: string
): Promise<AdminResponse> => {
  const discarded = await replayTarget(env, into).discardReplay(ctx);
  if ("refused" in discarded) {
    return problem(409, discarded.refused, REPLAY_REFUSALS[discarded.refused]);
  }
  store.appendAudit({
    action: "directory/restore/delete",
    actorUserId: ctx.userId,
    requestId: ctx.requestId,
    resourceId: into,
    resourceType: "directory",
  });
  return { body: { deleted: true, into }, status: 200 };
};

/** A switch step answered by an object that is not the one it needs; the CLI retries it. */
const notServing = (
  state: ReturnType<DirectoryObject["state"]>,
  message: string
): AdminResponse => ({
  body: { code: "notServing", details: state, message },
  status: 409,
});

/**
 * Forgets the switch under way, aborting its snapshot's upload if it was not finished. The state
 * is cleared before the first await, so a caller's writes after the call land before any other
 * request runs.
 */
const dropSwitch = async (
  env: Env,
  directory: DirectoryObject
): Promise<void> => {
  const current = directory.switchState.get();
  directory.switchState.put(null);
  if (current?.phase === "snapshot" && current.dump) {
    await boundedBucket(env.MAIL)
      .resumeMultipartUpload(current.dump.key, current.dump.uploadId)
      .abort()
      .catch(() => {
        // The bucket's lifecycle rule aborts it within a day.
      });
  }
};

/**
 * `POST /admin/directory/freeze`: the live Directory takes no write and runs no job until
 * unfrozen. Refused for a switch's target awaiting activation (activate it, or roll back), and
 * while an Account move or restore runs, since the freeze would stop the alarm that drives it.
 */
const freezeDirectory = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  db: Db,
  directory: DirectoryObject
): Promise<AdminResponse> => {
  const state = directory.state();
  if (state.awaitingActivation) {
    return problem(
      409,
      "awaitingActivation",
      `${state.name} is a switch's target awaiting activation: run \`cubby directory switch --into ${state.name} --activate\`, or roll the switch back`
    );
  }
  const moving = db
    .exec<MoveRow>("SELECT * FROM do_moves")
    .filter((row) => isActiveMove(row))
    .map((row) => row.accountId);
  if (moving.length > 0) {
    return {
      body: {
        code: "moveInProgress",
        details: { accountIds: moving },
        message:
          "An Account move or restore is in progress; wait for it or cancel it before freezing",
      },
      status: 409,
    };
  }
  if (!state.frozen) {
    // A switch left by an earlier freeze ended with its rollback, which cleared it. Its state,
    // the audit row and the freeze are written before the first await, so no other request
    // runs between the check above and them; the upload's abort is awaited after.
    const dropped = dropSwitch(env, directory);
    // Written before the freeze, so the switch's snapshot carries it.
    store.appendAudit({
      action: "directory/freeze",
      actorUserId: ctx.userId,
      requestId: ctx.requestId,
      resourceId: state.name,
      resourceType: "directory",
    });
    await directory.freeze(true);
    await dropped;
  }
  return { body: directory.state(), status: 200 };
};

/** A switch's progress, for a pending step's answer. */
const switchProgress = (current: SwitchState): Json => ({
  frame: current.dump?.frames ?? 0,
  from: current.from,
  into: current.into,
  phase: current.phase,
});

/** A switch step under way in this object: the request is repeated once it has answered. */
const switchRunning = (): AdminResponse =>
  problem(
    409,
    "switchRunning",
    "A step of this switch is running; repeat the request once it has answered"
  );

/**
 * `DELETE /admin/directory/freeze` with `{ into }`, a switch's rollback: unfreezes the live
 * Directory once it is no longer `into`, unless `into` was activated (it has taken writes since,
 * which going back would lose).
 */
const unfreezeDirectory = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  directory: DirectoryObject,
  into: string
): Promise<AdminResponse> => {
  // Only the live Directory of its build gets here (the object's guard answers any other).
  const state = directory.state();
  if (state.name === into) {
    return notServing(
      state,
      `The serving Directory is not the one before ${into} yet: set DIRECTORY_NAME back, deploy, and retry once it has rolled out`
    );
  }
  // Not under a switch step: one in flight would write its state back after the rollback.
  const unfrozen = await directory.exclusive(async () => {
    const target = await replayTarget(env, into).switchState(ctx);
    if (target.holdsData && !target.marked) {
      return problem(
        409,
        "switchActivated",
        `${into} was activated and has taken writes since; unfreezing ${state.name} would lose them. Switch from ${into} to a new object instead`
      );
    }
    await dropSwitch(env, directory);
    if (state.frozen) {
      await directory.freeze(false);
      store.appendAudit({
        action: "directory/unfreeze",
        actorUserId: ctx.userId,
        after: { into },
        requestId: ctx.requestId,
        resourceId: state.name,
        resourceType: "directory",
      });
    }
    return { body: directory.state(), status: 200 };
  });
  return unfrozen ?? switchRunning();
};

/** A switch at its first step: the snapshot started, taken at `now`. */
const startSwitch = async (
  env: Env,
  db: Db,
  into: string,
  now: number
): Promise<SwitchState> => {
  const dump = await startDirectorySnapshot(
    db,
    boundedBucket(env.MAIL),
    env.BACKUP_KEY,
    now
  );
  return {
    answer: null,
    createdAt: now,
    dump,
    from: dump.key,
    into,
    liveDigest: null,
    phase: "snapshot",
    snapshotDigest: null,
  };
};

/**
 * The switch's last step: the replay's figures and facts read again from the target and checked
 * (the snapshot's digest is the replay's, the dump's as read and the live tables', and the report
 * lists nothing), then the target's post-steps. Answers the switch's answer, or its refusal.
 */
const checkSwitch = async (
  env: Env,
  ctx: InternalContext,
  db: Db,
  current: SwitchState
): Promise<AdminResponse> => {
  const replayed = await replayInto(env, ctx, current.from, current.into);
  if ("status" in replayed) {
    return replayed;
  }
  if ("pending" in replayed) {
    // The target was deleted and this step replayed into it anew: the switch replays again.
    return pendingAnswer({ ...switchProgress(current), ...replayed.pending });
  }
  const { facts, startedAt: _startedAt, ...replay } = replayed;
  const report = postStepReport(directoryFacts(db), facts, current.createdAt);
  if (
    !reportIsEmpty(report) ||
    [replay.dumpDigest, replay.digest, current.liveDigest].some(
      (digest) => digest !== current.snapshotDigest
    )
  ) {
    return {
      body: {
        code: "switchRefused",
        details: {
          digest: replay.digest,
          dumpDigest: replay.dumpDigest,
          liveDigest: current.liveDigest,
          report,
          snapshotDigest: current.snapshotDigest,
        },
        message: `${current.into} does not hold what the live Directory holds; nothing was switched. Unfreeze, delete ${current.into} and switch again`,
      },
      status: 409,
    };
  }
  const marks = sequences(db);
  const prepared = await replayTarget(env, current.into).prepareSwitch(ctx, {
    from: current.from,
    into: current.into,
    sequences: marks,
  });
  if ("refused" in prepared) {
    return problem(409, prepared.refused, REPLAY_REFUSALS[prepared.refused]);
  }
  return {
    body: {
      ...replay,
      environment: env.ENVIRONMENT,
      from: current.from,
      into: current.into,
      liveDigest: current.liveDigest,
      report,
      sequences: marks,
    },
    status: 200,
  };
};

/** A switch step's outcome: the next state, and the answer when the step was the last or failed. */
interface SwitchStepped {
  next: SwitchState;
  answer?: AdminResponse;
}

/** A slice of the snapshot; its last moves the switch to the replay. */
const snapshotStep = async (
  env: Env,
  db: Db,
  current: SwitchState,
  dump: DirectoryBackupState
): Promise<SwitchStepped> => {
  const slice = await directoryBackupSlice(
    db,
    boundedBucket(env.MAIL),
    env.BACKUP_KEY,
    dump
  );
  return {
    next: slice.next
      ? { ...current, dump: slice.next }
      : {
          ...current,
          dump: null,
          phase: "replay",
          snapshotDigest: slice.digest,
        },
  };
};

/** A step of the target's replay; once it is done, the switch moves to the live digest. */
const replayStepOf = async (
  env: Env,
  ctx: InternalContext,
  db: Db,
  current: SwitchState
): Promise<SwitchStepped> => {
  const replayed = await replayInto(env, ctx, current.from, current.into);
  if ("status" in replayed) {
    return { answer: replayed, next: current };
  }
  if ("pending" in replayed) {
    return {
      answer: pendingAnswer({
        ...switchProgress(current),
        ...replayed.pending,
        phase: `replay ${replayed.pending.phase}`,
      }),
      next: current,
    };
  }
  return {
    next: {
      ...current,
      dump: await startDirectoryDigest(db, env.BACKUP_KEY, current.createdAt),
      phase: "liveDigest",
    },
  };
};

/** A slice of the live tables' digest; its last moves the switch to the check. */
const liveDigestStep = async (
  env: Env,
  db: Db,
  current: SwitchState,
  dump: DirectoryBackupState
): Promise<SwitchStepped> => {
  const slice = await directoryDigestSlice(db, env.BACKUP_KEY, dump);
  return {
    next:
      "next" in slice
        ? { ...current, dump: slice.next }
        : { ...current, dump: null, liveDigest: slice.digest, phase: "check" },
  };
};

/**
 * Runs one step of a switch: a slice of the snapshot, a step of the target's replay, a slice of
 * the live tables' digest, or the check, whose answer is kept once it switched.
 */
const switchStep = async (
  env: Env,
  ctx: InternalContext,
  db: Db,
  current: SwitchState
): Promise<SwitchStepped> => {
  const { dump, phase } = current;
  if (phase === "snapshot" && dump) {
    return snapshotStep(env, db, current, dump);
  }
  if (phase === "replay") {
    return replayStepOf(env, ctx, db, current);
  }
  if (phase === "liveDigest" && dump) {
    return liveDigestStep(env, db, current, dump);
  }
  if (phase !== "check") {
    // Each phase before the check holds its dump (`snapshotStep`, `replayStepOf`).
    throw new Error(`a switch in phase ${phase} without its dump`);
  }
  const answer = await checkSwitch(env, ctx, db, current);
  if (answer.status === 202) {
    return { answer, next: { ...current, phase: "replay" } };
  }
  return {
    answer,
    next:
      answer.status === 200
        ? { ...current, answer: answer.body as Json, phase: "done" }
        : current,
  };
};

/**
 * `POST /admin/directory/switch` with `{ into }`, under the freeze, one step a request (ADR 0054):
 * a snapshot of the live Directory written, replayed into `into` and checked against a digest of
 * the live tables, then the target's AUTOINCREMENT marks raised to the live ones. The freeze keeps
 * the live tables as the snapshot found them across the steps, which the live digest checks. Each
 * step answers 202 until the last, which answers the switch; a rerun after it answers it again.
 * Nothing is written to the live Directory's tables: anything it took now would not reach the
 * target.
 */
const switchDirectory = async (
  env: Env,
  ctx: InternalContext,
  db: Db,
  directory: DirectoryObject,
  into: string
): Promise<AdminResponse> => {
  if (!directory.state().frozen) {
    return problem(
      409,
      "notFrozen",
      "Freeze the Directory first (POST /admin/directory/freeze): the switch's snapshot is taken under the freeze"
    );
  }
  const stepped = await directory.exclusive(async () => {
    let current = directory.switchState.get();
    if (current?.into !== into) {
      await dropSwitch(env, directory);
      current = await startSwitch(env, db, into, Date.now());
      directory.switchState.put(current);
    }
    if (current.phase === "done" && current.answer) {
      return { body: current.answer, status: 200 };
    }
    const { next, answer } = await switchStep(env, ctx, db, current);
    directory.switchState.put(next);
    return answer ?? pendingAnswer(switchProgress(next));
  });
  return stepped ?? switchRunning();
};

/**
 * `POST /admin/directory/activate` with `{ into }`, through the object a deploy named live: clears
 * its replay mark, arms its alarm and pushes every Account its settings snapshot. A repeat once
 * activated pushes nothing.
 */
const activateDirectory = async (
  store: DirectoryStore,
  ctx: InternalContext,
  db: Db,
  directory: DirectoryObject,
  into: string
): Promise<AdminResponse> => {
  const state = directory.state();
  if (state.name !== into) {
    return notServing(
      state,
      `The serving Directory is not ${into} yet: deploy with DIRECTORY_NAME=${into} and retry once it has rolled out`
    );
  }
  const answer = { activated: true, into, objectId: state.objectId };
  if (!state.awaitingActivation) {
    return { body: { ...answer, pending: 0, pushed: 0 }, status: 200 };
  }
  const accountIds = store.listAccounts().map((row) => row.id);
  db.transaction(() => {
    enqueueEffects(db, { affectedAccountIds: accountIds }, Date.now());
    store.appendAudit({
      action: "directory/activate",
      actorUserId: ctx.userId,
      after: { pushed: accountIds.length },
      requestId: ctx.requestId,
      resourceId: into,
      resourceType: "directory",
    });
  });
  const pending = await directory.activate();
  return {
    body: { ...answer, pending, pushed: accountIds.length },
    status: 200,
  };
};

const unavailable = (): AdminResponse =>
  problem(503, "unavailable", "Only the Directory object answers this");

/** `GET /admin/directory` and `POST /admin/directory/freeze`, which name no target. */
const stateRoute = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  route: string,
  db: Db,
  directory: DirectoryObject | undefined
): Promise<AdminResponse> | AdminResponse => {
  if (!directory) {
    return unavailable();
  }
  return route === "GET "
    ? { body: directory.state(), status: 200 }
    : freezeDirectory(store, env, ctx, db, directory);
};

/** A switch's steps that name their target: the switch, the activation and the rollback. */
const switchRoute = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  route: string,
  db: Db,
  directory: DirectoryObject | undefined,
  into: string
): Promise<AdminResponse> | AdminResponse => {
  if (!directory) {
    return unavailable();
  }
  switch (route) {
    case "POST switch": {
      return switchDirectory(env, ctx, db, directory, into);
    }
    case "POST activate": {
      return activateDirectory(store, ctx, db, directory, into);
    }
    case "DELETE freeze": {
      return unfreezeDirectory(store, env, ctx, directory, into);
    }
    default: {
      return problem(
        405,
        "invalidMethod",
        "Use POST or DELETE for restore and freeze, POST for switch and activate"
      );
    }
  }
};

/** The object a Directory route names in `into`, or why it is refused. */
const targetName = (
  env: Env,
  request: AdminRequest
): string | AdminResponse => {
  const { into } = (request.body ?? {}) as Json;
  if (typeof into !== "string" || !OBJECT_NAME.test(into)) {
    return problem(
      400,
      "invalidArguments",
      "into must be a Directory object name: lowercase letters, digits and dashes"
    );
  }
  // A replay never writes into the live Directory; a rollback and an activation name another.
  return (request.id === "restore" || request.id === "switch") &&
    into === directoryName(env)
    ? problem(409, "liveDirectory", REPLAY_REFUSALS.liveDirectory)
    : into;
};

/** The routes of `/admin/directory/restore`. */
const restoreDirectoryRoute = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db,
  into: string
): Promise<AdminResponse> | AdminResponse => {
  if (request.method === "DELETE") {
    return discardDirectory(store, env, ctx, into);
  }
  if (request.method !== "POST") {
    return problem(405, "invalidMethod", "Use POST or DELETE for restore");
  }
  return replayDirectory(
    store,
    env,
    ctx,
    db,
    (request.body as Json).from,
    into
  );
};

const DIRECTORY_ROUTES = new Set([
  "",
  "restore",
  "freeze",
  "switch",
  "activate",
]);

/**
 * The routes of `/admin/directory` (its state), `/admin/directory/restore` and a switch's
 * `freeze`, `switch` and `activate`, Operator-only by `authorize`.
 */
const directoryRoute = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db,
  directory: DirectoryObject | undefined
): Promise<AdminResponse> | AdminResponse => {
  const id = request.id ?? "";
  const route = `${request.method} ${id}`;
  if (!DIRECTORY_ROUTES.has(id)) {
    return problem(404, "notFound", `Unknown route /admin/directory/${id}`);
  }
  if (route === "GET " || route === "POST freeze") {
    return stateRoute(store, env, ctx, route, db, directory);
  }
  const into = targetName(env, request);
  if (typeof into !== "string") {
    return into;
  }
  return id === "restore"
    ? restoreDirectoryRoute(store, env, ctx, request, db, into)
    : switchRoute(store, env, ctx, route, db, directory, into);
};

/** The backup, restore and Directory switch routes; null for any other request. */
export const restoreRoute = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db,
  directory?: DirectoryObject
): Promise<AdminResponse> | AdminResponse | null => {
  if (request.resource === "directory" && !request.action) {
    return directoryRoute(store, env, ctx, request, db, directory);
  }
  return request.resource === "accounts" &&
    request.id &&
    ["restore", "backup", "backups"].includes(request.action ?? "")
    ? accountRoute(store, env, ctx, request, db)
    : null;
};

/** Whether an admin answer started a move or restore that the Directory's alarm drives. */
export const startsDirectoryJob = (
  request: AdminRequest,
  status: number
): boolean =>
  request.resource === "accounts" &&
  (request.action === "move" || request.action === "restore") &&
  status === 202;

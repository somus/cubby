import type { MeteredDb } from "@cubby/sql/durable-object";

import { bookmarks, wellFormedBookmark } from "../backup/bookmarks";
import type {
  InternalContext,
  LiveFacts,
  MoveCommand,
  MoveState,
} from "../contracts";
import type { Env } from "../env";
import { metricsOf } from "../metrics/points";
import { boundedBucket } from "../r2-deadline";
import { StatusError } from "../status-error";
import { raceTimer } from "../timeout";
import { MOVE_META } from "./move";
import type { MoveSteps, PitrStep, RunOperation } from "./move-controller";
import { enqueue, meta, putMeta, seedJobs } from "./persistence";
import { applyLive, liveFacts } from "./restore";
import type { LiveApplied } from "./restore";

/**
 * How long a point-in-time recovery's mark keeps writes out before the recovery restarts the
 * object; the Directory's job restores within a second of the mark, and a stalled job does not
 * leave the Account read-only.
 */
const PITR_PAUSE_MS = 120_000;
/**
 * How long a recovery check waits for R2's read of the pending facts before it fails closed. The
 * check runs in the Account's operation queue, so a read that never settles holds every operation
 * behind it: on 2026-10-25 staging's R2 stalled for about 2 minutes, three such reads never settled,
 * JMAP writes hung until their invocations were canceled at about 60 s, and an applySettings queued
 * behind them took 80 s. A GET of this small object answers in tens of milliseconds, so 5 s is far
 * past a healthy read, and the client's retryable 503 still comes well inside its request timeout.
 * Kept tighter than `R2_CALL_TIMEOUT_MS` on purpose: the check gates every write of an unchecked
 * instance, and its object is small.
 */
const PITR_CHECK_TIMEOUT_MS = 5000;
const CHECK_TIMED_OUT = Symbol("pitr check timed out");
/** Failed recovery checks in a row after which (and every so many after) the alert is counted. */
const PITR_CHECK_STUCK = 10;
/** `meta` keys of a point-in-time recovery: its id before the recovery, and once it finished. */
export const PITR_MARKER = "do_pitr_marker";
export const PITR_MARKED_AT = "do_pitr_marked_at";
export const PITR_DONE = "do_pitr_done";
/**
 * One `meta` row per recovery given up (`pitrUnmark`), keyed by its id. Its facts may still land
 * in R2 after the unmark (a put past its deadline, here or on an earlier instance) and are a
 * leftover: never applied, deleted when found. Recovery ids are random, and a recovery given up is
 * never marked again.
 */
const unmarkedKey = (id: string): string => `do_pitr_unmarked:${id}`;
/** What the settle applied (`LiveApplied`), kept for a finish that comes after it. */
const PITR_APPLIED = "do_pitr_applied";

/** A point-in-time recovery's live facts, kept in R2 across the recovery, and its generation. */
export interface PendingRecovery {
  id: string;
  live: LiveFacts;
  to: number;
}

const pitrFailure = (error: unknown): string =>
  error instanceof Error ? error.message.slice(0, 200) : String(error);

/** What a point-in-time recovery needs of its Account DO. */
export interface PitrHost {
  db: MeteredDb;
  /** The Account DO's bindings, read at each use: a test may replace them. */
  env: () => Env;
  storage: DurableObjectStorage;
  /** This object's own generation, from its name. */
  generation: () => number;
  /** The Account id this object's name carries. */
  nameAccountId: () => string;
  run: RunOperation;
  /** Whether this object is not the Account's own (`MoveController.awaitsMove`). */
  awaitsMove: () => boolean;
  /** Forgets a move hold the settle deleted (`MoveController.forgetHold`). */
  forgetHold: () => void;
  /** Restarts the object, failing the call under way. */
  abort: (reason: string) => void;
}

/**
 * A point-in-time recovery of the Account's own object: its mark, the restart onto a bookmark, and
 * the live facts the recovered storage takes before its first write or job run.
 */
export class Pitr {
  readonly #host: PitrHost;
  readonly #db: MeteredDb;
  readonly #storage: DurableObjectStorage;
  /** Until when a point-in-time recovery's mark refuses writes on this instance. */
  #pitrPausedUntil = 0;
  /** Whether this instance looked for a recovery's pending facts (`settlePendingRecovery`). */
  #pitrChecked = false;
  /** Recovery checks of this instance that failed in a row (`pitrCheckFailed`). */
  #pitrCheckFailures = 0;

  constructor(host: PitrHost) {
    this.#host = host;
    this.#db = host.db;
    this.#storage = host.storage;
  }

  get #env(): Env {
    return this.#host.env();
  }

  /** The Account's bucket, each call within its deadline (`boundedBucket`). */
  get #mail(): R2Bucket {
    return boundedBucket(this.#env.MAIL);
  }

  /** Takes the mark from the `meta` rows the Account DO read at wake. */
  load(found: ReadonlyMap<string, string | number>): void {
    // A recovery's mark keeps writes out on every instance until the recovery or its lapse.
    const marker = found.get(PITR_MARKER);
    this.#pitrPausedUntil =
      marker !== undefined && marker !== found.get(PITR_DONE)
        ? Number(found.get(PITR_MARKED_AT) ?? 0) + PITR_PAUSE_MS
        : 0;
  }

  /** Until when a recovery's mark refuses writes and jobs on this instance. */
  get pausedUntil(): number {
    return this.#pitrPausedUntil;
  }

  /** The handlers of the point-in-time recovery's move steps. */
  steps(): Pick<MoveSteps, PitrStep> {
    return {
      pitrFinish: (ctx, command) => this.#pitrFinish(ctx, command),
      pitrMark: (ctx, command) => this.#pitrMark(ctx, command),
      pitrRestore: (ctx, command) => this.#pitrRestore(ctx, command),
      pitrUnmark: (_ctx, { id, to }) => {
        this.#requireOwnObject(to);
        return this.#pitrUnmark(id);
      },
    };
  }

  /** Refuses a point-in-time step on an object that is not the Account's current one. */
  #requireOwnObject(to: number): void {
    if (this.#host.generation() !== to || this.#host.awaitsMove()) {
      throw new StatusError(
        409,
        `pitrWrongObject: this is not the Account's generation ${to}`
      );
    }
  }

  /** The R2 prefix of recoveries' live facts, one object per recovery id. */
  #pendingPrefix(): string {
    return `acct/${this.#host.nameAccountId()}/pitr/pending/`;
  }

  /**
   * The R2 key of the live facts recovery `id` will apply: its own, so a put of one recovery that
   * lands late never replaces another's facts.
   */
  #pendingKey(id: string): string {
    return `${this.#pendingPrefix()}${id}.json`;
  }

  /**
   * A point-in-time recovery's mark, in the operation queue: the recovery's id and time are written
   * and flushed, so the object refuses writes and runs no job on any instance while the mark holds,
   * and the live facts the recovered store takes are written to R2 (`#pendingKey`, with the mark's
   * time as metadata),
   * which the recovery does not roll back. Answers a bookmark just after the mark, to undo with. A
   * repeat marks again, unless this storage is already the recovered one (the facts of this
   * recovery are pending, but the storage has no mark of it: a recovery armed by a call that
   * failed, and run since). Its facts are the live ones, which this storage's must not replace; the
   * answer is `restored`, and the Directory's next call applies them (`pitrRestore`, finding no
   * mark, finishes).
   */
  #pitrMark(
    ctx: InternalContext,
    command: Extract<MoveCommand, { step: "pitrMark" }>
  ): Promise<MoveState> {
    this.#requireOwnObject(command.to);
    return this.#host.run(
      ctx,
      async () => {
        if (await this.#recoveredSince(command.id)) {
          return { state: "restored" as const };
        }
        const at = Date.now();
        putMeta(this.#db, PITR_MARKER, command.id);
        putMeta(this.#db, PITR_MARKED_AT, at);
        await this.#storage.sync();
        this.#pitrPausedUntil = at + PITR_PAUSE_MS;
        await this.#mail.put(
          this.#pendingKey(command.id),
          new TextEncoder().encode(
            JSON.stringify({
              at,
              id: command.id,
              live: liveFacts(this.#db, command.since),
              to: command.to,
            })
          ),
          { customMetadata: { at: String(at) } }
        );
        return {
          state: "marked" as const,
          undoBookmark: await bookmarks(this.#storage, this.#env).current(),
        };
      },
      { read: true }
    );
  }

  /** Whether this storage is recovery `id`'s recovered one: its facts pending, but no mark of it. */
  async #recoveredSince(id: string): Promise<boolean> {
    if (
      meta(this.#db, PITR_MARKER) === id ||
      meta(this.#db, PITR_DONE) === id ||
      this.#givenUp(id)
    ) {
      return false;
    }
    return (await this.#pendingRecovery(id)) !== null;
  }

  /**
   * Gives up a mark the recovery never used (the recovery canceled while marking, or past its
   * deadline, or its bookmark refused): the mark goes and the recovery is recorded as given up in
   * one write, then its live facts are deleted, best effort, and writes are taken at once. Facts
   * that stay, or land later from a mark's put past its deadline, are a leftover
   * (`unmarkedKey`): no check or finish applies them to this store, which nothing rolled back.
   */
  async #pitrUnmark(id: string): Promise<MoveState> {
    if (meta(this.#db, PITR_DONE) !== id) {
      this.#db.transaction(() => {
        if (meta(this.#db, PITR_MARKER) === id) {
          this.#db.run(
            "DELETE FROM meta WHERE key IN (?, ?)",
            PITR_MARKER,
            PITR_MARKED_AT
          );
        }
        putMeta(this.#db, unmarkedKey(id), Date.now());
      });
      this.#pitrPausedUntil = 0;
    }
    await this.#dropLeftover(id);
    return { state: "released" };
  }

  /** Whether recovery `id` was given up on this storage (`#pitrUnmark`). */
  #givenUp(id: string): boolean {
    return meta(this.#db, unmarkedKey(id)) !== null;
  }

  /** Deletes the pending live facts of recovery `id`. */
  async #dropPending(id: string): Promise<void> {
    await this.#mail.delete(this.#pendingKey(id));
  }

  /** `#dropPending` for facts nothing applies: a failure leaves them to the next finding. */
  async #dropLeftover(id: string): Promise<void> {
    try {
      await this.#dropPending(id);
    } catch (error) {
      console.warn(
        JSON.stringify({
          accountId: this.#host.nameAccountId(),
          error: pitrFailure(error),
          id,
          outcome: "pitrLeftoverKept",
        })
      );
    }
  }

  /**
   * The live facts of recovery `id` pending in R2, if it is of this generation. The key is the
   * Account's, so facts a failed delete left behind on an earlier generation are not this one's: a
   * generation built from a dump does not carry the `do_pitr_done` that told them settled.
   */
  async #pendingRecovery(id: string): Promise<PendingRecovery | null> {
    const object = await this.#mail.get(this.#pendingKey(id));
    if (!object) {
      return null;
    }
    const pending = (await object.json()) as PendingRecovery;
    return pending.to === this.#host.generation() ? pending : null;
  }

  /**
   * The recovery. Once this object's storage no longer holds the mark (the restarted object runs on
   * storage from before it), the live facts are applied at once (`#pitrSettle`). Otherwise, while
   * the mark's pause holds (its lapse is answered `pitrMarkLapsed`, and the job marks again), it
   * arranges for the next session to start from the bookmark (the one given, or the one for `at`)
   * and restarts the object, which fails this call. A bookmark the platform refuses is answered
   * `pitrBookmark`, which lifts the pause and drops the facts: nothing was armed.
   */
  async #pitrRestore(
    ctx: InternalContext,
    command: Extract<MoveCommand, { step: "pitrRestore" }>
  ): Promise<MoveState> {
    this.#requireOwnObject(command.to);
    if (meta(this.#db, PITR_MARKER) !== command.id) {
      return this.#pitrFinish(ctx, command);
    }
    if (this.#pitrPausedUntil <= Date.now()) {
      throw new StatusError(409, "pitrMarkLapsed: mark the recovery again");
    }
    const storage = bookmarks(this.#storage, this.#env);
    const target = await this.#pitrTarget(storage, command);
    try {
      await storage.restoreOnNextSession(target);
    } catch (error) {
      // It may have armed the recovery before it threw: the facts stay, and the job asks again.
      throw new StatusError(503, `pitrArmUnknown: ${pitrFailure(error)}`);
    }
    console.warn(
      JSON.stringify({
        accountId: this.#host.nameAccountId(),
        id: command.id,
        outcome: "pitrRestarting",
        requestId: ctx.requestId,
      })
    );
    this.#host.abort("pointInTimeRecovery");
    return { state: "marked" };
  }

  /** The bookmark to recover to. None, so nothing armed: the recovery fails, definitively. */
  async #pitrTarget(
    storage: ReturnType<typeof bookmarks>,
    command: Extract<MoveCommand, { step: "pitrRestore" }>
  ): Promise<string> {
    try {
      if (
        command.bookmark !== undefined &&
        !wellFormedBookmark(command.bookmark, this.#env)
      ) {
        throw new Error(`not a bookmark: ${command.bookmark.slice(0, 80)}`);
      }
      return (
        command.bookmark ?? (await storage.forTime(command.at ?? Date.now()))
      );
    } catch (error) {
      await this.#pitrUnmark(command.id);
      throw new StatusError(400, `pitrBookmark: ${pitrFailure(error)}`);
    }
  }

  /**
   * After the recovery, in the operation queue (`#pitrSettle`), which takes a Share snapshot: the
   * Shares the live object no longer had leave the Directory with their tokens. A repeat answers
   * `restored`; a call before the recovery is refused.
   */
  #pitrFinish(
    ctx: InternalContext,
    command: { to: number; id: string }
  ): Promise<MoveState> {
    this.#requireOwnObject(command.to);
    return this.#host.run(
      ctx,
      async () => {
        if (meta(this.#db, PITR_DONE) === command.id) {
          // Settled by a write or job run, or by a finish whose delete failed: the facts go now.
          await this.#dropPending(command.id);
          const kept = meta(this.#db, PITR_APPLIED);
          return {
            ...(kept
              ? { applied: JSON.parse(String(kept)) as LiveApplied }
              : {}),
            state: "restored" as const,
          };
        }
        if (meta(this.#db, PITR_MARKER) === command.id) {
          throw new StatusError(
            409,
            "pitrNotRestored: the recovery has not run"
          );
        }
        const applied = await this.#pitrSettle(command.id);
        if (applied === null) {
          throw new StatusError(
            409,
            "pitrNoFacts: the recovery's facts are gone"
          );
        }
        return { applied, state: "restored" as const };
      },
      { control: true, read: true, shares: true }
    );
  }

  /**
   * Applies a recovery's live facts to the recovered store (Epoch, id marks, Push hubs, queued
   * sends, Shares, Imports; `applyLive`), drops a move hold or an earlier recovery's mark the
   * recovered storage may hold, re-seeds the jobs and records the recovery as done, then deletes
   * the facts. Null when no facts of `id` are pending. Run in the operation queue.
   */
  async #pitrSettle(
    id: string,
    known?: PendingRecovery
  ): Promise<LiveApplied | null> {
    const pending = known ?? (await this.#pendingRecovery(id));
    if (pending?.id !== id || this.#givenUp(id)) {
      return null;
    }
    const applied = this.#db.transaction(() => {
      const done = applyLive(this.#db, pending.live);
      this.#db.run(
        "DELETE FROM meta WHERE key IN (?, ?, ?, ?)",
        MOVE_META.hold,
        MOVE_META.holdAt,
        PITR_MARKER,
        PITR_MARKED_AT
      );
      putMeta(this.#db, PITR_DONE, id);
      putMeta(this.#db, PITR_APPLIED, JSON.stringify(done));
      seedJobs(this.#db, Date.now());
      // The recovered store's Object shares rebuild the Directory's index (ADR 0031).
      enqueue(this.#db, "share reconcile", Date.now());
      return done;
    });
    this.#host.forgetHold();
    this.#pitrPausedUntil = 0;
    this.#pitrChecked = true;
    this.#pitrCheckFailures = 0;
    await this.#mail.delete(this.#pendingKey(id));
    console.warn(
      JSON.stringify({
        accountId: this.#host.nameAccountId(),
        id,
        outcome: "pitrSettled",
        ...applied,
      })
    );
    return applied;
  }

  /**
   * The facts of the recovery marked last, of those pending in R2: one listing, then one read. A
   * recovery is marked only after the one before was finished or given up, so an earlier one's
   * facts are a leftover even on recovered storage, which may predate its unmark; a given-up one's
   * are deleted as found, best effort.
   */
  async #latestFacts(): Promise<PendingRecovery | null> {
    const prefix = this.#pendingPrefix();
    const listing = await this.#mail.list({
      include: ["customMetadata"],
      prefix,
    });
    const ids = listing.objects
      .toSorted(
        (a, b) =>
          Number(b.customMetadata?.at ?? 0) - Number(a.customMetadata?.at ?? 0)
      )
      .map((object) => object.key.slice(prefix.length, -".json".length));
    for (const id of ids.filter((listed) => this.#givenUp(listed))) {
      // oxlint-disable-next-line no-await-in-loop -- rare, a few at most
      await this.#dropLeftover(id);
    }
    const [latest] = ids;
    return latest === undefined || this.#givenUp(latest)
      ? null
      : await this.#pendingRecovery(latest);
  }

  /**
   * Once per instance, before its first job run or write: a recovery whose facts are pending in R2
   * but not applied here means this instance runs on recovered storage the Directory has not
   * finished yet (nothing in that storage can tell: it is a genuine earlier state). Answers those
   * facts, or null when there are none, and then this instance never asks again; until the facts
   * are applied (`#pitrSettle` marks the instance checked), every job run and write asks.
   */
  async #unsettledRecovery(): Promise<PendingRecovery | null> {
    if (this.#pitrChecked) {
      return null;
    }
    // A read that answers after the deadline is dropped: the check failed, and the next one reads again.
    const pending = await raceTimer(
      this.#latestFacts(),
      PITR_CHECK_TIMEOUT_MS,
      CHECK_TIMED_OUT
    );
    if (pending === CHECK_TIMED_OUT) {
      throw new Error(
        `R2 did not answer the pending recovery read within ${PITR_CHECK_TIMEOUT_MS} ms`
      );
    }
    if (
      pending === null ||
      meta(this.#db, PITR_DONE) === pending.id ||
      meta(this.#db, PITR_MARKER) === pending.id ||
      this.#givenUp(pending.id)
    ) {
      this.#pitrChecked = true;
      this.#pitrCheckFailures = 0;
      return null;
    }
    return pending;
  }

  /**
   * Counts a failed recovery check (R2 unreadable, facts that do not parse or apply). Ten in a row,
   * and every ten after, count `pitrChecks` `stuck`, which raises the alert `pitrCheckStuck`: a
   * pending file that can never apply keeps the Account's writes and jobs refused until an Operator
   * looks (docs/ops/account-restore.md).
   */
  pitrCheckFailed(error: unknown): void {
    this.#pitrCheckFailures += 1;
    const stuck = this.#pitrCheckFailures % PITR_CHECK_STUCK === 0;
    console.error(
      JSON.stringify({
        accountId: this.#host.nameAccountId(),
        error: pitrFailure(error),
        failures: this.#pitrCheckFailures,
        ...(stuck ? { level: "alert" } : {}),
        outcome: "pitrCheckFailed",
      })
    );
    if (stuck) {
      metricsOf(this.#env).count({
        accountId: this.#host.nameAccountId(),
        metric: "pitrChecks",
        outcome: "stuck",
        value: this.#pitrCheckFailures,
      });
    }
  }

  /** The job run's check: the facts are applied first, so no send of the recovered time runs. */
  async settlePendingRecovery(): Promise<void> {
    const pending = await this.#unsettledRecovery();
    if (pending !== null) {
      await this.#pitrSettle(pending.id, pending);
    }
  }

  /** A write's check, which fails closed with a retryable 503 when R2 cannot answer. */
  async recoveryBeforeWrite(): Promise<PendingRecovery | null> {
    try {
      return await this.#unsettledRecovery();
    } catch (error) {
      this.pitrCheckFailed(error);
      throw new StatusError(503, `pitrCheckFailed: ${pitrFailure(error)}`);
    }
  }

  /** Applies a pending recovery's facts before a write; a failure refuses the write, retryably. */
  async pitrSettleBeforeWrite(pending: PendingRecovery): Promise<void> {
    try {
      await this.#pitrSettle(pending.id, pending);
    } catch (error) {
      this.pitrCheckFailed(error);
      throw new StatusError(503, `pitrCheckFailed: ${pitrFailure(error)}`);
    }
  }
}

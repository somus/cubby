import type { MeteredDb } from "@cubby/sql/durable-object";
import { migrate } from "@cubby/store";
import type { AccountStore } from "@cubby/store";

import type { TablePlan } from "../backup/cby1";
import { Cby1Reader, UNREADABLE } from "../backup/cby1-read";
import type { Cby1Cursor, Cby1Row } from "../backup/cby1-read";
import type {
  AccountRpc,
  InternalContext,
  LiveFacts,
  MoveCommand,
  MoveExportPage,
  MoveExportRequest,
  MoveState,
} from "../contracts";
import type { Env } from "../env";
import { boundedBucket } from "../r2-deadline";
import { errorStatus, StatusError } from "../status-error";
import {
  compareCounts,
  compareSequences,
  emptyTables,
  exportPage,
  importPage,
  MOVE_META,
  MoveCopyError,
  movePlanDigest,
  movePlans,
  progressOf,
  raiseSequences,
  sequences,
  tableCounts,
} from "./move";
import type { ImportState } from "./move";
import {
  CONTACT_DOMAINS_FINGERPRINT,
  enqueue,
  meta,
  migrateAccount,
  putMeta,
} from "./persistence";
import {
  dumpHeader,
  finishNeedsLive,
  finishPage,
  groupEnds,
  liveFacts,
  missingHeldBlobs,
  missingSubmissionBlobs,
  referencedHashes,
  replayMismatch,
  replayRows,
  RestoreError,
  scanPage,
} from "./restore";
import type {
  DumpHeader,
  DumpTrailer,
  FinishContext,
  RestoreBuild,
  ScanHost,
} from "./restore";

/**
 * What one alarm run of a build does before it yields to a fresh alarm (ADR 0050): a move's copy
 * lands pages until 2,000 rows or 8 MiB of row values, full-text rows counting four times their
 * bytes as indexing them is the dearest part, each page asked for what is left; a restore replays
 * four groups of its dump's frames (each about 512 KiB of row lines) and scans one listing page.
 */
const COPY_ROWS = 2000;
const COPY_BYTES = 8 * 1024 * 1024;
const FTS_WEIGHT = 4;
const REPLAY_GROUPS = 4;
/**
 * A restore's finish runs pages (`finishPage`), each one window of keys or one whole step, until
 * they have read 500,000 rows or 16 pages, the first always. At 250k Emails a page read up to 2
 * million rows in 109 ms and the dearest per row took 0.3 us; 16 pages under the rows ran up to
 * 155 ms, four Users' own `$seen` of every Email included (local workerd, 2026-10-29).
 */
const FINISH_ROWS = 500_000;
const FINISH_PAGES = 16;
/** While a move holds the Account, its alarm only checks back this often; jobs wait. */
const HOLD_RECHECK_MS = 60_000;
/**
 * The longest a source stays held without its move committing or releasing it, comfortably past
 * the Directory's two-hour deadline (`MOVE_DEADLINE_MS`): a move whose Directory row was lost, or
 * whose job stopped, does not keep the Account read-only. A commit asked for afterwards is refused.
 */
const HOLD_LIMIT_MS = 3 * 3_600_000;
/** How many missing submitted and held messages a restore's finish sizes from R2, and how many at once. */
const SIZE_HEADS_CAP = 256;
const SIZE_HEADS_PARALLEL = 16;

/**
 * Test only: smaller pages, and other counts of pages or groups a slice, in the dev environment
 * (`Env`); null for the slice's own count.
 */
const copyKnobs = (
  env: Env
): { pageRows: number; slicePages: number | null } => {
  const dev = env.ENVIRONMENT === "dev";
  const rows = Number(env.MOVE_PAGE_ROWS);
  const pages = Number(env.MOVE_SLICE_PAGES);
  return {
    pageRows: dev && Number.isInteger(rows) && rows > 0 ? rows : COPY_ROWS,
    slicePages: dev && Number.isInteger(pages) && pages > 0 ? pages : null,
  };
};

/** Why a fault of a move's copy ends it for good; null for one the next alarm retries. */
const copyFailure = (error: unknown): string | null => {
  if (error instanceof MoveCopyError || error instanceof RestoreError) {
    return error.reason;
  }
  if (error instanceof Error && error.message.startsWith(UNREADABLE)) {
    return error.message;
  }
  // The source's hold went (given up, or lapsed): its tables may change, so the copy is over.
  if (error instanceof Error && error.message.includes("moveNotHeld")) {
    return "sourceNotHeld";
  }
  return null;
};

/** Whether a target's slice is a restore's own stage rather than a copy from an object. */
const builtByRestore = (state: ImportState): boolean =>
  state.restore !== undefined &&
  (state.restore.from === "dump" || state.restore.stage !== "replay");

/** A finished copy as its counts leave it: failed, an undo's build to finish, or copied. */
const copyChecked = (
  current: ImportState,
  mismatch: string | null
): ImportState => {
  if (mismatch !== null) {
    return { ...current, error: mismatch, state: "failed" };
  }
  return current.restore
    ? { ...current, restore: { ...current.restore, stage: "finish" } }
    : { ...current, state: "copied" };
};

/**
 * The next group of a dump's rows: frames up to a boundary outside a split row and outside the
 * `mailboxes` table (`groupEnds`), or to the trailer or the object's end (`last`).
 */
const readGroup = async (
  reader: Cby1Reader
): Promise<{ rows: Cby1Row[]; trailer?: DumpTrailer; last: boolean }> => {
  const rows: Cby1Row[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- frames are read in order
    const frame = await reader.next();
    if (frame === null) {
      return { last: true, rows };
    }
    rows.push(...frame.rows);
    if (frame.trailer) {
      return {
        last: true,
        rows,
        trailer: frame.trailer as unknown as DumpTrailer,
      };
    }
    if (groupEnds(rows, frame.splitOpen, false)) {
      return { last: false, rows };
    }
  }
};

/** A copy's first state, before any page. */
const freshCopy = (to: number, source: string): Omit<ImportState, "plan"> => ({
  after: null,
  bytes: 0,
  pages: 0,
  rows: 0,
  source,
  startedAt: Date.now(),
  state: "copying",
  table: 0,
  to,
});

/** Why a dump could not be started on. */
const unreadableReason = (error: unknown): string =>
  copyFailure(error) ??
  `backupUnreadable:${error instanceof Error ? error.message.slice(0, 120) : ""}`;

/** A move target's copy, or the mark a given-up target keeps. */
type TargetCopy = ImportState | { state: "discarded"; to: number };

/** One Account operation in the Durable Object's queue (`Account#run`). */
export type RunOperation = <T>(
  ctx: InternalContext,
  action: () => T | Promise<T>,
  options: {
    control?: boolean;
    read?: boolean;
    shares?: boolean;
    owed?: boolean;
  }
) => Promise<T>;

/** Each move step's handler (`MoveCommand`), the source's and the target's. */
export type MoveSteps = {
  [K in MoveCommand["step"]]: (
    ctx: InternalContext,
    command: Extract<MoveCommand, { step: K }>
  ) => Promise<MoveState>;
};

/** The point-in-time recovery's steps, which `Pitr` handles. */
export type PitrStep = "pitrFinish" | "pitrMark" | "pitrRestore" | "pitrUnmark";

/** What a move's source and target need of their Account DO. */
export interface MoveHost {
  db: MeteredDb;
  store: AccountStore;
  /** The Account DO's bindings, read at each use: a test may replace them. */
  env: () => Env;
  storage: DurableObjectStorage;
  /** This object's name: the Account id, or `<id>-g<n>` for a later generation. */
  objectName: string | undefined;
  /** This object's own generation, from its name. */
  generation: () => number;
  /** The Account id this object's name carries. */
  nameAccountId: () => string;
  /** Context for calls the Account makes on its own behalf. */
  system: (requestId: string) => InternalContext;
  run: RunOperation;
  /** The chain of Push hub posts the operations so far started. */
  notifications: () => Promise<unknown>;
  armAlarm: () => Promise<void>;
  /** Whether the Account has its settings, and the setter of that. */
  hasSettings: () => boolean;
  settingsKnown: (known: boolean) => void;
}

/**
 * A move's state and steps on one object: a source's hold, commit and release, a target's copy, a
 * restore's build, and its activation. The Account DO runs the steps, the alarm and the operation
 * queue; this holds what they decide on.
 */
export class MoveController {
  readonly #host: MoveHost;
  readonly #db: MeteredDb;
  readonly #store: AccountStore;
  readonly #storage: DurableObjectStorage;
  /**
   * Move state, read at wake: the generation a move holds this source for, the one that replaced
   * it after the commit, and a target's copy until it is active.
   */
  #moveHold: number | null = null;
  #holdAt: number | null = null;
  #movedTo: number | null = null;
  #importing: TargetCopy | null = null;
  /**
   * The generation of a hold asked for while a pull-import slice runs, or being taken: the slice
   * takes it when it ends, and the alarm starts no other slice meanwhile.
   */
  #holdPending: number | null = null;
  /** The copy slice running on a move's target, if any. */
  #copyRun: Promise<void> | null = null;

  constructor(host: MoveHost) {
    this.#host = host;
    this.#db = host.db;
    this.#store = host.store;
    this.#storage = host.storage;
  }

  get #env(): Env {
    return this.#host.env();
  }

  /**
   * The Account's bucket, each call within its deadline (`boundedBucket`): a restore's reads fail
   * as a fault the next slice retries from the committed cursor.
   */
  get #mail(): R2Bucket {
    return boundedBucket(this.#env.MAIL);
  }

  /** Takes the move state from the `meta` rows the Account DO read at wake. */
  load(found: ReadonlyMap<string, string | number>): void {
    const hold = found.get(MOVE_META.hold);
    const holdAt = found.get(MOVE_META.holdAt);
    const movedTo = found.get(MOVE_META.movedTo);
    const importing = found.get(MOVE_META.import);
    this.#moveHold = hold === undefined ? null : Number(hold);
    this.#holdAt = holdAt === undefined ? null : Number(holdAt);
    this.#movedTo = movedTo === undefined ? null : Number(movedTo);
    this.#importing =
      typeof importing === "string"
        ? (JSON.parse(importing) as TargetCopy)
        : null;
  }

  /** The generation that replaced this former object, if it is one. */
  movedTo(): number | null {
    return this.#movedTo;
  }

  /** Whether a move holds this source. */
  held(): boolean {
    return this.#moveHold !== null;
  }

  /** Whether this is a restore's target replaying a dump. */
  replaying(): boolean {
    const importing = this.#importing as Partial<ImportState> | null;
    return importing?.restore?.stage === "replay";
  }

  /**
   * Whether this object is not the Account's own: a former object, a move's target, or an object
   * of a later generation (`<id>-g<n>`) that no move has activated. Only a move's `activate` makes
   * such an object serve, so a stray caller of an unused generation finds it refusing, never a
   * second, empty copy of the Account.
   */
  awaitsMove(): boolean {
    return (
      this.#movedTo !== null ||
      this.#importing !== null ||
      (this.#host.generation() > 0 && !this.#host.hasSettings())
    );
  }

  /** Forgets the hold a point-in-time recovery's settle deleted with the recovered storage's. */
  forgetHold(): void {
    this.#moveHold = null;
    this.#holdAt = null;
  }

  /**
   * The alarm while a move is under way: true when it took the alarm (a move's target copies, a
   * former object has nothing to run, and a held source runs no job until the move commits or is
   * given up), false when a hold lapsed and the jobs run now, null when no move is under way.
   */
  async alarm(): Promise<boolean | null> {
    if (this.#importing !== null) {
      await this.#copySlice();
      return true;
    }
    if (this.#movedTo !== null) {
      return true;
    }
    if (
      this.#moveHold !== null &&
      Date.now() - (this.#holdAt ?? 0) >= HOLD_LIMIT_MS
    ) {
      console.error(
        JSON.stringify({
          accountId: this.#host.nameAccountId(),
          outcome: "moveHoldLapsed",
          to: this.#moveHold,
        })
      );
      await this.#dropHold();
      return false;
    }
    if (this.#moveHold !== null || this.#holdPending !== null) {
      await this.#storage.setAlarm(Date.now() + HOLD_RECHECK_MS);
      return true;
    }
    return null;
  }

  /** The handlers of every move step but the point-in-time recovery's. */
  steps(): Omit<MoveSteps, PitrStep> {
    return {
      activate: (_ctx, { to }) => this.#activate(to),
      commit: (_ctx, { to }) => this.#commit(to),
      counts: (_ctx, command) => {
        this.#requireSource(command.to, command.former === true);
        return Promise.resolve({
          counts: tableCounts(this.#db),
          sequences: sequences(this.#db),
          state: "held",
        });
      },
      discard: (_ctx, { to }) => this.#discard(to),
      hold: (ctx, { to }) => this.#hold(ctx, to),
      import: (_ctx, { to, source }) => this.#startImport(to, source),
      live: (_ctx, { to, since }) => {
        this.#requireHold(to);
        return Promise.resolve({
          live: liveFacts(this.#db, since),
          state: "held",
        });
      },
      referenced: (_ctx, { to, hashes }) => {
        this.#requireHold(to);
        return Promise.resolve({
          referenced: referencedHashes(this.#db, hashes),
          state: "held",
        });
      },
      release: (_ctx, { to }) => this.#release(to),
      restore: (_ctx, command) => this.#startRestore(command),
      status: (_ctx, { to }) => Promise.resolve(this.#targetState(to)),
      wipe: (_ctx, { to }) => this.#wipe(to),
    };
  }

  /** A page of a held source's tables, or a former object's for an undo. */
  exportPage(request: MoveExportRequest): Promise<MoveExportPage> {
    this.#requireSource(request.to, request.former === true);
    // Outside the operation queue: nothing writes while the hold lasts, nor on a former object.
    return exportPage(this.#db, request);
  }

  #requireHold(to: number): void {
    if (this.#moveHold !== to || this.#movedTo !== null) {
      throw new StatusError(409, `moveNotHeld: no hold for generation ${to}`);
    }
  }

  /**
   * A copy's source: the object held for generation `to`, or with `former`, a former object an
   * undo copies from. That one refuses every other call, so its tables stay as they were at its
   * commit until the grace ends and it is wiped (and then has no settings left).
   */
  #requireSource(to: number, former: boolean): void {
    if (!former) {
      this.#requireHold(to);
    } else if (
      this.#movedTo === null ||
      meta(this.#db, "settings_json") === null
    ) {
      throw new StatusError(409, "moveNotFormer: no former object to copy");
    }
  }

  /**
   * Holds the source for the move to generation `to`: from then on it refuses writes, its alarm
   * runs no job and its pull imports pause. The hold is taken in the operation queue, after every
   * operation already in it, and the pushes those operations started are awaited, so nothing writes
   * once it answers `held`. A release that overtakes the queued hold makes it answer `released`.
   */
  // fallow-ignore-next-line complexity -- each refusal answers as its own step would
  async #hold(ctx: InternalContext, to: number): Promise<MoveState> {
    if (this.#movedTo !== null) {
      if (this.#movedTo === to) {
        return { state: "committed" };
      }
      throw new StatusError(
        409,
        `accountMoved: to generation ${this.#movedTo}`
      );
    }
    if (this.#importing !== null) {
      throw new StatusError(409, "moveTarget: a move's target is no source");
    }
    if (this.#moveHold !== null && this.#moveHold !== to) {
      throw new StatusError(
        409,
        `moveHeld: held for generation ${this.#moveHold}`
      );
    }
    if (to <= this.#host.generation()) {
      throw new StatusError(409, `moveStale: generation ${to} is not newer`);
    }
    await this.#takeHold(ctx, to);
    // A release that landed while the hold waited for its turn left it untaken: the hold answers
    // as export and commit would.
    if (this.#moveHold !== to) {
      return { state: "released" };
    }
    return { plan: await movePlanDigest(this.#db), state: "held" };
  }

  /**
   * Takes the hold in the operation queue and awaits the pushes of the operations before it. A
   * release that came meanwhile (the move was given up while the slice ran) leaves it untaken.
   */
  async #takeHold(ctx: InternalContext, to: number): Promise<void> {
    this.#holdPending = to;
    try {
      await this.#host.run(
        ctx,
        () => {
          if (this.#holdPending !== to) {
            return;
          }
          const at = Date.now();
          putMeta(this.#db, MOVE_META.hold, to);
          putMeta(this.#db, MOVE_META.holdAt, at);
          this.#moveHold = to;
          this.#holdAt = at;
        },
        // The changes Directory loop calls left are posted with it, and so awaited below.
        { control: true, owed: true, read: true }
      );
      // The alarm checks back while the hold lasts, and lets it lapse past `HOLD_LIMIT_MS`.
      await this.#storage.setAlarm(Date.now() + HOLD_RECHECK_MS);
      await this.#host.notifications();
    } finally {
      if (this.#holdPending === to) {
        this.#holdPending = null;
      }
    }
  }

  /**
   * The move's commit point: from this write on, this object refuses every call with the new
   * generation, which serves the Account. Its alarm goes; its storage stays until `wipe`. A source
   * no longer held for `to` (released, or its hold lapsed) refuses it, answering `released`, so a
   * late Directory cannot commit a copy the source has since diverged from.
   */
  async #commit(to: number): Promise<MoveState> {
    if (this.#movedTo === to) {
      return { state: "committed" };
    }
    if (this.#movedTo === null && this.#moveHold !== to) {
      return { state: "released" };
    }
    this.#requireHold(to);
    putMeta(this.#db, MOVE_META.movedTo, to);
    this.#movedTo = to;
    await this.#storage.deleteAlarm();
    return { state: "committed" };
  }

  /**
   * Gives the move up before its commit: the hold goes and the Account runs as before. A source
   * committed to `to` already answers so, and the Directory finishes the move instead.
   */
  async #release(to: number): Promise<MoveState> {
    if (this.#movedTo === to) {
      return { state: "committed" };
    }
    if (this.#movedTo !== null) {
      throw new StatusError(
        409,
        "accountMoved: a committed move cannot be released"
      );
    }
    if (this.#holdPending === to) {
      this.#holdPending = null;
    }
    if (this.#moveHold === to) {
      await this.#dropHold();
    }
    return { state: "released" };
  }

  /** Ends the hold: writes are taken again, and the alarm runs the jobs. */
  async #dropHold(): Promise<void> {
    this.#db.run(
      "DELETE FROM meta WHERE key IN (?, ?)",
      MOVE_META.hold,
      MOVE_META.holdAt
    );
    this.#moveHold = null;
    this.#holdAt = null;
    await this.#host.armAlarm();
  }

  /**
   * Deletes a former object's storage after the grace period, keeping only what refuses a stale
   * caller: the store's empty schema, the Account id and the generation that replaced it. The
   * Account's R2 objects are its successor's and are never touched.
   */
  async #wipe(to: number): Promise<MoveState> {
    if (this.#movedTo !== to) {
      throw new StatusError(409, `moveNotCommitted: not moved to ${to}`);
    }
    // `do_moved_to` was written by the commit and is kept: a crash part-way leaves an object
    // that still refers every call, and the job runs the wipe again.
    await this.#storage.deleteAlarm();
    emptyTables(this.#db);
    return { state: "wiped" };
  }

  /** The target's side of a move: its copy, or `active` once it serves the Account. */
  #targetState(to: number): MoveState {
    if (this.#host.generation() !== to) {
      throw new StatusError(
        409,
        `moveWrongTarget: this is not generation ${to}`
      );
    }
    const importing = this.#importing;
    if (importing === null) {
      return this.#host.hasSettings()
        ? { state: "active" }
        : { error: "notStarted", state: "failed" };
    }
    if (importing.state === "discarded") {
      return { state: "discarded" };
    }
    return {
      progress: progressOf(importing, movePlans(this.#db).length),
      state: importing.state,
      ...(importing.error === undefined ? {} : { error: importing.error }),
    };
  }

  /**
   * Starts the target's copy from the held source, once: the object is emptied of what its creation
   * wrote, its copy state saved, and its alarm pulls the pages. A repeat answers the state.
   */
  async #startImport(to: number, source: string): Promise<MoveState> {
    return (
      (await this.#repeatedStart(to, source)) ??
      this.#beginCopy({
        ...freshCopy(to, source),
        plan: await movePlanDigest(this.#db),
      })
    );
  }

  /**
   * A start's checks: the call must name this object's generation and another object as its
   * source; a start already made answers its state (a copy under way is nudged on). Null for a
   * first start.
   */
  async #repeatedStart(to: number, source: string): Promise<MoveState | null> {
    if (this.#host.generation() !== to || source === this.#host.objectName) {
      throw new StatusError(
        409,
        `moveWrongTarget: this is not generation ${to}`
      );
    }
    if (this.#importing === null && !this.#host.hasSettings()) {
      return null;
    }
    if (this.#importing?.state === "copying") {
      await this.#storage.setAlarm(Date.now());
    }
    return this.#targetState(to);
  }

  /**
   * Saves a copy's first state with the emptying of what the object's creation wrote, in one
   * transaction (a wake finds either a fresh object or an empty target), and starts its alarm.
   */
  async #beginCopy(state: ImportState): Promise<MoveState> {
    await this.#storage.deleteAlarm();
    this.#db.transaction(() => {
      putMeta(this.#db, MOVE_META.import, JSON.stringify(state));
      emptyTables(this.#db);
    });
    this.#importing = state;
    await this.#storage.setAlarm(Date.now());
    return this.#targetState(state.to);
  }

  /**
   * Starts a restore's build, once: from a dump (`#startReplay`), or for an undo as a move's copy
   * from the former object. A repeat answers the state.
   */
  async #startRestore(
    command: Extract<MoveCommand, { step: "restore" }>
  ): Promise<MoveState> {
    const { to, live } = command;
    const repeated = await this.#repeatedStart(to, live);
    if (repeated) {
      return repeated;
    }
    if (command.dump) {
      return this.#startReplay(to, live, command.dump, command.recoverNewer);
    }
    return this.#beginCopy({
      ...freshCopy(to, command.source ?? ""),
      plan: await movePlanDigest(this.#db),
      restore: {
        from: "object",
        live,
        recoverNewer: command.recoverNewer === true,
        since: command.since ?? Date.now(),
        stage: "replay",
      },
    });
  }

  /**
   * A dump's replay begins: its header is read and checked first (a dump the target cannot read
   * fails the restore at once, changing nothing), then the object's storage is dropped and its
   * schema created at the dump's version, so its rows land as they were and the migrations after
   * the replay map them.
   */
  async #startReplay(
    to: number,
    live: string,
    dump: { key: string; date: string },
    recoverNewer = false
  ): Promise<MoveState> {
    let header: DumpHeader;
    try {
      header = await this.#dumpHeader(dump);
    } catch (error) {
      // R2 not answering in time is no unreadable dump: the Directory asks again.
      if (errorStatus(error) === 503) {
        throw error;
      }
      return { error: unreadableReason(error), state: "failed" };
    }
    const state: ImportState = {
      ...freshCopy(to, live),
      plan: "",
      restore: {
        cursor: null,
        dump,
        from: "dump",
        header,
        live,
        recoverNewer,
        rows: {},
        since: header.createdAt,
        stage: "replay",
      },
    };
    await this.#storage.deleteAlarm();
    await this.#storage.deleteAll();
    migrate(this.#db, header.schemaVersion);
    migrateAccount(this.#db);
    putMeta(this.#db, MOVE_META.import, JSON.stringify(state));
    this.#importing = state;
    this.#host.settingsKnown(false);
    await this.#storage.setAlarm(Date.now());
    return this.#targetState(to);
  }

  /** A dump's header line, checked: one this build can replay. */
  async #dumpHeader(dump: { key: string; date: string }): Promise<DumpHeader> {
    const reader = new Cby1Reader(
      this.#mail,
      dump.key,
      this.#host.nameAccountId(),
      dump.date
    );
    await reader.open(this.#env.BACKUP_KEY);
    const opening = await reader.next();
    return dumpHeader(opening?.header);
  }

  /**
   * One alarm run of a restore's build, by stage: the replay of the dump, the finish (migrations
   * and the live object's facts), and the scan of the R2 prefix. A fault the next run can retry
   * leaves the state; one that cannot (an unreadable dump, a count that differs, a row the store
   * refuses) fails the restore.
   */
  async #restoreSlice(begun: ImportState): Promise<void> {
    const before = JSON.stringify(begun);
    const start = { ...begun, slices: (begun.slices ?? 0) + 1 };
    const stages = {
      finish: () => this.#finishRestore(start),
      replay: () => this.#replay(start),
      scan: () => this.#scan(start),
    };
    try {
      await stages[start.restore?.stage ?? "scan"]();
    } catch (error) {
      if (!this.#copyFaulted(error)) {
        return;
      }
    }
    const current = this.#importing;
    if (current?.state === "copying") {
      // More to do, or a fault to retry: soon, or after a pause when nothing moved.
      await this.#storage.setAlarm(
        Date.now() + (JSON.stringify(current) === before ? 5000 : 0)
      );
    }
  }

  /**
   * Replays the slice's groups of the dump's frames (`REPLAY_GROUPS`), each committed with the
   * position after it. The trailer's frame and row counts are checked with the last group.
   */
  async #replay(start: ImportState): Promise<void> {
    const build = start.restore as RestoreBuild;
    if (!build.dump) {
      throw new RestoreError("noDump");
    }
    const reader = new Cby1Reader(
      this.#mail,
      build.dump.key,
      this.#host.nameAccountId(),
      build.dump.date,
      build.cursor ?? null
    );
    await reader.open(this.#env.BACKUP_KEY);
    const slicePages = copyKnobs(this.#env).slicePages ?? REPLAY_GROUPS;
    let current = start;
    let { trailer } = build;
    for (let groups = 1; ; groups += 1) {
      // oxlint-disable-next-line no-await-in-loop -- groups are read in order
      const group = await readGroup(reader);
      this.#checkCopying();
      trailer ??= group.trailer;
      current = this.#landGroup(
        current,
        group.rows,
        reader.cursor,
        trailer,
        group.last
      );
      if (group.last || groups >= slicePages) {
        return;
      }
    }
  }

  /** Inserts one group of rows and saves the position after it, in one transaction. */
  #landGroup(
    before: ImportState,
    group: readonly Cby1Row[],
    cursor: Cby1Cursor,
    trailer: DumpTrailer | undefined,
    last: boolean
  ): ImportState {
    const build = before.restore as RestoreBuild;
    try {
      return this.#db.transaction(() => {
        const rows = replayRows(this.#db, group, build.rows ?? {});
        const next: RestoreBuild = {
          ...build,
          cursor,
          rows,
          ...(trailer ? { trailer } : {}),
          ...(last ? { stage: "finish" as const } : {}),
        };
        if (last) {
          const mismatch = replayMismatch(next, cursor.frame);
          if (mismatch !== null) {
            throw new RestoreError(mismatch);
          }
        }
        const state: ImportState = {
          ...before,
          pages: before.pages + 1,
          restore: next,
          rows: before.rows + group.length,
        };
        this.#saveImport(state);
        return state;
      });
    } catch (error) {
      throw error instanceof RestoreError
        ? error
        : new RestoreError(
            `insertFailed: ${error instanceof Error ? error.message.slice(0, 120) : ""}`
          );
    }
  }

  /**
   * The R2 sizes of the submitted and held messages whose root rows the replayed dump lacks: a
   * handful after a write between two reads. At most `SIZE_HEADS_CAP` are read, `SIZE_HEADS_PARALLEL`
   * at a time, so a dump lacking many stays within the invocation's subrequests; past it a
   * submitted message is sized from its blob row, if any, and a held one keeps no blob row
   * (`repairDump`).
   */
  async #missingSizes(): Promise<Map<string, number>> {
    const prefix = `acct/${this.#host.nameAccountId()}/`;
    const hashes = [
      ...new Set([
        ...missingSubmissionBlobs(this.#db),
        ...missingHeldBlobs(this.#db),
      ]),
    ].slice(0, SIZE_HEADS_CAP);
    const sizes = new Map<string, number>();
    for (let start = 0; start < hashes.length; start += SIZE_HEADS_PARALLEL) {
      // oxlint-disable-next-line no-await-in-loop -- a bounded number of heads at a time
      const heads = await Promise.all(
        hashes.slice(start, start + SIZE_HEADS_PARALLEL).map(async (hash) => {
          const head = await this.#mail.head(`${prefix}${hash}`);
          return head ? ([hash, head.size] as const) : null;
        })
      );
      for (const entry of heads) {
        if (entry) {
          sizes.set(entry[0], entry[1]);
        }
      }
    }
    return sizes;
  }

  /**
   * After the replay or the undo's copy, the finish's pages within an alarm's rows and pages
   * (`FINISH_ROWS`), each committed with where the finish then stands (`finishPage`), so a reset
   * loses one page at most. The page that applies the held live object's facts with the dump's id
   * marks starts an alarm, which reads the facts first.
   */
  async #finishRestore(start: ImportState): Promise<void> {
    const begun = await this.#beginFinish(start.restore as RestoreBuild);
    const context: FinishContext = {
      now: Date.now(),
      sequences: begun.trailer?.sequences ?? {},
      sizes: new Map(Object.entries(begun.sizes ?? {})),
      ...(finishNeedsLive(begun)
        ? { live: await this.#liveFacts(start, begun) }
        : {}),
    };
    let current: ImportState = { ...start, restore: begun };
    const read = this.#db.work().rowsRead;
    for (let pages = 0; this.#finishGoesOn(current, pages, read); pages += 1) {
      const before = current;
      current = this.#db.transaction(() => {
        const state: ImportState = {
          ...before,
          pages: before.pages + 1,
          restore: finishPage(
            this.#db,
            before.restore as RestoreBuild,
            context
          ),
        };
        this.#saveImport(state);
        return state;
      });
    }
  }

  /**
   * Whether an alarm's finish runs another page: its first always, then within the rows and pages,
   * up to the page that applies the live facts, which the next alarm reads first.
   */
  #finishGoesOn(current: ImportState, pages: number, read: number): boolean {
    const build = current.restore as RestoreBuild;
    if (build.stage !== "finish") {
      return false;
    }
    return (
      pages === 0 ||
      (!finishNeedsLive(build) &&
        pages < FINISH_PAGES &&
        this.#db.work().rowsRead - read < FINISH_ROWS)
    );
  }

  /**
   * As a restore's finish begins: the store migrates to the latest schema and the missing submitted
   * messages are sized, kept with the build. The contact domain keys came with the dump, under the
   * skeleton data of the build that wrote it, while the fingerprint is the one the empty store
   * recorded at the restore's start: it is dropped, so `migrateAccount` queues the job that rewrites
   * the keys when there are Correspondents (ADR 0052). Run again after a reset before the first page
   * commits, it finds the job queued and queues no other.
   */
  async #beginFinish(build: RestoreBuild): Promise<RestoreBuild> {
    if (build.finish !== undefined) {
      return build;
    }
    migrate(this.#db);
    this.#db.run("DELETE FROM meta WHERE key = ?", CONTACT_DOMAINS_FINGERPRINT);
    migrateAccount(this.#db);
    const sizes = await this.#missingSizes();
    this.#checkCopying();
    return {
      ...build,
      finish: { broken: 0, step: 0 },
      sizes: Object.fromEntries(sizes),
    };
  }

  /** The held live object's facts a restore takes (`applyLive`). */
  async #liveFacts(
    start: ImportState,
    build: RestoreBuild
  ): Promise<LiveFacts> {
    const live = this.#env.ACCOUNT.get(
      this.#env.ACCOUNT.idFromName(build.live)
    ) as unknown as AccountRpc;
    const answered = await live.move(this.#host.system(crypto.randomUUID()), {
      since: build.since,
      step: "live",
      to: start.to,
    });
    this.#checkCopying();
    if (!answered.live) {
      throw new RestoreError("noLiveFacts");
    }
    return answered.live;
  }

  /**
   * Scans one page of the Account's R2 prefix a slice, counting the message objects the restored
   * store does not reference and recovering the newer inbound ones when asked. When the listing
   * ends, the build is copied and the move job commits it.
   */
  async #scan(start: ImportState): Promise<void> {
    const scanned = await scanPage(
      this.#db,
      this.#store,
      this.#scanHost(start),
      start.restore as RestoreBuild
    );
    this.#checkCopying();
    const restore = scanned.build;
    this.#saveImport(
      scanned.done
        ? { ...start, restore, state: "copied" }
        : { ...start, restore }
    );
  }

  /** What a restore's scan reaches: the bucket, and the held live object it asks. */
  #scanHost(start: ImportState): ScanHost {
    const build = start.restore as RestoreBuild;
    const live = this.#env.ACCOUNT.get(
      this.#env.ACCOUNT.idFromName(build.live)
    ) as unknown as AccountRpc;
    return {
      accountId: this.#host.nameAccountId(),
      alive: () => this.#checkCopying(),
      bucket: this.#mail,
      liveReferenced: async (hashes) => {
        const answered = await live.move(
          this.#host.system(crypto.randomUUID()),
          {
            hashes,
            step: "referenced",
            to: start.to,
          }
        );
        this.#checkCopying();
        return new Set(answered.referenced);
      },
    };
  }

  /** Saves the copy's state with the page that produced it. */
  #saveImport(state: ImportState): void {
    putMeta(this.#db, MOVE_META.import, JSON.stringify(state));
    this.#importing = state;
  }

  /**
   * One alarm's worth of the copy: pages are pulled from the source while the previous one is
   * inserted, each page and its position committed together. Once every table is done, the row
   * counts of both sides are compared. A page that does not match fails the copy for good; a fault
   * of the call leaves the position for the next alarm. A discard while the slice waits on the
   * source ends it: what it was waiting for is dropped, and the discarded mark stays.
   */
  #copySlice(): Promise<void> {
    // One slice at a time: a second alarm run while one copies finds it running.
    // oxlint-disable-next-line promise/prefer-await-to-then -- the shared run clears itself
    this.#copyRun ??= this.#runSlice().finally(() => {
      this.#copyRun = null;
    });
    return this.#copyRun;
  }

  /** One slice of a target's build: a move's (or an undo's) copy, or a restore's own stage. */
  #runSlice(): Promise<void> {
    const start = this.#importing;
    if (start === null || start.state !== "copying") {
      return Promise.resolve();
    }
    return builtByRestore(start)
      ? this.#restoreSlice(start)
      : this.#copyPages(start);
  }

  async #copyPages(start: ImportState): Promise<void> {
    const source = this.#env.ACCOUNT.get(
      this.#env.ACCOUNT.idFromName(start.source)
    ) as unknown as AccountRpc;
    const ctx = this.#host.system(crypto.randomUUID());
    const plans = movePlans(this.#db);
    const tables = plans.length;
    let current: ImportState = { ...start, slices: (start.slices ?? 0) + 1 };
    try {
      current = await this.#pullPages(source, ctx, current, plans);
      if (current.table >= tables) {
        await this.#checkCounts(source, ctx, current);
        return;
      }
    } catch (error) {
      if (!this.#copyFaulted(error)) {
        return;
      }
      // The pages landed before the fault are in the saved state.
      current = this.#importing as ImportState;
    }
    // More to copy, or a fault to retry: soon, or after a pause when nothing moved.
    await this.#storage.setAlarm(
      Date.now() + (current.pages === start.pages ? 5000 : 0)
    );
  }

  /**
   * Pulls and lands the slice's pages, within `COPY_ROWS` and `COPY_BYTES` (in tests, its own count
   * of pages), or until every table is copied. The next page is asked for before the last is
   * inserted, for what the pages so far left.
   */
  async #pullPages(
    source: AccountRpc,
    ctx: InternalContext,
    from: ImportState,
    plans: readonly TablePlan[]
  ): Promise<ImportState> {
    const tables = plans.length;
    const knobs = copyKnobs(this.#env);
    const weight = (table: number) =>
      plans[table]?.name === "fts_docs" ? FTS_WEIGHT : 1;
    let asked = 0;
    let rows = 0;
    let bytes = 0;
    const ask = (table: number, after: ImportState["after"]) => {
      asked += 1;
      const page = source.moveExport(ctx, {
        after,
        maxBytes: Math.max(1, Math.floor((COPY_BYTES - bytes) / weight(table))),
        maxRows: Math.max(1, Math.min(knobs.pageRows, COPY_ROWS - rows)),
        table,
        to: from.to,
        ...(from.restore ? { former: true as const } : {}),
      });
      // oxlint-disable-next-line promise/prefer-await-to-then -- a page asked ahead is awaited later
      page.catch(() => null);
      return page;
    };
    const more = (table: number) =>
      table < tables &&
      (knobs.slicePages === null
        ? rows < COPY_ROWS && bytes < COPY_BYTES
        : asked < knobs.slicePages);
    let current = from;
    let pending =
      current.table < tables ? ask(current.table, current.after) : null;
    while (pending) {
      // oxlint-disable-next-line no-await-in-loop -- one page in flight while the last is inserted
      const page: MoveExportPage = await pending;
      this.#checkCopying();
      rows += page.rows.length;
      bytes += page.bytes * weight(current.table);
      const table = page.next === null ? current.table + 1 : current.table;
      pending = more(table) ? ask(table, page.next) : null;
      current = this.#landPage(current, page);
    }
    return current;
  }

  /** Once every table is copied: the source's row counts against the target's own. */
  async #checkCounts(
    source: AccountRpc,
    ctx: InternalContext,
    current: ImportState
  ): Promise<void> {
    const remote = await source.move(ctx, {
      step: "counts",
      to: current.to,
      ...(current.restore ? { former: true as const } : {}),
    });
    this.#checkCopying();
    this.#db.transaction(() => {
      // The ids the source handed out stay used: none is given again after the move.
      raiseSequences(this.#db, remote.sequences ?? {});
      const mismatch =
        compareCounts(remote.counts ?? {}, tableCounts(this.#db)) ??
        compareSequences(remote.sequences ?? {}, sequences(this.#db));
      this.#saveImport(copyChecked(current, mismatch));
    });
    if (this.#importing?.state === "copying") {
      // An undo's copy is checked; its restore finishes in the next run.
      await this.#storage.setAlarm(Date.now());
    }
  }

  /** Ends a slice whose copy stopped while it waited on the source: a discard overtook it. */
  #checkCopying(): void {
    if (this.#importing?.state !== "copying") {
      throw new Error("moveCopyEnded: the copy stopped while the slice waited");
    }
  }

  /**
   * A slice's fault, true when the next alarm retries the copy: not when the copy ended while the
   * slice waited (it writes nothing more), nor for a fault that fails the copy for good.
   */
  #copyFaulted(error: unknown): boolean {
    const current = this.#importing;
    if (current?.state !== "copying") {
      console.error(
        JSON.stringify({
          accountId: this.#host.nameAccountId(),
          generation: this.#host.generation(),
          outcome: "moveCopyOvertaken",
          state: current?.state ?? null,
        })
      );
      return false;
    }
    const failure = copyFailure(error);
    if (failure !== null) {
      this.#saveImport({ ...current, error: failure, state: "failed" });
      return false;
    }
    console.error(
      JSON.stringify({
        accountId: this.#host.nameAccountId(),
        error: error instanceof Error ? error.message.slice(0, 200) : null,
        outcome: "moveCopyFaulted",
        table: current.table,
      })
    );
    return true;
  }

  /**
   * Inserts one page and saves the position in one transaction. A page the target cannot take (a
   * constraint, a full store) fails the copy for good.
   */
  #landPage(before: ImportState, page: MoveExportPage): ImportState {
    try {
      return this.#db.transaction(() => {
        const next = importPage(this.#db, before, page);
        this.#saveImport(next);
        return next;
      });
    } catch (error) {
      throw error instanceof MoveCopyError
        ? error
        : new MoveCopyError(
            `insertFailed:${page.name}: ${error instanceof Error ? error.message.slice(0, 120) : ""}`
          );
    }
  }

  /**
   * Makes a copied target serve the Account, once the source has committed: the copy state goes,
   * the placement records the move, and the alarm runs the copied jobs.
   */
  async #activate(to: number): Promise<MoveState> {
    const importing = this.#importing;
    if (
      importing === null &&
      this.#host.hasSettings() &&
      this.#host.generation() === to
    ) {
      return { state: "active" };
    }
    if (importing?.state !== "copied" || importing.to !== to) {
      throw new StatusError(409, "moveNotCopied: the copy is not complete");
    }
    const restored = importing.restore;
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM meta WHERE key = ?", MOVE_META.import);
      putMeta(
        this.#db,
        MOVE_META.placement,
        JSON.stringify({
          at: Date.now(),
          from: restored?.dump?.key ?? importing.source,
          via: restored ? "restore" : "move",
        })
      );
      // The Directory's index of who this Account's Object shares reach is rebuilt from the store
      // as it now is (ADR 0031).
      enqueue(this.#db, "share reconcile", Date.now());
      // A restore changed the Epoch: its job posts every type's state to every hub from the alarm,
      // not within the Directory's job run that activates (`InternalContext.deferPosts`).
      if (restored) {
        enqueue(this.#db, "announce states", Date.now());
      }
    });
    this.#importing = null;
    this.#host.settingsKnown(true);
    await this.#host.armAlarm();
    return { state: "active" };
  }

  /** Empties a target whose move was given up; it stays refusing every call. */
  async #discard(to: number): Promise<MoveState> {
    if (this.#host.generation() !== to) {
      throw new StatusError(
        409,
        `moveWrongTarget: this is not generation ${to}`
      );
    }
    if (this.#importing === null && this.#host.hasSettings()) {
      throw new StatusError(
        409,
        "moveActive: an active Account is not discarded"
      );
    }
    // The mark first, then the tables: a crash part-way leaves a refusing object, and a repeat
    // empties the rest.
    const discarded = { state: "discarded" as const, to };
    await this.#storage.deleteAlarm();
    putMeta(this.#db, MOVE_META.import, JSON.stringify(discarded));
    this.#importing = discarded;
    emptyTables(this.#db);
    return { state: "discarded" };
  }
}

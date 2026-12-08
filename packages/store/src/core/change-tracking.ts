// The AccountStore's change tracking: state strings, positions, `changesSince` and the history
// prune.
import {
  CannotCalculateChanges,
  InvalidArguments,
  Panic,
  Result,
} from "@cubby/result";
import type { SqlValue } from "@cubby/sql";

import { MDN_RECORD_MS } from "../submission/mdn-policy";
import { checkPosition, collapse, pageChanges } from "./changes";
import type {
  ChangeMark,
  ChangePage,
  ChangePosition,
  ChangeRow,
} from "./changes";
import type { OwnStateType, StoreContext, Subscriber } from "./context";
import {
  CALENDARS_SCHEMA_VERSION,
  CHANGE_TYPES,
  OBJECT_SHARES_SCHEMA_VERSION,
  OWN_CHANGES_SCHEMA_VERSION,
  schemaVersion,
} from "./migrations";
import type { ChangeType } from "./migrations";
import { OWN_STATE_TABLES, hasOwnState, optionalMeta } from "./transaction";
import { readMeta, writeMeta } from "./tx";

export const DEFAULT_MAX_CHANGES = 1024;

const isChangeType = (type: string): type is ChangeType =>
  (CHANGE_TYPES as readonly string[]).includes(type);

const MAX_MAX_CHANGES = 4096;

/** The types whose state a StateChange pushes: every Change type, and the push-only EmailDelivery. */
const PUSH_TYPES = [...CHANGE_TYPES, "EmailDelivery"];

/** The two meta rows of a `ChangeMark`, as a statement's FROM clause. */
const MARK_ROWS =
  "FROM meta e, meta c WHERE e.key = 'epoch' AND c.key = 'change_counter'";

export const missingMeta = (key: string) =>
  new Panic({ message: `meta key ${key} missing; was the store migrated?` });

const requireMark = (mark: ChangeMark | undefined): ChangeMark => {
  if (!mark) {
    throw missingMeta("epoch or change_counter");
  }
  return { counter: Number(mark.counter), epoch: Number(mark.epoch) };
};

/**
 * Each push type's position from the columns `c0`, `c1`, … of a read in `PUSH_TYPES` order. Only
 * EmailDelivery may be missing: it is zero until the first inbound delivery.
 */
const pushPositions = (
  epoch: number,
  values: Record<string, SqlValue>
): Record<string, ChangePosition> =>
  Object.fromEntries(
    PUSH_TYPES.map((type, index) => {
      const value = values[`c${index}`];
      if (type !== "EmailDelivery" && (value === null || value === undefined)) {
        throw missingMeta(`state_${type}`);
      }
      return [type, { changeId: Number(value ?? 0), epoch, offset: null }];
    })
  );

/**
 * A state as every User sees it: only the Changes no one Subscriber was given count. It differs from
 * a Subscriber's state for Mailbox and Email alone (ADR 0015,
 * docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md; ADR 0024).
 */
export const EVERY_USER: unique symbol = Symbol("every User");

/** Whose view a state or /changes takes: a Subscriber's, or `EVERY_USER`. */
export type StateView = Subscriber | typeof EVERY_USER;

/** How `changes.subscriber` and the own state tables name a Subscriber: '' for the owner. */
export const scopeOf = (subscriber: Subscriber): string => subscriber ?? "";

/**
 * A Subscriber's own state of a type, the larger of the shared one and their own mark, and their
 * floor, the larger of the one a share change or a forget set and the last own Change of the type
 * the own cap cut (`own_change_floors`), as a select list and its FROM clause; one parameter, the
 * Subscriber.
 */
const OWN_STATE_SQL = Object.fromEntries(
  OWN_STATE_TABLES.map(([type, table]) => [
    type,
    {
      columns: `max((SELECT value FROM meta WHERE key = 'state_${type}'), coalesce(e.changeId, 0)) AS state,
      max(coalesce(e.floorChange, 0), coalesce(o.floor, 0)) AS floor`,
      from: ` FROM (SELECT 1) LEFT JOIN ${table} e ON e.subscriber = ? LEFT JOIN own_change_floors o ON o.subscriber = e.subscriber AND o.type = '${type}'`,
    },
  ])
) as Record<OwnStateType, { columns: string; from: string }>;

/** The shared state of a type as a select list; one parameter, the `state_<type>` key. */
const SHARED_STATE_SQL = {
  columns: "(SELECT value FROM meta WHERE key = ?) AS state, 0 AS floor",
  from: "",
};

/** The meta values `typeState` reads in its one statement beside the state. */
type PositionKey = "epoch" | "change_counter" | "oldest_change";

/** A meta value a statement read as `column`; a Panic naming `key` when it is missing. */
const requiredMeta = (
  row: Record<string, SqlValue>,
  column: string,
  key: string
): number => {
  const value = row[column] ?? null;
  if (value === null) {
    throw missingMeta(key);
  }
  return Number(value);
};

/**
 * The types `subscriber` has an own state of: Mailbox and Email for each; Calendar and
 * CalendarEvent for a User other than the Personal Account's owner, whose per-user values of them
 * are the shared rows, written with Changes every User sees; and AddressBook and ContactCard for
 * such a User too, moved by their own `isSubscribed` of a book and a sharee's floors. CalendarEventNotification for each: every User
 * dismisses a notification for themselves alone (JMAP Calendars 7).
 */
export const ownStateTypes = (subscriber: Subscriber): OwnStateType[] =>
  subscriber === null
    ? ["Mailbox", "Email", "CalendarEventNotification"]
    : [
        "Mailbox",
        "Email",
        "Calendar",
        "CalendarEvent",
        "AddressBook",
        "ContactCard",
        "CalendarEventNotification",
      ];

/** Whether `subscriber` has an own state of `type` (`ownStateTypes`). */
const ownStateOf = (type: ChangeType, subscriber: Subscriber): boolean =>
  (ownStateTypes(subscriber) as string[]).includes(type);

/**
 * The Change rows of `type` from a change id on that `view` takes in, as a SELECT of `changeId,
 * objectId, op` and its parameters, the change id bound twice where an own part needs it: every
 * User takes the `changes` rows, and a Subscriber with an own state of the type their own
 * `own_changes` rows too (ADR 0033).
 */
const changeRows = (
  type: ChangeType,
  view: StateView,
  from: number
): { sql: string; params: SqlValue[] } => {
  const shared = {
    params: [type, from] as SqlValue[],
    sql: "SELECT changeId, objectId, op FROM changes WHERE type = ? AND changeId >= ?",
  };
  if (!(hasOwnState(type) && view !== EVERY_USER && ownStateOf(type, view))) {
    return shared;
  }
  return {
    params: [...shared.params, scopeOf(view), type, from],
    sql: `${shared.sql} UNION ALL
      SELECT changeId, objectId, op FROM own_changes WHERE subscriber = ? AND type = ? AND changeId >= ?`,
  };
};

/**
 * Cuts a removal record table, Tombstones or a card's removal records, on the age limit and its own
 * row cap, whole change ids at a time, and raises its floor (ADR 0020).
 */
const pruneFloored = (
  ctx: StoreContext,
  table: "tombstones" | "card_removals" | "calendar_event_removals",
  floorKey:
    | "tombstone_floor"
    | "card_removal_floor"
    | "calendar_event_removal_floor",
  age: number
): void => {
  const [byCount] = ctx.db.exec<{ changeId: number }>(
    `SELECT changeId FROM ${table} ORDER BY changeId DESC LIMIT 1 OFFSET ?`,
    ctx.tombstoneMaxRows
  );
  const cutoff = Math.max(age, byCount?.changeId ?? 0);
  if (cutoff >= readMeta(ctx.db, floorKey)) {
    ctx.db.run(`DELETE FROM ${table} WHERE changeId <= ?`, cutoff);
    writeMeta(ctx.db, floorKey, cutoff + 1);
  }
};

/**
 * Cuts the own-state Changes on their own row cap and on `floor`, the shared history's cut and
 * the age limit's (ADR 0033): each Subscriber whose own Changes of a type go gets
 * the last of them as their floor of the type (`own_change_floors`), below which their states of it
 * are not answered. Other Subscribers' history, and the shared one, keep their length.
 */
const pruneOwnChanges = (ctx: StoreContext, floor: number): void => {
  const [byCount] = ctx.db.exec<{ changeId: number }>(
    "SELECT changeId FROM own_changes ORDER BY changeId DESC LIMIT 1 OFFSET ?",
    ctx.ownChangeMaxRows
  );
  const cutoff = Math.max(floor, byCount?.changeId ?? 0);
  ctx.db.run(
    `INSERT INTO own_change_floors (subscriber, type, floor)
       SELECT subscriber, type, max(changeId) FROM own_changes WHERE changeId <= ? GROUP BY subscriber, type
       ON CONFLICT (subscriber, type) DO UPDATE SET floor = max(floor, excluded.floor)`,
    cutoff
  );
  ctx.db.run("DELETE FROM own_changes WHERE changeId <= ?", cutoff);
};

export const pruneHistory = (
  ctx: StoreContext,
  now: number = ctx.now()
): number =>
  ctx.db.transaction(() => {
    ctx.db.run("DELETE FROM mdn_sent WHERE at < ?", now - MDN_RECORD_MS);
    ctx.db.run("DELETE FROM smtp_mdn_sent WHERE at < ?", now - MDN_RECORD_MS);
    const [byAge] = ctx.db.exec<{ id: number | null }>(
      "SELECT max(changeId) AS id FROM changes WHERE at < ?",
      now - ctx.historyMaxAgeMs
    );
    const age = byAge?.id ?? 0;
    const [byCount] = ctx.db.exec<{ changeId: number }>(
      "SELECT changeId FROM changes ORDER BY changeId DESC LIMIT 1 OFFSET ?",
      ctx.historyMaxRows
    );
    pruneFloored(ctx, "tombstones", "tombstone_floor", age);
    // A card's and an event's removal records keep the Tombstones' retention, each on its own row
    // cap (ADR 0025, ADR 0027).
    pruneFloored(ctx, "card_removals", "card_removal_floor", age);
    if (schemaVersion(ctx.db) >= OBJECT_SHARES_SCHEMA_VERSION) {
      ctx.db.run("DELETE FROM protected_emails WHERE until <= ?", now);
    }
    if (schemaVersion(ctx.db) >= CALENDARS_SCHEMA_VERSION) {
      pruneFloored(
        ctx,
        "calendar_event_removals",
        "calendar_event_removal_floor",
        age
      );
    }
    const cutoff = Math.max(age, byCount?.changeId ?? 0);
    const oldest = readMeta(ctx.db, "oldest_change");
    if (schemaVersion(ctx.db) >= OWN_CHANGES_SCHEMA_VERSION) {
      pruneOwnChanges(ctx, Math.max(age, cutoff, oldest - 1));
    }
    if (cutoff < oldest) {
      return oldest - 1;
    }
    ctx.db.run("DELETE FROM changes WHERE changeId <= ?", cutoff);
    writeMeta(ctx.db, "oldest_change", cutoff + 1);
    return cutoff;
  });

/** A Subscriber's own states of each of their types (`ownStateTypes`), in one statement. */
const ownStates = (
  ctx: StoreContext,
  view: Subscriber
): [OwnStateType, number][] => {
  const types = ownStateTypes(view);
  const tables = new Map<string, string>(OWN_STATE_TABLES);
  const [row] = ctx.db.exec<Record<string, SqlValue>>(
    `SELECT ${types
      .map(
        (type) => `max((SELECT value FROM meta WHERE key = 'state_${type}'),
           coalesce((SELECT changeId FROM ${tables.get(type)} WHERE subscriber = ?), 0)) AS ${type}`
      )
      .join(", ")}`,
    ...types.map(() => scopeOf(view))
  );
  return types.map((type) => [type, Number(row?.[type] ?? 0)]);
};

export const changePositions = (
  ctx: StoreContext,
  view: StateView = EVERY_USER
): Record<string, ChangePosition> => {
  // Scalar PK lookups avoid the IN-list's extra rows read and returned key names.
  // COALESCE inside each lookup distinguishes a stored NULL (zero) from a missing row.
  const [values] = ctx.db.exec<Record<string, SqlValue>>(
    `SELECT (SELECT COALESCE(value, 0) FROM meta WHERE key = 'epoch') AS epoch, ${PUSH_TYPES.map(
      (_, index) =>
        `(SELECT COALESCE(value, 0) FROM meta WHERE key = ?) AS c${index}`
    ).join(", ")}`,
    ...PUSH_TYPES.map((type) => `state_${type}`)
  );
  if (values?.epoch === null || values?.epoch === undefined) {
    throw missingMeta("epoch");
  }
  const epoch = Number(values.epoch);
  const positions = pushPositions(epoch, values);
  if (view !== EVERY_USER) {
    for (const [type, changeId] of ownStates(ctx, view)) {
      positions[type] = { changeId, epoch, offset: null };
    }
  }
  return positions;
};

export const changeMark = (ctx: StoreContext): ChangeMark => {
  const [mark] = ctx.db.exec<ChangeMark>(
    `SELECT e.value AS epoch, c.value AS counter ${MARK_ROWS}`
  );
  return requireMark(mark);
};

export const changePositionsSince = (
  ctx: StoreContext,
  since: ChangeMark
): {
  mark: ChangeMark;
  positions: Record<string, ChangePosition> | null;
} => {
  const [values] = ctx.db.exec<Record<string, SqlValue>>(
    `SELECT e.value AS epoch, c.value AS counter, ${PUSH_TYPES.map(
      (_, index) =>
        `CASE WHEN e.value IS NOT ? OR c.value IS NOT ? THEN (SELECT COALESCE(value, 0) FROM meta WHERE key = ?) END AS c${index}`
    ).join(", ")} ${MARK_ROWS}`,
    ...PUSH_TYPES.flatMap((type) => [
      since.epoch,
      since.counter,
      `state_${type}`,
    ])
  );
  const mark = requireMark(values as ChangeMark | undefined);
  const moved = mark.epoch !== since.epoch || mark.counter !== since.counter;
  return {
    mark,
    positions: moved && values ? pushPositions(mark.epoch, values) : null,
  };
};

/**
 * The high-water mark of `type` as `view` takes it (`changePosition`), and the Subscriber's floor:
 * for a Subscriber's Mailbox or Email view, the larger of `state_<type>` and their own mark, read
 * in one statement with the meta values `keys` names. Only an Email view has a floor
 * (`forgetSeen`); below it no state is answered.
 */
const typeStateOf = <K extends PositionKey>(
  ctx: StoreContext,
  type: ChangeType,
  view: StateView,
  keys: readonly K[]
): { state: number; floor: number; meta: Record<K, number> } => {
  const extra = keys
    .map((key) => `, (SELECT value FROM meta WHERE key = '${key}') AS ${key}`)
    .join("");
  const own =
    view !== EVERY_USER && hasOwnState(type) && ownStateOf(type, view);
  const sql = own ? OWN_STATE_SQL[type] : SHARED_STATE_SQL;
  const [row = {}] = ctx.db.exec<Record<string, SqlValue>>(
    `SELECT ${sql.columns}${extra}${sql.from}`,
    own ? scopeOf(view) : `state_${type}`
  );
  // An own state is 0 before any Change; the shared one is seeded by migration.
  const state = own
    ? Number(row.state ?? 0)
    : requiredMeta(row, "state", `state_${type}`);
  const meta = {} as Record<K, number>;
  for (const key of keys) {
    meta[key] = requiredMeta(row, key, key);
  }
  return { floor: Number(row.floor ?? 0), meta, state };
};

export const changePosition = (
  ctx: StoreContext,
  type: string,
  view: StateView = EVERY_USER
): Result<ChangePosition, InvalidArguments> => {
  if (!isChangeType(type)) {
    return Result.err(
      new InvalidArguments({ description: `unknown type ${type}` })
    );
  }
  const { state, meta } = typeStateOf(ctx, type, view, ["epoch"]);
  return Result.ok({ changeId: state, epoch: meta.epoch, offset: null });
};

export const movesSoFar = (ctx: StoreContext): number => ctx.moves;

export const stampsSoFar = (ctx: StoreContext): number => ctx.stamps;

export const mailboxesStampedSince = (
  ctx: StoreContext,
  since: number
): string[] => {
  const out: string[] = [];
  for (const [id, at] of ctx.stamped) {
    if (at > since) {
      out.push(String(id));
    }
  }
  return out;
};

export const ownStatesMovedSince = (
  ctx: StoreContext,
  since: number
): Map<Subscriber, OwnStateType[]> => {
  const out = new Map<Subscriber, OwnStateType[]>();
  for (const { subscriber, type, at } of ctx.moved.values()) {
    if (at > since) {
      out.set(subscriber, [...(out.get(subscriber) ?? []), type]);
    }
  }
  return out;
};

export const checkQueryFloor = (
  ctx: StoreContext,
  type: ChangeType,
  since: number
): Result<void, CannotCalculateChanges> => {
  const floor = optionalMeta(ctx.db, `query_floor_${type}`);
  return since < floor
    ? Result.err(
        new CannotCalculateChanges({
          description: "the query state is from before a sort change",
        })
      )
    : Result.ok();
};

// fallow-ignore-next-line complexity -- getChanges renamed; it answers positions instead of state strings
export const changesSince = (
  ctx: StoreContext,
  type: string,
  since: ChangePosition,
  maxChanges: number = DEFAULT_MAX_CHANGES,
  view: StateView = EVERY_USER
): Result<ChangePage, CannotCalculateChanges | InvalidArguments> => {
  if (!isChangeType(type)) {
    return Result.err(
      new InvalidArguments({ description: `unknown type ${type}` })
    );
  }
  if (!Number.isSafeInteger(maxChanges) || maxChanges < 1) {
    return Result.err(
      new InvalidArguments({
        description: "maxChanges must be a positive integer",
      })
    );
  }
  const limit = Math.min(maxChanges, MAX_MAX_CHANGES);
  const {
    state: typeState,
    floor,
    meta,
  } = typeStateOf(ctx, type, view, [
    "epoch",
    "change_counter",
    "oldest_change",
  ]);
  const { epoch } = meta;
  // A floor refuses every state before it, as pruned history does (`forgetSeen`).
  const checked = checkPosition(since, {
    counter: meta.change_counter,
    epoch,
    oldest: Math.max(meta.oldest_change, floor + 1),
    typeState,
  });
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  if (checked.value.upToDate) {
    return Result.ok({
      created: [],
      destroyed: [],
      hasMore: false,
      next: { changeId: typeState, epoch, offset: null },
      updated: [],
    });
  }
  if (since.offset !== null) {
    // A paging state must not claim more rows of its change id than exist.
    const at = changeRows(type, view, since.changeId);
    const [row] = ctx.db.exec<{ n: number }>(
      `SELECT count(*) AS n FROM (${at.sql}) WHERE changeId = ?`,
      ...at.params,
      since.changeId
    );
    if ((row?.n ?? 0) < since.offset) {
      return Result.err(
        new CannotCalculateChanges({
          description: "the paging state does not match the history",
        })
      );
    }
  }
  const after = changeRows(
    type,
    view,
    since.offset === null ? since.changeId + 1 : since.changeId
  );
  const rows = ctx.db.exec<ChangeRow>(
    `${after.sql} ORDER BY changeId, objectId LIMIT ? OFFSET ?`,
    ...after.params,
    limit + 1,
    since.offset ?? 0
  );
  const { page, next, hasMore } = pageChanges(rows, limit, since, typeState);
  return Result.ok({ hasMore, next, ...collapse(page) });
};

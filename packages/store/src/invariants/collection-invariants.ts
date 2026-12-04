// The guard invariants that collections of JSON objects share: Address books and their cards
// (ADR 0025), Calendars and their events (ADR 0027). Each rule is the same for both, on its own
// tables: totals that match a recount within the limits, removal records within their floor,
// monotonic ids, and a removal record behind every member leaving a collection.
import { violations as each } from "@cubby/sql";
import type { Db, SqlValue } from "@cubby/sql";

/** A `meta` value as a number, or null when the key is missing. */
const metaValue = (db: Db, key: string): number | null => {
  const [row] = db.exec<{ value: SqlValue }>(
    "SELECT value FROM meta WHERE key = ?",
    key
  );
  return row ? Number(row.value) : null;
};

/** Whether the store has reached a schema version. */
export const atVersion = (db: Db, version: number): boolean =>
  (metaValue(db, "schema_version") ?? 0) >= version;

/** One kind of collection and its members, as the shared rules read them. */
export interface CollectionSpec {
  /** The prefix of each message, such as "contacts". */
  label: string;
  /** What a collection and a member are called in a message. */
  collection: string;
  member: string;
  collectionTable: string;
  memberTable: string;
  /** Rows of (collection, member), one per membership. */
  membershipsSql: string;
  removalsTable: string;
  /** The removal records' columns naming the collection and the member. */
  removalColumns: [collection: string, member: string];
  floorKey: string;
  /** The `meta` keys of the members' count and JSON octets, and their limits. */
  totals: {
    countKey: string;
    bytesKey: string;
    maxCount: number;
    maxBytes: number;
    maxOne: number;
  };
}

/** The totals the limits read equal a recount, within the limits. */
export const totalsOf = (db: Db, spec: CollectionSpec): string[] => {
  const { countKey, bytesKey, maxCount, maxBytes, maxOne } = spec.totals;
  return each<{
    n: number;
    bytes: number;
    largest: number;
    count: number;
    total: number;
  }>(
    db,
    `SELECT n, bytes, largest, count, total FROM (
       SELECT count(*) AS n, coalesce(sum(size), 0) AS bytes, coalesce(max(size), 0) AS largest,
         (SELECT value FROM meta WHERE key = ?) AS count,
         (SELECT value FROM meta WHERE key = ?) AS total
       FROM ${spec.memberTable})
     WHERE n <> count OR bytes <> total OR n > ? OR bytes > ? OR largest > ?`,
    (r) =>
      `${spec.label}: ${countKey} ${r.count} and ${bytesKey} ${r.total}, but ${r.n} of ${r.bytes} octets, largest ${r.largest}, against the limits`,
    countKey,
    bytesKey,
    maxCount,
    maxBytes,
    maxOne
  );
};

/**
 * A removal record never claims an uncommitted change id nor one below its floor, which never
 * passes the next change id.
 */
export const removalsOf = (db: Db, spec: CollectionSpec): string[] => {
  const counter = metaValue(db, "change_counter") ?? 0;
  const floor = metaValue(db, spec.floorKey) ?? 1;
  const [collection, member] = spec.removalColumns;
  const out = each<{ c: number; m: number; changeId: number }>(
    db,
    `SELECT ${collection} AS c, ${member} AS m, changeId FROM ${spec.removalsTable}
     WHERE changeId > ? OR changeId < ?`,
    (r) => `${spec.label}: removal ${r.c}/${r.m} has change id ${r.changeId}`,
    counter,
    Math.max(floor, 1)
  );
  if (floor > counter + 1) {
    out.push(
      `${spec.label}: ${spec.floorKey} ${floor} is above the counter ${counter}`
    );
  }
  return out;
};

interface Snapshot {
  counter: number;
  collections: Set<number>;
  maxCollectionId: number;
  members: Set<number>;
  maxMemberId: number;
  /** Each membership, by `collection:member`. */
  memberships: Set<string>;
  removalFloor: number;
  /** Each removal record, by `collection:member:changeId`. */
  removals: Set<string>;
}

const ids = (db: Db, sql: string): Set<number> =>
  new Set(db.exec<{ id: number }>(sql).map((r) => r.id));

const EMPTY: Snapshot = {
  collections: new Set(),
  counter: 0,
  maxCollectionId: 0,
  maxMemberId: 0,
  members: new Set(),
  memberships: new Set(),
  removalFloor: 1,
  removals: new Set(),
};

const snapshotOf = (
  db: Db,
  spec: CollectionSpec,
  previous: Snapshot | null
): Snapshot => {
  const collections = ids(db, `SELECT id FROM ${spec.collectionTable}`);
  const members = ids(db, `SELECT id FROM ${spec.memberTable}`);
  const [collection, member] = spec.removalColumns;
  return {
    collections,
    counter: metaValue(db, "change_counter") ?? 0,
    maxCollectionId: Math.max(previous?.maxCollectionId ?? 0, ...collections),
    maxMemberId: Math.max(previous?.maxMemberId ?? 0, ...members),
    members,
    memberships: new Set(
      db
        .exec<{ c: number; m: number }>(spec.membershipsSql)
        .map((r) => `${r.c}:${r.m}`)
    ),
    removalFloor: metaValue(db, spec.floorKey) ?? 1,
    removals: new Set(
      db
        .exec<{ c: number; m: number; changeId: number }>(
          `SELECT ${collection} AS c, ${member} AS m, changeId FROM ${spec.removalsTable}`
        )
        .map((r) => `${r.c}:${r.m}:${r.changeId}`)
    ),
  };
};

/** Ids a new object took that are not above every id seen before. */
const reused = (
  label: string,
  next: Set<number>,
  prev: Set<number>,
  max: number,
  what: string
): string[] =>
  [...next]
    .filter((id) => !prev.has(id) && id <= max)
    .map((id) => `${label}: ${what} id ${id} was reused or went back`);

/** The rules between two consecutive snapshots. */
const stepOf = (
  spec: CollectionSpec,
  prev: Snapshot,
  next: Snapshot
): string[] => {
  const { label } = spec;
  const out = [
    ...reused(
      label,
      next.collections,
      prev.collections,
      prev.maxCollectionId,
      spec.collection
    ),
    ...reused(label, next.members, prev.members, prev.maxMemberId, spec.member),
  ];
  // Every member that left a collection has a removal record at this change id.
  for (const key of prev.memberships) {
    if (!(
      next.memberships.has(key) || next.removals.has(`${key}:${next.counter}`)
    )) {
      out.push(`${label}: ${spec.member} ${key} left with no removal record`);
    }
  }
  // The floor never goes back, and a record at or above it stays.
  if (next.removalFloor < prev.removalFloor) {
    out.push(
      `${label}: ${spec.floorKey} went back from ${prev.removalFloor} to ${next.removalFloor}`
    );
  }
  for (const key of prev.removals) {
    const changeId = Number(key.split(":")[2]);
    if (changeId >= next.removalFloor && !next.removals.has(key)) {
      out.push(
        `${label}: removal ${key} went, above the floor ${next.removalFloor}`
      );
    }
  }
  return out;
};

/** Follows one kind of collection from one committed transaction to the next. */
export class CollectionTracker {
  private previous: Snapshot;
  private readonly spec: CollectionSpec;
  private readonly version: number;

  /** `version`: the schema version that made the tables; before it every snapshot is empty. */
  constructor(db: Db, spec: CollectionSpec, version: number) {
    this.spec = spec;
    this.version = version;
    this.previous = this.take(db, null);
  }

  private take(db: Db, previous: Snapshot | null): Snapshot {
    return atVersion(db, this.version)
      ? snapshotOf(db, this.spec, previous)
      : EMPTY;
  }

  /** Call once after each transaction, with the store's current Db. */
  check(db: Db): string[] {
    const prev = this.previous;
    const next = this.take(db, prev);
    this.previous = next;
    return stepOf(this.spec, prev, next);
  }
}

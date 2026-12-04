// Moving an Account to a new Durable Object (ADR 0013, docs/adr/0013-durable-object-placement.md):
// the table copy between the held source and its target. The target pulls the source's tables a
// page at a time in keyset order, inserts each page and saves its position in one transaction, and
// checks every page against the source's digest by reading it back; at the end it compares the row
// counts of every table. The plan of tables is the backup's (`../backup/cby1.ts`): every
// application table, without the FTS index internals, which the target rebuilds from `fts_docs` as
// it goes.
import { createHash } from "node:crypto";

import { MAX_PARAMS } from "@cubby/store";
import type { Db } from "@cubby/store";

import { planDigest, rowsWithin, tablePlans } from "../backup/cby1";
import type { TablePlan } from "../backup/cby1";
import type {
  MoveExportPage,
  MoveExportRequest,
  MoveState,
} from "../contracts";
import { CONTACT_DOMAINS_FINGERPRINT } from "./persistence";
import type { RestoreBuild } from "./restore";

type SqlValue = string | number | null;

/** `meta` keys a move never copies: its own state, the source's placement and its wake counter. */
export const MOVE_META = {
  /** On the source: the generation a move holds it for. */
  hold: "do_move_hold",
  /** On the source: when the hold was taken, so it can lapse (`HOLD_LIMIT_MS`). */
  holdAt: "do_move_hold_at",
  /** On the target: its copy (`ImportState`). */
  import: "do_move_import",
  /** On the source after the commit: the generation now serving the Account. */
  movedTo: "do_moved_to",
  /** Where the object was first used from, or the move that made it. */
  placement: "do_placement",
} as const;

const UNCOPIED_META = [
  ...Object.values(MOVE_META),
  "migration_wakes",
  // A job run's start mark and an Import's runner lease are this object's (ADR 0050, ADR 0051).
  "do_job_running",
  "do_import_lease",
];
const UNCOPIED_LIST = UNCOPIED_META.map((key) => `'${key}'`).join(", ");

/** Rows per page and bytes of row values per page: well within an RPC message's 32 MiB. */
const PAGE_ROWS = 5000;
const PAGE_BYTES = 8 * 1024 * 1024;
/** The most rows of a table sent whole (`WHOLE_TABLES`), still well within an RPC message. */
const WHOLE_ROWS = 50_000;

/**
 * Tables sent whole in one page. `meta`, so the target swaps it in one transaction: a wake between
 * two of its pages would find a store without its schema version. `mailboxes`, whose `parentId`
 * references a Mailbox that may have a higher id (a folder moved under a newer one): the page's
 * transaction defers the check to its commit, when every parent is there. Both are small.
 */
const WHOLE_TABLES: ReadonlySet<string> = new Set(["meta", "mailboxes"]);

/** Synchronous, so the target can check a page inside the transaction that inserts it. */
const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

/**
 * The tables a move copies, in name order with `meta` last: until `meta` arrives, the target keeps
 * the schema version and counters its own migrations wrote, so a wake in the middle of the copy
 * finds a store at the latest version.
 */
export const movePlans = (db: Db): TablePlan[] => {
  // The DQS answers are a one-hour cache that a delivery may fill outside the operation queue,
  // even while the hold lasts; the target fills its own.
  const plans = tablePlans(
    db,
    (name) =>
      name !== "fts" &&
      name !== "do_dqs_cache" &&
      !(name.startsWith("fts_") && name !== "fts_docs")
  );
  return [
    ...plans.filter((plan) => plan.name !== "meta"),
    ...plans.filter((plan) => plan.name === "meta"),
  ];
};

export const movePlanDigest = (db: Db): Promise<string> =>
  planDigest(movePlans(db));

/** A rowid table's keyset is its rowid, sent as the first value of each row unless a column is it. */
const rowidAlias = (db: Db, plan: TablePlan): string | null => {
  if (plan.keys[0] !== "rowid") {
    return null;
  }
  const pk = db
    .exec<{ name: string; pk: number; type: string }>(
      `PRAGMA table_info(${plan.quoted})`
    )
    .filter((column) => column.pk > 0);
  const [only] = pk;
  return pk.length === 1 && only && only.type.toUpperCase() === "INTEGER"
    ? only.name
    : null;
};

/** The columns a page carries per row, in order, and its keyset columns among them. */
const shape = (
  db: Db,
  plan: TablePlan
): { select: string[]; keys: number[] } => {
  const columns = plan.columns.map(
    (column) => `"${column.replaceAll('"', '""')}"`
  );
  if (plan.keys[0] === "rowid") {
    const alias = rowidAlias(db, plan);
    if (alias !== null) {
      return { keys: [plan.columns.indexOf(alias)], select: columns };
    }
    return { keys: [0], select: ["rowid", ...columns] };
  }
  return {
    keys: plan.keys.map((key) =>
      plan.columns.indexOf(key.slice(1, -1).replaceAll('""', '"'))
    ),
    select: columns,
  };
};

const metaFilter = (plan: TablePlan): string =>
  plan.name === "meta" ? `key NOT IN (${UNCOPIED_LIST})` : "";

/** Rows of one table after `after`, in keyset order, up to the page bounds. */
const readRows = (
  db: Db,
  plan: TablePlan,
  after: SqlValue[] | null,
  limit: { rows: number; through?: SqlValue[] }
): SqlValue[][] => {
  const { select } = shape(db, plan);
  const keyList = plan.keys.join(", ");
  const marks = plan.keys.map(() => "?").join(", ");
  const conditions = [
    ...(after === null ? [] : [`(${keyList}) > (${marks})`]),
    ...(limit.through === undefined ? [] : [`(${keyList}) <= (${marks})`]),
    ...(metaFilter(plan) === "" ? [] : [metaFilter(plan)]),
  ];
  return db
    .exec<Record<string, SqlValue>>(
      `SELECT ${select.map((column, index) => `${column} AS "c${index}"`).join(", ")}
       FROM ${plan.quoted}
       ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""}
       ORDER BY ${keyList} LIMIT ${limit.rows}`,
      ...(after ?? []),
      ...(limit.through ?? [])
    )
    .map((row) => select.map((_column, index) => row[`c${index}`] ?? null));
};

/** The rows of `plan` after `after`, as `readRows` selects them. */
const whereOf = (
  plan: TablePlan,
  after: SqlValue[] | null
): { sql: string; params: SqlValue[] } => {
  const conditions = [
    ...(after === null
      ? []
      : [
          `(${plan.keys.join(", ")}) > (${plan.keys.map(() => "?").join(", ")})`,
        ]),
    ...(metaFilter(plan) === "" ? [] : [metaFilter(plan)]),
  ];
  return {
    params: after ?? [],
    sql: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
  };
};

const keyOf = (db: Db, plan: TablePlan, row: SqlValue[]): SqlValue[] =>
  shape(db, plan).keys.map((index) => row[index] ?? null);

/** The source's page: whole rows until either bound, at least one row. */
export const exportPage = async (
  db: Db,
  request: MoveExportRequest
): Promise<MoveExportPage> => {
  const plans = movePlans(db);
  const plan = plans[request.table];
  const plan_ = await planDigest(plans);
  if (!plan) {
    return {
      bytes: 0,
      digest: sha256("[]"),
      name: "",
      next: null,
      plan: plan_,
      rows: [],
      table: request.table,
    };
  }
  const whole = WHOLE_TABLES.has(plan.name);
  // Sized by the rows' stored bytes before any row is read (ADR 0050): rows of some 768 KiB of
  // text are never read thousands at a time to keep a few.
  const fit = rowsWithin(
    db,
    plan,
    whereOf(plan, request.after),
    whole ? WHOLE_ROWS : Math.max(1, Math.min(request.maxRows, PAGE_ROWS)),
    whole ? Number.POSITIVE_INFINITY : Math.min(request.maxBytes, PAGE_BYTES)
  );
  if (whole && fit.more) {
    throw new Error(`${plan.name} does not fit one page`);
  }
  const rows = readRows(db, plan, request.after, { rows: fit.rows });
  const last = rows.at(-1);
  return {
    bytes: fit.bytes,
    digest: sha256(JSON.stringify(rows)),
    name: plan.name,
    next: last && fit.more ? keyOf(db, plan, last) : null,
    plan: plan_,
    rows,
    table: request.table,
  };
};

/** Rows per table, as both sides count them. */
export const tableCounts = (db: Db): Record<string, number> =>
  Object.fromEntries(
    movePlans(db).map((plan) => [
      plan.name,
      db.exec<{ n: number }>(
        `SELECT count(*) AS n FROM ${plan.quoted}${metaFilter(plan) === "" ? "" : ` WHERE ${metaFilter(plan)}`}`
      )[0]?.n ?? 0,
    ])
  );

/** The target's copy, saved in `meta` with every page it commits. */
export interface ImportState {
  source: string;
  /** Set on a restore's target (`./restore.ts`). */
  restore?: RestoreBuild;
  to: number;
  plan: string;
  state: "copying" | "copied" | "failed";
  table: number;
  after: SqlValue[] | null;
  rows: number;
  bytes: number;
  pages: number;
  /** Alarm runs that copied pages. */
  slices?: number;
  startedAt: number;
  error?: string;
}

export const progressOf = (
  state: ImportState,
  tables: number
): NonNullable<MoveState["progress"]> => ({
  bytes: state.bytes,
  pages: state.pages,
  rows: state.rows,
  slices: state.slices ?? 0,
  tables,
  tablesDone: Math.min(state.table, tables),
  ...(state.restore
    ? {
        stage: state.restore.stage,
        ...(state.restore.report ? { report: state.restore.report } : {}),
      }
    : {}),
});

/** The FTS index columns, rebuilt from each `fts_docs` page as it lands. */
export const FTS_COLUMNS = `subject, "from", "to", cc, bcc, body, attachments`;

/** A page that does not match the source: the copy fails and the move is given up. */
export class MoveCopyError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`move copy failed: ${reason}`);
    this.name = "MoveCopyError";
    this.reason = reason;
  }
}

/**
 * Inserts one page and checks it: the rows read back from the target must have the source's digest.
 * The caller runs it inside the transaction that also saves the position, so a page lands whole or
 * not at all; a failed check throws, which rolls the page back.
 */
export const importPage = (
  db: Db,
  state: ImportState,
  page: MoveExportPage
): ImportState => {
  const plans = movePlans(db);
  const plan = plans[state.table];
  if (page.plan !== state.plan) {
    throw new MoveCopyError("planMismatch");
  }
  if (!plan || page.table !== state.table || page.name !== plan.name) {
    throw new MoveCopyError("pageMismatch");
  }
  const { select } = shape(db, plan);
  const row = `(${select.map(() => "?").join(", ")})`;
  const perStatement = Math.max(1, Math.floor(MAX_PARAMS / select.length));
  if (plan.name === "meta" && state.after === null) {
    db.run(`DELETE FROM meta WHERE key NOT IN (${UNCOPIED_LIST})`);
  }
  // Foreign keys are checked at the page's commit, not after each statement: a Mailbox may come
  // before its parent (`WHOLE_TABLES`). The pragma lasts until the transaction ends.
  db.run("PRAGMA defer_foreign_keys = ON");
  for (let start = 0; start < page.rows.length; start += perStatement) {
    const batch = page.rows.slice(start, start + perStatement);
    db.run(
      `INSERT INTO ${plan.quoted} (${select.join(", ")}) VALUES ${batch.map(() => row).join(", ")}`,
      ...batch.flat()
    );
  }
  const [first] = page.rows;
  const last = page.rows.at(-1);
  if (first && last) {
    const through = keyOf(db, plan, last);
    if (plan.name === "fts_docs") {
      db.run(
        `INSERT INTO fts (rowid, ${FTS_COLUMNS}) SELECT rowid, ${FTS_COLUMNS} FROM fts_docs
         WHERE rowid >= ? AND rowid <= ?`,
        keyOf(db, plan, first)[0] ?? null,
        through[0] ?? null
      );
    }
    const back = readRows(db, plan, state.after, {
      rows: page.rows.length + 1,
      through,
    });
    if (sha256(JSON.stringify(back)) !== page.digest) {
      throw new MoveCopyError(`digestMismatch:${plan.name}`);
    }
  }
  return {
    ...state,
    after: page.next,
    bytes: state.bytes + page.bytes,
    pages: state.pages + 1,
    rows: state.rows + page.rows.length,
    table: page.next === null ? state.table + 1 : state.table,
  };
};

/** Compares the source's counts with the target's own; a mismatch names the first table. */
export const compareCounts = (
  source: Record<string, number>,
  target: Record<string, number>
): string | null => {
  for (const name of new Set([
    ...Object.keys(source),
    ...Object.keys(target),
  ])) {
    if (source[name] !== target[name]) {
      return `countMismatch:${name}`;
    }
  }
  return null;
};

/**
 * The AUTOINCREMENT high-water marks (`sqlite_sequence`): the ids of Mailboxes, Identities, Sieve
 * scripts, Submissions and jobs a store has handed out. The target's own end at the largest id it
 * received, which is lower when the newest was destroyed; JMAP ids are never reused, so the
 * target takes the source's.
 */
export const sequences = (db: Db): Record<string, number> =>
  Object.fromEntries(
    db
      .exec<{ name: string; seq: number }>(
        "SELECT name, seq FROM sqlite_sequence"
      )
      .map((row) => [row.name, row.seq])
  );

/** Raises the target's high-water marks to the source's; never lowers one. */
export const raiseSequences = (
  db: Db,
  source: Record<string, number>
): void => {
  for (const [name, seq] of Object.entries(source)) {
    if (
      db.run(
        "UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = ?",
        seq,
        name
      ).changes === 0
    ) {
      db.run(
        "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)",
        name,
        seq
      );
    }
  }
};

/** Compares the source's high-water marks with the target's; a mismatch names the table. */
export const compareSequences = (
  source: Record<string, number>,
  target: Record<string, number>
): string | null => {
  for (const [name, seq] of Object.entries(source)) {
    if ((target[name] ?? 0) < seq) {
      return `sequenceMismatch:${name}`;
    }
  }
  return null;
};

/** `meta` keys an emptied store keeps: its schema versions, the Account id, and the move state. */
const KEPT_META = [
  "schema_version",
  "do_schema_version",
  CONTACT_DOMAINS_FINGERPRINT,
  "account_id",
  ...Object.values(MOVE_META),
];

/**
 * Empties every table, one transaction per table so no transaction holds a whole large store,
 * `meta` last and down to `KEPT_META`. The caller writes the move state that tells a wake what the
 * object is before it calls this, so a crash part-way leaves that state and the call can run again.
 */
export const emptyTables = (db: Db): void => {
  const tables = db.exec<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'meta' AND name <> 'fts' AND NOT (name LIKE 'fts_%' AND name <> 'fts_docs') ORDER BY name"
  );
  for (const { name } of tables) {
    db.transaction(() => {
      db.run(`DELETE FROM "${name.replaceAll('"', '""')}"`);
      if (name === "fts_docs") {
        db.run("INSERT INTO fts (fts) VALUES ('delete-all')");
      }
    });
  }
  db.run(
    `DELETE FROM meta WHERE key NOT IN (${KEPT_META.map((key) => `'${key}'`).join(", ")})`
  );
};

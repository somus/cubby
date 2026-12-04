import type { Db, SqlValue } from "@cubby/store";

export const RECONCILE_NOW = Date.parse("2026-10-13T12:00:00Z");
export const RECONCILE_ACCOUNT = "reconcile-seeks";
export const rootHash = (i: number) => String(i).padStart(64, "0");

export interface QueryTrace {
  query: string;
  returnedRows: number;
  rowsRead: number;
}

/** A real workerd Db whose materialised reads can be asserted without using wall time. */
export const observeDb = (
  db: Db,
  sql: DurableObjectStorage["sql"]
): { db: Db; trace: QueryTrace[] } => {
  const trace: QueryTrace[] = [];
  return {
    db: {
      ...db,
      exec: <T>(query: string, ...params: SqlValue[]): T[] => {
        const cursor = sql.exec(query, ...params);
        const rows = cursor.toArray();
        trace.push({
          query,
          returnedRows: rows.length,
          rowsRead: cursor.rowsRead,
        });
        return rows as T[];
      },
    },
    trace,
  };
};

/** Unique fixed-width roots spread evenly across all four ownership paths. */
export const seedReconcileRoots = (
  db: Db,
  from: number,
  count: number
): void => {
  const upto = from + count - 1;
  const range =
    "WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i + 1 FROM n WHERE i < ?)";
  db.transaction(() => {
    for (const [remainder, table] of [
      [0, "blobs"],
      [1, "submission_blobs"],
      [2, "sieve_blobs"],
    ] as const) {
      db.run(
        `${range} INSERT INTO ${table} (hash, size, refcount, deleteAfter)
         SELECT printf('%064d', i), 1, 1, NULL FROM n WHERE i % 4 = ?`,
        from,
        upto,
        remainder
      );
    }
    db.run(
      `${range} INSERT INTO do_blob_holds (jobId, hash, size)
       SELECT i + 1, printf('%064d', i), 1 FROM n WHERE i % 4 = 3`,
      from,
      upto
    );
  });
};

export const seedReconcileSubprefixes = (
  db: Db,
  uploads: number,
  shares: number
): void => {
  const seed = (count: number, statement: string) => {
    if (count > 0) {
      db.run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         ${statement}`,
        count - 1,
        RECONCILE_NOW - 86_400_000,
        RECONCILE_NOW + 86_400_000
      );
    }
  };
  seed(
    uploads,
    `INSERT INTO uploads (blobId, size, sha256, createdAt, expiresAt)
     SELECT 'u' || printf('%08d', i), 1, 'x', ?, ? FROM n`
  );
  seed(
    shares,
    `INSERT INTO shares
       (id, blobHash, token, name, type, size, createdAt, expiresAt, createdChange, updatedChange)
     SELECT 's' || i, printf('%064d', 0), printf('%08d', i), 'x', 'text/plain', 1,
       ?, ?, 0, 0 FROM n`
  );
};

/** One deterministic R2 listing page; useful for measuring an isolated reconcile slice. */
export const listingBucket = (
  suffixes: readonly string[],
  truncated: boolean
): R2Bucket =>
  ({
    list: (options: R2ListOptions) =>
      Promise.resolve({
        delimitedPrefixes: [],
        objects: suffixes.map((suffix) => ({
          key: `${options.prefix ?? ""}${suffix}`,
          uploaded: new Date(RECONCILE_NOW - 86_400_000),
        })),
        truncated,
        ...(truncated
          ? { cursor: `cursor-${suffixes.at(-1) ?? "empty"}` }
          : {}),
      }),
  }) as unknown as R2Bucket;

export const traceTotals = (trace: readonly QueryTrace[]) => ({
  returnedRows: trace.reduce((sum, entry) => sum + entry.returnedRows, 0),
  rowsRead: trace.reduce((sum, entry) => sum + entry.rowsRead, 0),
  statements: trace.length,
});

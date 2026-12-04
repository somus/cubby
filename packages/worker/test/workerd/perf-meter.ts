// Counts the work a flow does inside workerd, never its time: SQL statements and the rows they read,
// wrote and returned, R2 operations and bytes, and MIME header bytes scanned.
import { runInDurableObject } from "cloudflare:test";

import { meterHeaders } from "../../../mime/src/headers";
import type { HeaderMeter } from "../../../mime/src/headers";

/** One flow's work. */
export interface Work {
  /** Bytes the MIME header reader scanned (the meter in packages/mime/src/headers.ts). */
  headerBytesScanned: number;
  /** The most rows one statement handed over at once; a stepped cursor hands over one at a time. */
  largestRowSet: number;
  /** Sizes of the objects R2 returned or stored. */
  r2Bytes: number;
  r2Ops: number;
  /** String lengths and blob bytes of the returned rows: what SQL materialised into the isolate. */
  returnedBytes: number;
  returnedRows: number;
  rowsRead: number;
  rowsWritten: number;
  statements: number;
}

interface Tally {
  cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[];
  largestRowSet: number;
  returnedRows: number;
  returnedBytes: number;
  r2Ops: number;
  r2Bytes: number;
}

/** One metered Durable Object. Counts only while a measurement runs, so setup work stays out. */
export interface Probe {
  stub: DurableObjectStub;
  tally: Tally | null;
}

const valueBytes = (value: unknown): number => {
  if (typeof value === "string") {
    return value.length;
  }
  return value instanceof ArrayBuffer ? value.byteLength : 0;
};

const countRows = (tally: Tally, rows: readonly object[]): void => {
  tally.returnedRows += rows.length;
  tally.largestRowSet = Math.max(tally.largestRowSet, rows.length);
  for (const row of rows) {
    for (const value of Object.values(row)) {
      tally.returnedBytes += valueBytes(value);
    }
  }
};

/** The cursor as the store sees it, counting each row it hands out however it is read. */
const countedCursor = (
  cursor: SqlStorageCursor<Record<string, SqlStorageValue>>,
  tally: Tally
) => {
  tally.cursors.push(cursor);
  const proxy: SqlStorageCursor<Record<string, SqlStorageValue>> = new Proxy(
    cursor,
    {
      get(target, key) {
        switch (key) {
          case "toArray": {
            return () => {
              const rows = target.toArray();
              countRows(tally, rows);
              return rows;
            };
          }
          case "one": {
            return () => {
              const row = target.one();
              countRows(tally, [row]);
              return row;
            };
          }
          case "next": {
            return () => {
              const step = target.next();
              if (step.done !== true) {
                countRows(tally, [step.value]);
              }
              return step;
            };
          }
          case "raw": {
            return function* raw() {
              for (const row of target.raw()) {
                countRows(tally, [row]);
                yield row;
              }
            };
          }
          case Symbol.iterator: {
            return () => proxy;
          }
          default: {
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          }
        }
      },
    }
  );
  return proxy;
};

/**
 * Routes every statement of the object's storage through a new probe. An object left idle is
 * evicted and made again with storage no probe has seen (2026-11-04: the live Directory, idle
 * through the bench's replay of a few seconds on another object). Metering it again adds a probe
 * over any earlier one, which counts nothing while its own tally is unset.
 */
export const meterObject = (stub: DurableObjectStub): Promise<Probe> =>
  runInDurableObject(stub, (_object, state) => {
    const probe: Probe = { stub, tally: null };
    const { sql } = state.storage;
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (query: string, ...params: SqlStorageValue[]) => {
        const cursor = exec(query, ...params);
        return probe.tally ? countedCursor(cursor, probe.tally) : cursor;
      },
    });
    return probe;
  });

const bodyBytes = (value: unknown): number => {
  if (typeof value === "string") {
    return new TextEncoder().encode(value).byteLength;
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return value.byteLength;
  }
  return 0;
};

/** The bytes a get hands over: a ranged get its range, cut at the object's end, else the object. */
const gotBytes = (
  options: R2GetOptions | undefined,
  result: unknown
): number => {
  const size = (result as R2Object | null)?.size ?? 0;
  const range = options?.range as
    | { offset?: number; length?: number }
    | undefined;
  return range?.length === undefined
    ? size
    : Math.max(0, Math.min(range.length, size - (range.offset ?? 0)));
};

/**
 * `target` with each method's call handed to `count` once it settles, with its arguments and result,
 * which `count` may replace.
 */
const counted = <T extends object>(
  target: T,
  count: (key: string | symbol, args: unknown[], result: unknown) => unknown
): T =>
  new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key, object);
      if (typeof value !== "function") {
        return value;
      }
      return async (...args: unknown[]) =>
        count(key, args, await value.apply(object, args));
    },
  });

/**
 * The bucket with each call counted as one R2 operation, and the sizes of objects read or written.
 * A multipart upload's calls count too: each part by its bytes, the completion by the object's.
 */
export const meterBucket = (bucket: R2Bucket, probe: Probe): R2Bucket => {
  const spend = (bytes: number): void => {
    if (probe.tally) {
      probe.tally.r2Ops += 1;
      probe.tally.r2Bytes += bytes;
    }
  };
  const meterUpload = (upload: R2MultipartUpload): R2MultipartUpload =>
    counted(upload, (key, args, result) => {
      if (key === "uploadPart") {
        spend(bodyBytes(args[1]));
      } else {
        spend(key === "complete" ? (result as R2Object).size : 0);
      }
      return result;
    });
  const metered = counted(bucket, (key, args, result) => {
    if (key === "get") {
      spend(gotBytes(args[1] as R2GetOptions | undefined, result));
    } else if (key === "put") {
      // A streamed body's size is known only from the object it stored.
      spend(bodyBytes(args[1]) || ((result as R2Object | null)?.size ?? 0));
    } else {
      spend(0);
    }
    return key === "createMultipartUpload"
      ? meterUpload(result as R2MultipartUpload)
      : result;
  });
  // Resuming an upload is synchronous and calls R2 for nothing; its parts and completion count.
  return new Proxy(metered, {
    get: (target, key) =>
      key === "resumeMultipartUpload"
        ? (upload: string, uploadId: string) =>
            meterUpload(bucket.resumeMultipartUpload(upload, uploadId))
        : Reflect.get(target, key, target),
  });
};

const newTally = (): Tally => ({
  cursors: [],
  largestRowSet: 0,
  r2Bytes: 0,
  r2Ops: 0,
  returnedBytes: 0,
  returnedRows: 0,
});

/**
 * The SQL and R2 work of a flow run inside the object, such as one of its alarm runs. R2 bytes are
 * left out: the benches that use it move gzipped dumps of rows with random ids and the time, whose
 * sizes differ from run to run.
 */
export type InsideWork = Pick<
  Work,
  "r2Ops" | "rowsRead" | "rowsWritten" | "statements"
>;

/** Per count, the sum or the largest of several runs' work: a whole job, or its dearest run. */
export const combineWork = (
  runs: InsideWork[],
  combine: (a: number, b: number) => number
): InsideWork => {
  const all: InsideWork = {
    r2Ops: 0,
    rowsRead: 0,
    rowsWritten: 0,
    statements: 0,
  };
  for (const run of runs) {
    all.r2Ops = combine(all.r2Ops, run.r2Ops);
    all.rowsRead = combine(all.rowsRead, run.rowsRead);
    all.rowsWritten = combine(all.rowsWritten, run.rowsWritten);
    all.statements = combine(all.statements, run.statements);
  }
  return all;
};

/**
 * Runs `flow` from inside the probe's object (its alarm, wrapped there, or a call made in
 * `runInDurableObject`) and returns its SQL and R2 work. Unlike `measure` it reads the cursors in
 * place and leaves the alarm alone, so it counts an alarm that arms the next.
 */
export const measureInside = async (
  probe: Probe,
  flow: () => Promise<unknown>
): Promise<InsideWork> => {
  const tally = newTally();
  probe.tally = tally;
  try {
    await flow();
  } finally {
    probe.tally = null;
  }
  let rowsRead = 0;
  let rowsWritten = 0;
  for (const cursor of tally.cursors) {
    rowsRead += cursor.rowsRead;
    rowsWritten += cursor.rowsWritten;
  }
  return {
    r2Ops: tally.r2Ops,
    rowsRead,
    rowsWritten,
    statements: tally.cursors.length,
  };
};

/** Runs `flow` and returns the work it did through the probe's storage and bucket. */
export const measure = async (
  probe: Probe,
  flow: () => unknown
): Promise<Work> => {
  const tally = newTally();
  const header: HeaderMeter = { read: 0, scanned: 0 };
  probe.tally = tally;
  meterHeaders(header);
  try {
    await flow();
  } finally {
    probe.tally = null;
    meterHeaders(null);
  }
  // Read inside the object: a cursor a flow left open is still its I/O. Its counters stop there.
  const [rowsRead, rowsWritten] = await runInDurableObject(
    probe.stub,
    async (_object, state) => {
      // An alarm due now would run beside the next measurement on this object and blur its count.
      const alarm = await state.storage.getAlarm();
      if (alarm !== null && alarm < Date.now() + 60_000) {
        throw new Error("a measured flow left an alarm due within a minute");
      }
      let read = 0;
      let written = 0;
      for (const cursor of tally.cursors) {
        read += cursor.rowsRead;
        written += cursor.rowsWritten;
      }
      return [read, written];
    }
  );
  return {
    headerBytesScanned: header.scanned,
    largestRowSet: tally.largestRowSet,
    r2Bytes: tally.r2Bytes,
    r2Ops: tally.r2Ops,
    returnedBytes: tally.returnedBytes,
    returnedRows: tally.returnedRows,
    rowsRead,
    rowsWritten,
    statements: tally.cursors.length,
  };
};

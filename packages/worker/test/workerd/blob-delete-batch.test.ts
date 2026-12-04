import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
import { AccountStore } from "@cubby/store";
import type { Db, SqlValue } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { runJobs } from "../../src/account/jobs";
import type { Env } from "../../src/env";
import {
  BLOB_DELETE_NOW,
  blobDeleteContext,
  seedBlobDeletion,
} from "../blob-delete-fixture";

const bindings = env as unknown as Env;

test.each(["expired", "held", "referenced"])(
  "blob deletion bounds SQLite reads with 100k $0 roots and 250k live roots",
  async (mode) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`blob-delete-batch-${mode}`)
    );
    await runInDurableObject(stub, async (_instance, state) => {
      const db = durableObjectDb(state.storage);
      const context = blobDeleteContext(db);
      seedBlobDeletion(db, 100_000, 250_000);
      const lastProtected = String(99_900).padStart(64, "0");
      if (mode === "held") {
        db.run(
          "INSERT INTO do_blob_holds (jobId, hash, size) SELECT row_number() OVER (ORDER BY hash), hash, size FROM blobs WHERE hash <= ?",
          lastProtected
        );
      } else if (mode === "referenced") {
        db.run(
          "INSERT INTO submission_blobs (hash, size, refcount, deleteAfter) SELECT hash, size, 1, NULL FROM blobs WHERE hash <= ?",
          lastProtected
        );
      }
      const trace: {
        query: string;
        rowsRead: number;
        returnedRows: number;
      }[] = [];
      const read = <T>(query: string, ...params: SqlValue[]): T[] => {
        const cursor = state.storage.sql.exec(query, ...params);
        const rows = cursor.toArray();
        trace.push({
          query,
          returnedRows: rows.length,
          rowsRead: cursor.rowsRead,
        });
        return rows as T[];
      };
      const counted: Db = {
        ...db,
        exec: read,
        run(query, ...params) {
          read(query, ...params);
          return {
            changes: read<{ c: number }>("SELECT changes() AS c")[0]?.c ?? 0,
          };
        },
      };
      // Use the same counted adapter for the job and the store.
      const measured = {
        ...context,
        db: counted,
        store: new AccountStore(counted),
      };
      const assertBounded = () => {
        const rowsRead = trace.reduce((sum, row) => sum + row.rowsRead, 0);
        const returnedRows = trace.reduce(
          (sum, row) => sum + row.returnedRows,
          0
        );
        // Counts include changes() queries from the production DO adapter.
        expect(trace.length).toBeLessThan(5000);
        expect(rowsRead).toBeLessThan(10_000);
        expect(returnedRows).toBeLessThan(5000);
        const selection = trace.filter(
          ({ query }) =>
            query.includes("WITH candidates") ||
            query.includes("FROM json_each(?)")
        );
        expect(selection).toHaveLength(2);
        expect(
          selection.reduce((sum, row) => sum + row.rowsRead, 0)
        ).toBeLessThan(1000);
        expect(selection.every((row) => row.returnedRows <= 100)).toBe(true);
      };
      await runJobs(measured);
      assertBounded();
      expect(
        db.exec<{ n: number }>(
          "SELECT count(*) AS n FROM blobs WHERE refcount = 0"
        )[0]?.n
      ).toBe(mode === "expired" ? 99_900 : 100_000);
      // Seek beyond a large protected prefix. SQLite must not revisit its rows for the next page.
      db.run(
        "UPDATE jobs SET dueAt = ?, payloadJson = ? WHERE kind = 'blob delete'",
        BLOB_DELETE_NOW,
        JSON.stringify({
          cursor: { deleteAfter: BLOB_DELETE_NOW, hash: lastProtected },
        })
      );
      trace.length = 0;
      await runJobs(measured);
      assertBounded();
      expect(
        db.exec<{ n: number }>(
          "SELECT count(*) AS n FROM blobs WHERE refcount = 0"
        )[0]?.n
      ).toBe(mode === "expired" ? 99_800 : 99_900);
    });
  }
);

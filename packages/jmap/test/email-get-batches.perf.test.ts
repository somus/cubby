import { describe, expect, it, vi } from "vitest";

import { overBudget } from "../src/core/budget";
import * as render from "../src/mail/email-render";
import { account, call } from "./harness";

const HEADER_BYTES = 256 * 1024;

describe("Email/get batch retention", () => {
  it.each(["headers", "header:X-Missing"])(
    "bounds projected headers for 500 Emails requesting %s",
    async (property) => {
      const a = account();
      const ids = Array.from({ length: 500 }, () => a.deliver());
      a.db.run(
        "UPDATE emails SET headerBlock = ?",
        `X-Pad: ${"x".repeat(HEADER_BYTES - 9)}\r\n`
      );
      // Rows admitted by SQL minus rows consumed by the render queue. Unlike a per-SELECT
      // bound, this catches loading all the chunks before rendering any of them.
      let held = 0;
      let peakRows = 0;
      let peakHeaderBytes = 0;
      let heldHeaderBytes = 0;
      let loaded = 0;
      let consumed = 0;
      const { exec } = a.db;
      a.db.exec = <T>(...args: Parameters<typeof exec>): T[] => {
        const rows = exec<T>(...args);
        if (args[0].includes("JOIN emails e ON e.id = j.value")) {
          held += rows.length;
          loaded += rows.length;
          for (const row of rows as { headerBlock: string }[]) {
            heldHeaderBytes += Buffer.byteLength(row.headerBlock);
          }
          peakRows = Math.max(peakRows, held);
          peakHeaderBytes = Math.max(peakHeaderBytes, heldHeaderBytes);
        }
        return rows;
      };
      const spend = render.spendBodyValues;
      const spy = vi
        .spyOn(render, "spendBodyValues")
        .mockImplementation((email, budget) => {
          spend(email, budget);
          consumed += 1;
          held -= 1;
          heldHeaderBytes -= HEADER_BYTES;
        });
      try {
        const result = await call(a, "Email/get", {
          ids: ids.toReversed(),
          properties: [property],
        });
        expect(peakRows).toBeLessThanOrEqual(50 + 7);
        expect(peakHeaderBytes).toBeLessThanOrEqual((50 + 7) * HEADER_BYTES);
        if (property === "headers") {
          expect(result).toEqual(["error", overBudget()]);
          expect(loaded).toBe(100);
          expect(consumed).toBe(64);
        } else {
          expect(result[0]).toBe("Email/get");
          expect(result[1].list).toEqual(
            ids.toReversed().map((id) => ({ "header:X-Missing": null, id }))
          );
          expect(result[1].notFound).toEqual([]);
          expect(loaded).toBe(500);
          expect(consumed).toBe(500);
          expect(held).toBe(0);
        }
      } finally {
        spy.mockRestore();
        a.db.close();
      }
    }
  );
});

/* oxlint-disable no-await-in-loop -- each request is checked before resetting its SQL observations */
import { CannotCalculateChanges, Result } from "@cubby/result";
import { describe, expect, it, vi } from "vitest";

import { stateOf } from "../src/mail/common";
import { getChanges } from "../src/mail/state";
import { account, call, ok, query } from "./harness";

describe("Email/queryChanges without touched ids", () => {
  it("skips result SQL and header scans across filters, sorts and collapse", async () => {
    const a = account();
    a.deliver({ headerBlock: "X-Tag: yes\r\n", messageId: ["parent@x"] });
    a.deliver({ headerBlock: "X-Tag: yes\r\n", inReplyTo: ["parent@x"] });
    const sinceQueryState = stateOf(a.store, "Email");
    const exec = vi.spyOn(a.db, "exec");
    const iterate = vi.spyOn(a.db, "iterate");
    for (const shape of [
      {},
      { filter: { inMailbox: a.role("inbox") } },
      { filter: { header: ["X-Tag", "yes"] } },
      { filter: { someInThreadHaveKeyword: "$seen" } },
      { sort: [{ keyword: "$seen", property: "allInThreadHaveKeyword" }] },
      { sort: [{ isAscending: true, property: "subject" }] },
    ]) {
      for (const collapseThreads of [false, true]) {
        for (const calculateTotal of [undefined, false]) {
          exec.mockClear();
          iterate.mockClear();
          const result = await ok(a, "Email/queryChanges", {
            ...shape,
            calculateTotal,
            collapseThreads,
            maxChanges: 0,
            sinceQueryState,
            upToId: "missing",
          });
          expect(result).toEqual({
            accountId: a.id,
            added: [],
            newQueryState: sinceQueryState,
            oldQueryState: sinceQueryState,
            removed: [],
          });
          expect(
            exec.mock.calls.filter(([sql]) => /\bFROM emails\b/u.test(sql))
          ).toEqual([]);
          expect(iterate).not.toHaveBeenCalled();
        }
        const ids = await query(a, { ...shape, collapseThreads });
        expect(
          await ok(a, "Email/queryChanges", {
            ...shape,
            calculateTotal: true,
            collapseThreads,
            sinceQueryState,
          })
        ).toMatchObject({ added: [], removed: [], total: ids.length });
      }
    }
    a.db.close();
  });

  it("checks sibling widening before deciding that no work remains", async () => {
    const a = account();
    const parent = a.deliver({ messageId: ["parent@x"] });
    const sinceQueryState = stateOf(a.store, "Email");
    const reply = a.deliver({ inReplyTo: ["parent@x"] });
    a.store.destroyEmail(reply).unwrap();
    expect(
      getChanges(a.store, "Email", sinceQueryState, 1024).unwrap()
    ).toMatchObject({
      created: [],
      destroyed: [],
      updated: [],
    });
    const exec = vi.spyOn(a.db, "exec");
    const plain = await ok(a, "Email/queryChanges", { sinceQueryState });
    expect(plain).toMatchObject({ added: [], removed: [] });
    expect(plain.newQueryState).not.toBe(sinceQueryState);
    expect(
      exec.mock.calls.filter(([sql]) => /\bFROM emails\b/u.test(sql))
    ).toEqual([]);
    expect(
      await ok(a, "Email/queryChanges", {
        collapseThreads: true,
        sinceQueryState,
      })
    ).toMatchObject({ added: [{ id: parent, index: 0 }], removed: [parent] });
    const [, tooMany] = await call(a, "Email/queryChanges", {
      collapseThreads: true,
      maxChanges: 0,
      sinceQueryState,
    });
    expect(tooMany.type).toBe("tooManyChanges");
    a.db.close();
  });

  it("retains query validation and Email/Thread history errors on an unchanged Account", async () => {
    const a = account();
    a.deliver();
    const sinceQueryState = stateOf(a.store, "Email");
    for (const args of [
      { sinceQueryState: "bogus" },
      { sinceQueryState: "99.0" },
      { sinceQueryState: "1.999999" },
    ]) {
      const [, error] = await call(a, "Email/queryChanges", args);
      expect(error.type).toBe("cannotCalculateChanges");
    }
    const [, unsupported] = await call(a, "Email/queryChanges", {
      sinceQueryState,
      sort: [{ property: "unsupported" }],
    });
    expect(unsupported.type).toBe("unsupportedSort");
    const real = a.store.changesSince.bind(a.store);
    vi.spyOn(a.store, "changesSince").mockImplementation((type, since, max) =>
      type === "Thread"
        ? Result.err(new CannotCalculateChanges({ description: "pruned" }))
        : real(type, since, max)
    );
    const [, threadHistory] = await call(a, "Email/queryChanges", {
      collapseThreads: true,
      sinceQueryState,
    });
    expect(threadHistory.type).toBe("cannotCalculateChanges");
    a.db.run(
      "INSERT INTO meta (key, value) VALUES ('query_floor_Email', 999999) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    );
    const [, queryFloor] = await call(a, "Email/queryChanges", {
      sinceQueryState,
    });
    expect(queryFloor.type).toBe("cannotCalculateChanges");
    a.db.close();
  });
});

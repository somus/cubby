import { describe, expect, test } from "vitest";

import {
  checkListedOnce,
  duplicates,
  listsAll,
  listsOnly,
  runChecks,
  selectChecks,
} from "../src/client-checks";
import type { ClientCheck } from "../src/client-checks";

/** Checks that record their order of running; `fail` names the ones that throw. */
const checks = (ran: string[], fail: string[] = []): ClientCheck[] =>
  [
    { id: "connect" },
    { id: "list", needs: ["connect"] },
    { id: "read", needs: ["list"] },
    { id: "send", needs: ["connect"] },
    { id: "labels", needs: ["connect"] },
  ].map((check) => ({
    ...check,
    run: () => {
      ran.push(check.id);
      return fail.includes(check.id)
        ? Promise.reject(new Error(`${check.id} broke`))
        : Promise.resolve();
    },
  }));

const ids = (selected?: (id: string) => boolean) =>
  selectChecks(checks([]), selected).map((check) => check.id);

describe("client checks", () => {
  test("select the matching checks and, transitively, what they need, in order", () => {
    expect(ids()).toEqual(["connect", "list", "read", "send", "labels"]);
    expect(ids((id) => id === "read")).toEqual(["connect", "list", "read"]);
    expect(ids((id) => id === "send" || id === "labels")).toEqual([
      "connect",
      "send",
      "labels",
    ]);
    expect(ids(() => false)).toEqual([]);
  });

  test("run only the selected checks and their needs, and report only the selected", async () => {
    const ran: string[] = [];
    const results = await runChecks("[t]", checks(ran), (id) => id === "read");
    expect(ran).toEqual(["connect", "list", "read"]);
    expect([...results.keys()]).toEqual(["read"]);
  });

  test("report a check the client cannot run as a skip with its reason, without running it", async () => {
    let ran = false;
    const results = await runChecks("[t]", [
      {
        id: "push",
        run: () => {
          ran = true;
          return Promise.resolve();
        },
        unsupported: "no Web Push here",
      },
    ]);
    expect(ran).toBe(false);
    expect(results.get("push")).toEqual({
      error: "no Web Push here",
      required: true,
      status: "skip",
    });
  });

  test("fail a check at its error and skip what needs it", async () => {
    const ran: string[] = [];
    const results = await runChecks("[t]", checks(ran, ["list"]));
    expect(ran).toEqual(["connect", "list", "send", "labels"]);
    expect(results.get("list")).toEqual({
      error: "list broke",
      failures: ["list broke"],
      required: true,
      status: "fail",
    });
    expect(results.get("read")).toEqual({
      error: "needs list, which did not pass",
      required: true,
      status: "skip",
    });
    expect(results.get("send")?.status).toBe("pass");
  });

  test("read list rows and folder names", () => {
    const rows = ["1  Plain hello", "2  Grüße aus Köln"];
    expect(listsAll(rows, ["Plain hello", "Grüße"])).toBe(true);
    expect(listsAll(rows, ["Plain hello", "Missing"])).toBe(false);
    expect(listsOnly(rows, "Plain hello")).toBe(false);
    expect(listsOnly(rows.slice(0, 1), "Plain hello")).toBe(true);
    expect(duplicates(["Inbox", "All Mail", "All mail"])).toEqual([]);
    expect(duplicates(["Inbox", "All Mail", "All mail"], true)).toEqual([
      "All mail",
    ]);
    expect(() => checkListedOnce(["Inbox", "Inbox"])).toThrow(
      "folders listed twice: Inbox"
    );
    expect(() => checkListedOnce(["All Mail", "All mail"], true)).toThrow(
      "folders listed twice (ignoring case): All mail"
    );
    expect(() => checkListedOnce(["All Mail", "All mail"])).not.toThrow();
  });
});

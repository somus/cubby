// One request into the Account shares one budget of index pages among its searches (ADR 0043).
import { describe, expect, it } from "vitest";

import { account, request } from "./harness";
import type { Account, Call } from "./harness";

/** Each call's response name, and its error type if it failed. */
const outcomes = async (a: Account, calls: Call[]) => {
  const response = await request(a, calls);
  return response.methodResponses.map(([name, args]) =>
    name === "error" ? `error ${String(args.type)}` : name
  );
};

/**
 * "common" twenty times in each of 25,000 indexed rows, about 150 leaf pages, about 200 with its
 * lookup: a phrase repeating it is charged that for each time it is written, so 25 times take a
 * little more than half the budget and 46 more than all of it.
 */
const crowded = (): Account => {
  const a = account();
  a.deliver({ ftsText: "invoice for march" });
  a.db.transaction(() => {
    for (let row = 1; row <= 25_000; row += 1) {
      a.db.run(
        "INSERT INTO fts (rowid, body) VALUES (?, ?)",
        100_000 + row,
        "common ".repeat(20)
      );
    }
  });
  a.db.run("INSERT INTO fts (fts) VALUES ('optimize')");
  return a;
};

const phrase = (times: number) => ({
  text: `"${"common ".repeat(times).trim()}"`,
});

describe("the search budget", () => {
  const a = crowded();
  const half = { accountId: a.id, filter: phrase(25) };

  it("is shared by the calls of one request, and refused past it with unsupportedFilter", async () => {
    expect(
      await outcomes(a, [
        ["Email/query", half, "c0"],
        ["SearchSnippet/get", { ...half, emailIds: ["1"] }, "c1"],
      ])
    ).toEqual(["Email/query", "error unsupportedFilter"]);
  });

  it("starts whole for each request", async () => {
    expect(await outcomes(a, [["Email/query", half, "c0"]])).toEqual([
      "Email/query",
    ]);
    expect(await outcomes(a, [["Email/query", half, "c0"]])).toEqual([
      "Email/query",
    ]);
  });

  it("leaves room for the searches of a common request", async () => {
    const text = { accountId: a.id, filter: { text: "invoice" } };
    expect(
      await outcomes(a, [
        ["Email/query", half, "c0"],
        ["Email/query", text, "c1"],
        ["SearchSnippet/get", { ...text, emailIds: ["1"] }, "c2"],
      ])
    ).toEqual(["Email/query", "Email/query", "SearchSnippet/get"]);
  });

  it("refuses a search that alone reads more than the whole budget", async () => {
    expect(
      await outcomes(a, [
        ["Email/query", { accountId: a.id, filter: phrase(46) }, "c0"],
      ])
    ).toEqual(["error unsupportedFilter"]);
  });
});

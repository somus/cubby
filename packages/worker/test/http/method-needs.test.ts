// The JMAP method table as data (ADR 0065): every method a request can name says what a restricted
// app password needs for it, and the whole table is pinned in method-needs.txt, one method a line,
// reviewed as a conformance table is.
import { METHODS } from "@cubby/jmap";
import { expect, test } from "vitest";

import { EDGE_METHODS, METHOD_NEEDS } from "../../src/http/jmap";
import { PUSH_METHODS } from "../../src/push/subscriptions";

test("every method the Account, the edge and the Push hub answer is classified", () => {
  const names = new Set([
    ...METHODS.keys(),
    ...EDGE_METHODS,
    ...Object.keys(PUSH_METHODS),
  ]);
  expect([...names].filter((name) => !METHOD_NEEDS.has(name))).toEqual([]);
  expect([...METHOD_NEEDS.keys()].filter((name) => !names.has(name))).toEqual(
    []
  );
});

test("a read needs read, and a write needs more", () => {
  for (const [name, definition] of METHODS) {
    const {
      all,
      any = [],
      create = [],
      update = [],
      destroy = [],
      when = {},
    } = definition.needs;
    const more = [
      ...any,
      ...create,
      ...update,
      ...destroy,
      ...Object.values(when).flat(),
    ];
    if (definition.readOnly === true) {
      expect([all, more], name).toEqual([
        name === "Core/echo" ? [] : ["read"],
        [],
      ]);
    } else {
      expect(
        [...all, ...more].some((need) => need !== "read"),
        name
      ).toBe(true);
    }
  }
});

test("the table", async () => {
  const lines = [...METHOD_NEEDS]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([name, needs]) => `${name} ${JSON.stringify(needs)}`);
  await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot("method-needs.txt");
});

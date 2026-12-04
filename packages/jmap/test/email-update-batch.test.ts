import { describe, expect, test, vi } from "vitest";

import { stateOf } from "../src/mail/common";
import { account, ok, request } from "./harness";

describe("Email/set update batch", () => {
  test("keeps partial errors, placement reports and input order with one state change", async () => {
    const a = account();
    const ids = Array.from({ length: 5 }, () => a.deliver());
    const [first = "", badBox = "", junk = "", badPatch = "", last = ""] = ids;
    const inbox = a.role("inbox");
    const trash = a.role("trash");
    const junkBox = a.role("junk");
    const before = stateOf(a.store, "Email");
    const tx = vi.spyOn(a.db, "transaction");
    const response = await request(
      a,
      [
        [
          "Email/set",
          {
            accountId: a.id,
            update: Object.fromEntries([
              ["#first", { "keywords/$seen": true }],
              ["#badBox", { "keywords/$seen": true, "mailboxIds/999": true }],
              ["#junk", { [`mailboxIds/${junkBox}`]: true }],
              ["#badPatch", { subject: "immutable" }],
              ["#missing", { "keywords/$seen": true }],
              ["#last", { [`mailboxIds/${trash}`]: true }],
            ]),
          },
          "s",
        ],
      ],
      {
        createdIds: { badBox, badPatch, first, junk, last },
      }
    );
    const set = response.methodResponses[0]?.[1];
    expect(tx).toHaveBeenCalledTimes(1);
    tx.mockRestore();
    expect(set).toMatchObject({
      newState: `1.${Number(before.split(".")[1]) + 1}`,
      notUpdated: {
        "#badBox": { properties: ["mailboxIds"], type: "invalidProperties" },
        "#badPatch": { properties: ["subject"], type: "invalidProperties" },
        "#missing": { type: "notFound" },
      },
      oldState: before,
      updated: {
        "#first": null,
        "#junk": { mailboxIds: { [junkBox]: true } },
        "#last": { mailboxIds: { [trash]: true } },
      },
    });
    expect(Object.keys(set?.updated as object)).toEqual([
      "#first",
      "#junk",
      "#last",
    ]);
    expect(Object.keys(set?.notUpdated as object)).toEqual([
      "#badBox",
      "#badPatch",
      "#missing",
    ]);
    expect(a.store.getEmail(badBox)).toMatchObject({
      keywords: [],
      mailboxIds: [inbox],
    });
    expect(a.store.getEmail(badPatch)).toMatchObject({
      keywords: [],
      mailboxIds: [inbox],
    });
    const changes = await ok(a, "Email/changes", { sinceState: before });
    expect(changes.updated).toEqual([first, junk, last]);
  });

  test("plans later aliases against earlier keyword and placement changes", async () => {
    const a = account();
    const id = a.deliver();
    const trash = a.role("trash");
    const inbox = a.role("inbox");
    const response = await request(
      a,
      [
        [
          "Email/set",
          {
            accountId: a.id,
            update: {
              [id]: { "keywords/$seen": true, [`mailboxIds/${trash}`]: true },
              "#same": { keywords: {}, [`mailboxIds/${inbox}`]: true },
            },
          },
          "s",
        ],
      ],
      { createdIds: { same: id } }
    );
    expect(response.methodResponses[0]?.[1].updated).toEqual({
      [id]: { mailboxIds: { [trash]: true } },
      "#same": { mailboxIds: { [trash]: true } },
    });
    expect(a.store.getEmail(id)).toMatchObject({
      keywords: [],
      mailboxIds: [trash],
    });
  });
});

test("Email/set destroy batches resolved ids in order, preserving missing and duplicate errors", async () => {
  const a = account();
  const first = a.deliver();
  const second = a.deliver();
  const before = stateOf(a.store, "Email");
  const tx = vi.spyOn(a.db, "transaction");
  const response = await request(
    a,
    [
      [
        "Email/set",
        {
          accountId: a.id,
          destroy: [first, "#unknown", "999", "#second", "#first"],
        },
        "s",
      ],
    ],
    { createdIds: { first, second } }
  );
  expect(tx).toHaveBeenCalledTimes(1);
  tx.mockRestore();
  expect(response.methodResponses[0]?.[1]).toMatchObject({
    destroyed: [first, "#second"],
    newState: `1.${Number(before.split(".")[1]) + 1}`,
    notDestroyed: {
      "#first": { type: "notFound" },
      "#unknown": { type: "notFound" },
      "999": { type: "notFound" },
    },
    oldState: before,
  });
  expect(a.store.listEmailIds()).toEqual([]);
});

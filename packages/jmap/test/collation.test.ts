// Collations (R1-05): i;unicode-casemap (RFC 5051) is the default and sorts on the stored keys,
// i;ascii-casemap sorts the raw strings with only a to z folded, and i;ascii-numeric is refused.
import { migrate } from "@cubby/store";
import { describe, expect, it } from "vitest";

import { account, address, call, ok } from "./harness";
import type { Account } from "./harness";

const NAMES = ["émile", "Fred", "apple", "_under"];

const mailWith = (a: Account) => {
  const bySubject = new Map<string, string>();
  for (const [i, name] of NAMES.entries()) {
    const id = a.deliver({
      from: [address(`${i}@example.com`, i === 3 ? " \t" : name)],
      subject: name,
    });
    bySubject.set(id, name);
  }
  return bySubject;
};

const sortedSubjects = async (
  a: Account,
  bySubject: Map<string, string>,
  property: string,
  collation?: string
) => {
  const result = await ok(a, "Email/query", {
    sort: [
      { isAscending: true, property, ...(collation ? { collation } : {}) },
    ],
  });
  return (result.ids as string[]).map((id) => bySubject.get(id));
};

describe("collations", () => {
  it("sorts subjects with i;unicode-casemap by default and i;ascii-casemap on request", async () => {
    const a = account();
    const bySubject = mailWith(a);
    // Casemap keys: APPLE, E + U+0301 + MILE, FRED, _UNDER.
    const unicode = ["apple", "émile", "Fred", "_under"];
    expect(await sortedSubjects(a, bySubject, "subject")).toEqual(unicode);
    expect(
      await sortedSubjects(a, bySubject, "subject", "i;unicode-casemap")
    ).toEqual(unicode);
    // ASCII casemap keeps é (UTF-8 0xC3 0xA9) above every ASCII character.
    expect(
      await sortedSubjects(a, bySubject, "subject", "i;ascii-casemap")
    ).toEqual(["apple", "Fred", "_under", "émile"]);
  });

  it("sorts from by display name, else address, under either collation", async () => {
    const a = account();
    const bySubject = mailWith(a);
    // The blank display name of _under falls back to 3@example.com, which sorts first.
    expect(await sortedSubjects(a, bySubject, "from")).toEqual([
      "_under",
      "apple",
      "émile",
      "Fred",
    ]);
    expect(
      await sortedSubjects(a, bySubject, "from", "i;ascii-casemap")
    ).toEqual(["_under", "apple", "Fred", "émile"]);
  });

  it("refuses i;ascii-numeric and ignores a collation on a non-string property", async () => {
    const a = account();
    mailWith(a);
    for (const name of ["Email/query", "Mailbox/query"]) {
      // oxlint-disable-next-line no-await-in-loop
      const [, refused] = await call(a, name, {
        sort: [{ collation: "i;ascii-numeric", property: "name" }],
      });
      expect(refused.type).toBe("unsupportedSort");
    }
    const bySize = await ok(a, "Email/query", {
      sort: [{ collation: "i;ascii-casemap", property: "size" }],
    });
    expect(bySize.ids).toHaveLength(4);
  });

  it("reads a null collation as omitted, as meli sends it", async () => {
    const a = account();
    const bySubject = mailWith(a);
    const result = await ok(a, "Email/query", {
      sort: [{ collation: null, isAscending: true, property: "subject" }],
    });
    expect((result.ids as string[]).map((id) => bySubject.get(id))).toEqual([
      "apple",
      "émile",
      "Fred",
      "_under",
    ]);
    for (const [name, property] of [
      ["Mailbox/query", "name"],
      ["EmailSubmission/query", "sentAt"],
      ["Quota/query", "name"],
      ["SieveScript/query", "name"],
    ]) {
      // oxlint-disable-next-line no-await-in-loop
      const [method, answer] = await call(a, name as string, {
        sort: [{ collation: null, property }],
      });
      expect([method, answer.type]).toEqual([name, undefined]);
    }
  });

  it("sorts Mailbox names by the requested collation", async () => {
    const a = account();
    for (const name of NAMES) {
      a.store.createMailbox(name).unwrap();
    }
    const names = async (collation?: string) => {
      const result = await ok(a, "Mailbox/query", {
        filter: { hasAnyRole: false },
        sort: [{ property: "name", ...(collation ? { collation } : {}) }],
      });
      return (result.ids as string[]).map(
        (id) => a.store.listMailboxes().find((m) => m.id === id)?.name
      );
    };
    expect(await names()).toEqual(["apple", "émile", "Fred", "_under"]);
    expect(await names("i;ascii-casemap")).toEqual([
      "apple",
      "Fred",
      "_under",
      "émile",
    ]);
  });

  it("refuses query states from before the v5 rekey, which moved results without a Change", async () => {
    const a = account();
    a.deliver({ subject: "apple" });
    a.deliver({ subject: "_under" });
    // The keys and the schema marker of a v4 store.
    a.db.run("UPDATE emails SET subjectSortKey = lower(subject)");
    a.db.run("UPDATE meta SET value = 4 WHERE key = 'schema_version'");
    const args = { sort: [{ isAscending: true, property: "subject" }] };
    const before = await ok(a, "Email/query", args);
    const mailboxes = await ok(a, "Mailbox/query", {});
    migrate(a.db);
    const after = await ok(a, "Email/query", args);
    expect(after.ids).toEqual((before.ids as string[]).toReversed());
    expect(after.queryState).not.toBe(before.queryState);
    for (const [name, extra, since] of [
      ["Email/queryChanges", args, before.queryState],
      ["Mailbox/queryChanges", {}, mailboxes.queryState],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const [, refused] = await call(a, name, {
        ...extra,
        sinceQueryState: since,
      });
      expect(refused.type).toBe("cannotCalculateChanges");
    }
    const changes = await ok(a, "Email/changes", {
      sinceState: before.queryState,
    });
    expect(changes).toMatchObject({ created: [], destroyed: [], updated: [] });
  });
});

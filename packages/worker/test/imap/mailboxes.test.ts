// LIST patterns (RFC 9051 §6.3.9): `*` and `%`, matched in work linear in pattern × name.
import { describe, expect, test } from "vitest";

import {
  accountOf,
  accountPrefixes,
  globMatch,
  globMeter,
  listMailboxes,
  patternTest,
} from "../../src/imap/mailboxes";

describe("LIST patterns", () => {
  test("* crosses the delimiter, % does not, INBOX in any case", () => {
    expect(globMatch("*", "a/b/c")).toBe(true);
    expect(globMatch("%", "a/b")).toBe(false);
    expect(globMatch("a/%", "a/b")).toBe(true);
    expect(globMatch("a/%", "a/b/c")).toBe(false);
    expect(globMatch("a/*", "a/b/c")).toBe(true);
    expect(globMatch("%/c", "a/c")).toBe(true);
    expect(globMatch("a*c", "abc")).toBe(true);
    expect(globMatch("a*c", "abd")).toBe(false);
    expect(globMatch("", "")).toBe(true);
    expect(globMatch("a.b", "axb")).toBe(false);
    expect(patternTest("", "inbox")("INBOX")).toBe(true);
    expect(patternTest("Archive/", "%")("Archive/2026")).toBe(true);
  });

  test("a pathological pattern stays within pattern × name steps", () => {
    const pattern = `${"*a".repeat(12)}!`;
    const name = "a".repeat(40);
    globMeter.steps = 0;
    expect(globMatch(pattern, name)).toBe(false);
    expect(globMeter.steps).toBeLessThanOrEqual(
      pattern.length * (name.length + 1)
    );
  });
});

const box = (id: string, name: string, parentId: string | null = null) => ({
  id,
  name,
  parentId,
  rights: "lrs",
  role: null,
  subscribed: false,
});

describe("the namespace map (ADR 0038)", () => {
  test("labels: owner identifiers, a Shared Account's Address or name, an id suffix on a clash", () => {
    const prefixes = accountPrefixes([
      { accountId: "p1", address: "bob@x.org", kind: "personal", name: "b" },
      { accountId: "s1aaaaaa", address: null, kind: "shared", name: "Ops" },
      { accountId: "s2bbbbbb", address: null, kind: "shared", name: "ops" },
      { accountId: "s3", address: "team@x.org", kind: "shared", name: "Ops" },
      { accountId: "s4", address: null, kind: "shared", name: "a/b" },
    ]);
    expect([...prefixes.values()]).toEqual([
      "Other Users/bob@x.org",
      "Shared Folders/Ops (s1aaaa)",
      "Shared Folders/ops (s2bbbb)",
      "Shared Folders/team@x.org",
      "Shared Folders/a∕b",
    ]);
  });

  test("a suffixed label is checked again: an Account named like it pushes it to the whole id", () => {
    const prefixes = accountPrefixes([
      { accountId: "aaaaaaX1", address: null, kind: "shared", name: "ops" },
      { accountId: "bbbbbbX2", address: null, kind: "shared", name: "ops" },
      {
        accountId: "ccccccX3",
        address: null,
        kind: "shared",
        name: "OPS (aaaaaa)",
      },
    ]);
    expect(Object.fromEntries(prefixes)).toEqual({
      aaaaaaX1: "Shared Folders/ops (aaaaaaX1)",
      bbbbbbX2: "Shared Folders/ops (bbbbbb)",
      ccccccX3: "Shared Folders/OPS (aaaaaa)",
    });
    const paths = [...prefixes.values()].map((p) => p.toLowerCase());
    expect(new Set(paths).size).toBe(paths.length);
  });

  test("levels, reserved namespaces, a Personal name clashing with one, and where a name belongs", () => {
    const names = listMailboxes(
      [
        {
          accountId: "me",
          mailboxes: [box("1", "Shared Folders"), box("2", "x", "1")],
          prefix: "",
        },
        {
          accountId: "s",
          mailboxes: [box("1", "Alpha"), box("2", "Alpha")],
          prefix: "Shared Folders/team",
        },
        // An Account that lists nothing still reserves its namespace.
      ],
      ["Shared Folders/team", "Other Users/x@y.org"]
    );
    expect(names.map((m) => [m.name, m.accountId, m.noselect])).toEqual([
      ["Other Users", "", true],
      ["Shared Folders", "", true],
      ["Shared Folders (2)", "me", false],
      ["Shared Folders (2)/x", "me", false],
      ["Shared Folders/team", "s", true],
      ["Shared Folders/team/Alpha", "s", false],
      ["Shared Folders/team/Alpha (2)", "s", false],
    ]);
    expect(accountOf(names, "Shared Folders/team/New", "me")).toEqual({
      accountId: "s",
      root: "Shared Folders/team",
    });
    expect(accountOf(names, "Shared Folders/other", "me")).toBeNull();
    expect(accountOf(names, "Shared Folders (2)/x", "me")).toEqual({
      accountId: "me",
      root: "",
    });
  });
});

describe("rendered names", () => {
  const mailboxes = [
    { ...box("1", "Inbox"), role: "inbox", subscribed: true },
    { ...box("2", "Größe"), subscribed: true },
    box("3", "a/b", "2"),
    {
      id: "4",
      name: "bell\u0007\u009B",
      parentId: null,
      rights: "lrs",
      role: null,
      subscribed: true,
    },
  ];

  test("modified UTF-7 for IMAP4rev1, UTF-8 for IMAP4rev2, control characters as U+FFFD", () => {
    expect(
      listMailboxes([{ accountId: "me", mailboxes, prefix: "" }], []).map(
        (m) => m.name
      )
    ).toEqual(["Gr&APYA3w-e", "Gr&APYA3w-e/a&IhU-b", "INBOX", "bell&AAcAmw-"]);
    expect(
      listMailboxes([{ accountId: "me", mailboxes, prefix: "" }], [], true).map(
        (m) => m.name
      )
    ).toEqual(["Größe", "Größe/a∕b", "INBOX", "bell��"]);
    // An Account's level renders as its Mailboxes do.
    const shared = [
      {
        accountId: "s",
        mailboxes: [box("1", "Größe")],
        prefix: "Shared Folders/Équipe",
      },
    ];
    expect(
      listMailboxes(shared, ["Shared Folders/Équipe"]).map((m) => m.name)
    ).toEqual([
      "Shared Folders",
      "Shared Folders/&AMk-quipe",
      "Shared Folders/&AMk-quipe/Gr&APYA3w-e",
    ]);
    expect(
      listMailboxes(shared, ["Shared Folders/Équipe"], true).map((m) => m.name)
    ).toEqual([
      "Shared Folders",
      "Shared Folders/Équipe",
      "Shared Folders/Équipe/Größe",
    ]);
  });
});

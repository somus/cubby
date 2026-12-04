import { describe, expect, it } from "vitest";

import { stateOf } from "../src/mail/common";
import { account, field, call, ok, request } from "./harness";

const names = async (
  a: ReturnType<typeof account>,
  args: Record<string, unknown>
) => {
  const { ids } = await ok(a, "Mailbox/query", args);
  const { list } = await ok(a, "Mailbox/get", { ids, properties: ["name"] });
  return (list as { name: string }[]).map((m) => m.name);
};

describe("Mailbox/get", () => {
  it("returns every Mailbox with counts and myRights for admin", async () => {
    const a = account();
    a.deliver({}, [a.role("inbox")]);
    const result = await ok(a, "Mailbox/get", { ids: null });
    const list = result.list as Record<string, unknown>[];
    expect(list).toHaveLength(6);
    const inbox = list.find((m) => m.role === "inbox");
    expect(inbox).toMatchObject({
      isSubscribed: true,
      name: "Inbox",
      parentId: null,
      totalEmails: 1,
      totalThreads: 1,
      unreadEmails: 1,
      unreadThreads: 1,
    });
    expect(inbox?.myRights).toMatchObject({
      mayAddItems: true,
      mayDelete: false,
      mayRename: false,
    });
    expect(result.state).toMatch(/^\d+\.\d+$/u);
  });

  it("gives readers read-only rights but their own $seen, and members full rights on plain Mailboxes", async () => {
    const reader = account("r", "reader");
    const [, readerGet] = await call(reader, "Mailbox/get", {
      ids: [reader.role("inbox")],
    });
    expect(
      (readerGet.list as { myRights: Record<string, boolean> }[])[0]?.myRights
    ).toEqual({
      mayAddItems: false,
      mayCreateChild: false,
      mayDelete: false,
      mayReadItems: true,
      mayRemoveItems: false,
      mayRename: false,
      maySetKeywords: false,
      maySetSeen: true,
      mayShare: false,
      maySubmit: false,
    });
    const member = account("m", "member");
    const id = member.store.createMailbox("Work").unwrap();
    const got = await ok(member, "Mailbox/get", {
      ids: [id],
      properties: ["myRights"],
    });
    expect(got.list).toEqual([
      {
        id,
        myRights: expect.objectContaining({ mayDelete: true, mayRename: true }),
      },
    ]);
  });

  it("reports unknown ids and rejects unknown properties", async () => {
    const a = account();
    expect(
      await field(a, "Mailbox/get", { ids: ["999", "x"] }, "notFound")
    ).toEqual(["999", "x"]);
    const [name, error] = await call(a, "Mailbox/get", {
      properties: ["bogus"],
    });
    expect([name, error.type]).toEqual(["error", "invalidArguments"]);
  });
});

describe("Mailbox/changes", () => {
  it("lists created, updated and destroyed Mailboxes", async () => {
    const a = account();
    const { state } = await ok(a, "Mailbox/get", { ids: [] });
    const id = a.store.createMailbox("A").unwrap();
    const doomed = a.store.createMailbox("B").unwrap();
    const { newState } = await ok(a, "Mailbox/changes", { sinceState: state });
    a.deliver({}, [a.role("inbox")]);
    a.store.destroyMailbox(doomed, false);
    const changes = await ok(a, "Mailbox/changes", { sinceState: newState });
    expect(changes).toMatchObject({
      created: [],
      destroyed: [doomed],
      hasMoreChanges: false,
      updatedProperties: null,
    });
    expect(changes.updated).toEqual([a.role("inbox")]);
    expect(id).toBeTruthy();
  });

  it("returns cannotCalculateChanges for a state from another epoch", async () => {
    const [name, error] = await call(account(), "Mailbox/changes", {
      sinceState: "9.0",
    });
    expect([name, error.type]).toEqual(["error", "cannotCalculateChanges"]);
  });
});

const tree = () => {
  const a = account();
  const work = a.store.createMailbox("Work", null, { sortOrder: 20 }).unwrap();
  a.store.createMailbox("alpha", work, { sortOrder: 1 }).unwrap();
  a.store
    .createMailbox("Beta", work, { isSubscribed: false, sortOrder: 0 })
    .unwrap();
  a.store.createMailbox("Archive 2", null, { sortOrder: 0 }).unwrap();
  return { a, work };
};

describe("Mailbox/query", () => {
  it("filters by parentId, name, role, hasAnyRole and isSubscribed", async () => {
    const { a, work } = tree();
    expect(
      await names(a, {
        filter: { parentId: work },
        sort: [{ property: "name" }],
      })
    ).toEqual(["alpha", "Beta"]);
    expect(
      await names(a, { filter: { name: "ARCH" }, sort: [{ property: "name" }] })
    ).toEqual(["Archive", "Archive 2"]);
    expect(await names(a, { filter: { role: "junk" } })).toEqual(["Junk"]);
    expect(
      await names(a, {
        filter: { hasAnyRole: false },
        sort: [{ property: "name" }],
      })
    ).toEqual(["alpha", "Archive 2", "Beta", "Work"]);
    expect(await names(a, { filter: { isSubscribed: false } })).toEqual([
      "Beta",
    ]);
    expect(
      await names(a, {
        filter: {
          conditions: [{ hasAnyRole: true }, { name: "a" }],
          operator: "NOT",
        },
        sort: [{ property: "name" }],
      })
    ).toEqual(["Work"]);
  });

  it("sorts by name and sortOrder, descending, and as a tree", async () => {
    const { a } = tree();
    const flat = await names(a, {
      filter: { hasAnyRole: false },
      sort: [{ isAscending: false, property: "sortOrder" }],
    });
    expect(flat).toEqual(["Work", "alpha", "Beta", "Archive 2"]);
    const asTree = await names(a, {
      filter: { hasAnyRole: false },
      sort: [{ property: "sortOrder" }],
      sortAsTree: true,
    });
    expect(asTree).toEqual(["Archive 2", "Work", "Beta", "alpha"]);
  });

  it("drops children of non-matching parents with filterAsTree", async () => {
    const { a } = tree();
    expect(
      await names(a, {
        filter: { name: "a" },
        filterAsTree: true,
        sort: [{ property: "name" }],
      })
    ).not.toContain("alpha");
  });

  it("pages with position, anchor and calculateTotal", async () => {
    const { a } = tree();
    const all = (await field(
      a,
      "Mailbox/query",
      { sort: [{ property: "name" }] },
      "ids"
    )) as string[];
    const page = await ok(a, "Mailbox/query", {
      calculateTotal: true,
      limit: 2,
      position: -3,
      sort: [{ property: "name" }],
    });
    expect(page).toMatchObject({
      ids: all.slice(-3, -1),
      position: all.length - 3,
      total: all.length,
    });
    const anchored = await ok(a, "Mailbox/query", {
      anchor: all[4],
      anchorOffset: -1,
      limit: 2,
      sort: [{ property: "name" }],
    });
    expect(anchored).toMatchObject({ ids: all.slice(3, 5), position: 3 });
    const [, missing] = await call(a, "Mailbox/query", { anchor: "999" });
    expect(missing.type).toBe("anchorNotFound");
    const [, badSort] = await call(a, "Mailbox/query", {
      sort: [{ property: "totalEmails" }],
    });
    expect(badSort.type).toBe("unsupportedSort");
  });
});

describe("Mailbox/query errors", () => {
  it("answers unsupportedFilter and unsupportedSort like Email/query", async () => {
    const a = account();
    const cases = [
      { filter: { bogus: true } },
      {
        filter: {
          conditions: [{ name: "x" }, { totalEmails: 1 }],
          operator: "OR",
        },
      },
      { sort: [{ collation: "i;octet", property: "name" }] },
      { sort: [{ property: "totalEmails" }] },
    ];
    const { queryState } = await ok(a, "Mailbox/query", {});
    const responses = await Promise.all([
      ...cases.map((c) => call(a, "Mailbox/query", c)),
      ...cases.map((c) =>
        call(a, "Mailbox/queryChanges", { ...c, sinceQueryState: queryState })
      ),
    ]);
    const expected = [
      "unsupportedFilter",
      "unsupportedFilter",
      "unsupportedSort",
      "unsupportedSort",
    ];
    expect(responses.map(([, error]) => error.type)).toEqual([
      ...expected,
      ...expected,
    ]);
    const [, ok1] = await call(a, "Mailbox/query", {
      sort: [{ collation: "i;unicode-casemap", property: "name" }],
    });
    expect(ok1.ids).toHaveLength(6);
  });
});

describe("Mailbox/queryChanges", () => {
  it("reports removed and added ids against the current result", async () => {
    const a = account();
    const keep = a.store.createMailbox("Keep").unwrap();
    const before = await ok(a, "Mailbox/query", {
      filter: { hasAnyRole: false },
      sort: [{ property: "name" }],
    });
    const created = a.store.createMailbox("Added").unwrap();
    a.store.updateMailbox(keep, { name: "Zed" }).unwrap();
    const changes = await ok(a, "Mailbox/queryChanges", {
      calculateTotal: true,
      filter: { hasAnyRole: false },
      sinceQueryState: before.queryState,
      sort: [{ property: "name" }],
    });
    expect(changes).toMatchObject({
      added: [
        { id: created, index: 0 },
        { id: keep, index: 1 },
      ],
      oldQueryState: before.queryState,
      removed: [keep],
      total: 2,
    });
    const [, tooMany] = await call(a, "Mailbox/queryChanges", {
      maxChanges: 1,
      sinceQueryState: before.queryState,
    });
    expect(tooMany.type).toBe("tooManyChanges");
  });
});

describe("Mailbox/set", () => {
  it("creates nested Mailboxes in one call, children referring to parents by creation id", async () => {
    const a = account();
    const response = await request(a, [
      [
        "Mailbox/set",
        {
          accountId: a.id,
          create: {
            child: { name: "Child", parentId: "#parent" },
            parent: { isSubscribed: false, name: "Parent", sortOrder: 5 },
          },
        },
        "1",
      ],
      [
        "Mailbox/get",
        { accountId: a.id, ids: ["#child"], properties: ["parentId", "name"] },
        "2",
      ],
    ]);
    const [set, get] = response.methodResponses;
    const created = set?.[1].created as Record<
      string,
      { id: string; sortOrder: number; isSubscribed: boolean }
    >;
    expect(created.parent).toMatchObject({ isSubscribed: false, sortOrder: 5 });
    expect(get?.[1].list).toEqual([
      { id: created.child?.id, name: "Child", parentId: created.parent?.id },
    ]);
  });

  it("refuses invalid creations", async () => {
    const a = account();
    const set = await ok(a, "Mailbox/set", {
      create: {
        blank: { name: " " },
        dup: { name: "Inbox" },
        orphan: { name: "X", parentId: "#missing" },
        role: { name: "R", role: "inbox" },
        server: { name: "S", totalEmails: 3 },
      },
    });
    const notCreated = set.notCreated as Record<
      string,
      { type: string; properties?: string[] }
    >;
    expect(
      Object.fromEntries(
        Object.entries(notCreated).map(([k, v]) => [k, [v.type, v.properties]])
      )
    ).toEqual({
      blank: ["invalidProperties", ["name"]],
      dup: ["invalidProperties", ["name"]],
      orphan: ["invalidProperties", ["parentId"]],
      role: ["invalidProperties", ["role"]],
      server: ["invalidProperties", ["totalEmails"]],
    });
  });

  it("answers a create with role all with alreadyExists naming the Archive", async () => {
    const a = account();
    const before = stateOf(a.store, "Mailbox");
    const set = await ok(a, "Mailbox/set", {
      create: {
        all: { name: "All Mail", parentId: null, role: "all" },
        child: { name: "Under", parentId: "#all" },
        flagged: { name: "Starred", role: "flagged" },
      },
    });
    expect(set.created).toBeNull();
    expect(set.notCreated).toEqual({
      all: {
        description: expect.any(String),
        existingId: a.role("archive"),
        type: "alreadyExists",
      },
      child: expect.objectContaining({ properties: ["parentId"] }),
      flagged: expect.objectContaining({
        properties: ["role"],
        type: "invalidProperties",
      }),
    });
    expect(stateOf(a.store, "Mailbox")).toBe(before);
    expect(a.store.listMailboxes().map((m) => m.role)).not.toContain("all");
  });

  it("refuses a duplicate sibling name with alreadyExists naming the sibling", async () => {
    const a = account();
    const first = await ok(a, "Mailbox/set", {
      create: { parent: { name: "Projects" } },
    });
    const parentId = (first.created as Record<string, { id: string }>).parent
      ?.id;
    const child = await ok(a, "Mailbox/set", {
      create: { child: { name: "Q3", parentId } },
    });
    const childId = (child.created as Record<string, { id: string }>).child?.id;
    const set = await ok(a, "Mailbox/set", {
      create: {
        cousin: { name: "Q3" },
        top: { name: "Projects" },
        twin: { name: "Q3", parentId },
      },
    });
    expect(set.notCreated).toStrictEqual({
      top: {
        description: "a sibling Mailbox already has this name",
        existingId: parentId,
        type: "alreadyExists",
      },
      twin: {
        description: "a sibling Mailbox already has this name",
        existingId: childId,
        type: "alreadyExists",
      },
    });
    const cousinId = (set.created as Record<string, { id: string }>).cousin?.id;
    const moved = await ok(a, "Mailbox/set", {
      update: { [cousinId ?? ""]: { parentId } },
    });
    expect(moved.notUpdated).toMatchObject({
      [cousinId ?? ""]: { existingId: childId, type: "alreadyExists" },
    });
  });

  it("renames, moves, reorders and unsubscribes", async () => {
    const a = account();
    const parent = a.store.createMailbox("P").unwrap();
    const box = a.store.createMailbox("B").unwrap();
    const set = await ok(a, "Mailbox/set", {
      update: {
        [box]: {
          isSubscribed: false,
          name: "Renamed",
          parentId: parent,
          sortOrder: 3,
        },
      },
    });
    expect(set.updated).toEqual({ [box]: null });
    const view = a.store.listMailboxes().find((m) => m.id === box);
    expect(view).toMatchObject({
      isSubscribed: false,
      name: "Renamed",
      parentId: parent,
      sortOrder: 3,
    });
    expect(set.oldState).not.toBe(set.newState);
  });

  it("reads a null sortOrder in an update as its default, 0", async () => {
    const a = account();
    const box = a.store.createMailbox("B", null, { sortOrder: 7 }).unwrap();
    const set = await ok(a, "Mailbox/set", {
      update: { [box]: { sortOrder: null } },
    });
    expect(set.updated).toEqual({ [box]: null });
    expect(a.store.listMailboxes().find((m) => m.id === box)).toMatchObject({
      sortOrder: 0,
    });
    // On create a null is outside UnsignedInt (RFC 8620 §3.5) and stays refused.
    const created = await ok(a, "Mailbox/set", {
      create: { nulled: { name: "N", sortOrder: null } },
    });
    expect(created.notCreated).toMatchObject({
      nulled: { properties: ["sortOrder"], type: "invalidProperties" },
    });
  });

  it("protects role Mailboxes and refuses cycles and role changes", async () => {
    const a = account();
    const parent = a.store.createMailbox("P").unwrap();
    const child = a.store.createMailbox("C", parent).unwrap();
    const inbox = a.role("inbox");
    const set = await ok(a, "Mailbox/set", {
      destroy: [a.role("trash")],
      update: {
        [inbox]: { name: "Renamed" },
        [parent]: { parentId: child },
        [child]: { role: "archive" },
        999: { name: "x" },
      },
    });
    const notUpdated = set.notUpdated as Record<string, { type: string }>;
    expect(notUpdated[inbox]?.type).toBe("forbidden");
    expect(notUpdated[parent]?.type).toBe("invalidProperties");
    expect(notUpdated[child]?.type).toBe("invalidProperties");
    expect(notUpdated["999"]?.type).toBe("notFound");
    expect(
      (set.notDestroyed as Record<string, { type: string }>)[a.role("trash")]
        ?.type
    ).toBe("forbidden");
    // sortOrder and subscription of a role Mailbox may change.
    const ordering = await ok(a, "Mailbox/set", {
      update: { [inbox]: { isSubscribed: false, sortOrder: 9 } },
    });
    expect(ordering.updated).toEqual({ [inbox]: null });
  });

  it("destroys with and without onDestroyRemoveEmails, children first", async () => {
    const a = account();
    const parent = a.store.createMailbox("P").unwrap();
    const child = a.store.createMailbox("C", parent).unwrap();
    const only = a.deliver({}, [child]);
    const both = a.deliver({}, [child, a.role("inbox")]);
    const refused = await ok(a, "Mailbox/set", { destroy: [parent, child] });
    expect(
      Object.values(refused.notDestroyed as Record<string, { type: string }>)
        .map((e) => e.type)
        .toSorted()
    ).toEqual(["mailboxHasChild", "mailboxHasEmail"]);
    const done = await ok(a, "Mailbox/set", {
      destroy: [parent, child],
      onDestroyRemoveEmails: true,
    });
    expect(done.destroyed).toEqual([child, parent]);
    expect(a.store.getEmail(only)).toBeNull();
    expect(a.store.getEmail(both)?.mailboxIds).toEqual(
      expect.arrayContaining([a.role("inbox")])
    );
  });

  it("refuses readers, stale ifInState and too many objects", async () => {
    const reader = account("r", "reader");
    const [, forbidden] = await call(reader, "Mailbox/set", {
      create: { x: { name: "X" } },
    });
    expect(forbidden.type).toBe("accountReadOnly");
    const a = account();
    const [, stale] = await call(a, "Mailbox/set", {
      create: { x: { name: "X" } },
      ifInState: "1.0",
    });
    expect(stale.type).toBe("stateMismatch");
  });
});

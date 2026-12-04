import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { BlobAccess, JmapError } from "../src";
import { account, request, T0, USING } from "./harness";

const EXTENSIONS = [
  ...USING,
  "urn:ietf:params:jmap:sieve",
  "urn:ietf:params:jmap:vacationresponse",
  "urn:ietf:params:jmap:quota",
];

const call = async (
  a: ReturnType<typeof account>,
  name: string,
  args: Record<string, unknown>
): Promise<[string, Record<string, unknown>]> => {
  const response = await request(
    a,
    [[name, { accountId: a.id, ...args }, "c0"]],
    { using: EXTENSIONS }
  );
  const [result] = response.methodResponses;
  if (!result) {
    throw new Error("no response");
  }
  return [result[0], result[1]];
};

const ok = async (
  a: ReturnType<typeof account>,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  const [responseName, result] = await call(a, name, args);
  if (responseName === "error") {
    throw new Error(`${name} failed: ${JSON.stringify(result)}`);
  }
  return result;
};

describe("SieveScript", () => {
  it("creates, activates, queries, changes, deactivates and destroys scripts", async () => {
    const a = account();
    const initial = await ok(a, "SieveScript/get", { ids: null });
    const blobId = a.blobs.upload('require ["fileinto"]; fileinto "Inbox";');
    const set = await ok(a, "SieveScript/set", {
      create: { main: { blobId, name: "Main" } },
      onSuccessActivateScript: "#main",
    });
    const created = (
      set.created as Record<string, { id: string; isActive: boolean }>
    ).main;
    expect(created?.isActive).toBe(true);
    const id = created?.id ?? "";

    const get = await ok(a, "SieveScript/get", {
      ids: [id, "999"],
      properties: ["name", "isActive"],
    });
    expect(get.list).toEqual([{ id, isActive: true, name: "Main" }]);
    expect(get.notFound).toEqual(["999"]);
    const query = await ok(a, "SieveScript/query", {
      filter: { isActive: true, name: "ain" },
      sort: [{ property: "name" }],
    });
    expect(query.ids).toEqual([id]);
    const changes = await ok(a, "SieveScript/changes", {
      sinceState: initial.state,
    });
    expect(changes.created).toEqual([id]);

    const activeDestroy = await ok(a, "SieveScript/set", { destroy: [id] });
    expect(
      (activeDestroy.notDestroyed as Record<string, { type: string }>)[id]?.type
    ).toBe("sieveIsActive");
    await ok(a, "SieveScript/set", { onSuccessDeactivateScript: true });
    const destroyed = await ok(a, "SieveScript/set", { destroy: [id] });
    expect(destroyed.destroyed).toEqual([id]);
  });

  it("validates source and reports invalidSieve without storing it", async () => {
    const a = account();
    const bad = a.blobs.upload("if {");
    const storedBefore = a.blobs.stored;
    const validated = await ok(a, "SieveScript/validate", { blobId: bad });
    expect(validated.error).toMatchObject({
      column: expect.any(Number),
      line: expect.any(Number),
      type: "invalidSieve",
    });
    expect(a.blobs.stored).toBe(storedBefore);
    const set = await ok(a, "SieveScript/set", {
      create: { bad: { blobId: bad, name: "bad" } },
    });
    expect(
      (set.notCreated as Record<string, Record<string, unknown>>).bad
    ).toMatchObject({
      column: expect.any(Number),
      line: expect.any(Number),
      type: "invalidSieve",
    });
    expect(a.store.listSieveScripts()).toEqual([]);
  });

  it("locates invalid UTF-8 and empty scripts at the start", async () => {
    const a = account("sieve-source-errors");
    a.blobs.uploads.set("u-invalid", new Uint8Array([0xff]));
    const empty = a.blobs.upload("");

    await Promise.all(
      ["u-invalid", empty].map(async (blobId) => {
        const validated = await ok(a, "SieveScript/validate", { blobId });
        expect(validated.error).toMatchObject({
          column: 1,
          line: 1,
          type: "invalidSieve",
        });
        const set = await ok(a, "SieveScript/set", {
          create: { bad: { blobId, name: `bad-${blobId}` } },
        });
        expect(
          (set.notCreated as Record<string, Record<string, unknown>>).bad
        ).toMatchObject({ column: 1, line: 1, type: "invalidSieve" });
      })
    );
    expect(a.blobs.stored).toBe(0);
  });

  it("maps invalid properties, missing scripts and blobs, and resource limits", async () => {
    const a = account("sieve-errors");
    const missingBlob = await ok(a, "SieveScript/set", {
      create: { missing: { blobId: "u-missing", name: "missing" } },
    });
    expect(
      (missingBlob.notCreated as Record<string, { type: string }>).missing?.type
    ).toBe("blobNotFound");

    const tooLargeBlob = a.blobs.upload("#".repeat(65_537));
    const tooLarge = await ok(a, "SieveScript/set", {
      create: { large: { blobId: tooLargeBlob, name: "large" } },
    });
    expect(
      (tooLarge.notCreated as Record<string, { type: string }>).large?.type
    ).toBe("tooLarge");

    const validBlob = a.blobs.upload("keep;");
    const create = Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => [
        `c${index}`,
        { blobId: validBlob, name: `script-${index}` },
      ])
    );
    const filled = await ok(a, "SieveScript/set", { create });
    expect(Object.keys(filled.created as object)).toHaveLength(10);
    const firstId = (filled.created as Record<string, { id: string }>).c0?.id;
    expect(firstId).toBeTruthy();

    const invalid = await ok(a, "SieveScript/set", {
      update: { [firstId ?? ""]: { isActive: true } },
    });
    expect(
      (invalid.notUpdated as Record<string, { type: string }>)[firstId ?? ""]
        ?.type
    ).toBe("invalidProperties");
    const missing = await ok(a, "SieveScript/set", {
      destroy: ["999"],
      update: { "998": { name: "x" } },
    });
    expect(
      (missing.notUpdated as Record<string, { type: string }>)["998"]?.type
    ).toBe("notFound");
    expect(
      (missing.notDestroyed as Record<string, { type: string }>)["999"]?.type
    ).toBe("notFound");

    const overQuota = await ok(a, "SieveScript/set", {
      create: { extra: { blobId: validBlob, name: "extra" } },
    });
    expect(
      (overQuota.notCreated as Record<string, { type: string }>).extra?.type
    ).toBe("overQuota");
  });

  it("keeps a compiled AST and a permanent blob after the source Upload disappears", async () => {
    const a = account("sieve-persistence");
    const usedBefore = a.store.usage().usedBytes;
    const uploadId = a.blobs.upload("keep;");
    const set = await ok(a, "SieveScript/set", {
      create: { script: { blobId: uploadId, name: "persistent" } },
    });
    const created = (
      set.created as Record<string, { blobId: string; id: string }>
    ).script;
    expect(created?.blobId).toMatch(/^b/u);
    const stored = a.store.getSieveScript(created?.id ?? "");
    expect(JSON.parse(stored?.astJson ?? "null")).toMatchObject({ version: 1 });

    a.blobs.uploads.delete(uploadId);
    expect(await a.blobs.read(uploadId)).toBeNull();
    expect(await a.blobs.read(created?.blobId ?? "")).toEqual(
      new TextEncoder().encode("keep;")
    );
    expect(a.store.usage().usedBytes).toBe(usedBefore + 5);

    const hash = created?.blobId.slice(1) ?? "";
    a.store.destroySieveScript(created?.id ?? "").unwrap();
    expect(
      a.db.exec(
        "SELECT size, refcount, deleteAfter FROM sieve_blobs WHERE hash = ?",
        hash
      )
    ).toEqual([{ deleteAfter: T0 + 7 * 86_400_000, refcount: 0, size: 5 }]);
    expect(a.store.usage()).toMatchObject({
      pendingReleaseBytes: 5,
      usedBytes: usedBefore + 5,
    });
    expect(a.store.purgeContentBlobs(T0 + 7 * 86_400_000).hashes).toEqual([
      hash,
    ]);
    expect(a.store.confirmBlobDeleted(hash, T0 + 7 * 86_400_000)).toBe(true);
    expect(a.store.usage()).toMatchObject({
      pendingReleaseBytes: 0,
      usedBytes: usedBefore,
    });
  });

  it("accounts for the stored blob bytes when decoding removes a UTF-8 BOM", async () => {
    const a = account("sieve-bom-size");
    const blobId = a.blobs.upload("\uFEFFkeep;");
    const set = await ok(a, "SieveScript/set", {
      create: { script: { blobId, name: "bom" } },
    });
    const created = (set.created as Record<string, { id: string }>).script;
    const script = a.store.getSieveScript(created?.id ?? "");
    expect(script?.scriptText).toBe("keep;");
    expect(
      a.db.exec<{ size: number }>(
        "SELECT size FROM sieve_blobs WHERE hash = ?",
        script?.blobHash ?? ""
      )
    ).toEqual([{ size: 8 }]);
  });

  it("requires the admin Role for every Sieve method", async () => {
    const member = account("member", "member");
    const upload = member.blobs.upload("keep;");
    const calls = [
      ["SieveScript/get", {}],
      ["SieveScript/changes", { sinceState: "1.0" }],
      ["SieveScript/query", {}],
      ["SieveScript/validate", { blobId: upload }],
      ["SieveScript/set", { create: { x: { blobId: upload } } }],
    ] as const;
    const results = await Promise.all(
      calls.map(([name, args]) => call(member, name, args))
    );
    for (const [index, [, error]] of results.entries()) {
      const name = calls[index]?.[0] ?? "SieveScript";
      expect(error.type, name).toBe("forbidden");
    }
  });
});

describe("SieveScript sources", () => {
  it("labels stored sources as sieve and has no fallback blobId", async () => {
    const a = account("sieve-kind");
    const kinds: unknown[] = [];
    const blobs: BlobAccess = a.blobs;
    const store = blobs.storeMessage;
    blobs.storeMessage = (raw, options) => {
      kinds.push(options?.kind);
      return store(raw);
    };
    const blobId = a.blobs.upload("keep;");
    await ok(a, "SieveScript/set", {
      create: { s: { blobId, name: "kind" } },
    });
    expect(kinds).toEqual(["sieve"]);

    a.db.run(
      `INSERT INTO sieve_scripts (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange)
       VALUES ('legacy', NULL, 'keep;', '{}', 0, 0, 0)`
    );
    const [, error] = await call(a, "SieveScript/get", {});
    expect(error.type).toBe("serverFail");
  });

  it("refuses an oversized source before reading it when the size is known", async () => {
    const a = account("sieve-size");
    const blobId = a.blobs.upload("#".repeat(65_537));
    let reads = 0;
    const blobs: BlobAccess = a.blobs;
    const { read } = blobs;
    blobs.read = (id) => {
      reads += 1;
      return read(id);
    };
    blobs.size = async (id) => {
      const bytes = await read(id);
      return bytes ? bytes.length : null;
    };
    const set = await ok(a, "SieveScript/set", {
      create: { big: { blobId, name: "big" } },
    });
    expect((set.notCreated as Record<string, JmapError>).big).toMatchObject({
      maxSize: 65_536,
      type: "tooLarge",
    });
    const validated = await ok(a, "SieveScript/validate", { blobId });
    expect(validated.error).toMatchObject({ type: "tooLarge" });
    expect(reads).toBe(0);
  });

  it("hands a stored source to the blob GC when the store refuses the script", async () => {
    const a = account("sieve-orphan");
    const usedBefore = a.store.usage().usedBytes;
    const blobs: BlobAccess = a.blobs;
    const store = blobs.storeMessage;
    // Another writer takes the name after the source is written and before the commit.
    blobs.storeMessage = async (raw, options) => {
      const stored = await store(raw, options);
      a.store
        .createSieveScript({
          astJson: "{}",
          blobHash: "other",
          blobSize: 1,
          name: "taken",
          scriptText: "keep;",
        })
        .unwrap();
      return stored;
    };
    const blobId = a.blobs.upload("discard;");
    const set = await ok(a, "SieveScript/set", {
      create: { s: { blobId, name: "taken" } },
    });
    expect((set.notCreated as Record<string, JmapError>).s?.type).toBe(
      "invalidProperties"
    );
    const hash = createHash("sha256").update("discard;").digest("hex");
    expect(
      a.db.exec(
        "SELECT refcount, deleteAfter FROM sieve_blobs WHERE hash = ?",
        hash
      )
    ).toEqual([{ deleteAfter: T0 + 7 * 86_400_000, refcount: 0 }]);
    expect(a.store.usage()).toMatchObject({
      pendingReleaseBytes: 8,
      usedBytes: usedBefore + 1 + 8,
    });

    // An update whose script disappears meanwhile leaves its new source to the GC as well.
    const scriptId = a.store.listSieveScripts()[0]?.id ?? "";
    blobs.storeMessage = async (raw, options) => {
      const stored = await store(raw, options);
      a.store.destroySieveScript(scriptId).unwrap();
      return stored;
    };
    const update = await ok(a, "SieveScript/set", {
      update: { [scriptId]: { blobId: a.blobs.upload("stop;") } },
    });
    expect(
      (update.notUpdated as Record<string, JmapError>)[scriptId]?.type
    ).toBe("notFound");
    const due = T0 + 7 * 86_400_000;
    expect(a.store.purgeContentBlobs(due).hashes).toEqual(
      [
        hash,
        createHash("sha256").update("stop;").digest("hex"),
        "other",
      ].toSorted()
    );
  });

  it("calculates SieveScript/queryChanges with the touched-ids algorithm", async () => {
    const a = account("sieve-query-changes");
    const blobId = a.blobs.upload("keep;");
    const created = await ok(a, "SieveScript/set", {
      create: {
        alpha: { blobId, name: "alpha" },
        beta: { blobId, name: "beta" },
        gamma: { blobId, name: "gamma" },
      },
    });
    const ids = created.created as Record<string, { id: string }>;
    const args = { sort: [{ property: "name" }] };
    const before = await ok(a, "SieveScript/query", args);
    expect(before.canCalculateChanges).toBe(true);

    await ok(a, "SieveScript/set", {
      create: { delta: { blobId, name: "aardvark" } },
      destroy: [ids.beta?.id],
      onSuccessActivateScript: ids.gamma?.id,
      update: { [ids.alpha?.id ?? ""]: { name: "zulu" } },
    });
    const after = await ok(a, "SieveScript/query", args);
    const changes = await ok(a, "SieveScript/queryChanges", {
      ...args,
      calculateTotal: true,
      sinceQueryState: before.queryState,
    });
    expect(changes.oldQueryState).toBe(before.queryState);
    expect(changes.newQueryState).toBe(after.queryState);
    expect(changes.total).toBe(3);

    const removed = new Set(changes.removed as string[]);
    const next = (before.ids as string[]).filter((id) => !removed.has(id));
    for (const { id, index } of changes.added as {
      id: string;
      index: number;
    }[]) {
      next.splice(index, 0, id);
    }
    expect(next).toEqual(after.ids);

    const [, member] = await call(
      account("sieve-query-changes-member", "member"),
      "SieveScript/queryChanges",
      { sinceQueryState: before.queryState }
    );
    expect(member.type).toBe("forbidden");
  });
});

describe("VacationResponse", () => {
  it("reads and updates the singleton with its own state", async () => {
    const a = account();
    const before = await ok(a, "VacationResponse/get", {});
    expect(before.list).toEqual([
      {
        fromDate: null,
        htmlBody: null,
        id: "singleton",
        isEnabled: false,
        subject: null,
        textBody: null,
        toDate: null,
      },
    ]);
    const fromDate = new Date(T0).toISOString();
    const toDate = new Date(T0 + 86_400_000).toISOString();
    await ok(a, "VacationResponse/set", {
      update: {
        singleton: {
          fromDate,
          isEnabled: true,
          subject: "Away",
          textBody: "Back tomorrow",
          toDate,
        },
      },
    });
    const after = await ok(a, "VacationResponse/get", {
      properties: ["isEnabled", "subject"],
    });
    expect(after.list).toEqual([
      { id: "singleton", isEnabled: true, subject: "Away" },
    ]);
    expect(after.state).not.toBe(before.state);

    const invalid = await ok(a, "VacationResponse/set", {
      update: {
        singleton: { fromDate: toDate, toDate: fromDate },
      },
    });
    expect(
      (invalid.notUpdated as Record<string, { type: string }>).singleton?.type
    ).toBe("invalidProperties");
  });

  it("allows reads to readers, writes to members, and reports readers read-only", async () => {
    const member = account("member-vacation", "member");
    const memberSet = await ok(member, "VacationResponse/set", {
      update: { singleton: { isEnabled: true } },
    });
    expect(memberSet.updated).toEqual({ singleton: null });

    const reader = account("reader-vacation", "reader");
    const readerGet = await ok(reader, "VacationResponse/get", {});
    expect(readerGet.list).toHaveLength(1);
    const [, error] = await call(reader, "VacationResponse/set", {
      update: { singleton: { isEnabled: true } },
    });
    expect(error.type).toBe("accountReadOnly");
  });

  it("refuses singleton creation and destruction", async () => {
    const a = account("vacation-singleton");
    const set = await ok(a, "VacationResponse/set", {
      create: { duplicate: { isEnabled: true } },
      destroy: ["singleton", "missing"],
    });
    expect(
      (set.notCreated as Record<string, { type: string }>).duplicate?.type
    ).toBe("singleton");
    expect(
      (set.notDestroyed as Record<string, { type: string }>).singleton?.type
    ).toBe("singleton");
    expect(set.created).toBeNull();
    expect(set.destroyed).toBeNull();
    expect(set.newState).toBe(set.oldState);
    expect(
      (set.notDestroyed as Record<string, { type: string }>).missing?.type
    ).toBe("notFound");
  });

  it("clears vacation dedup on content edits and enabling, but preserves it on disable", async () => {
    const a = account("vacation-dedup");
    const addReply = () =>
      a.db.run(
        "INSERT INTO vacation_replied (address, repliedAt) VALUES (?, ?)",
        "sender@example.org",
        T0
      );
    const replyCount = () =>
      a.db.exec<{ n: number }>("SELECT count(*) AS n FROM vacation_replied")[0]
        ?.n ?? 0;

    addReply();
    await ok(a, "VacationResponse/set", {
      update: { singleton: { subject: "Away" } },
    });
    expect(replyCount()).toBe(0);

    addReply();
    await ok(a, "VacationResponse/set", {
      update: { singleton: { isEnabled: true } },
    });
    expect(replyCount()).toBe(0);

    addReply();
    await ok(a, "VacationResponse/set", {
      update: { singleton: { isEnabled: false } },
    });
    expect(replyCount()).toBe(1);
  });
});

describe("Quota", () => {
  it("returns the one storage Quota with property filtering and query support", async () => {
    const a = account("quota", "reader");
    const get = await ok(a, "Quota/get", {
      properties: [
        "resourceType",
        "used",
        "hardLimit",
        "softLimit",
        "warnLimit",
      ],
    });
    const settings = a.store.settings();
    // Writes fail at the soft limit, so it is `softLimit`; there is no warning-only threshold.
    expect(get.list).toEqual([
      {
        hardLimit: settings.quotaHardBytes,
        id: "storage",
        resourceType: "octets",
        softLimit: settings.quotaSoftBytes,
        used: 0,
        warnLimit: null,
      },
    ]);
    expect(await ok(a, "Quota/get", { ids: ["messages"] })).toMatchObject({
      list: [],
      notFound: ["messages"],
    });
    const octets = await ok(a, "Quota/query", {
      filter: { resourceType: "octets", type: "Email" },
    });
    expect(octets.ids).toEqual(["storage"]);
    const count = await ok(a, "Quota/query", {
      filter: { resourceType: "count" },
    });
    expect(count.ids).toEqual([]);
  });

  it("names Contact cards and calendar events, and refuses their creation past softLimit by the call's running total", async () => {
    const a = account("quota-content");
    const named = await Promise.all(
      ["ContactCard", "CalendarEvent"].map((type) =>
        ok(a, "Quota/query", { filter: { type } })
      )
    );
    expect(named.map((result) => result.ids)).toEqual([
      ["storage"],
      ["storage"],
    ]);
    const book = String(a.store.listAddressBooks()[0]?.id);
    const probe = a.store
      .createCard({ addressBookIds: [book], card: { name: { full: "Ann" } } })
      .unwrap().id;
    const [row] = a.db.exec<{ size: number }>("SELECT size FROM cards");
    a.store.destroyCard(probe).unwrap();
    // Room for one card of this size and half of another.
    a.store.writeSettings({
      ...a.store.settings(),
      quotaSoftBytes: a.store.usedBytes() + 1.5 * Number(row?.size),
    });
    const cards = await ok(a, "ContactCard/set", {
      create: {
        b: { addressBookIds: { [book]: true }, name: { full: "Bea" } },
        c: { addressBookIds: { [book]: true }, name: { full: "Cyd" } },
      },
    });
    expect(Object.keys(cards.created as object)).toEqual(["b"]);
    expect(cards.notCreated).toEqual({
      c: expect.objectContaining({ type: "overQuota" }),
    });
    const refusedEvent = await ok(a, "CalendarEvent/set", {
      create: {
        e: {
          calendarIds: { [String(a.store.listCalendars()[0]?.id)]: true },
          description: "x".repeat(Number(row?.size)),
          start: "2026-10-05T09:00:00",
          title: "Planning",
        },
      },
    });
    expect(refusedEvent.notCreated).toEqual({
      e: expect.objectContaining({ type: "overQuota" }),
    });
  });

  it("tracks usage changes through /changes and /queryChanges", async () => {
    const a = account("quota-changes");
    const before = await ok(a, "Quota/get", {});
    a.deliver();
    const changes = await ok(a, "Quota/changes", {
      sinceState: before.state,
    });
    expect(changes.updated).toEqual(["storage"]);
    expect(changes.updatedProperties).toEqual(["used"]);
    const queryChanges = await ok(a, "Quota/queryChanges", {
      calculateTotal: true,
      sinceQueryState: before.state,
    });
    expect(queryChanges.added).toEqual([{ id: "storage", index: 0 }]);
    expect(queryChanges.removed).toEqual(["storage"]);
    expect(queryChanges.total).toBe(1);
  });

  it("moves Quota state on a limit change and then reports every property", async () => {
    const a = account("quota-limits");
    const before = await ok(a, "Quota/get", {});
    const settings = a.store.settings();
    a.store.writeSettings({ ...settings, hold: true });
    const unchanged = await ok(a, "Quota/get", {});
    expect(unchanged.state).toBe(before.state);

    a.store.writeSettings({ ...settings, quotaHardBytes: 7_000_000_000 });
    const limited = await ok(a, "Quota/get", {});
    expect(limited.state).not.toBe(before.state);
    expect(limited.list).toEqual([
      expect.objectContaining({ hardLimit: 7_000_000_000 }),
    ]);
    const changes = await ok(a, "Quota/changes", { sinceState: before.state });
    expect(changes).toMatchObject({
      newState: limited.state,
      updated: ["storage"],
      updatedProperties: null,
    });

    a.deliver();
    const used = await ok(a, "Quota/changes", { sinceState: limited.state });
    expect(used).toMatchObject({
      updated: ["storage"],
      updatedProperties: ["used"],
    });
    const whole = await ok(a, "Quota/changes", { sinceState: before.state });
    expect(whole.updatedProperties).toBeNull();

    a.store.writeSettings({
      ...a.store.settings(),
      quotaSoftBytes: 6_000_000_000,
    });
    const soft = await ok(a, "Quota/get", { properties: ["softLimit"] });
    expect(soft.state).not.toBe(limited.state);
    expect(soft.list).toEqual([{ id: "storage", softLimit: 6_000_000_000 }]);
    const softChanges = await ok(a, "Quota/changes", {
      sinceState: limited.state,
    });
    expect(softChanges.updatedProperties).toBeNull();
  });

  it("scans for pending-release bytes only when the description is asked for", async () => {
    const a = account("quota-describe");
    const usage = a.store.usage.bind(a.store);
    let scans = 0;
    a.store.usage = () => {
      scans += 1;
      return usage();
    };
    await ok(a, "Quota/get", { properties: ["id", "used", "softLimit"] });
    await ok(a, "Quota/get", { ids: [] });
    await ok(a, "Quota/get", { ids: ["messages", "#q"] });
    const query = await ok(a, "Quota/query", { sort: [{ property: "used" }] });
    a.deliver();
    await ok(a, "Quota/queryChanges", { sinceQueryState: query.queryState });
    expect(scans).toBe(0);
    const described = await ok(a, "Quota/get", {
      properties: ["description"],
    });
    expect(described.list).toEqual([
      {
        description: expect.stringContaining("pendingRelease=0 bytes"),
        id: "storage",
      },
    ]);
    await ok(a, "Quota/get", {});
    expect(scans).toBe(2);
  });

  it("enforces get limits and rejects unsupported query fields", async () => {
    const a = account("quota-validation");
    const [, properties] = await call(a, "Quota/get", {
      properties: ["unknown"],
    });
    expect(properties.type).toBe("invalidArguments");
    const [, filter] = await call(a, "Quota/query", {
      filter: { unknown: true },
    });
    expect(filter.type).toBe("unsupportedFilter");
  });

  it("reports unknown ids, stable paging state and pending release bytes", async () => {
    const a = account("quota-details");
    const unknown = await ok(a, "Quota/get", { ids: ["missing"] });
    expect(unknown.list).toEqual([]);
    expect(unknown.notFound).toEqual(["missing"]);

    const firstPage = await ok(a, "Quota/query", {
      calculateTotal: true,
      limit: 1,
      sort: [{ property: "name" }],
    });
    expect(firstPage).toMatchObject({
      ids: ["storage"],
      position: 0,
      total: 1,
    });
    const before = firstPage.queryState;
    const emailId = a.deliver({ size: 1234 });
    a.store.destroyEmail(emailId).unwrap();
    const storage = await ok(a, "Quota/get", { ids: ["storage"] });
    expect(storage.list).toEqual([
      expect.objectContaining({
        description: expect.stringContaining("pendingRelease=1234 bytes"),
        id: "storage",
      }),
    ]);
    const after = await ok(a, "Quota/query", { limit: 1 });
    expect(after.queryState).not.toBe(before);
  });
});

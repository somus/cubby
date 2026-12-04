import { Result } from "@cubby/result";
import { describe, expect, it } from "vitest";

import { DEFAULT_LIMITS, MAX_DRAFT_ATTACHMENTS, mimeBuilder } from "../src";
import { account, call, config, field, ok, request } from "./harness";

const RAW =
  "From: Ann <ann@example.com>\r\nTo: me@example.org\r\nSubject: Imported\r\nMessage-ID: <imp@x>\r\n\r\nbody text\r\n";

describe("Email/set update", () => {
  it("patches keywords and Mailboxes with patch and replace semantics", async () => {
    const a = account();
    const work = a.store.createMailbox("Work").unwrap();
    const id = a.deliver({}, [a.role("inbox")], ["$seen", "old"]);
    const set = await ok(a, "Email/set", {
      update: {
        [id]: {
          "keywords/$flagged": true,
          "keywords/old": null,
          [`mailboxIds/${work}`]: true,
        },
      },
    });
    expect(set.updated).toEqual({ [id]: null });
    expect(a.store.getEmail(id)).toMatchObject({
      keywords: ["$flagged", "$seen"],
      mailboxIds: expect.arrayContaining([a.role("inbox"), work]),
    });
    await ok(a, "Email/set", {
      update: {
        [id]: { keywords: { $Draft: true }, mailboxIds: { [work]: true } },
      },
    });
    expect(a.store.getEmail(id)).toMatchObject({ keywords: ["$draft"] });
    expect(a.store.getEmail(id)?.mailboxIds).toEqual([work]);
    expect(set.oldState).not.toBe(set.newState);
  });

  it("reads a null keywords in an update as {}, through the keyword path", async () => {
    const a = account();
    const id = a.deliver({}, [a.role("inbox")], ["$seen", "$flagged"]);
    const unread = () =>
      a.store.listMailboxes().find((m) => m.id === a.role("inbox"))
        ?.unreadEmails;
    expect(unread()).toBe(0);
    const set = await ok(a, "Email/set", {
      update: { [id]: { keywords: null } },
    });
    expect(set.updated).toEqual({ [id]: null });
    expect(a.store.getEmail(id)?.keywords).toEqual([]);
    expect(unread()).toBe(1);
    // mailboxIds has no default, so a null still fails.
    const boxes = await ok(a, "Email/set", {
      update: { [id]: { mailboxIds: null } },
    });
    expect(boxes.notUpdated).toMatchObject({
      [id]: { properties: ["mailboxIds"], type: "invalidProperties" },
    });
  });

  it("refuses bad patches", async () => {
    const a = account();
    const id = a.deliver();
    const set = await ok(a, "Email/set", {
      update: {
        999: { "keywords/$seen": true },
        [id]: { "keywords/$seen": "yes" },
      },
    });
    const more = await ok(a, "Email/set", {
      update: { [id]: { subject: "x" } },
    });
    const mixed = await ok(a, "Email/set", {
      update: { [id]: { keywords: {}, "keywords/$seen": true } },
    });
    const badBox = await ok(a, "Email/set", {
      update: { [id]: { "mailboxIds/999": true } },
    });
    const badKeyword = await ok(a, "Email/set", {
      update: { [id]: { "keywords/a(b": true } },
    });
    expect(
      (set.notUpdated as Record<string, { type: string }>)["999"]?.type
    ).toBe("notFound");
    expect((set.notUpdated as Record<string, { type: string }>)[id]?.type).toBe(
      "invalidPatch"
    );
    expect((more.notUpdated as Record<string, unknown>)[id]).toMatchObject({
      properties: ["subject"],
      type: "invalidProperties",
    });
    expect(
      (mixed.notUpdated as Record<string, { type: string }>)[id]?.type
    ).toBe("invalidPatch");
    expect((badBox.notUpdated as Record<string, unknown>)[id]).toMatchObject({
      properties: ["mailboxIds"],
      type: "invalidProperties",
    });
    expect(
      (badKeyword.notUpdated as Record<string, unknown>)[id]
    ).toMatchObject({ type: "invalidProperties" });
  });

  it("refuses removing an Email's only Mailbox", async () => {
    const a = account();
    const id = a.deliver({}, [a.role("inbox")]);
    const set = await ok(a, "Email/set", {
      update: { [id]: { [`mailboxIds/${a.role("inbox")}`]: null } },
    });
    expect((set.notUpdated as Record<string, unknown>)[id]).toMatchObject({
      properties: ["mailboxIds"],
      type: "invalidProperties",
    });
    expect(a.store.getEmail(id)?.mailboxIds).toEqual([a.role("inbox")]);
  });

  it("destroys, and refuses readers and stale states", async () => {
    const a = account();
    const id = a.deliver();
    const set = await ok(a, "Email/set", { destroy: [id, "999"] });
    expect(set.destroyed).toEqual([id]);
    expect(
      (set.notDestroyed as Record<string, { type: string }>)["999"]?.type
    ).toBe("notFound");
    const [, stale] = await call(a, "Email/set", {
      destroy: [],
      ifInState: set.oldState,
    });
    expect(stale.type).toBe("stateMismatch");
    const reader = account("r", "reader");
    const [, forbidden] = await call(reader, "Email/set", { destroy: ["1"] });
    expect(forbidden.type).toBe("accountReadOnly");
  });

  it("destroys 500 in a Request, its calls together: past that, rateLimit until a later Request", async () => {
    const a = account();
    const ids = Array.from({ length: 501 }, () => a.deliver());
    const response = await request(a, [
      ["Email/set", { accountId: a.id, destroy: ids.slice(0, 500) }, "0"],
      ["Email/set", { accountId: a.id, destroy: ids.slice(500) }, "1"],
    ]);
    const [first, second] = response.methodResponses.map(
      ([, args]) => args as Record<string, unknown>
    );
    expect(first?.destroyed).toHaveLength(500);
    expect(second?.notDestroyed).toMatchObject({
      [ids[500] ?? ""]: { type: "rateLimit" },
    });
    expect(
      await field(a, "Email/set", { destroy: ids.slice(500) }, "destroyed")
    ).toEqual(ids.slice(500));
  });

  it("finds no destroyed Email in a text search while its index rows wait to be purged", async () => {
    const a = account();
    const [gone, kept] = [
      a.deliver({ ftsText: "invoice" }),
      a.deliver({ ftsText: "invoice" }),
    ];
    await ok(a, "Email/set", { destroy: [gone] });
    const query = await ok(a, "Email/query", {
      calculateTotal: true,
      filter: { text: "invoice" },
    });
    expect(query).toMatchObject({ ids: [kept], total: 1 });
  });
});

describe("Email/set create", () => {
  it("passes the draft limit (maxSizeBlobSet), not the send cap, to the MIME builder", async () => {
    const a = account();
    const seen: unknown[] = [];
    a.binding.mimeBuilder = {
      build: (_email, _blobs, options) => {
        seen.push(options);
        return Promise.resolve(
          Result.err({ description: "over", type: "tooLarge" })
        );
      },
    };
    const response = await request(
      a,
      [
        [
          "Email/set",
          {
            accountId: a.id,
            create: { d: { mailboxIds: { [a.role("drafts")]: true } } },
          },
          "1",
        ],
      ],
      {
        config: config({ limits: { ...DEFAULT_LIMITS, maxSizeBlobSet: 4321 } }),
      }
    );
    expect(seen).toMatchObject([{ maxSizeAttachments: 4321 }]);
    expect(response.methodResponses[0]?.[1].notCreated).toEqual({
      d: { description: "over", type: "tooLarge" },
    });
  });

  it("builds a draft at the draft limit as a request's first parse, and refuses a second rateLimit", async () => {
    const a = account();
    a.binding.mimeBuilder = mimeBuilder;
    const big = (n: number) => ({
      attachments: [
        {
          blobId: a.recordUpload(`${n}`.repeat(MAX_DRAFT_ATTACHMENTS)),
          name: "big.bin",
          type: "application/octet-stream",
        },
      ],
      mailboxIds: { [a.role("drafts")]: true },
      subject: `big ${n}`,
    });
    const small = {
      bodyValues: { t: { value: "small" } },
      mailboxIds: { [a.role("drafts")]: true },
      subject: "small",
      textBody: [{ partId: "t", type: "text/plain" }],
    };
    // Its bound and build pass the 34 MiB allowance, which takes it as the request's first (ADR 0047).
    const result = await ok(a, "Email/set", {
      create: { a: big(1), b: big(2), c: small },
    });
    expect(Object.keys(result.created as object).toSorted()).toEqual([
      "a",
      "c",
    ]);
    expect((result.notCreated as Record<string, unknown>).b).toMatchObject({
      type: "rateLimit",
    });
  });

  it("builds a draft through the MIME builder and threads it", async () => {
    const a = account();
    const response = await request(a, [
      [
        "Email/set",
        {
          accountId: a.id,
          create: {
            d: {
              bodyValues: { t: { value: "draft body" } },
              from: [{ email: "me@example.org", name: null }],
              keywords: { $draft: true, $seen: true },
              mailboxIds: { [a.role("drafts")]: true },
              subject: "Draft",
              textBody: [{ partId: "t", type: "text/plain" }],
            },
          },
        },
        "1",
      ],
      [
        "Email/get",
        {
          accountId: a.id,
          fetchTextBodyValues: true,
          ids: ["#d"],
          properties: ["subject", "keywords", "bodyValues"],
        },
        "2",
      ],
    ]);
    const [set, get] = response.methodResponses;
    expect(
      ((set?.[1].created ?? {}) as Record<string, unknown>).d
    ).toMatchObject({
      blobId: expect.stringMatching(/^b/u),
      id: expect.any(String),
      size: expect.any(Number),
      threadId: expect.any(String),
    });
    expect(
      ((get?.[1].list ?? []) as Record<string, unknown>[])[0]
    ).toMatchObject({
      // RFC 8621 §4.1.4: CRLF reads back as LF.
      bodyValues: { 1: { value: "draft body\n" } },
      keywords: { $draft: true, $seen: true },
      subject: "Draft",
    });
    const again = await ok(a, "Email/set", {
      create: {
        d: {
          bodyValues: { t: { value: "draft body" } },
          from: [{ email: "me@example.org", name: null }],
          mailboxIds: { [a.role("drafts")]: true },
          subject: "Draft",
        },
      },
    });
    expect((again.notCreated as Record<string, unknown>).d).toMatchObject({
      existingId: expect.any(String),
      type: "alreadyExists",
    });
  });

  it("reads a null receivedAt as omitted, also for the MIME builder", async () => {
    const a = account();
    const seen: Record<string, unknown>[] = [];
    const builder = a.binding.mimeBuilder;
    a.binding.mimeBuilder = {
      build: (email, blobs, options) => {
        seen.push(email);
        return builder
          ? builder.build(email, blobs, options)
          : Promise.reject(new Error("no builder"));
      },
    };
    const result = await ok(a, "Email/set", {
      create: {
        d: {
          mailboxIds: { [a.role("drafts")]: true },
          receivedAt: null,
          subject: "Null receivedAt",
        },
      },
    });
    const created = (result.created as Record<string, { id: string }>).d;
    expect(a.store.getEmail(created?.id ?? "")?.receivedAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T/u
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.receivedAt).toBeUndefined();
    expect(seen[0]?.subject).toBe("Null receivedAt");
  });

  it("refuses creation without a MIME builder or without mailboxIds", async () => {
    const a = account();
    const missing = await ok(a, "Email/set", {
      create: { x: { subject: "x" } },
    });
    expect(
      (missing.notCreated as Record<string, { type: string }>).x?.type
    ).toBe("invalidProperties");
    delete a.binding.mimeBuilder;
    const [name, off] = await call(a, "Email/set", {
      create: { x: { mailboxIds: { [a.role("drafts")]: true } } },
    });
    expect([name, off]).toEqual([
      "error",
      { description: "the MIME builder is not configured", type: "serverFail" },
    ]);
    // Updates and destroys need neither dependency.
    const id = a.deliver();
    expect(await field(a, "Email/set", { destroy: [id] }, "destroyed")).toEqual(
      [id]
    );
  });
});

describe("read-only Accounts", () => {
  it("answers accountReadOnly to every write by a reader", async () => {
    const reader = account("r", "reader");
    const writer = account("w", "member");
    const original = writer.deliver();
    const inbox = { [reader.role("inbox")]: true };
    const responses = await Promise.all([
      call(reader, "Mailbox/set", { create: { x: { name: "X" } } }),
      call(reader, "Email/set", { destroy: ["1"] }),
      call(reader, "Email/import", {
        emails: { m: { blobId: "u1", mailboxIds: inbox } },
      }),
      call([reader, writer], "Email/copy", {
        create: { c: { id: original, mailboxIds: inbox } },
        fromAccountId: writer.id,
      }),
      // A reader of the source cannot have the originals destroyed.
      call([writer, reader], "Email/copy", {
        create: {},
        fromAccountId: reader.id,
        onSuccessDestroyOriginal: true,
      }),
    ]);
    expect(responses.map(([name, error]) => [name, error.type])).toEqual(
      Array.from({ length: 5 }, () => ["error", "accountReadOnly"])
    );
    const [, identity] = await call(reader, "Identity/set", { destroy: ["1"] });
    expect(identity.type).toBe("forbidden");
  });
});

describe("missing blob reader", () => {
  it("fails closed with serverFail wherever blobs are read", async () => {
    const source = account("src");
    const a = account();
    const id = a.deliver();
    const original = source.deliver();
    delete a.binding.blobs;
    const inbox = { [a.role("inbox")]: true };
    const responses = await Promise.all([
      call(a, "Email/get", { fetchTextBodyValues: true, ids: [id] }),
      call(a, "Email/get", {
        bodyProperties: ["headers"],
        ids: [id],
        properties: ["textBody"],
      }),
      call(a, "Email/import", {
        emails: { m: { blobId: "u1", mailboxIds: inbox } },
      }),
      call(a, "Email/parse", { blobIds: ["u1"] }),
      call([a, source], "Email/copy", {
        create: { c: { id: original, mailboxIds: inbox } },
        fromAccountId: source.id,
      }),
    ]);
    for (const [name, error] of responses) {
      expect([name, error]).toEqual([
        "error",
        {
          description: "the blob reader is not configured",
          type: "serverFail",
        },
      ]);
    }
    // Email/get without body values or part headers needs no blobs.
    const plain = await field(
      a,
      "Email/get",
      { ids: [id], properties: ["subject"] },
      "list"
    );
    expect(plain).toEqual([{ id, subject: "hello" }]);
  });
});

const types = (result: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(
      result.notCreated as Record<
        string,
        { type: string; properties?: string[] }
      >
    ).map(([k, v]) => [k, [v.type, v.properties]])
  );

describe("placement is validated before any blob is written", () => {
  it("rejects bad Email/set creates without writing a blob", async () => {
    const a = account();
    const drafts = { [a.role("drafts")]: true };
    const result = await ok(a, "Email/set", {
      create: {
        badDate: { mailboxIds: drafts, receivedAt: "yesterday" },
        badKeyword: { keywords: { "a(b": true }, mailboxIds: drafts },
        both: {
          mailboxIds: { [a.role("trash")]: true, [a.role("junk")]: true },
        },
        empty: { mailboxIds: {} },
        unknown: { mailboxIds: { 999: true } },
      },
    });
    expect(types(result)).toEqual({
      badDate: ["invalidProperties", ["receivedAt"]],
      badKeyword: ["invalidProperties", ["keywords"]],
      both: ["invalidProperties", ["mailboxIds"]],
      empty: ["invalidProperties", ["mailboxIds"]],
      unknown: ["invalidProperties", ["mailboxIds"]],
    });
    expect(a.blobs.stored).toBe(0);
  });

  it("parses each import item strictly; bad items fail alone and write nothing", async () => {
    const a = account();
    const blobId = a.blobs.upload(RAW);
    const inbox = { [a.role("inbox")]: true };
    const result = await ok(a, "Email/import", {
      emails: {
        extra: { blobId, bogus: 1, mailboxIds: inbox },
        good: { blobId, mailboxIds: inbox },
        noBlob: { mailboxIds: inbox },
        unknown: { blobId, mailboxIds: { 999: true } },
      },
    });
    expect(types(result)).toEqual({
      extra: ["invalidProperties", ["bogus"]],
      noBlob: ["invalidProperties", ["blobId"]],
      unknown: ["invalidProperties", ["mailboxIds"]],
    });
    expect(Object.keys(result.created as object)).toEqual(["good"]);
    expect(a.blobs.stored).toBe(1);
  });

  it("parses each copy item strictly; bad items fail alone and write nothing", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const original = await source.deliverRaw(RAW);
    const inbox = { [target.role("inbox")]: true };
    const result = await ok([target, source], "Email/copy", {
      create: {
        badKeyword: {
          id: original,
          keywords: { "%": true },
          mailboxIds: inbox,
        },
        good: { id: original, mailboxIds: inbox },
        noId: { mailboxIds: inbox },
      },
      fromAccountId: source.id,
    });
    expect(types(result)).toEqual({
      badKeyword: ["invalidProperties", ["keywords"]],
      noId: ["invalidProperties", ["id"]],
    });
    expect(Object.keys(result.created as object)).toEqual(["good"]);
    expect(target.blobs.stored).toBe(1);
  });
  it("destroys the originals within the Request's destroy budget, past it rateLimit", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const original = await source.deliverRaw(RAW);
    const others = Array.from({ length: 500 }, () => source.deliver());
    const response = await request(
      [target, source],
      [
        ["Email/set", { accountId: source.id, destroy: others }, "d"],
        [
          "Email/copy",
          {
            accountId: target.id,
            create: {
              c: { id: original, mailboxIds: { [target.role("inbox")]: true } },
            },
            fromAccountId: source.id,
            onSuccessDestroyOriginal: true,
          },
          "c",
        ],
      ]
    );
    const [, copied, implicit] = response.methodResponses;
    expect(Object.keys((copied?.[1].created ?? {}) as object)).toEqual(["c"]);
    expect(implicit?.[1]).toMatchObject({
      notDestroyed: { [original]: { type: "rateLimit" } },
    });
    expect(source.store.getEmail(original)).not.toBeNull();
  });

  it("reads a null receivedAt as omitted, keeping the original's", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const original = await source.deliverRaw(RAW);
    const result = await ok([target, source], "Email/copy", {
      create: {
        c: {
          id: original,
          mailboxIds: { [target.role("inbox")]: true },
          receivedAt: null,
        },
      },
      fromAccountId: source.id,
    });
    const created = (result.created as Record<string, { id: string }>).c;
    expect(target.store.getEmail(created?.id ?? "")?.receivedAt).toBe(
      source.store.getEmail(original)?.receivedAt
    );
  });
});

describe("Email/import", () => {
  it("imports an Upload into Mailboxes with Keywords and receivedAt", async () => {
    const a = account();
    const blobId = a.blobs.upload(RAW);
    const result = await ok(a, "Email/import", {
      emails: {
        bad: { blobId: "u999", mailboxIds: { [a.role("inbox")]: true } },
        m: {
          blobId,
          keywords: { $seen: true },
          mailboxIds: { [a.role("archive")]: true },
          receivedAt: "2020-01-02T03:04:05Z",
        },
      },
    });
    const created = (result.created as Record<string, { id: string }>).m;
    expect(a.store.getEmail(created?.id ?? "")).toMatchObject({
      keywords: ["$seen"],
      receivedAt: "2020-01-02T03:04:05.000Z",
      recipients: [],
      subject: "Imported",
    });
    expect((result.notCreated as Record<string, unknown>).bad).toMatchObject({
      properties: ["blobId"],
      type: "invalidProperties",
    });
    const again = await ok(a, "Email/import", {
      emails: { m: { blobId, mailboxIds: { [a.role("inbox")]: true } } },
    });
    expect((again.notCreated as Record<string, unknown>).m).toMatchObject({
      existingId: created?.id,
      type: "alreadyExists",
    });
  });

  it("reads a null receivedAt as omitted, as meli sends it", async () => {
    const a = account();
    const blobId = a.blobs.upload(RAW);
    const result = await ok(a, "Email/import", {
      emails: {
        m: {
          blobId,
          keywords: { $draft: true, $seen: true },
          mailboxIds: { [a.role("drafts")]: true },
          receivedAt: null,
        },
      },
    });
    const created = (result.created as Record<string, { id: string }>).m;
    expect(created?.id).toBeTypeOf("string");
    expect(a.store.getEmail(created?.id ?? "")?.receivedAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T/u
    );
  });

  it("writes a message to R2 unless a root references its hash", async () => {
    const a = account();
    const inbox = { [a.role("inbox")]: true };
    const first = await ok(a, "Email/import", {
      emails: {
        m: { blobId: a.blobs.upload(RAW), mailboxIds: inbox },
        repeat: { blobId: a.blobs.upload(RAW), mailboxIds: inbox },
      },
    });
    expect(a.blobs.stored).toBe(1);
    expect(first.notCreated).toEqual({
      repeat: expect.objectContaining({ type: "alreadyExists" }),
    });
    // A hash at zero refs is written again: its row may be the cleanup row of a write that never
    // landed, with no object behind it.
    const { id } = (first.created as Record<string, { id: string }>).m ?? {};
    await ok(a, "Email/set", { destroy: [id] });
    const again = await ok(a, "Email/import", {
      emails: { m: { blobId: a.blobs.upload(RAW), mailboxIds: inbox } },
    });
    expect(Object.keys(again.created as object)).toEqual(["m"]);
    expect(a.blobs.stored).toBe(2);
  });

  it("refuses more than 50 Emails per call", async () => {
    const a = account();
    const emails = Object.fromEntries(
      Array.from({ length: 51 }, (_, i) => [
        `k${i}`,
        { blobId: "u1", mailboxIds: { [a.role("inbox")]: true } },
      ])
    );
    const [, error] = await call(a, "Email/import", { emails });
    expect(error.type).toBe("requestTooLarge");
  });
});

describe("Email/copy", () => {
  it("copies between Accounts and destroys the originals on request", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const original = await source.deliverRaw(RAW);
    const response = await request(
      [target, source],
      [
        [
          "Email/copy",
          {
            accountId: target.id,
            create: {
              c: {
                id: original,
                keywords: { $seen: true },
                mailboxIds: { [target.role("inbox")]: true },
              },
              missing: {
                id: "999",
                mailboxIds: { [target.role("inbox")]: true },
              },
            },
            fromAccountId: source.id,
            onSuccessDestroyOriginal: true,
          },
          "1",
        ],
      ]
    );
    const [copy, implicit] = response.methodResponses;
    expect(copy?.[0]).toBe("Email/copy");
    const created = (
      (copy?.[1].created ?? {}) as Record<string, { id: string }>
    ).c;
    expect(target.store.getEmail(created?.id ?? "")).toMatchObject({
      keywords: ["$seen"],
      subject: "Imported",
    });
    expect(
      ((copy?.[1].notCreated ?? {}) as Record<string, { type: string }>).missing
        ?.type
    ).toBe("notFound");
    expect(implicit).toEqual([
      "Email/set",
      expect.objectContaining({ accountId: source.id, destroyed: [original] }),
      "1",
    ]);
    expect(source.store.getEmail(original)).toBeNull();
  });

  it("answers a stale destroyFromIfInState with a stateMismatch method error", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const original = await source.deliverRaw(RAW);
    const response = await request(
      [target, source],
      [
        [
          "Email/copy",
          {
            accountId: target.id,
            create: {
              c: { id: original, mailboxIds: { [target.role("inbox")]: true } },
            },
            destroyFromIfInState: "1.0",
            fromAccountId: source.id,
            onSuccessDestroyOriginal: true,
          },
          "1",
        ],
      ]
    );
    const [copy, implicit] = response.methodResponses;
    expect(Object.keys((copy?.[1].created ?? {}) as object)).toEqual(["c"]);
    expect(implicit).toEqual(["error", { type: "stateMismatch" }, "1"]);
    expect(source.store.getEmail(original)).not.toBeNull();
  });

  it("refuses unknown and identical source Accounts", async () => {
    const a = account();
    const [, unknown] = await call(a, "Email/copy", {
      create: {},
      fromAccountId: "nope",
    });
    expect(unknown.type).toBe("fromAccountNotFound");
    const [, same] = await call(a, "Email/copy", {
      create: {},
      fromAccountId: a.id,
    });
    expect(same.type).toBe("invalidArguments");
  });
});

describe("Email/parse", () => {
  it("parses a stored message and an Upload", async () => {
    const a = account();
    const id = await a.deliverRaw(RAW);
    const blobId = `b${a.store.getEmail(id)?.blobHash}`;
    const upload = a.blobs.upload(RAW);
    const result = await ok(a, "Email/parse", {
      blobIds: [blobId, upload, "u404"],
      fetchTextBodyValues: true,
      properties: [
        "id",
        "blobId",
        "subject",
        "from",
        "messageId",
        "bodyValues",
        "textBody",
      ],
    });
    const parsed = result.parsed as Record<string, Record<string, unknown>>;
    expect(parsed[blobId]).toMatchObject({
      blobId,
      bodyValues: { 1: { value: "body text\n" } },
      from: [{ email: "ann@example.com", name: "Ann" }],
      id: null,
      messageId: ["imp@x"],
      subject: "Imported",
    });
    expect(
      ((parsed[blobId]?.textBody ?? []) as { blobId: string }[])[0]?.blobId
    ).toMatch(/^p/u);
    expect(
      ((parsed[upload]?.textBody ?? []) as { blobId: string | null }[])[0]
        ?.blobId
    ).toBeNull();
    expect(result.notFound).toEqual(["u404"]);
  });

  it("parses an attached message, giving its parts blobIds in the stored message", async () => {
    const a = account();
    const outer = [
      "From: fwd@example.com",
      "Subject: Fwd",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain",
      "",
      "see below",
      "--b",
      "Content-Type: message/rfc822",
      "",
      RAW.trimEnd(),
      "--b--",
      "",
    ].join("\r\n");
    const id = await a.deliverRaw(outer);
    const email = await ok(a, "Email/get", {
      ids: [id],
      properties: ["attachments"],
    });
    const [attached] =
      (email.list as { attachments: { blobId: string }[] }[])[0]?.attachments ??
      [];
    const blobId = attached?.blobId ?? "";
    const result = await ok(a, "Email/parse", {
      blobIds: [blobId],
      fetchTextBodyValues: true,
      properties: ["subject", "textBody", "bodyValues"],
    });
    const parsed = (result.parsed as Record<string, Record<string, unknown>>)[
      blobId
    ];
    expect(parsed?.subject).toBe("Imported");
    expect(result.notFound).toBeNull();
    expect(result.notParsable).toBeNull();
    const none = await ok(a, "Email/parse", { blobIds: ["u404"] });
    expect(none).toMatchObject({
      notFound: ["u404"],
      notParsable: null,
      parsed: null,
    });
    const [text] = (parsed?.textBody ?? []) as { blobId: string }[];
    const bytes = await a.blobs.read(text?.blobId ?? "");
    expect(new TextDecoder().decode(bytes ?? new Uint8Array())).toBe(
      "body text"
    );
  });
});

const flags = (...ids: string[]): Record<string, true> =>
  Object.fromEntries(ids.map((id) => [id, true]));

/** Applies a PatchObject's mailboxIds edits to a cached set, as a client does after `updated`. */
const patchMailboxes = (
  cached: Record<string, true>,
  patch: Record<string, unknown>
): Record<string, true> => {
  let next = new Set(Object.keys(cached));
  for (const [path, value] of Object.entries(patch)) {
    if (path === "mailboxIds") {
      next = new Set(Object.keys(value as Record<string, true>));
    } else if (path.startsWith("mailboxIds/")) {
      const id = path.slice("mailboxIds/".length);
      if (value === true) {
        next.add(id);
      } else {
        next.delete(id);
      }
    }
  }
  return flags(...next);
};

describe("Trash and Junk placement is reported (RFC 8620 §5.3)", () => {
  it("answers an update that adds Trash or Junk with the Mailboxes the Email kept", async () => {
    const a = account();
    const work = a.store.createMailbox("Work").unwrap();
    const trash = a.role("trash");
    const junk = a.role("junk");
    const inbox = a.role("inbox");
    const one = a.deliver({}, [inbox]);
    const two = a.deliver({}, [inbox, work]);
    const three = a.deliver({}, [inbox]);
    const set = await ok(a, "Email/set", {
      update: {
        [one]: { [`mailboxIds/${trash}`]: true },
        [three]: { mailboxIds: flags(inbox, trash) },
        [two]: { [`mailboxIds/${junk}`]: true },
      },
    });
    expect(set.updated).toEqual({
      [one]: { mailboxIds: flags(trash) },
      [three]: { mailboxIds: flags(trash) },
      [two]: { mailboxIds: flags(junk) },
    });
    expect(a.store.getEmail(one)?.mailboxIds).toEqual([trash]);
    expect(a.store.getEmail(two)?.mailboxIds).toEqual([junk]);
  });

  it("answers adding Inbox alone to an Email in Trash truthfully: it stays in Trash", async () => {
    const a = account();
    const trash = a.role("trash");
    const inbox = a.role("inbox");
    const id = a.deliver({}, [trash]);
    const set = await ok(a, "Email/set", {
      update: { [id]: { [`mailboxIds/${inbox}`]: true } },
    });
    expect(set.updated).toEqual({ [id]: { mailboxIds: flags(trash) } });
    expect(a.store.getEmail(id)?.mailboxIds).toEqual([trash]);
    // Removing Trash in the same patch restores it, as the patch asked: null.
    const restore = await ok(a, "Email/set", {
      update: {
        [id]: { [`mailboxIds/${inbox}`]: true, [`mailboxIds/${trash}`]: null },
      },
    });
    expect(restore.updated).toEqual({ [id]: null });
    expect(a.store.getEmail(id)?.mailboxIds).toEqual([inbox]);
  });

  it("answers null when the stored set is what the patch implies", async () => {
    const a = account();
    const work = a.store.createMailbox("Work").unwrap();
    const trash = a.role("trash");
    const inbox = a.role("inbox");
    const id = a.deliver({}, [inbox]);
    const trashed = a.deliver({}, [trash]);
    const set = await ok(a, "Email/set", {
      update: {
        [id]: { "keywords/$seen": true, [`mailboxIds/${work}`]: true },
        [trashed]: { [`mailboxIds/${trash}`]: true },
      },
    });
    expect(set.updated).toEqual({ [id]: null, [trashed]: null });
    const moved = await ok(a, "Email/set", {
      update: { [id]: { mailboxIds: flags(trash) } },
    });
    expect(moved.updated).toEqual({ [id]: null });
  });

  it("reports the kept Mailboxes in created for Email/set create, import and copy", async () => {
    const a = account();
    const trash = a.role("trash");
    const junk = a.role("junk");
    const drafts = a.role("drafts");
    const set = await ok(a, "Email/set", {
      create: {
        plain: { mailboxIds: flags(drafts), subject: "kept" },
        trashed: { mailboxIds: flags(drafts, trash), subject: "trashed" },
      },
    });
    const created = set.created as Record<string, Record<string, unknown>>;
    expect(created.trashed?.mailboxIds).toEqual(flags(trash));
    expect(created.plain).not.toHaveProperty("mailboxIds");

    const blobId = a.blobs.upload(RAW);
    const imported = await ok(a, "Email/import", {
      emails: { m: { blobId, mailboxIds: flags(a.role("archive"), junk) } },
    });
    expect(
      (imported.created as Record<string, Record<string, unknown>>).m
        ?.mailboxIds
    ).toEqual(flags(junk));

    const source = account("src", "member");
    const target = account("dst", "member");
    const original = await source.deliverRaw(RAW);
    const copied = await ok([target, source], "Email/copy", {
      create: {
        c: {
          id: original,
          mailboxIds: flags(target.role("inbox"), target.role("trash")),
        },
      },
      fromAccountId: source.id,
    });
    const copy = (copied.created as Record<string, Record<string, unknown>>).c;
    expect(copy?.mailboxIds).toEqual(flags(target.role("trash")));
    expect(target.store.getEmail(String(copy?.id))?.mailboxIds).toEqual([
      target.role("trash"),
    ]);
  });

  it("lets a client that applies its patch and then the updated entry match the server", async () => {
    const a = account();
    const work = a.store.createMailbox("Work").unwrap();
    const trash = a.role("trash");
    const junk = a.role("junk");
    const inbox = a.role("inbox");
    const id = a.deliver({}, [inbox]);
    const server = async () => {
      const [email] = (await field(
        a,
        "Email/get",
        { ids: [id], properties: ["mailboxIds"] },
        "list"
      )) as { mailboxIds: Record<string, true> }[];
      return email?.mailboxIds ?? {};
    };
    let cached = await server();
    for (const patch of [
      { [`mailboxIds/${work}`]: true },
      { [`mailboxIds/${trash}`]: true },
      { [`mailboxIds/${inbox}`]: true },
      { [`mailboxIds/${inbox}`]: true, [`mailboxIds/${trash}`]: null },
      { mailboxIds: flags(work, junk) },
      { [`mailboxIds/${junk}`]: null, [`mailboxIds/${work}`]: true },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each patch builds on the last
      const set = await ok(a, "Email/set", { update: { [id]: patch } });
      const entry = (
        set.updated as Record<string, Record<string, unknown> | null>
      )[id];
      // RFC 8620 §5.3: the entry's properties replace what the patch implied.
      cached =
        (entry?.mailboxIds as Record<string, true> | undefined) ??
        patchMailboxes(cached, patch);
      // oxlint-disable-next-line no-await-in-loop -- each patch builds on the last
      expect(cached, JSON.stringify(patch)).toEqual(await server());
    }
  });
});

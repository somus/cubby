// The Keyword cap (docs/jmap-conformance.md item E10) at 128 and 129 through Email/set create and
// update, Email/import and Email/copy.
import { describe, expect, it } from "vitest";

import { account, ok } from "./harness";

const MAX = 128;

const raw = (tag: string) =>
  `From: Ann <ann@example.com>\r\nTo: me@example.org\r\nSubject: ${tag}\r\nMessage-ID: <${tag}@x>\r\n\r\nbody\r\n`;

/** `n` distinct Keywords, plus `$Seen` beside `$seen`, which normalise to one. */
const keywords = (n: number): Record<string, true> =>
  Object.fromEntries(
    ["$seen", "$Seen", ...Array.from({ length: n - 1 }, (_, i) => `k${i}`)].map(
      (k) => [k, true]
    )
  );

const refusals = (result: Record<string, unknown>, key: string) =>
  Object.fromEntries(
    Object.entries(
      (result[key] ?? {}) as Record<
        string,
        { type: string; properties?: string[] }
      >
    ).map(([id, error]) => [id, [error.type, error.properties]])
  );

const refused = ["invalidProperties", ["keywords"]];

describe("the Keyword cap", () => {
  it("takes 128 Keywords and refuses 129 in Email/set create, Email/import and Email/copy", async () => {
    const a = account("dst", "member");
    const source = account("src", "member");
    const inbox = { [a.role("inbox")]: true };
    const created = await ok(a, "Email/set", {
      create: {
        at: { keywords: keywords(MAX), mailboxIds: inbox, subject: "at" },
        over: {
          keywords: keywords(MAX + 1),
          mailboxIds: inbox,
          subject: "over",
        },
      },
    });
    expect(Object.keys(created.created as object)).toEqual(["at"]);
    expect(refusals(created, "notCreated")).toEqual({ over: refused });

    const imported = await ok(a, "Email/import", {
      emails: {
        at: {
          blobId: a.blobs.upload(raw("import-at")),
          keywords: keywords(MAX),
          mailboxIds: inbox,
        },
        over: {
          blobId: a.blobs.upload(raw("import-over")),
          keywords: keywords(MAX + 1),
          mailboxIds: inbox,
        },
      },
    });
    expect(Object.keys(imported.created as object)).toEqual(["at"]);
    expect(refusals(imported, "notCreated")).toEqual({ over: refused });

    const at = await source.deliverRaw(raw("copy-at"));
    const over = await source.deliverRaw(raw("copy-over"));
    const copied = await ok([a, source], "Email/copy", {
      create: {
        at: { id: at, keywords: keywords(MAX), mailboxIds: inbox },
        over: { id: over, keywords: keywords(MAX + 1), mailboxIds: inbox },
      },
      fromAccountId: source.id,
    });
    expect(Object.keys(copied.created as object)).toEqual(["at"]);
    expect(refusals(copied, "notCreated")).toEqual({ over: refused });
  });

  it("refuses an Email/set update that adds a 128th Keyword other than $seen, whole or by patch", async () => {
    const a = account();
    const id = a.deliver(
      {},
      [a.role("inbox")],
      Array.from({ length: MAX - 2 }, (_, i) => `k${i}`)
    );
    const added = await ok(a, "Email/set", {
      update: { [id]: { "keywords/last": true } },
    });
    expect(added.updated).toEqual({ [id]: null });
    const patched = await ok(a, "Email/set", {
      update: { [id]: { "keywords/one-more": true } },
    });
    expect(refusals(patched, "notUpdated")).toEqual({ [id]: refused });
    const whole = await ok(a, "Email/set", {
      update: { [id]: { keywords: keywords(MAX + 1) } },
    });
    expect(refusals(whole, "notUpdated")).toEqual({ [id]: refused });
    expect(a.store.getEmail(id)?.keywords).toHaveLength(MAX - 1);
  });
});

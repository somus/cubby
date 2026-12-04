import { afterEach, expect, it } from "vitest";

import { account, ok, query } from "./harness";
import type { Account } from "./harness";

const opened: Account[] = [];
afterEach(() => {
  for (const a of opened.splice(0)) {
    a.db.close();
  }
});

it("rejects Email create, import and cross-Account copy before writing when projected storage exceeds quota", async () => {
  const source = account("source");
  const target = account("target");
  opened.push(source, target);
  target.store.writeSettings({ ...target.store.settings(), quotaSoftBytes: 1 });
  const raw = "From: sender@example.org\r\nSubject: test\r\n\r\nBody";
  const emailId = await source.deliverRaw(raw);
  const blobId = target.blobs.upload(raw);
  const mailboxIds = { [target.role("inbox")]: true };
  const created = await ok(target, "Email/set", {
    create: { e: { mailboxIds, subject: "test" } },
  });
  const imported = await ok(target, "Email/import", {
    emails: { e: { blobId, mailboxIds } },
  });
  const copied = await ok([target, source], "Email/copy", {
    create: { e: { id: emailId, mailboxIds } },
    fromAccountId: source.id,
  });
  const failure = { e: expect.objectContaining({ type: "overQuota" }) };
  expect(created.notCreated).toEqual(failure);
  expect(imported.notCreated).toEqual(failure);
  expect(copied.notCreated).toEqual(failure);
  expect(target.blobs.stored).toBe(0);
  expect(await query(target, {})).toEqual([]);
});

const message = (n: number) =>
  `From: sender@example.org\r\nSubject: m${n}\r\nMessage-ID: <m${n}@example.org>\r\n\r\nBody ${n}`;

it("stops an Email/import at the soft limit within one call, counting only new bytes", async () => {
  const a = account("batch");
  opened.push(a);
  const size = message(1).length;
  // Room for two messages and part of a third.
  a.store.writeSettings({
    ...a.store.settings(),
    quotaSoftBytes: a.store.usedBytes() + 2 * size + size / 2,
  });
  const mailboxIds = { [a.role("inbox")]: true };
  const emails = {
    e1: { blobId: a.blobs.upload(message(1)), mailboxIds },
    // A repeat adds no bytes, so it does not use up the room.
    e2: { blobId: a.blobs.upload(message(1)), mailboxIds },
    e3: { blobId: a.blobs.upload(message(2)), mailboxIds },
    e4: { blobId: a.blobs.upload(message(3)), mailboxIds },
  };
  const result = await ok(a, "Email/import", { emails });
  expect(Object.keys(result.created as object)).toEqual(["e1", "e3"]);
  expect(result.notCreated).toEqual({
    e2: expect.objectContaining({ type: "alreadyExists" }),
    e4: expect.objectContaining({ type: "overQuota" }),
  });
  expect(a.store.usedBytes()).toBeLessThanOrEqual(
    a.store.settings().quotaSoftBytes
  );
});

// RFC 8620 §5.3 and §5.4: every created, updated, destroyed (and not-) map of a /set, /copy or
// /import response, and Blob/copy's copied and notCopied, is null when it has no entries.
import { describe, expect, it } from "vitest";

import { setResponse } from "../src";
import { account, ok } from "./harness";
import type { Account } from "./harness";

const SET_KEYS = [
  "created",
  "notCreated",
  "updated",
  "notUpdated",
  "destroyed",
  "notDestroyed",
];

const nullKeys = (response: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(
    keys.map((key) => [
      key,
      Object.hasOwn(response, key) ? response[key] : "absent",
    ])
  );

describe("empty /set result maps", () => {
  it("are null in every /set method", async () => {
    const a = account();
    for (const method of [
      "Mailbox/set",
      "Email/set",
      "Identity/set",
      "EmailSubmission/set",
      "SieveScript/set",
      "VacationResponse/set",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one method at a time keeps failures readable
      const response = await ok(a, method, {});
      expect({ method, ...nullKeys(response, SET_KEYS) }).toEqual({
        method,
        ...Object.fromEntries(SET_KEYS.map((key) => [key, null])),
      });
    }
  });

  it("keep the entries that exist and null the rest", async () => {
    const a = account();
    const set = await ok(a, "Mailbox/set", {
      create: { box: { name: "Box" } },
    });
    expect(set.created).toMatchObject({ box: { id: expect.any(String) } });
    expect(nullKeys(set, SET_KEYS.slice(1))).toEqual(
      Object.fromEntries(SET_KEYS.slice(1).map((key) => [key, null]))
    );
  });

  it("are null in Email/import, Email/copy, Blob/upload and Blob/copy", async () => {
    const a = account();
    const b = account("a2");
    const imported = await ok(a, "Email/import", { emails: {} });
    expect(nullKeys(imported, ["created", "notCreated"])).toEqual({
      created: null,
      notCreated: null,
    });
    const copied = await ok([a, b], "Email/copy", {
      create: {},
      fromAccountId: "a2",
    });
    expect(nullKeys(copied, ["created", "notCreated"])).toEqual({
      created: null,
      notCreated: null,
    });
    if (a.binding.blobs) {
      a.binding.blobs.storeUpload = () =>
        Promise.resolve({ blobId: "u1", sha256: "", size: 0 });
    }
    const uploaded = await ok(a, "Blob/upload", { create: {} });
    expect(nullKeys(uploaded, ["created", "notCreated"])).toEqual({
      created: null,
      notCreated: null,
    });
    const blobs = await ok([a, b], "Blob/copy", {
      blobIds: [],
      fromAccountId: "a2",
    });
    expect(nullKeys(blobs, ["copied", "notCopied"])).toEqual({
      copied: null,
      notCopied: null,
    });
  });

  it("setResponse nulls only empty result maps and lists", () => {
    expect(
      setResponse({
        accountId: "a1",
        copied: { x: "y" },
        created: {},
        destroyed: [],
        list: [],
        notCreated: null,
        updated: { id: null },
      })
    ).toEqual({
      accountId: "a1",
      copied: { x: "y" },
      created: null,
      destroyed: null,
      list: [],
      notCreated: null,
      updated: { id: null },
    });
  });
});

/** One object from a /get. */
const getOne = async (a: Account, method: string, id: string) => {
  const result = await ok(a, method, { ids: [id] });
  return (result.list as Record<string, unknown>[])[0] ?? {};
};

describe("server-set properties in an update (RFC 8620 §5.3)", () => {
  it("are accepted when unchanged and refused when changed, for Mailbox/set", async () => {
    const a = account();
    const id = a.store.createMailbox("Box").unwrap();
    const current = await getOne(a, "Mailbox/get", id);
    const same = await ok(a, "Mailbox/set", {
      update: { [id]: { ...current, name: "Renamed" } },
    });
    expect(same.updated).toEqual({ [id]: null });
    const renamed = await getOne(a, "Mailbox/get", id);
    expect(renamed.name).toBe("Renamed");
    const changed = await ok(a, "Mailbox/set", {
      update: { [id]: { totalEmails: 52, unreadEmails: 0 } },
    });
    expect(changed.notUpdated).toMatchObject({
      [id]: { properties: ["totalEmails"], type: "invalidProperties" },
    });
  });

  it("are accepted unchanged by Email/set, Identity/set and VacationResponse/set", async () => {
    const a = account();
    const emailId = a.deliver();
    const email = await getOne(a, "Email/get", emailId);
    const emailSet = await ok(a, "Email/set", {
      update: {
        [emailId]: {
          blobId: email.blobId,
          id: emailId,
          "keywords/$seen": true,
          receivedAt: email.receivedAt,
          size: email.size,
          threadId: email.threadId,
        },
      },
    });
    expect(emailSet.updated).toEqual({ [emailId]: null });
    const moved = await ok(a, "Email/set", {
      update: { [emailId]: { size: 1 } },
    });
    expect(moved.notUpdated).toMatchObject({
      [emailId]: { type: "invalidProperties" },
    });

    a.binding.addresses = new Set(["me@example.org"]);
    const identity = await ok(a, "Identity/set", {
      create: { i: { email: "me@example.org" } },
    });
    const identityId = (identity.created as Record<string, { id: string }>).i
      ?.id as string;
    const current = await getOne(a, "Identity/get", identityId);
    const identitySet = await ok(a, "Identity/set", {
      update: { [identityId]: { ...current, name: "Me" } },
    });
    expect(identitySet.updated).toEqual({ [identityId]: null });

    const vacation = await ok(a, "VacationResponse/set", {
      update: { singleton: { id: "singleton", isEnabled: false } },
    });
    expect(vacation.updated).toEqual({ singleton: null });
  });
});

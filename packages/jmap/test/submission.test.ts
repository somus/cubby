import { parseDelivery } from "@cubby/mime";
import { Result } from "@cubby/result";
import { verifyInvariants } from "@cubby/store";
import { afterEach, describe, expect, it } from "vitest";

import { stateOf } from "../src/mail/common";
import { account, call, ok, T0 } from "./harness";
import type { Account } from "./harness";

const opened: Account[] = [];
afterEach(() => {
  for (const a of opened.splice(0)) {
    a.db.close();
  }
});
const setup = (settings: Record<string, unknown> = {}) => {
  const a = account();
  opened.push(a);
  a.db.run(
    "INSERT OR REPLACE INTO meta(key,value) VALUES ('settings_json', ?)",
    JSON.stringify({
      ...a.store.settings(),
      addresses: ["me@example.org"],
      sendingDomains: ["example.org"],
      ...settings,
    })
  );
  const identity = a.store.createIdentity({ email: "me@example.org" });
  if (identity.isErr()) {
    throw identity.error;
  }
  const reservations: [string, number][] = [];
  const releases: [string, number][] = [];
  a.binding.outbound = {
    release: (domain, count) => {
      releases.push([domain, count]);
    },
    reserve: (domain, count) => {
      reservations.push([domain, count]);
      return Result.ok();
    },
  };
  return { a, identityId: identity.value, releases, reservations };
};

const draft = (a: Account, additions = "", body = "hello") =>
  a.deliverRaw(
    `From: Me <me+tag@example.org>\r\nTo: to@example.net\r\nBcc: hidden@example.net\r\nSubject: draft\r\n${additions}\r\n${body}`,
    [a.role("drafts")],
    ["$draft"]
  );
const create = async (
  a: Account,
  emailId: string,
  identityId: string,
  extra: Record<string, unknown> = {}
) => {
  const result = await ok(a, "EmailSubmission/set", {
    create: { s: { emailId, identityId, ...extra } },
  });
  return result;
};
const createdId = (result: Record<string, unknown>): string => {
  const created = result.created as Record<string, { id: string }>;
  const id = created.s?.id;
  if (!id) {
    throw new Error(JSON.stringify(result));
  }
  return id;
};

/** A create's envelope to one recipient, with these MAIL FROM parameters. */
const held = (parameters: Record<string, string | null>) => ({
  envelope: {
    mailFrom: { email: "me@example.org", parameters },
    rcptTo: [{ email: "to@example.net", parameters: null }],
  },
});
/** The Date of the bytes a Submission sends. */
const sentDate = async (a: Account, id: string) => {
  const raw = await a.blobs.read(`b${a.store.getSubmission(id)?.mimeHash}`);
  return /^Date: (?<date>.*)$/mu.exec(
    new TextDecoder().decode(raw ?? undefined)
  )?.groups?.date;
};

describe("EmailSubmission", () => {
  it("persists reservation day and retries a failed cancellation release once", async () => {
    const { a, identityId } = setup({ undoWindowSeconds: 30 });
    const days: (string | undefined)[] = [];
    let fail = true;
    a.binding.outbound = {
      release: (_domain, _count, day) => {
        days.push(day);
        if (fail) {
          throw new Error("Directory unavailable");
        }
      },
      reserve: () => Result.ok({ day: "2026-09-30" }),
    };
    const id = createdId(await create(a, await draft(a), identityId));
    expect(a.store.getSubmission(id)?.reservationDay).toBe("2026-09-30");
    const failed = await call(a, "EmailSubmission/set", {
      update: { [id]: { undoStatus: "canceled" } },
    });
    expect(failed[1].type).toBe("serverFail");
    expect(a.store.getSubmission(id)?.reservationReleased).toBe(false);
    fail = false;
    const retry = await ok(a, "EmailSubmission/set", {
      update: { [id]: { undoStatus: "canceled" } },
    });
    expect(retry.updated).toEqual({ [id]: null });
    expect(a.store.getSubmission(id)?.reservationReleased).toBe(true);
    await ok(a, "EmailSubmission/set", {
      update: { [id]: { undoStatus: "canceled" } },
    });
    expect(days).toEqual(["2026-09-30", "2026-09-30"]);
  });

  it.each([
    { mailboxIds: {} },
    { mailboxIds: { missing: true } },
    { keywords: { "bad keyword": true } },
  ])(
    "rejects invalid onSuccess Email patches before reserving: %j",
    async (patch) => {
      const { a, identityId, reservations } = setup();
      const emailId = await draft(a);
      const result = await ok(a, "EmailSubmission/set", {
        create: { s: { emailId, identityId } },
        onSuccessUpdateEmail: { "#s": patch },
      });
      expect(result.notCreated).toEqual({
        s: expect.objectContaining({ type: "invalidProperties" }),
      });
      expect(reservations).toEqual([]);
      expect(a.store.listSubmissions()).toEqual([]);
    }
  );

  it("assembles, reserves once, enqueues, checkpoints and applies onSuccess at create", async () => {
    const { a, identityId, reservations } = setup();
    const emailId = await draft(
      a,
      "Received: private trace\r\nReturn-Path: bounce@other.example\r\nX-Keep: original\r\n"
    );
    const before = stateOf(a.store, "EmailSubmission");
    const result = await ok(a, "EmailSubmission/set", {
      create: { s: { emailId, identityId } },
      onSuccessUpdateEmail: {
        "#s": {
          [`mailboxIds/${a.role("drafts")}`]: null,
          [`mailboxIds/${a.role("sent")}`]: true,
          "keywords/$draft": null,
          "keywords/$seen": true,
        },
      },
    });
    const id = createdId(result);
    const submission = a.store.getSubmission(id);
    expect(submission?.undoStatus).toBe("final");
    expect(submission?.finalized).toBe(false);
    expect(reservations).toEqual([["example.org", 2]]);
    expect(a.store.countRecentRecipients(60_000)).toBe(2);
    expect(a.store.getEmail(emailId)?.keywords).toEqual(["$seen"]);
    const raw = await a.blobs.read(`b${submission?.mimeHash}`);
    const text = new TextDecoder().decode(raw ?? new Uint8Array());
    expect(text).not.toMatch(/^(?:Bcc|Received|Return-Path):/mu);
    expect(text).toContain("X-Keep: original");
    expect(text).toMatch(/^Message-ID: <[^>]+@example.org>/mu);
    expect(text).toContain("Date:");
    expect(
      a.db.exec<{ kind: string; payloadJson: string }>(
        "SELECT kind, payloadJson FROM jobs WHERE kind = 'send'"
      )
    ).toEqual([
      expect.objectContaining({
        kind: "send",
        payloadJson: JSON.stringify({ submissionId: id }),
      }),
    ]);
    expect(a.store.markSubmissionStarted(id).isOk()).toBe(true);
    expect(
      a.store
        .updateSubmission(id, {
          deliveryStatus: {
            "to@example.net": {
              delivered: "queued",
              displayed: "unknown",
              smtpReply: "250 accepted",
            },
          },
          providerIds: { "to@example.net": "provider@example.org" },
        })
        .isOk()
    ).toBe(true);
    expect(a.store.finalizeSubmission(id, true).isOk()).toBe(true);
    expect(a.store.getEmail(emailId)?.keywords).toEqual(["$seen"]);
    expect(a.store.getEmail(emailId)?.mailboxIds).toContain(a.role("sent"));
    const state = stateOf(a.store, "EmailSubmission");
    expect(a.store.finalizeSubmission(id, true).isOk()).toBe(true);
    expect(stateOf(a.store, "EmailSubmission")).toBe(state);
    const response1 = await ok(a, "EmailSubmission/changes", {
      sinceState: before,
    });
    expect(response1.created).toEqual([id]);
    const get = await ok(a, "EmailSubmission/get", {
      ids: [id, "missing"],
      properties: ["sendAt", "undoStatus", "deliveryStatus"],
    });
    expect(get.notFound).toEqual(["missing"]);
    expect(get.list).toEqual([
      expect.objectContaining({ id, undoStatus: "final" }),
    ]);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("strips an imported draft's padded Bcc from the send MIME and keeps it in the envelope", async () => {
    const { a, identityId } = setup();
    const blobId = a.blobs.upload(
      [
        "From: me@example.org",
        "To: to@example.net",
        `Bcc${" ".repeat(220)}: hidden@example.net`,
        `Received${"\t".repeat(220)}: from private.example`,
        "Subject: padded",
        "",
        "body",
      ].join("\r\n")
    );
    const imported = await ok(a, "Email/import", {
      emails: {
        d: {
          blobId,
          keywords: { $draft: true },
          mailboxIds: { [a.role("drafts")]: true },
        },
      },
    });
    const emailId = (imported.created as Record<string, { id: string }>).d?.id;
    expect(emailId).toBeDefined();
    const id = createdId(await create(a, emailId ?? "", identityId));
    const submission = a.store.getSubmission(id);
    expect(submission?.envelope).toMatchObject({
      rcptTo: [{ email: "to@example.net" }, { email: "hidden@example.net" }],
    });
    const raw = await a.blobs.read(`b${submission?.mimeHash}`);
    const text = new TextDecoder().decode(raw ?? new Uint8Array());
    expect(text).not.toContain("hidden@example.net");
    expect(text).not.toContain("private.example");
    expect(text).toMatch(
      /^From: me@example.org\r\nTo: to@example.net\r\nSubject: padded\r\n/u
    );
  });

  it("strips an imported draft's Bcc behind a byte order mark from the send MIME", async () => {
    const { a, identityId } = setup();
    const blobId = a.blobs.upload(
      "\uFEFFBcc: hidden@example.net\r\nFrom: me@example.org\r\nTo: to@example.net\r\nSubject: bom\r\n\r\nbody"
    );
    const imported = await ok(a, "Email/import", {
      emails: {
        d: {
          blobId,
          keywords: { $draft: true },
          mailboxIds: { [a.role("drafts")]: true },
        },
      },
    });
    const emailId = (imported.created as Record<string, { id: string }>).d?.id;
    const got = await ok(a, "Email/get", {
      ids: [emailId],
      properties: ["bcc"],
    });
    expect(got.list).toEqual([
      expect.objectContaining({
        bcc: [{ email: "hidden@example.net", name: null }],
      }),
    ]);
    const id = createdId(await create(a, emailId ?? "", identityId));
    const submission = a.store.getSubmission(id);
    expect(submission?.envelope).toMatchObject({
      rcptTo: [{ email: "to@example.net" }, { email: "hidden@example.net" }],
    });
    const raw = await a.blobs.read(`b${submission?.mimeHash}`);
    const text = new TextDecoder("utf-8", {
      fatal: false,
      ignoreBOM: true,
    }).decode(raw ?? new Uint8Array());
    expect(text).not.toContain("hidden@example.net");
    expect(text).toMatch(
      /^From: me@example.org\r\nTo: to@example.net\r\nSubject: bom\r\nMessage-ID: <[^>]+@example.org>\r\nDate: /u
    );
  });

  it("cancels during undo, releases the reservation once and tracks query changes", async () => {
    const { a, identityId, releases } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(a);
    const before = await ok(a, "EmailSubmission/query", {});
    const id = createdId(await create(a, emailId, identityId));
    const response2 = await ok(a, "EmailSubmission/query", {
      filter: { emailIds: [emailId], undoStatus: "pending" },
      sort: [{ property: "sentAt" }],
    });
    expect(response2.ids).toEqual([id]);
    const update = await ok(a, "EmailSubmission/set", {
      update: { [id]: { undoStatus: "canceled" } },
    });
    expect(update.updated).toEqual({ [id]: null });
    expect(releases).toEqual([["example.org", 2]]);
    expect(a.store.countRecentRecipients(60_000)).toBe(0);
    expect(a.store.getEmail(emailId)?.keywords).toEqual(["$draft"]);
    await ok(a, "EmailSubmission/set", {
      update: { [id]: { undoStatus: "canceled" } },
    });
    expect(releases).toHaveLength(1);
    const changes = await ok(a, "EmailSubmission/queryChanges", {
      calculateTotal: true,
      sinceQueryState: before.queryState,
    });
    expect(changes.added).toEqual([{ id, index: 0 }]);
    const destroyed = await ok(a, "EmailSubmission/set", { destroy: [id] });
    expect(destroyed.destroyed).toEqual([id]);
    expect(destroyed.newState).toBe(stateOf(a.store, "EmailSubmission"));
    const response3 = await ok(a, "EmailSubmission/changes", {
      sinceState: update.newState,
    });
    expect(response3.destroyed).toEqual([id]);
  });

  it.each([
    ["pending", 0, "final"],
    ["final", 0, "final"],
    ["pending", 30, "pending"],
    ["final", 30, "pending"],
  ] as const)(
    "ignores a client undoStatus of %s on create and sets its own (undo window %i s)",
    async (undoStatus, undoWindowSeconds, own) => {
      const { a, identityId } = setup({ undoWindowSeconds });
      const result = await create(a, await draft(a), identityId, {
        undoStatus,
      });
      expect(result.created).toEqual({
        s: expect.objectContaining({ undoStatus: own }),
      });
      expect(a.store.getSubmission(createdId(result))?.undoStatus).toBe(own);
    }
  );

  it("refuses a client undoStatus of canceled on create", async () => {
    const { a, identityId, reservations } = setup({ undoWindowSeconds: 30 });
    const result = await create(a, await draft(a), identityId, {
      undoStatus: "canceled",
    });
    expect(result.notCreated).toEqual({
      s: expect.objectContaining({
        properties: ["undoStatus"],
        type: "invalidProperties",
      }),
    });
    expect(reservations).toEqual([]);
    expect(a.store.listSubmissions()).toEqual([]);
  });

  it("refuses late cancel and active destroy, leaves a failed send in Drafts and allows sending it again", async () => {
    const { a, identityId } = setup({ undoWindowSeconds: 10 });
    const emailId = await draft(a);
    const result = await ok(a, "EmailSubmission/set", {
      create: { s: { emailId, identityId } },
      onSuccessUpdateEmail: {
        "#s": {
          [`mailboxIds/${a.role("drafts")}`]: null,
          [`mailboxIds/${a.role("sent")}`]: true,
          "keywords/$draft": null,
        },
      },
    });
    const id = createdId(result);
    expect(a.store.getEmail(emailId)?.keywords).toEqual([]);
    a.store.markSubmissionStarted(id).unwrap();
    const canceled = await ok(a, "EmailSubmission/set", {
      destroy: [id],
      update: { [id]: { undoStatus: "canceled" } },
    });
    expect(canceled.notUpdated).toEqual({
      [id]: expect.objectContaining({ type: "cannotUnsend" }),
    });
    expect(canceled.notDestroyed).toEqual({
      [id]: expect.objectContaining({ type: "forbidden" }),
    });
    a.store.finalizeSubmission(id, false).unwrap();
    expect(a.store.getEmail(emailId)?.keywords).toEqual(["$draft"]);
    expect(a.store.getEmail(emailId)?.mailboxIds).toContain(a.role("drafts"));
    expect(a.store.getSubmission(id)?.failed).toBe(true);
    const again = await create(a, emailId, identityId);
    expect(again.notCreated).toBeNull();
    const duplicate = await create(a, emailId, identityId);
    expect(duplicate.notCreated).toEqual({
      s: expect.objectContaining({
        description: "the Email has already been submitted",
        type: "invalidProperties",
      }),
    });
  });

  it.each([
    ["unknown Email", { emailId: "missing" }, "notFound"],
    ["unknown Identity", { identityId: "missing" }, "notFound"],
    ["scheduled send", { sendAt: "2027-01-01T00:00:00Z" }, "invalidProperties"],
    [
      "mailFrom",
      {
        envelope: {
          mailFrom: { email: "other@example.org" },
          rcptTo: [{ email: "to@example.net" }],
        },
      },
      "forbiddenMailFrom",
    ],
    [
      "invalid recipient",
      {
        envelope: {
          mailFrom: { email: "me@example.org" },
          rcptTo: [{ email: "bad address" }],
        },
      },
      "invalidRecipients",
    ],
    [
      "no recipients",
      { envelope: { mailFrom: { email: "me@example.org" }, rcptTo: [] } },
      "noRecipients",
    ],
    [
      "too many recipients",
      {
        envelope: {
          mailFrom: { email: "me@example.org" },
          rcptTo: Array.from({ length: 51 }, (_, i) => ({
            email: `to${i}@example.net`,
          })),
        },
      },
      "tooManyRecipients",
    ],
  ])("rejects %s", async (_name, extra, type) => {
    const { a, identityId, reservations } = setup();
    const emailId = await draft(a);
    const response4 = await create(a, emailId, identityId, extra);
    expect(response4.notCreated).toEqual({
      s: expect.objectContaining({ type }),
    });
    expect(reservations).toEqual([]);
    expect(a.store.listSubmissions()).toEqual([]);
  });

  it.each([
    [{ sendingSuspended: true }, "forbiddenToSend"],
    [{ sendingDomains: [] }, "forbiddenFrom"],
    // The Identity's Address moved to another Account.
    [{ addresses: ["other@example.org"] }, "forbiddenFrom"],
    [{ outboundBudgetPerDay: 1 }, "rateLimit"],
    [{ burstPerMinute: 1 }, "rateLimit"],
  ])("enforces cached settings %j", async (settings, type) => {
    const { a, identityId, reservations } = setup(settings);
    const response5 = await create(a, await draft(a), identityId);
    expect(response5.notCreated).toEqual({
      s: expect.objectContaining({ type }),
    });
    expect(reservations).toEqual([]);
  });

  it("enforces reader role, state, patch properties and required reservation hook", async () => {
    const { a, identityId } = setup();
    const emailId = await draft(a);
    a.binding.role = "reader";
    const response6 = await call(a, "EmailSubmission/set", {
      create: { s: { emailId, identityId } },
    });
    expect(response6[1].type).toBe("accountReadOnly");
    a.binding.role = "member";
    const response7 = await call(a, "EmailSubmission/set", {
      ifInState: "stale",
    });
    expect(response7[1].type).toBe("stateMismatch");
    const id = createdId(await create(a, emailId, identityId));
    const response8 = await ok(a, "EmailSubmission/set", {
      update: { [id]: { emailId } },
    });
    expect(response8.notUpdated).toEqual({
      [id]: expect.objectContaining({ type: "invalidProperties" }),
    });
    delete a.binding.outbound;
    const response9 = await call(a, "EmailSubmission/set", {
      create: { s: { emailId, identityId } },
    });
    expect(response9[1].type).toBe("serverFail");
  });

  it("propagates Domain/server limits and releases a successful reservation after a storage fault", async () => {
    const { a, identityId, releases } = setup();
    const emailId = await draft(a);
    a.binding.outbound = {
      release: () => {},
      reserve: () =>
        Result.err({ description: "Domain budget", type: "rateLimit" }),
    };
    const response10 = await create(a, emailId, identityId);
    expect(response10.notCreated).toEqual({
      s: expect.objectContaining({
        description: "Domain budget",
        type: "rateLimit",
      }),
    });
    a.binding.outbound = {
      release: (domain, count) => {
        releases.push([domain, count]);
      },
      reserve: () => Result.ok(),
    };
    a.blobs.storeMessage = () => Promise.reject(new Error("R2 unavailable"));
    const response11 = await call(a, "EmailSubmission/set", {
      create: { s: { emailId, identityId } },
    });
    expect(response11[1].type).toBe("serverFail");
    expect(releases).toEqual([["example.org", 2]]);
    expect(a.store.listSubmissions()).toEqual([]);
  });

  it("rejects oversized MIME without mutating the draft, and links the largest attachment when opted in", async () => {
    const { a, identityId } = setup();
    a.binding.shareBaseUrl = "https://mail.example.org";
    const copies: string[] = [];
    a.binding.blobs = {
      ...a.blobs,
      copyToShare: async (blobId) => {
        expect(await a.blobs.read(blobId)).not.toBeNull();
        copies.push(blobId);
      },
    };
    const raw =
      `From: me@example.org\r\nTo: to@example.net\r\nSubject: attachment\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=files\r\n\r\n` +
      `--files\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHere is the file.\r\n` +
      `--files\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=large.bin\r\n\r\n${"x".repeat(6 * 1024 * 1024)}\r\n--files--\r\n`;
    const emailId = await a.deliverRaw(raw, [a.role("drafts")], ["$draft"]);
    const failed = await create(a, emailId, identityId);
    expect(failed.notCreated).toEqual({
      s: expect.objectContaining({
        maxSize: 5 * 1024 * 1024 - 16 * 1024,
        type: "tooLarge",
      }),
    });
    expect(a.store.getEmail(emailId)).not.toBeNull();
    expect(a.store.listShares()).toEqual([]);
    const id = createdId(
      await create(a, emailId, identityId, {
        "urn:cubby:ext:linkLargeAttachments": true,
      })
    );
    const submission = a.store.getSubmission(id);
    expect(submission?.emailId).not.toBe(emailId);
    expect(a.store.getEmail(emailId)).toBeNull();
    expect(copies).toHaveLength(1);
    const final = await a.blobs.read(`b${submission?.mimeHash}`);
    expect(final?.length).toBeLessThanOrEqual(5 * 1024 * 1024 - 16 * 1024);
    const parsed = parseDelivery(
      final ?? new Uint8Array(),
      { from: null, to: null },
      "final",
      new Date(T0).toISOString()
    );
    expect(parsed.ftsText).toContain("https://mail.example.org/s/");
    expect(parsed.ftsText).toContain("large.bin");
    expect(parsed.hasAttachment).toBe(false);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("rejects bad query arguments and computes filtered query changes", async () => {
    const { a, identityId } = setup({ undoWindowSeconds: 30 });
    const id = createdId(await create(a, await draft(a), identityId));
    const query = await ok(a, "EmailSubmission/query", {
      filter: { undoStatus: "pending" },
    });
    await ok(a, "EmailSubmission/set", {
      update: { [id]: { undoStatus: "canceled" } },
    });
    const changes = await ok(a, "EmailSubmission/queryChanges", {
      filter: { undoStatus: "pending" },
      sinceQueryState: query.queryState,
    });
    expect(changes.removed).toEqual([id]);
    expect(changes.added).toEqual([]);
    const response12 = await call(a, "EmailSubmission/query", {
      filter: { unsupported: true },
    });
    expect(response12[1].type).toBe("unsupportedFilter");
    const response13 = await call(a, "EmailSubmission/query", {
      sort: [{ property: "unsupported" }],
    });
    expect(response13[1].type).toBe("unsupportedSort");
    const response14 = await call(a, "EmailSubmission/query", {
      anchor: "missing",
    });
    expect(response14[1].type).toBe("anchorNotFound");
    const response15 = await call(a, "EmailSubmission/queryChanges", {
      sinceQueryState: "99.0",
    });
    expect(response15[1].type).toBe("cannotCalculateChanges");
  });

  it("cancels a held Submission before its release without releasing a reservation", async () => {
    const { a, identityId, releases, reservations } = setup();
    const emailId = await draft(a);
    const { id } = a.store
      .createSubmission({
        emailId,
        envelope: {
          mailFrom: {
            email: "me@example.org",
            parameters: { HOLDFOR: "3600" },
          },
          rcptTo: [{ email: "to@example.net", parameters: null }],
        },
        holdUntil: T0 + 3_600_000,
        identityId,
        mimeHash: "held-mime",
        mimeSize: 10,
        origin: "jmap",
        recipients: ["to@example.net"],
        threadId: a.store.getEmail(emailId)?.threadId ?? "",
        undoWindowSeconds: 0,
      })
      .unwrap();
    const update = await ok(a, "EmailSubmission/set", {
      update: { [id]: { undoStatus: "canceled" } },
    });
    expect(update.updated).toEqual({ [id]: null });
    expect(reservations).toEqual([]);
    expect(releases).toEqual([]);
    expect(a.store.getSubmission(id)).toMatchObject({
      reservationReleased: true,
      reserved: false,
      undoStatus: "canceled",
    });
  });

  it("shows no SMTP Submission: get, query, update and destroy answer as if it did not exist", async () => {
    const { a, identityId } = setup();
    const state = stateOf(a.store, "EmailSubmission");
    const { id } = a.store
      .createSubmission({
        emailId: null,
        envelope: { mailFrom: { email: "me@example.org" }, rcptTo: [] },
        holdUntil: T0 + 3_600_000,
        identityId,
        mimeHash: "smtp-mime",
        mimeSize: 10,
        origin: "smtp",
        recipients: ["to@example.net"],
        threadId: null,
        undoWindowSeconds: 0,
      })
      .unwrap();
    expect(stateOf(a.store, "EmailSubmission")).toBe(state);
    expect(await ok(a, "EmailSubmission/get", { ids: [id] })).toMatchObject({
      list: [],
      notFound: [id],
    });
    expect(await ok(a, "EmailSubmission/get", {})).toMatchObject({ list: [] });
    expect(
      await ok(a, "EmailSubmission/query", { calculateTotal: true })
    ).toMatchObject({ ids: [], total: 0 });
    const set = await ok(a, "EmailSubmission/set", {
      destroy: [id],
      update: { [id]: { undoStatus: "canceled" } },
    });
    expect(set.notUpdated).toEqual({ [id]: { type: "notFound" } });
    expect(set.notDestroyed).toEqual({ [id]: { type: "notFound" } });
    expect(a.store.getSubmission(id)?.undoStatus).toBe("pending");
  });

  describe("send later (FUTURERELEASE)", () => {
    const HOUR = 3_600_000;
    const DRAFT_DATE = "Date: Mon, 28 Sep 2026 08:00:00 +0000\r\n";

    it("holds a send for HOLDFOR or HOLDUNTIL, in any case, dated its release, with nothing reserved", async () => {
      const { a, identityId, reservations } = setup();
      const emailId = await draft(a, DRAFT_DATE);
      const result = await create(
        a,
        emailId,
        identityId,
        held({ holdFor: "3600" })
      );
      const id = createdId(result);
      expect(result.created).toEqual({
        s: expect.objectContaining({
          sendAt: "2026-10-01T01:00:00Z",
          undoStatus: "pending",
        }),
      });
      expect(reservations).toEqual([]);
      expect(a.store.countRecentRecipients(60_000)).toBe(0);
      expect(a.store.getSubmission(id)).toMatchObject({
        held: true,
        reserved: false,
        sendAt: T0 + HOUR,
      });
      // The sent bytes carry the release time; the Sent copy keeps the draft's own Date.
      expect(await sentDate(a, id)).toBe("Thu, 1 Oct 2026 01:00:00 +0000");
      const email = a.store.getEmail(emailId);
      expect(
        new TextDecoder().decode(
          (await a.blobs.read(`b${email?.blobHash}`)) ?? undefined
        )
      ).toContain(DRAFT_DATE);
      // Bulwark lists scheduled mail as pending Submissions with a sendAt; the envelope is as given.
      const listed = await ok(a, "EmailSubmission/query", {
        filter: { undoStatus: "pending" },
      });
      expect(listed.ids).toEqual([id]);
      const got = await ok(a, "EmailSubmission/get", {
        ids: [id],
        properties: ["envelope", "sendAt", "undoStatus"],
      });
      expect(got.list).toEqual([
        {
          envelope: {
            mailFrom: {
              email: "me@example.org",
              parameters: { holdFor: "3600" },
            },
            rcptTo: [{ email: "to@example.net", parameters: null }],
          },
          id,
          sendAt: "2026-10-01T01:00:00Z",
          undoStatus: "pending",
        },
      ]);

      const until = await create(
        a,
        await draft(a),
        identityId,
        held({ HOLDUNTIL: "2026-10-01T03:30:00+01:00" })
      );
      expect(until.created).toEqual({
        s: expect.objectContaining({ sendAt: "2026-10-01T02:30:00Z" }),
      });
    });

    it("releases at the later of the hold and the undo window", async () => {
      const { a, identityId } = setup({ undoWindowSeconds: 120 });
      const result = await create(
        a,
        await draft(a),
        identityId,
        held({ HOLDFOR: "60" })
      );
      expect(result.created).toEqual({
        s: expect.objectContaining({
          sendAt: "2026-10-01T00:02:00Z",
          undoStatus: "pending",
        }),
      });
    });

    it("reschedules as Bulwark 1.17 does: cancel the held send, then hold the Email again", async () => {
      const { a, identityId } = setup();
      const emailId = await draft(a);
      const first = createdId(
        await create(a, emailId, identityId, held({ HOLDFOR: "3600" }))
      );
      // Bulwark 1.16 created the second first, which one active Submission per Email refuses.
      const early = await create(
        a,
        emailId,
        identityId,
        held({ HOLDFOR: "7200" })
      );
      expect(early.notCreated).toEqual({
        s: expect.objectContaining({ type: "invalidProperties" }),
      });
      await ok(a, "EmailSubmission/set", {
        update: { [first]: { undoStatus: "canceled" } },
      });
      const result = await create(
        a,
        emailId,
        identityId,
        held({ HOLDFOR: "7200" })
      );
      expect(result.created).toEqual({
        s: expect.objectContaining({
          sendAt: "2026-10-01T02:00:00Z",
          undoStatus: "pending",
        }),
      });
    });

    it("sends at once, reserving as usual, for a HOLDUNTIL already past", async () => {
      const { a, identityId, reservations } = setup();
      const emailId = await draft(a, DRAFT_DATE);
      const result = await create(
        a,
        emailId,
        identityId,
        held({ HOLDUNTIL: "2026-09-30T23:00:00Z" })
      );
      const id = createdId(result);
      expect(result.created).toEqual({
        s: expect.objectContaining({
          sendAt: "2026-10-01T00:00:00Z",
          undoStatus: "final",
        }),
      });
      expect(reservations).toEqual([["example.org", 1]]);
      expect(a.store.getSubmission(id)?.held).toBe(false);
      expect(await sentDate(a, id)).toBe("Mon, 28 Sep 2026 08:00:00 +0000");
    });

    it.each([
      [
        "both hold parameters",
        { HOLDFOR: "60", HOLDUNTIL: "2026-10-02T00:00:00Z" },
        "only one of HOLDFOR and HOLDUNTIL may be given",
      ],
      [
        "a hold past the maximum",
        { HOLDFOR: "2592001" },
        "Requested hold time exceeds maximum of 2592000 seconds",
      ],
      [
        "a HOLDUNTIL past the maximum",
        { HOLDUNTIL: "2026-10-31T00:00:01Z" },
        "Requested hold time exceeds maximum of 2592000 seconds",
      ],
      [
        "a malformed HOLDFOR",
        { HOLDFOR: "soon" },
        "HOLDFOR must be a whole number of seconds from 1 to 999999999",
      ],
      [
        "another MAIL FROM parameter",
        { HOLDFOR: "60", RET: "HDRS" },
        "SMTP parameter RET is not supported; only HOLDFOR or HOLDUNTIL on mailFrom",
      ],
    ])("refuses %s on the envelope", async (_name, parameters, description) => {
      const { a, identityId, reservations } = setup();
      const result = await create(
        a,
        await draft(a),
        identityId,
        held(parameters)
      );
      expect(result.notCreated).toEqual({
        s: { description, properties: ["envelope"], type: "invalidProperties" },
      });
      expect(reservations).toEqual([]);
      expect(a.store.listSubmissions()).toEqual([]);
    });

    it("refuses a recipient parameter, and any hold when the Operator turned send later off", async () => {
      const { a, identityId } = setup({ maxDelayedSendSeconds: 0 });
      const off = await create(
        a,
        await draft(a),
        identityId,
        held({ HOLDFOR: "60" })
      );
      expect(off.notCreated).toEqual({
        s: {
          description: "FUTURERELEASE is not offered: maxDelayedSend is 0",
          properties: ["envelope"],
          type: "invalidProperties",
        },
      });
      const notify = await create(a, await draft(a), identityId, {
        envelope: {
          mailFrom: { email: "me@example.org", parameters: null },
          rcptTo: [
            { email: "to@example.net", parameters: { NOTIFY: "SUCCESS" } },
          ],
        },
      });
      expect(notify.notCreated).toEqual({
        s: expect.objectContaining({
          description:
            "SMTP parameter NOTIFY is not supported; only HOLDFOR or HOLDUNTIL on mailFrom",
          type: "invalidProperties",
        }),
      });
    });

    it("answers overQuota for held mail past the soft limit", async () => {
      const { a, identityId } = setup();
      const emailId = await draft(a);
      a.store.writeSettings({
        ...a.store.settings(),
        quotaSoftBytes: a.store.usage().usedBytes + 10,
      });
      const result = await create(
        a,
        emailId,
        identityId,
        held({ HOLDFOR: "60" })
      );
      expect(result.notCreated).toEqual({
        s: {
          description: "storage quota exceeded; held mail counts against it",
          type: "overQuota",
        },
      });
    });
  });
});

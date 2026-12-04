import { parseDelivery } from "@cubby/mime";
import { Result } from "@cubby/result";
import { verifyInvariants } from "@cubby/store";
import { afterEach, describe, expect, it } from "vitest";

import { stateOf } from "../src/mail/common";
import { account, call, config, ok, request, T0, USING } from "./harness";
import type { Account } from "./harness";

const DAY = 86_400_000;
const opened: Account[] = [];
afterEach(() => {
  for (const a of opened.splice(0)) {
    a.db.close();
  }
});

const setup = (settings: Record<string, unknown> = {}) => {
  const a = account();
  opened.push(a);
  a.store.writeSettings({
    ...a.store.settings(),
    addresses: ["me@example.org"],
    sendingDomains: ["example.org"],
    ...settings,
  });
  const identityId = a.store
    .createIdentity({ email: "me@example.org" })
    .unwrap();
  const reservations: [string, number][] = [];
  const releases: [string, number][] = [];
  const logs: [string, Record<string, unknown>][] = [];
  a.binding.log = (event, fields) => {
    logs.push([event, fields]);
  };
  a.binding.outbound = {
    release: (domain, count) => {
      releases.push([domain, count]);
    },
    reserve: (domain, count) => {
      reservations.push([domain, count]);
      return Result.ok({ day: "2026-10-01" });
    },
  };
  return { a, identityId, logs, releases, reservations };
};

const draft = (a: Account, headers: string, body = "hello") =>
  a.deliverRaw(`${headers}\r\n\r\n${body}`, [a.role("drafts")], ["$draft"]);

const submit = (
  a: Account,
  emailId: string,
  identityId: string,
  extra: Record<string, unknown> = {},
  args: Record<string, unknown> = {}
) =>
  ok(a, "EmailSubmission/set", {
    create: { s: { emailId, identityId, ...extra } },
    ...args,
  });

const createdId = (result: Record<string, unknown>): string => {
  const id = (result.created as Record<string, { id: string }>).s?.id;
  if (!id) {
    throw new Error(JSON.stringify(result));
  }
  return id;
};

const notCreatedType = async (
  a: Account,
  identityId: string,
  headers: string
): Promise<string | null> => {
  const emailId = await draft(a, headers);
  const result = await submit(a, emailId, identityId);
  const error = (result.notCreated as Record<string, { type: string }> | null)
    ?.s;
  return error?.type ?? null;
};

const text = (bytes: Uint8Array | null): string =>
  new TextDecoder().decode(bytes ?? new Uint8Array());

const refusedCreate = async (headers: string, extra = {}) => {
  const { a, identityId, reservations } = setup();
  const emailId = await draft(a, headers);
  const result = await submit(a, emailId, identityId, extra);
  expect(reservations).toEqual([]);
  return (
    result.notCreated as Record<string, { type: string; properties?: string[] }>
  ).s;
};

describe("headers the parser reads only in part", () => {
  it("refuses a header past the budget with invalidEmail naming headers", async () => {
    // A second From after the cut would be sent but never checked.
    const error = await refusedCreate(
      `From: me@example.org\r\nTo: to@example.net\r\n${"X-Pad: x\r\n".repeat(1100)}From: ceo@example.org`
    );
    expect(error).toMatchObject({
      properties: ["headers"],
      type: "invalidEmail",
    });
  });

  it("refuses a To past the address cap when the envelope comes from it", async () => {
    const names = Array.from(
      { length: 50 },
      (_, i) => `"${"n".repeat(1400)} ${i}" <r${i}@example.net>`
    ).join(", ");
    const headers = `From: me@example.org\r\nTo: ${names}`;
    expect(await refusedCreate(headers)).toMatchObject({
      properties: ["to"],
      type: "invalidEmail",
    });
  });

  it("sends such a To when the envelope is given", async () => {
    const { a, identityId } = setup();
    const names = Array.from(
      { length: 50 },
      (_, i) => `"${"n".repeat(1400)} ${i}" <r${i}@example.net>`
    ).join(", ");
    const emailId = await draft(a, `From: me@example.org\r\nTo: ${names}`);
    const result = await submit(a, emailId, identityId, {
      envelope: {
        mailFrom: { email: "me@example.org" },
        rcptTo: [{ email: "r0@example.net" }],
      },
    });
    createdId(result);
  });
});

describe("From, Sender and Resent-* checks", () => {
  it.each([
    ["two angle-addrs", "From: <me@example.org> <ceo@example.org>"],
    ["two bare addresses", "From: me@example.org ceo@example.org"],
    ["an address list", "From: me@example.org, ceo@example.org"],
    ["a group", "From: team: me@example.org;"],
    ["two From fields", "From: me@example.org\r\nFrom: ceo@example.org"],
    ["another domain via a tag", "From: me+x@evil.example"],
    ["a suffix domain", "From: me@example.org.evil"],
    ["another local part", "From: ceo@example.org"],
    [
      "a Sender of someone else",
      "From: me@example.org\r\nSender: ceo@example.org",
    ],
    [
      "two Sender fields",
      "From: me@example.org\r\nSender: me@example.org\r\nSender: me@example.org",
    ],
    [
      "a Resent-From of someone else",
      "From: me@example.org\r\nResent-From: ceo@example.org",
    ],
    [
      "a Resent-Sender of someone else",
      "From: me@example.org\r\nResent-Sender: ceo@example.org",
    ],
    [
      "a Resent-From list",
      "From: me@example.org\r\nResent-From: me@example.org, ceo@example.org",
    ],
  ])("refuses %s with forbiddenFrom", async (_name, headers) => {
    const { a, identityId, reservations } = setup();
    expect(
      await notCreatedType(a, identityId, `${headers}\r\nTo: to@example.net`)
    ).toBe("forbiddenFrom");
    expect(reservations).toEqual([]);
  });

  it.each([
    [
      "an encoded-word display name",
      "From: =?utf-8?B?SsO2cmc=?= <me@example.org>",
    ],
    ["a +tag subaddress", "From: Me <Me+news@Example.org>"],
    ["a comment", "From: me@example.org (work)"],
    [
      "matching Sender and Resent-*",
      "From: me@example.org\r\nSender: me+s@example.org\r\nResent-From: me@example.org\r\nResent-Sender: me@example.org",
    ],
  ])("accepts %s", async (_name, headers) => {
    const { a, identityId } = setup();
    expect(
      await notCreatedType(a, identityId, `${headers}\r\nTo: to@example.net`)
    ).toBeNull();
  });

  it("defaults mailFrom to the Sender, else the From", async () => {
    const { a, identityId } = setup();
    const withSender = await draft(
      a,
      "From: me@example.org\r\nSender: me+bot@example.org\r\nTo: to@example.net"
    );
    const id = createdId(await submit(a, withSender, identityId));
    expect(a.store.getSubmission(id)?.envelope).toMatchObject({
      mailFrom: { email: "me+bot@example.org" },
    });
    const plain = await draft(
      a,
      "From: Me <me+tag@example.org>\r\nTo: x@example.net"
    );
    const second = createdId(await submit(a, plain, identityId));
    expect(a.store.getSubmission(second)?.envelope).toMatchObject({
      mailFrom: { email: "me+tag@example.org" },
    });
  });

  it("refuses a mismatched envelope mailFrom with forbiddenMailFrom and never substitutes it", async () => {
    const { a, identityId } = setup();
    const emailId = await draft(
      a,
      "From: me@example.org\r\nTo: to@example.net"
    );
    const result = await submit(a, emailId, identityId, {
      envelope: {
        mailFrom: { email: "me@example.org.evil" },
        rcptTo: [{ email: "to@example.net" }],
      },
    });
    expect(result.notCreated).toEqual({
      s: expect.objectContaining({ type: "forbiddenMailFrom" }),
    });
  });

  it("names the Domain when it is not ready for sending", async () => {
    const { a, identityId } = setup({ sendingDomains: [] });
    const emailId = await draft(
      a,
      "From: me@example.org\r\nTo: to@example.net"
    );
    const result = await submit(a, emailId, identityId);
    expect(result.notCreated).toEqual({
      s: expect.objectContaining({
        description: "example.org is not ready for sending",
        type: "forbiddenFrom",
      }),
    });
  });
});

describe("recipients", () => {
  it("deduplicates rcptTo case-insensitively and lowercases it before counting and sending", async () => {
    const { a, identityId, reservations } = setup();
    const emailId = await draft(
      a,
      "From: me@example.org\r\nTo: to@example.net"
    );
    const id = createdId(
      await submit(a, emailId, identityId, {
        envelope: {
          mailFrom: { email: "me@example.org" },
          rcptTo: [
            { email: "To@Example.NET" },
            { email: "to@example.net" },
            { email: "Other@example.net" },
          ],
        },
      })
    );
    expect(reservations).toEqual([["example.org", 2]]);
    const submission = a.store.getSubmission(id);
    expect(submission?.recipients).toEqual([
      "to@example.net",
      "other@example.net",
    ]);
    expect(submission?.envelope).toMatchObject({
      rcptTo: [{ email: "to@example.net" }, { email: "other@example.net" }],
    });
    expect(a.store.countRecentRecipients(60_000)).toBe(2);
  });

  it("accumulates the budget across creates in one call and names when to retry", async () => {
    const { a, identityId, reservations } = setup({ burstPerMinute: 3 });
    const one = await draft(
      a,
      "From: me@example.org\r\nTo: a@example.net, b@example.net"
    );
    const two = await draft(
      a,
      "From: me@example.org\r\nTo: c@example.net, d@example.net"
    );
    const result = await ok(a, "EmailSubmission/set", {
      create: {
        one: { emailId: one, identityId },
        two: { emailId: two, identityId },
      },
    });
    expect(Object.keys(result.created as object)).toEqual(["one"]);
    expect(result.notCreated).toEqual({
      two: {
        description: `Account recipient burst limit of 3 exceeded; retry after ${new Date(T0 + 60_000).toISOString()}`,
        type: "rateLimit",
      },
    });
    expect(reservations).toEqual([["example.org", 2]]);
  });

  it("releases the reservation when the store refuses the budget after reserving", async () => {
    const { a, identityId, releases } = setup({ burstPerMinute: 2 });
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    a.binding.outbound = {
      release: (domain, count) => {
        releases.push([domain, count]);
      },
      reserve: () => {
        // Another send lands between the pre-check and the commit.
        a.store.recordSend("x@example.net");
        a.store.recordSend("y@example.net");
        return Result.ok({ day: "2026-10-01" });
      },
    };
    const result = await submit(a, emailId, identityId);
    expect(result.notCreated).toEqual({
      s: expect.objectContaining({ type: "rateLimit" }),
    });
    expect(releases).toEqual([["example.org", 1]]);
    expect(a.store.listSubmissions()).toEqual([]);
  });

  it("refuses at create time while suspended, checked again by the store", async () => {
    const { a, identityId, releases } = setup();
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    a.binding.outbound = {
      release: (domain, count) => {
        releases.push([domain, count]);
      },
      reserve: () => {
        a.store.writeSettings({
          ...a.store.settings(),
          sendingSuspended: true,
        });
        return Result.ok({ day: "2026-10-01" });
      },
    };
    const result = await submit(a, emailId, identityId);
    expect(result.notCreated).toEqual({
      s: expect.objectContaining({ type: "forbiddenToSend" }),
    });
    expect(releases).toEqual([["example.org", 1]]);
  });
});

describe("resubmission", () => {
  it("sends again after a cancel", async () => {
    const { a, identityId } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const first = createdId(await submit(a, emailId, identityId));
    await ok(a, "EmailSubmission/set", {
      update: { [first]: { undoStatus: "canceled" } },
    });
    const second = createdId(await submit(a, emailId, identityId));
    expect(second).not.toBe(first);
    expect(a.store.getSubmission(second)?.undoStatus).toBe("pending");
  });

  it("sends again after every recipient failed", async () => {
    const { a, identityId } = setup();
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const first = createdId(await submit(a, emailId, identityId));
    a.store.markSubmissionStarted(first).unwrap();
    a.store.finalizeSubmission(first, false).unwrap();
    const second = createdId(await submit(a, emailId, identityId));
    expect(a.store.getSubmission(second)?.failed).toBe(false);
  });
});

/** The usual client patch: Drafts to Sent, `$draft` cleared, `$seen` set. */
const toSent = (a: Account) => ({
  [`mailboxIds/${a.role("drafts")}`]: null,
  [`mailboxIds/${a.role("sent")}`]: true,
  "keywords/$draft": null,
  "keywords/$seen": true,
});
/** Keywords and Mailboxes. */
const placed = (a: Account, emailId: string) => {
  const email = a.store.getEmail(emailId);
  return email
    ? {
        keywords: email.keywords.toSorted(),
        mailboxIds: email.mailboxIds,
      }
    : null;
};
const sendWithPatch = async (
  a: Account,
  emailId: string,
  identityId: string,
  onSuccess: Record<string, unknown>
) => {
  const emailState = stateOf(a.store, "Email");
  const response = await request(a, [
    [
      "EmailSubmission/set",
      {
        accountId: a.id,
        create: { s: { emailId, identityId } },
        ...onSuccess,
      },
      "c0",
    ],
  ]);
  const [submission, implicit] = response.methodResponses;
  return {
    emailState,
    id: createdId(submission?.[1] ?? {}),
    implicit,
    responses: response.methodResponses,
  };
};

describe("onSuccess effects", () => {
  it("applies onSuccessUpdateEmail at create and answers the implicit Email/set in the same response", async () => {
    const { a, identityId } = setup();
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const { emailState, id, implicit, responses } = await sendWithPatch(
      a,
      emailId,
      identityId,
      { onSuccessUpdateEmail: { "#s": toSent(a) } }
    );
    expect(responses).toHaveLength(2);
    expect(implicit).toEqual([
      "Email/set",
      {
        accountId: a.id,
        created: null,
        destroyed: null,
        newState: stateOf(a.store, "Email"),
        notCreated: null,
        notDestroyed: null,
        notUpdated: null,
        oldState: emailState,
        updated: { [emailId]: null },
      },
      "c0",
    ]);
    expect(placed(a, emailId)).toEqual({
      keywords: ["$seen"],
      mailboxIds: [a.role("sent")],
    });
    // A final send leaves the Email as the update left it.
    a.store.markSubmissionStarted(id).unwrap();
    a.store.finalizeSubmission(id, true).unwrap();
    expect(placed(a, emailId)).toEqual({
      keywords: ["$seen"],
      mailboxIds: [a.role("sent")],
    });
    expect(a.store.getSubmission(id)?.onSuccessApplied).toBe(true);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("answers the Mailboxes kept when onSuccessUpdateEmail adds Trash (RFC 8620 §5.3)", async () => {
    const { a, identityId } = setup();
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const trash = a.role("trash");
    const { implicit } = await sendWithPatch(a, emailId, identityId, {
      onSuccessUpdateEmail: {
        "#s": { ...toSent(a), [`mailboxIds/${trash}`]: true },
      },
    });
    expect(implicit?.[1]?.updated).toEqual({
      [emailId]: { mailboxIds: { [trash]: true } },
    });
    expect(placed(a, emailId)?.mailboxIds).toEqual([trash]);
  });

  it("refuses a send whose onSuccessUpdateEmail only removes Drafts, leaving the draft in Drafts", async () => {
    // With no All Mail Mailbox, removing the only Mailbox would leave mailboxIds empty (RFC 8621
    // §4.1.1). The patch is checked before anything commits, so nothing is sent.
    const { a, identityId, reservations } = setup();
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const response = await request(a, [
      [
        "EmailSubmission/set",
        {
          accountId: a.id,
          create: { s: { emailId, identityId } },
          onSuccessUpdateEmail: {
            "#s": {
              [`mailboxIds/${a.role("drafts")}`]: null,
              "keywords/$draft": null,
            },
          },
        },
        "c0",
      ],
    ]);
    expect(response.methodResponses).toHaveLength(1);
    expect(response.methodResponses[0]?.[1]).toMatchObject({
      created: null,
      notCreated: { s: { type: "invalidProperties" } },
    });
    expect(a.store.listSubmissions()).toEqual([]);
    expect(reservations).toEqual([]);
    expect(placed(a, emailId)).toEqual({
      keywords: ["$draft"],
      mailboxIds: [a.role("drafts")],
    });
  });

  it("undo returns the draft to Drafts", async () => {
    const { a, identityId, logs } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const { id } = await sendWithPatch(a, emailId, identityId, {
      onSuccessUpdateEmail: { "#s": toSent(a) },
    });
    expect(a.store.getSubmission(id)?.undoStatus).toBe("pending");
    expect(placed(a, emailId)?.mailboxIds).toEqual([a.role("sent")]);
    const response = await request(a, [
      [
        "EmailSubmission/set",
        { accountId: a.id, update: { [id]: { undoStatus: "canceled" } } },
        "c",
      ],
    ]);
    const [canceled, implicit] = response.methodResponses;
    expect(canceled?.[1].updated).toEqual({ [id]: null });
    // The revert is in the implicit Email/set.
    expect(implicit?.[0]).toBe("Email/set");
    expect(implicit?.[1]).toMatchObject({
      created: null,
      updated: { [emailId]: null },
    });
    expect(placed(a, emailId)).toEqual({
      keywords: ["$draft"],
      mailboxIds: [a.role("drafts")],
    });
    expect(logs).toEqual([]);
    // The draft can be sent again.
    const again = await submit(a, emailId, identityId);
    expect(again.notCreated).toBeNull();
  });

  it("undo leaves an Email the client changed after the send", async () => {
    const { a, identityId, logs } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const archive = a.store.createMailbox("Archive me").unwrap();
    const { id } = await sendWithPatch(a, emailId, identityId, {
      onSuccessUpdateEmail: { "#s": toSent(a) },
    });
    await ok(a, "Email/set", {
      update: { [emailId]: { [`mailboxIds/${archive}`]: true } },
    });
    await ok(a, "EmailSubmission/set", {
      update: { [id]: { undoStatus: "canceled" } },
    });
    expect(a.store.getSubmission(id)?.undoStatus).toBe("canceled");
    expect(placed(a, emailId)).toEqual({
      keywords: ["$seen"],
      mailboxIds: [a.role("sent"), archive].toSorted(),
    });
    expect(logs).toEqual([
      [
        "submission.undoLeftEmail",
        { emailId, reason: "changed", submissionId: id },
      ],
    ]);
  });

  it("onSuccessDestroyEmail destroys at create, and undo stores the draft again as a new Email", async () => {
    const { a, identityId, logs } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(
      a,
      "From: me@example.org\r\nTo: a@example.net\r\nSubject: keep me"
    );
    const { id, implicit } = await sendWithPatch(a, emailId, identityId, {
      onSuccessDestroyEmail: ["#s"],
    });
    expect(implicit?.[1]).toMatchObject({ destroyed: [emailId] });
    expect(a.store.getEmail(emailId)).toBeNull();
    const emailState = stateOf(a.store, "Email");
    const response = await request(a, [
      [
        "EmailSubmission/set",
        { accountId: a.id, update: { [id]: { undoStatus: "canceled" } } },
        "c",
      ],
    ]);
    const restoredId = String(logs[0]?.[1].restoredId);
    expect(logs).toEqual([
      [
        "submission.undoRestoredDraft",
        { emailId, restoredId, submissionId: id },
      ],
    ]);
    expect(restoredId).not.toBe(emailId);
    // The new Email is created in the implicit Email/set, keyed by the Submission id.
    const [, implicitSet] = response.methodResponses;
    expect(implicitSet?.[0]).toBe("Email/set");
    expect(implicitSet?.[1]).toMatchObject({
      created: { [id]: { id: restoredId } },
      destroyed: null,
      oldState: emailState,
      updated: null,
    });
    expect(a.store.getEmail(restoredId)).toMatchObject({
      keywords: ["$draft"],
      subject: "keep me",
    });
    expect(placed(a, restoredId)?.mailboxIds).toEqual([a.role("drafts")]);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("an undo past the Request's parse allowance leaves its draft to the restore job", async () => {
    const { a, identityId, logs } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(
      a,
      "From: me@example.org\r\nTo: a@example.net\r\nSubject: later"
    );
    const { id } = await sendWithPatch(a, emailId, identityId, {
      onSuccessDestroyEmail: ["#s"],
    });
    const queued: unknown[] = [];
    a.binding.restoreLater = (destroyed, ids) => {
      queued.push({ ...ids, draft: destroyed });
    };
    // A Request that parsed all but a byte of its allowance already (ADR 0047).
    const response = await request(
      a,
      [
        [
          "EmailSubmission/set",
          { accountId: a.id, update: { [id]: { undoStatus: "canceled" } } },
          "c",
        ],
      ],
      { config: config({ parseAllowance: { bytes: 1 } }) }
    );
    expect(a.store.getSubmission(id)?.undoStatus).toBe("canceled");
    expect(logs).toEqual([
      ["submission.undoRestoreQueued", { emailId, submissionId: id }],
    ]);
    expect(queued).toEqual([
      {
        draft: expect.objectContaining({ mailboxIds: [a.role("drafts")] }),
        emailId,
        submissionId: id,
      },
    ]);
    // Nothing was stored in the Request: the job stores the draft.
    expect(response.methodResponses.map(([name]) => name)).toEqual([
      "EmailSubmission/set",
    ]);
  });

  it("onSuccessDestroyEmail shares the Request's destroy budget: past 500, the draft stays, rateLimit", async () => {
    const { a, identityId } = setup();
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const others = Array.from({ length: 500 }, () => a.deliver());
    const response = await request(a, [
      ["Email/set", { accountId: a.id, destroy: others }, "d"],
      [
        "EmailSubmission/set",
        {
          accountId: a.id,
          create: { s: { emailId, identityId } },
          onSuccessDestroyEmail: ["#s"],
        },
        "c0",
      ],
    ]);
    const [destroyed, submission, implicit] = response.methodResponses;
    expect(destroyed?.[1]).toMatchObject({ destroyed: others });
    expect(createdId(submission?.[1] ?? {})).toBeDefined();
    expect(implicit?.[1]).toMatchObject({
      notDestroyed: { [emailId]: { type: "rateLimit" } },
    });
    expect(a.store.getEmail(emailId)).not.toBeNull();
  });

  it("applies the cancel's own onSuccessUpdateEmail to the draft stored again", async () => {
    const { a, identityId } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const { id } = await sendWithPatch(a, emailId, identityId, {
      onSuccessDestroyEmail: ["#s"],
    });
    const response = await request(a, [
      [
        "EmailSubmission/set",
        {
          accountId: a.id,
          onSuccessUpdateEmail: { [id]: { "keywords/$canceled": true } },
          update: { [id]: { undoStatus: "canceled" } },
        },
        "c",
      ],
    ]);
    const [, implicit] = response.methodResponses;
    const created = (implicit?.[1].created ?? {}) as Record<
      string,
      { id: string }
    >;
    const restoredId = String(created[id]?.id);
    expect(implicit?.[1]).toMatchObject({
      notUpdated: null,
      updated: { [restoredId]: null },
    });
    expect(placed(a, restoredId)).toEqual({
      keywords: ["$canceled", "$draft"],
      mailboxIds: [a.role("drafts")],
    });
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("reports the cancel's own onSuccessUpdateEmail notFound when the draft cannot come back", async () => {
    const { a, identityId, logs } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const { id } = await sendWithPatch(a, emailId, identityId, {
      onSuccessDestroyEmail: ["#s"],
    });
    const { blobs } = a.binding;
    if (!blobs) {
      throw new Error("missing test BlobAccess");
    }
    blobs.read = () => Promise.resolve(null);
    const response = await request(a, [
      [
        "EmailSubmission/set",
        {
          accountId: a.id,
          onSuccessUpdateEmail: { [id]: { "keywords/$canceled": true } },
          update: { [id]: { undoStatus: "canceled" } },
        },
        "c",
      ],
    ]);
    const [, implicit] = response.methodResponses;
    expect(implicit?.[1]).toMatchObject({
      created: null,
      notUpdated: { [emailId]: { type: "notFound" } },
    });
    expect(logs).toEqual([
      [
        "submission.undoLostDraft",
        { emailId, error: "blobNotFound", submissionId: id },
      ],
    ]);
  });

  it("applies onSuccessUpdateEmail keyed by an existing id when it is canceled, in the same call", async () => {
    const { a, identityId } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const id = createdId(await submit(a, emailId, identityId));
    const emailState = stateOf(a.store, "Email");
    const response = await request(a, [
      [
        "EmailSubmission/set",
        {
          accountId: a.id,
          onSuccessUpdateEmail: {
            [id]: { "keywords/$canceled": true },
            unknown: { "keywords/$ignored": true },
          },
          update: { [id]: { undoStatus: "canceled" } },
        },
        "c0",
      ],
    ]);
    const [submission, implicit] = response.methodResponses;
    expect(submission?.[1].updated).toEqual({ [id]: null });
    expect(implicit?.[0]).toBe("Email/set");
    expect(implicit?.[1]).toMatchObject({
      oldState: emailState,
      updated: { [emailId]: null },
    });
    expect(a.store.getEmail(emailId)?.keywords.toSorted()).toEqual([
      "$canceled",
      "$draft",
    ]);
  });

  it("refuses an invalid onSuccess patch for an update and leaves the Submission pending", async () => {
    const { a, identityId } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const id = createdId(await submit(a, emailId, identityId));
    const result = await ok(a, "EmailSubmission/set", {
      onSuccessUpdateEmail: { [id]: { mailboxIds: {} } },
      update: { [id]: { undoStatus: "canceled" } },
    });
    expect(result.notUpdated).toEqual({
      [id]: expect.objectContaining({ type: "invalidProperties" }),
    });
    expect(a.store.getSubmission(id)?.undoStatus).toBe("pending");
  });

  it("applies onSuccessDestroyEmail keyed by an existing id when the record is destroyed", async () => {
    const { a, identityId } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const id = createdId(await submit(a, emailId, identityId));
    await ok(a, "EmailSubmission/set", {
      update: { [id]: { undoStatus: "canceled" } },
    });
    const response = await request(a, [
      [
        "EmailSubmission/set",
        { accountId: a.id, destroy: [id], onSuccessDestroyEmail: [id, "99"] },
        "c0",
      ],
    ]);
    expect(response.methodResponses[1]?.[1]).toMatchObject({
      destroyed: [emailId],
    });
    expect(a.store.getEmail(emailId)).toBeNull();
  });
});

describe("state", () => {
  it("advances EmailSubmission state on cancel and on deliveryStatus updates", async () => {
    const { a, identityId } = setup({ undoWindowSeconds: 30 });
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const id = createdId(await submit(a, emailId, identityId));
    const created = stateOf(a.store, "EmailSubmission");
    const canceled = await ok(a, "EmailSubmission/set", {
      update: { [id]: { undoStatus: "canceled" } },
    });
    expect(canceled.oldState).toBe(created);
    expect(canceled.newState).not.toBe(created);
    const other = await draft(a, "From: me@example.org\r\nTo: b@example.net");
    const second = createdId(await submit(a, other, identityId));
    const before = stateOf(a.store, "EmailSubmission");
    a.store
      .updateSubmission(second, {
        deliveryStatus: {
          "b@example.net": {
            delivered: "yes",
            displayed: "unknown",
            smtpReply: "250",
          },
        },
      })
      .unwrap();
    const changes = await ok(a, "EmailSubmission/changes", {
      sinceState: before,
    });
    expect(changes.updated).toEqual([second]);
    const got = await ok(a, "EmailSubmission/get", {
      ids: [second],
      properties: ["deliveryStatus"],
    });
    expect(got.list).toEqual([
      {
        deliveryStatus: {
          "b@example.net": {
            delivered: "yes",
            displayed: "unknown",
            smtpReply: "250",
          },
        },
        id: second,
      },
    ]);
  });
});

describe("assembly logging and the extension capability", () => {
  it("logs the names of stripped platform headers, never their values", async () => {
    const { a, identityId, logs } = setup();
    const emailId = await draft(
      a,
      "From: me@example.org\r\nTo: a@example.net\r\nReceived: from secret.host\r\nDKIM-Signature: v=1; secret"
    );
    createdId(await submit(a, emailId, identityId));
    expect(logs).toEqual([
      ["submission.strippedHeaders", { names: ["Received", "DKIM-Signature"] }],
    ]);
    expect(JSON.stringify(logs)).not.toContain("secret");
  });

  it("refuses linkLargeAttachments without urn:cubby:ext in using", async () => {
    const { a, identityId } = setup();
    const emailId = await draft(a, "From: me@example.org\r\nTo: a@example.net");
    const response = await request(
      a,
      [
        [
          "EmailSubmission/set",
          {
            accountId: a.id,
            create: {
              s: {
                emailId,
                identityId,
                "urn:cubby:ext:linkLargeAttachments": true,
              },
            },
          },
          "c0",
        ],
      ],
      { using: USING.filter((c) => c !== "urn:cubby:ext") }
    );
    expect(response.methodResponses[0]?.[0]).toBe("error");
    expect(response.methodResponses[0]?.[1]).toMatchObject({
      type: "invalidArguments",
    });
  });
});

const BIG = "x".repeat(6 * 1024 * 1024);
const attachmentDraft = (headers: string, bodyParts: string) =>
  `${headers}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=files\r\n\r\n${bodyParts}` +
  `--files\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=large.bin\r\n\r\n${BIG}\r\n--files--\r\n`;

const linking = (a: Account) => {
  const copies: { blobId: string; shareId: string; recorded: boolean }[] = [];
  a.binding.shareBaseUrl = "https://mail.example.org";
  a.binding.blobs = {
    ...a.blobs,
    copyToShare: (blobId, _token, meta) => {
      copies.push({
        blobId,
        recorded: a.store.getShare(meta.shareId) !== null,
        shareId: meta.shareId,
      });
      return Promise.resolve();
    },
  };
  return copies;
};

describe("attachment linking", () => {
  it("keeps Bcc in the stored replacement, sends without it, and counts both blobs", async () => {
    const { a, identityId } = setup();
    const copies = linking(a);
    const emailId = await a.deliverRaw(
      attachmentDraft(
        "From: me@example.org\r\nTo: to@example.net\r\nBcc: hidden@example.net\r\nSubject: big",
        "--files\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHere.\r\n"
      ),
      [a.role("drafts")],
      ["$draft"]
    );
    const id = createdId(
      await submit(a, emailId, identityId, {
        "urn:cubby:ext:linkLargeAttachments": true,
      })
    );
    expect(copies).toEqual([expect.objectContaining({ recorded: true })]);
    const submission = a.store.getSubmission(id);
    const replacement = a.store.getEmail(submission?.emailId ?? "");
    const sent = text(await a.blobs.read(`b${submission?.mimeHash}`));
    const stored = text(await a.blobs.read(`b${replacement?.blobHash}`));
    expect(replacement?.blobHash).not.toBe(submission?.mimeHash);
    expect(sent).not.toMatch(/^Bcc:/mu);
    expect(stored).toMatch(/^Bcc: hidden@example.net/mu);
    const messageId = /^Message-ID: (?<id>.+)$/mu.exec(sent)?.groups?.id;
    expect(stored).toContain(`Message-ID: ${messageId}`);
    const [share] = a.store.listShares();
    expect(share?.expiresAt).toBe(T0 + 30 * DAY);
    expect(share?.maxDownloads).toBeNull();
    expect(
      a.db.exec(
        "SELECT 1 FROM submission_blobs WHERE hash = ?",
        submission?.mimeHash ?? ""
      )
    ).toHaveLength(1);
    expect(
      a.db.exec(
        "SELECT 1 FROM blobs WHERE hash = ?",
        replacement?.blobHash ?? ""
      )
    ).toHaveLength(1);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("refuses a rewritten send rateLimit, before any share, when its Sent copy passes the parse allowance", async () => {
    const { a, identityId } = setup();
    const copies = linking(a);
    const emailId = await a.deliverRaw(
      attachmentDraft(
        "From: me@example.org\r\nTo: to@example.net\r\nSubject: big",
        ""
      ),
      [a.role("drafts")],
      ["$draft"]
    );
    // A Request that parsed all but a byte of its allowance already (ADR 0047).
    const response = await request(
      a,
      [
        [
          "EmailSubmission/set",
          {
            accountId: a.id,
            create: {
              s: {
                emailId,
                identityId,
                "urn:cubby:ext:linkLargeAttachments": true,
              },
            },
          },
          "c",
        ],
      ],
      { config: config({ parseAllowance: { bytes: 1 } }) }
    );
    expect(response.methodResponses[0]?.[1].notCreated).toMatchObject({
      s: { type: "rateLimit" },
    });
    expect(copies).toEqual([]);
    expect(a.store.listShares()).toEqual([]);
  });

  it.each([
    [
      "text only",
      "--files\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPlain text.\r\n",
    ],
    ["no body", ""],
  ])("rewrites a draft with %s", async (_name, bodyParts) => {
    const { a, identityId } = setup();
    linking(a);
    const emailId = await a.deliverRaw(
      attachmentDraft(
        "From: me@example.org\r\nTo: to@example.net\r\nSubject: big",
        bodyParts
      ),
      [a.role("drafts")],
      ["$draft"]
    );
    const id = createdId(
      await submit(a, emailId, identityId, {
        "urn:cubby:ext:linkLargeAttachments": true,
      })
    );
    const sent = await a.blobs.read(`b${a.store.getSubmission(id)?.mimeHash}`);
    const parsed = parseDelivery(
      sent ?? new Uint8Array(),
      { from: null, to: null },
      "x",
      new Date(T0).toISOString()
    );
    expect(parsed.ftsText).toContain("https://mail.example.org/s/");
    expect(parsed.ftsText).toContain("large.bin");
    expect(parsed.hasAttachment).toBe(false);
  });

  it("destroys the recorded Shares and releases when the R2 copy fails", async () => {
    const { a, identityId, releases } = setup();
    linking(a);
    a.binding.blobs = {
      ...a.blobs,
      copyToShare: () => Promise.reject(new Error("R2 unavailable")),
    };
    const emailId = await a.deliverRaw(
      attachmentDraft("From: me@example.org\r\nTo: to@example.net", ""),
      [a.role("drafts")],
      ["$draft"]
    );
    const [name] = await call(a, "EmailSubmission/set", {
      create: {
        s: { emailId, identityId, "urn:cubby:ext:linkLargeAttachments": true },
      },
    });
    expect(name).toBe("error");
    expect(a.store.listShares()).toEqual([]);
    expect(releases).toEqual([["example.org", 1]]);
    expect(a.store.getEmail(emailId)).not.toBeNull();
  });

  it("destroys the Shares and releases when the store refuses the Submission, even if a Share destroy throws", async () => {
    const { a, identityId, logs, releases } = setup();
    linking(a);
    const emailId = await a.deliverRaw(
      attachmentDraft("From: me@example.org\r\nTo: to@example.net", ""),
      [a.role("drafts")],
      ["$draft"]
    );
    a.store.createSubmission = () =>
      Result.err(
        new (class extends Error {
          readonly _tag = "invalidProperties";
        })()
      ) as never;
    const destroyShare = a.store.destroyShare.bind(a.store);
    let throws = true;
    a.store.destroyShare = (id) => {
      if (throws) {
        throws = false;
        throw new Error("destroy failed");
      }
      return destroyShare(id);
    };
    const result = await submit(a, emailId, identityId, {
      "urn:cubby:ext:linkLargeAttachments": true,
    });
    expect(result.notCreated).toEqual({
      s: expect.objectContaining({ type: "invalidProperties" }),
    });
    expect(releases).toEqual([["example.org", 1]]);
    expect(logs.map(([event]) => event)).toContain(
      "submission.shareRollbackFailed"
    );
    expect(a.store.getEmail(emailId)).not.toBeNull();
  });
});

// A restricted app password (ADR 0065) as the Account judges it, without the edge: the dispatcher
// refuses a call its Permissions do not cover, and each `/set` refuses the objects whose create,
// update or destroy they do not, while the others proceed.
import type { Permission } from "@cubby/model";
import { Result } from "@cubby/result";
import { afterEach, describe, expect, it } from "vitest";

import { account, call, ok, request } from "./harness";
import type { Account } from "./harness";

const opened: Account[] = [];
afterEach(() => {
  for (const a of opened.splice(0)) {
    a.db.close();
  }
});

/** An Account whose caller's app password holds only `allow`. */
const restricted = (allow: Permission[], id = "a1"): Account => {
  const a = account(id);
  opened.push(a);
  a.binding.allow = allow;
  return a;
};

const lacks = (permission: string) => ({
  description: `this app password lacks ${permission}`,
  type: "forbidden",
});

describe("a restricted app password in the Account", () => {
  it("is refused a call its Permissions do not cover, on its own", async () => {
    const reading = restricted(["read"]);
    const id = reading.deliver();
    expect(await call(reading, "Email/get", { ids: [id] })).toMatchObject([
      "Email/get",
      { list: [{ id }] },
    ]);
    expect(
      await call(reading, "Email/set", {
        update: { [id]: { "keywords/$flagged": true } },
      })
    ).toEqual(["error", { type: "accountReadOnly" }]);

    const organiser = restricted(["read", "mail:organise"], "a2");
    expect(
      await call(organiser, "Identity/set", { create: { i: {} } })
    ).toEqual(["error", lacks("manage")]);
    expect(await call(organiser, "Blob/upload", { create: {} })).toEqual([
      "error",
      lacks("one of mail:compose, contacts:write, calendars:write"),
    ]);
    const manager = restricted(["read", "manage"], "a3");
    expect(
      await call(manager, "VacationResponse/set", {
        update: { singleton: { isEnabled: true } },
      })
    ).toEqual(["error", lacks("mail:send")]);

    // Contacts' and Calendars' writes each need their own Permission.
    const contacts = restricted(["read", "contacts:write"], "a4");
    expect(
      await call(contacts, "CalendarEvent/set", { create: { e: {} } })
    ).toEqual(["error", lacks("calendars:write")]);
    const calendars = restricted(["read", "calendars:write"], "a6");
    expect(
      await call(calendars, "ContactCard/set", { create: { c: {} } })
    ).toEqual(["error", lacks("contacts:write")]);

    // A stored set the build cannot read grants nothing, not even a read.
    const none = restricted([], "a5");
    expect(await call(none, "Email/get", { ids: [] })).toEqual([
      "error",
      lacks("read"),
    ]);
  });

  it("Email/set judges each object: create by compose, update by organise, destroy by destroy", async () => {
    const a = restricted(["read", "mail:organise"]);
    const kept = a.deliver();
    const flagged = a.deliver({ messageId: ["f@example.org"] });
    const set = await ok(a, "Email/set", {
      create: {
        d: {
          keywords: { $draft: true },
          mailboxIds: { [a.role("drafts")]: true },
          subject: "draft",
        },
      },
      destroy: [kept],
      update: { [flagged]: { "keywords/$flagged": true } },
    });
    expect(set).toMatchObject({
      created: null,
      notCreated: { d: lacks("mail:compose") },
      notDestroyed: { [kept]: lacks("mail:destroy") },
      updated: { [flagged]: null },
    });
    expect(a.store.getEmail(kept)).not.toBeNull();
    expect(a.store.getEmail(flagged)?.keywords).toEqual(["$flagged"]);

    // A patch that changes nothing needs nothing, as for a reader.
    a.binding.allow = ["read", "mail:send"];
    const same = await ok(a, "Email/set", {
      update: {
        [flagged]: { "keywords/$flagged": true },
        [kept]: { "keywords/$seen": true },
      },
    });
    expect(same).toMatchObject({
      notUpdated: { [kept]: lacks("mail:organise") },
      updated: { [flagged]: null },
    });
  });

  it("moves an Email to Trash by organising, and cannot destroy it there", async () => {
    const a = restricted(["read", "mail:organise"]);
    const id = a.deliver();
    const trash = a.role("trash");
    const moved = await ok(a, "Email/set", {
      update: { [id]: { mailboxIds: { [trash]: true } } },
    });
    expect(moved.notUpdated).toBeNull();
    expect(a.store.getEmail(id)?.mailboxIds).toEqual([trash]);
    const destroyed = await ok(a, "Email/set", { destroy: [id] });
    expect(destroyed.notDestroyed).toEqual({ [id]: lacks("mail:destroy") });
    expect(a.store.getEmail(id)).not.toBeNull();
  });

  it("Mailbox/set: a subscription is organising, the rest managing, and emptying a Mailbox destroying", async () => {
    const a = restricted(["read", "mail:organise"]);
    const work = a.store.createMailbox("Work").unwrap();
    const set = await ok(a, "Mailbox/set", {
      create: { m: { name: "New" } },
      destroy: [work],
      update: {
        [a.role("archive")]: { name: "Kept" },
        [a.role("inbox")]: { sortOrder: 9 },
        [work]: { isSubscribed: false },
      },
    });
    expect(set).toMatchObject({
      notCreated: { m: lacks("manage") },
      notDestroyed: { [work]: lacks("manage") },
      notUpdated: {
        [a.role("archive")]: lacks("manage"),
        [a.role("inbox")]: lacks("manage"),
      },
      updated: { [work]: null },
    });

    a.binding.allow = ["read", "manage"];
    const empty = a.store.createMailbox("Empty").unwrap();
    a.deliver({}, [work]);
    const managed = await ok(a, "Mailbox/set", {
      destroy: [work, empty],
      onDestroyRemoveEmails: true,
    });
    expect(managed).toMatchObject({
      destroyed: [empty],
      notDestroyed: { [work]: lacks("mail:destroy") },
    });
    a.binding.allow = ["read", "manage", "mail:destroy"];
    const emptied = await ok(a, "Mailbox/set", {
      destroy: [work],
      onDestroyRemoveEmails: true,
    });
    expect(emptied.destroyed).toEqual([work]);
  });

  it("shows myRights within the ceiling of its Permissions", async () => {
    const a = restricted(["read", "mail:organise", "mail:send"]);
    const got = await ok(a, "Mailbox/get", {
      ids: [a.role("inbox")],
      properties: ["myRights"],
    });
    expect((got.list as { myRights: unknown }[])[0]?.myRights).toEqual({
      mayAddItems: true,
      mayCreateChild: false,
      mayDelete: false,
      mayReadItems: true,
      mayRemoveItems: false,
      mayRename: false,
      maySetKeywords: true,
      maySetSeen: true,
      mayShare: false,
      maySubmit: true,
    });
  });

  it("writes contacts and calendars by their Permissions; shareWith needs manage, scheduling mail:send", async () => {
    const a = restricted(["read", "contacts:write", "calendars:write"]);
    const [book] = (
      (await ok(a, "AddressBook/get", {})) as { list: { id: string }[] }
    ).list;
    const created = await ok(a, "ContactCard/set", {
      create: {
        c: {
          addressBookIds: { [String(book?.id)]: true },
          name: { full: "Ada" },
        },
      },
    });
    expect(created).toHaveProperty(["created", "c"]);
    const books = await ok(a, "AddressBook/set", {
      create: {
        shared: { name: "Shared", shareWith: { b1: { mayRead: true } } },
        plain: { name: "Plain" },
      },
    });
    expect(books).toMatchObject({
      created: { plain: { myRights: { mayShare: false, mayWrite: true } } },
      notCreated: { shared: lacks("manage") },
    });
    const [calendar] = (
      (await ok(a, "Calendar/get", {})) as { list: { id: string }[] }
    ).list;
    const event = {
      calendarIds: { [String(calendar?.id)]: true },
      duration: "PT1H",
      start: "2026-12-10T10:00:00",
      timeZone: "Europe/Berlin",
      title: "Planning",
    };
    expect(
      await ok(a, "CalendarEvent/set", { create: { e: event } })
    ).toHaveProperty(["created", "e"]);
    expect(
      await call(a, "CalendarEvent/set", {
        create: { f: event },
        sendSchedulingMessages: true,
      })
    ).toEqual(["error", lacks("mail:send")]);
  });

  it("Email/copy destroys the originals only with mail:destroy", async () => {
    const target = restricted(["read", "mail:compose"]);
    const source = account("b1");
    opened.push(source);
    const id = await source.deliverRaw(
      "From: a@example.net\r\nSubject: copied\r\n\r\nhello"
    );
    const copy = (onSuccessDestroyOriginal: boolean) =>
      request(
        [target, source],
        [
          [
            "Email/copy",
            {
              accountId: target.id,
              create: {
                c: { id, mailboxIds: { [target.role("inbox")]: true } },
              },
              fromAccountId: source.id,
              onSuccessDestroyOriginal,
            },
            "0",
          ],
        ]
      );
    const refused = await copy(true);
    expect(refused.methodResponses).toEqual([
      ["error", lacks("mail:destroy"), "0"],
    ]);
    expect(source.store.getEmail(id)).not.toBeNull();
    const done = await copy(false);
    const [copied] = done.methodResponses;
    expect(copied?.[1]).toHaveProperty(["created", "c"]);
  });
});

/** An Account that sends as me@example.org, its reservations counted. */
const sendingAccount = (allow: Permission[]) => {
  const a = restricted(allow);
  a.db.run(
    "INSERT OR REPLACE INTO meta(key,value) VALUES ('settings_json', ?)",
    JSON.stringify({
      ...a.store.settings(),
      addresses: ["me@example.org"],
      sendingDomains: ["example.org"],
    })
  );
  const identityId = a.store
    .createIdentity({ email: "me@example.org" })
    .unwrap();
  const reservations: number[] = [];
  a.binding.outbound = {
    release: () => {
      // Nothing is reserved by a refused create.
    },
    reserve: (_domain, count) => {
      reservations.push(count);
      return Result.ok();
    },
  };
  return { a, identityId, reservations };
};
/** An EmailSubmission/set create of a new draft, with `onSuccess` arguments. */
const send = async (
  a: Account,
  identityId: string,
  onSuccess: Record<string, unknown>
) => {
  const emailId = await a.deliverRaw(
    "From: Me <me@example.org>\r\nTo: to@example.net\r\nSubject: draft\r\n\r\nhello",
    [a.role("drafts")],
    ["$draft"]
  );
  return ok(a, "EmailSubmission/set", {
    create: { s: { emailId, identityId } },
    ...onSuccess,
  });
};

describe("a restricted app password's EmailSubmission/set", () => {
  it("refuses a create whose onSuccess edits it may not make, before anything is reserved or sent", async () => {
    const { a, identityId, reservations } = sendingAccount([
      "read",
      "mail:send",
    ]);
    const update = await send(a, identityId, {
      onSuccessUpdateEmail: { "#s": { "keywords/$draft": null } },
    });
    expect(update.notCreated).toEqual({ s: lacks("mail:organise") });
    const destroy = await send(a, identityId, {
      onSuccessDestroyEmail: ["#s"],
    });
    expect(destroy.notCreated).toEqual({ s: lacks("mail:destroy") });
    expect(reservations).toEqual([]);
    const submissions = await ok(a, "EmailSubmission/query", {});
    expect(submissions.ids).toEqual([]);

    a.binding.allow = ["read", "mail:organise"];
    const unsent = await send(a, identityId, {});
    expect(unsent.notCreated).toEqual({ s: lacks("mail:send") });
    expect(reservations).toEqual([]);

    a.binding.allow = ["read", "mail:send", "mail:organise"];
    const sent = await send(a, identityId, {
      onSuccessUpdateEmail: { "#s": { "keywords/$draft": null } },
    });
    expect(sent).toHaveProperty(["created", "s"]);
    expect(reservations).toEqual([1]);
  });
});

import { describe, expect, test } from "vitest";

import { MAX_CALENDAR_NOTIFICATIONS } from "../src/calendars/calendar-notifications";
import { verifyInvariants } from "../src/invariants/invariants";
import {
  MAX_SHARE_CHANGES_PER_DAY,
  MAX_SHAREES_PER_COLLECTION,
  NOTICE_PROTECTION_MS,
} from "../src/sharing/object-shares";
import type { ShareActor, ShareTarget } from "../src/sharing/object-shares";
import { MAX_SHARE_NOTIFICATIONS } from "../src/sharing/share-notifications";
import { cardChangeRefusal } from "../src/sharing/sharee-views";
import { DAY, position, setup } from "./helpers";

const OWNER: ShareActor = {
  credential: { kind: "appPassword", label: "laptop" },
  principalId: "account-1",
  role: "admin",
  userId: "user-owner",
};

const targets = (...ids: string[]): Map<string, ShareTarget> =>
  new Map(ids.map((id) => [id, { userId: `user-${id}` }]));

const jobs = (db: ReturnType<typeof setup>["db"], kind: string) =>
  db
    .exec<{ payloadJson: string }>(
      "SELECT payloadJson FROM jobs WHERE kind = ? ORDER BY id",
      kind
    )
    .map((row) => JSON.parse(row.payloadJson) as Record<string, unknown>);

/** A refused result's tag, or null for one that passed. */
const tagOf = (result: {
  isErr: () => boolean;
  error?: { _tag: string };
}): string | null => (result.isErr() ? (result.error?._tag ?? null) : null);

const READ = "lr";
const READ_WRITE = "lrwite";
const MANAGER = "lrwitexa";

describe("Address book shares", () => {
  test("a new share writes the row, subscribes the sharee and queues its jobs", () => {
    const { store, db, counter } = setup();
    const [book] = store.listAddressBooks();
    const bookId = String(book?.id);
    store
      .setAddressBookShares(bookId, [{ letters: "wite", principalId: "p-b" }], {
        actor: OWNER,
        targets: targets("p-b"),
      })
      .unwrap();
    expect(verifyInvariants(db)).toEqual([]);
    expect(store.addressBookShares().get(bookId)).toEqual(
      new Map([["p-b", READ_WRITE]])
    );
    expect(
      db.exec(
        "SELECT userId, isSubscribed FROM address_book_subscriptions WHERE bookId = ?",
        Number(bookId)
      )
    ).toEqual([{ isSubscribed: 1, userId: "user-p-b" }]);
    expect(jobs(db, "share edge")).toEqual([{ principalId: "p-b" }]);
    const [notice] = jobs(db, "share notice");
    expect(notice).toMatchObject({
      after: READ_WRITE,
      before: "",
      changedBy: "account-1",
      isDefault: true,
      name: "Contacts",
      objectId: bookId,
      objectType: "AddressBook",
      to: "p-b",
    });
    expect(jobs(db, "share audit")).toHaveLength(1);
    expect(jobs(db, "share alarm")).toMatchObject([
      {
        after: READ_WRITE,
        before: "",
        credential: { kind: "appPassword", label: "laptop" },
      },
    ]);
    // Every User sees the book updated; the sharee's states rose to a floor at this change.
    expect(
      db.exec(
        "SELECT objectId, subscriber FROM changes WHERE changeId = ? AND type = 'AddressBook'",
        counter()
      )
    ).toEqual([{ objectId: bookId, subscriber: null }]);
    expect(
      db.exec(
        "SELECT changeId, floorChange FROM address_book_states WHERE subscriber = ?",
        "user-p-b"
      )
    ).toEqual([{ changeId: counter(), floorChange: counter() }]);
    expect(
      store.changesSince("ContactCard", position(1), 100, "user-p-b").isErr()
    ).toBe(true);
    expect(store.shareEdge("p-b")).toEqual({
      kinds: ["AddressBook"],
      subscribed: true,
      userId: "user-p-b",
    });
  });

  test("the ceiling refuses a right the sharer lacks and lets a preset narrow", () => {
    const { store } = setup();
    const bookId = String(store.listAddressBooks()[0]?.id);
    store
      .setAddressBookShares(
        bookId,
        [
          { letters: MANAGER, principalId: "p-b" },
          { letters: "a", principalId: "p-c" },
        ],
        { actor: OWNER, targets: targets("p-b", "p-c") }
      )
      .unwrap();
    // p-c may share (a) and read, nothing more.
    const asC: ShareActor = {
      credential: null,
      principalId: "p-c",
      role: null,
      userId: "user-p-c",
    };
    const refused = store.setAddressBookShares(
      bookId,
      [{ letters: READ_WRITE, principalId: "p-d" }],
      { actor: asC, targets: targets("p-d") }
    );
    expect(refused.isErr() && refused.error._tag).toBe("forbidden");
    // Rewriting p-b's preset to what they hold less x passes: only added letters count.
    store
      .setAddressBookShares(
        bookId,
        [{ letters: READ_WRITE, principalId: "p-b" }],
        {
          actor: asC,
          targets: targets("p-b"),
        }
      )
      .unwrap();
    expect(store.addressBookShares().get(bookId)?.get("p-b")).toBe(READ_WRITE);
    // Without a, nothing may change.
    const reader: ShareActor = {
      ...asC,
      principalId: "p-b",
      userId: "user-p-b",
    };
    const noShare = store.setAddressBookShares(
      bookId,
      [{ letters: READ, principalId: "p-d" }],
      { actor: reader, targets: targets("p-d") }
    );
    expect(noShare.isErr() && noShare.error._tag).toBe("forbidden");
  });

  test("the owner, an unknown Principal and the caps are refused", () => {
    const { store, clock } = setup();
    const bookId = String(store.listAddressBooks()[0]?.id);
    const owner = store.setAddressBookShares(
      bookId,
      [{ letters: READ, principalId: "account-1" }],
      { actor: OWNER, targets: targets("account-1") }
    );
    expect(owner.isErr() && owner.error._tag).toBe("invalidProperties");
    const unknown = store.setAddressBookShares(
      bookId,
      [{ letters: READ, principalId: "p-x" }],
      { actor: OWNER, targets: new Map() }
    );
    expect(unknown.isErr() && unknown.error).toMatchObject({
      _tag: "invalidProperties",
      properties: ["shareWith/p-x"],
    });
    // Removing what is not there changes nothing.
    store
      .setAddressBookShares(bookId, [{ letters: "", principalId: "p-x" }], {
        actor: OWNER,
        targets: new Map(),
      })
      .unwrap();
    const many = Array.from(
      { length: MAX_SHAREES_PER_COLLECTION + 1 },
      (_, i) => `p-${i}`
    );
    const over = store.setAddressBookShares(
      bookId,
      many.map((principalId) => ({ letters: READ, principalId })),
      { actor: OWNER, targets: targets(...many) }
    );
    expect(over.isErr() && over.error._tag).toBe("overQuota");
    // A User's changes a day are counted, each sharee whose rights moved once.
    for (let i = 0; i < MAX_SHARE_CHANGES_PER_DAY; i += 1) {
      store
        .setAddressBookShares(
          bookId,
          [{ letters: i % 2 === 0 ? READ : "", principalId: "p-b" }],
          { actor: OWNER, targets: targets("p-b") }
        )
        .unwrap();
    }
    const limited = store.setAddressBookShares(
      bookId,
      [{ letters: READ, principalId: "p-b" }],
      { actor: OWNER, targets: targets("p-b") }
    );
    expect(limited.isErr() && limited.error._tag).toBe("rateLimit");
    clock.now += DAY;
    store
      .setAddressBookShares(bookId, [{ letters: READ, principalId: "p-b" }], {
        actor: OWNER,
        targets: targets("p-b"),
      })
      .unwrap();
  });

  test("a revoked share leaves the sharee's own subscription, and the notice says so; narrowing sends no alarm", () => {
    const { store, db } = setup();
    const bookId = String(store.listAddressBooks()[0]?.id);
    const share = (letters: string) =>
      store
        .setAddressBookShares(bookId, [{ letters, principalId: "p-b" }], {
          actor: OWNER,
          targets: targets("p-b"),
        })
        .unwrap();
    share(MANAGER);
    db.run("DELETE FROM jobs");
    share(READ);
    expect(jobs(db, "share alarm")).toEqual([]);
    expect(jobs(db, "share notice")).toHaveLength(1);
    share("");
    expect(verifyInvariants(db)).toEqual([]);
    expect(store.addressBookShares().size).toBe(0);
    // It may be a Grant holder's own value too; `forgetUser` retires it once they reach the Account
    // no more, as a Mailbox's.
    expect(
      db.exec("SELECT userId, isSubscribed FROM address_book_subscriptions")
    ).toEqual([{ isSubscribed: 1, userId: "user-p-b" }]);
    expect(jobs(db, "share notice").at(-1)).toMatchObject({
      after: "",
      before: READ,
    });
    expect(store.shareEdge("p-b")).toBeNull();
    // One pending edge job per Principal: it reads the state when it runs.
    expect(jobs(db, "share edge")).toEqual([{ principalId: "p-b" }]);
  });

  test("a destroyed book takes its shares, telling each sharee", () => {
    const { store, db } = setup();
    const bookId = store.createAddressBook({ name: "Team" }).unwrap();
    store
      .setAddressBookShares(bookId, [{ letters: READ, principalId: "p-b" }], {
        actor: OWNER,
        targets: targets("p-b"),
      })
      .unwrap();
    db.run("DELETE FROM jobs");
    store.destroyAddressBook(bookId, false, OWNER).unwrap();
    expect(verifyInvariants(db)).toEqual([]);
    expect(store.addressBookShares().size).toBe(0);
    expect(db.exec("SELECT * FROM address_book_subscriptions")).toEqual([]);
    expect(jobs(db, "share notice")).toMatchObject([
      { after: "", before: READ, name: "Team", objectId: bookId },
    ]);
    expect(jobs(db, "share edge")).toEqual([{ principalId: "p-b" }]);
  });

  test("forgetSharee removes a gone User's shares without telling them", () => {
    const { store, db } = setup();
    const bookId = String(store.listAddressBooks()[0]?.id);
    store
      .setAddressBookShares(bookId, [{ letters: READ, principalId: "p-b" }], {
        actor: OWNER,
        targets: targets("p-b"),
      })
      .unwrap();
    db.run("DELETE FROM jobs");
    expect(store.forgetSharee("p-b")).toBe(1);
    expect(verifyInvariants(db)).toEqual([]);
    expect(store.sharedPrincipals()).toEqual([]);
    expect(db.exec("SELECT * FROM address_book_subscriptions")).toEqual([]);
    expect(jobs(db, "share notice")).toEqual([]);
    expect(jobs(db, "share edge")).toEqual([{ principalId: "p-b" }]);
  });
});

const twoBooks = () => {
  const env = setup();
  const { store } = env;
  const shared = String(store.listAddressBooks()[0]?.id);
  const other = store.createAddressBook({ name: "Other" }).unwrap();
  const second = store.createAddressBook({ name: "Second" }).unwrap();
  store
    .setAddressBookShares(shared, [{ letters: READ, principalId: "p-b" }], {
      actor: OWNER,
      targets: targets("p-b"),
    })
    .unwrap();
  store
    .setAddressBookShares(second, [{ letters: READ, principalId: "p-b" }], {
      actor: OWNER,
      targets: targets("p-b"),
    })
    .unwrap();
  const card = (books: string[], uid: string) =>
    store
      .createCard({
        addressBookIds: books,
        card: { "@type": "Card", name: { full: uid }, uid, version: "1.0" },
      })
      .unwrap().id;
  return { ...env, card, other, second, shared };
};

describe("what a sharee sees", () => {
  test("books: only shared ones, with their own isSubscribed", () => {
    const { store, shared, second, db } = twoBooks();
    const access = store.shareAccess("p-b", "user-p-b");
    expect(store.shareeAddressBooks(access).map((book) => book.id)).toEqual([
      shared,
      second,
    ]);
    store
      .subscribeAddressBook(
        shared,
        { principalId: "p-b", userId: "user-p-b" },
        false
      )
      .unwrap();
    expect(verifyInvariants(db)).toEqual([]);
    expect(
      store.shareeAddressBooks(access).map((book) => book.isSubscribed)
    ).toEqual([false, true]);
    // The owner's value on the row is untouched.
    expect(store.getAddressBook(shared)?.isSubscribed).toBe(true);
    store
      .subscribeAddressBook(
        second,
        { principalId: "p-b", userId: "user-p-b" },
        false
      )
      .unwrap();
    expect(store.shareEdge("p-b")?.subscribed).toBe(false);
  });

  test("card changes: invisible ones never, a card still in a visible book updated, one gone destroyed", () => {
    const { store, shared, second, other, card, meta } = twoBooks();
    const access = store.shareAccess("p-b", "user-p-b");
    const since = position(meta("change_counter"));
    const hidden = card([other], "hidden");
    const both = card([shared, second], "both");
    const mixed = card([shared, other], "mixed");
    const page = store
      .shareeChangesSince("ContactCard", since, 100, access)
      .unwrap();
    expect(page.created.toSorted()).toEqual([both, mixed].toSorted());
    expect(page.updated).toEqual([]);
    expect(page.destroyed).toEqual([]);
    expect([...page.created]).not.toContain(hidden);
    const after = position(meta("change_counter"));
    store
      .replaceCard(both, {
        addressBookIds: [second],
        card: {
          "@type": "Card",
          name: { full: "both" },
          uid: "both",
          version: "1.0",
        },
      })
      .unwrap();
    store
      .replaceCard(mixed, {
        addressBookIds: [other],
        card: {
          "@type": "Card",
          name: { full: "mixed" },
          uid: "mixed",
          version: "1.0",
        },
      })
      .unwrap();
    store.destroyCard(hidden).unwrap();
    const later = store
      .shareeChangesSince("ContactCard", after, 100, access)
      .unwrap();
    expect(later.updated).toEqual([both]);
    expect(later.destroyed).toEqual([mixed]);
    expect(later.created).toEqual([]);
  });

  test("a state from before a share change is not answered", () => {
    const { store, shared, meta } = twoBooks();
    const since = position(meta("change_counter"));
    store
      .setAddressBookShares(shared, [{ letters: "", principalId: "p-b" }], {
        actor: OWNER,
        targets: targets("p-b"),
      })
      .unwrap();
    const access = store.shareAccess("p-b", "user-p-b");
    const refused = store.shareeChangesSince("AddressBook", since, 100, access);
    expect(refused.isErr() && refused.error._tag).toBe(
      "cannotCalculateChanges"
    );
  });

  test("a card's content needs mayWrite on every book it is in", () => {
    const shares = new Map([
      ["AddressBook:1", READ_WRITE],
      ["AddressBook:2", READ],
    ]);
    const access = { principalId: "p-b", shares, userId: "user-p-b" };
    expect(
      cardChangeRefusal(access, { after: ["1"], before: ["1"], content: true })
    ).toBeNull();
    // Book 3 is one the sharee cannot see.
    const hiddenBook = cardChangeRefusal(access, {
      after: ["1", "3"],
      before: ["1", "3"],
      content: true,
    });
    expect(hiddenBook).toMatch(/every address book/u);
    expect(hiddenBook).not.toMatch(/3/u);
    expect(
      cardChangeRefusal(access, {
        after: ["1"],
        before: ["1", "3"],
        content: false,
      })
    ).not.toBeNull();
    expect(
      cardChangeRefusal(access, {
        after: ["1", "2"],
        before: ["1"],
        content: false,
      })
    ).not.toBeNull();
  });
});

const notice = (id: string, created: number) => ({
  changedBy: { email: "a@example.com", name: "A", principalId: "p-a" },
  created,
  id,
  name: "Contacts",
  newRights: { mayRead: true },
  objectAccountId: "acct-a",
  objectId: "1",
  objectType: "AddressBook",
  oldRights: null,
});

describe("ShareNotifications", () => {
  test("are added once, capped with the oldest going, and destroyed", () => {
    const { store, db } = setup();
    expect(store.addShareNotification(notice("n-1", 1))).toBe(true);
    expect(store.addShareNotification(notice("n-1", 1))).toBe(false);
    for (let i = 2; i <= MAX_SHARE_NOTIFICATIONS + 1; i += 1) {
      store.addShareNotification(notice(`n-${i}`, i));
    }
    expect(verifyInvariants(db)).toEqual([]);
    const list = store.listShareNotifications();
    expect(list).toHaveLength(MAX_SHARE_NOTIFICATIONS);
    expect(list[0]?.id).toBe("n-2");
    store.destroyShareNotification("n-2").unwrap();
    expect(store.destroyShareNotification("n-2").isErr()).toBe(true);
  });
});

/** A Submission of the notice with the given onSuccess effects; its outcome for the Email. */
const submitNotice = (
  s: ReturnType<typeof setup>,
  id: string,
  effects: Pick<
    Parameters<ReturnType<typeof setup>["store"]["createSubmission"]>[0],
    "onSuccessDestroyEmail" | "onSuccessUpdateEmail"
  >
) =>
  s.store
    .createSubmission({
      emailId: id,
      envelope: {},
      holdUntil: null,
      identityId: s.store.createIdentity({ email: "me@example.org" }).unwrap(),
      mimeHash: "mime-notice",
      mimeSize: 100,
      origin: "jmap",
      recipients: ["to@example.net"],
      threadId: s.store.getEmail(id)?.threadId ?? "",
      undoWindowSeconds: 0,
      ...effects,
    })
    .unwrap().email;

describe("the owner's protected notice", () => {
  test("is kept from destroy and move for 7 days; its keywords stay writable", () => {
    const { store, deliver, role, clock, db } = setup();
    const id = deliver();
    store.protectEmail(id, clock.now + NOTICE_PROTECTION_MS);
    expect(store.destroyEmailBatch([id])[0]?.isErr()).toBe(true);
    const moved = store.updateEmail(
      id,
      { mailboxIds: [role("archive")] },
      "jmap"
    );
    expect(moved.isErr() && moved.error._tag).toBe("forbidden");
    store.updateEmail(id, { addKeywords: ["$seen"] }, "jmap").unwrap();
    expect(verifyInvariants(db)).toEqual([]);
    clock.now += NOTICE_PROTECTION_MS;
    store.updateEmail(id, { mailboxIds: [role("archive")] }, "jmap").unwrap();
    store.destroyEmail(id).unwrap();
    expect(verifyInvariants(db)).toEqual([]);
  });

  test("survives a Mailbox destroy with onDestroyRemoveEmails, which answers mailboxHasEmail", () => {
    const { store, deliver, clock, db, sound } = setup();
    const folder = store.createMailbox("Folder").unwrap();
    sound();
    const id = deliver({}, [folder]);
    store.protectEmail(id, clock.now + NOTICE_PROTECTION_MS);
    const refused = store.destroyMailbox(folder, true, OWNER);
    expect(refused.isErr() && refused.error._tag).toBe("mailboxHasEmail");
    expect(store.getEmail(id)?.mailboxIds).toEqual([folder]);
    expect(verifyInvariants(db)).toEqual([]);
    clock.now += NOTICE_PROTECTION_MS;
    store.destroyMailbox(folder, true, OWNER).unwrap();
    expect(store.getEmail(id)).toBeNull();
  });

  test("survives a Submission's onSuccessDestroyEmail, reported as not destroyed", () => {
    const s = setup();
    const id = s.deliver();
    s.store.protectEmail(id, s.clock.now + NOTICE_PROTECTION_MS);
    expect(
      submitNotice(s, id, {
        onSuccessDestroyEmail: true,
        onSuccessUpdateEmail: null,
      })
    ).toMatchObject({
      destroyed: null,
      notDestroyed: { emailId: id, error: { _tag: "forbidden" } },
    });
    expect(s.store.getEmail(id)).not.toBeNull();
    expect(verifyInvariants(s.db)).toEqual([]);
  });

  test("refuses a Submission's onSuccessUpdateEmail naming its Mailboxes whole, Keywords too", () => {
    const s = setup();
    const id = s.deliver();
    s.store.protectEmail(id, s.clock.now + NOTICE_PROTECTION_MS);
    expect(
      submitNotice(s, id, {
        onSuccessDestroyEmail: false,
        onSuccessUpdateEmail: {
          keywords: { add: ["$seen"] },
          mailboxIds: { replace: [s.role("archive")] },
        },
      })
    ).toMatchObject({
      notUpdated: { emailId: id, error: { _tag: "forbidden" } },
      updated: null,
    });
    expect(s.store.getEmail(id)).toMatchObject({
      keywords: [],
      mailboxIds: [s.role("inbox")],
    });
    expect(verifyInvariants(s.db)).toEqual([]);
  });

  test("takes a Submission's onSuccessUpdateEmail of its Keywords alone, as Email/set does", () => {
    const s = setup();
    const id = s.deliver();
    s.store.protectEmail(id, s.clock.now + NOTICE_PROTECTION_MS);
    expect(
      submitNotice(s, id, {
        onSuccessDestroyEmail: false,
        onSuccessUpdateEmail: { keywords: { add: ["$seen"] } },
      })
    ).toMatchObject({ notUpdated: null, updated: id });
    expect(s.store.getEmail(id)?.keywords).toEqual(["$seen"]);
    expect(verifyInvariants(s.db)).toEqual([]);
  });
});

describe("Calendar shares", () => {
  const sharee = { owner: false as const, userId: "user-p-b" };

  test("a share that reads subscribes the sharee, and the Session follows their isSubscribed", () => {
    const { store, db } = setup();
    const team = store.createCalendar({ name: "Team" }).unwrap();
    store
      .setCalendarShares(team, [{ letters: "lr", principalId: "p-b" }], {
        actor: OWNER,
        targets: targets("p-b"),
      })
      .unwrap();
    expect(verifyInvariants(db)).toEqual([]);
    expect(store.calendarShares().get(team)).toEqual(new Map([["p-b", "lr0"]]));
    expect(store.getCalendar(team, "user-p-b")?.isSubscribed).toBe(true);
    expect(store.shareEdge("p-b")).toEqual({
      kinds: ["Calendar"],
      subscribed: true,
      userId: "user-p-b",
    });
    store.updateCalendar(team, { isSubscribed: false }, "user-p-b").unwrap();
    expect(store.shareEdge("p-b")?.subscribed).toBe(false);
    expect(jobs(db, "share edge")).toEqual([{ principalId: "p-b" }]);
  });

  test("a share for free/busy alone neither subscribes nor floors; one that starts to read does both", () => {
    const { store, db } = setup();
    const team = store.createCalendar({ name: "Team" }).unwrap();
    const share = (letters: string) =>
      store
        .setCalendarShares(team, [{ letters, principalId: "p-b" }], {
          actor: OWNER,
          targets: targets("p-b"),
        })
        .unwrap();
    const floor = () =>
      db.exec<{ floorChange: number }>(
        "SELECT floorChange FROM calendar_event_states WHERE subscriber = 'user-p-b'"
      )[0]?.floorChange ?? 0;
    share("0");
    expect(store.getCalendar(team, "user-p-b")?.isSubscribed).toBe(false);
    // The edge stays, for free/busy, marked as no data access.
    expect(store.shareEdge("p-b")).toEqual({
      kinds: ["Calendar", "Calendar:0"],
      subscribed: false,
      userId: "user-p-b",
    });
    expect(floor()).toBe(0);
    share("lr");
    expect(store.shareEdge("p-b")?.kinds).toEqual(["Calendar"]);
    expect(store.getCalendar(team, "user-p-b")?.isSubscribed).toBe(true);
    expect(floor()).toBeGreaterThan(0);
    expect(verifyInvariants(db)).toEqual([]);
  });

  test("a sharee writes events as their rights on the Calendar let them", () => {
    const { store } = setup();
    const team = store.createCalendar({ name: "Team" }).unwrap();
    const hidden = store.createCalendar({ name: "Hidden" }).unwrap();
    store
      .setCalendarShares(team, [{ letters: "lr3", principalId: "p-b" }], {
        actor: OWNER,
        targets: targets("p-b"),
      })
      .unwrap();
    const access = store.calendarAccess(
      null,
      store.shareAccess("p-b", "user-p-b"),
      ["mailto:b@example.com"]
    );
    const viewer = { ...sharee, access };
    const base = {
      "@type": "Event",
      participants: {
        b: {
          calendarAddress: "mailto:b@example.com",
          participationStatus: "needs-action",
        },
      },
      start: "2024-05-06T10:00:00",
      title: "Meeting",
      uid: "u1",
      version: "2.0",
    };
    const { id } = store
      .createEvent({ calendarId: team, event: base }, { owner: true })
      .unwrap();
    const reply = {
      ...store.getEvents([id], { owner: true }).get(id)?.event,
      participants: {
        b: { ...base.participants.b, participationStatus: "accepted" },
      },
    };
    expect(
      store.replaceEvent(id, { calendarId: team, event: reply }, viewer).isOk()
    ).toBe(true);
    expect(
      tagOf(
        store.replaceEvent(
          id,
          { calendarId: team, event: { ...reply, title: "x" } },
          viewer
        )
      )
    ).toBe("forbidden");
    const other = { ...base, start: "2024-05-07T10:00:00", uid: "u2" };
    expect(
      tagOf(store.createEvent({ calendarId: team, event: other }, viewer))
    ).toBe("forbidden");
    const hiddenCreate = store.createEvent(
      { calendarId: hidden, event: other },
      viewer
    );
    expect(hiddenCreate.isErr() && hiddenCreate.error).toMatchObject({
      properties: ["calendarIds"],
    });
    expect(tagOf(store.destroyEvent(id, viewer))).toBe("forbidden");
  });

  test("forgetting a sharee drops their shares and their own Calendar values", () => {
    const { store, db } = setup();
    const team = store.createCalendar({ name: "Team" }).unwrap();
    store
      .setCalendarShares(team, [{ letters: "lr", principalId: "p-b" }], {
        actor: OWNER,
        targets: targets("p-b"),
      })
      .unwrap();
    expect(store.forgetSharee("p-b")).toBe(1);
    expect(
      db.exec("SELECT 1 FROM calendar_user_state WHERE userId = 'user-p-b'")
    ).toEqual([]);
    expect(store.shareEdge("p-b")).toBeNull();
    expect(verifyInvariants(db)).toEqual([]);
  });
});

describe("CalendarEventNotifications", () => {
  test("are kept to the cap, each one dropped reported destroyed only to readers who could see it", () => {
    const { store, db } = setup();
    const team = store.createCalendar({ name: "Team" }).unwrap();
    const other = store.createCalendar({ name: "Other" }).unwrap();
    const writer = { owner: false as const, userId: "user-w" };
    const event = {
      "@type": "Event",
      start: "2024-05-06T10:00:00",
      uid: "u1",
      version: "2.0",
    };
    const { id } = store
      .createEvent({ calendarId: team, event }, writer)
      .unwrap();
    const reader = { calendars: null, key: "user-r", owner: false };
    const elsewhere = {
      calendars: [Number(other)],
      key: "user-o",
      owner: false,
    };
    const [first] = store.calendarNotificationHeads(reader);
    const since = store
      .changePosition("CalendarEventNotification", "user-r")
      .unwrap();
    const sinceElsewhere = store
      .changePosition("CalendarEventNotification", "user-o")
      .unwrap();
    for (let n = 0; n < MAX_CALENDAR_NOTIFICATIONS; n += 1) {
      store
        .replaceEvent(
          id,
          { calendarId: team, event: { ...event, title: `v${n}` } },
          writer
        )
        .unwrap();
    }
    expect(store.calendarNotificationHeads(reader)).toHaveLength(
      MAX_CALENDAR_NOTIFICATIONS
    );
    const page = store.notificationChangesSince(since, 5000, reader).unwrap();
    expect(page.destroyed).toEqual([first?.id]);
    expect(page.created).toHaveLength(MAX_CALENDAR_NOTIFICATIONS);
    // A reader of another Calendar never saw it, so is not told of it.
    const away = store
      .notificationChangesSince(sinceElsewhere, 5000, elsewhere)
      .unwrap();
    expect(away.destroyed).toEqual([]);
    // Their author sees none of them.
    expect(
      store.calendarNotificationHeads({ ...reader, key: "user-w" })
    ).toEqual([]);
    expect(verifyInvariants(db)).toEqual([]);
  });
});

describe("a share change's floors", () => {
  test("destroying a Mailbox shared with two sharees changes no Email whose id is the Mailbox's", () => {
    const s = setup();
    const team = s.store.createMailbox("Team").unwrap();
    s.sound();
    // Inbox Emails until one has the Mailbox's id; it is never in the Mailbox.
    let last = 0;
    while (last < Number(team)) {
      last = Number(s.deliver());
    }
    s.store
      .setMailboxShares(
        team,
        [
          { letters: READ, principalId: "p-b" },
          { letters: READ, principalId: "p-c" },
        ],
        { actor: OWNER, targets: targets("p-b", "p-c") }
      )
      .unwrap();
    s.sound();
    const since = s.counter();
    s.store.destroyMailbox(team, false, OWNER).unwrap();
    s.sound();
    const none = { created: [], destroyed: [], updated: [] };
    expect(
      s.store.changesSince("Email", position(since)).unwrap()
    ).toMatchObject(none);
    // A sharee's own floor Change sits at their floor, so their Email/changes from it lists nothing.
    expect(
      s.store
        .shareeMailChangesSince(
          "Email",
          position(s.counter()),
          500,
          s.store.shareAccess("p-b", "user-p-b")
        )
        .unwrap()
    ).toMatchObject(none);
    expect(
      s.store
        .changesSince("Email", position(s.counter()), 500, "user-p-b")
        .unwrap()
    ).toMatchObject(none);
  });

  test("destroying an Address book shared with two sharees changes no card whose id is the book's", () => {
    const s = setup();
    const [book] = s.store.listAddressBooks();
    const team = s.store.createAddressBook({ name: "Team" }).unwrap();
    s.sound();
    // Cards in the default book until one has the Team book's id; it is never in that book.
    let last = 0;
    while (last < Number(team)) {
      last = Number(
        s.store
          .createCard({
            addressBookIds: [String(book?.id)],
            card: { name: { full: `Person ${last}` } },
          })
          .unwrap().id
      );
      s.sound();
    }
    s.store
      .setAddressBookShares(
        team,
        [
          { letters: READ, principalId: "p-b" },
          { letters: READ, principalId: "p-c" },
        ],
        { actor: OWNER, targets: targets("p-b", "p-c") }
      )
      .unwrap();
    s.sound();
    const since = s.counter();
    s.store.destroyAddressBook(team, false).unwrap();
    s.sound();
    expect(
      s.store.changesSince("ContactCard", position(since)).unwrap()
    ).toMatchObject({ created: [], destroyed: [], updated: [] });
  });
});

describe("Mailbox share letters (ADR 0057)", () => {
  test("a share may give the Keywords, adding and removing as the pair, making children and renaming, never p or a", () => {
    const s = setup();
    const team = s.store.createMailbox("Team").unwrap();
    s.sound();
    const share = (letters: string) => {
      const result = s.store.setMailboxShares(
        team,
        [{ letters, principalId: "p-b" }],
        { actor: OWNER, targets: targets("p-b") }
      );
      s.sound();
      return result;
    };
    for (const letters of ["lrst", "lrse", "lrsa"]) {
      expect(tagOf(share(letters)), letters).toBe("forbidden");
    }
    share("lrs").unwrap();
    expect(s.store.shareEdge("p-b")?.kinds).toEqual(["Mailbox"]);
    share("lrsw").unwrap();
    expect(s.store.mailboxShares().get(team)?.get("p-b")).toBe("lrsw");
    // A writing Mailbox share keeps the Session from listing the Account read only.
    expect(s.store.shareEdge("p-b")?.kinds).toEqual([
      "Mailbox",
      "Mailbox:write",
    ]);
    share("lrite").unwrap();
    expect(s.store.mailboxShares().get(team)?.get("p-b")).toBe("lrite");
    share("lrsk").unwrap();
    expect(s.store.mailboxShares().get(team)?.get("p-b")).toBe("lrsk");
    share("lrsx").unwrap();
    expect(s.store.mailboxShares().get(team)?.get("p-b")).toBe("lrsx");
    expect(s.store.shareEdge("p-b")?.kinds).toEqual([
      "Mailbox",
      "Mailbox:write",
    ]);
  });

  test("the guard reports a Mailbox share with p or a, or t without e", () => {
    const s = setup();
    const team = s.store.createMailbox("Team").unwrap();
    const plant = (letters: string) => {
      s.db.run("DELETE FROM object_shares");
      s.db.run(
        `INSERT INTO object_shares (kind, objectId, principalId, userId, rights, createdAt, changeId)
         VALUES ('Mailbox', ?, 'p-b', 'user-p-b', ?, 0, 1)`,
        Number(team),
        letters
      );
      return verifyInvariants(s.db).filter((v) => v.startsWith("sharing:"));
    };
    for (const letters of [
      "lrsw",
      "lrsi",
      "lrste",
      "lrsk",
      "lrsx",
      "lrswikxte",
    ]) {
      expect(plant(letters), letters).toEqual([]);
    }
    for (const letters of ["lrsa", "lrsp", "lrst", "lrse", "lrswipkxte"]) {
      expect(plant(letters), letters).toEqual([
        `sharing: Mailbox ${team} gives p-b rights "${letters}", not a share's`,
      ]);
    }
  });

  test("a share gives no i on the role Trash or Junk (D2), and keeps it elsewhere", () => {
    const s = setup();
    const team = s.store.createMailbox("Team").unwrap();
    s.sound();
    const trash = s.store.mailboxIdByRole("trash");
    const junk = s.store.mailboxIdByRole("junk");
    for (const id of [team, trash, junk]) {
      s.store
        .setMailboxShares(id, [{ letters: "lrswite", principalId: "p-b" }], {
          actor: OWNER,
          targets: targets("p-b"),
        })
        .unwrap();
      s.sound();
    }
    // Stored as given: the owner's shareWith shows what they gave.
    expect(s.store.mailboxShares().get(trash)?.get("p-b")).toBe("lrswite");
    const { shares } = s.store.shareAccess("p-b", "user-p-b");
    expect(shares.get(`Mailbox:${team}`)).toBe("lrswite");
    expect(shares.get(`Mailbox:${trash}`)).toBe("lrswte");
    expect(shares.get(`Mailbox:${junk}`)).toBe("lrswte");
  });
});

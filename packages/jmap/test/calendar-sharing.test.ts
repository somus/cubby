import type { ShareTarget } from "@cubby/store";
import { describe, expect, it } from "vitest";

import type { AccountBinding } from "../src/core/types";
import { account, call, field, ok, request, USING } from "./harness";
import type { Account } from "./harness";

type Objects = Record<string, Record<string, unknown>>;

/** Bulwark Lite 1.17.1's calendar share presets, all eight keys each, compared strictly. */
const NONE = {
  mayDelete: false,
  mayRSVP: false,
  mayReadFreeBusy: false,
  mayReadItems: false,
  mayShare: false,
  mayUpdatePrivate: false,
  mayWriteAll: false,
  mayWriteOwn: false,
};
const FREE_BUSY = { ...NONE, mayReadFreeBusy: true };
const READ = { ...FREE_BUSY, mayReadItems: true };
const READ_WRITE = {
  ...READ,
  mayRSVP: true,
  mayUpdatePrivate: true,
  mayWriteAll: true,
  mayWriteOwn: true,
};
const MANAGER = { ...READ_WRITE, mayDelete: true, mayShare: true };
const RSVP = { ...READ, mayRSVP: true };
const WRITE_OWN = { ...READ, mayWriteOwn: true };
const UPDATE_PRIVATE = { ...READ, mayUpdatePrivate: true };

const targets = (...ids: string[]): Map<string, ShareTarget> =>
  new Map(ids.map((id) => [id, { userId: `user-${id}` }]));

/** The owner, as the Account DO binds them: sharing on, the edge's targets. */
const owner = (...principals: string[]): Account => {
  const a = account("a1");
  a.binding.sharing = {
    actor: {
      credential: { kind: "appPassword", label: "Bulwark" },
      principalId: "a1",
      role: "admin",
      userId: "user-a1",
    },
    enabled: true,
    targets: targets(...principals),
  };
  a.binding.caller = {
    addresses: ["owner@example.com"],
    email: "owner@example.com",
    name: "Owner",
    principalId: "a1",
  };
  return a;
};

/** The same Account as a sharee with no Grant sees it: their shares read for each call. */
const sharee = (a: Account, principalId: string): Account => {
  const userId = `user-${principalId}`;
  const binding: AccountBinding = {
    ...a.binding,
    caller: {
      addresses: [
        `${principalId}@example.com`,
        `${principalId}.alias@example.com`,
      ],
      email: `${principalId}@example.com`,
      name: `Sharee ${principalId}`,
      principalId,
    },
    role: "reader",
    sharesOnly: true,
    sharing: {
      actor: { credential: null, principalId, role: null, userId },
      enabled: true,
      targets: targets("p-c", "p-d"),
    },
    subscriber: userId,
  };
  Object.defineProperty(binding, "shares", {
    enumerable: true,
    get: () => a.store.shareAccess(principalId, userId),
  });
  return { ...a, binding };
};

const calendars = (a: Account) => a.store.listCalendars();

const defaultCalendar = (a: Account): string =>
  String(calendars(a).find((c) => c.isDefault)?.id);

const newCalendar = (a: Account, name: string): string =>
  a.store.createCalendar({ name }).unwrap();

const share = (
  a: Account,
  calendarId: string,
  principalId: string,
  rights: Record<string, boolean> | null
) =>
  ok(a, "Calendar/set", {
    update: { [calendarId]: { [`shareWith/${principalId}`]: rights } },
  });

const created = async (
  a: Account,
  calendarId: string,
  extra: Record<string, unknown> = {}
): Promise<string> => {
  const set = await ok(a, "CalendarEvent/set", {
    create: {
      x: {
        calendarIds: { [calendarId]: true },
        duration: "PT1H",
        start: "2024-05-06T10:00:00",
        timeZone: "Etc/UTC",
        title: "Meeting",
        ...extra,
      },
    },
  });
  const id = (set.created as Objects | null)?.x?.id;
  if (typeof id !== "string") {
    throw new TypeError(JSON.stringify(set.notCreated));
  }
  return id;
};

/** An event the owner organizes with the sharee invited. */
const invitation = (principalId: string) => ({
  participants: {
    me: {
      calendarAddress: "mailto:owner@example.com",
      participationStatus: "accepted",
      roles: { attendee: true, owner: true },
    },
    you: {
      calendarAddress: `mailto:${principalId}@example.com`,
      participationStatus: "needs-action",
      roles: { attendee: true },
    },
  },
});

const ids = (list: unknown): string[] =>
  (list as { id: string }[]).map((entry) => entry.id).toSorted();

describe("Calendar sharing", () => {
  it("takes each of Bulwark's presets with every key and lists it back exactly", async () => {
    const a = owner("p-b");
    for (const [calendar, preset] of [
      [defaultCalendar(a), MANAGER],
      [newCalendar(a, "Team"), READ_WRITE],
      [newCalendar(a, "Busy"), FREE_BUSY],
      [newCalendar(a, "Read"), READ],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- each preset in turn, as Bulwark writes them
      const set = await share(a, calendar, "p-b", preset);
      expect(set.updated).toEqual({ [calendar]: null });
      // oxlint-disable-next-line no-await-in-loop -- read back after each write
      const list = await field(
        a,
        "Calendar/get",
        { ids: [calendar], properties: ["shareWith", "myRights"] },
        "list"
      );
      const [got] = list as Objects[];
      expect(got?.shareWith).toStrictEqual({ "p-b": preset });
    }
  });

  it("refuses a right the sharer lacks, but lets them rewrite what the sharee holds", async () => {
    const a = owner("p-b", "p-c");
    const team = newCalendar(a, "Team");
    await share(a, team, "p-b", { ...READ, mayShare: true });
    await share(a, team, "p-c", READ_WRITE);
    const b = sharee(a, "p-b");
    // p-b holds only read and share: giving p-c's write again, or narrowing it, passes.
    expect(
      await field(
        b,
        "Calendar/set",
        {
          update: {
            [team]: { "shareWith/p-c": { ...READ_WRITE, mayRSVP: true } },
          },
        },
        "updated"
      )
    ).toEqual({ [team]: null });
    expect(
      await field(
        b,
        "Calendar/set",
        { update: { [team]: { "shareWith/p-c": READ } } },
        "updated"
      )
    ).toEqual({ [team]: null });
    // Narrowing write to the rights it implies gives p-c nothing new either.
    await share(a, team, "p-c", READ_WRITE);
    expect(
      await field(
        b,
        "Calendar/set",
        {
          update: {
            [team]: {
              "shareWith/p-c": {
                ...READ,
                mayRSVP: true,
                mayUpdatePrivate: true,
                mayWriteOwn: true,
              },
            },
          },
        },
        "updated"
      )
    ).toEqual({ [team]: null });
    await share(a, team, "p-c", READ);
    const refused = await ok(b, "Calendar/set", {
      update: { [team]: { "shareWith/p-c": READ_WRITE } },
    });
    expect(refused.notUpdated).toMatchObject({
      [team]: { type: "forbidden" },
    });
  });

  it("shows a sharee only the Calendars they read, never one shared for free/busy alone", async () => {
    const a = owner("p-b");
    const read = newCalendar(a, "Read");
    const busy = newCalendar(a, "Busy");
    newCalendar(a, "Private");
    await share(a, read, "p-b", READ);
    await share(a, busy, "p-b", FREE_BUSY);
    const b = sharee(a, "p-b");
    const got = await ok(b, "Calendar/get", {});
    expect(ids(got.list)).toEqual([read]);
    expect(got.notFound).toEqual([]);
    const [entry] = got.list as Objects[];
    expect(entry).toMatchObject({
      isSubscribed: true,
      myRights: READ,
      name: "Read",
      shareWith: { "p-b": READ },
    });
    expect(
      await field(
        b,
        "Calendar/get",
        { ids: [busy, defaultCalendar(a)] },
        "notFound"
      )
    ).toEqual([busy, defaultCalendar(a)]);
    const changes = await ok(b, "Calendar/changes", {
      sinceState: String(got.state),
    });
    expect(changes.created).toEqual([]);
  });

  it("keeps a sharee's events, query and changes to the Calendars they read", async () => {
    const a = owner("p-b");
    const read = newCalendar(a, "Read");
    const hidden = await created(a, defaultCalendar(a));
    await share(a, read, "p-b", READ);
    const b = sharee(a, "p-b");
    const first = await ok(b, "CalendarEvent/get", {});
    const shown = await created(a, read);
    expect(ids(await field(b, "CalendarEvent/get", {}, "list"))).toEqual([
      shown,
    ]);
    expect(
      await field(b, "CalendarEvent/get", { ids: [hidden] }, "notFound")
    ).toEqual([hidden]);
    const query = await ok(b, "CalendarEvent/query", {
      calculateTotal: true,
      expandRecurrences: true,
      filter: { after: "2024-05-01T00:00:00", before: "2024-06-01T00:00:00" },
    });
    expect(query).toMatchObject({ ids: [shown], total: 1 });
    const changes = await ok(b, "CalendarEvent/changes", {
      sinceState: String(first.state),
    });
    expect(changes).toMatchObject({
      created: [shown],
      destroyed: [],
      updated: [],
    });
    // Moved out of what they read, the event is destroyed for them.
    await ok(a, "CalendarEvent/set", {
      update: { [shown]: { calendarIds: { [defaultCalendar(a)]: true } } },
    });
    expect(
      await ok(b, "CalendarEvent/changes", { sinceState: String(first.state) })
    ).toMatchObject({ created: [], destroyed: [shown], updated: [] });
  });

  it("lists a sharee's own Participant identities, never the owner's", async () => {
    const a = owner("p-b");
    a.store
      .createIdentity({ email: "owner@example.com", name: "Owner" })
      .unwrap();
    await share(a, newCalendar(a, "Read"), "p-b", READ);
    const b = sharee(a, "p-b");
    const got = await ok(b, "ParticipantIdentity/get", {});
    expect(
      (got.list as Objects[]).map((identity) => [
        identity.calendarAddress,
        identity.isDefault,
      ])
    ).toEqual([
      ["mailto:p-b@example.com", true],
      ["mailto:p-b.alias@example.com", false],
    ]);
    expect(
      await ok(b, "ParticipantIdentity/changes", {
        sinceState: String(got.state),
      })
    ).toMatchObject({ created: [], destroyed: [], updated: [] });
  });

  it("lets a mayRSVP sharee answer for themselves and for no one else", async () => {
    const a = owner("p-b");
    const team = newCalendar(a, "Team");
    const meeting = await created(a, team, invitation("p-b"));
    await share(a, team, "p-b", RSVP);
    const b = sharee(a, "p-b");
    const set = await ok(b, "CalendarEvent/set", {
      update: {
        [meeting]: { "participants/you/participationStatus": "accepted" },
      },
    });
    expect(set.updated).toMatchObject({ [meeting]: expect.anything() });
    const refused = await ok(b, "CalendarEvent/set", {
      update: {
        [meeting]: { "participants/me/participationStatus": "declined" },
      },
    });
    expect(refused.notUpdated).toMatchObject({
      [meeting]: { type: "forbidden" },
    });
    const retitled = await ok(b, "CalendarEvent/set", {
      update: { [meeting]: { title: "Mine now" } },
    });
    expect(retitled.notUpdated).toMatchObject({
      [meeting]: { type: "forbidden" },
    });
    // Their per-user values need mayUpdatePrivate.
    const colored = await ok(b, "CalendarEvent/set", {
      update: { [meeting]: { color: "red" } },
    });
    expect(colored.notUpdated).toMatchObject({
      [meeting]: { type: "forbidden" },
    });
    expect(
      a.store.getEvents([meeting], { owner: true }).get(meeting)?.event
        .participants
    ).toMatchObject({
      me: { participationStatus: "accepted" },
      you: { participationStatus: "accepted" },
    });
  });

  it("answers an occurrence's reply through a synthetic id under mayRSVP", async () => {
    const a = owner("p-b");
    const team = newCalendar(a, "Team");
    const series = await created(a, team, {
      ...invitation("p-b"),
      recurrenceRule: {
        "@type": "RecurrenceRule",
        count: 3,
        frequency: "weekly",
      },
    });
    await share(a, team, "p-b", RSVP);
    const b = sharee(a, "p-b");
    const set = await ok(b, "CalendarEvent/set", {
      update: {
        [`${series}_20240513T100000`]: {
          "participants/you/participationStatus": "tentative",
        },
      },
    });
    expect(set.notUpdated).toBeNull();
  });

  it("lets a mayWriteOwn sharee write only events they own or no one owns", async () => {
    const a = owner("p-b");
    const team = newCalendar(a, "Team");
    const owners = await created(a, team, invitation("p-b"));
    const nobodys = await created(a, team);
    await share(a, team, "p-b", WRITE_OWN);
    const b = sharee(a, "p-b");
    const set = await ok(b, "CalendarEvent/set", {
      create: {
        mine: {
          calendarIds: { [team]: true },
          duration: "PT1H",
          participants: {
            b: {
              calendarAddress: "mailto:P-B.alias@example.com",
              roles: { owner: true },
            },
          },
          start: "2024-05-07T10:00:00",
          timeZone: "Etc/UTC",
          title: "Mine",
        },
        theirs: {
          calendarIds: { [team]: true },
          participants: {
            o: {
              calendarAddress: "mailto:owner@example.com",
              roles: { owner: true },
            },
          },
          start: "2024-05-07T10:00:00",
          title: "Theirs",
        },
      },
      destroy: [owners],
      update: { [nobodys]: { title: "Anyone's" } },
    });
    expect(Object.keys(set.created as Objects)).toEqual(["mine"]);
    expect(set.notCreated).toMatchObject({ theirs: { type: "forbidden" } });
    expect(set.notDestroyed).toMatchObject({ [owners]: { type: "forbidden" } });
    expect(set.updated).toMatchObject({ [nobodys]: expect.anything() });
  });

  it("lets a mayUpdatePrivate sharee set their own values and nothing shared", async () => {
    const a = owner("p-b");
    const team = newCalendar(a, "Team");
    const meeting = await created(a, team);
    await share(a, team, "p-b", UPDATE_PRIVATE);
    const b = sharee(a, "p-b");
    const set = await ok(b, "CalendarEvent/set", {
      update: { [meeting]: { color: "red", title: "Renamed" } },
    });
    expect(set.notUpdated).toMatchObject({ [meeting]: { type: "forbidden" } });
    const own = await ok(b, "CalendarEvent/set", {
      update: { [meeting]: { color: "red" } },
    });
    expect(own.notUpdated).toBeNull();
  });

  it("refuses a sharee's scheduling messages and their private events", async () => {
    const a = owner("p-b");
    const team = newCalendar(a, "Team");
    await share(a, team, "p-b", READ_WRITE);
    const b = sharee(a, "p-b");
    expect(
      await call(b, "CalendarEvent/set", {
        create: { x: { calendarIds: { [team]: true }, title: "x" } },
        sendSchedulingMessages: true,
      })
    ).toMatchObject(["error", { type: "forbidden" }]);
    const set = await ok(b, "CalendarEvent/set", {
      create: {
        x: {
          calendarIds: { [team]: true },
          privacy: "private",
          start: "2024-05-07T10:00:00",
          title: "x",
        },
      },
    });
    expect(set.notCreated).toMatchObject({
      x: { properties: ["privacy"], type: "invalidProperties" },
    });
  });

  it("tells a sharee a destroyed Calendar was theirs, and the owner of what sharees change", async () => {
    const a = owner("p-b");
    const team = newCalendar(a, "Team");
    await share(a, team, "p-b", READ_WRITE);
    const b = sharee(a, "p-b");
    const before = await ok(a, "CalendarEventNotification/get", {});
    const made = await created(b, team, { title: "From a sharee" });
    const listed = await ok(a, "CalendarEventNotification/query", {
      sort: [{ isAscending: true, property: "created" }],
    });
    expect(listed.ids).toHaveLength(1);
    const notifications = await field(
      a,
      "CalendarEventNotification/get",
      { ids: listed.ids },
      "list"
    );
    const [notification] = notifications as Objects[];
    expect(notification).toMatchObject({
      calendarEventId: made,
      changedBy: {
        calendarAddress: "mailto:p-b@example.com",
        email: "p-b@example.com",
        name: "Sharee p-b",
        principalId: "p-b",
      },
      event: { title: "From a sharee" },
      isDraft: false,
      type: "created",
    });
    // Its author does not see it.
    expect(
      await field(b, "CalendarEventNotification/query", {}, "ids")
    ).toEqual([]);
    expect(
      await ok(a, "CalendarEventNotification/changes", {
        sinceState: String(before.state),
      })
    ).toMatchObject({ created: listed.ids });
    await ok(b, "CalendarEvent/set", {
      update: { [made]: { title: "Renamed" } },
    });
    const updated = (await field(
      a,
      "CalendarEventNotification/query",
      { filter: { type: "updated" } },
      "ids"
    )) as string[];
    const patches = await field(
      a,
      "CalendarEventNotification/get",
      { ids: updated },
      "list"
    );
    const [patched] = patches as Objects[];
    expect(patched).toMatchObject({
      event: { title: "From a sharee" },
      eventPatch: { title: "Renamed" },
    });
    // Dismissed by the owner, it is gone for them alone.
    const { state } = await ok(a, "CalendarEventNotification/get", {});
    const destroyed = await ok(a, "CalendarEventNotification/set", {
      destroy: updated,
    });
    expect(destroyed.destroyed).toEqual(updated);
    expect(
      await ok(a, "CalendarEventNotification/changes", {
        sinceState: String(state),
      })
    ).toMatchObject({ destroyed: updated });
  });

  it("shows a sharee's change to the Calendar's other readers, and to no one else", async () => {
    const a = owner("p-b", "p-c", "p-d");
    const team = newCalendar(a, "Team");
    const other = newCalendar(a, "Other");
    const secret = await created(a, team, { privacy: "private" });
    await share(a, team, "p-b", READ_WRITE);
    await share(a, team, "p-c", READ);
    await share(a, other, "p-d", READ);
    const b = sharee(a, "p-b");
    const c = sharee(a, "p-c");
    const d = sharee(a, "p-d");
    const before = await ok(d, "CalendarEventNotification/get", {});
    await created(b, team, { title: "Public" });
    expect(
      await field(c, "CalendarEventNotification/query", {}, "ids")
    ).toEqual([expect.any(String)]);
    expect(
      await field(d, "CalendarEventNotification/query", {}, "ids")
    ).toEqual([]);
    expect(
      await ok(d, "CalendarEventNotification/changes", {
        sinceState: String(before.state),
      })
    ).toMatchObject({ created: [], destroyed: [], updated: [] });
    // A sharee changes no private event, so none of its changes reaches another sharee.
    expect(
      await field(
        b,
        "CalendarEvent/set",
        { update: { [secret]: { title: "x" } } },
        "notUpdated"
      )
    ).toMatchObject({ [secret]: { type: "forbidden" } });
  });

  it("drops a destroyed Calendar's shares and tells its sharees", async () => {
    const a = owner("p-b");
    const team = newCalendar(a, "Team");
    await share(a, team, "p-b", READ);
    const set = await ok(a, "Calendar/set", { destroy: [team] });
    expect(set.destroyed).toEqual([team]);
    expect(a.store.calendarShares().get(team)).toBeUndefined();
    expect(
      a.db
        .exec<{ kind: string; payloadJson: string }>(
          "SELECT kind, payloadJson FROM jobs WHERE kind = 'share notice'"
        )
        .map((row) => {
          const { after, name } = JSON.parse(row.payloadJson);
          return [after, name];
        })
    ).toEqual([
      ["lr0", "Team"],
      ["", "Team"],
    ]);
  });

  it("keeps CalendarEvent/parse from a sharee: no blob of the Account is theirs", async () => {
    const a = owner("p-b");
    await share(a, newCalendar(a, "Read"), "p-b", READ);
    const b = sharee(a, "p-b");
    const response = await request(
      b,
      [["CalendarEvent/parse", { accountId: "a1", blobIds: ["Bxyz"] }, "p"]],
      { using: USING }
    );
    expect(response.methodResponses[0]?.[1]).toMatchObject({
      notFound: ["Bxyz"],
    });
  });

  it("answers a notification filter or sort it cannot process as unsupported, a malformed one as invalid", async () => {
    const a = owner();
    const cases = [
      [{ filter: { text: "x" } }, "unsupportedFilter"],
      [{ filter: { conditions: [], operator: "AND" } }, "unsupportedFilter"],
      [{ sort: [{ property: "type" }] }, "unsupportedSort"],
      [{ filter: { after: "yesterday" } }, "invalidArguments"],
      [{ sort: [{ property: 1 }] }, "invalidArguments"],
    ] as const;
    const asked = [
      ["CalendarEventNotification/query", {}],
      ["CalendarEventNotification/queryChanges", { sinceQueryState: "1.0" }],
    ] as const;
    const answers = await Promise.all(
      asked.flatMap(([method, since]) =>
        cases.map(([args]) => call(a, method, { ...since, ...args }))
      )
    );
    expect(answers).toMatchObject(
      asked.flatMap(() => cases.map(([, type]) => ["error", { type }]))
    );
  });
});

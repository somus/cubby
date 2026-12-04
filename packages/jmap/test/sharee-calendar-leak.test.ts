// No id, count or content of a Calendar, event or notification a sharee cannot read leaves any
// method (ADR 0031; JMAP Calendars 4.1, 5.7, 7; RFC 8621 §9.5): a property test over random
// Calendars, events and shares, calling every registered method with every id there is, expanded
// queries, parse and copy included, then writing every id.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { AccountBinding } from "../src/core/types";
import { METHODS } from "../src/methods";
import { account, request } from "./harness";
import type { Account, Call } from "./harness";

const CORE = "urn:ietf:params:jmap:core";
const CALENDARS = "urn:ietf:params:jmap:calendars";
const PRINCIPALS = "urn:ietf:params:jmap:principals";
/** RFC 8620 `maxCallsInRequest`. */
const CALLS_PER_REQUEST = 16;

/** A share's letters as the store keeps them: none, free/busy, read, write all, RSVP, write own. */
const SHARES = ["none", "0", "lr", "lrwite", "lr3", "lr1"] as const;
type Share = (typeof SHARES)[number];

interface EventSpec {
  /** 0 the default Calendar, 1..4 the extra ones. */
  calendar: number;
  privacy: "public" | "private" | "secret";
  recurs: boolean;
  /** The sharee is invited, so their replies are theirs to make. */
  invited: boolean;
}

interface World {
  shared: Share[];
  events: EventSpec[];
  /** Events the owner moves after the sharee's first look, by index, to a Calendar. */
  moves: [event: number, calendar: number][];
  /** Events another sharee, with write on every extra Calendar, retitles. */
  edits: number[];
  /** Events the owner then makes private or secret, by index. */
  hides: [event: number, privacy: "private" | "secret"][];
}

const worldOf: fc.Arbitrary<World> = fc.record({
  edits: fc.array(fc.integer({ max: 9, min: 0 }), { maxLength: 4 }),
  events: fc.array(
    fc.record({
      calendar: fc.integer({ max: 4, min: 0 }),
      invited: fc.boolean(),
      privacy: fc.constantFrom("public", "public", "private", "secret"),
      recurs: fc.boolean(),
    }),
    { maxLength: 10, minLength: 1 }
  ),
  hides: fc.array(
    fc.tuple(
      fc.integer({ max: 9, min: 0 }),
      fc.constantFrom("private" as const, "secret" as const)
    ),
    { maxLength: 2 }
  ),
  moves: fc.array(
    fc.tuple(fc.integer({ max: 9, min: 0 }), fc.integer({ max: 4, min: 0 })),
    { maxLength: 4 }
  ),
  shared: fc.array(fc.constantFrom(...SHARES), {
    maxLength: 4,
    minLength: 4,
  }),
});

const OWNER = { owner: true } as const;

/**
 * A sharee's view of `owner`, their shares read for each call, as the Account binds them; with
 * `grant`, a reader's Grant beside them.
 */
const asSharee = (
  owner: Account,
  principalId: string,
  grant = false
): Account => {
  const userId = `user-${principalId}`;
  const binding: AccountBinding = {
    ...owner.binding,
    caller: {
      addresses: [`${principalId}@example.com`],
      email: `${principalId}@example.com`,
      name: principalId,
      principalId,
    },
    capabilities: new Set([CORE, CALENDARS]),
    role: "reader",
    sharesOnly: !grant,
    sharing: {
      actor: {
        credential: null,
        principalId,
        role: grant ? "reader" : null,
        userId,
      },
      enabled: true,
      targets: new Map([["q", { userId: "user-q" }]]),
    },
    subscriber: userId,
  };
  Object.defineProperty(binding, "shares", {
    enumerable: true,
    get: () => owner.store.shareAccess(principalId, userId),
  });
  return { ...owner, binding };
};

const ACTOR = {
  credential: null,
  principalId: "a1",
  role: "admin" as const,
  userId: "owner",
};

/** The owner's Calendars and events for a world, shared as it says, with q writing every extra one. */
const seed = (owner: Account, world: World) => {
  const { store } = owner;
  const calendars = [
    String(store.listCalendars().find((c) => c.isDefault)?.id),
    ...[1, 2, 3, 4].map((n) =>
      store.createCalendar({ name: `Calendar ${n}` }).unwrap()
    ),
  ];
  const targets = new Map([
    ["p", { userId: "user-p" }],
    ["q", { userId: "user-q" }],
  ]);
  for (const [index, letters] of world.shared.entries()) {
    const calendar = calendars[index + 1] ?? "";
    const requests = [{ letters: "lrwite", principalId: "q" }];
    if (letters !== "none") {
      requests.push({ letters, principalId: "p" });
    }
    store
      .setCalendarShares(calendar, requests, { actor: ACTOR, targets })
      .unwrap();
  }
  const events = world.events.map(
    (spec, n) =>
      store
        .createEvent(
          {
            calendarId: calendars[spec.calendar] ?? "",
            event: {
              duration: "PT1H",
              privacy: spec.privacy,
              start: "2024-05-06T10:00:00",
              timeZone: "Etc/UTC",
              title: `Event ${n}`,
              uid: `u${n}`,
              ...(spec.recurs
                ? {
                    recurrenceRule: {
                      "@type": "RecurrenceRule",
                      count: 3,
                      frequency: "weekly",
                    },
                  }
                : {}),
              ...(spec.invited
                ? {
                    participants: {
                      o: {
                        calendarAddress: "mailto:owner@example.com",
                        roles: { owner: true },
                      },
                      p: {
                        calendarAddress: "mailto:p@example.com",
                        participationStatus: "needs-action",
                      },
                    },
                  }
                : {}),
            },
          },
          OWNER
        )
        .unwrap().id
  );
  const readable = new Set(
    calendars.filter((_, index) =>
      ["lr", "lrwite", "lr3", "lr1"].includes(world.shared[index - 1] ?? "none")
    )
  );
  const visible = () =>
    new Set(
      events.filter((id) => {
        const record = store.getEvents([id], OWNER).get(id);
        return (
          record !== undefined &&
          readable.has(record.calendarId) &&
          record.event.privacy !== "secret"
        );
      })
    );
  return { calendars, events, readable, visible };
};

type Seeded = ReturnType<typeof seed>;

/** The owner makes the event private or secret. */
const hide = (
  owner: Account,
  id: string,
  privacy: "private" | "secret"
): void => {
  const current = owner.store.getEvents([id], OWNER).get(id);
  owner.store
    .replaceEvent(
      id,
      {
        calendarId: current?.calendarId ?? "",
        event: { ...current?.event, privacy },
      },
      OWNER
    )
    .unwrap();
};

/** The owner's moves and q's edits, and every event readable at any moment from the first look on. */
const changeWorld = async (
  owner: Account,
  world: World,
  seeded: Seeded
): Promise<Set<string>> => {
  const { calendars, events, visible } = seeded;
  const everSeen = visible();
  for (const [index, calendar] of world.moves) {
    const id = events[index % events.length] ?? "";
    const current = owner.store.getEvents([id], OWNER).get(id);
    owner.store
      .replaceEvent(
        id,
        { calendarId: calendars[calendar] ?? "", event: current?.event },
        OWNER
      )
      .unwrap();
    for (const event of visible()) {
      everSeen.add(event);
    }
  }
  const q = asSharee(owner, "q");
  await request(
    q,
    [
      [
        "CalendarEvent/set",
        {
          accountId: "a1",
          update: Object.fromEntries(
            world.edits.map((n) => [
              events[n % events.length] ?? "",
              { title: "Edited by q" },
            ])
          ),
        },
        "e",
      ],
    ],
    { using: [CORE, CALENDARS] }
  );
  for (const [index, privacy] of world.hides) {
    hide(owner, events[index % events.length] ?? "", privacy);
  }
  // A secret event made private is seen again.
  for (const event of visible()) {
    everSeen.add(event);
  }
  return everSeen;
};

/** An entry of a list of ids or of objects with one: its id. */
const entryId = (entry: unknown): string[] => {
  if (typeof entry === "string") {
    return [entry];
  }
  return entry && typeof entry === "object" && "id" in entry
    ? [String((entry as { id: unknown }).id)]
    : [];
};

/** The id-bearing properties, and how each names its ids. */
const idsOf = (value: unknown): string[] => {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(entryId);
  }
  return value && typeof value === "object" ? Object.keys(value) : [];
};

interface Named {
  own: Set<string>;
  calendars: Set<string>;
  events: Set<string>;
}

/** The top-level properties of a response that list its type's ids. */
const TOP_ID_LISTS = new Set([
  "ids",
  "list",
  "created",
  "updated",
  "destroyed",
  "added",
  "removed",
]);

/** The set one property's ids go in, and the ids it names; none for any other property. */
const idsAt = (
  key: string,
  item: unknown,
  top: boolean
): [keyof Named, string[]] | null => {
  if (key === "calendarIds") {
    return ["calendars", idsOf(item)];
  }
  if (key === "calendarEventId" || key === "baseEventId") {
    return ["events", [String(item)]];
  }
  if (key === "existingId" || key === "id" || (top && TOP_ID_LISTS.has(key))) {
    return ["own", idsOf(item)];
  }
  return null;
};

/** Every id a response names, by what it names: objects of the method's type, Calendars, events. */
/** The properties of a value to look in: an array's members, an object's entries. */
const entriesOf = (value: unknown): [string, unknown][] => {
  if (Array.isArray(value)) {
    return value.map((item) => ["", item]);
  }
  return value && typeof value === "object" ? Object.entries(value) : [];
};

/** A notification's event is the event's data, not ids it names. */
const DATA = new Set(["event", "eventPatch"]);

const namedIn = (value: unknown, into: Named, top = true): void => {
  for (const [key, item] of entriesOf(value)) {
    const [set, ids] = idsAt(key, item, top) ?? ["own", []];
    for (const id of ids) {
      into[set].add(id);
    }
    if (!DATA.has(key)) {
      namedIn(item, into, false);
    }
  }
};

/** The base of a synthetic id. */
const baseOf = (id: string): string => id.split("_")[0] ?? id;

/** An id no object has: what an invisible one must answer like. */
const MISSING = "9999";

/** The arguments of the methods that take more than ids and states. */
const EXTRA_ARGS: Readonly<
  Record<string, (ids: string[]) => Record<string, unknown>>
> = {
  "CalendarEvent/copy": (ids) => ({
    create: Object.fromEntries(ids.map((id) => [`c${id}`, { id }])),
    fromAccountId: "a1",
  }),
  "CalendarEvent/parse": (ids) => ({ blobIds: ids }),
  // An expanded query, synthetic ids and all.
  "CalendarEvent/query": () => ({
    calculateTotal: true,
    expandRecurrences: true,
    filter: { after: "2024-05-01T00:00:00", before: "2024-07-01T00:00:00" },
  }),
  "CalendarEventNotification/query": () => ({ calculateTotal: true }),
};

/** The arguments every method gets: every id, and the sharee's states where it takes one. */
const argsFor = (
  name: string,
  ids: string[],
  states: Record<string, string>
): Record<string, unknown> => {
  const [type = "", method = ""] = name.split("/");
  const since: Record<string, Record<string, unknown>> = {
    changes: { sinceState: states[type] ?? "" },
    queryChanges: {
      calculateTotal: true,
      sinceQueryState: states[`${type}Query`] ?? "",
    },
  };
  return {
    accountId: "a1",
    ids,
    ...since[method],
    ...EXTRA_ARGS[name]?.(ids),
  };
};

/** Every registered method, in Requests of 16 calls; each answer with the method that made it. */
const callEvery = async (
  sharee: Account,
  ids: string[],
  states: Record<string, string>
): Promise<[method: string, name: string, args: Record<string, unknown>][]> => {
  const calls: Call[] = [...METHODS.keys()].map((name, n) => [
    name,
    argsFor(name, ids, states),
    `m${n}`,
  ]);
  const batches = Array.from(
    { length: Math.ceil(calls.length / CALLS_PER_REQUEST) },
    (_, n) => calls.slice(n * CALLS_PER_REQUEST, (n + 1) * CALLS_PER_REQUEST)
  );
  const responses = await Promise.all(
    batches.map((batch) =>
      request(sharee, batch, { using: [CORE, CALENDARS, PRINCIPALS] })
    )
  );
  return responses
    .flatMap((response) => response.methodResponses)
    .map(([name, args], index) => [calls[index]?.[0] ?? "", name, args]);
};

/** The sharee's first look: the states their later calls start from. */
const firstLook = async (sharee: Account): Promise<Record<string, string>> => {
  const first = await request(
    sharee,
    [
      ["Calendar/get", { accountId: "a1" }, "c"],
      ["CalendarEvent/get", { accountId: "a1" }, "e"],
      ["CalendarEvent/query", { accountId: "a1" }, "q"],
      ["CalendarEventNotification/get", { accountId: "a1" }, "n"],
      ["CalendarEventNotification/query", { accountId: "a1" }, "nq"],
      ["ParticipantIdentity/get", { accountId: "a1" }, "p"],
    ],
    { using: [CORE, CALENDARS] }
  );
  const [cal, event, query, notes, notesQuery, identities] =
    first.methodResponses.map(([, args]) => args);
  return {
    Calendar: String(cal?.state),
    CalendarEvent: String(event?.state),
    CalendarEventNotification: String(notes?.state),
    CalendarEventNotificationQuery: String(notesQuery?.queryState),
    CalendarEventQuery: String(query?.queryState),
    ParticipantIdentity: String(identities?.state),
  };
};

/** The notifications p may see: of a Calendar they read, not theirs, and of no private event. */
const visibleNotifications = (owner: Account, seeded: Seeded): Set<string> =>
  new Set(
    owner.db
      .exec<{ id: number; calendarId: number }>(
        "SELECT id, calendarId FROM calendar_notifications WHERE ownerOnly = 0"
      )
      .filter((row) => seeded.readable.has(String(row.calendarId)))
      .map((row) => String(row.id))
  );

/** Each method's ids are of what the sharee may see. */
const checkAnswer = (
  method: string,
  args: Record<string, unknown>,
  seeded: Seeded,
  everSeen: ReadonlySet<string>,
  notifications: ReadonlySet<string>
): void => {
  const named = {
    calendars: new Set<string>(),
    events: new Set<string>(),
    own: new Set<string>(),
  };
  namedIn({ ...args, notCreated: {}, notFound: [] }, named);
  const [type] = method.split("/");
  for (const id of named.calendars) {
    expect(seeded.readable.has(id), `${method} names Calendar ${id}`).toBe(
      true
    );
  }
  for (const id of named.events) {
    expect(everSeen.has(baseOf(id)), `${method} names event ${id}`).toBe(true);
  }
  for (const id of named.own) {
    if (type === "Calendar") {
      expect(seeded.readable.has(id), `${method} names ${id}`).toBe(true);
    } else if (type === "CalendarEvent") {
      expect(
        everSeen.has(baseOf(id)) || id.startsWith("c"),
        `${method} names ${id}`
      ).toBe(true);
    } else if (type === "CalendarEventNotification") {
      expect(notifications.has(id), `${method} names ${id}`).toBe(true);
    } else if (type === "ParticipantIdentity") {
      expect(id.startsWith("s"), `${method} names ${id}`).toBe(true);
    }
  }
};

type SetAnswer = Record<string, Record<string, unknown> | null | undefined>;

/** Each refusal of an id the sharee cannot see is the refusal of one that does not exist. */
const refusedAsMissing = (
  answer: SetAnswer,
  ids: readonly string[],
  hidden: (id: string) => boolean
): void => {
  const refused = {
    ...answer.notUpdated,
    ...answer.notDestroyed,
  } as Record<string, unknown>;
  const shape = (id: string) =>
    JSON.stringify(refused[id] ?? null).replaceAll(id, "<id>");
  for (const id of ids.filter(hidden)) {
    expect(shape(id), `${id} answers as missing`).toBe(shape(MISSING));
  }
};

/**
 * The sharee's writes: an event with each owner uid in a Calendar they write, then updates and
 * destroys of every event and Calendar. A taken uid names only an event they see, and each
 * invisible id is refused exactly as a missing one.
 */
/** A Calendar the sharee writes all of, if any; else the default, which they cannot. */
const writableCalendar = (seeded: Seeded, world: World): string =>
  seeded.calendars.find((_, index) => world.shared[index - 1] === "lrwite") ??
  seeded.calendars[0] ??
  "";

/** The sharee's writes: an event with each owner uid, then updates and destroys of every id. */
const writeCalls = (seeded: Seeded, world: World, into: string): Call[] => {
  const create = Object.fromEntries(
    world.events.map((_, n) => [
      `k${n}`,
      {
        calendarIds: { [into]: true },
        start: "2024-05-06T10:00:00",
        title: "Same uid",
        uid: `u${n}`,
      },
    ])
  );
  const each = (ids: readonly string[], patch: Record<string, unknown>) =>
    Object.fromEntries([...ids, MISSING].map((id) => [id, patch]));
  return [
    ["CalendarEvent/set", { accountId: "a1", create }, "c"],
    [
      "CalendarEvent/set",
      { accountId: "a1", update: each(seeded.events, { title: "Renamed" }) },
      "u",
    ],
    [
      "Calendar/set",
      {
        accountId: "a1",
        update: each(seeded.calendars, {
          "shareWith/q": { mayReadFreeBusy: true },
        }),
      },
      "s",
    ],
    [
      "CalendarEvent/set",
      { accountId: "a1", destroy: [...seeded.events, MISSING] },
      "d",
    ],
    [
      "Calendar/set",
      { accountId: "a1", destroy: [...seeded.calendars.slice(1), MISSING] },
      "x",
    ],
  ];
};

/** A create refused for a uid an event the sharee cannot see holds names no id. */
const checkTakenUids = (
  created: SetAnswer | undefined,
  seeded: Seeded,
  seen: ReadonlySet<string>
): void => {
  for (const [n, refusal] of Object.entries(created?.notCreated ?? {})) {
    if (!seen.has(seeded.events[Number(n.slice(1))] ?? "")) {
      expect(refusal).not.toHaveProperty("existingId");
    }
  }
};

const checkWrites = async (
  sharee: Account,
  seeded: Seeded,
  world: World,
  everSeen: ReadonlySet<string>
): Promise<void> => {
  const seen = seeded.visible();
  const into = writableCalendar(seeded, world);
  const response = await request(sharee, writeCalls(seeded, world, into), {
    using: [CORE, CALENDARS],
  });
  const answers = response.methodResponses.map(
    ([name, args]) => [name, args as SetAnswer] as const
  );
  for (const [name, args] of answers) {
    expect(name).not.toBe("error");
    checkAnswer(name, args, seeded, everSeen, new Set());
  }
  const [created, updated, shared, destroyed, calendarsDestroyed] = answers.map(
    ([, args]) => args
  );
  checkTakenUids(created, seeded, seen);
  refusedAsMissing(updated ?? {}, seeded.events, (id) => !seen.has(id));
  refusedAsMissing(destroyed ?? {}, seeded.events, (id) => !seen.has(id));
  const hiddenCalendar = (id: string) => !seeded.readable.has(id);
  refusedAsMissing(shared ?? {}, seeded.calendars, hiddenCalendar);
  refusedAsMissing(
    calendarsDestroyed ?? {},
    seeded.calendars.slice(1),
    hiddenCalendar
  );
};

describe("a sharee sees nothing of a Calendar they cannot read", () => {
  it("holds for every method, before and after the owner's and others' changes", async () => {
    await fc.assert(
      fc.asyncProperty(worldOf, async (world) => {
        const owner = account("a1");
        const seeded = seed(owner, world);
        const sharee = asSharee(owner, "p");
        const states = await firstLook(sharee);
        const everSeen = await changeWorld(owner, world, seeded);
        const notifications = visibleNotifications(owner, seeded);
        const synthetic = seeded.events.map((id) => `${id}_20240513T100000`);
        const noteIds = owner.db
          .exec<{ id: number }>("SELECT id FROM calendar_notifications")
          .map((row) => String(row.id));
        const answers = await callEvery(
          sharee,
          [
            ...new Set([
              ...seeded.calendars,
              ...seeded.events,
              ...synthetic,
              ...noteIds,
            ]),
          ],
          states
        );
        // Only Calendars methods, and Core/echo, answer a sharee here; echo returns its own call.
        const answered = answers.filter(
          ([method, name]) => name !== "error" && method !== "Core/echo"
        );
        for (const [method, , args] of answered) {
          expect(method).toMatch(
            /^(?:Calendar|CalendarEvent|CalendarEventNotification|ParticipantIdentity)\//u
          );
          checkAnswer(method, args, seeded, everSeen, notifications);
        }
        const answer = (method: string) =>
          answered.find(([name]) => name === method)?.[2] ?? {};
        const seen = seeded.visible();
        expect(
          new Set(
            ((answer("CalendarEvent/get").list ?? []) as { id: string }[]).map(
              (entry) => baseOf(entry.id)
            )
          )
        ).toEqual(
          new Set([...seen].filter((id) => seeded.events.includes(id)))
        );
        expect(
          ((answer("Calendar/get").list ?? []) as { id: string }[])
            .map((entry) => entry.id)
            .toSorted()
        ).toEqual(
          [...seeded.readable]
            .filter((id) => seeded.calendars.includes(id))
            .toSorted()
        );
        await checkWrites(sharee, seeded, world, everSeen);
      }),
      { numRuns: 40 }
    );
  });
});

/** One Calendar shared with q to write and p to read, holding one public event of the owner's. */
const sharedEvent = (event: Record<string, unknown> = {}, grant = false) => {
  const owner = account("a1");
  const team = owner.store.createCalendar({ name: "Team" }).unwrap();
  owner.store
    .setCalendarShares(
      team,
      [
        { letters: "lrwite", principalId: "q" },
        { letters: "lr", principalId: "p" },
      ],
      {
        actor: ACTOR,
        targets: new Map([
          ["p", { userId: "user-p" }],
          ["q", { userId: "user-q" }],
        ]),
      }
    )
    .unwrap();
  const { id } = owner.store
    .createEvent(
      {
        calendarId: team,
        event: {
          duration: "PT1H",
          start: "2024-05-06T10:00:00",
          timeZone: "Etc/UTC",
          title: "Public",
          uid: "u1",
          ...event,
        },
      },
      OWNER
    )
    .unwrap();
  return {
    id,
    owner,
    p: asSharee(owner, "p", grant),
    q: asSharee(owner, "q"),
    team,
  };
};

/** One call's answer. */
const answer = async (
  caller: Account,
  method: string,
  args: Record<string, unknown>
): Promise<[string, Record<string, unknown>]> => {
  const response = await request(
    caller,
    [[method, { accountId: "a1", ...args }, "r"]],
    { using: [CORE, CALENDARS] }
  );
  const [name = "", body = {}] = response.methodResponses[0] ?? [];
  return [name, body];
};

/** A participant who attends. */
const attendee = (address: string) => ({
  calendarAddress: `mailto:${address}`,
  roles: { attendee: true },
});

describe("what a reader once saw goes when they may no longer see it", () => {
  it("hides a sharee's notifications of an event the owner makes private", async () => {
    const { id, owner, p, q } = sharedEvent();
    await answer(q, "CalendarEvent/set", {
      update: { [id]: { title: "Edited by q" } },
    });
    const [, seen] = await answer(p, "CalendarEventNotification/get", {});
    expect(seen.list).toHaveLength(1);
    hide(owner, id, "private");
    const [, after] = await answer(p, "CalendarEventNotification/get", {});
    expect(after.list).toEqual([]);
    expect(
      await answer(p, "CalendarEventNotification/changes", {
        sinceState: seen.state,
      })
    ).toMatchObject(["error", { type: "cannotCalculateChanges" }]);
    const [, owners] = await answer(owner, "CalendarEventNotification/get", {});
    expect(owners.list).toHaveLength(1);
  });

  it("shows a reader who may not change an event with hideAttendees only owners and themselves in its notifications", async () => {
    const { id, p, q } = sharedEvent({
      hideAttendees: true,
      participants: {
        o: {
          calendarAddress: "mailto:owner@example.com",
          roles: { owner: true },
        },
        p: attendee("p@example.com"),
        x: attendee("x@example.com"),
      },
    });
    const [, set] = await answer(q, "CalendarEvent/set", {
      update: { [id]: { "participants/y": attendee("y@example.com") } },
    });
    expect(set.updated).toHaveProperty(id);
    const [, seen] = await answer(p, "CalendarEventNotification/get", {});
    const [notification] = seen.list as {
      event: { participants: Record<string, unknown> };
      eventPatch: { participants: Record<string, unknown> };
    }[];
    expect(Object.keys(notification?.event.participants ?? {})).toEqual([
      "o",
      "p",
    ]);
    expect(Object.keys(notification?.eventPatch.participants ?? {})).toEqual([
      "o",
      "p",
    ]);
    expect(notification).not.toHaveProperty("calendarId");
  });

  it("tells a reader with a Grant and a share that an event they read by the Grant became secret", async () => {
    const { owner, p } = sharedEvent({}, true);
    const home = String(
      owner.store.listCalendars().find((c) => c.isDefault)?.id
    );
    const { id } = owner.store
      .createEvent(
        {
          calendarId: home,
          event: { start: "2024-05-06T10:00:00", title: "Home", uid: "u2" },
        },
        OWNER
      )
      .unwrap();
    const [, before] = await answer(p, "CalendarEvent/get", { ids: [id] });
    hide(owner, id, "secret");
    const [, changes] = await answer(p, "CalendarEvent/changes", {
      sinceState: before.state,
    });
    expect(changes).toMatchObject({
      created: [],
      destroyed: [id],
      updated: [],
    });
  });

  it("gives a reader with a Grant and a share their own Participant identities", async () => {
    const { owner, p, team } = sharedEvent({}, true);
    owner.store
      .setCalendarShares(team, [{ letters: "lr1", principalId: "p" }], {
        actor: ACTOR,
        targets: new Map([["p", { userId: "user-p" }]]),
      })
      .unwrap();
    const [, identities] = await answer(p, "ParticipantIdentity/get", {});
    expect(identities.list).toEqual([
      expect.objectContaining({ calendarAddress: "mailto:p@example.com" }),
    ]);
    // Their own address makes an event theirs to write under mayWriteOwn.
    const [, set] = await answer(p, "CalendarEvent/set", {
      create: {
        k: {
          calendarIds: { [team]: true },
          participants: {
            me: {
              calendarAddress: "mailto:p@example.com",
              roles: { owner: true },
            },
          },
          start: "2024-05-07T10:00:00",
          title: "Mine",
        },
      },
    });
    expect(set.created).toHaveProperty("k");
  });
});

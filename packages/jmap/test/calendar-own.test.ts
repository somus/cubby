// Per-user Calendar and event properties over JMAP (JMAP Calendars 4.3, 5.4): a Grant holder's own
// values, their own states, and a reader's own Calendar values.
import type { Role } from "@cubby/model";
import { describe, expect, it } from "vitest";

import { account, call, ok } from "./harness";

type Account = ReturnType<typeof account>;
type Objects = Record<string, Record<string, unknown>>;

/** Another User on the same Account store, with their own Role. */
const as = (a: Account, subscriber: string | null, role: Role): Account => ({
  ...a,
  binding: { ...a.binding, role, subscriber },
});

const calendars = async (a: Account, properties: string[]) => {
  const got = await ok(a, "Calendar/get", { properties });
  return got.list as Objects[];
};

const state = async (a: Account, type: string) => {
  const got = await ok(a, `${type}/get`, { ids: [] });
  return got.state as string;
};

/** Calendar name to `isSubscribed`, as `a` has them. */
const subscribed = async (a: Account) => {
  const list = await calendars(a, ["name", "isSubscribed"]);
  return Object.fromEntries(list.map((c) => [c.name, c.isSubscribed]));
};

/** The one Calendar an Account starts with, as `a` has it. */
const only = async (a: Account, properties: string[]) => {
  const [calendar] = await calendars(a, properties);
  return calendar;
};

describe("a Grant holder's own Calendar values", () => {
  it("default as the draft says, are theirs alone, and move only their Calendar state", async () => {
    const owner = account();
    const member = as(owner, "user-b", "member");
    const other = as(owner, "user-c", "member");
    const [mine] = await calendars(member, [
      "name",
      "isSubscribed",
      "includeInAvailability",
      "sortOrder",
    ]);
    expect(mine).toMatchObject({
      includeInAvailability: "none",
      isSubscribed: false,
      name: "Calendar",
      sortOrder: 0,
    });
    const before = await state(owner, "Calendar");
    const set = await ok(member, "Calendar/set", {
      update: {
        [String(mine?.id)]: { color: "red", isSubscribed: true, name: "Ours" },
      },
    });
    expect(set.oldState).toBe(before);
    expect(set.newState).not.toBe(before);
    expect(await state(owner, "Calendar")).toBe(before);
    expect(await state(other, "Calendar")).toBe(before);
    expect(
      await ok(member, "Calendar/changes", { sinceState: before })
    ).toMatchObject({ updated: [mine?.id] });
    expect(
      await ok(owner, "Calendar/changes", { sinceState: before })
    ).toMatchObject({ updated: [] });
    expect(await only(owner, ["name", "color"])).toMatchObject({
      color: null,
      name: "Calendar",
    });
    expect(await only(member, ["name", "color"])).toMatchObject({
      color: "red",
      name: "Ours",
    });
  });

  it("an admin of a Shared Account names the Calendar for every User without their own", async () => {
    const team = account();
    const shared = (subscriber: string, role: Role): Account => ({
      ...team,
      binding: { ...team.binding, role, sharedAccount: true, subscriber },
    });
    const admin = shared("user-a", "admin");
    const member = shared("user-m", "member");
    const calendar = await only(admin, ["id"]);
    const id = String(calendar?.id);
    await ok(admin, "Calendar/set", { update: { [id]: { name: "Support" } } });
    expect(await only(member, ["name"])).toMatchObject({ name: "Support" });
    await ok(member, "Calendar/set", { update: { [id]: { name: "Mine" } } });
    expect(await only(member, ["name"])).toMatchObject({ name: "Mine" });
    expect(await only(admin, ["name"])).toMatchObject({ name: "Support" });
  });

  it("a Grant holder on a Shared Account is subscribed to every Calendar until they unsubscribe", async () => {
    const team = account();
    const shared = (subscriber: string, role: Role): Account => ({
      ...team,
      binding: { ...team.binding, role, sharedAccount: true, subscriber },
    });
    const admin = shared("user-a", "admin");
    const member = shared("user-m", "member");
    const calendar = await only(member, ["id"]);
    const id = String(calendar?.id);
    expect(await subscribed(member)).toEqual({ Calendar: true });
    const before = await state(member, "Calendar");
    const set = await ok(member, "Calendar/set", {
      update: { [id]: { isSubscribed: true } },
    });
    expect(set.newState).toBe(before);
    await ok(member, "Calendar/set", {
      update: { [id]: { isSubscribed: false } },
    });
    await ok(admin, "Calendar/set", { create: { c: { name: "Later" } } });
    expect(await subscribed(member)).toEqual({ Calendar: false, Later: true });
    // On another User's Personal Account a Grant holder starts unsubscribed.
    const guest = as(account(), "user-g", "member");
    expect(await subscribed(guest)).toEqual({ Calendar: false });
  });

  it("a reader sets their own values, and nothing shared", async () => {
    const owner = account();
    const reader = as(owner, "user-r", "reader");
    const [mine] = await calendars(reader, ["id"]);
    const id = String(mine?.id);
    const set = await ok(reader, "Calendar/set", {
      update: { [id]: { isSubscribed: true, isVisible: false } },
    });
    expect(set.updated).toEqual({ [id]: null });
    expect(await only(reader, ["isSubscribed", "isVisible"])).toMatchObject({
      isSubscribed: true,
      isVisible: false,
    });
    const refused = await ok(reader, "Calendar/set", {
      update: { [id]: { description: "Rota" } },
    });
    expect(refused.notUpdated).toMatchObject({ [id]: { type: "forbidden" } });
    expect(
      await call(reader, "Calendar/set", { create: { c: { name: "x" } } })
    ).toMatchObject(["error", { type: "accountReadOnly" }]);
  });
});

describe("a Grant holder's own event values", () => {
  it("are kept apart from the owner's, with their own CalendarEvent state", async () => {
    const owner = account();
    const member = as(owner, "user-b", "member");
    const [calendar] = await calendars(owner, ["id"]);
    const made = await ok(owner, "CalendarEvent/set", {
      create: {
        e: {
          alerts: {
            a: {
              "@type": "Alert",
              trigger: { "@type": "OffsetTrigger", offset: "-PT5M" },
            },
          },
          calendarIds: { [String(calendar?.id)]: true },
          duration: "PT1H",
          keywords: { owner: true },
          start: "2026-10-05T10:00:00",
          timeZone: "Etc/UTC",
          title: "Review",
        },
      },
    });
    const id = String((made.created as Objects).e?.id);
    const read = async (a: Account) => {
      const got = await ok(a, "CalendarEvent/get", {
        ids: [id],
        properties: ["keywords", "alerts", "title"],
      });
      return (got.list as Objects[])[0];
    };
    const before = await read(member);
    expect(before).toMatchObject({ title: "Review" });
    expect(before?.keywords ?? null).toBeNull();
    const shared = await state(owner, "CalendarEvent");
    const set = await ok(member, "CalendarEvent/set", {
      update: { [id]: { keywords: { mine: true } } },
    });
    expect(set.updated).toEqual({ [id]: {} });
    expect(await state(owner, "CalendarEvent")).toBe(shared);
    expect(await state(member, "CalendarEvent")).not.toBe(shared);
    expect(await read(member)).toMatchObject({ keywords: { mine: true } });
    expect(await read(owner)).toMatchObject({ keywords: { owner: true } });
    expect(
      await ok(member, "CalendarEvent/changes", { sinceState: shared })
    ).toMatchObject({ updated: [id] });
    expect(
      await ok(owner, "CalendarEvent/changes", { sinceState: shared })
    ).toMatchObject({ updated: [] });
  });
});

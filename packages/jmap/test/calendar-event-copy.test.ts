import { describe, expect, it } from "vitest";

import { account, request } from "./harness";
import type { Account } from "./harness";

const OWNER = { owner: true } as const;

const seed = (source: Account, extra: Record<string, unknown> = {}) =>
  source.store
    .createEvent(
      {
        calendarId: String(source.store.listCalendars()[0]?.id),
        event: {
          "example.com:kept": { deep: [1] },
          start: "2024-06-01T10:00:00",
          timeZone: "Europe/Paris",
          title: "Offsite",
          uid: "offsite",
          ...extra,
        },
      },
      OWNER
    )
    .unwrap().id;

const copy = async (
  source: Account,
  target: Account,
  args: Record<string, unknown>
) => {
  const response = await request(
    [target, source],
    [
      [
        "CalendarEvent/copy",
        { accountId: target.id, fromAccountId: source.id, ...args },
        "c",
      ],
    ]
  );
  return response.methodResponses;
};

describe("CalendarEvent/copy", () => {
  it("answers both states as the caller sees them when their own state is ahead", async () => {
    const source = account("src", "member");
    const owner = account("dst", "member");
    const target = {
      ...owner,
      binding: { ...owner.binding, subscriber: "user-b" },
    };
    const id = seed(target);
    // A per-user value moves only this User's CalendarEvent state (JMAP Calendars 5.4).
    const set = await request(
      [target],
      [
        [
          "CalendarEvent/set",
          { accountId: target.id, update: { [id]: { color: "red" } } },
          "s",
        ],
      ]
    );
    const [[, updated]] = set.methodResponses as unknown as [
      [string, { newState: string; oldState: string; updated: unknown }],
    ];
    expect(updated.updated).toHaveProperty(id);
    expect(updated.newState).not.toBe(updated.oldState);
    const [[, result]] = (await copy(source, target, {
      create: { missing: { id: "999" } },
    })) as unknown as [[string, { newState: string; oldState: string }]];
    expect(result.oldState).toBe(updated.newState);
    expect(result.newState).toBe(updated.newState);
  });

  it("copies into the default Calendar, keeps unknown properties, and destroys the original when asked", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const id = seed(source);
    const other = target.store.createCalendar({ name: "Other" }).unwrap();
    const responses = await copy(source, target, {
      create: {
        a: { id, title: "Offsite (copy)" },
        b: { calendarIds: { [other]: true }, id, uid: "offsite-2" },
        missing: { id: "999" },
      },
      onSuccessDestroyOriginal: true,
    });
    const [[name, result], [implicitName, implicitResult]] =
      responses as unknown as [[string, unknown], [string, unknown]];
    expect(name).toBe("CalendarEvent/copy");
    expect(result).toMatchObject({
      created: { a: { id: expect.any(String) }, b: { id: expect.any(String) } },
      notCreated: { missing: { type: "notFound" } },
    });
    const { created } = result as { created: { a: { id: string } } };
    const copied = target.store
      .getEvents([created.a.id], OWNER)
      .get(created.a.id);
    expect(copied?.event).toMatchObject({
      "example.com:kept": { deep: [1] },
      title: "Offsite (copy)",
      uid: "offsite",
    });
    expect(copied?.calendarId).toBe(
      target.store.listCalendars().find((c) => c.isDefault)?.id
    );
    expect(implicitName).toBe("CalendarEvent/set");
    expect(implicitResult).toMatchObject({
      accountId: source.id,
      destroyed: [id],
    });
  });

  it("refuses a second copy of a uid", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const id = seed(source);
    await copy(source, target, { create: { a: { id } } });
    const [again] = await copy(source, target, { create: { a: { id } } });
    const result = again?.[1];
    expect(result).toMatchObject({
      notCreated: { a: { type: "alreadyExists" } },
    });
  });

  it("answers each copy of one call as if made alone: a later copy sees an earlier one's uid", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const id = seed(source);
    const [[, result] = []] = await copy(source, target, {
      create: {
        a: { id },
        b: { id },
        c: { calendarIds: { 999: true }, id, uid: "other" },
        d: { id, uid: "other" },
      },
    });
    const { created } = result as { created: Record<string, { id: string }> };
    expect(Object.keys(created)).toEqual(["a", "d"]);
    expect(result).toMatchObject({
      notCreated: {
        b: { existingId: created.a?.id, type: "alreadyExists" },
        c: { properties: ["calendarIds"], type: "invalidProperties" },
      },
    });
    expect(target.store.listEventIds(OWNER)).toHaveLength(2);
  });
});

/// <reference types="@cloudflare/vitest-plugin/types" />
// CalDAV through the real Worker, Directory and Account (ADR 0061), as transcripts of what Apple
// Calendar sends: discovery from the principal's calendar-home-set to the home at Depth 1, a first
// sync-collection of an event JMAP made, a calendar-multiget, a PUT at Calendar's own name, an
// update with If-Match that keeps what reached the client only as JSPROP, iOS's calendar-query
// with a time range, a delete and the sync that reports it under the client's name, PROPPATCH of
// a Calendar, free-busy-query, the refusals of a PUT, MKCOL, DELETE of a Calendar, iOS's MOVE
// of an event to another Calendar, and RFC 6638's principal, Inbox, Outbox and Schedule-Tag, and
// an organizer's series with a reply received to one instance.
import { readItip } from "@cubby/calendar";
import { DirectoryStore, newAppPassword } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import type { Directory } from "../../src/directory/directory-do";
import type { Env } from "../../src/env";
import { forgetCredentials } from "../../src/http/auth";
import { forgetPrincipals } from "../../src/http/principals";
import { forgetServerSettings } from "../../src/http/server-settings";
import worker from "../../src/index";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "caldav-marker";

interface Login {
  accountId: string;
  userId: string;
  address: string;
  secret: string;
}

const PLACED = { at: 1, colo: "MRS", continent: "EU", via: "jmap" } as const;

const inDirectory = <T>(
  seed: (store: DirectoryStore) => T | Promise<T>
): Promise<T> =>
  runInDurableObject(
    bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory")),
    (object: Directory, state) => {
      (object as unknown as { env: Env }).env.INTERNAL_MARKER =
        bindings.INTERNAL_MARKER;
      return seed(new DirectoryStore(durableObjectDb(state.storage)));
    }
  );

const user = (local: string): Promise<Login> =>
  inDirectory(async (store) => {
    const address = `${local}@example.com`;
    const created = store
      .createUser({ address, displayName: `${local} Lovelace` })
      .unwrap();
    store.recordPlacement(created.account.id, PLACED).unwrap();
    const password = await newAppPassword();
    store
      .createAppPassword(created.user.id, "calendar", password.hash)
      .unwrap();
    return {
      accountId: created.account.id,
      address,
      secret: password.secret,
      userId: created.user.id,
    };
  });

const inAccount = <T>(accountId: string, run: (store: AccountStore) => T) =>
  runInDurableObject(
    bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(accountId)
    ) as DurableObjectStub<Account>,
    (_instance: Account, state) =>
      run(new AccountStore(durableObjectDb(state.storage)))
  );

const request = async (
  login: Login,
  method: string,
  path: string,
  init: { body?: string; headers?: Record<string, string> } = {}
): Promise<Response> => {
  forgetCredentials(bindings);
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://mail.example.com${path}`, {
      method,
      redirect: "manual",
      ...(init.body === undefined ? {} : { body: init.body }),
      headers: {
        authorization: `Basic ${btoa(`${login.address}:${login.secret}`)}`,
        "user-agent": "macOS/26.1 (25B78) CalendarAgent/1000.1",
        ...(init.body === undefined
          ? {}
          : { "content-type": "text/xml; charset=utf-8" }),
        ...init.headers,
      },
    }),
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  return response;
};

const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';
const NAMESPACES =
  'xmlns:A="DAV:" xmlns:B="urn:ietf:params:xml:ns:caldav" xmlns:C="http://calendarserver.org/ns/" xmlns:D="http://apple.com/ns/ical/"';

/** The `D:response` blocks of a multistatus, by href. */
const responses = (body: string): Map<string, string> =>
  new Map(
    [...body.matchAll(/<D:response>(?<block>.*?)<\/D:response>/gsu)].map(
      (m) => [
        /<D:href>(?<href>[^<]*)<\/D:href>/u.exec(m.groups?.block ?? "")?.groups
          ?.href ?? "",
        m.groups?.block ?? "",
      ]
    )
  );

const tokenOf = (body: string): string =>
  /<D:sync-token>(?<token>[^<]*)<\/D:sync-token>/u.exec(body)?.groups?.token ??
  "";

const syncReport = (token: string) =>
  `${XML}<A:sync-collection ${NAMESPACES}><A:sync-token>${token}</A:sync-token><A:sync-level>1</A:sync-level><A:prop><A:getetag/></A:prop></A:sync-collection>`;

/** An event as Apple Calendar on macOS writes one, with its own X- properties and an alarm. */
const appleEvent = (uid: string, summary: string, extra: string[] = []) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Apple Inc.//macOS 26.1//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    "CREATED:20261202T090000Z",
    "DTSTAMP:20261202T090000Z",
    "LAST-MODIFIED:20261202T090000Z",
    "DTSTART;TZID=Europe/Berlin:20261210T100000",
    "DTEND;TZID=Europe/Berlin:20261210T110000",
    `SUMMARY:${summary}`,
    `UID:${uid}`,
    "SEQUENCE:0",
    "X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC",
    ...extra,
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "DESCRIPTION:Reminder",
    "TRIGGER:-PT15M",
    "UID:6D1A5D3B-ALARM",
    "X-WR-ALARMUID:6D1A5D3B-ALARM",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

let ada: Login;
let calendars: string;
let calendar: string;
let calendarId: string;

beforeAll(async () => {
  await inDirectory((store) => {
    const { id } = store.addDomain("example.com", "zone-example").unwrap();
    for (const status of ["routing", "routed"] as const) {
      store.recordDomainStep(id, { name: status, status }).unwrap();
    }
  });
  ada = await user("ada");
  calendars = `/dav/${ada.accountId}/calendars/`;
  calendarId = await inAccount(ada.accountId, (store) =>
    String(store.listCalendars()[0]?.id)
  );
  calendar = `${calendars}${calendarId}/`;
});

describe("Apple Calendar", () => {
  let jmapEvent = "";
  let token = "";
  const created = `${"2B6F1C0E-4C0B-4F7A-9C8E-1A2B3C4D5E6F"}.ics`;

  test("discovers the calendar home on the principal and lists its Calendars at Depth 1", async () => {
    const wellKnown = await request(ada, "PROPFIND", "/.well-known/caldav", {
      headers: { depth: "0" },
    });
    expect(wellKnown.status).toBe(301);
    expect(wellKnown.headers.get("location")).toMatch(/\/dav\/$/u);
    const principal = await request(
      ada,
      "PROPFIND",
      `/dav/principals/${ada.accountId}/`,
      {
        body: `${XML}<A:propfind ${NAMESPACES}><A:prop><B:calendar-home-set/><B:calendar-user-address-set/><B:schedule-inbox-URL/><C:calendar-proxy-write-for/></A:prop></A:propfind>`,
        headers: { depth: "0" },
      }
    );
    expect(principal.status).toBe(207);
    expect(principal.headers.get("dav")).toBe(
      "1, 3, access-control, calendar-access, calendar-auto-schedule, addressbook"
    );
    const principalBody = await principal.text();
    expect(principalBody).toContain(
      `<C:calendar-home-set><D:href>${calendars}</D:href></C:calendar-home-set>`
    );
    expect(principalBody).toContain(
      `<C:schedule-inbox-URL><D:href>${calendars}inbox/</D:href></C:schedule-inbox-URL>`
    );

    const home = await request(ada, "PROPFIND", calendars, {
      body: `${XML}<A:propfind ${NAMESPACES}><A:prop><A:resourcetype/><A:displayname/><C:getctag/><A:sync-token/><B:supported-calendar-component-set/><B:supported-calendar-data/><B:calendar-description/><D:calendar-color/><D:calendar-order/><A:supported-report-set/><A:current-user-privilege-set/><B:schedule-calendar-transp/><C:pushkey/></A:prop></A:propfind>`,
      headers: { depth: "1" },
    });
    expect(home.status).toBe(207);
    const listed = responses(await home.text());
    expect([...listed.keys()]).toEqual([
      calendars,
      calendar,
      `${calendars}inbox/`,
      `${calendars}outbox/`,
    ]);
    const body = listed.get(calendar) ?? "";
    expect(body).toContain(
      "<D:resourcetype><D:collection/><C:calendar/></D:resourcetype>"
    );
    expect(body).toMatch(/<CS:getctag>\d+-\d+<\/CS:getctag>/u);
    expect(body).toMatch(/<D:sync-token>https:[^<]+<\/D:sync-token>/u);
    expect(body).toContain(
      '<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>'
    );
    expect(body).toContain(
      "<D:supported-report><D:report><C:calendar-query/></D:report></D:supported-report>"
    );
    expect(body).toContain("<D:privilege><D:bind/></D:privilege>");
    expect(body).toMatch(/<C:schedule-calendar-transp\/>[^]*404 Not Found/u);

    const infinite = await request(ada, "PROPFIND", calendar, {
      headers: { depth: "infinity" },
    });
    expect(infinite.status).toBe(403);
    expect(await infinite.text()).toContain("propfind-finite-depth");
  });

  test("a first sync lists the event JMAP made by its id, and a multiget reads it as iCalendar", async () => {
    jmapEvent = await inAccount(
      ada.accountId,
      (store) =>
        store
          .createEvent(
            {
              calendarId,
              event: {
                duration: "PT1H",
                locale: "en-GB",
                start: "2026-12-08T09:00:00",
                timeZone: "Europe/Berlin",
                title: "Standup",
                uid: "urn:uuid:standup",
              },
            },
            { owner: true }
          )
          .unwrap().id
    );
    const sync = await request(ada, "REPORT", calendar, {
      body: syncReport(""),
      headers: { depth: "0" },
    });
    expect(sync.status).toBe(207);
    const syncBody = await sync.text();
    const href = `${calendar}${jmapEvent}.ics`;
    expect([...responses(syncBody).keys()]).toEqual([href]);
    token = tokenOf(syncBody);

    const multiget = await request(ada, "REPORT", calendar, {
      body: `${XML}<B:calendar-multiget ${NAMESPACES}><A:prop><A:getetag/><B:calendar-data/></A:prop><A:href>${href}</A:href><A:href>${calendar}gone.ics</A:href></B:calendar-multiget>`,
      headers: { depth: "1" },
    });
    expect(multiget.status).toBe(207);
    const got = responses(await multiget.text());
    expect(got.get(href)).toMatch(
      /<C:calendar-data>BEGIN:VCALENDAR&#13;\n[^]*SUMMARY:Standup/u
    );
    // `locale` has no iCalendar form: it reaches the client only as JSPROP.
    expect(got.get(href)).toContain("JSPROP");
    expect(got.get(`${calendar}gone.ics`)).toContain("404 Not Found");
  });

  test("an edit Calendar PUTs back without the JSPROP keeps what it carried", async () => {
    const href = `${calendar}${jmapEvent}.ics`;
    const get = await request(ada, "GET", href);
    expect(get.status).toBe(200);
    expect(get.headers.get("content-type")).toBe(
      "text/calendar; charset=utf-8"
    );
    const etag = get.headers.get("etag") ?? "";
    const served = await get.text();
    const edited = served
      .split("\r\n")
      .filter((line) => !line.startsWith("JSPROP"))
      .join("\r\n")
      .replace("SUMMARY:Standup", "SUMMARY:Daily standup");
    const put = await request(ada, "PUT", href, {
      body: edited,
      headers: { "content-type": "text/calendar", "if-match": etag },
    });
    expect(put.status).toBe(204);
    const stored = await inAccount(
      ada.accountId,
      (store) =>
        store.getEvents([jmapEvent], { owner: true }).get(jmapEvent)?.event
    );
    expect(stored?.title).toBe("Daily standup");
    expect(stored?.locale).toBe("en-GB");
    // The ETag it had is gone.
    const stale = await request(ada, "PUT", href, {
      body: edited,
      headers: { "content-type": "text/calendar", "if-match": etag },
    });
    expect(stale.status).toBe(412);
  });

  test("PUT of a new event at Calendar's own name, a calendar-query of its week, a delete and the sync that reports it", async () => {
    const put = await request(ada, "PUT", `${calendar}${created}`, {
      body: appleEvent("2B6F1C0E-4C0B-4F7A-9C8E-1A2B3C4D5E6F", "Lunch"),
      headers: { "content-type": "text/calendar", "if-none-match": "*" },
    });
    expect(put.status).toBe(201);
    // The stored form is not these bytes: no ETag, so Calendar fetches it (ADR 0061).
    expect(put.headers.get("etag")).toBeNull();
    const again = await request(ada, "PUT", `${calendar}${created}`, {
      body: appleEvent("2B6F1C0E-4C0B-4F7A-9C8E-1A2B3C4D5E6F", "Lunch"),
      headers: { "content-type": "text/calendar", "if-none-match": "*" },
    });
    expect(again.status).toBe(412);
    const got = await request(ada, "GET", `${calendar}${created}`);
    const ics = await got.text();
    expect(ics).toContain("X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC");
    expect(ics).toContain("BEGIN:VALARM");

    const week = await request(ada, "REPORT", calendar, {
      body: `${XML}<B:calendar-query ${NAMESPACES}><A:prop><A:getetag/></A:prop><B:filter><B:comp-filter name="VCALENDAR"><B:comp-filter name="VEVENT"><B:time-range start="20261209T000000Z" end="20261211T000000Z"/></B:comp-filter></B:comp-filter></B:filter></B:calendar-query>`,
      headers: { depth: "1" },
    });
    expect(week.status).toBe(207);
    expect([...responses(await week.text()).keys()]).toEqual([
      `${calendar}${created}`,
    ]);
    const titled = await request(ada, "REPORT", calendar, {
      body: `${XML}<B:calendar-query ${NAMESPACES}><A:prop><A:getetag/></A:prop><B:filter><B:comp-filter name="VCALENDAR"><B:comp-filter name="VEVENT"><B:prop-filter name="SUMMARY"><B:text-match>daily</B:text-match></B:prop-filter></B:comp-filter></B:comp-filter></B:filter></B:calendar-query>`,
      headers: { depth: "1" },
    });
    expect([...responses(await titled.text()).keys()]).toEqual([
      `${calendar}${jmapEvent}.ics`,
    ]);
    // iOS asks for reminders too: none are stored.
    const todos = await request(ada, "REPORT", calendar, {
      body: `${XML}<B:calendar-query ${NAMESPACES}><A:prop><A:getetag/></A:prop><B:filter><B:comp-filter name="VCALENDAR"><B:comp-filter name="VTODO"/></B:comp-filter></B:filter></B:calendar-query>`,
      headers: { depth: "1" },
    });
    expect(responses(await todos.text()).size).toBe(0);

    const removed = await request(ada, "DELETE", `${calendar}${created}`);
    expect(removed.status).toBe(204);
    // A missing resource is 404 before any precondition (RFC 9110 §13.2.1).
    const gone = await request(ada, "DELETE", `${calendar}${created}`, {
      headers: { "if-match": '"1"' },
    });
    expect(gone.status).toBe(404);
    const sync = await request(ada, "REPORT", calendar, {
      body: syncReport(token),
      headers: { depth: "0" },
    });
    expect(sync.status).toBe(207);
    const changes = responses(await sync.text());
    expect(changes.get(`${calendar}${created}`)).toContain("404 Not Found");
    expect(changes.get(`${calendar}${jmapEvent}.ics`)).toMatch(
      /<D:getetag>"\d+"<\/D:getetag>/u
    );
    const foreign = await request(ada, "REPORT", calendar, {
      body: syncReport(`https://cubby.invalid${calendars}9/?sync=1-1`),
      headers: { depth: "0" },
    });
    expect(foreign.status).toBe(403);
    expect(await foreign.text()).toContain("valid-sync-token");
  });

  test("refuses a UID held elsewhere, a derived name, an inline attachment and a VTODO", async () => {
    const taken = await request(ada, "PUT", `${calendar}other.ics`, {
      body: appleEvent("urn:uuid:standup", "Copy"),
      headers: { "content-type": "text/calendar" },
    });
    expect(taken.status).toBe(409);
    expect(await taken.text()).toContain(
      `<C:no-uid-conflict><D:href>${calendar}${jmapEvent}.ics</D:href></C:no-uid-conflict>`
    );
    const derived = await request(ada, "PUT", `${calendar}99999.ics`, {
      body: appleEvent("derived", "Derived"),
      headers: { "content-type": "text/calendar" },
    });
    expect(derived.status).toBe(403);
    const attached = await request(ada, "PUT", `${calendar}attached.ics`, {
      body: appleEvent("attached", "Attached", [
        "ATTACH;VALUE=BINARY;ENCODING=BASE64;FMTTYPE=text/plain:aGVsbG8=",
      ]),
      headers: { "content-type": "text/calendar" },
    });
    expect(attached.status).toBe(403);
    expect(await attached.text()).toContain("valid-calendar-data");
    const todo = await request(ada, "PUT", `${calendar}todo.ics`, {
      body: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:x\r\nBEGIN:VTODO\r\nUID:todo\r\nDTSTAMP:20261202T090000Z\r\nSUMMARY:Milk\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
      headers: { "content-type": "text/calendar" },
    });
    expect(todo.status).toBe(403);
    expect(await todo.text()).toContain("supported-calendar-component");
  });

  test("PROPPATCH renames a Calendar and sets Apple's color; anything else is 403 with the rest 424", async () => {
    const patched = await request(ada, "PROPPATCH", calendar, {
      body: `${XML}<A:propertyupdate ${NAMESPACES}><A:set><A:prop><A:displayname>Home</A:displayname><D:calendar-color>#FF2968FF</D:calendar-color><D:calendar-order>3</D:calendar-order></A:prop></A:set></A:propertyupdate>`,
    });
    expect(patched.status).toBe(207);
    expect(await patched.text()).not.toContain("40");
    const stored = await inAccount(ada.accountId, (store) =>
      store.getCalendar(calendarId)
    );
    expect(stored).toMatchObject({
      color: "#FF2968",
      name: "Home",
      sortOrder: 3,
    });
    const refused = await request(ada, "PROPPATCH", calendar, {
      body: `${XML}<A:propertyupdate ${NAMESPACES}><A:set><A:prop><A:displayname>Work</A:displayname><C:getctag>1</C:getctag></A:prop></A:set></A:propertyupdate>`,
    });
    const body = await refused.text();
    expect(body).toContain("424 Failed Dependency");
    expect(body).toContain("cannot-modify-protected-property");
  });

  test("free-busy-query answers the owner's busy time as one VFREEBUSY", async () => {
    const busy = await request(ada, "REPORT", calendar, {
      body: `${XML}<B:free-busy-query ${NAMESPACES}><B:time-range start="20261208T000000Z" end="20261209T000000Z"/></B:free-busy-query>`,
      headers: { depth: "1" },
    });
    expect(busy.status).toBe(200);
    const text = await busy.text();
    expect(text).toContain("BEGIN:VFREEBUSY");
    expect(text).toMatch(
      /\r\nFREEBUSY;FBTYPE=BUSY[-A-Z]*:20261208T080000Z\/20261208T090000Z\r\n/u
    );
    // RFC 4791 §7.10: the home answers it over every Calendar too.
    const home = await request(ada, "PROPFIND", calendars, {
      body: `${XML}<A:propfind ${NAMESPACES}><A:prop><A:supported-report-set/></A:prop></A:propfind>`,
      headers: { depth: "0" },
    });
    expect(await home.text()).toContain("<C:free-busy-query/>");
    const fromHome = await request(ada, "REPORT", calendars, {
      body: `${XML}<B:free-busy-query ${NAMESPACES}><B:time-range start="20261208T000000Z" end="20261209T000000Z"/></B:free-busy-query>`,
      headers: { depth: "1" },
    });
    expect(fromHome.status).toBe(200);
    expect(await fromHome.text()).toMatch(
      /\r\nFREEBUSY;FBTYPE=BUSY[-A-Z]*:20261208T080000Z\/20261208T090000Z\r\n/u
    );
  });

  test("MKCOL is 403, the default Calendar cannot be deleted, another one goes with its events", async () => {
    // MKCALENDAR never reaches the Worker on Cloudflare (ADR 0061), and workerd cannot send it.
    const made = await request(ada, "MKCOL", `${calendars}new/`);
    expect(made.status).toBe(403);
    const defaultDeleted = await request(ada, "DELETE", calendar);
    expect(defaultDeleted.status).toBe(403);
    const other = await inAccount(ada.accountId, (store) => {
      const id = store.createCalendar({ name: "Trips" }).unwrap();
      store
        .createEvent(
          {
            calendarId: id,
            event: {
              start: "2026-12-20T09:00:00",
              title: "Flight",
              uid: "flight",
            },
          },
          { owner: true }
        )
        .unwrap();
      return id;
    });
    const otherDeleted = await request(ada, "DELETE", `${calendars}${other}/`);
    expect(otherDeleted.status).toBe(204);
    expect(
      await inAccount(ada.accountId, (store) => store.getCalendar(other))
    ).toBeNull();
  });
});

test("a read-only app password is refused a PUT with need-privileges", async () => {
  const reader = await inDirectory(async (store) => {
    const password = await newAppPassword();
    store
      .createAppPassword(ada.userId, "reader", password.hash, {
        accountIds: null,
        readOnly: true,
      })
      .unwrap();
    return { ...ada, secret: password.secret };
  });
  const refused = await request(reader, "PUT", `${calendar}ro.ics`, {
    body: appleEvent("ro", "Read only"),
    headers: { "content-type": "text/calendar" },
  });
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain("<D:need-privileges>");
});

const ctagOf = async (href: string): Promise<string> => {
  const found = await request(ada, "PROPFIND", href, {
    body: `${XML}<A:propfind ${NAMESPACES}><A:prop><C:getctag/></A:prop></A:propfind>`,
    headers: { depth: "0" },
  });
  const body = await found.text();
  return (
    /<CS:getctag>(?<ctag>[^<]*)<\/CS:getctag>/u.exec(body)?.groups?.ctag ?? ""
  );
};

const syncBody = async (href: string, token: string): Promise<string> => {
  const sync = await request(ada, "REPORT", href, {
    body: syncReport(token),
    headers: { depth: "0" },
  });
  return await sync.text();
};

const statusOf = async (
  method: string,
  path: string,
  headers: Record<string, string> = {}
): Promise<number> => {
  const response = await request(ada, method, path, { headers });
  return response.status;
};

describe("MOVE of an event to another Calendar, as iOS Calendar sends it", () => {
  const name = "4C2E7A10-MOVE.ics";
  const uid = "4C2E7A10-MOVE";
  let work = "";
  let source = "";

  beforeAll(async () => {
    const id = await inAccount(ada.accountId, (store) =>
      store.createCalendar({ name: "Work" }).unwrap()
    );
    work = `${calendars}${id}/`;
    source = `${work}${name}`;
    const put = await request(ada, "PUT", source, {
      body: appleEvent(uid, "Review"),
      headers: { "content-type": "text/calendar" },
    });
    expect(put.status).toBe(201);
  });

  test("refuses a missing or foreign Destination, a missing source or Calendar, and a stale If-Match", async () => {
    const answers = [
      await statusOf("MOVE", source),
      await statusOf("MOVE", source, { destination: `${calendar}other.ics` }),
      await statusOf("MOVE", source, { destination: source }),
      await statusOf("MOVE", source, { destination: calendar }),
      await statusOf("MOVE", source, {
        destination: `/dav/someone-else/calendars/1/${name}`,
      }),
      await statusOf("MOVE", source, {
        destination: `${calendars}99999/${name}`,
      }),
      await statusOf("MOVE", `${work}missing.ics`, {
        destination: `${calendar}missing.ics`,
      }),
      await statusOf("MOVE", source, {
        destination: `${calendar}${name}`,
        "if-match": '"1"',
      }),
      // A card is not moved.
      await statusOf("MOVE", `/dav/${ada.accountId}/addressbooks/1/a.vcf`, {
        destination: `/dav/${ada.accountId}/addressbooks/2/a.vcf`,
      }),
    ];
    expect(answers).toEqual([400, 403, 403, 403, 403, 409, 404, 412, 405]);
  });

  test("Overwrite F refuses a resource at the name; T replaces it, and the event leaves one Calendar for the other", async () => {
    const blocker = await request(ada, "PUT", `${calendar}${name}`, {
      body: appleEvent("blocker", "Blocker"),
      headers: { "content-type": "text/calendar" },
    });
    expect(blocker.status).toBe(201);
    expect(
      await statusOf("MOVE", source, {
        destination: `${calendar}${name}`,
        overwrite: "F",
      })
    ).toBe(412);

    const tokens = [
      tokenOf(await syncBody(work, "")),
      tokenOf(await syncBody(calendar, "")),
    ];
    const ctags = [await ctagOf(work), await ctagOf(calendar)];
    const before = await request(ada, "GET", source);
    const moved = await request(ada, "MOVE", source, {
      headers: {
        destination: `https://mail.example.com${calendar}${name}`,
        "if-match": before.headers.get("etag") ?? "",
        overwrite: "T",
      },
    });
    expect(moved.status).toBe(204);

    expect(await statusOf("GET", source)).toBe(404);
    const got = await request(ada, "GET", `${calendar}${name}`);
    expect(got.status).toBe(200);
    expect(await got.text()).toContain("SUMMARY:Review");
    const stored = await inAccount(ada.accountId, (store) => {
      const id = String(store.eventHolder(uid)?.id);
      return {
        blocker: store.eventHolder("blocker"),
        calendarId: store.getEvents([id], { owner: true }).get(id)?.calendarId,
      };
    });
    expect(stored).toEqual({ blocker: null, calendarId });
    const after = [await ctagOf(work), await ctagOf(calendar)];
    expect(after[0]).not.toBe(ctags[0]);
    expect(after[1]).not.toBe(ctags[1]);

    const left = responses(await syncBody(work, tokens[0] ?? ""));
    expect(left.get(source)).toContain("404 Not Found");
    const arrived = responses(await syncBody(calendar, tokens[1] ?? ""));
    expect(arrived.get(`${calendar}${name}`)).toMatch(
      /<D:getetag>"\d+"<\/D:getetag>/u
    );

    // Back again, by path, to a name nothing holds: a new binding.
    expect(
      await statusOf("MOVE", `${calendar}${name}`, { destination: source })
    ).toBe(201);
    expect(await statusOf("GET", source)).toBe(200);
  });

  test("a read-only app password is refused a MOVE with need-privileges", async () => {
    const reader = await inDirectory(async (store) => {
      const password = await newAppPassword();
      store
        .createAppPassword(ada.userId, "mover", password.hash, {
          accountIds: null,
          readOnly: true,
        })
        .unwrap();
      return { ...ada, secret: password.secret };
    });
    const refused = await request(reader, "MOVE", source, {
      headers: { destination: `${calendar}${name}` },
    });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("<D:unbind/>");
  });
});

describe("RFC 6638 scheduling (ADR 0063)", () => {
  const name = "7E1B-INVITE.ics";
  const uid = "7E1B-INVITE@example.net";
  const invitation = (own: string, other: string) =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Apple Inc.//iPhone OS 27.2//EN",
      "BEGIN:VEVENT",
      "DTSTAMP:20261202T090000Z",
      "LAST-MODIFIED:20261202T090000Z",
      "DTSTART;TZID=Europe/Berlin:20261210T100000",
      "DTEND;TZID=Europe/Berlin:20261210T110000",
      "SUMMARY:Planning",
      `UID:${uid}`,
      "SEQUENCE:0",
      "ORGANIZER;CN=Boss:mailto:boss@example.net",
      `ATTENDEE;PARTSTAT=${own}:mailto:ada@example.com`,
      `ATTENDEE;PARTSTAT=${other}:mailto:bob@example.net`,
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n");
  const put = (body: string, headers: Record<string, string> = {}) =>
    request(ada, "PUT", `${calendar}${name}`, {
      body,
      headers: { "content-type": "text/calendar", ...headers },
    });
  /** Each participant's status in the stored event, by address. */
  const stored = () =>
    inAccount(ada.accountId, (store) => {
      const id = String(store.eventHolder(uid)?.id);
      const participants = (store.getEvents([id], { owner: true }).get(id)
        ?.event.participants ?? {}) as Record<
        string,
        {
          email?: string;
          participationStatus?: string;
          scheduleStatus?: string[];
        }
      >;
      return Object.fromEntries(
        Object.values(participants).map((p) => [
          p.email,
          [p.participationStatus, p.scheduleStatus?.join(",")],
        ])
      );
    });

  test("the principal names the Account's addresses, its Inbox and Outbox", async () => {
    const principal = await request(
      ada,
      "PROPFIND",
      `/dav/principals/${ada.accountId}/`,
      {
        body: `${XML}<A:propfind ${NAMESPACES}><A:prop><B:calendar-user-address-set/><B:calendar-user-type/><B:schedule-inbox-URL/><B:schedule-outbox-URL/></A:prop></A:propfind>`,
        headers: { depth: "0" },
      }
    );
    const body = await principal.text();
    expect(body).toContain(
      "<C:calendar-user-address-set><D:href>mailto:ada@example.com</D:href></C:calendar-user-address-set>"
    );
    expect(body).toContain(
      "<C:calendar-user-type>INDIVIDUAL</C:calendar-user-type>"
    );
    expect(body).toContain(
      `<C:schedule-outbox-URL><D:href>${calendars}outbox/</D:href></C:schedule-outbox-URL>`
    );
    expect(body).not.toContain("404 Not Found");
    // macOS Calendar offers Availability only when the home's members include the Outbox, and
    // reads it as taking VFREEBUSY while it names no supported-calendar-component-set.
    const home = await request(ada, "PROPFIND", calendars, {
      body: `${XML}<A:propfind ${NAMESPACES}><A:prop><A:resourcetype/><B:supported-calendar-component-set/></A:prop></A:propfind>`,
      headers: { depth: "1" },
    });
    const members = responses(await home.text());
    const boxUrl = (property: string) =>
      new RegExp(`<C:${property}><D:href>([^<]+)</D:href>`, "u").exec(
        body
      )?.[1];
    const inbox = members.get(boxUrl("schedule-inbox-URL") ?? "") ?? "";
    const outbox = members.get(boxUrl("schedule-outbox-URL") ?? "") ?? "";
    expect(inbox).toContain(
      "<D:resourcetype><D:collection/><C:schedule-inbox/></D:resourcetype>"
    );
    expect(outbox).toContain(
      "<D:resourcetype><D:collection/><C:schedule-outbox/></D:resourcetype>"
    );
    expect(outbox).toMatch(
      /<C:supported-calendar-component-set\/>[^]*404 Not Found/u
    );
    const moved = await Promise.all(
      ["inbox/", "outbox/"].map((box) =>
        request(ada, "PROPFIND", `/dav/${ada.accountId}/${box}`, {
          headers: { depth: "0" },
        })
      )
    );
    expect(moved.map((r) => r.status)).toEqual([404, 404]);
    const options = await request(ada, "OPTIONS", calendar);
    expect(options.headers.get("dav")).toContain("calendar-auto-schedule");
  });

  test("the Inbox is an empty collection naming the default Calendar; the Outbox refuses POST", async () => {
    const inbox = await request(ada, "PROPFIND", `${calendars}inbox/`, {
      body: `${XML}<A:propfind ${NAMESPACES}><A:prop><A:resourcetype/><B:schedule-default-calendar-URL/><A:current-user-privilege-set/></A:prop></A:propfind>`,
      headers: { depth: "1" },
    });
    expect(inbox.status).toBe(207);
    const listed = responses(await inbox.text());
    expect([...listed.keys()]).toEqual([`${calendars}inbox/`]);
    const body = [...listed.values()].join("");
    expect(body).toContain(
      "<D:resourcetype><D:collection/><C:schedule-inbox/></D:resourcetype>"
    );
    expect(body).toContain(
      `<C:schedule-default-calendar-URL><D:href>${calendar}</D:href></C:schedule-default-calendar-URL>`
    );
    expect(body).toContain("<C:schedule-deliver/>");
    const outbox = await request(ada, "PROPFIND", `${calendars}outbox`, {
      body: `${XML}<A:propfind ${NAMESPACES}><A:prop><A:resourcetype/><A:current-user-privilege-set/></A:prop></A:propfind>`,
      headers: { depth: "0" },
    });
    const outboxBody = await outbox.text();
    expect(outboxBody).toContain("<C:schedule-outbox/>");
    expect(outboxBody).toContain("<C:schedule-send/>");
    // macOS Calendar offers Availability only when this one is named itself.
    expect(outboxBody).toContain("<C:schedule-send-freebusy/>");
    expect(outboxBody).not.toContain("<D:write/>");
    const posted = await request(ada, "POST", `${calendars}outbox/`, {
      body: "x",
    });
    const elsewhere = await request(ada, "POST", calendar, { body: "x" });
    const fetched = await request(ada, "GET", `${calendars}inbox/`);
    expect([posted, elsewhere, fetched].map((r) => r.status)).toEqual([
      403, 405, 405,
    ]);
  });

  test("an invitation answers its Schedule-Tag on PUT, GET and PROPFIND; a reply elsewhere keeps it", async () => {
    const created = await put(invitation("NEEDS-ACTION", "NEEDS-ACTION"));
    expect(created.status).toBe(201);
    const tag = created.headers.get("schedule-tag") ?? "";
    expect(tag).toMatch(/^"[0-9a-f]{16}"$/u);
    const got = await request(ada, "GET", `${calendar}${name}`);
    expect(got.headers.get("schedule-tag")).toBe(tag);
    const found = await request(ada, "PROPFIND", `${calendar}${name}`, {
      body: `${XML}<A:propfind ${NAMESPACES}><A:prop><B:schedule-tag/></A:prop></A:propfind>`,
      headers: { depth: "0" },
    });
    expect(await found.text()).toContain(
      `<C:schedule-tag>${tag}</C:schedule-tag>`
    );
    // Bob's reply, as the organizer's next REQUEST would bring it: the ETag moves, the tag does not.
    await inAccount(ada.accountId, (store) => {
      const id = String(store.eventHolder(uid)?.id);
      const event = store.getEvents([id], { owner: true }).get(id)?.event ?? {};
      const participants = event.participants as Record<
        string,
        Record<string, unknown>
      >;
      const bob = Object.values(participants).find(
        (p) => p.email === "bob@example.net"
      );
      if (bob) {
        bob.participationStatus = "accepted";
      }
      store
        .writeEventResource(calendarId, {
          destroy: [],
          writes: [{ event, id }],
        })
        .unwrap();
    });
    const after = await request(ada, "GET", `${calendar}${name}`);
    expect(after.headers.get("schedule-tag")).toBe(tag);
    expect(after.headers.get("etag")).not.toBe(got.headers.get("etag"));
  });

  test("If-Schedule-Tag-Match: a stale tag is 412; a matching one keeps the others' replies and schedules Ada's", async () => {
    const current = await request(ada, "GET", `${calendar}${name}`);
    const tag = current.headers.get("schedule-tag") ?? "";
    const stale = await put(invitation("ACCEPTED", "NEEDS-ACTION"), {
      "if-schedule-tag-match": '"0000000000000000"',
    });
    expect(stale.status).toBe(412);
    const removed = await request(ada, "DELETE", `${calendar}${name}`, {
      headers: { "if-schedule-tag-match": '"0000000000000000"' },
    });
    expect(removed.status).toBe(412);
    const accepted = await put(invitation("ACCEPTED", "NEEDS-ACTION"), {
      "if-schedule-tag-match": tag,
    });
    expect(accepted.status).toBe(204);
    expect(accepted.headers.get("schedule-tag")).toMatch(/^"[0-9a-f]{16}"$/u);
    const replies = await stored();
    expect(replies["ada@example.com"]?.[0]).toBe("accepted");
    expect(replies["bob@example.net"]?.[0]).toBe("accepted");
    // example.com is not ready for sending here: the PUT is stored, the organizer marked 5.3.
    expect(replies["boss@example.net"]?.[1]).toBe("5.3");
  });

  test("a client's SCHEDULE-STATUS is never stored; a plain event has no Schedule-Tag", async () => {
    const replaced = await put(
      invitation("ACCEPTED", "NEEDS-ACTION;SCHEDULE-STATUS=1.2")
    );
    expect(replaced.status).toBe(204);
    const replies = await stored();
    expect(replies["bob@example.net"]?.[1]).toBeUndefined();
    const plain = await request(ada, "PUT", `${calendar}7E1B-PLAIN.ics`, {
      body: appleEvent("7E1B-PLAIN", "Focus"),
      headers: { "content-type": "text/calendar" },
    });
    expect(plain.status).toBe(201);
    expect(plain.headers.get("schedule-tag")).toBeNull();
    const got = await request(ada, "GET", `${calendar}7E1B-PLAIN.ics`);
    expect(got.headers.get("schedule-tag")).toBeNull();
  });

  test("MOVE answers the destination's Schedule-Tag", async () => {
    const id = await inAccount(ada.accountId, (store) =>
      store.createCalendar({ name: "Meetings" }).unwrap()
    );
    const moved = await request(ada, "MOVE", `${calendar}${name}`, {
      headers: { destination: `${calendars}${id}/${name}` },
    });
    expect(moved.status).toBe(201);
    const got = await request(ada, "GET", `${calendars}${id}/${name}`);
    expect(moved.headers.get("schedule-tag")).toBe(
      got.headers.get("schedule-tag")
    );
    expect(moved.headers.get("schedule-tag")).not.toBeNull();
  });
});

/** Bob's participant in the stored series. */
const bobOf = (event: Record<string, unknown> | undefined) =>
  Object.values(
    event?.participants as Record<
      string,
      { email?: string; scheduleStatus?: string[] }
    >
  ).find((p) => p.email === "bob@example.net");

describe("RFC 6638 scheduling as organizer (ADR 0063)", () => {
  const name = "7E1B-SERIES.ics";
  const uid = "7E1B-SERIES@example.com";
  /** A weekly series as iOS writes one Ada organizes, Bob invited. */
  const series = (bob = "") =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Apple Inc.//iPhone OS 27.2//EN",
      "BEGIN:VEVENT",
      "ATTENDEE;CN=Ada;CUTYPE=INDIVIDUAL;PARTSTAT=ACCEPTED;ROLE=CHAIR:mailto:ada@example.com",
      `ATTENDEE;CUTYPE=INDIVIDUAL;PARTSTAT=NEEDS-ACTION;ROLE=REQ-PARTICIPANT;RSVP=TRUE${bob}:mailto:bob@example.net`,
      "DTSTAMP:20261202T090000Z",
      "DTSTART;TZID=Europe/Berlin:20261210T100000",
      "DTEND;TZID=Europe/Berlin:20261210T110000",
      "ORGANIZER;CN=Ada:mailto:ada@example.com",
      "RRULE:FREQ=WEEKLY;COUNT=4",
      "SEQUENCE:0",
      "SUMMARY:Weekly",
      `UID:${uid}`,
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n");
  const put = (body: string, headers: Record<string, string> = {}) =>
    request(ada, "PUT", `${calendar}${name}`, {
      body,
      headers: { "content-type": "text/calendar", ...headers },
    });
  const storedEvent = () =>
    inAccount(ada.accountId, (store) => {
      const id = String(store.eventHolder(uid)?.id);
      return {
        event: store.getEvents([id], { owner: true }).get(id)?.event,
        id,
      };
    });

  /** Bob's REPLY accepting the instance of 17 December, as the itip job applies it. */
  const bobAccepts = (store: AccountStore) => {
    const reply = readItip(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Example//EN",
        "METHOD:REPLY",
        "BEGIN:VEVENT",
        `UID:${uid}`,
        "RECURRENCE-ID;TZID=Europe/Berlin:20261217T100000",
        "DTSTAMP:20261203T090000Z",
        "DTSTART;TZID=Europe/Berlin:20261217T100000",
        "DTEND;TZID=Europe/Berlin:20261217T110000",
        "SEQUENCE:0",
        "ORGANIZER:mailto:ada@example.com",
        "ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@example.net",
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n")
    );
    if (!reply) {
      throw new Error("unreadable REPLY");
    }
    store
      .applyItip({
        attendee: "bob@example.net",
        autoAdd: false,
        changedBy: {
          calendarAddress: "mailto:bob@example.net",
          email: "bob@example.net",
          name: "Bob",
          principalId: null,
        },
        comment: null,
        events: reply.events,
        known: true,
        method: "REPLY",
        organizer: "ada@example.com",
        recipients: ["ada@example.com"],
        sender: "bob@example.net",
        sequence: reply.sequence,
        stamp: reply.stamp,
        uid,
      })
      .unwrap();
  };
  test("each attendee the REQUEST cannot reach shows SCHEDULE-STATUS; a client's is ignored", async () => {
    const created = await put(series());
    expect(created.status).toBe(201);
    const got = await request(ada, "GET", `${calendar}${name}`);
    const text = await got.text();
    const unfolded = text.replaceAll("\r\n ", "");
    // example.com is not ready for sending here, so Bob's REQUEST is not queued.
    expect(unfolded).toMatch(
      /ATTENDEE;[^\r]*SCHEDULE-STATUS=5\.3[^\r]*:mailto:bob@example\.net/u
    );
    expect(unfolded).not.toMatch(
      /SCHEDULE-STATUS[^\r]*:mailto:ada@example\.com/u
    );
    const replaced = await put(series(";SCHEDULE-STATUS=2.0"));
    expect(replaced.status).toBe(204);
    const { event } = await storedEvent();
    expect(bobOf(event)?.scheduleStatus).toEqual(["5.3"]);
  });

  test("a reply to one instance survives a PUT with the old Schedule-Tag, and sends no REQUEST", async () => {
    const current = await request(ada, "GET", `${calendar}${name}`);
    const tag = current.headers.get("schedule-tag") ?? "";
    const before = await inAccount(ada.accountId, (store) => {
      bobAccepts(store);
      const id = String(store.eventHolder(uid)?.id);
      // A marker a REQUEST that could not go would overwrite with 5.3.
      store.setScheduleStatus(id, ["bob@example.net"], ["2.0"]).unwrap();
      return store.getEvents([id], { owner: true }).get(id)?.event;
    });
    const key = "2026-12-17T10:00:00";
    const overrides = () =>
      storedEvent().then(
        ({ event }) =>
          event?.recurrenceOverrides as Record<string, Record<string, unknown>>
      );
    const replied = await overrides();
    const [pointer] = Object.keys(replied[key] ?? {});
    expect(pointer).toMatch(/^participants\/[^/]+\/participationStatus$/u);
    const replaced = await put(series(), { "if-schedule-tag-match": tag });
    expect(replaced.status).toBe(204);
    const kept = await overrides();
    expect(kept[key]?.[pointer ?? ""]).toBe("accepted");
    const { event } = await storedEvent();
    expect(event?.sequence).toBe(before?.sequence);
    expect(bobOf(event)?.scheduleStatus).toEqual(["2.0"]);
  });
});

const outbox = () => `/dav/${ada.accountId}/calendars/outbox/`;
/** A VFREEBUSY REQUEST as macOS Calendar's Availability panel sends one. */
const ask = (
  organizer: string,
  attendees: string[],
  end = "20261216T000000Z",
  mask: string[] = []
) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Apple Inc.//macOS 26.1//EN",
    "METHOD:REQUEST",
    "BEGIN:VFREEBUSY",
    "UID:FB-1",
    "DTSTAMP:20261203T090000Z",
    "DTSTART:20261215T000000Z",
    `DTEND:${end}`,
    `ORGANIZER:mailto:${organizer}`,
    ...attendees.map((a) => `ATTENDEE:${a}`),
    ...mask,
    "END:VFREEBUSY",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
const post = (body: string) =>
  request(ada, "POST", outbox(), {
    body,
    headers: { "content-type": "text/calendar; charset=utf-8" },
  });
/** Each recipient's request-status and FREEBUSY lines, by href. */
const answers = async (response: Response) => {
  const body = await response.text();
  return Object.fromEntries(
    [...body.matchAll(/<C:response>(?<block>.*?)<\/C:response>/gsu)].map(
      (m) => {
        const block = m.groups?.block ?? "";
        return [
          /<D:href>(?<href>[^<]*)<\/D:href>/u.exec(block)?.groups?.href,
          [
            /<C:request-status>(?<s>[^<]*)</u.exec(block)?.groups?.s,
            ...[...block.matchAll(/FREEBUSY;[^&]*/gu)].map((f) => f[0]),
          ],
        ];
      }
    )
  );
};
const busyAt = (login: Login, start: string) =>
  inAccount(login.accountId, (store) => {
    const id = String(store.listCalendars()[0]?.id);
    store
      .createEvent(
        {
          calendarId: id,
          event: {
            "@type": "Event",
            duration: "PT1H",
            start,
            timeZone: "Etc/UTC",
            title: "Secret",
            uid: "edited@example.com",
          },
        },
        { owner: true }
      )
      .unwrap();
  });
const setAvailability = async (value: string | null) => {
  await inDirectory((store) =>
    store.setSetting("availability.default", value, null)
  );
  forgetPrincipals(bindings);
  forgetServerSettings(bindings);
};

describe("RFC 6638 free/busy through the Outbox (ADR 0063)", () => {
  let bob: Login;
  beforeAll(async () => {
    bob = await user("bob");
    await busyAt(ada, "2026-12-15T08:00:00");
    await busyAt(bob, "2026-12-15T09:00:00");
  });

  test("Ada asks of herself and of Bob, a User of her Domain, and of an address the server has none for", async () => {
    const response = await post(
      ask("ada@example.com", [
        "mailto:ada@example.com",
        "mailto:bob@example.com",
        "mailto:carol@example.net",
      ])
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/xml");
    expect(await answers(response)).toEqual({
      "mailto:ada@example.com": [
        "2.0;Success",
        "FREEBUSY;FBTYPE=BUSY-UNAVAILABLE:20261215T080000Z/20261215T090000Z",
      ],
      "mailto:bob@example.com": [
        "2.0;Success",
        "FREEBUSY;FBTYPE=BUSY-UNAVAILABLE:20261215T090000Z/20261215T100000Z",
      ],
      "mailto:carol@example.net": ["3.7;Invalid calendar user"],
    });
  });

  test("X-CALENDARSERVER-MASK-UID leaves the edited event out of Ada's own busy time, never Bob's", async () => {
    const response = await post(
      ask(
        "ada@example.com",
        ["mailto:ada@example.com", "mailto:bob@example.com"],
        undefined,
        ["X-CALENDARSERVER-MASK-UID:edited@example.com"]
      )
    );
    expect(await answers(response)).toEqual({
      "mailto:ada@example.com": ["2.0;Success"],
      "mailto:bob@example.com": [
        "2.0;Success",
        "FREEBUSY;FBTYPE=BUSY-UNAVAILABLE:20261215T090000Z/20261215T100000Z",
      ],
    });
  });

  test("a read-only password may ask: its Outbox grants schedule-send-freebusy alone", async () => {
    const reader = await inDirectory(async (store) => {
      const password = await newAppPassword();
      store
        .createAppPassword(ada.userId, "fb-reader", password.hash, {
          accountIds: null,
          readOnly: true,
        })
        .unwrap();
      return { ...ada, secret: password.secret };
    });
    const found = await request(reader, "PROPFIND", outbox(), {
      body: `${XML}<A:propfind ${NAMESPACES}><A:prop><A:current-user-privilege-set/></A:prop></A:propfind>`,
      headers: { depth: "0" },
    });
    const privileges = await found.text();
    expect(privileges).toContain("<C:schedule-send-freebusy/>");
    expect(privileges).not.toContain("<C:schedule-send/>");
    const asked = await request(reader, "POST", outbox(), {
      body: ask("ada@example.com", ["mailto:bob@example.com"]),
      headers: { "content-type": "text/calendar" },
    });
    expect(await answers(asked)).toMatchObject({
      "mailto:bob@example.com": ["2.0;Success", expect.any(String)],
    });
  });

  test("without a right to Bob's free/busy he is 3.8", async () => {
    await setAvailability("none");
    try {
      const response = await post(
        ask("ada@example.com", ["mailto:bob@example.com"])
      );
      expect(await answers(response)).toEqual({
        "mailto:bob@example.com": ["3.8;No authority"],
      });
    } finally {
      await setAvailability(null);
    }
  });

  test("a stranger's ORGANIZER is 403 valid-organizer; a malformed request 400; a long window 403", async () => {
    const stranger = await post(
      ask("eve@example.net", ["mailto:bob@example.com"])
    );
    expect(stranger.status).toBe(403);
    expect(await stranger.text()).toContain("valid-organizer");
    const malformed = await post(ask("ada@example.com", []));
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).toContain("valid-scheduling-message");
    const long = await post(
      ask("ada@example.com", ["mailto:bob@example.com"], "20270301T000000Z")
    );
    expect(long.status).toBe(403);
    expect(await long.text()).toContain("max-date-time");
    const elsewhere = await request(ada, "POST", calendar, {
      body: ask("ada@example.com", ["mailto:bob@example.com"]),
      headers: { "content-type": "text/calendar" },
    });
    expect(elsewhere.status).toBe(405);
  });
});

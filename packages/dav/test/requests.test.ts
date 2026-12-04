// Request bodies in the shapes Apple's apps send: prefixes A: for DAV:, B: for the CalDAV or
// CardDAV namespace and C: and D: for Calendar Server's and Apple's, each declared where it is used.
import { describe, expect, it } from "vitest";

import {
  LIMITS,
  NS,
  readMkcalendar,
  readPropfind,
  readProppatch,
  readReport,
} from "../src/index";
import type { DavRequestError, ReportRequest } from "../src/index";
import { failure, root } from "./helpers";

const dav = (name: string) => ({ name, ns: NS.dav });
const caldav = (name: string) => ({ name, ns: NS.caldav });
const carddav = (name: string) => ({ name, ns: NS.carddav });
const cs = (name: string) => ({ name, ns: NS.cs });

const report = (body: string): ReportRequest => readReport(root(body)).unwrap();

const reportError = (body: string): DavRequestError =>
  failure(readReport(root(body)));

const addressbookMultiget = (data: string): string =>
  `<B:addressbook-multiget xmlns:B="urn:ietf:params:xml:ns:carddav"><A:prop xmlns:A="DAV:"><A:getetag/>${data}</A:prop><A:href xmlns:A="DAV:">/dav/a1/addressbooks/b1/1.vcf</A:href></B:addressbook-multiget>`;

const calendarMultiget = (hrefs: string): string =>
  `<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:prop><D:getetag/></D:prop>${hrefs}</C:calendar-multiget>`;

const hrefs = (n: number): string =>
  Array.from({ length: n }, (_, i) => `<D:href>/${i}.ics</D:href>`).join("");

const calendarQuery = (filter: string): string =>
  `<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/></D:prop>${filter}</C:calendar-query>`;

const addressbookQuery = (filter: string): string =>
  `<C:addressbook-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><D:prop><D:getetag/></D:prop>${filter}</C:addressbook-query>`;

describe("PROPFIND", () => {
  it("reads iOS's principal PROPFIND", () => {
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<A:propfind xmlns:A="DAV:">
  <A:prop>
    <B:calendar-home-set xmlns:B="urn:ietf:params:xml:ns:caldav"/>
    <B:calendar-user-address-set xmlns:B="urn:ietf:params:xml:ns:caldav"/>
    <A:current-user-principal/>
    <A:displayname/>
    <C:dropbox-home-URL xmlns:C="http://calendarserver.org/ns/"/>
    <C:email-address-set xmlns:C="http://calendarserver.org/ns/"/>
    <C:notification-URL xmlns:C="http://calendarserver.org/ns/"/>
    <A:principal-collection-set/>
    <A:principal-URL/>
    <A:resource-id/>
    <B:schedule-inbox-URL xmlns:B="urn:ietf:params:xml:ns:caldav"/>
    <B:schedule-outbox-URL xmlns:B="urn:ietf:params:xml:ns:caldav"/>
    <A:supported-report-set/>
  </A:prop>
</A:propfind>`;
    expect(readPropfind(root(body)).unwrap()).toEqual({
      kind: "prop",
      props: [
        caldav("calendar-home-set"),
        caldav("calendar-user-address-set"),
        dav("current-user-principal"),
        dav("displayname"),
        cs("dropbox-home-URL"),
        cs("email-address-set"),
        cs("notification-URL"),
        dav("principal-collection-set"),
        dav("principal-URL"),
        dav("resource-id"),
        caldav("schedule-inbox-URL"),
        caldav("schedule-outbox-URL"),
        dav("supported-report-set"),
      ],
    });
  });

  it("reads a body with a default namespace, as Thunderbird and DAVx5 send", () => {
    const body = `<propfind xmlns="DAV:" xmlns:CAL="urn:ietf:params:xml:ns:caldav"><prop><resourcetype/><CAL:supported-calendar-component-set/><getctag xmlns="http://calendarserver.org/ns/"/><resourcetype/></prop></propfind>`;
    expect(readPropfind(root(body)).unwrap()).toEqual({
      kind: "prop",
      props: [
        dav("resourcetype"),
        caldav("supported-calendar-component-set"),
        cs("getctag"),
      ],
    });
  });

  it("reads an empty body, allprop with include, and propname", () => {
    expect(readPropfind(null).unwrap()).toEqual({
      include: [],
      kind: "allprop",
    });
    expect(
      readPropfind(
        root(
          '<D:propfind xmlns:D="DAV:"><D:allprop/><D:include><C:getctag xmlns:C="http://calendarserver.org/ns/"/></D:include></D:propfind>'
        )
      ).unwrap()
    ).toEqual({ include: [cs("getctag")], kind: "allprop" });
    expect(
      readPropfind(
        root('<D:propfind xmlns:D="DAV:"><D:propname/></D:propfind>')
      ).unwrap()
    ).toEqual({ kind: "propname" });
  });

  it("refuses another root, two selections or none", () => {
    for (const body of [
      '<D:propertyupdate xmlns:D="DAV:"/>',
      '<propfind xmlns="urn:not-dav"><prop/></propfind>',
      '<D:propfind xmlns:D="DAV:"><D:allprop/><D:prop/></D:propfind>',
      '<D:propfind xmlns:D="DAV:"><D:x/></D:propfind>',
    ]) {
      expect(failure(readPropfind(root(body))), body).toMatchObject({
        _tag: "invalidDavRequest",
      });
    }
  });
});

describe("PROPPATCH", () => {
  it("reads macOS Contacts' me-card and iOS's calendar color, in order", () => {
    const meCard = `<?xml version="1.0" encoding="UTF-8"?>
<A:propertyupdate xmlns:A="DAV:"><A:set><A:prop><C:me-card xmlns:C="http://calendarserver.org/ns/"><A:href>/dav/a1/addressbooks/b1/me.vcf</A:href></C:me-card></A:prop></A:set></A:propertyupdate>`;
    expect(readProppatch(root(meCard)).unwrap()).toEqual([
      {
        kind: "set",
        prop: {
          attributes: [],
          children: [
            {
              attributes: [],
              children: ["/dav/a1/addressbooks/b1/me.vcf"],
              name: "href",
              ns: NS.dav,
            },
          ],
          name: "me-card",
          ns: NS.cs,
        },
      },
    ]);
    const color = `<A:propertyupdate xmlns:A="DAV:"><A:set><A:prop><D:calendar-color xmlns:D="http://apple.com/ns/ical/" symbolic-color="custom">#FF2968FF</D:calendar-color><A:displayname>Home</A:displayname></A:prop></A:set><A:remove><A:prop><B:calendar-description xmlns:B="urn:ietf:params:xml:ns:caldav"/></A:prop></A:remove><A:set><A:prop><D:calendar-order xmlns:D="http://apple.com/ns/ical/">3</D:calendar-order></A:prop></A:set></A:propertyupdate>`;
    const ops = readProppatch(root(color)).unwrap();
    expect(
      ops.map((op) =>
        op.kind === "set"
          ? ["set", op.prop.name, op.prop.children, op.prop.attributes]
          : ["remove", op.name.name]
      )
    ).toEqual([
      [
        "set",
        "calendar-color",
        ["#FF2968FF"],
        [{ name: "symbolic-color", ns: "", value: "custom" }],
      ],
      ["set", "displayname", ["Home"], []],
      ["remove", "calendar-description"],
      ["set", "calendar-order", ["3"], []],
    ]);
  });

  it("refuses no body, another root, a set without prop and nothing to do", () => {
    expect(failure(readProppatch(null))).toMatchObject({
      _tag: "invalidDavRequest",
    });
    for (const body of [
      '<A:propfind xmlns:A="DAV:"/>',
      '<A:propertyupdate xmlns:A="DAV:"><A:set/></A:propertyupdate>',
      '<A:propertyupdate xmlns:A="DAV:"/>',
      '<A:propertyupdate xmlns:A="DAV:"><A:set><A:prop/></A:set></A:propertyupdate>',
    ]) {
      expect(failure(readProppatch(root(body))), body).toMatchObject({
        _tag: "invalidDavRequest",
      });
    }
  });
});

describe("MKCALENDAR", () => {
  it("reads iOS's MKCALENDAR, keeping each property's value as sent", () => {
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<B:mkcalendar xmlns:B="urn:ietf:params:xml:ns:caldav"><A:set xmlns:A="DAV:"><A:prop><B:calendar-timezone><![CDATA[BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n]]></B:calendar-timezone><D:calendar-order xmlns:D="http://apple.com/ns/ical/">2</D:calendar-order><B:supported-calendar-component-set><B:comp name="VEVENT"/></B:supported-calendar-component-set><D:calendar-color xmlns:D="http://apple.com/ns/ical/" symbolic-color="purple">#CC73E1FF</D:calendar-color><A:displayname>Work</A:displayname><B:calendar-free-busy-set><NO/></B:calendar-free-busy-set></A:prop></A:set></B:mkcalendar>`;
    const props = readMkcalendar(root(body)).unwrap();
    expect(props.map((p) => [p.ns, p.name])).toEqual([
      [NS.caldav, "calendar-timezone"],
      [NS.apple, "calendar-order"],
      [NS.caldav, "supported-calendar-component-set"],
      [NS.apple, "calendar-color"],
      [NS.dav, "displayname"],
      [NS.caldav, "calendar-free-busy-set"],
    ]);
    expect(props[0]?.children).toEqual(["BEGIN:VCALENDAR\nEND:VCALENDAR\n"]);
    expect(props[2]?.children).toEqual([
      {
        attributes: [{ name: "name", ns: "", value: "VEVENT" }],
        children: [],
        name: "comp",
        ns: NS.caldav,
      },
    ]);
    expect(props[5]?.children).toEqual([
      { attributes: [], children: [], name: "NO", ns: "" },
    ]);
  });

  it("reads an empty body as no properties and refuses another root", () => {
    expect(readMkcalendar(null).unwrap()).toEqual([]);
    expect(
      failure(readMkcalendar(root('<A:mkcol xmlns:A="DAV:"/>')))
    ).toMatchObject({ _tag: "invalidDavRequest" });
  });
});

describe("sync-collection", () => {
  it("reads Apple's sync-collection, initial and later", () => {
    expect(
      report(
        '<?xml version="1.0" encoding="UTF-8"?>\n<A:sync-collection xmlns:A="DAV:"><A:sync-token/><A:sync-level>1</A:sync-level><A:prop><A:getetag/></A:prop></A:sync-collection>'
      )
    ).toEqual({
      kind: "sync-collection",
      level: "1",
      limit: null,
      props: { kind: "prop", props: [dav("getetag")] },
      syncToken: null,
      vcardVersion: "3.0",
    });
    expect(
      report(
        `<A:sync-collection xmlns:A="DAV:"><A:sync-token>
          https://cubby.example/dav/sync/c1/42
        </A:sync-token><A:sync-level>infinite</A:sync-level><A:limit><A:nresults>100</A:nresults></A:limit><A:prop><A:getetag/><B:address-data xmlns:B="urn:ietf:params:xml:ns:carddav" content-type="text/vcard" version="4.0"/></A:prop></A:sync-collection>`
      )
    ).toEqual({
      kind: "sync-collection",
      level: "infinite",
      limit: 100,
      props: { kind: "prop", props: [dav("getetag"), carddav("address-data")] },
      syncToken: "https://cubby.example/dav/sync/c1/42",
      vcardVersion: "4.0",
    });
  });

  it("refuses a missing token or level, another level, allprop and a bad limit", () => {
    for (const body of [
      '<A:sync-collection xmlns:A="DAV:"><A:sync-level>1</A:sync-level><A:prop/></A:sync-collection>',
      '<A:sync-collection xmlns:A="DAV:"><A:sync-token/><A:prop/></A:sync-collection>',
      '<A:sync-collection xmlns:A="DAV:"><A:sync-token/><A:sync-level>2</A:sync-level><A:prop/></A:sync-collection>',
      '<A:sync-collection xmlns:A="DAV:"><A:sync-token/><A:sync-level>1</A:sync-level><A:allprop/></A:sync-collection>',
      '<A:sync-collection xmlns:A="DAV:"><A:sync-token/><A:sync-level>1</A:sync-level><A:limit><A:nresults>0</A:nresults></A:limit><A:prop/></A:sync-collection>',
      '<A:sync-collection xmlns:A="DAV:"><A:sync-token/><A:sync-level>1</A:sync-level><A:limit/><A:prop/></A:sync-collection>',
      '<A:sync-collection xmlns:A="DAV:"><A:sync-token/><A:sync-token/><A:sync-level>1</A:sync-level><A:prop/></A:sync-collection>',
    ]) {
      expect(reportError(body), body).toMatchObject({
        _tag: "invalidDavRequest",
      });
    }
  });
});

describe("multiget", () => {
  it("reads iOS's calendar-multiget", () => {
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<B:calendar-multiget xmlns:B="urn:ietf:params:xml:ns:caldav">
  <A:prop xmlns:A="DAV:">
    <A:getetag/>
    <B:calendar-data/>
    <C:updated-by xmlns:C="http://calendarserver.org/ns/"/>
    <C:created-by xmlns:C="http://calendarserver.org/ns/"/>
  </A:prop>
  <A:href xmlns:A="DAV:">/dav/a1/calendars/c1/4F1E.ics</A:href>
  <A:href xmlns:A="DAV:">/dav/a1/calendars/c1/team%20sync.ics</A:href>
  <A:href xmlns:A="DAV:"> /dav/a1/calendars/c1/4F1E.ics </A:href>
</B:calendar-multiget>`;
    expect(report(body)).toEqual({
      hrefs: [
        "/dav/a1/calendars/c1/4F1E.ics",
        "/dav/a1/calendars/c1/team%20sync.ics",
      ],
      kind: "calendar-multiget",
      props: {
        kind: "prop",
        props: [
          dav("getetag"),
          caldav("calendar-data"),
          cs("updated-by"),
          cs("created-by"),
        ],
      },
      vcardVersion: "3.0",
    });
  });

  it("reads macOS Contacts' addressbook-multiget and the vCard version asked for", () => {
    expect(report(addressbookMultiget("<B:address-data/>"))).toMatchObject({
      hrefs: ["/dav/a1/addressbooks/b1/1.vcf"],
      kind: "addressbook-multiget",
      vcardVersion: "3.0",
    });
    expect(
      report(
        addressbookMultiget(
          '<B:address-data content-type="Text/VCard" version="4.0"/>'
        )
      )
    ).toMatchObject({ vcardVersion: "4.0" });
    expect(
      reportError(
        addressbookMultiget(
          '<B:address-data content-type="application/vcard+json"/>'
        )
      )
    ).toMatchObject({
      _tag: "failedPrecondition",
      condition: carddav("supported-address-data"),
    });
    expect(
      reportError(addressbookMultiget('<B:address-data version="2.1"/>'))
    ).toMatchObject({
      condition: carddav("supported-address-data"),
    });
  });

  it("defaults to allprop and refuses calendar data in another format", () => {
    expect(
      report(
        '<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:href>/x.ics</D:href></C:calendar-multiget>'
      )
    ).toMatchObject({ props: { include: [], kind: "allprop" } });
    expect(
      reportError(
        '<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:prop><C:calendar-data content-type="application/calendar+json"/></D:prop><D:href>/x.ics</D:href></C:calendar-multiget>'
      )
    ).toMatchObject({ condition: caldav("supported-calendar-data") });
  });

  it("refuses no href, an empty one and more than 1,000", () => {
    expect(reportError(calendarMultiget(""))).toMatchObject({
      _tag: "invalidDavRequest",
    });
    expect(reportError(calendarMultiget("<D:href> </D:href>"))).toMatchObject({
      _tag: "invalidDavRequest",
    });
    expect(report(calendarMultiget(hrefs(LIMITS.hrefs)))).toMatchObject({
      kind: "calendar-multiget",
    });
    expect(
      reportError(calendarMultiget(hrefs(LIMITS.hrefs + 1)))
    ).toMatchObject({
      _tag: "davLimitExceeded",
      limit: "hrefs",
    });
  });
});

describe("calendar-query", () => {
  it("reads iOS's time-range query", () => {
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<B:calendar-query xmlns:B="urn:ietf:params:xml:ns:caldav">
  <A:prop xmlns:A="DAV:">
    <A:getetag/>
    <A:getcontenttype/>
  </A:prop>
  <B:filter>
    <B:comp-filter name="VCALENDAR">
      <B:comp-filter name="VEVENT">
        <B:time-range start="20261018T000000Z"/>
      </B:comp-filter>
    </B:comp-filter>
  </B:filter>
</B:calendar-query>`;
    expect(report(body)).toEqual({
      filter: {
        compFilters: [
          {
            compFilters: [],
            isNotDefined: false,
            name: "VEVENT",
            propFilters: [],
            timeRange: { end: null, start: "2026-10-18T00:00:00Z" },
          },
        ],
        isNotDefined: false,
        name: "VCALENDAR",
        propFilters: [],
        timeRange: null,
      },
      kind: "calendar-query",
      props: { kind: "prop", props: [dav("getetag"), dav("getcontenttype")] },
      timezone: null,
    });
  });

  it("reads prop-filters, is-not-defined and the time zone", () => {
    const body = `<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><C:calendar-data/></D:prop><C:filter><C:comp-filter name="vcalendar"><C:comp-filter name="VEVENT"><C:time-range start="20260104T000000Z" end="20260105T000000Z"/><C:prop-filter name="uid"><C:text-match collation="i;octet" negate-condition="yes">abc</C:text-match></C:prop-filter><C:prop-filter name="CLASS"><C:is-not-defined/></C:prop-filter></C:comp-filter><C:comp-filter name="VTODO"><C:is-not-defined/></C:comp-filter></C:comp-filter></C:filter><C:timezone>BEGIN:VCALENDAR</C:timezone></C:calendar-query>`;
    const read = report(body);
    expect(read).toMatchObject({
      filter: {
        compFilters: [
          {
            name: "VEVENT",
            propFilters: [
              {
                isNotDefined: false,
                name: "UID",
                textMatch: {
                  collation: "i;octet",
                  matchType: "contains",
                  negate: true,
                  value: "abc",
                },
                timeRange: null,
              },
              { isNotDefined: true, name: "CLASS", textMatch: null },
            ],
            timeRange: {
              end: "2026-01-05T00:00:00Z",
              start: "2026-01-04T00:00:00Z",
            },
          },
          { isNotDefined: true, name: "VTODO" },
        ],
        name: "VCALENDAR",
      },
      timezone: "BEGIN:VCALENDAR",
    });
  });

  it("refuses filters outside RFC 4791 or what Cubby supports", () => {
    const valid = {
      _tag: "failedPrecondition",
      condition: caldav("valid-filter"),
    };
    expect(reportError(calendarQuery(""))).toMatchObject({
      _tag: "invalidDavRequest",
    });
    expect(reportError(calendarQuery("<C:filter/>"))).toMatchObject(valid);
    expect(
      reportError(
        calendarQuery('<C:filter><C:comp-filter name="VEVENT"/></C:filter>')
      )
    ).toMatchObject(valid);
    expect(
      reportError(
        calendarQuery(
          '<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter/></C:comp-filter></C:filter>'
        )
      )
    ).toMatchObject(valid);
    expect(
      reportError(
        calendarQuery(
          '<C:filter><C:comp-filter name="VCALENDAR"><C:is-not-defined/><C:comp-filter name="VEVENT"/></C:comp-filter></C:filter>'
        )
      )
    ).toMatchObject(valid);
    expect(
      reportError(
        calendarQuery(
          '<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:prop-filter name="ATTENDEE"><C:param-filter name="PARTSTAT"/></C:prop-filter></C:comp-filter></C:comp-filter></C:filter>'
        )
      )
    ).toMatchObject({ condition: caldav("supported-filter") });
    expect(
      reportError(
        calendarQuery(
          '<C:filter><C:comp-filter name="VCALENDAR"><C:prop-filter name="X"><C:text-match collation="i;unicode-casemap">a</C:text-match></C:prop-filter></C:comp-filter></C:filter>'
        )
      )
    ).toMatchObject({ condition: caldav("supported-collation") });
    for (const range of [
      "<C:time-range/>",
      '<C:time-range start="2026-10-18T00:00:00Z"/>',
      '<C:time-range start="20260230T000000Z"/>',
      '<C:time-range end="20261018T000000"/>',
    ]) {
      expect(
        reportError(
          calendarQuery(
            `<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">${range}</C:comp-filter></C:comp-filter></C:filter>`
          )
        ),
        range
      ).toMatchObject({ _tag: "invalidDavRequest" });
    }
  });
});

describe("free-busy-query", () => {
  it("reads RFC 4791's free-busy-query", () => {
    expect(
      report(
        '<?xml version="1.0" encoding="utf-8" ?><C:free-busy-query xmlns:C="urn:ietf:params:xml:ns:caldav"><C:time-range start="20060104T140000Z" end="20060105T220000Z"/></C:free-busy-query>'
      )
    ).toEqual({
      kind: "free-busy-query",
      timeRange: { end: "2006-01-05T22:00:00Z", start: "2006-01-04T14:00:00Z" },
    });
    expect(
      reportError(
        '<C:free-busy-query xmlns:C="urn:ietf:params:xml:ns:caldav"/>'
      )
    ).toMatchObject({ _tag: "invalidDavRequest" });
  });
});

describe("addressbook-query", () => {
  it("reads RFC 6352's query, partial address-data and all", () => {
    const body = `<?xml version="1.0" encoding="utf-8" ?>
<C:addressbook-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
  <D:prop>
    <D:getetag/>
    <C:address-data>
      <C:prop name="VERSION"/>
      <C:prop name="UID"/>
      <C:prop name="FN"/>
    </C:address-data>
  </D:prop>
  <C:filter test="allof">
    <C:prop-filter name="nickname">
      <C:text-match collation="i;unicode-casemap" match-type="equals">me</C:text-match>
    </C:prop-filter>
    <C:prop-filter name="EMAIL" test="anyof">
      <C:text-match match-type="ends-with">@example.com</C:text-match>
      <C:param-filter name="TYPE"><C:text-match match-type="equals">work</C:text-match></C:param-filter>
      <C:param-filter name="PREF"><C:is-not-defined/></C:param-filter>
    </C:prop-filter>
    <C:prop-filter name="X-ABUID"><C:is-not-defined/></C:prop-filter>
  </C:filter>
  <C:limit><C:nresults>10</C:nresults></C:limit>
</C:addressbook-query>`;
    expect(report(body)).toEqual({
      kind: "addressbook-query",
      limit: 10,
      propFilters: [
        {
          isNotDefined: false,
          name: "NICKNAME",
          paramFilters: [],
          test: "anyof",
          textMatches: [
            {
              collation: "i;unicode-casemap",
              matchType: "equals",
              negate: false,
              value: "me",
            },
          ],
        },
        {
          isNotDefined: false,
          name: "EMAIL",
          paramFilters: [
            {
              isNotDefined: false,
              name: "TYPE",
              textMatch: {
                collation: "i;unicode-casemap",
                matchType: "equals",
                negate: false,
                value: "work",
              },
            },
            { isNotDefined: true, name: "PREF", textMatch: null },
          ],
          test: "anyof",
          textMatches: [
            {
              collation: "i;unicode-casemap",
              matchType: "ends-with",
              negate: false,
              value: "@example.com",
            },
          ],
        },
        {
          isNotDefined: true,
          name: "X-ABUID",
          paramFilters: [],
          test: "anyof",
          textMatches: [],
        },
      ],
      props: {
        kind: "prop",
        props: [dav("getetag"), carddav("address-data")],
      },
      test: "allof",
      vcardVersion: "3.0",
    });
  });

  it("refuses no filter, an unknown test, match-type or collation", () => {
    for (const filter of [
      "",
      '<C:filter test="some"/>',
      '<C:filter><C:prop-filter name="FN"><C:text-match match-type="regex">a</C:text-match></C:prop-filter></C:filter>',
      "<C:filter><C:prop-filter><C:is-not-defined/></C:prop-filter></C:filter>",
      '<C:filter><C:prop-filter name="FN"><C:is-not-defined/><C:text-match>a</C:text-match></C:prop-filter></C:filter>',
    ]) {
      expect(reportError(addressbookQuery(filter)), filter).toMatchObject({
        _tag: "invalidDavRequest",
      });
    }
    expect(
      reportError(
        addressbookQuery(
          '<C:filter><C:prop-filter name="FN"><C:text-match collation="i;basic">a</C:text-match></C:prop-filter></C:filter>'
        )
      )
    ).toMatchObject({ condition: carddav("supported-collation") });
  });
});

describe("other reports", () => {
  it("reads expand-property as iOS sends it, nested, with DAV: as the default namespace", () => {
    expect(
      report(
        '<A:expand-property xmlns:A="DAV:"><A:property name="calendar-proxy-write-for" namespace="http://calendarserver.org/ns/"><A:property name="displayname"/><A:property name="calendar-user-address-set" namespace="urn:ietf:params:xml:ns:caldav"/></A:property><A:property name="principal-URL"/></A:expand-property>'
      )
    ).toEqual({
      kind: "expand-property",
      properties: [
        {
          ...cs("calendar-proxy-write-for"),
          properties: [
            { ...dav("displayname"), properties: [] },
            { ...caldav("calendar-user-address-set"), properties: [] },
          ],
        },
        { ...dav("principal-URL"), properties: [] },
      ],
    });
    expect(
      reportError(
        '<A:expand-property xmlns:A="DAV:"><A:property/></A:expand-property>'
      )
    ).toMatchObject({ _tag: "invalidDavRequest" });
  });

  it("refuses a report Cubby does not run with DAV:supported-report", () => {
    expect(
      reportError(
        '<A:acl-principal-prop-set xmlns:A="DAV:"><A:prop><A:displayname/></A:prop></A:acl-principal-prop-set>'
      )
    ).toMatchObject({
      _tag: "failedPrecondition",
      condition: dav("supported-report"),
    });
  });
});

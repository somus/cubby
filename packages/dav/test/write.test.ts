import { describe, expect, it } from "vitest";

import {
  NS,
  element,
  encodeHref,
  truncatedResponse,
  writeDavError,
  writeMultistatus,
  writeXml,
} from "../src/index";
import { root } from "./helpers";

const dav = (name: string) => ({ name, ns: NS.dav });

describe("writeMultistatus", () => {
  it("groups a resource's properties into one propstat per status", () => {
    const body = writeMultistatus([
      {
        href: "/dav/a1/calendars/c1/",
        props: [
          {
            prop: element(dav("resourcetype"), [
              element(dav("collection")),
              element({ name: "calendar", ns: NS.caldav }),
            ]),
            status: 200,
          },
          {
            prop: element(dav("displayname"), ["Work & play"]),
            status: 200,
          },
          { prop: element({ name: "getctag", ns: NS.cs }), status: 404 },
          {
            prop: element({ name: "calendar-color", ns: NS.apple }, [
              "#FF2968FF",
            ]),
            status: 200,
          },
          { prop: element({ name: "x", ns: "urn:unknown" }), status: 404 },
        ],
      },
    ]);
    expect(body).toBe(
      '<?xml version="1.0" encoding="utf-8"?>\n' +
        '<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:I="http://apple.com/ns/ical/" xmlns:CS="http://calendarserver.org/ns/" xmlns:x0="urn:unknown">' +
        "<D:response><D:href>/dav/a1/calendars/c1/</D:href>" +
        "<D:propstat><D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Work &amp; play</D:displayname><I:calendar-color>#FF2968FF</I:calendar-color></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>" +
        "<D:propstat><D:prop><CS:getctag/><x0:x/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>" +
        "</D:response></D:multistatus>"
    );
  });

  it("writes a PROPPATCH refusal with its condition, and an empty prop list as one 200", () => {
    const body = writeMultistatus([
      {
        href: "/dav/a1/calendars/c1/",
        props: [
          {
            error: dav("cannot-modify-protected-property"),
            prop: element(dav("getetag")),
            status: 403,
          },
          { prop: element(dav("displayname")), status: 424 },
        ],
      },
      { href: "/dav/a1/", props: [] },
    ]);
    expect(body).toContain(
      "<D:propstat><D:prop><D:getetag/></D:prop><D:status>HTTP/1.1 403 Forbidden</D:status><D:error><D:cannot-modify-protected-property/></D:error></D:propstat>" +
        "<D:propstat><D:prop><D:displayname/></D:prop><D:status>HTTP/1.1 424 Failed Dependency</D:status></D:propstat>"
    );
    expect(body).toContain(
      "<D:response><D:href>/dav/a1/</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
    );
  });

  it("writes sync-collection's removed members, the 507 truncation and the new token", () => {
    const body = writeMultistatus(
      [
        {
          href: "/dav/a1/addressbooks/b1/new card.vcf",
          props: [{ prop: element(dav("getetag"), ['"42"']), status: 200 }],
        },
        { href: "/dav/a1/addressbooks/b1/gone.vcf", status: 404 },
        truncatedResponse("/dav/a1/addressbooks/b1/"),
      ],
      "https://cubby.example/dav/sync/b1/42"
    );
    expect(body).toBe(
      '<?xml version="1.0" encoding="utf-8"?>\n' +
        '<D:multistatus xmlns:D="DAV:">' +
        '<D:response><D:href>/dav/a1/addressbooks/b1/new%20card.vcf</D:href><D:propstat><D:prop><D:getetag>"42"</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>' +
        "<D:response><D:href>/dav/a1/addressbooks/b1/gone.vcf</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>" +
        "<D:response><D:href>/dav/a1/addressbooks/b1/</D:href><D:status>HTTP/1.1 507 Insufficient Storage</D:status><D:error><D:number-of-matches-within-limits/></D:error></D:response>" +
        "<D:sync-token>https://cubby.example/dav/sync/b1/42</D:sync-token>" +
        "</D:multistatus>"
    );
  });

  it("reads back through the parser", () => {
    const body = writeMultistatus([{ href: "/a b/", status: 404 }], "t&<>");
    const tree = root(body);
    expect(tree.name).toBe("multistatus");
    expect(tree.children.at(-1)).toEqual(element(dav("sync-token"), ["t&<>"]));
  });
});

describe("escaping", () => {
  it("percent-encodes every href byte but unreserved characters and /", () => {
    expect(encodeHref("/dav/a1/addressbooks/b1/")).toBe(
      "/dav/a1/addressbooks/b1/"
    );
    expect(encodeHref("/dav/x/Jöhn Doe&co%20?#@:+.vcf")).toBe(
      "/dav/x/J%C3%B6hn%20Doe%26co%2520%3F%23%40%3A%2B.vcf"
    );
    expect(encodeHref("/a/\uD800.ics")).toBe("/a/%EF%BF%BD.ics");
  });

  it("escapes text and attributes and replaces characters XML does not allow", () => {
    const written = writeXml(
      element(
        { name: "x", ns: "" },
        ["a&b<c>d\re\u0001f\uD800g\u{1F600}"],
        [{ name: "v", ns: "", value: '"q"\t\n\r&<' }]
      )
    );
    expect(written).toBe(
      '<?xml version="1.0" encoding="utf-8"?>\n' +
        '<x v="&quot;q&quot;&#9;&#10;&#13;&amp;&lt;">a&amp;b&lt;c&gt;d&#13;e�f�g\u{1F600}</x>'
    );
    expect(root(written)).toEqual(
      element(
        { name: "x", ns: "" },
        ["a&b<c>d\re�f�g\u{1F600}"],
        [{ name: "v", ns: "", value: '"q"\t\n\r&<' }]
      )
    );
  });

  it("writes a DAV:error body", () => {
    expect(writeDavError({ name: "valid-sync-token", ns: NS.dav })).toBe(
      '<?xml version="1.0" encoding="utf-8"?>\n<D:error xmlns:D="DAV:"><D:valid-sync-token/></D:error>'
    );
    expect(writeDavError({ name: "no-uid-conflict", ns: NS.carddav })).toBe(
      '<?xml version="1.0" encoding="utf-8"?>\n<D:error xmlns:D="DAV:" xmlns:CR="urn:ietf:params:xml:ns:carddav"><CR:no-uid-conflict/></D:error>'
    );
  });
});

// vCard 3.0 as Apple's Contacts writes it, both ways, and round trips compared by meaning.
import { describe, expect, test } from "vitest";

import { vcardOf } from "../src/index";
import type { Card } from "../src/index";
import CONTACTS_CARD from "./contacts-card.json" with { type: "json" };
import {
  APPLE_EXPORT,
  APPLE_GROUP,
  APPLE_ROUND_TRIP,
  VCARD_4,
} from "./fixtures";
import { card, semantic } from "./helpers";

const JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLCwwMTQ0NB8nOT04MjwuMzQy/9k=";

const components = (...pairs: [string, string][]) =>
  pairs.map(([kind, value]) => ({ kind, value }));

const CUPERTINO: [string, string][] = [
  ["locality", "Cupertino"],
  ["region", "CA"],
  ["postcode", "95014"],
  ["country", "United States"],
];

describe("reading Apple's vCard 3.0", () => {
  test("a person: TYPE lists, item groups with X-ABLabel, X-ABADR, X-ABDATE, X-ABRELATEDNAMES, X-SOCIALPROFILE and an inline photo", () => {
    expect(card(APPLE_EXPORT)).toEqual({
      "@type": "Card",
      addresses: {
        a1: {
          components: components(["name", "1 Infinite Loop"], ...CUPERTINO),
          contexts: { private: true },
          countryCode: "us",
          pref: 1,
        },
        a2: {
          components: components(["name", "1 Example Park Way"], ...CUPERTINO),
          contexts: { work: true },
          countryCode: "us",
        },
      },
      anniversaries: {
        d1: { date: { day: 24, month: 2, year: 1955 }, kind: "birth" },
        d2: { date: { day: 31, month: 8, year: 2004 }, kind: "wedding" },
      },
      emails: {
        e1: { address: "john@work.example", contexts: { work: true }, pref: 1 },
        e2: { address: "johnny@home.example", contexts: { private: true } },
        e3: { address: "jq@gym.example", label: "Gym" },
      },
      keywords: { Friends: true, Work: true },
      links: {
        l1: { label: "HomePage", pref: 1, uri: "https://www.example.com" },
        l2: { label: "blog", uri: "https://blog.example/john" },
      },
      media: {
        m1: {
          kind: "photo",
          uri: `data:image/jpeg;base64,${JPEG}`,
          vCardParams: { "x-abcrop-rectangle": "ABClipRect_1&0&0&64&64&abc" },
        },
      },
      name: {
        components: components(
          ["title", "Dr."],
          ["given", "John"],
          ["given2", "Q."],
          ["surname", "Appleseed"],
          ["credential", "Jr."]
        ),
        full: "Dr. John Q. Appleseed Jr.",
      },
      nicknames: { n1: { name: "Johnny" } },
      notes: {
        note1: {
          note: "Met at the conference, 2019.\nLikes coffee; no sugar.",
        },
      },
      onlineServices: {
        s1: {
          service: "twitter",
          uri: "https://twitter.com/jappleseed",
          user: "jappleseed",
        },
        s2: {
          service: "linkedin",
          uri: "https://www.linkedin.com/in/john-appleseed",
          user: "john-appleseed",
        },
      },
      organizations: {
        o1: { name: "Example Corp, Inc.", units: [{ name: "Engineering" }] },
      },
      phones: {
        p1: {
          features: { mobile: true, voice: true },
          number: "+1 (408) 555-0100",
          pref: 1,
        },
        p2: {
          contexts: { iphone: true },
          features: { mobile: true, voice: true },
          number: "+1 (408) 555-0101",
        },
        p3: {
          contexts: { work: true },
          features: { voice: true },
          number: "+1 (408) 555-0102",
        },
        p4: {
          contexts: { private: true },
          features: { fax: true },
          number: "+1 (408) 555-0103",
        },
        p5: { features: { "main-number": true }, number: "+1 (408) 555-0105" },
        p6: { label: "Other", number: "+1 (408) 555-0104" },
      },
      relatedTo: { "Jane Appleseed": { relation: { spouse: true } } },
      titles: { t1: { name: "Software Engineer" } },
      uid: "5B9E0F3A-1C2D-4E5F-8A9B-0C1D2E3F4A5B",
      updated: "2024-03-14T09:26:53Z",
      // A date or a relation whose label JSContact has no word for stays as it came, group and all.
      vCardProps: [
        ["prodid", {}, "unknown", "-//Apple Inc.//macOS 14.4//EN"],
        ["x-phonetic-first-name", {}, "unknown", "Jon"],
        ["x-abdate", { group: "item8" }, "unknown", "2010-06-15"],
        ["x-ablabel", { group: "item8" }, "unknown", "Graduation"],
        ["x-abrelatednames", { group: "item10" }, "unknown", "Bob Appleseed"],
        ["x-ablabel", { group: "item10" }, "unknown", "_$!<Brother>!$_"],
        [
          "impp",
          { type: ["HOME", "pref"], "x-service-type": "Skype" },
          "unknown",
          "skype:john.appleseed",
        ],
      ],
      version: "1.0",
    });
  });

  test("a group card: membership is the group's X-ADDRESSBOOKSERVER-MEMBER lines", () => {
    expect(card(APPLE_GROUP)).toEqual({
      "@type": "Card",
      kind: "group",
      members: {
        "urn:uuid:0D8C3B2A-7F6E-4D5C-9B8A-1F2E3D4C5B6A": true,
        "urn:uuid:5B9E0F3A-1C2D-4E5F-8A9B-0C1D2E3F4A5B": true,
      },
      name: {
        components: components(["surname", "Book Club"]),
        full: "Book Club",
      },
      uid: "9E6B7C8D-0A1B-4C2D-8E3F-4A5B6C7D8E9F",
      updated: "2024-03-14T09:30:00Z",
      vCardProps: [
        ["prodid", {}, "unknown", "-//Apple Inc.//iPhone OS 17.4//EN"],
      ],
      version: "1.0",
    });
  });

  test("a birthday without a year, Apple's X-APPLE-OMIT-YEAR, is a PartialDate of month and day", () => {
    const read = card(
      [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "FN:Ann",
        "BDAY;X-APPLE-OMIT-YEAR=1604;value=date:1604-07-04",
        "item1.X-ABDATE;X-APPLE-OMIT-YEAR=1604:1604-09-01",
        "item1.X-ABLabel:_$!<Anniversary>!$_",
        "END:VCARD",
      ].join("\r\n")
    );
    expect(read.anniversaries).toEqual({
      d1: { date: { day: 4, month: 7 }, kind: "birth" },
      d2: { date: { day: 1, month: 9 }, kind: "wedding" },
    });
    const written = vcardOf(read, "3.0");
    expect(written).toContain(
      "BDAY;PROP-ID=d1;X-APPLE-OMIT-YEAR=1604:1604-07-04\r\n"
    );
    expect(card(written)).toEqual(read);
  });

  test("a URI photo's TYPE is its media type, and a label on a group with no mapped property stays", () => {
    const read = card(
      [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "FN:Ann",
        "PHOTO;VALUE=uri;TYPE=PNG:https://example.com/ann.png",
        "item1.X-ABLabel:Orphan",
        "item2.EMAIL;type=INTERNET:ann@example.com",
        "item2.X-ABLabel:First",
        "item2.X-ABLabel:Second",
        "END:VCARD",
      ].join("\r\n")
    );
    expect(read.media).toEqual({
      m1: {
        kind: "photo",
        mediaType: "image/png",
        uri: "https://example.com/ann.png",
      },
    });
    expect(read.emails).toEqual({
      e1: { address: "ann@example.com", label: "First" },
    });
    expect(read.vCardProps).toEqual([
      ["x-ablabel", { group: "item1" }, "unknown", "Orphan"],
      ["x-ablabel", { group: "item2" }, "unknown", "Second"],
    ]);
  });

  test("what the JSON does not keep: TYPE=pref on X-ABDATE and X-ABRELATEDNAMES, X-USERID", () => {
    expect(card(APPLE_EXPORT)).toEqual(card(APPLE_ROUND_TRIP));
    expect(APPLE_EXPORT).not.toEqual(APPLE_ROUND_TRIP);
  });
});

describe("writing vCard 3.0", () => {
  test("Apple's export reads back from 3.0 to the same properties", () => {
    const written = vcardOf(card(APPLE_ROUND_TRIP), "3.0");
    expect(written).not.toContain("JSPROP");
    expect(semantic(written)).toEqual(semantic(APPLE_ROUND_TRIP));
  });

  test("Apple's group card reads back from 3.0 to the same properties, and goes out in 4.0 as KIND and MEMBER", () => {
    const read = card(APPLE_GROUP);
    expect(semantic(vcardOf(read, "3.0"))).toEqual(semantic(APPLE_GROUP));
    expect(vcardOf(read, "4.0")).toBe(
      [
        "BEGIN:VCARD",
        "VERSION:4.0",
        "UID:9E6B7C8D-0A1B-4C2D-8E3F-4A5B6C7D8E9F",
        "KIND:group",
        "REV:20240314T093000Z",
        "FN:Book Club",
        "N:Book Club;;;;",
        "MEMBER:urn:uuid:5B9E0F3A-1C2D-4E5F-8A9B-0C1D2E3F4A5B",
        "MEMBER:urn:uuid:0D8C3B2A-7F6E-4D5C-9B8A-1F2E3D4C5B6A",
        "PRODID:-//Apple Inc.//iPhone OS 17.4//EN",
        "END:VCARD",
        "",
      ].join("\r\n")
    );
  });

  test("an organization is Apple's X-ABShowAs:COMPANY both ways", () => {
    const org: Card = {
      "@type": "Card",
      kind: "org",
      organizations: { o1: { name: "Example Corp" } },
      uid: "u1",
      version: "1.0",
    };
    const written = vcardOf(org, "3.0");
    expect(written).toContain("\r\nX-ABShowAs:COMPANY\r\n");
    expect(card(written)).toEqual(org);
    expect(vcardOf(org, "4.0")).toContain("\r\nKIND:org\r\n");
  });

  test("a photo's X-ABCROP-RECTANGLE is kept in vCardParams and goes back out on PHOTO", () => {
    const crop = "ABClipRect_1&0&128&768&768&7HzT4Te57XgYMyEaNMR8yQ==";
    const read = card(
      [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "UID:u1",
        "FN:Ann",
        `PHOTO;X-ABCROP-RECTANGLE=${crop};ENCODING=b;TYPE=JPEG:${JPEG}`,
        "END:VCARD",
        "",
      ].join("\r\n")
    );
    expect(Object.values(read.media ?? {})).toEqual([
      {
        kind: "photo",
        uri: `data:image/jpeg;base64,${JPEG}`,
        vCardParams: { "x-abcrop-rectangle": crop },
      },
    ]);
    const written = vcardOf(read, "3.0");
    expect(written.replaceAll("\r\n ", "")).toContain(
      `;X-ABCROP-RECTANGLE=${crop}:`
    );
    expect(written).not.toContain("JSPROP");
    expect(card(written)).toEqual(read);
  });

  test("a JSContact group goes out in Apple's form", () => {
    const group: Card = {
      "@type": "Card",
      kind: "group",
      members: { "urn:uuid:a": true, "urn:uuid:b": true },
      name: { full: "Team" },
      uid: "urn:uuid:team",
      version: "1.0",
    };
    expect(vcardOf(group, "3.0")).toBe(
      [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "UID:urn:uuid:team",
        "X-ADDRESSBOOKSERVER-KIND:group",
        "FN:Team",
        "N:;;;;",
        "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:a",
        "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:b",
        "END:VCARD",
        "",
      ].join("\r\n")
    );
    expect(card(vcardOf(group, "3.0"))).toEqual(group);
  });

  test("a card with a photo, labels and dates: item groups, ENCODING=b, Apple's labels and a JSPROP for the rest", () => {
    const original: Card = {
      "@type": "Card",
      addresses: {
        home: {
          components: [{ kind: "name", value: "1 Main St" }],
          contexts: { private: true },
          countryCode: "us",
          full: "1 Main St",
        },
      },
      anniversaries: {
        b: { date: { day: 4, month: 7 }, kind: "birth" },
        w: { date: { day: 1, month: 9, year: 2001 }, kind: "wedding" },
      },
      emails: {
        e: {
          address: "ann@example.com",
          contexts: { work: true },
          label: "Büro, 2nd floor",
          pref: 1,
        },
      },
      media: { p: { kind: "photo", uri: `data:image/jpeg;base64,${JPEG}` } },
      name: { components: [{ kind: "given", value: "Ann" }], full: "Ann" },
      phones: { o: { label: "Other", number: "+1 555 0100" } },
      relatedTo: { Bob: { relation: { spouse: true } } },
      uid: "u1",
      updated: "2026-01-02T03:04:05Z",
      version: "1.0",
    };
    const written = vcardOf(original, "3.0");
    expect(written).toBe(
      [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "UID:u1",
        "REV:2026-01-02T03:04:05Z",
        "FN:Ann",
        "N:;Ann;;;",
        "item1.EMAIL;PROP-ID=e;TYPE=INTERNET,WORK,pref:ann@example.com",
        "item1.X-ABLabel:Büro\\, 2nd floor",
        "item2.TEL;PROP-ID=o:+1 555 0100",
        "item2.X-ABLabel:_$!<Other>!$_",
        "item3.ADR;PROP-ID=home;TYPE=HOME:;;1 Main St;;;;",
        "item3.X-ABADR:us",
        "BDAY;PROP-ID=b;X-APPLE-OMIT-YEAR=1604:1604-07-04",
        "item4.X-ABDATE;PROP-ID=w:2001-09-01",
        "item4.X-ABLabel:_$!<Anniversary>!$_",
        "PHOTO;PROP-ID=p;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBg",
        " cGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLCwwMTQ0NB8nOT04",
        " MjwuMzQy/9k=",
        "item5.X-ABRELATEDNAMES:Bob",
        "item5.X-ABLabel:_$!<Spouse>!$_",
        'JSPROP;JSPTR=addresses/home/full:"1 Main St"',
        "END:VCARD",
        "",
      ].join("\r\n")
    );
    expect(card(written)).toEqual(original);
  });

  test("a Card's subset and everything else read back the same from 3.0, as vCardProps and JSPROP", () => {
    const original = structuredClone(CONTACTS_CARD) as Card;
    const written = vcardOf(original, "3.0");
    expect(written).toContain("item1.X-ABLABEL:Custom");
    expect(card(written)).toEqual(original);
  });

  test("a vCardProps item that would read back as an anniversary or a relation is kept by JSPROP instead", () => {
    const original: Card = {
      "@type": "Card",
      uid: "u1",
      vCardProps: [
        ["x-abdate", { group: "g" }, "unknown", "2001-09-01"],
        ["x-ablabel", { group: "g" }, "unknown", "_$!<Anniversary>!$_"],
        ["x-abrelatednames", { group: "h" }, "unknown", "Bob"],
        ["x-ablabel", { group: "h" }, "unknown", "_$!<Spouse>!$_"],
      ],
      version: "1.0",
    };
    for (const version of ["3.0", "4.0"] as const) {
      const written = vcardOf(original, version);
      expect(written).not.toContain("g.X-ABDATE");
      expect(card(written)).toEqual(original);
    }
  });
});

describe("writing vCard 4.0", () => {
  test("a 4.0 card reads back from 4.0 to the same properties", () => {
    const written = vcardOf(card(VCARD_4), "4.0");
    expect(written).not.toContain("JSPROP");
    expect(semantic(written)).toEqual(semantic(VCARD_4));
  });

  test("the same card in 3.0 keeps what 3.0 cannot say as JSPROP, and reads back the same", () => {
    const read = card(VCARD_4);
    const written = vcardOf(read, "3.0");
    for (const kept of [
      "JSPTR=phones/p1/pref:2",
      'JSPTR=addresses/a1/full:"Hauptstraße 5\\\\nBerlin"',
      'JSPTR=organizations/o1/sortAs:"Beispiel"',
      "JSPTR=anniversaries/d3:",
    ]) {
      expect(written).toContain(kept);
    }
    expect(card(written)).toEqual(read);
  });
});

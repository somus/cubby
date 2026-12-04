import { describe, expect, test } from "vitest";

import { cardOf, vcardOf } from "../src/index";
import type { Card } from "../src/index";
import CONTACTS_CARD from "./contacts-card.json" with { type: "json" };
import { CONTACTS_V3 } from "./fixtures";

const card = (text: string): Card => {
  const result = cardOf(text);
  if (result.isErr()) {
    throw new Error(result.error);
  }
  return result.value;
};

/** Why `text` is refused, or null when it converts. */
const refusal = (text: string): string | null => {
  const result = cardOf(text);
  return result.isErr() ? result.error : null;
};

const vcard = (...lines: string[]) =>
  ["BEGIN:VCARD", "VERSION:4.0", ...lines, "END:VCARD", ""].join("\r\n");

const octets = (line: string) => new TextEncoder().encode(line).length;

describe("vCard to Card", () => {
  test("vCard 3.0: TYPE=pref, INTERNET, CELL and inline PHOTO become JSContact, unknown properties go to vCardProps", () => {
    const converted = card(CONTACTS_V3);
    expect(converted).toEqual({
      "@type": "Card",
      addresses: {
        a1: {
          components: [
            { kind: "apartment", value: "Apt 4" },
            { kind: "name", value: "1 Main St" },
            { kind: "locality", value: "Springfield" },
            { kind: "region", value: "IL" },
            { kind: "postcode", value: "62701" },
            { kind: "country", value: "USA" },
          ],
          contexts: { private: true },
        },
      },
      anniversaries: {
        d1: { date: { day: 12, month: 4, year: 1985 }, kind: "birth" },
      },
      emails: {
        e1: { address: "john@example.com", contexts: { work: true }, pref: 1 },
      },
      keywords: { friends: true, work: true },
      media: {
        m1: {
          kind: "photo",
          uri: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==",
        },
      },
      name: {
        components: [
          { kind: "title", value: "Dr." },
          { kind: "given", value: "John" },
          { kind: "given2", value: "Quincy" },
          { kind: "given2", value: "Q." },
          { kind: "surname", value: "Smith" },
          { kind: "credential", value: "Jr." },
        ],
        full: "Dr. John Smith, Jr.",
      },
      nicknames: { n1: { name: "Johnny" }, n2: { name: "JJ" } },
      notes: { note1: { note: "First line\nSecond; with a semicolon" } },
      organizations: { o1: { name: "Acme", units: [{ name: "R&D" }] } },
      phones: {
        p1: { features: { mobile: true }, number: "+1 555 0100" },
        p2: {
          contexts: { private: true },
          features: { voice: true },
          number: "+1 555 0101",
        },
      },
      titles: { t1: { name: "Engineer" }, t2: { kind: "role", name: "Lead" } },
      uid: "urn:uuid:9b6f1c1e-0000-4000-8000-000000000001",
      vCardProps: [
        ["x-mailer", {}, "unknown", "Some Client\\, 2.0"],
        ["x-ablabel", { group: "item1" }, "unknown", "Custom"],
        ["label", { type: "HOME" }, "unknown", "1 Main St\\nSpringfield"],
      ],
      version: "1.0",
    });
  });

  test("vCard 4.0: PREF, LABEL, MEDIATYPE, KIND, MEMBER, partial and timestamp dates, URIs and VALUE types", () => {
    const converted = card(
      vcard(
        "KIND:group",
        "FN:Team",
        "MEMBER:urn:uuid:a",
        "MEMBER:mailto:b@example.com",
        'EMAIL;PREF=2;LABEL="Office, main":team@example.com',
        'ADR;LABEL="1 Main St^nSpringfield";TYPE=work:;;1 Main St;Springfield;;;',
        "BDAY:--0412",
        "ANNIVERSARY:20200101T120000Z",
        "DEATHDATE;VALUE=text:circa 1800",
        "PHOTO;MEDIATYPE=image/png:https://example.com/p.png",
        "URL;TYPE=home:https://example.com/~team",
        "X-DATE;VALUE=date:20200101",
        "X-NOTE;VALUE=text:a\\, b"
      )
    );
    expect(converted).toMatchObject({
      addresses: {
        a1: {
          components: [
            { kind: "name", value: "1 Main St" },
            { kind: "locality", value: "Springfield" },
          ],
          contexts: { work: true },
          full: "1 Main St\nSpringfield",
        },
      },
      anniversaries: {
        d1: { date: { day: 12, month: 4 }, kind: "birth" },
        d2: {
          date: { "@type": "Timestamp", utc: "2020-01-01T12:00:00Z" },
          kind: "wedding",
        },
      },
      emails: {
        e1: { address: "team@example.com", label: "Office, main", pref: 2 },
      },
      kind: "group",
      links: {
        l1: { contexts: { private: true }, uri: "https://example.com/~team" },
      },
      media: {
        m1: {
          kind: "photo",
          mediaType: "image/png",
          uri: "https://example.com/p.png",
        },
      },
      members: { "mailto:b@example.com": true, "urn:uuid:a": true },
      name: { full: "Team" },
      vCardProps: [
        ["deathdate", {}, "text", "circa 1800"],
        ["x-date", {}, "date", "20200101"],
        ["x-note", {}, "text", "a, b"],
      ],
    });
  });

  test("refuses keys that would reach a prototype, from any source in the file", () => {
    for (const line of [
      "CATEGORIES:__proto__",
      "MEMBER:constructor",
      "EMAIL;TYPE=prototype:a@example.com",
      "EMAIL;PROP-ID=__proto__:a@example.com",
      "X-FOO;CONSTRUCTOR=1:x",
      'JSPROP;JSPTR="__proto__/polluted":true',
      'JSPROP;JSPTR="emails/constructor":{}',
      'JSPROP;JSPTR="example.com:x":{"a":{"__proto__":{"polluted":true}}}',
    ]) {
      expect(refusal(vcard(line)), line).toMatch(/cannot be a key/u);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("refuses a line that is no content line, a JSPROP that is no JSON, and one that does not fit", () => {
    expect(refusal(vcard("no colon here"))).toMatch(/is not a vCard line/u);
    expect(refusal(vcard('JSPROP;JSPTR="a":{nope'))).toMatch(/not JSON/u);
    expect(refusal(vcard('JSPROP;JSPTR="uid/x":1', "UID:u"))).toMatch(
      /does not fit/u
    );
  });

  test("ids from PROP-ID are kept when they are RFC 9553 Ids; others are made", () => {
    const converted = card(
      vcard(
        "EMAIL;PROP-ID=work:a@example.com",
        "EMAIL;PROP-ID=has space:b@example.com",
        "EMAIL;PROP-ID=work:c@example.com",
        "EMAIL:d@example.com"
      )
    );
    expect(Object.keys(converted.emails as object)).toEqual([
      "work",
      "e1",
      "e2",
      "e3",
    ]);
    for (const id of Object.keys(converted.emails as object)) {
      expect(id).toMatch(/^[A-Za-z0-9_-]{1,255}$/u);
    }
  });
});

describe("Card to vCard", () => {
  test("folds at 75 octets without splitting a UTF-8 sequence, escapes text, and reads back", () => {
    const note = `${"ü€😀a".repeat(40)}, with; a \\ backslash\nand a line`;
    const original: Card = {
      "@type": "Card",
      name: { full: 'Zoë; "quoted", name' },
      notes: { n: { note } },
      uid: "u1",
      version: "1.0",
    };
    const text = vcardOf(original, "4.0");
    const lines = text.split("\r\n");
    expect(text.endsWith("END:VCARD\r\n")).toBe(true);
    for (const line of lines) {
      expect(octets(line)).toBeLessThanOrEqual(75);
      expect(line).not.toContain("�");
    }
    expect(lines.filter((line) => line.startsWith(" ")).length).toBeGreaterThan(
      3
    );
    expect(text).toContain('FN:Zoë\\; "quoted"\\, name');
    expect(card(text)).toEqual(original);
  });

  test("a Card's subset and everything else read back the same, as vCardProps and JSPROP", () => {
    const original = structuredClone(CONTACTS_CARD) as Card;
    const text = vcardOf(original, "4.0");
    expect(text).toContain("JSPROP;JSPTR=");
    expect(text).toContain("item1.X-ABLABEL:Custom");
    expect(card(text)).toEqual(original);
  });

  test("vCard 3.0 to Card to vCard to Card keeps the Card", () => {
    const first = card(CONTACTS_V3);
    expect(card(vcardOf(first, "4.0"))).toEqual(first);
  });

  test("a name with only components gets a DERIVED FN, which reads back as no full name", () => {
    const original: Card = {
      "@type": "Card",
      name: {
        components: [
          { kind: "given", value: "Ann" },
          { kind: "surname", value: "Lee" },
        ],
      },
      uid: "u2",
      version: "1.0",
    };
    const text = vcardOf(original, "4.0");
    expect(text).toContain("FN;DERIVED=TRUE:Ann Lee");
    expect(text).toContain("N:Lee;Ann;;;");
    expect(card(text)).toEqual(original);
  });

  test("a nested @type is implied by its place and not written", () => {
    const original: Card = {
      "@type": "Card",
      emails: { e1: { "@type": "EmailAddress", address: "a@example.com" } },
      uid: "u3",
      version: "1.0",
    };
    expect(vcardOf(original, "4.0")).not.toContain("JSPROP");
    expect(card(vcardOf(original, "4.0")).emails).toEqual({
      e1: { address: "a@example.com" },
    });
  });

  test("never writes a line break or a property name from the Card into the structure", () => {
    const text = vcardOf(
      {
        "@type": "Card",
        emails: {
          e1: { address: "a@x\r\nX-INJECTED:1", contexts: { "w:o;r,k": true } },
        },
        uid: "u\r\nEND:VCARD",
        vCardProps: [
          ["x-bad\r\nname", {}, "unknown", "v"],
          ["end", {}, "unknown", "VCARD"],
          ["x-ok", { "x-p": 'a"b' }, "unknown", "line\nbreak"],
        ],
        version: "1.0",
      },
      "4.0"
    );
    const lines = text.split("\r\n").filter((line) => !line.startsWith(" "));
    expect(lines.filter((line) => line.startsWith("END:"))).toEqual([
      "END:VCARD",
    ]);
    expect(lines.some((line) => line.startsWith("X-INJECTED"))).toBe(false);
    expect(text).toContain(
      'EMAIL;PROP-ID=e1;TYPE="w:o;r,k":a@x\\nX-INJECTED:1'
    );
    expect(text).toContain("X-OK;X-P=a^'b:line break");
  });
});

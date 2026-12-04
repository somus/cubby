// Fuzzing and properties: hostile bodies never make the parser or a reader throw, the parser's
// work is linear in the body, and the writer's output parses back to the tree it was given.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  DavLimitExceeded,
  FailedPrecondition,
  InvalidDavRequest,
  LIMITS,
  MalformedXml,
  NS,
  element,
  parseXml,
  readMkcalendar,
  readPropfind,
  readProppatch,
  readReport,
  writeMultistatus,
  writeXml,
} from "../src/index";
import type { XmlAttribute, XmlElement, XmlNode } from "../src/index";
import { bytes } from "./helpers";

const CORPUS = [
  '<?xml version="1.0" encoding="UTF-8"?>\n<A:propfind xmlns:A="DAV:"><A:prop><B:calendar-home-set xmlns:B="urn:ietf:params:xml:ns:caldav"/><A:displayname/></A:prop></A:propfind>',
  '<propfind xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><allprop/><include><C:x/></include></propfind>',
  '<A:propertyupdate xmlns:A="DAV:"><A:set><A:prop><D:calendar-color xmlns:D="http://apple.com/ns/ical/" symbolic-color="custom">#FF2968FF</D:calendar-color></A:prop></A:set><A:remove><A:prop><A:displayname/></A:prop></A:remove></A:propertyupdate>',
  '<A:sync-collection xmlns:A="DAV:"><A:sync-token>t&amp;1</A:sync-token><A:sync-level>1</A:sync-level><A:limit><A:nresults>5</A:nresults></A:limit><A:prop><A:getetag/></A:prop></A:sync-collection>',
  '<B:calendar-query xmlns:B="urn:ietf:params:xml:ns:caldav"><A:prop xmlns:A="DAV:"><A:getetag/></A:prop><B:filter><B:comp-filter name="VCALENDAR"><B:comp-filter name="VEVENT"><B:time-range start="20261018T000000Z"/><B:prop-filter name="UID"><B:text-match>x</B:text-match></B:prop-filter></B:comp-filter></B:comp-filter></B:filter></B:calendar-query>',
  '<B:addressbook-multiget xmlns:B="urn:ietf:params:xml:ns:carddav"><A:prop xmlns:A="DAV:"><A:getetag/><B:address-data version="4.0"/></A:prop><A:href xmlns:A="DAV:">/a/1.vcf</A:href></B:addressbook-multiget>',
  '<C:addressbook-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><C:filter test="allof"><C:prop-filter name="FN"><C:text-match match-type="equals">a</C:text-match><C:param-filter name="TYPE"><C:is-not-defined/></C:param-filter></C:prop-filter></C:filter></C:addressbook-query>',
  '<C:free-busy-query xmlns:C="urn:ietf:params:xml:ns:caldav"><C:time-range start="20060104T140000Z" end="20060105T220000Z"/></C:free-busy-query>',
  '<B:mkcalendar xmlns:B="urn:ietf:params:xml:ns:caldav"><A:set xmlns:A="DAV:"><A:prop><B:calendar-timezone><![CDATA[BEGIN:VCALENDAR]]></B:calendar-timezone><!-- c --><?pi x?><A:displayname>W&#233;rk</A:displayname></A:prop></A:set></B:mkcalendar>',
];

const SPECIAL = [..."<>&;:\"'=/![]-?#x \n\r"].map((c) => c.codePointAt(0) ?? 0);

/** A corpus body with random bytes inserted, removed or replaced. */
const mutated = fc
  .tuple(
    fc.constantFrom(...CORPUS),
    fc.array(
      fc.tuple(
        fc.nat(),
        fc.constantFrom("insert", "delete", "replace"),
        fc.oneof(fc.constantFrom(...SPECIAL), fc.integer({ max: 255, min: 0 }))
      ),
      { maxLength: 8 }
    )
  )
  .map(([text, edits]) => {
    const out = [...bytes(text)];
    for (const [at, op, b] of edits) {
      const i = at % (out.length + 1);
      if (op === "insert") {
        out.splice(i, 0, b);
      } else if (op === "delete") {
        out.splice(i, 1);
      } else {
        out[i] = b;
      }
    }
    return new Uint8Array(out);
  });

const hostile = fc.oneof(
  mutated,
  fc.uint8Array({ maxLength: 400 }),
  fc.string({ maxLength: 200 }).map(bytes)
);

const isTyped = (error: unknown): boolean =>
  error instanceof MalformedXml ||
  error instanceof DavLimitExceeded ||
  error instanceof InvalidDavRequest ||
  error instanceof FailedPrecondition;

describe("hostile bodies", () => {
  it("never make the parser or a reader throw, and every refusal is typed", () => {
    fc.assert(
      fc.property(hostile, (body) => {
        const parsed = parseXml(body);
        if (parsed.isErr()) {
          expect(isTyped(parsed.error)).toBe(true);
          return;
        }
        for (const result of [
          readPropfind(parsed.value),
          readProppatch(parsed.value),
          readMkcalendar(parsed.value),
          readReport(parsed.value),
        ]) {
          if (result.isErr()) {
            expect(isTyped(result.error)).toBe(true);
          }
        }
      }),
      { numRuns: 5000 }
    );
  });

  it("cost the parser work linear in their length", () => {
    const shapes: ((n: number) => string)[] = [
      (n) => `<a>${"&amp;&#x41;".repeat(n)}</a>`,
      (n) => `<a>${"<!---->".repeat(n)}</a>`,
      (n) => `<a>${"<?p x?>".repeat(n)}</a>`,
      (n) => `<a>${"<![CDATA[<&>]]>".repeat(n)}</a>`,
      (n) => `<a xmlns:p="urn:p">${"<p:b>x</p:b>".repeat(n)}</a>`,
      (n) =>
        `<a ${Array.from({ length: n }, (_, i) => `xmlns:p${i}="urn:${i}"`).join(" ")}/>`,
      (n) =>
        `<a xmlns:p="u" xmlns:q="v" ${Array.from({ length: n }, (_, i) => `p:a${i}="&lt;" q:a${i}="\t"`).join(" ")}/>`,
      (n) => `<a>${"<b c='1'/>\r\n".repeat(n)}</a>`,
      (n) => `<a b="${"x".repeat(n)}`,
      (n) => `<a>${"]".repeat(n)}`,
      (n) => `<a><!--${"-x".repeat(n)}`,
      (n) => `<a>${"&#".repeat(n)}</a>`,
      (n) => `${" ".repeat(n)}<a/>${"<!-- -->".repeat(n)}`,
      (n) => `${"<a>".repeat(Math.min(n, LIMITS.depth))}${"x".repeat(n)}`,
      (n) => `<${"n".repeat(n)}></${"n".repeat(n - 1)}>`,
    ];
    for (const shape of shapes) {
      for (const n of [100, 1000, 9000]) {
        const body = bytes(shape(n));
        const meter = { work: 0 };
        parseXml(body, meter);
        // Decoding and the character check read the body twice (line ends twice more when it
        // has a CR); the scan reads markup once and text or an attribute value up to three times
        // (finding its end, finding references, decoding them). The worst shapes measure under 5.
        expect(meter.work, shape(1)).toBeLessThanOrEqual(6 * body.length + 64);
      }
    }
  });
});

/** Text of characters XML allows, rich in what the writer must escape. */
const text = fc
  .string({
    unit: fc.oneof(
      fc.constantFrom(
        "&",
        "<",
        ">",
        "\r",
        "\n",
        "\t",
        '"',
        "'",
        "]]>",
        " ",
        "&amp;"
      ),
      fc.string({ maxLength: 1, minLength: 1, unit: "grapheme" })
    ),
  })
  .map((s) => s.replaceAll(/[^\P{Cc}\t\n\r]|[\uFFFE\uFFFF]/gu, ""));

const name = fc.stringMatching(/^[A-Za-z_][\w.-]{0,8}$/u);

const elementNs = fc.constantFrom(
  NS.dav,
  NS.caldav,
  NS.carddav,
  NS.cs,
  NS.apple,
  "",
  "urn:x:a",
  "http://example.com/ns?a&b"
);

const attributes = fc
  .array(
    fc.record({
      name,
      ns: fc.constantFrom("", "", "urn:x:a", NS.xml, NS.caldav),
      value: text,
    }),
    { maxLength: 3 }
  )
  .map((list) => {
    const seen = new Set<string>();
    return list.filter((a) => {
      const key = `{${a.ns}}${a.name}`;
      const fresh = !seen.has(key);
      seen.add(key);
      return fresh;
    });
  });

/** Children with no two strings adjacent and none empty, as the parser gives them. */
const joinText = (children: XmlNode[]): XmlNode[] => {
  const out: XmlNode[] = [];
  for (const child of children) {
    const last = out.at(-1);
    if (typeof child === "string" && typeof last === "string") {
      out[out.length - 1] = last + child;
    } else if (child !== "") {
      out.push(child);
    }
  }
  return out;
};

const tree: fc.Arbitrary<XmlElement> = fc.letrec<{ el: XmlElement }>((tie) => ({
  el: fc
    .tuple(
      name,
      elementNs,
      attributes,
      fc.array(fc.oneof({ depthSize: "small" }, text, tie("el")), {
        maxLength: 4,
      })
    )
    .map(([n, ns, attrs, children]) =>
      element({ name: n, ns }, joinText(children), attrs as XmlAttribute[])
    ),
})).el;

describe("the writer", () => {
  it("writes trees the parser reads back unchanged", () => {
    fc.assert(
      fc.property(tree, (el) => {
        expect(parseXml(bytes(writeXml(el))).unwrap()).toEqual(el);
      }),
      { numRuns: 2000 }
    );
  });

  it("writes well-formed XML whatever the strings", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.string(), fc.string(), fc.string()), {
          maxLength: 4,
        }),
        fc.option(fc.string(), { nil: undefined }),
        (values, token) => {
          const body = writeMultistatus(
            values.map(([href, value, attr]) => ({
              href,
              props: [
                {
                  prop: element(
                    { name: "displayname", ns: NS.dav },
                    [value],
                    [{ name: "a", ns: "", value: attr }]
                  ),
                  status: 200,
                },
                { prop: element({ name: "x", ns: href }), status: 404 },
              ],
            })),
            token
          );
          expect(parseXml(bytes(body)).isOk()).toBe(true);
        }
      ),
      { numRuns: 2000 }
    );
  });
});

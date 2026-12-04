import { describe, expect, it } from "vitest";

import { LIMITS, NS, parseXml } from "../src/index";
import { bytes, refusal, root } from "./helpers";

describe("namespaces", () => {
  it("resolves prefixes, default namespaces and redeclarations", () => {
    const tree = root(
      `<A:propfind xmlns:A="DAV:"><A:prop xmlns="urn:x"><thing/><B:a xmlns:B="${NS.caldav}"><B:b xmlns:B="${NS.cs}"/></B:a><plain xmlns=""/></A:prop></A:propfind>`
    );
    expect(tree).toEqual({
      attributes: [],
      children: [
        {
          attributes: [],
          children: [
            { attributes: [], children: [], name: "thing", ns: "urn:x" },
            {
              attributes: [],
              children: [
                { attributes: [], children: [], name: "b", ns: NS.cs },
              ],
              name: "a",
              ns: NS.caldav,
            },
            { attributes: [], children: [], name: "plain", ns: "" },
          ],
          name: "prop",
          ns: NS.dav,
        },
      ],
      name: "propfind",
      ns: NS.dav,
    });
  });

  it("unbinds a prefix when its element closes", () => {
    expect(
      refusal('<A:x xmlns:A="DAV:"><B:y xmlns:B="urn:b"/><B:z/></A:x>')
    ).toMatchObject({
      _tag: "malformedXml",
      description: "the prefix B is not declared",
    });
  });

  it("puts unprefixed attributes in no namespace and prefixed ones in theirs", () => {
    const tree = root(
      '<x xmlns="urn:d" xmlns:p="urn:p" name="VEVENT" p:a="1" xml:lang="en"/>'
    );
    expect(tree.attributes).toEqual([
      { name: "name", ns: "", value: "VEVENT" },
      { name: "a", ns: "urn:p", value: "1" },
      { name: "lang", ns: NS.xml, value: "en" },
    ]);
  });

  it("refuses an undeclared prefix, a repeated attribute and a misbound prefix", () => {
    for (const [body, description] of [
      ["<A:x/>", "the prefix A is not declared"],
      ['<x a="1" a="2"/>', "the attribute a is repeated"],
      [
        '<x xmlns:p="urn:p" xmlns:q="urn:p" p:a="1" q:a="2"/>',
        "the attribute {urn:p}a is repeated",
      ],
      ['<x xmlns:p=""/>', "the prefix p cannot be undeclared"],
      ['<x xmlns:xml="urn:x"/>', "the namespace urn:x cannot be bound to xml"],
      ['<x xmlns:xmlns="urn:x"/>', "the xmlns prefix cannot be declared"],
      ['<x xmlns:a="urn:a"><a:/></x>', "a: is not a qualified name"],
    ]) {
      expect(refusal(body as string), body).toMatchObject({
        _tag: "malformedXml",
        description,
      });
    }
  });
});

describe("content", () => {
  it("joins text, CDATA and references, and drops comments and processing instructions", () => {
    const tree = root(
      '<?xml version="1.0" encoding="UTF-8"?>\n<!-- c --><?pi x?>\n<x>a &lt;&gt;&amp;&apos;&quot; <![CDATA[<b>&amp;]]><!-- c -->&#65;&#x1F600;<?pi?>z</x>\n<!-- after -->\n'
    );
    expect(tree.children).toEqual([`a <>&'" <b>&amp;A\u{1F600}z`]);
  });

  it("makes line ends LF and normalizes attribute whitespace but not references", () => {
    const tree = root('<x a="1\r\n2\t3&#10;4&#9;">l1\r\nl2\rl3</x>');
    expect(tree.attributes[0]?.value).toBe("1 2 3\n4\t");
    expect(tree.children).toEqual(["l1\nl2\nl3"]);
  });

  it("keeps whitespace between elements as text", () => {
    expect(root("<x>\n  <y/>\n</x>").children).toEqual([
      "\n  ",
      { attributes: [], children: [], name: "y", ns: "" },
      "\n",
    ]);
  });

  it("reads a UTF-8 byte order mark and non-ASCII names and text", () => {
    const body = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes("<é>ü</é>")]);
    expect(parseXml(body).unwrap()).toMatchObject({
      children: ["ü"],
      name: "é",
    });
  });
});

describe("refusals", () => {
  it("refuses a DOCTYPE and every entity but the five predefined", () => {
    expect(
      refusal('<!DOCTYPE x [<!ENTITY e "boom">]><x>&e;</x>')
    ).toMatchObject({ description: "a DOCTYPE is not accepted", offset: 0 });
    expect(refusal("<x>&toString;</x>")).toMatchObject({
      description: "the entity &toString; is not declared",
    });
    expect(refusal("<x>&e;</x>")).toMatchObject({
      description: "the entity &e; is not declared",
      offset: 3,
    });
    expect(refusal("<x><!DOCTYPE x></x>")).toMatchObject({
      description: "unexpected markup",
    });
  });

  it("refuses what is not well-formed", () => {
    for (const [body, description] of [
      ["", "no root element"],
      ["   ", "no root element"],
      ["text", "no root element"],
      ["<x>", "<x> is not closed"],
      ["<x></y>", "</x> was expected"],
      ["<x/><y/>", "content after the root element"],
      ["<x/>text", "content after the root element"],
      ['<x a="<"/>', "< inside an attribute value"],
      ["<x a=1/>", "a quoted attribute value was expected"],
      ['<x a="1"b="2"/>', "whitespace, > or /> was expected"],
      ["<x>&amp</x>", "malformed reference"],
      [
        "<x>&#0;</x>",
        "a character reference to a character XML does not allow",
      ],
      [
        "<x>&#xD800;</x>",
        "a character reference to a character XML does not allow",
      ],
      ["<x><!-- a -- b --></x>", "-- inside a comment"],
      ["<x><![CDATA[a</x>", "unterminated CDATA section"],
      ["<x/><?xml version='1.0'?>", "an XML declaration must come first"],
      [
        '<?xml version="1.0" encoding="ISO-8859-1"?><x/>',
        "the body must be UTF-8",
      ],
      [
        '<?xml version="2.0"?><x/>',
        "the XML declaration must name version 1.x",
      ],
      ["<x>\u0001</x>", "a character XML does not allow"],
      ["<1x/>", "a name was expected"],
    ]) {
      expect(refusal(body as string), body).toMatchObject({
        _tag: "malformedXml",
        description,
      });
    }
    expect(
      refusal(new Uint8Array([0x3c, 0x78, 0xff, 0x2f, 0x3e]))
    ).toMatchObject({
      description: "the body is not UTF-8",
    });
  });
});

const nest = (n: number): string => `${"<a>".repeat(n)}${"</a>".repeat(n)}`;

const flat = (n: number): string => `<r>${"<a/>".repeat(n - 1)}</r>`;

describe("limits", () => {
  it("allows 32 levels and refuses 33", () => {
    expect(parseXml(bytes(nest(LIMITS.depth))).isOk()).toBe(true);
    expect(refusal(nest(LIMITS.depth + 1))).toMatchObject({
      _tag: "davLimitExceeded",
      limit: "depth",
    });
  });

  it("allows 10,000 elements and refuses one more", () => {
    expect(parseXml(bytes(flat(LIMITS.elements))).isOk()).toBe(true);
    expect(refusal(flat(LIMITS.elements + 1))).toMatchObject({
      _tag: "davLimitExceeded",
      limit: "elements",
    });
  });

  it("refuses a body over 1 MiB before reading it", () => {
    const meter = { work: 0 };
    const body = bytes(`<x>${" ".repeat(LIMITS.body)}</x>`);
    expect(parseXml(body, meter).isErr()).toBe(true);
    expect(refusal(body)).toMatchObject({
      _tag: "davLimitExceeded",
      limit: "body",
    });
    expect(meter.work).toBe(0);
    const fits = bytes(`<x>${" ".repeat(LIMITS.body - 7)}</x>`);
    expect(parseXml(fits).isOk()).toBe(true);
  });
});

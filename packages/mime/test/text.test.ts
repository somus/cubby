import { describe, expect, it } from "vitest";

import { htmlToText } from "../src/index";
import { MAX_CONVERT_INPUT, stripTags } from "../src/text";

describe("htmlToText", () => {
  it("drops script, style and head, keeps link text without the URL", () => {
    const out = htmlToText(
      '<html><head><title>T</title><style>.a{}</style></head><body><script>var x=1</script><p>Read <a href="https://e.example/p">the post</a></p></body></html>'
    );
    expect(out).toBe("Read the post");
  });

  it("collapses white space and decodes entities", () => {
    expect(
      htmlToText("<p>a   b\n\n\tc &amp; d&nbsp;e</p><p></p><p>f</p>")
    ).toBe("a b c & d e\nf");
  });

  it("keeps table cells and list items apart and headings in their case", () => {
    const out = htmlToText(
      "<h1>Title</h1><table><tr><td>one</td><td>two</td></tr></table><ul><li>x</li></ul><img src=a alt=pic>"
    );
    expect(out).toBe("Title\none\ntwo\n* x");
  });
});

describe("long HTML", () => {
  it("converts only its first MAX_CONVERT_INPUT code units, and says so", () => {
    const para = "<p>words in a paragraph</p>\n";
    const html = para.repeat(Math.ceil((MAX_CONVERT_INPUT * 2) / para.length));
    const warnings: string[] = [];
    const out = htmlToText(html, warnings);
    expect(out).toBe(htmlToText(html.slice(0, MAX_CONVERT_INPUT)));
    expect(warnings).toEqual([
      `html over ${MAX_CONVERT_INPUT} characters; converted its start only`,
    ]);
    const short: string[] = [];
    htmlToText(html.slice(0, MAX_CONVERT_INPUT), short);
    expect(short).toEqual([]);
  });
});

describe("deeply nested HTML", () => {
  it("falls back to the naive stripper, with a warning", () => {
    const warnings: string[] = [];
    const deep = `${"<div>".repeat(200_000)}hello <a href="https://x.example/">there</a>`;
    expect(htmlToText(deep, warnings)).toBe("hello there");
    expect(warnings).toEqual([
      "html nested too deeply; converted with the naive tag stripper",
    ]);
  });

  it("the naive stripper drops script, style and comments and decodes entities", () => {
    expect(
      stripTags(
        "<head><title>t</title></head><style>a{}</style><script>x()</script><!-- c --><p>a &amp; b&#x21;</p><div>c&nbsp;d</div>"
      )
    ).toBe("a & b!\nc d");
  });
});

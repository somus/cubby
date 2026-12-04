import type { MailLink } from "@cubby/model";
import { describe, expect, it } from "vitest";

import { parseDeliverySafe } from "../src/index";
import { MAX_CONVERTED_PARTS } from "../src/parse";
import type { HtmlMeter } from "../src/text";
import {
  eachHtmlLink,
  htmlToText,
  MAX_HTML_INPUT,
  meterHtml,
  stripTags,
} from "../src/text";
import { entity, multipartBody, utf8 } from "./fixtures/build";

/** The links `eachHtmlLink` finds, as a list. */
const htmlLinks = (input: string): MailLink[] => {
  const out: MailLink[] = [];
  eachHtmlLink(input, (link) => {
    out.push(link);
  });
  return out;
};

const INPUTS: Record<string, string> = {
  "< x50000 then >": `${"< ".repeat(50_000)}>`,
  "<!-- x50000": "<!--".repeat(50_000),
  "<a href> x50000 then </a>": `${'<a href="https://x.example/">'.repeat(50_000)}</a>`,
  "<a x50000": "<a".repeat(50_000),
  "<a> x50000": "<a>".repeat(50_000),
  "<div></span> x100000": "<div></span>".repeat(100_000),
  "<script> x50000": "<script>".repeat(50_000),
  "deep divs": "<div>".repeat(200_000),
};

/**
 * The most characters the HTML scanners may walk or copy per input character. These inputs take
 * up to 8 through one path (a document with no tag: scanned, copied, then decoded and collapsed)
 * and 7 through a whole parse; rescanning the rest of the document for each tag would take
 * thousands.
 */
const WORK_PER_CHAR = 16;

/** The HTML scanners' work for `run`, counted by the meter. */
const work = (run: () => unknown): number => {
  const meter: HtmlMeter = { work: 0 };
  meterHtml(meter);
  try {
    run();
  } finally {
    meterHtml(null);
  }
  return meter.work;
};

describe("pathological HTML stays linear", () => {
  for (const [name, html] of Object.entries(INPUTS)) {
    it(`${name}: linear work through every HTML path`, () => {
      // Work, not time, so a loaded machine cannot fail it.
      const bound = WORK_PER_CHAR * html.length;
      expect(
        work(() => stripTags(html)),
        "stripTags"
      ).toBeLessThanOrEqual(bound);
      expect(
        work(() => htmlLinks(html)),
        "htmlLinks"
      ).toBeLessThanOrEqual(bound);
      expect(
        work(() => htmlToText(html)),
        "htmlToText"
      ).toBeLessThanOrEqual(bound);
      const raw = utf8(entity(["Content-Type: text/html"], html));
      expect(
        work(() =>
          parseDeliverySafe(
            raw,
            { from: null, to: null },
            "h",
            "2026-10-13T00:00:00.000Z"
          )
        ),
        "parse"
      ).toBeLessThanOrEqual(WORK_PER_CHAR * raw.length);
    });
  }

  // Read to their caps part by part, 12 parts of 2 MiB took 600 ms to convert and 340 ms for their
  // links (host, Bun 1.4.4, 2026-10-28).
  it.each([
    ["anchors", '<a href="https://x.example/">x</a> '],
    ["tags", "<b>word</b> "],
  ])("one message's HTML parts of %s share its HTML caps", (_, unit) => {
    const html = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
    const raw = utf8(
      entity(
        ['Content-Type: multipart/mixed; boundary="m"'],
        multipartBody(
          "m",
          Array.from({ length: 12 }, () =>
            entity(["Content-Type: text/html"], html)
          )
        )
      )
    );
    const parsed = (): unknown =>
      parseDeliverySafe(
        raw,
        { from: null, to: null },
        "h",
        "2026-10-13T00:00:00.000Z"
      );
    // The message's HTML read to MAX_HTML_INPUT in all for its links, about 3.7 steps a character
    // of anchors, and its first 1 MiB converted.
    expect(work(parsed)).toBeLessThanOrEqual(4 * MAX_HTML_INPUT);
  });

  // Each conversion costs about 0.23 ms however small: 10,000 parts of `<p>hi there</p>` took 1.7 s
  // converted one by one (host, Bun 1.4.4, 2026-10-28).
  it("converts at most MAX_CONVERTED_PARTS of a message's many small HTML parts", () => {
    const raw = utf8(
      entity(
        ['Content-Type: multipart/mixed; boundary="m"'],
        multipartBody(
          "m",
          Array.from({ length: 10_000 }, () =>
            entity(["Content-Type: text/html"], "<p>hi there</p>")
          )
        )
      )
    );
    let ftsText = "";
    const counted = work(() => {
      ({ ftsText } = parseDeliverySafe(
        raw,
        { from: null, to: null },
        "h",
        "2026-10-13T00:00:00.000Z"
      ).record);
    });
    expect(counted).toBeLessThanOrEqual(WORK_PER_CHAR * raw.length);
    expect(ftsText.split("hi there")).toHaveLength(MAX_CONVERTED_PARTS + 1);
  });

  it("reads each HTML part once against the message's HTML cap, for the index and the links", () => {
    // Six parts of 600 KiB, 3.6 MiB in all: the index reads the first two, the links all six.
    const raw = utf8(
      entity(
        ['Content-Type: multipart/mixed; boundary="m"'],
        multipartBody(
          "m",
          Array.from({ length: 6 }, (_, i) =>
            entity(
              ["Content-Type: text/html"],
              `${"<p>x</p>".repeat(76_800)}<a href="https://p${i}.example/">p</a>`
            )
          )
        )
      )
    );
    const { links } = parseDeliverySafe(
      raw,
      { from: null, to: null },
      "h",
      "2026-10-13T00:00:00.000Z"
    ).record;
    expect(links.map((l) => l.href)).toEqual(
      Array.from({ length: 6 }, (_, i) => `https://p${i}.example/`)
    );
  });

  it("stray closing tags do not hide depth", () => {
    const warnings: string[] = [];
    htmlToText(`${"<div></span>".repeat(80_000)}x`, warnings);
    expect(warnings).toEqual([
      "html nested too deeply; converted with the naive tag stripper",
    ]);
  });

  it("matched closing tags still reduce depth", () => {
    const warnings: string[] = [];
    htmlToText("<div><span>a</span></div>".repeat(20_000), warnings);
    expect(warnings).toEqual([]);
  });
});

describe("naive stripper and links on odd input", () => {
  it("keeps a lone < as text and drops an unterminated tag", () => {
    expect(stripTags("a < b")).toBe("a < b");
    expect(stripTags("text <a href")).toBe("text");
    expect(stripTags("x<!-- never closed")).toBe("x");
    expect(stripTags("<script>never closed")).toBe("");
  });

  it("an unclosed anchor takes the rest as its text", () => {
    expect(
      htmlLinks('<a href="https://x.example/">rest of <b>doc</b>')
    ).toEqual([{ href: "https://x.example/", text: "rest of doc" }]);
  });

  it("matches href only as a standalone attribute", () => {
    expect(
      htmlLinks(
        '<a data-href="https://bad.example/" href="https://ok.example/">x</a>'
      )
    ).toEqual([{ href: "https://ok.example/", text: "x" }]);
    expect(htmlLinks('<a data-href="https://bad.example/">x</a>')).toEqual([]);
    expect(htmlLinks("<a\thref=https://t.example/>x</a>")).toEqual([
      { href: "https://t.example/", text: "x" },
    ]);
  });
});

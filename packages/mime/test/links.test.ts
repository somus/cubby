import { describe, expect, it } from "vitest";

import { MAX_LINKS, parseDelivery } from "../src/index";
import { CRLF, entity, multipartBody, utf8 } from "./fixtures/build";
import { fixture } from "./fixtures/corpus";

const parse = (raw: Uint8Array) =>
  parseDelivery(raw, { from: null, to: null }, "h", "2026-10-13T00:00:00.000Z");

const html = (body: string): Uint8Array =>
  utf8(entity(["Content-Type: text/html; charset=utf-8"], body));

describe("links", () => {
  it("takes each anchor's href and visible text, null when empty", () => {
    const rec = parse(
      html(
        '<p><a href="https://a.example/x?b=1&amp;c=2">Read <b>more</b></a> ' +
          "<a href='mailto:x@y.example'><img src=logo></a> <a name=top>no href</a>" +
          "<A HREF=https://b.example/>B</A></p>"
      )
    );
    expect(rec.links).toEqual([
      { href: "https://a.example/x?b=1&c=2", text: "Read more" },
      { href: "mailto:x@y.example", text: null },
      { href: "https://b.example/", text: "B" },
    ]);
  });

  it("finds bare URLs in plain text without trailing punctuation", () => {
    const raw = utf8(
      entity(
        ["Content-Type: text/plain"],
        `See https://a.example/path, and (http://b.example/q?x=1).${CRLF}Not ftp://c.example${CRLF}`
      )
    );
    expect(parse(raw).links).toEqual([
      { href: "https://a.example/path", text: null },
      { href: "http://b.example/q?x=1", text: null },
    ]);
  });

  it("deduplicates by href in document order across alternatives", () => {
    const body = multipartBody("b", [
      entity(
        ["Content-Type: text/plain"],
        "https://a.example/ and https://z.example/"
      ),
      entity(
        ["Content-Type: text/html"],
        '<a href="https://a.example/">A</a> <a href="https://m.example/">M</a>'
      ),
    ]);
    const raw = utf8(
      entity(["Content-Type: multipart/alternative; boundary=b"], body)
    );
    expect(parse(raw).links).toEqual([
      { href: "https://a.example/", text: null },
      { href: "https://z.example/", text: null },
      { href: "https://m.example/", text: "M" },
    ]);
  });

  it("ignores attachments and caps the list", () => {
    expect(parse(fixture("mixed-attachments").raw).links).toEqual([]);
    const many = Array.from(
      { length: 700 },
      (_, i) => `<a href="https://x.example/${i}">${i}</a>`
    );
    const { links } = parse(html(many.join(" ")));
    expect(links.length).toBe(MAX_LINKS);
    expect(links[0]).toEqual({ href: "https://x.example/0", text: "0" });
  });

  it("keeps only http, https and mailto links and counts the rest", async () => {
    const { parseDeliverySafe } = await import("../src/index");
    const { record, warnings } = parseDeliverySafe(
      html(
        '<a href="javascript:alert(1)">j</a> <a href="data:text/html,x">d</a> ' +
          '<a href="/relative">r</a> <a href="HTTPS://ok.example/">ok</a> ' +
          '<a href="mailto:a@b.example">m</a>'
      ),
      { from: null, to: null },
      "h",
      "2026-10-13T00:00:00.000Z"
    );
    expect(record.links).toEqual([
      { href: "HTTPS://ok.example/", text: "ok" },
      { href: "mailto:a@b.example", text: "m" },
    ]);
    expect(warnings).toEqual([
      "dropped 3 links not using http, https or mailto",
    ]);
  });
});

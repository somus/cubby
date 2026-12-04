import { describe, expect, it } from "vitest";

import { extractLinks } from "../src/index";
import { extractTextLinks, textDomain } from "../src/urls";

describe("URL extraction", () => {
  it("finds bare URLs and www. names in text, trimming trailing punctuation", () => {
    const links = extractTextLinks(
      "Go to https://a.example.com/x?y=1. Or www.b.example.org, or (http://c.example.net)."
    );
    expect(links.map((l) => l.host)).toEqual([
      "a.example.com",
      "www.b.example.org",
      "c.example.net",
    ]);
    expect(links.map((l) => l.domain)).toEqual([
      "example.com",
      "example.org",
      "example.net",
    ]);
    expect(links[0]?.href).toBe("https://a.example.com/x?y=1");
  });

  it("does not read email addresses as links and strips markdown emphasis", () => {
    const links = extractTextLinks(
      "Write to support@www.example.com or x.www.example.org; see *https://a.example.com/x* and _www.b.example.net_"
    );
    expect(links.map((l) => l.href)).toEqual([
      "https://a.example.com/x",
      "www.b.example.net",
    ]);
  });

  it("ends hosts at non-ASCII punctuation and at a script change after the domain", () => {
    const links = extractTextLinks(
      "请访问www.example.com点击这里。详情见https://shop.example.org/a。另见（https://c.example.net）「www.d.example.com」…"
    );
    expect(links.map((l) => l.href)).toEqual([
      "www.example.com",
      "https://shop.example.org/a",
      "https://c.example.net",
      "www.d.example.com",
    ]);
    expect(links.map((l) => l.domain)).toEqual([
      "example.com",
      "example.org",
      "example.net",
      "example.com",
    ]);
  });

  it("keeps mixed-script look-alike hosts whole", () => {
    const [link] = extractTextLinks(
      "Login: https://www.p\u0430ypal.com/verify now"
    );
    expect(link?.host).toBe("www.xn--pypal-4ve.com");
  });

  it("scans only the first 256 KB of text", () => {
    const pad = " ".repeat(256 * 1024);
    expect(
      extractTextLinks(`https://a.example.com/${pad}https://b.example.com/`)
    ).toHaveLength(1);
  });

  it("resolves the record's links, keeping only absolute and protocol-relative ones", () => {
    const links = extractLinks({
      links: [
        {
          href: "https://evil.example.net/login?a=1&b=2",
          text: "https://www.paypal.com",
        },
        { href: "http://198.51.100.7/p", text: "here" },
        { href: "//cdn.example.org/i", text: "img" },
        { href: "mailto:x@example.com", text: "mail" },
        { href: "/relative", text: "rel" },
      ],
      text: "",
    });
    expect(links.map((l) => [l.host, l.text])).toEqual([
      ["evil.example.net", "https://www.paypal.com"],
      ["198.51.100.7", "here"],
      ["cdn.example.org", "img"],
    ]);
    expect(links[1]?.isIp).toBe(true);
  });

  it("flags numeric and IPv6 hosts as IPs and unregistrable names", () => {
    const links = extractTextLinks(
      "http://0x7f000001/a http://3232235777/ http://[2001:db8::1]/x http://intranet.corp/ http://xn--pypal-4ve.com/"
    );
    expect(links.map((l) => l.isIp)).toEqual([true, true, true, false, false]);
    expect(links[3]?.domain).toBeNull();
    expect(links[4]?.domain).toBe("xn--pypal-4ve.com");
  });

  it("merges text and record links without duplicates", () => {
    const links = extractLinks({
      links: [{ href: "https://a.example.com/", text: "A" }],
      text: "A https://a.example.com/ and https://b.example.com/",
    });
    expect(links.map((l) => l.host)).toEqual([
      "a.example.com",
      "b.example.com",
    ]);
  });

  it("reads the record's links and still scans the text", () => {
    const links = extractLinks({
      links: [
        { href: "https://evil.example.net/", text: "https://www.paypal.com" },
        { href: "mailto:x@example.com", text: null },
      ],
      text: "and https://b.example.org/",
    });
    expect(links.map((l) => [l.host, l.text])).toEqual([
      ["evil.example.net", "https://www.paypal.com"],
      ["b.example.org", null],
    ]);
  });

  it("reads the domain that link text claims", () => {
    expect(textDomain("https://www.PayPal.com/signin")).toBe("paypal.com");
    expect(textDomain("Sign in at www.example.co.uk")).toBe("example.co.uk");
    expect(textDomain("Open accounts.example.org/login now")).toBe(
      "example.org"
    );
    expect(textDomain("  Example.COM  ")).toBe("example.com");
    expect(textDomain("Click here")).toBeNull();
  });

  it("does not treat a domain mentioned in a sentence as a claim", () => {
    expect(textDomain("Log in at accounts.example.co.uk today")).toBeNull();
    expect(textDomain("Read our blog post on example.com")).toBeNull();
    expect(textDomain("node.js")).toBeNull();
  });
});

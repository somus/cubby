import { describe, expect, it } from "vitest";

import {
  decodeText,
  parseAddressList,
  parseMessageIds,
  parseStructured,
} from "../src/index";

describe("RFC 2047 encoded words", () => {
  it("joins the bytes of adjacent same-charset words before decoding", () => {
    expect(decodeText("=?utf-8?B?4oI=?= =?utf-8?B?rA==?=")).toBe("€");
    expect(decodeText("=?UTF-8?Q?=E2=82?=\r\n =?utf-8?Q?=AC?= x")).toBe("€ x");
  });

  it("drops white space between words but keeps it around plain text", () => {
    expect(decodeText("a =?utf-8?Q?b?= =?iso-8859-1?Q?=E9?= c")).toBe("a bé c");
    expect(decodeText("=?utf-8?Q?a_b?=")).toBe("a b");
    expect(decodeText("no words here")).toBe("no words here");
  });

  it("UTF-8-encodes raw non-ASCII characters in Q words instead of truncating them", () => {
    expect(decodeText("=?utf-8?Q?café_=E2=82=AC?=")).toBe("café €");
    expect(decodeText("=?utf-8?Q?€😀?=")).toBe("€😀");
  });

  it("applies to display names in address lists", () => {
    expect(
      parseAddressList("=?utf-8?B?4oI=?= =?utf-8?B?rA==?= <a@b.example>")
    ).toEqual([{ email: "a@b.example", name: "€" }]);
  });
});

describe("RFC 2231 parameters", () => {
  it("decodes extended segments in their charset and keeps plain segments as they are", () => {
    const p = parseStructured(
      "attachment; filename*0*=iso-8859-1''caf%E9; filename*1=%20plain%; filename*2*=%E9.txt"
    ).params;
    expect(p.get("filename")).toBe("café%20plain%é.txt");
  });

  it("decodes a character split across extended segments", () => {
    const p = parseStructured("x; name*0*=utf-8''%E2%82; name*1*=%AC").params;
    expect(p.get("name")).toBe("€");
  });

  it("handles a very long value without exhausting the stack", () => {
    const long = "%41".repeat(300_000);
    const p = parseStructured(
      `x; name*=utf-8''${long}; title*0=${"b".repeat(300_000)}`
    ).params;
    expect(p.get("name")?.length).toBe(300_000);
    expect(p.get("title")?.length).toBe(300_000);
  });

  it("a removed comment still separates tokens", () => {
    expect(parseStructured("text/plain(comment)x; a=1").value).toBe(
      "text/plain x"
    );
    expect(parseStructured("text/plain; a=b(c)d").params.get("a")).toBe("b d");
  });
});

describe("comments", () => {
  it("leave no space next to / = or ;", () => {
    expect(parseStructured("text/(c)plain").value).toBe("text/plain");
    expect(parseStructured("text(c)/plain").value).toBe("text/plain");
    expect(parseStructured("x; a=(c)b; c(d)=e").params.get("a")).toBe("b");
    expect(parseStructured("x; a=(c)b; c(d)=e").params.get("c")).toBe("e");
  });

  it("honour backslash escapes inside comments", () => {
    const ct = parseStructured(
      "text/plain (a \\) b; charset=bad) ; charset=good"
    );
    expect(ct.value).toBe("text/plain");
    expect(ct.params.get("charset")).toBe("good");
    expect(parseMessageIds("<a@b> (c \\) <evil@x>) <d@e>")).toEqual([
      "a@b",
      "d@e",
    ]);
  });
});

describe("Message-ID lists", () => {
  it("strips comments and keeps quoted local parts whole", () => {
    expect(parseMessageIds('<"a b"@x> (note <c@d>) <e@f>')).toEqual([
      '"a b"@x',
      "e@f",
    ]);
    expect(parseMessageIds('<"x>y"@z>')).toEqual(['"x>y"@z']);
    expect(parseMessageIds("<a@\r\n b>")).toEqual(["a@b"]);
    expect(parseMessageIds("bare@id (c) other@id")).toEqual([
      "bare@id",
      "other@id",
    ]);
  });
});

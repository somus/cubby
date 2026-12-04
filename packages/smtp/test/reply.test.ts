import { describe, expect, it } from "vitest";

import {
  dataRefusalReply,
  ehloKeywords,
  ehloReply,
  errorReply,
  reply,
  saslChallenge,
} from "../src/index";
import type { CommandError } from "../src/index";
import { decode } from "./helpers";

describe("reply", () => {
  it("writes one line, or every line but the last marked with -, each with the enhanced code", () => {
    expect(decode(reply(250, "2.1.0", "Ok"))).toBe("250 2.1.0 Ok\r\n");
    expect(decode(reply(214, "2.0.0", ["See RFC 5321", "End"]))).toBe(
      "214-2.0.0 See RFC 5321\r\n214 2.0.0 End\r\n"
    );
    expect(decode(reply(220, null, "mail.example.com ESMTP"))).toBe(
      "220 mail.example.com ESMTP\r\n"
    );
    expect(decode(reply(354, null, "End data with <CR><LF>.<CR><LF>"))).toBe(
      "354 End data with <CR><LF>.<CR><LF>\r\n"
    );
  });

  it("throws on a caller's bug rather than write a misleading reply", () => {
    const bad: [number, string | null, string | string[]][] = [
      [250, "5.0.0", "class differs"],
      [354, "2.0.0", "3xx carries none"],
      [250, "2.01.0", "leading zero"],
      [250, "2.0.0", "line\r\nbreak"],
      [250, "2.0.0", "café"],
      [250, "2.0.0", ""],
      [250, "2.0.0", []],
      [600, null, "range"],
      [250, null, "x".repeat(510)],
    ];
    for (const [code, enhanced, text] of bad) {
      expect(() => reply(code, enhanced, text), String(text)).toThrow();
    }
  });

  it("writes SASL challenges in base64", () => {
    expect(decode(saslChallenge("Username:"))).toBe("334 VXNlcm5hbWU6\r\n");
    expect(decode(saslChallenge(""))).toBe("334 \r\n");
  });

  it("lists EHLO keywords without enhanced codes, AUTH only when asked", () => {
    expect(
      decode(
        ehloReply(
          "mail.example.com",
          ehloKeywords({ auth: true, size: 5_225_472 })
        )
      )
    ).toBe(
      [
        "250-mail.example.com",
        "250-PIPELINING",
        "250-SIZE 5225472",
        "250-8BITMIME",
        "250-ENHANCEDSTATUSCODES",
        "250-DSN",
        "250 AUTH PLAIN LOGIN",
        "",
      ].join("\r\n")
    );
    expect(ehloKeywords({ auth: false, size: 1 })).not.toContain(
      "AUTH PLAIN LOGIN"
    );
  });

  it("answers each parse failure with the design's code", () => {
    const cases: [CommandError, "AUTH" | "MAIL" | "RCPT" | null, string][] = [
      ["unknown", null, "500 5.5.2"],
      ["notImplemented", null, "502 5.5.1"],
      ["tooLong", null, "500 5.5.2"],
      ["tooLong", "AUTH", "500 5.5.6"],
      ["bareCr", null, "500 5.5.2"],
      ["syntax", "MAIL", "501 5.5.4"],
      ["syntax", "AUTH", "501 5.5.4"],
      ["base64", "AUTH", "501 5.5.2"],
      ["parameter", "RCPT", "555 5.5.4"],
      ["mechanism", "AUTH", "504 5.5.4"],
      ["badAddress", "MAIL", "553 5.1.7"],
      ["badAddress", "RCPT", "553 5.1.3"],
      ["nonAscii", "RCPT", "553 5.6.7"],
    ];
    for (const [error, verb, start] of cases) {
      expect(decode(errorReply({ error, verb })), error).toMatch(
        new RegExp(`^${start} `, "u")
      );
    }
    expect(decode(dataRefusalReply("size"))).toMatch(/^552 5\.3\.4 /u);
    const refused = (["bareCr", "nul", "longLine", "smuggling"] as const).map(
      (refusal) => decode(dataRefusalReply(refusal))
    );
    for (const text of refused) {
      expect(text).toMatch(/^554 5\.6\.0 /u);
    }
    // Each refusal says which rule the message broke.
    expect(new Set(refused).size).toBe(refused.length);
  });
});

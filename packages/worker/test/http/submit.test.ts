import { describe, expect, test } from "vitest";

import { headerEnvelope, replyResponse } from "../../src/http/submit";

const raw = (header: string) =>
  new TextEncoder().encode(`${header.replaceAll("\n", "\r\n")}\r\n\r\nhi\r\n`);

describe("headerEnvelope", () => {
  test("takes From, and To, Cc and Bcc once each", () => {
    expect(
      headerEnvelope(
        raw(
          "From: Me <me@example.org>\nTo: a@example.net, B <b@example.net>\nCc: A@example.net\nBcc: c@example.net"
        )
      )
    ).toEqual({
      from: "me@example.org",
      rcpts: ["a@example.net", "b@example.net", "c@example.net"],
    });
  });

  test("gives no recipients for a header without any", () => {
    expect(headerEnvelope(raw("From: me@example.org"))).toEqual({
      from: "me@example.org",
      rcpts: [],
    });
  });

  test("refuses a From that is not one mailbox, as the end of DATA does", () => {
    for (const header of [
      "To: a@example.net",
      "From: a@example.org, b@example.org\nTo: a@example.net",
      "From: a@example.org\nFrom: b@example.org\nTo: a@example.net",
    ]) {
      expect(headerEnvelope(raw(header))).toEqual({
        reply: expect.stringMatching(/^550 5\.7\.1 From must be/u),
      });
    }
  });

  test("refuses a recipient field the parser would cut", () => {
    const long = Array.from(
      { length: 5000 },
      (_, i) => `r${i}@example.net`
    ).join(", ");
    expect(headerEnvelope(raw(`From: me@example.org\nBcc: ${long}`))).toEqual({
      reply: "554 5.5.4 bcc is too long to take recipients from; give rcpt",
    });
  });
});

describe("replyResponse", () => {
  test("maps each SMTP reply class to its status, with SMTP's text", async () => {
    const cases: [string, number, string][] = [
      ["550 5.7.1 Not authorised to send as this address", 403, "forbidden"],
      ["552 5.3.4 Message too big", 413, "tooLarge"],
      ["554 5.6.0 Header too large to check", 400, "invalidArguments"],
      ["451 4.7.0 recipient budget reached", 429, "rateLimit"],
      ["451 4.3.5 The sending Domain is not ready", 503, "unavailable"],
      ["452 4.2.2 over quota", 503, "unavailable"],
    ];
    for (const [line, status, code] of cases) {
      const response = replyResponse(line);
      expect(response.status).toBe(status);
      // oxlint-disable-next-line no-await-in-loop -- each case in turn
      expect(await response.json()).toEqual({
        code,
        message: line.split(" ").slice(2).join(" "),
      });
    }
  });
});

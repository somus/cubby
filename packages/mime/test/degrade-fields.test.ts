import { describe, expect, it, vi } from "vitest";

import type * as Address from "../src/address";
import type * as BodyText from "../src/body-text";
import { budgetsReached, parseDeliverySafe } from "../src/index";
import type * as Text from "../src/text";
import { CRLF, entity, multipartBody, utf8 } from "./fixtures/build";

vi.mock("../src/address", async (importOriginal) => {
  const real = await importOriginal<typeof Address>();
  return {
    ...real,
    parseAddressList: (value: string) => {
      if (value.includes("boom")) {
        throw new Error("simulated address failure");
      }
      return real.parseAddressList(value);
    },
  };
});

vi.mock("../src/body-text", async (importOriginal) => {
  const real = await importOriginal<typeof BodyText>();
  return {
    ...real,
    plainText: (...args: Parameters<typeof real.plainText>) => {
      const [raw, part] = args;
      const start = new TextDecoder().decode(
        raw.subarray(part.offset, part.offset + 10)
      );
      if (start === "unreadable") {
        throw new TypeError("simulated decoder failure");
      }
      return real.plainText(...args);
    },
  };
});

vi.mock("../src/text", async (importOriginal) => ({
  ...(await importOriginal<typeof Text>()),
  eachHtmlLink: () => {
    throw new Error("simulated link failure");
  },
}));

const parse = (raw: Uint8Array) =>
  parseDeliverySafe(
    raw,
    { from: null, to: null },
    "h",
    "2026-10-13T00:00:00.000Z"
  );

describe("one failing stage never wipes the others", () => {
  it("a failing From leaves To, Subject and the ids intact", () => {
    const raw = utf8(
      entity(
        [
          "From: boom <a@b.example>",
          "To: c@d.example",
          "Subject: kept",
          "Message-ID: <m@x>",
        ],
        `text https://x.example/${CRLF}`
      )
    );
    const { record, warnings } = parse(raw);
    expect(warnings).toEqual(["from failed: Error: simulated address failure"]);
    expect(record.from).toEqual([]);
    expect(record.to).toEqual([{ email: "c@d.example", name: null }]);
    expect(record.subject).toBe("kept");
    expect(record.messageId).toEqual(["m@x"]);
    expect(record.links).toEqual([{ href: "https://x.example/", text: null }]);
  });

  it("a failing link extraction leaves the body text", () => {
    const raw = utf8(
      entity(
        ["Content-Type: text/html"],
        '<p>hello <a href="https://x.example/">x</a></p>'
      )
    );
    const { record, warnings } = parse(raw);
    expect(warnings).toEqual([
      "part 1 links failed: Error: simulated link failure",
    ]);
    expect(record.links).toEqual([]);
    expect(record.ftsText).toBe("hello x");
  });

  it("a part whose text cannot be read leaves the other parts and the structure", () => {
    const raw = utf8(
      entity(
        ["Content-Type: multipart/mixed; boundary=b"],
        multipartBody("b", [
          entity(["Content-Type: text/plain"], "unreadable"),
          entity(["Content-Type: text/plain"], "second https://x.example/"),
          entity(
            [
              "Content-Type: application/pdf",
              "Content-Disposition: attachment",
            ],
            "pdf"
          ),
        ])
      )
    );
    const { record, warnings } = parse(raw);
    expect(warnings).toEqual([
      "part 1 text failed: TypeError: simulated decoder failure",
    ]);
    expect(record.unreadParts).toBe(1);
    expect(budgetsReached(warnings)).toEqual(["partFailed"]);
    expect(record.ftsText).toBe("second https://x.example/");
    expect(record.attachmentParts).toEqual(["3"]);
    expect(record.links).toEqual([{ href: "https://x.example/", text: null }]);
  });
});

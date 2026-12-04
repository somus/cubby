import type { Result } from "@cubby/result";
import { describe, expect, it } from "vitest";

import { ADDRESS_LIST_CAP } from "../src/address";
import { readSenderFields } from "../src/senders";

/** The error a refusal carries. */
const failure = <E>(result: Result<unknown, E>): E => {
  if (result.isOk()) {
    throw new Error("expected a refusal");
  }
  return result.error;
};

const message = (header: string) =>
  new TextEncoder().encode(
    `${header.replaceAll("\n", "\r\n")}\r\n\r\nbody\r\n`
  );
const read = (header: string, recipientsFromHeader = false) =>
  readSenderFields(message(header), { recipientsFromHeader });

describe("readSenderFields", () => {
  it("reads each sender field as one mailbox, or null when it is not one", () => {
    const result = read(
      "From: Me <me@example.org>\nSender: a@example.org, b@example.org\nResent-From: r@example.org\nTo: x@example.net"
    );
    expect(result.unwrap()).toEqual({
      from: { email: "me@example.org", name: "Me" },
      resentFrom: [{ email: "r@example.org", name: null }],
      resentSender: [],
      sender: [null],
    });
  });

  it("refuses no From field or two, and keeps a From that is no mailbox as null", () => {
    expect(failure(read("To: x@example.net"))._tag).toBe("fromFieldCount");
    expect(failure(read("From: a@example.org\nFrom: b@example.org"))._tag).toBe(
      "fromFieldCount"
    );
    expect(read("From: a@example.org, b@example.org").unwrap().from).toBe(null);
  });

  it("refuses a recipient field the parser cuts only when recipients come from the header", () => {
    const long = `Cc: ${"a".repeat(ADDRESS_LIST_CAP)}@example.net`;
    const header = `From: me@example.org\n${long}`;
    expect(read(header).isOk()).toBe(true);
    const error = failure(read(header, true));
    expect(error._tag === "overlongRecipients" && error.field).toBe("cc");
  });

  it("refuses a header past the parser's budget", () => {
    const fields = Array.from({ length: 20_000 }, (_, i) => `X-F${i}: v`);
    expect(
      failure(read(["From: me@example.org", ...fields].join("\n")))._tag
    ).toBe("headerTruncated");
  });
});

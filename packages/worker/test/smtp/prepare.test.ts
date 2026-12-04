import {
  isMdnMessage,
  messageBounds,
  readSenderFields,
  scanMessage,
} from "@cubby/mime";
import * as fc from "fast-check";
// The end of DATA before submit: the header checked, the Account and Identity taken from From, the
// message assembled and put to R2 once under that Account's prefix, and the retry key.
import { afterEach, describe, expect, test, vi } from "vitest";

import { meterHeaders } from "../../../mime/src/headers";
import type { HeaderMeter } from "../../../mime/src/headers";
import { prepareSubmission, SMTP_SIZE } from "../../src/smtp/prepare";
import type { PrepareInput, Prepared } from "../../src/smtp/prepare";
import { FakeBucket } from "../support/fake-bucket";

const NOW = Date.parse("2026-10-25T12:00:00Z");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

afterEach(() => {
  vi.restoreAllMocks();
});

/** The User may send as two Accounts: their own, and a Shared Account with `support@`. */
const ACCOUNTS: Record<
  string,
  { accountId: string; identities: { id: string; email: string }[] }
> = {
  "me@one.test": {
    accountId: "personal",
    identities: [{ email: "me@one.test", id: "1" }],
  },
  "support@two.test": {
    accountId: "shared",
    identities: [{ email: "support@two.test", id: "7" }],
  },
};

const message = (header: string, body = "hello\r\n") =>
  encoder.encode(`${header.replaceAll("\n", "\r\n")}\r\n\r\n${body}`);

const prepare = (raw: Uint8Array, overrides: Partial<PrepareInput> = {}) => {
  const bucket = new FakeBucket();
  const resolveFrom = vi.fn((address: string) =>
    Promise.resolve(ACCOUNTS[address.replace(/\+[^@]*/u, "")] ?? null)
  );
  // Split the bytes, as the DATA reader hands them over.
  const chunks = [raw.subarray(0, 7), raw.subarray(7)];
  const result = prepareSubmission({
    bucket: bucket as unknown as R2Bucket,
    chunks,
    mailFrom: "me@one.test",
    now: NOW,
    rcptTo: ["b@example.net", "a@example.net"],
    resolveFrom,
    transaction: "session-1:1",
    ...overrides,
  });
  return { bucket, resolveFrom, result };
};

const keyOf = async (header: string, transaction: string) => {
  const prepared = (await prepare(message(header), { transaction })
    .result) as Prepared;
  return prepared.submitKey;
};

const reply = async (raw: Uint8Array) => {
  const refused = (await prepare(raw).result) as { reply: string };
  return refused.reply;
};

/** The header bytes one prepare walks to find where headers end. */
const scannedBy = async (raw: Uint8Array): Promise<number> => {
  const meter: HeaderMeter = { read: 0, scanned: 0 };
  meterHeaders(meter);
  try {
    await prepare(raw).result;
  } finally {
    meterHeaders(null);
  }
  return meter.scanned;
};

/**
 * What the send job and EmailSubmission/set read of a message (its sender fields, with and without
 * the recipients taken from the header, and whether it is an MDN) is the same from the header
 * block's scan as from the whole message.
 */
const sameReads = (raw: Uint8Array, head: Uint8Array): void => {
  const scanned = scanMessage(head);
  for (const recipientsFromHeader of [false, true]) {
    const whole = readSenderFields(raw, { recipientsFromHeader });
    for (const bounded of [
      readSenderFields(head, { recipientsFromHeader }),
      readSenderFields(scanned, { recipientsFromHeader }),
    ]) {
      expect(bounded.isOk() ? bounded.value : bounded.error._tag).toEqual(
        whole.isOk() ? whole.value : whole.error._tag
      );
    }
  }
  expect(isMdnMessage(scanned)).toBe(isMdnMessage(raw));
};

describe("what prepareSubmission scans", () => {
  const HEADER =
    "From: me@one.test\nMessage-ID: <c9@one.test>\nContent-Type: multipart/mixed; boundary=b";

  test("walks the message's own header only, whatever the body holds", async () => {
    const parts = Array.from(
      { length: 40 },
      (_, n) =>
        `--b\r\nContent-Type: text/plain\r\nX-Part: ${n}\r\n\r\npart ${n}\r\n`
    ).join("");
    const plain = await scannedBy(message(HEADER, "hello\r\n"));
    expect(await scannedBy(message(HEADER, `${parts}--b--\r\n`))).toBe(plain);
  });

  test("scans the header block once for the senders and the Message-ID", async () => {
    const raw = message(HEADER);
    const meter: HeaderMeter = { read: 0, scanned: 0 };
    meterHeaders(meter);
    try {
      scanMessage(raw.subarray(0, messageBounds(raw).bodyStart));
    } finally {
      meterHeaders(null);
    }
    expect(await scannedBy(raw)).toBe(meter.scanned);
  });

  // The header block through its blank line gives the fields and the truncation the whole message
  // gives, for every way a header can end.
  test.each([
    [
      "CRLF",
      "From: a@one.test\r\nSubject: s\r\n\r\nFrom: b@one.test\r\n\r\nbody",
    ],
    ["bare LF", "From: a@one.test\nSubject: s\n\nFrom: b@one.test\n\nbody"],
    ["a blank line of CRs", "From: a@one.test\r\n\r\r\nFrom: b@one.test\r\n"],
    ["no blank line", "From: a@one.test\r\nSubject: s\r\nMessage-ID: <x@y>"],
    ["a last line of CRs alone", "From: a@one.test\r\nSubject: s\r\n\r\r"],
    ["no header at all", "\r\nFrom: b@one.test\r\n\r\nbody"],
    ["a byte order mark", "\uFEFFFrom: a@one.test\r\n\r\nFrom: b@one.test\r\n"],
    [
      "a multipart body",
      "From: a@one.test\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nFrom: b@one.test\r\n\r\nx\r\n--b--\r\n",
    ],
    [
      "a header over its limit",
      `From: a@one.test\r\n${"X-Pad: ".concat("p".repeat(900), "\r\n").repeat(400)}Message-ID: <late@one.test>\r\n\r\nbody`,
    ],
    [
      "an MDN",
      "From: a@one.test\r\nContent-Type: multipart/report; report-type=disposition-notification; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nread\r\n--b--\r\n",
    ],
    [
      "an MDN whose body has no part",
      "From: a@one.test\nContent-Type: multipart/report; report-type=disposition-notification; boundary=b\n\nnothing",
    ],
    [
      "a body of 8-bit bytes",
      "From: a@one.test\r\nSubject: s\r\n\r\n\u00E9\u00FF caf\u00E9",
    ],
  ])("reads the same top-level fields from the header block: %s", (_, text) => {
    const raw = encoder.encode(text);
    const head = raw.subarray(0, messageBounds(raw).bodyStart);
    const whole = scanMessage(raw);
    const bounded = scanMessage(head);
    expect(bounded.fields).toEqual(whole.fields);
    expect(bounded.headerTruncated).toBe(whole.headerTruncated);
    expect(bounded.headerEnd).toBe(whole.headerEnd);
    sameReads(raw, head);
  });

  test("reads the same top-level fields from the header block, for any lines", () => {
    const line = fc.constantFrom(
      "From: a@one.test",
      "Message-ID: <x@one.test>",
      "Content-Type: multipart/mixed; boundary=b",
      "Content-Type: multipart/report; report-type=disposition-notification; boundary=b",
      "To: c@one.test",
      "--b",
      "--b--",
      " folded",
      "not a field",
      "Caf\u00E9: \u00E9",
      "",
      "\r",
      "\r\r"
    );
    const ending = fc.constantFrom("\r\n", "\n", "");
    fc.assert(
      fc.property(
        fc.array(fc.tuple(line, ending), { maxLength: 12 }),
        (lines) => {
          const raw = encoder.encode(
            lines.map(([text, end]) => text + end).join("")
          );
          const head = raw.subarray(0, messageBounds(raw).bodyStart);
          const whole = scanMessage(raw);
          const bounded = scanMessage(head);
          expect(bounded.fields).toEqual(whole.fields);
          expect(bounded.headerTruncated).toBe(whole.headerTruncated);
          expect(bounded.headerEnd).toBe(whole.headerEnd);
          sameReads(raw, head);
        }
      ),
      { numRuns: 2000 }
    );
  });
});

describe("prepareSubmission", () => {
  test("takes the Account and Identity from From, whatever MAIL FROM was, and stores the final MIME once", async () => {
    const { bucket, result } = prepare(
      message(
        "From: Support <support@two.test>\nTo: a@example.net\nBcc: hidden@example.net\nMessage-ID: <c1@one.test>\nSubject: hi"
      )
    );
    const prepared = (await result) as Prepared;
    expect(prepared).toMatchObject({
      accountId: "shared",
      envelopeFrom: "support@two.test",
      identityId: "7",
      messageId: "c1@one.test",
    });
    expect(bucket.counts.puts).toBe(1);
    const stored = decoder.decode(
      bucket.bytes(`acct/shared/${prepared.mimeHash}`) ?? new Uint8Array()
    );
    expect(stored).not.toContain("Bcc");
    expect(stored).toContain("Message-ID: <c1@one.test>");
    expect(stored).toContain("Date: Sun, 25 Oct 2026 12:00:00 +0000");
    expect(prepared.size).toBe(encoder.encode(stored).byteLength);
  });

  test("sends as Sender's mailbox when the message has one", async () => {
    const { result } = prepare(
      message(
        "From: me+list@one.test\nSender: me@one.test\nTo: a@example.net\nSubject: hi"
      )
    );
    expect(await result).toMatchObject({
      accountId: "personal",
      envelopeFrom: "me@one.test",
      identityId: "1",
      messageId: null,
    });
  });

  test("keys a retry by the upload, and joins the transaction only when assembly adds the Message-ID", async () => {
    const withId = "From: me@one.test\nMessage-ID: <c2@one.test>";
    expect(await keyOf(withId, "s:1")).toBe(await keyOf(withId, "s:2"));
    const without = "From: me@one.test\nSubject: no id";
    expect(await keyOf(without, "s:1")).toBe(await keyOf(without, "s:1"));
    expect(await keyOf(without, "s:1")).not.toBe(await keyOf(without, "s:2"));
  });

  test("refuses a From the User may not send as, a Sender of another Identity, an unreadable header and an oversized message", async () => {
    expect(await reply(message("From: stranger@else.test"))).toMatch(
      /^550 5\.7\.1 From must be exactly one mailbox/u
    );
    expect(await reply(message("From: a@one.test, me@one.test"))).toMatch(
      /^550 5\.7\.1 /u
    );
    expect(await reply(message("To: a@example.net"))).toMatch(/^550 5\.7\.1 /u);
    expect(
      await reply(message("From: me@one.test\nSender: support@two.test"))
    ).toBe(
      "550 5.7.1 Sender must be exactly one mailbox: the Identity's address or a +tag subaddress of it"
    );
    expect(
      await reply(
        message(`From: me@one.test\n${"X-Pad: y\n".repeat(1100)}Subject: hi`)
      )
    ).toBe("554 5.6.0 Header too large to check");
    expect(
      await reply(message("From: me@one.test", "x".repeat(SMTP_SIZE)))
    ).toBe("552 5.3.4 Message too big");
  });

  test("a failed put is its own refusal, 451 4.3.0", async () => {
    const broken = {
      put: () => Promise.reject(new Error("R2 down")),
    } as unknown as R2Bucket;
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(
      await prepare(message("From: me@one.test"), { bucket: broken }).result
    ).toEqual({ reply: "451 4.3.0 Try again later" });
  });
});

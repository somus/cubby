// What a parse gives back to the request's allowance (ADR 0047): never more than its scan used.
import { MAX_ENCLOSED_PARTS, parseDelivery } from "@cubby/mime";
import type { BodyPart, DeliveryRecord } from "@cubby/model";
import { describe, expect, it } from "vitest";

import {
  parseAllowance,
  settleParse,
  takeParse,
} from "../src/core/parse-allowance";

const forwarded = new TextEncoder().encode(
  [
    "Subject: fwd",
    'Content-Type: multipart/mixed; boundary="o"',
    "",
    "--o",
    "Content-Type: text/plain",
    "",
    "see below",
    "--o",
    "Content-Type: message/rfc822",
    "",
    "Subject: inner",
    'Content-Type: multipart/mixed; boundary="i"',
    "",
    "--i",
    "Content-Type: text/plain",
    "",
    "one",
    "--i",
    "Content-Type: text/plain",
    "",
    "two",
    "--i--",
    "--o--",
    "",
  ].join("\r\n")
);

/** What the allowance keeps after taking and settling `record`. */
const left = (record: DeliveryRecord): number => {
  const allowance = parseAllowance();
  const taken = takeParse(allowance, record.size, true) ?? 0;
  settleParse(allowance, taken, record, true);
  return allowance.bytes;
};

/** `part` with its encapsulated messages' structures dropped, as `fitImap` drops them all. */
const withoutEnclosed = (part: BodyPart): BodyPart => {
  const out: BodyPart = {
    ...part,
    subParts: part.subParts?.map(withoutEnclosed) ?? null,
  };
  if (part.imap) {
    const { body: _body, ...imap } = part.imap;
    out.imap = imap;
  }
  return out;
};

describe("a parse's give-back", () => {
  it("counts the encapsulated scan's cap when a stored record dropped its structures", () => {
    const record = parseDelivery(
      forwarded,
      { from: null, to: null },
      "h",
      "2026-10-28T00:00:00.000Z"
    );
    const counted = left(record);
    const fitted = left({
      ...record,
      bodyStructure: withoutEnclosed(record.bodyStructure),
    });
    // Its three enclosed parts (the inner multipart and its two leaves) at 1.5 KiB each, against the
    // cap's: never more given back than the scan may have opened.
    expect(counted - fitted).toBe(1536 * (MAX_ENCLOSED_PARTS - 3));
  });
});

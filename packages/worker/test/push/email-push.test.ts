import { describe, expect, test } from "vitest";

import { MAX_WEB_PUSH_PLAINTEXT_BYTES } from "../../src/push/crypto";
import { emailPushFrames, requested } from "../../src/push/email-push";

const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;

describe("EmailPush objects (draft-ietf-jmap-emailpush-03 §3)", () => {
  test("keep the requested properties in the config's order, without an unrequested id", () => {
    const email = { id: "7", subject: "Hi", threadId: "3" };
    expect(Object.keys(requested(email, ["threadId", "subject"]))).toEqual([
      "threadId",
      "subject",
    ]);
    expect(Object.keys(requested(email, ["subject", "id"]))).toEqual([
      "subject",
      "id",
    ]);
  });

  test("batch Emails into one object while it fits, and start the next when it does not", () => {
    const emails = Array.from({ length: 200 }, (_, i) => ({
      id: String(1000 + i),
      threadId: String(500 + i),
    }));
    const frames = emailPushFrames("A1", "1.42", emails);

    expect(frames.length).toBeGreaterThan(1);
    expect(frames.flatMap((frame) => frame.emails)).toEqual(emails);
    for (const frame of frames) {
      expect(frame).toMatchObject({
        "@type": "EmailPush",
        accountId: "A1",
        state: "1.42",
      });
      expect(bytes(frame)).toBeLessThanOrEqual(MAX_WEB_PUSH_PLAINTEXT_BYTES);
    }
    expect(frames).toHaveLength(
      Math.ceil(emails.length / (frames[0]?.emails.length ?? 1))
    );
  });

  test("leave out a property that would pass the limit and keep the ones after it that fit", () => {
    const email = {
      from: [{ email: "a@example.net", name: "A" }],
      id: "9",
      preview: "p".repeat(5000),
      subject: "s".repeat(3000),
    };
    const [frame, ...rest] = emailPushFrames("A1", "1.1", [{ id: "8" }, email]);

    expect(frame?.emails).toEqual([{ id: "8" }]);
    expect(rest).toHaveLength(1);
    const truncated = rest[0]?.emails[0] ?? {};
    expect(Object.keys(truncated)).toEqual(["from", "id", "subject"]);
    expect(bytes(rest[0])).toBeLessThanOrEqual(MAX_WEB_PUSH_PLAINTEXT_BYTES);
  });
});

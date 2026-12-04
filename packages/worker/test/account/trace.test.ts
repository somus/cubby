import { describe, expect, it } from "vitest";

import {
  appendTrace,
  traceCalls,
  traceDay,
  traceResponse,
} from "../../src/account/trace";
import { FakeBucket } from "../support/fake-bucket";

describe("account trace", () => {
  it("keeps ids, booleans and numbers at any depth and redacts other strings", () => {
    expect(
      traceCalls({
        methodCalls: [
          [
            "Email/get",
            {
              accountId: "a1",
              bodyProperties: ["value"],
              fetchAllBodyValues: true,
              ids: ["m1", "m2"],
              maxBodyValueBytes: 4096,
              nested: { blobId: "b1", deep: [{ id: "x" }], subject: "private" },
              nullable: null,
              properties: ["subject"],
            },
            "call-id",
          ],
          [
            "Email/query",
            { filter: { inMailbox: "7", text: "secret words" }, limit: 5 },
            "q",
          ],
          ["MadeUp/method", { enabled: false, password: "secret" }, "x"],
          "not-a-call",
        ],
      })
    ).toEqual([
      {
        args: {
          accountId: "a1",
          bodyProperties: ["[redacted]"],
          fetchAllBodyValues: true,
          ids: ["m1", "m2"],
          maxBodyValueBytes: 4096,
          nested: {
            blobId: "b1",
            deep: [{ id: "x" }],
            subject: "[redacted]",
          },
          nullable: null,
          properties: ["[redacted]"],
        },
        method: "Email/get",
      },
      {
        args: {
          filter: { inMailbox: "[redacted]", text: "[redacted]" },
          limit: 5,
        },
        method: "Email/query",
      },
      {
        args: { enabled: false, password: "[redacted]" },
        method: "unknown",
      },
      { method: "invalid" },
    ]);
    expect(traceCalls({ methodCalls: "private" })).toEqual([]);
    expect(traceCalls(null)).toEqual([]);
  });

  it("summarises responses by method, counts and error types", () => {
    expect(
      traceResponse({
        methodResponses: [
          ["Email/get", { list: [{}, {}], notFound: ["x"], state: "s" }, "a"],
          [
            "Email/set",
            { created: { k: {} }, destroyed: ["1"], notUpdated: { 2: {} } },
            "b",
          ],
          ["error", { description: "private", type: "invalidArguments" }, "c"],
        ],
        sessionState: "x",
      })
    ).toEqual([
      { list: 2, method: "Email/get", notFound: 1 },
      { created: 1, destroyed: 1, method: "Email/set", notUpdated: 1 },
      { method: "error", type: "invalidArguments" },
    ]);
    expect(
      traceResponse({ type: "urn:ietf:params:jmap:error:notRequest" })
    ).toEqual({
      type: "urn:ietf:params:jmap:error:notRequest",
    });
  });

  it("writes each capture as its own small object under the UTC day", async () => {
    const fake = new FakeBucket();
    const bucket = fake as unknown as R2Bucket;
    const now = Date.parse("2026-10-13T23:59:59Z");

    await appendTrace(
      bucket,
      "account-1",
      { calls: [{ method: "Core/echo" }] },
      now
    );
    await appendTrace(bucket, "account-1", { durationMs: 7 }, now);
    await appendTrace(bucket, "account-1", { next: true }, now + 1000);

    const keys = [...fake.objects.keys()].toSorted();
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(
      /^acct\/account-1\/trace\/2026-10-13\/\d{13}-[0-9a-f]{12}\.jsonl$/u
    );
    expect(keys[2]).toMatch(/^acct\/account-1\/trace\/2026-10-14\//u);
    const contents = keys.map((key) => fake.text(key));
    expect(contents).toContain('{"calls":[{"method":"Core/echo"}]}\n');
    expect(contents).toContain('{"durationMs":7}\n');
    expect(contents[2]).toBe('{"next":true}\n');
    expect(fake.objects.get(keys[0] ?? "")).toMatchObject({
      customMetadata: { accountId: "account-1", kind: "trace" },
      httpMetadata: { contentType: "application/x-ndjson" },
    });
  });

  it("streams one day's captures concatenated in key order across list pages", async () => {
    // Two keys a page, so the day spans three pages.
    const fake = new FakeBucket({ listPage: 2 });
    const bucket = fake as unknown as R2Bucket;
    const start = Date.parse("2026-10-13T10:00:00Z");
    await Promise.all(
      [4, 0, 3, 1, 2].map((offset) =>
        appendTrace(bucket, "account-1", { n: offset }, start + offset)
      )
    );
    await appendTrace(
      bucket,
      "account-1",
      { n: "next day" },
      start + 86_400_000
    );
    await appendTrace(bucket, "account-2", { n: "other" }, start);

    const text = await new Response(
      traceDay(bucket, "account-1", "2026-10-13")
    ).text();
    expect(text).toBe('{"n":0}\n{"n":1}\n{"n":2}\n{"n":3}\n{"n":4}\n');
    expect(
      await new Response(traceDay(bucket, "account-1", "2026-10-01")).text()
    ).toBe("");
  });
});

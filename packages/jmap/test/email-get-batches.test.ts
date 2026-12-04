// Email/get resource bounds (R1-09): duplicate ids, bounded concurrency, bounded decoding and the
// per-request body-value budget, within one batch and across batches.
import { setTimeout as sleep } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import {
  overBudget,
  RESPONSES_START,
  tupleSize,
  jsonSizer,
} from "../src/core/budget";
import { BODY_VALUES_BUDGET } from "../src/mail/email-get";
import { DEFAULT_EMAIL_PROPERTIES } from "../src/mail/email-render";
import { account, config, ok, request } from "./harness";
import type { Account, Call } from "./harness";

const RAW = [
  "From: Ann <ann@example.com>",
  "To: bob@example.com",
  "Subject: Café",
  "Message-ID: <message@example.com>",
  "X-Custom: one",
  "X-Custom: two",
  'Content-Type: multipart/alternative; boundary="body"',
  "",
  "--body",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hello, café.",
  "--body",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<p>Hello, café.</p>",
  "--body--",
].join("\r\n");

const text = (body: string, extra = "") =>
  `From: a@example.com\r\nSubject: s\r\nContent-Type: text/plain; charset=utf-8\r\n${extra}\r\n${body}`;

/** Counts reads and how many run at once, with a tick of latency so overlaps show. */
const instrument = (a: Account) => {
  const stats = {
    active: 0,
    maxActive: 0,
    opens: 0,
    rangeBytes: 0,
    ranges: 0,
    raws: 0,
  };
  const { blobs } = a.binding;
  if (!blobs) {
    throw new Error("missing test BlobAccess");
  }
  const { open, readRange, read } = blobs;
  const track = async <T>(run: () => Promise<T>): Promise<T> => {
    stats.active += 1;
    stats.maxActive = Math.max(stats.maxActive, stats.active);
    await sleep(1);
    try {
      return await run();
    } finally {
      stats.active -= 1;
    }
  };
  blobs.readRange = (hash, offset, length) => {
    stats.ranges += 1;
    stats.rangeBytes += length;
    return track(() => readRange(hash, offset, length));
  };
  blobs.read = (blobId) => {
    stats.raws += 1;
    return track(() => read(blobId));
  };
  if (open) {
    blobs.open = (blobId, range) => {
      stats.opens += 1;
      return track(() => open(blobId, range));
    };
  }
  return stats;
};

type Values = Record<string, { value: string; isTruncated: boolean }>;

const valuesOf = (list: unknown): Values[] =>
  (list as { bodyValues: Values }[]).map((email) => email.bodyValues);

describe("Email/get batches", () => {
  it.each([
    {},
    { properties: [] },
    { properties: ["id", "keywords", "mailboxIds", "preview"] },
    { properties: ["headers", "header:X-Custom:asText:all"] },
    { fetchAllBodyValues: true },
    { fetchTextBodyValues: true, maxBodyValueBytes: 5 },
    { fetchHTMLBodyValues: true, properties: ["bodyValues"] },
    {
      bodyProperties: ["partId", "headers", "header:Content-Type:asText"],
      fetchAllBodyValues: true,
      properties: [...DEFAULT_EMAIL_PROPERTIES, "headers", "bodyStructure"],
    },
  ])("matches individual results across batches for %j", async (options) => {
    const a = account();
    const ids: string[] = [];
    for (let i = 0; i < 105; i += 1) {
      // oxlint-disable-next-line no-await-in-loop
      ids.push(await a.deliverRaw(RAW.replace("Café", `Café ${i}`)));
    }
    const expected: unknown[] = [];
    for (const id of ids.toReversed()) {
      // oxlint-disable-next-line no-await-in-loop
      const single = await ok(a, "Email/get", { ...options, ids: [id] });
      expected.push(...(single.list as unknown[]));
    }
    const result = await ok(a, "Email/get", {
      ...options,
      ids: ids.toReversed(),
    });
    expect(result.list).toEqual(expected);
    expect(result.notFound).toEqual([]);
    a.db.close();
  });

  it("keeps order, aliases and missing raw ids across batch boundaries", async () => {
    const a = account();
    const ids = Array.from({ length: 105 }, () => a.deliver()).toReversed();
    const ordered = [
      ...ids.slice(0, 49),
      "#missing",
      "9999",
      "bad",
      ...ids.slice(49),
      "#same",
      ids[0],
      "9999",
      "#unknown",
    ];
    const result = await request(
      a,
      [["Email/get", { accountId: a.id, ids: ordered, properties: [] }, "get"]],
      { createdIds: { missing: "9999", same: ids[0] as string } }
    );
    expect(result.methodResponses[0]?.[1]).toMatchObject({
      list: ids.map((id) => ({ id })),
      notFound: ["#missing", "9999", "bad", "#unknown"],
    });
    const all = await ok(a, "Email/get", { ids: null, properties: [] });
    expect(all.list).toEqual(ids.toReversed().map((id) => ({ id })));
    a.db.close();
  });

  it.each([false, true])(
    "counts UTF-8 boundaries, other calls, missing ids and the envelope (Email first: %s)",
    async (emailFirst) => {
      const a = account();
      const ids = Array.from({ length: 105 }, () =>
        a.deliver({ headerBlock: 'X-Pad: é"\\\r\n' })
      );
      const calls: Call[] = [
        ["Core/echo", { earlier: "😀" }, 'é"\\'],
        [
          "Email/get",
          {
            accountId: a.id,
            ids: [...ids, "missing"],
            properties: ["headers"],
          },
          'get-é"\\',
        ],
      ];
      if (emailFirst) {
        calls.reverse();
      }
      const baseline = await request(a, calls);
      expect(baseline.methodResponses.map(([name]) => name)).toEqual(
        calls.map(([name]) => name)
      );
      const bytes = Buffer.byteLength(JSON.stringify(baseline.methodResponses));
      const exact = await request(a, calls, {
        config: config({ responseBudget: bytes }),
      });
      const short = await request(a, calls, {
        config: config({ responseBudget: bytes - 1 }),
      });
      expect(exact).toEqual(baseline);
      expect(short.methodResponses).toEqual([
        baseline.methodResponses[0],
        ["error", overBudget(), calls[1]?.[2]],
      ]);
      a.db.close();
    }
  );

  it.each([0, 4096])(
    "stops loading with %i bytes left in the Account budget",
    async (remaining) => {
      const a = account();
      const ids = Array.from({ length: 500 }, () =>
        a.deliver({ headerBlock: `X-Pad: ${"x".repeat(1024)}\r\n` })
      );
      const get: Call = [
        "Email/get",
        { accountId: a.id, ids, properties: ["headers"] },
        "get",
      ];
      const echo: Call = ["Core/echo", { text: "x".repeat(32 * 1024) }, "echo"];
      const spy = vi.spyOn(a.db, "exec");
      const result = await request(a, [echo, get], {
        config: config({
          responseBudget:
            RESPONSES_START + tupleSize(jsonSizer(), ...echo) + remaining,
        }),
      });
      expect(result.methodResponses[1]).toEqual(["error", overBudget(), "get"]);
      const loads = spy.mock.calls.filter(([sql]) =>
        sql.includes("JOIN emails e ON e.id = j.value")
      );
      expect(loads).toHaveLength(remaining === 0 ? 0 : 1);
      if (remaining > 0) {
        expect(JSON.parse(String(loads[0]?.[1]))).toHaveLength(50);
      }
      a.db.close();
    }
  );

  it.each([
    [["mailboxIds"]],
    [["keywords"]],
    [["keywords", "mailboxIds"]],
    [[]],
  ])(
    "answers notFound for an Email delivered between batches, with %j",
    async (properties: string[]) => {
      const a = account();
      const ids = Array.from({ length: 50 }, () =>
        a.deliver({}, undefined, ["$seen"])
      );
      const next = String(Number(ids.at(-1)) + 1);
      const { exec } = a.db;
      let made: string | undefined;
      let delivering = false;
      a.db.exec = <T>(...args: Parameters<typeof exec>): T[] => {
        const rows = exec<T>(...args);
        // The first batch's rows are read: a delivery runs before the second's. The delivery's own
        // reads join emails too, and pass.
        if (
          made === undefined &&
          !delivering &&
          args[0].includes("JOIN emails e")
        ) {
          delivering = true;
          made = a.deliver({}, undefined, ["$seen"]);
        }
        return rows;
      };
      const result = await ok(a, "Email/get", {
        ids: [...ids, next],
        properties,
      });
      expect(made).toBe(next);
      const list = result.list as Record<string, unknown>[];
      if (properties.length === 0) {
        // Without lists to miss, the Email is returned as it is now.
        expect(list.map((email) => email.id)).toEqual([...ids, next]);
        expect(result.notFound).toEqual([]);
      } else {
        expect(list.map((email) => email.id)).toEqual(ids);
        expect(result.notFound).toEqual([next]);
      }
      a.db.close();
    }
  );

  it("shares the 4 MiB body budget across batches and keeps eight renders in flight", async () => {
    const a = account();
    const ids = Array.from({ length: 48 }, () => a.deliver());
    const body = "é".repeat(768 * 1024);
    for (let i = 0; i < 5; i += 1) {
      ids.push(
        // oxlint-disable-next-line no-await-in-loop
        await a.deliverRaw(
          `X-Email: ${i}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`
        )
      );
    }
    let active = 0;
    let peak = 0;
    const read = a.blobs.readRange;
    a.blobs.readRange = async (...args) => {
      active += 1;
      peak = Math.max(peak, active);
      try {
        return await read(...args);
      } finally {
        active -= 1;
      }
    };
    const result = await ok(a, "Email/get", {
      fetchAllBodyValues: true,
      ids,
      properties: ["bodyValues"],
    });
    const values = (
      result.list as {
        bodyValues: Record<string, { value: string; isTruncated: boolean }>;
      }[]
    )
      .slice(48)
      .map((email) => email.bodyValues["1"]);
    expect(
      values.map((value) => Buffer.byteLength(value?.value ?? ""))
    ).toEqual([
      1.5 * 1024 * 1024,
      1.5 * 1024 * 1024,
      BODY_VALUES_BUDGET - 3 * 1024 * 1024,
      0,
      0,
    ]);
    expect(values.map((value) => value?.isTruncated)).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
    expect(peak).toBe(8);
    expect(active).toBe(0);
    a.db.close();
  });
});

describe("Email/get bounds", () => {
  it("returns an id given many times once and reads it once", async () => {
    const a = account();
    const id = await a.deliverRaw(text("hello"));
    const stats = instrument(a);
    const result = await ok(a, "Email/get", {
      fetchTextBodyValues: true,
      ids: Array.from({ length: 500 }, () => id),
      properties: ["bodyValues"],
    });
    expect((result.list as unknown[]).length).toBe(1);
    expect(result.notFound).toEqual([]);
    expect(stats.ranges).toBe(1);
  });

  it("reads part headers one message at a time", async () => {
    const a = account();
    const ids: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      // oxlint-disable-next-line no-await-in-loop
      ids.push(await a.deliverRaw(text(`body ${i}`)));
    }
    const headers = instrument(a);
    await ok(a, "Email/get", {
      bodyProperties: ["partId", "headers"],
      ids,
      properties: ["textBody"],
    });
    expect(headers.opens).toBe(10);
    expect(headers.raws).toBe(0);
    expect(headers.maxActive).toBe(1);
  });

  it("reads only the prefix a truncated body value needs", async () => {
    const a = account();
    const plain = await a.deliverRaw(text("é".repeat(512 * 1024)));
    const base64 = await a.deliverRaw(
      text(
        Buffer.from("é".repeat(512 * 1024))
          .toString("base64")
          .replaceAll(/.{76}/gu, "$&\r\n"),
        "Content-Transfer-Encoding: base64\r\n"
      )
    );
    const stats = instrument(a);
    const result = await ok(a, "Email/get", {
      fetchTextBodyValues: true,
      ids: [plain, base64],
      maxBodyValueBytes: 5,
      properties: ["bodyValues"],
    });
    expect(valuesOf(result.list).map((v) => Object.values(v)[0])).toEqual([
      { isEncodingProblem: false, isTruncated: true, value: "éé" },
      { isEncodingProblem: false, isTruncated: true, value: "éé" },
    ]);
    expect(stats.rangeBytes).toBeLessThan(100);
  });

  it("keeps reading a body whose encoding spends more than the first read allows", async () => {
    const a = account();
    // One base64 character per line, and runs of quoted-printable soft breaks.
    const short = await a.deliverRaw(
      text(
        Buffer.from("a".repeat(1000)).toString("base64").split("").join("\r\n"),
        "Content-Transfer-Encoding: base64\r\n"
      )
    );
    const soft = await a.deliverRaw(
      text(
        `${"=\r\n".repeat(200)}${"hello world".repeat(100)}`,
        "Content-Transfer-Encoding: quoted-printable\r\n"
      )
    );
    const late = await a.deliverRaw(
      text(
        `${"=\r\n".repeat(1000)}hello`,
        "Content-Transfer-Encoding: quoted-printable\r\n"
      )
    );
    const stats = instrument(a);
    const result = await ok(a, "Email/get", {
      fetchTextBodyValues: true,
      ids: [short, soft],
      maxBodyValueBytes: 100,
      properties: ["bodyValues"],
    });
    expect(valuesOf(result.list).map((v) => Object.values(v)[0])).toEqual([
      { isEncodingProblem: false, isTruncated: true, value: "a".repeat(100) },
      {
        isEncodingProblem: false,
        isTruncated: true,
        value: "hello world".repeat(10).slice(0, 100),
      },
    ]);
    // Reads stop once the value is in hand: the first base64 body is 4,000 bytes encoded.
    expect(stats.rangeBytes).toBeLessThan(4000);
    const whole = await ok(a, "Email/get", {
      fetchTextBodyValues: true,
      ids: [late],
      maxBodyValueBytes: 10,
      properties: ["bodyValues"],
    });
    expect(valuesOf(whole.list).map((v) => Object.values(v)[0])).toEqual([
      { isEncodingProblem: false, isTruncated: false, value: "hello" },
    ]);
  });

  it("returns at most the request's body-value budget, in list order", async () => {
    const a = account();
    const size = 1.5 * 1024 * 1024;
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      // oxlint-disable-next-line no-await-in-loop
      ids.push(await a.deliverRaw(text(String(i).repeat(size))));
    }
    const result = await ok(a, "Email/get", {
      fetchTextBodyValues: true,
      ids,
      properties: ["bodyValues"],
    });
    const values = valuesOf(result.list).map((v) => Object.values(v)[0]);
    expect(values.map((v) => v?.value.length)).toEqual([
      size,
      size,
      BODY_VALUES_BUDGET - 2 * size,
      0,
    ]);
    expect(values.map((v) => v?.isTruncated)).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });
});

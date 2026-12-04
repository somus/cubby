import type { DeliveryRecord } from "@cubby/model";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { migrate } from "@cubby/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildZip, mimeBase64 } from "../../../spam/test/zip";
import { dqsConfig, dqsLookup, zoneAnswer } from "../../src/account/dqs";
import type { DqsFetch } from "../../src/account/dqs";
import { migrateAccount } from "../../src/account/persistence";
import { spamInputs } from "../../src/account/spam-inputs";

const NOW = Date.parse("2026-10-13T12:00:00Z");
const CONFIG = { key: "testkey", resolver: "https://doh.example/dns-query" };

let opened: NodeDb[] = [];

const setup = (): NodeDb => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  return db;
};

afterEach(() => {
  for (const db of opened) {
    db.close();
  }
  opened = [];
});

/** The queried name from a DoH GET URL. */
const queriedName = (url: string): string => {
  const encoded = new URL(url).searchParams.get("dns") ?? "";
  const binary = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = Uint8Array.from(binary, (char) => char.codePointAt(0) ?? 0);
  const labels: string[] = [];
  let at = 12;
  while ((bytes[at] ?? 0) > 0) {
    const length = bytes[at] ?? 0;
    labels.push(
      String.fromCodePoint(...bytes.subarray(at + 1, at + 1 + length))
    );
    at += length + 1;
  }
  return labels.join(".");
};

const NAME = "bad.example.testkey.dbl.dq.spamhaus.net";

/**
 * A DNS response to the A query for `name`: NXDOMAIN, or NOERROR with the given A records
 * (compressed owner names).
 */
const dnsResponse = (
  answer: "nxdomain" | readonly (readonly number[])[],
  name = NAME
): Uint8Array => {
  const records = answer === "nxdomain" ? [] : answer;
  const rcode = answer === "nxdomain" ? 3 : 0;
  const question = [
    ...name
      .split(".")
      .flatMap((label) => [
        label.length,
        ...[...label].map((char) => char.codePointAt(0) ?? 0),
      ]),
    0,
    0,
    1,
    0,
    1,
  ];
  return Uint8Array.from([
    0,
    0,
    0x81,
    0x80 + rcode,
    0,
    1,
    0,
    records.length,
    0,
    0,
    0,
    0,
    ...question,
    ...records.flatMap((address) => [
      0xc0,
      12,
      0,
      1,
      0,
      1,
      0,
      0,
      0,
      60,
      0,
      4,
      ...address,
    ]),
  ]);
};

/** A resolver answering per queried name; the calls are recorded. */
const resolver = (
  answer: (name: string) => "nxdomain" | readonly (readonly number[])[] | "hang"
) => {
  const calls: string[] = [];
  const fetcher: DqsFetch = (url, init) => {
    const name = queriedName(url);
    calls.push(name);
    expect(new Headers(init.headers).get("accept")).toBe(
      "application/dns-message"
    );
    const result = answer(name);
    if (result === "hang") {
      // oxlint-disable-next-line promise/avoid-new -- a resolver that answers only by being aborted
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(new Error("aborted"))
        );
      });
    }
    return Promise.resolve(new Response(dnsResponse(result, name)));
  };
  return { calls, fetcher };
};

describe("dqsConfig", () => {
  it("is off unless a key and a resolver are configured", () => {
    expect(dqsConfig(undefined, {})).toBeNull();
    expect(dqsConfig("key1", {})).toBeNull();
    expect(dqsConfig(undefined, { dqsResolver: "doh.example" })).toBeNull();
    expect(dqsConfig("", { dqsResolver: "doh.example" })).toBeNull();
    expect(dqsConfig("bad key!", { dqsResolver: "doh.example" })).toBeNull();
  });

  it("takes the key from the DQS_KEY secret and the resolver from settings", () => {
    expect(dqsConfig("secretkey", { dqsResolver: "doh.example" })).toEqual({
      key: "secretkey",
      resolver: "https://doh.example/dns-query",
    });
    expect(
      dqsConfig("secretkey", {
        dqsResolver: "https://dns.example/resolve?ct=1",
      })
    ).toEqual({
      key: "secretkey",
      resolver: "https://dns.example/resolve?ct=1",
    });
  });

  it("accepts only an https resolver without credentials", () => {
    for (const dqsResolver of [
      "http://doh.example/dns-query",
      "https://user:pass@doh.example/dns-query",
      "not a resolver",
    ]) {
      expect(dqsConfig("key1", { dqsResolver })).toBeNull();
    }
  });
});

describe("zoneAnswer", () => {
  it("reads DBL and ZRD codes, NXDOMAIN and the error range", () => {
    expect(zoneAnswer(dnsResponse("nxdomain"), NAME)).toBe("clean");
    expect(zoneAnswer(dnsResponse([]), NAME)).toBe("clean");
    expect(zoneAnswer(dnsResponse([[127, 0, 1, 2]]), NAME)).toBe("listed");
    expect(zoneAnswer(dnsResponse([[127, 0, 2, 5]]), NAME)).toBe("listed");
    expect(zoneAnswer(dnsResponse([[127, 255, 255, 252]]), NAME)).toBe(
      "unknown"
    );
    expect(zoneAnswer(dnsResponse([[10, 0, 0, 1]]), NAME)).toBe("unknown");
    // Names compare case-insensitively.
    expect(zoneAnswer(dnsResponse("nxdomain"), NAME.toUpperCase())).toBe(
      "clean"
    );
  });

  it("treats malformed and truncated messages as unknown", () => {
    const listed = dnsResponse([[127, 0, 1, 2]]);
    expect(zoneAnswer(new Uint8Array(5), NAME)).toBe("unknown");
    expect(zoneAnswer(listed.subarray(0, -2), NAME)).toBe("unknown");
    const servfail = dnsResponse([]);
    servfail[3] = 0x82;
    expect(zoneAnswer(servfail, NAME)).toBe("unknown");
  });

  it("accepts a definite negative only from a complete response to the query asked", () => {
    const changed = (
      edit: (bytes: Uint8Array) => void,
      answer: "nxdomain" | readonly (readonly number[])[] = "nxdomain"
    ): Uint8Array => {
      const bytes = dnsResponse(answer);
      edit(bytes);
      return bytes;
    };
    const cases: [string, Uint8Array][] = [
      // The question's type and class are missing.
      [
        "incomplete question",
        Uint8Array.from([0, 0, 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
      ],
      [
        "NXDOMAIN cut inside the question",
        dnsResponse("nxdomain").subarray(0, 20),
      ],
      [
        "truncated (TC)",
        changed((bytes) => {
          bytes[2] = 0x83;
        }),
      ],
      [
        "truncated clean answer",
        changed((bytes) => {
          bytes[2] = 0x83;
        }, []),
      ],
      [
        "a query, not a response",
        changed((bytes) => {
          bytes[2] = 0x01;
        }),
      ],
      [
        "another opcode",
        changed((bytes) => {
          bytes[2] = 0x89;
        }),
      ],
      [
        "another id",
        changed((bytes) => {
          bytes[1] = 7;
        }),
      ],
      [
        "no question",
        changed((bytes) => {
          bytes[5] = 0;
        }),
      ],
      [
        "two questions",
        changed((bytes) => {
          bytes[5] = 2;
        }),
      ],
      [
        "another type",
        changed((bytes) => {
          bytes[bytes.length - 3] = 28;
        }),
      ],
      [
        "another class",
        changed((bytes) => {
          bytes[bytes.length - 1] = 3;
        }),
      ],
      [
        "another name",
        dnsResponse("nxdomain", "good.example.testkey.dbl.dq.spamhaus.net"),
      ],
    ];
    for (const [label, bytes] of cases) {
      expect(zoneAnswer(bytes, NAME), label).toBe("unknown");
    }
  });
});

describe("dqsLookup", () => {
  it("is null when DQS is off", () => {
    expect(
      dqsLookup(setup(), null, () => Promise.reject(new Error("no")))
    ).toBeNull();
  });

  it("queries both zones and reports a listed domain", async () => {
    const { calls, fetcher } = resolver((name) =>
      name === "bad.example.testkey.zrd.dq.spamhaus.net"
        ? [[127, 0, 2, 4]]
        : "nxdomain"
    );
    const lookup = dqsLookup(setup(), CONFIG, fetcher, () => NOW);
    expect(await lookup?.(["bad.example", "good.example"])).toEqual([
      { domain: "bad.example", result: "listed" },
      { domain: "good.example", result: "clean" },
    ]);
    expect(calls.toSorted()).toEqual([
      "bad.example.testkey.dbl.dq.spamhaus.net",
      "bad.example.testkey.zrd.dq.spamhaus.net",
      "good.example.testkey.dbl.dq.spamhaus.net",
      "good.example.testkey.zrd.dq.spamhaus.net",
    ]);
  });

  it("answers from the cache for an hour, then asks again", async () => {
    const db = setup();
    let now = NOW;
    const { calls, fetcher } = resolver((name) =>
      name.startsWith("bad.") ? [[127, 0, 1, 2]] : "nxdomain"
    );
    const lookup = dqsLookup(db, CONFIG, fetcher, () => now);
    await lookup?.(["bad.example", "good.example"]);
    expect(calls).toHaveLength(4);
    now += 59 * 60_000;
    expect(await lookup?.(["good.example", "bad.example"])).toEqual([
      { domain: "good.example", result: "clean" },
      { domain: "bad.example", result: "listed" },
    ]);
    expect(calls).toHaveLength(4);
    now += 2 * 60_000;
    await lookup?.(["bad.example"]);
    expect(calls).toHaveLength(6);
    // Expired rows are pruned when fresh answers are written.
    expect(
      db.exec<{ domain: string }>("SELECT domain FROM do_dqs_cache")
    ).toEqual([{ domain: "bad.example" }]);
  });

  it("gives up after the shared budget, answers unknown and caches nothing", async () => {
    const db = setup();
    const { fetcher } = resolver((name) =>
      name.startsWith("slow.") ? "hang" : "nxdomain"
    );
    const lookup = dqsLookup(db, CONFIG, fetcher, () => NOW, 30);
    vi.useFakeTimers();
    try {
      let settled = false;
      const pending = lookup?.(["slow.example", "fast.example"]).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(29);
      expect(settled).toBe(false);
      // The 30 ms budget, not the hanging resolver, ends the lookup.
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(await pending).toEqual([
        { domain: "slow.example", result: "unknown" },
        { domain: "fast.example", result: "clean" },
      ]);
    } finally {
      vi.useRealTimers();
    }
    expect(
      db.exec<{ domain: string }>("SELECT domain FROM do_dqs_cache")
    ).toEqual([{ domain: "fast.example" }]);
  });

  it("answers unknown for a truncated or malformed response and caches nothing", async () => {
    const db = setup();
    let fetches = 0;
    const malformed = Uint8Array.from([
      0, 0, 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const lookup = dqsLookup(
      db,
      CONFIG,
      (url) => {
        fetches += 1;
        const truncated = dnsResponse("nxdomain", queriedName(url));
        truncated[2] = 0x83;
        return Promise.resolve(
          new Response(url.includes("dbl") ? malformed : truncated)
        );
      },
      () => NOW
    );
    expect(await lookup?.(["bad.example"])).toEqual([
      { domain: "bad.example", result: "unknown" },
    ]);
    expect(await lookup?.(["bad.example"])).toEqual([
      { domain: "bad.example", result: "unknown" },
    ]);
    expect(fetches).toBe(4);
    expect(db.exec("SELECT domain FROM do_dqs_cache")).toEqual([]);
  });

  it("cancels an oversized response without reading it whole", async () => {
    const db = setup();
    let pulled = 0;
    let cancelled = 0;
    const lookup = dqsLookup(
      db,
      CONFIG,
      () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              cancel: () => {
                cancelled += 1;
              },
              pull: (controller) => {
                pulled += 10_000;
                controller.enqueue(new Uint8Array(10_000));
                if (pulled >= 2_000_000) {
                  controller.close();
                }
              },
            })
          )
        ),
      () => NOW
    );
    expect(await lookup?.(["large.example"])).toEqual([
      { domain: "large.example", result: "unknown" },
    ]);
    // Two zones, each stopped just past 65,535 bytes.
    expect(pulled).toBeLessThanOrEqual(2 * 80_000);
    expect(cancelled).toBe(2);
    expect(db.exec("SELECT domain FROM do_dqs_cache")).toEqual([]);
  });

  it("refuses a response whose declared length is over the limit before reading it", async () => {
    let pulled = 0;
    const lookup = dqsLookup(
      setup(),
      CONFIG,
      () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              pull: (controller) => {
                pulled += 1;
                controller.enqueue(new Uint8Array(10));
              },
            }),
            { headers: { "content-length": "70000" } }
          )
        ),
      () => NOW
    );
    expect(await lookup?.(["large.example"])).toEqual([
      { domain: "large.example", result: "unknown" },
    ]);
    expect(pulled).toBeLessThanOrEqual(2);
  });

  it("never throws for resolver failures", async () => {
    const lookup = dqsLookup(
      setup(),
      CONFIG,
      (url) =>
        url.includes("dbl")
          ? Promise.reject(new TypeError("network down"))
          : Promise.resolve(new Response("busy", { status: 503 })),
      () => NOW
    );
    expect(await lookup?.(["a.example"])).toEqual([
      { domain: "a.example", result: "unknown" },
    ]);
  });
});

const record = (overrides: Partial<DeliveryRecord> = {}): DeliveryRecord =>
  ({
    attachmentNames: [],
    attachmentParts: [],
    bodyStructure: {
      charset: "utf-8",
      cid: null,
      disposition: null,
      encoding: "7bit",
      language: null,
      length: 5,
      location: null,
      name: null,
      offset: 0,
      partId: "1",
      size: 5,
      subParts: null,
      type: "text/plain",
    },
    envelopeFrom: "x@mail.sender.com",
    from: [{ email: "x@mail.sender.com", name: null }],
    ftsText: "see https://www.shop.net/offer",
    links: [],
    ...overrides,
  }) as DeliveryRecord;

const readNothing = () => Promise.resolve(null);

describe("spamInputs", () => {
  it("looks up the sender and link domains inbound, only links outbound", async () => {
    const asked: string[][] = [];
    const lookup = (domains: readonly string[]) => {
      asked.push([...domains]);
      return Promise.resolve(
        domains.map((domain) => ({ domain, result: "clean" as const }))
      );
    };
    expect(
      await spamInputs(record(), "inbound", readNothing, lookup, "request")
    ).toEqual({
      dqs: [
        { domain: "sender.com", result: "clean" },
        { domain: "shop.net", result: "clean" },
      ],
    });
    await spamInputs(record(), "outbound", readNothing, lookup, "request");
    expect(asked).toEqual([["sender.com", "shop.net"], ["shop.net"]]);
  });

  it("reads nothing and looks nothing up when DQS is off and there is no archive", async () => {
    let reads = 0;
    expect(
      await spamInputs(
        record(),
        "inbound",
        () => {
          reads += 1;
          return Promise.resolve(null);
        },
        null,
        "request"
      )
    ).toEqual({});
    expect(reads).toBe(0);
  });

  it("lists a ZIP attachment from the stored message's range, and a failed read lists nothing", async () => {
    const stored = new TextEncoder().encode(
      `${"x".repeat(40)}${mimeBase64(buildZip(["a.txt", "b.vbs"]))}\r\n`
    );
    const message = record({
      attachmentParts: ["2"],
      bodyStructure: {
        charset: null,
        cid: null,
        disposition: null,
        encoding: "7bit",
        language: null,
        length: stored.length,
        location: null,
        name: null,
        offset: 0,
        partId: null,
        size: stored.length,
        subParts: [
          {
            charset: null,
            cid: null,
            disposition: "attachment",
            encoding: "base64",
            language: null,
            length: stored.length - 40,
            location: null,
            name: "files.zip",
            offset: 40,
            partId: "2",
            size: 200,
            subParts: null,
            type: "application/zip",
          },
        ],
        type: "multipart/mixed",
      },
    });
    expect(
      await spamInputs(
        message,
        "inbound",
        (offset, length) =>
          Promise.resolve(stored.slice(offset, offset + length)),
        null,
        "request"
      )
    ).toEqual({ archiveEntries: ["a.txt", "b.vbs"] });
    expect(
      await spamInputs(
        message,
        "inbound",
        () => Promise.reject(new Error("R2 unavailable")),
        null,
        "request"
      )
    ).toEqual({});
  });
});

import { Result } from "@cubby/result";
import { describe, expect, it } from "vitest";

import { evaluatePointer, resolveReferences } from "../src/core/refs";
import {
  DEFAULT_LIMITS,
  handleRequest,
  jsonSizer,
  RESPONSE_BUDGET,
  RESPONSES_START,
  runRequest,
  tupleSize,
} from "../src/index";
import type { MethodDefinition, MethodResult } from "../src/index";
import { account, config, request, USING } from "./harness";

const scope = (a = account()) => ({
  account: (id: string) => (id === a.id ? a.binding : null),
  sessionState: "s1",
});

/** A config whose onMethod observer throws as a call starts or as it ends. */
const throwing = (where: "start" | "end") =>
  config({
    onMethod: () => {
      if (where === "start") {
        throw new Error("meter down");
      }
      return () => {
        throw new Error("meter down");
      };
    },
  });

describe("request envelope", () => {
  it("rejects a body that is not JSON", async () => {
    const result = await handleRequest("{", scope(), config());
    expect(result.isErr() && result.error.type).toBe(
      "urn:ietf:params:jmap:error:notJSON"
    );
  });

  it("rejects JSON that is not a Request", async () => {
    const result = await handleRequest(
      JSON.stringify({ methodCalls: [["x", {}]] }),
      scope(),
      config()
    );
    expect(result.isErr() && result.error.type).toBe(
      "urn:ietf:params:jmap:error:notRequest"
    );
  });

  it("rejects an unknown capability", async () => {
    const result = await handleRequest(
      JSON.stringify({ methodCalls: [], using: ["urn:example:nope"] }),
      scope(),
      config()
    );
    expect(result.isErr() && result.error.type).toBe(
      "urn:ietf:params:jmap:error:unknownCapability"
    );
  });

  it("limits calls per request", async () => {
    const calls = Array.from({ length: 17 }, (_, i) => [
      "Core/echo",
      {},
      `c${i}`,
    ]);
    const result = await handleRequest(
      JSON.stringify({ methodCalls: calls, using: USING }),
      scope(),
      config()
    );
    expect(result.isErr() && result.error).toMatchObject({
      limit: "maxCallsInRequest",
      status: 400,
      type: "urn:ietf:params:jmap:error:limit",
    });
  });

  it("echoes Core/echo and carries sessionState", async () => {
    const response = await request(account(), [
      ["Core/echo", { hello: [1, 2] }, "e"],
    ]);
    expect(response).toEqual({
      methodResponses: [["Core/echo", { hello: [1, 2] }, "e"]],
      sessionState: "session-1",
    });
  });

  it("answers unknownMethod for unknown names and for capabilities not in using", async () => {
    const a = account();
    const response = await request(
      a,
      [
        ["Nope/get", {}, "1"],
        ["Mailbox/get", { accountId: a.id }, "2"],
      ],
      { using: ["urn:ietf:params:jmap:core"] }
    );
    expect(response.methodResponses.map(([n, args]) => [n, args.type])).toEqual(
      [
        ["error", "unknownMethod"],
        ["error", "unknownMethod"],
      ]
    );
  });

  it("answers accountNotFound and accountNotSupportedByMethod", async () => {
    const a = account();
    a.binding.capabilities = new Set(["urn:ietf:params:jmap:core"]);
    const response = await request(a, [
      ["Mailbox/get", { accountId: "other" }, "1"],
      ["Mailbox/get", { accountId: a.id }, "2"],
      ["Mailbox/get", {}, "3"],
    ]);
    expect(response.methodResponses.map(([, args]) => args.type)).toEqual([
      "accountNotFound",
      "accountNotSupportedByMethod",
      "invalidArguments",
    ]);
  });

  it("turns a thrown fault into serverFail and keeps going", async () => {
    const faults: unknown[] = [];
    const a = account();
    const methods = new Map([
      ...config().methods,
      [
        "Core/boom",
        {
          capability: "urn:ietf:params:jmap:core",
          handler: () => {
            throw new Error("disk on fire");
          },
          kind: "plain" as const,
          needs: { all: [] },
        },
      ],
    ]);
    const response = await request(
      a,
      [
        ["Core/boom", {}, "1"],
        ["Core/echo", { x: 1 }, "2"],
      ],
      {
        config: config({
          methods,
          onFault: (e): undefined => {
            faults.push(e);
          },
        }),
      }
    );
    expect(response.methodResponses).toEqual([
      ["error", { description: "internal error", type: "serverFail" }, "1"],
      ["Core/echo", { x: 1 }, "2"],
    ]);
    expect(faults).toHaveLength(1);

    // The host may answer a fault it recognizes with a method error of its own.
    const mapped = await request(a, [["Core/boom", {}, "1"]], {
      config: config({
        methods,
        onFault: () => ({ description: "store full", type: "overQuota" }),
      }),
    });
    expect(mapped.methodResponses).toEqual([
      ["error", { description: "store full", type: "overQuota" }, "1"],
    ]);
  });

  it("tells the host when each method call that runs starts and finishes", async () => {
    const a = account();
    const events: string[] = [];
    const methods = new Map([
      ...config().methods,
      [
        "Core/boom",
        {
          capability: "urn:ietf:params:jmap:core",
          handler: () => {
            throw new Error("disk on fire");
          },
          kind: "plain" as const,
          needs: { all: [] },
        },
      ],
    ]);
    await request(
      a,
      [
        ["Core/echo", {}, "1"],
        ["Nope/get", {}, "2"],
        ["Core/boom", {}, "3"],
        [
          "Core/echo",
          { "#x": { name: "Nope", path: "/x", resultOf: "9" } },
          "4",
        ],
      ],
      {
        config: config({
          methods,
          onMethod: (name) => {
            events.push(`start ${name}`);
            return () => events.push(`end ${name}`);
          },
        }),
      }
    );
    // The unknown method and the call with a broken reference never run.
    expect(events).toEqual([
      "start Core/echo",
      "end Core/echo",
      "start Core/boom",
      "end Core/boom",
    ]);
  });

  it("answers as usual when the host's observer throws", async () => {
    const a = account();
    for (const where of ["start", "end"] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const response = await request(a, [["Core/echo", { x: 1 }, "1"]], {
        config: throwing(where),
      });
      expect(response.methodResponses).toEqual([["Core/echo", { x: 1 }, "1"]]);
    }
  });

  it("returns createdIds only when the request sent them", async () => {
    const a = account();
    const withIds = await request(
      a,
      [
        [
          "Mailbox/set",
          { accountId: a.id, create: { k: { name: "New" } } },
          "1",
        ],
      ],
      { createdIds: { old: "9" } }
    );
    expect(withIds.createdIds).toEqual({ k: expect.any(String), old: "9" });
    const without = await request(a, [["Core/echo", {}, "1"]]);
    expect(without.createdIds).toBeUndefined();
  });

  it("runs an already parsed Request", async () => {
    const result = await runRequest(
      { methodCalls: [["Core/echo", {}, "x"]], using: USING },
      scope(),
      config()
    );
    expect(result.isOk() && result.value.methodResponses).toEqual([
      ["Core/echo", {}, "x"],
    ]);
  });
});

describe("result references", () => {
  it("resolves a path into an earlier response, with * flattening", async () => {
    const a = account();
    const inbox = a.role("inbox");
    a.deliver({}, [inbox]);
    a.deliver({}, [inbox]);
    const response = await request(a, [
      ["Email/query", { accountId: a.id, filter: { inMailbox: inbox } }, "q"],
      [
        "Email/get",
        {
          "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
          accountId: a.id,
          properties: ["threadId"],
        },
        "g",
      ],
      [
        "Thread/get",
        {
          "#ids": {
            name: "Email/get",
            path: "/list/*/threadId",
            resultOf: "g",
          },
          accountId: a.id,
        },
        "t",
      ],
    ]);
    const [, get, threads] = response.methodResponses;
    expect(((get?.[1].list ?? []) as unknown[]).length).toBe(2);
    expect(((threads?.[1].list ?? []) as unknown[]).length).toBe(2);
  });

  it("rejects references to missing calls, wrong names and bad paths", async () => {
    const a = account();
    const response = await request(a, [
      ["Core/echo", { list: [1] }, "e"],
      [
        "Core/echo",
        { "#x": { name: "Core/echo", path: "/list", resultOf: "nope" } },
        "1",
      ],
      [
        "Core/echo",
        { "#x": { name: "Email/get", path: "/list", resultOf: "e" } },
        "2",
      ],
      [
        "Core/echo",
        { "#x": { name: "Core/echo", path: "/missing", resultOf: "e" } },
        "3",
      ],
      [
        "Core/echo",
        { "#x": { name: "Core/echo", path: "/list", resultOf: "e" }, x: 1 },
        "4",
      ],
      [
        "Core/echo",
        { "#x": { name: "Core/echo", path: "/list/0", resultOf: "e" } },
        "5",
      ],
    ]);
    expect(
      response.methodResponses
        .slice(1)
        .map(([n, args]) => (n === "error" ? args.type : args))
    ).toEqual([
      "invalidResultReference",
      "invalidResultReference",
      "invalidResultReference",
      "invalidArguments",
      { x: 1 },
    ]);
  });

  it("evaluates JSON pointers with escapes and wildcards", () => {
    const doc = { "a/b": { "c~d": 1 }, list: [{ ids: [1, 2] }, { ids: [3] }] };
    expect(evaluatePointer(doc, "/a~1b/c~0d").unwrap()).toBe(1);
    expect(evaluatePointer(doc, "/list/*/ids").unwrap()).toEqual([1, 2, 3]);
    expect(evaluatePointer(doc, "").unwrap()).toBe(doc);
    expect(evaluatePointer(doc, "/list/2").isErr()).toBe(true);
    expect(evaluatePointer(doc, "/list/x").isErr()).toBe(true);
    expect(evaluatePointer(doc, "list").isErr()).toBe(true);
  });

  it("keeps an argument named __proto__ as an own key, plain or resolved", () => {
    const prior = [{ args: { list: [1] }, callId: "e", name: "Core/echo" }];
    const reference = '{"name": "Core/echo", "path": "/list", "resultOf": "e"}';
    const plain = resolveReferences(
      JSON.parse('{"__proto__": {"polluted": true}}'),
      prior
    ).unwrap();
    expect(Object.getPrototypeOf(plain)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(plain, "__proto__")?.value).toEqual({
      polluted: true,
    });
    const resolved = resolveReferences(
      JSON.parse(`{"#__proto__": ${reference}}`),
      prior
    ).unwrap();
    expect(Object.getPrototypeOf(resolved)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(resolved, "__proto__")?.value
    ).toEqual([1]);
  });
});

describe("object limits", () => {
  it("refuses more than maxObjectsInGet ids and maxObjectsInSet objects", async () => {
    const a = account();
    const ids = Array.from(
      { length: DEFAULT_LIMITS.maxObjectsInGet + 1 },
      (_, i) => String(i + 1)
    );
    const response = await request(a, [
      ["Email/get", { accountId: a.id, ids }, "1"],
      ["Mailbox/get", { accountId: a.id, ids }, "2"],
      ["Email/set", { accountId: a.id, destroy: ids }, "3"],
      ["Mailbox/set", { accountId: a.id, destroy: ids }, "4"],
    ]);
    expect(response.methodResponses.map(([, args]) => args.type)).toEqual([
      "requestTooLarge",
      "requestTooLarge",
      "requestTooLarge",
      "requestTooLarge",
    ]);
  });
});

/** A plain method answering with a result the size of the whole response budget. */
const bigMethod = () => ({
  capability: "urn:ietf:params:jmap:core",
  handler: (): MethodResult => Result.ok({ text: "x".repeat(RESPONSE_BUDGET) }),
  kind: "plain" as const,
  needs: { all: [] },
});

/** The responses to an empty echo and a read-only call answering `length` characters of text. */
const answerWithText = async (length: number) => {
  const methods = new Map([
    ...config().methods,
    [
      "Big/get",
      {
        capability: "urn:ietf:params:jmap:core",
        handler: () => Result.ok({ text: "x".repeat(length) }) as MethodResult,
        kind: "plain" as const,
        needs: { all: [] },
      },
    ],
  ]);
  const response = await request(
    account(),
    [
      ["Core/echo", {}, "first"],
      ["Big/get", {}, "second"],
    ],
    { config: config({ methods }) }
  );
  return response.methodResponses;
};

describe("response budget", () => {
  it("measures serialized JSON in UTF-8 bytes as JSON.stringify writes it", () => {
    const shared = { list: [1, 2.5, -3e-7, null, true, false] };
    const value = {
      a: shared,
      b: [shared, shared],
      escapes: 'q"\\ \n\t\u0001 \u007F é ߿ 漢 😀 \uD800 \uDC00',
      skipped: undefined,
      鍵: "ü",
    };
    expect(jsonSizer()(value)).toBe(
      new TextEncoder().encode(JSON.stringify(value)).length
    );
  });

  it("bounds the fan-out of non-ASCII text by its UTF-8 size", async () => {
    const calls: [string, Record<string, unknown>, string][] = [
      ["Core/echo", { text: "漢".repeat(2048) }, "0"],
    ];
    for (let i = 1; i < 16; i += 1) {
      const ref = { name: "Core/echo", path: "", resultOf: String(i - 1) };
      calls.push(["Core/echo", { "#a": ref, "#b": ref }, String(i)]);
    }
    const response = await request(account(), calls);
    expect(
      new TextEncoder().encode(JSON.stringify(response)).length
    ).toBeLessThanOrEqual(RESPONSE_BUDGET);
    // Each "漢" is three bytes, so call 11 would echo 12 MiB on top of the 12 MiB answered.
    expect(
      response.methodResponses.map(([name, args]) =>
        name === "error" ? args.type : name
      )
    ).toEqual([
      ...Array.from({ length: 11 }, () => "Core/echo"),
      "requestTooLarge",
      ...Array.from({ length: 4 }, () => "invalidResultReference"),
    ]);
  });

  it("counts methodResponses exactly as JSON.stringify writes them, separators included", async () => {
    const empty = [
      ["Core/echo", {}, "first"],
      ["Big/get", { text: "" }, "second"],
    ];
    const room =
      RESPONSE_BUDGET - new TextEncoder().encode(JSON.stringify(empty)).length;
    const fits = await answerWithText(room);
    expect(fits.map(([name]) => name)).toEqual(["Core/echo", "Big/get"]);
    const size = jsonSizer();
    expect(
      fits.reduce(
        (sum, [name, args, id]) => sum + tupleSize(size, name, args, id),
        RESPONSES_START
      )
    ).toBe(new TextEncoder().encode(JSON.stringify(fits)).length);
    expect(new TextEncoder().encode(JSON.stringify(fits)).length).toBe(
      RESPONSE_BUDGET
    );
    // One byte more passes the budget by exactly one byte, so the read-only result is dropped.
    const over = await answerWithText(room + 1);
    expect(over.map(([name]) => name)).toEqual(["Core/echo", "error"]);
  });

  it("replaces a read-only result past the budget and keeps a write's", async () => {
    const methods = new Map<string, MethodDefinition>([
      ...config().methods,
      ["Big/get", bigMethod()],
      ["Big/set", bigMethod()],
    ]);
    const response = await request(
      account(),
      [
        ["Big/get", {}, "read"],
        ["Big/set", {}, "write"],
        ["Big/get", {}, "late"],
      ],
      { config: config({ methods }) }
    );
    expect(
      response.methodResponses.map(([name, args, id]) => [
        name,
        name === "error" ? args.type : String(args.text).length,
        id,
      ])
    ).toEqual([
      ["error", "requestTooLarge", "read"],
      ["Big/set", RESPONSE_BUDGET, "write"],
      ["error", "requestTooLarge", "late"],
    ]);
  });

  it("refuses calls whose result references would pass the budget", async () => {
    const calls: [string, Record<string, unknown>, string][] = [
      ["Core/echo", { text: "x".repeat(2048) }, "0"],
    ];
    for (let i = 1; i < 16; i += 1) {
      const ref = { name: "Core/echo", path: "", resultOf: String(i - 1) };
      calls.push(["Core/echo", { "#a": ref, "#b": ref }, String(i)]);
    }
    const response = await request(account(), calls);
    expect(JSON.stringify(response).length).toBeLessThanOrEqual(
      RESPONSE_BUDGET
    );
    // Call 12 would echo twice the 4 MiB of call 11 on top of the 8 MiB already answered; the
    // calls after it name an error response, as RFC 8620 §3.7 has it.
    expect(
      response.methodResponses.map(([name, args]) =>
        name === "error" ? args.type : name
      )
    ).toEqual([
      ...Array.from({ length: 12 }, () => "Core/echo"),
      "requestTooLarge",
      "invalidResultReference",
      "invalidResultReference",
      "invalidResultReference",
    ]);
  });

  it("answers within the remaining budget an edge batch passes", async () => {
    const echo: [string, Record<string, unknown>, string] = [
      "Core/echo",
      { text: "é".repeat(100) },
      "only",
    ];
    // The echo's whole entry, in UTF-8 bytes, is exactly what remains.
    const remaining = RESPONSES_START + tupleSize(jsonSizer(), ...echo);
    const fits = await request(account(), [echo], {
      config: config({ responseBudget: remaining }),
    });
    expect(fits.methodResponses).toEqual([echo]);
    const over = await request(account(), [echo], {
      config: config({ responseBudget: remaining - 1 }),
    });
    expect(over.methodResponses).toEqual([
      [
        "error",
        {
          description: `the response would exceed ${RESPONSE_BUDGET} bytes; split the request`,
          type: "requestTooLarge",
        },
        "only",
      ],
    ]);
  });

  it("refuses every call once the responses have spent the budget", async () => {
    const methods = new Map([
      ...config().methods,
      [
        "Core/big",
        {
          capability: "urn:ietf:params:jmap:core",
          handler: () =>
            Result.ok({ text: "x".repeat(RESPONSE_BUDGET) }) as MethodResult,
          kind: "plain" as const,
          needs: { all: [] },
        },
      ],
    ]);
    const response = await request(
      account(),
      [
        ["Core/big", {}, "1"],
        ["Core/echo", { x: 1 }, "2"],
      ],
      { config: config({ methods }) }
    );
    expect(response.methodResponses[1]).toEqual([
      "error",
      {
        description: `the response would exceed ${RESPONSE_BUDGET} bytes; split the request`,
        type: "requestTooLarge",
      },
      "2",
    ]);
  });
});

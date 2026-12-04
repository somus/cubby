import { CORE, MAIL, RESPONSE_BUDGET, SUBMISSION } from "@cubby/jmap";
import type { JmapResponse } from "@cubby/jmap";
import { afterEach, describe, expect, test, vi } from "vitest";

import type {
  InternalContext,
  PushContext,
  VerifiedCaller,
} from "../../src/contracts";
import type { Env } from "../../src/env";
import {
  forwardJmap,
  MAX_JSON_DEPTH,
  MAX_JSON_VALUES,
  parseJson,
} from "../../src/http/jmap";
import { READ_DEADLINE_MS, WRITE_DEADLINE_MS } from "../../src/http/rpc-call";
import { dispatchPushRequest } from "../../src/push/dispatch";
import type { IdentifiedCaller } from "../../src/push/dispatch";

interface AccountCall {
  id: string;
  ctx: InternalContext;
  body: {
    methodCalls: [string, Record<string, unknown>, string][];
  };
  options: { responseBudget?: number };
}

const caller: IdentifiedCaller = {
  identity: {
    accounts: {
      accountA: { isPersonal: true, isShared: false, name: "Ada" },
      accountB: { isPersonal: false, isShared: true, name: "Team" },
    },
    displayName: "Ada",
    isOperator: false,
    kind: "sessionToken",
    personalAddresses: ["ada@example.org"],
    primaryAddress: "ada@example.org",
  },
  personalAccountId: "accountA",
  roles: { accountA: "admin", accountB: "reader" },
  sessionState: "session-7",
};

const context: PushContext = {
  marker: "internal",
  requestId: "request",
  role: null,
  userId: "user",
};

type Call = JmapResponse["methodResponses"][number];

/** A stand-in Account DO: echoes each call's arguments, and `Email/query` answers one id. */
const echoAccount = (id: string, body: AccountCall["body"]): JmapResponse => ({
  methodResponses: body.methodCalls.map(([name, args, callId]) => [
    name,
    name === "Email/query" ? { ids: [`email-${id}`] } : args,
    callId,
  ]),
  sessionState: `account-${id}`,
});

/** A stand-in hub: `get` answers one id, and each `set` creation gets the id `P-<creation id>`. */
const pushAnswer = (
  name: string,
  args: Record<string, unknown>
): Record<string, unknown> => {
  if (name === "PushSubscription/get") {
    return { ...args, ids: ["push-id"] };
  }
  if (args.create && typeof args.create === "object") {
    return {
      created: Object.fromEntries(
        Object.keys(args.create).map((key) => [key, { id: `P-${key}` }])
      ),
    };
  }
  return args;
};

const harness = (
  reply: (
    id: string,
    body: AccountCall["body"]
  ) => JmapResponse | Promise<JmapResponse> = echoAccount
) => {
  const calls: AccountCall[] = [];
  const push = vi.fn((name: string, args: Record<string, unknown>) =>
    Promise.resolve({ args: pushAnswer(name, args), name })
  );
  const env = {
    ACCOUNT: {
      get: (id: string) => ({
        jmap: (
          ctx: InternalContext,
          body: AccountCall["body"],
          options: AccountCall["options"]
        ): Promise<JmapResponse> => {
          // An RPC sends a copy, as it was when the call was made.
          calls.push({ body: structuredClone(body), ctx, id, options });
          return Promise.resolve(reply(id, body));
        },
      }),
      idFromName: (id: string) => id,
    },
    // HTTP reaches the caller's hub by RPC; the WebSocket hub runs the same stub in place.
    PUSH_HUB: {
      get: () => ({
        pushMethod: (
          _ctx: PushContext,
          name: string,
          args: Record<string, unknown>
        ) => push(name, args),
      }),
      idFromName: (id: string) => id,
    },
  } as unknown as Env;
  return { calls, env, push };
};

const unwrap = async (body: unknown, setup = harness()) => {
  const result = await dispatchPushRequest(
    // The hub hands over the frame as parsed JSON.
    structuredClone(body),
    setup.env,
    context,
    caller,
    setup.push
  );
  if (result.isErr()) {
    throw new Error(`request failed: ${result.error.type}`);
  }
  return { ...setup, response: result.value };
};

const httpCaller: VerifiedCaller = {
  ...caller,
  accounts: {},
  displayName: "",
  isOperator: false,
  kind: "sessionToken",
  primaryAddress: "",
  principalId: "",
  userId: "user",
};

/** A body POSTed to `forwardJmap`, as the HTTP API answers it. */
const post = (body: string, setup = harness()): Promise<Response> =>
  forwardJmap(
    new Request("https://mail.example/jmap/api", {
      body,
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    setup.env,
    context,
    httpCaller,
    "secret"
  );

/** The same Request over HTTP, answered by `forwardJmap`. */
const overHttp = async (
  body: unknown,
  setup: ReturnType<typeof harness>
): Promise<JmapResponse> => {
  const response = await post(JSON.stringify(body), setup);
  expect(response.status).toBe(200);
  return response.json<JmapResponse>();
};

/** The Request over both transports, each with a fresh harness. */
const overBoth = async (body: unknown, reply = echoAccount) => {
  const socket = await unwrap(body, harness(reply));
  const http = harness(reply);
  return { http: await overHttp(body, http), httpSetup: http, socket };
};

const utf8 = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

const reference = (resultOf: string, path = "/data") => ({
  name: "Core/echo",
  path,
  resultOf,
});

const tooLarge = (callId: string): Call => [
  "error",
  {
    description: `the response would exceed ${RESPONSE_BUDGET} bytes; split the request`,
    type: "requestTooLarge",
  },
  callId,
];

describe("dispatchPushRequest", () => {
  test("mixes Core and push references while routing Account calls with caller roles", async () => {
    const result = await unwrap({
      methodCalls: [
        ["Core/echo", { ids: ["from-core"] }, "echo"],
        [
          "PushSubscription/get",
          {
            "#ids": { name: "Core/echo", path: "/ids", resultOf: "echo" },
          },
          "push",
        ],
        [
          "Email/get",
          {
            "#ids": {
              name: "PushSubscription/get",
              path: "/ids",
              resultOf: "push",
            },
            accountId: "accountA",
          },
          "mail-a",
        ],
        ["Email/get", { accountId: "accountB", ids: [] }, "mail-b"],
      ],
      using: [CORE, MAIL],
    });

    expect(result.push).toHaveBeenCalledWith(
      "PushSubscription/get",
      {
        ids: ["from-core"],
      },
      false
    );
    expect(result.calls.map(({ id, ctx }) => [id, ctx.role])).toEqual([
      ["accountA", "admin"],
      ["accountB", "reader"],
    ]);
    expect(result.calls[0]?.body.methodCalls).toEqual([
      ["Email/get", { accountId: "accountA", ids: ["push-id"] }, "mail-a"],
    ]);
    expect(result.response.sessionState).toBe("session-7");
    expect(result.response.methodResponses.map((call) => call[2])).toEqual([
      "echo",
      "push",
      "mail-a",
      "mail-b",
    ]);
  });

  test("carries PushSubscription creation ids into later set calls", async () => {
    const setup = harness();
    setup.push.mockImplementationOnce((name) =>
      Promise.resolve({
        args: { created: { subscription: { id: "Pcreated" } } },
        name,
      })
    );

    await unwrap(
      {
        methodCalls: [
          [
            "PushSubscription/set",
            { create: { subscription: { deviceClientId: "device" } } },
            "create",
          ],
          [
            "PushSubscription/set",
            { update: { "#subscription": { types: ["Email"] } } },
            "update",
          ],
        ],
        using: [CORE],
      },
      setup
    );

    expect(setup.push).toHaveBeenNthCalledWith(
      2,
      "PushSubscription/set",
      {
        update: { Pcreated: { types: ["Email"] } },
      },
      false
    );
  });

  test("preserves call ids on push capability and Account access errors", async () => {
    const result = await unwrap({
      methodCalls: [
        ["PushSubscription/get", {}, "push-without-core"],
        ["Email/get", { accountId: "inaccessible" }, "hidden-account"],
      ],
      using: [MAIL],
    });

    expect(result.response.methodResponses).toEqual([
      ["error", { type: "unknownMethod" }, "push-without-core"],
      ["error", { type: "accountNotFound" }, "hidden-account"],
    ]);
    expect(result.calls).toHaveLength(0);
    expect(result.push).not.toHaveBeenCalled();
  });
});

/** The Response of `echoPairRequest` when both echoes fit. */
const echoPair = (pad: number, n: number): Call[] => {
  const data = "é".repeat(n);
  return [
    ["PushSubscription/get", { ids: ["push-id"] }, "push"],
    ["Core/echo", { data, pad: "p".repeat(pad) }, "a"],
    ["Core/echo", { data }, "b"],
  ];
};

/** A push call, an echo of `n` two-byte characters, a reference to it, then one small echo. */
const echoPairRequest = (pad: number, n: number) => ({
  methodCalls: [
    ["PushSubscription/get", {}, "push"],
    ["Core/echo", { data: "é".repeat(n), pad: "p".repeat(pad) }, "a"],
    ["Core/echo", { "#data": reference("a") }, "b"],
    ["Core/echo", {}, "c"],
  ],
  using: [CORE],
});

/** An Account whose EmailSubmission/set creates S1 and answers the implicit Email/set too. */
const submitAccount = (id: string, body: AccountCall["body"]): JmapResponse =>
  body.methodCalls[0]?.[0] === "EmailSubmission/set"
    ? {
        createdIds: { send: "S1" },
        methodResponses: [
          [
            "EmailSubmission/set",
            { created: { send: { id: "S1" } } },
            "submit",
          ],
          ["Email/set", { updated: { M1: null } }, "submit"],
        ],
        sessionState: `account-${id}`,
      }
    : echoAccount(id, body);

describe("the WebSocket response budget", () => {
  test("refuses an echo reference amplification next to a push method exactly as HTTP does", async () => {
    const large = "x".repeat(2 * 1024 * 1024);
    const methodCalls: [string, Record<string, unknown>, string][] = [
      ["PushSubscription/get", {}, "push"],
      ["Core/echo", { data: large }, "echo0"],
    ];
    for (let i = 1; i < 15; i += 1) {
      methodCalls.push([
        "Core/echo",
        { "#data": reference(`echo${i - 1}`) },
        `echo${i}`,
      ]);
    }
    const body = { methodCalls, using: [CORE] };

    const { http, socket } = await overBoth(body);

    expect(socket.response).toEqual(http);
    const echoes = socket.response.methodResponses.filter(
      ([name]) => name === "Core/echo"
    );
    // Seven 2 MiB copies fit in 16 MiB; the eighth would pass it. Later echoes reference an error.
    expect(echoes).toHaveLength(7);
    expect(socket.response.methodResponses.slice(8)).toEqual([
      tooLarge("echo7"),
      ...Array.from({ length: 7 }, (_, i): Call => [
        "error",
        { type: "invalidResultReference" },
        `echo${i + 8}`,
      ]),
    ]);
    expect(utf8(socket.response.methodResponses)).toBeLessThanOrEqual(
      RESPONSE_BUDGET
    );
  });

  test("answers a request without push methods as HTTP does", async () => {
    const body = {
      methodCalls: [
        ["Core/echo", { data: "hello" }, "echo"],
        ["Email/query", { accountId: "accountA" }, "query"],
        [
          "Email/get",
          {
            "#ids": { name: "Email/query", path: "/ids", resultOf: "query" },
            accountId: "accountB",
          },
          "get",
        ],
      ],
      using: [CORE, MAIL],
    };

    const { http, socket } = await overBoth(body);

    expect(socket.response).toEqual(http);
    expect(socket.response.methodResponses.map(([name]) => name)).toEqual([
      "Core/echo",
      "Email/query",
      "Email/get",
    ]);
  });

  test("counts the budget in UTF-8 bytes, keeping a Response of exactly the budget", async () => {
    const base = utf8(echoPair(0, 0));
    // Each "é" appears twice at two bytes; the pad, once at one byte.
    const n = Math.floor((RESPONSE_BUDGET - base) / 4);
    const pad = RESPONSE_BUDGET - base - 4 * n;
    expect(utf8(echoPair(pad, n))).toBe(RESPONSE_BUDGET);
    // "é" is one UTF-16 unit, so a count of string length would accept far more.
    expect(JSON.stringify(echoPair(pad + 1, n)).length).toBeLessThan(
      RESPONSE_BUDGET
    );

    const exact = await overBoth(echoPairRequest(pad, n));
    expect(exact.socket.response).toEqual(exact.http);
    expect(exact.socket.response.methodResponses.map(([name]) => name)).toEqual(
      ["PushSubscription/get", "Core/echo", "Core/echo", "error"]
    );
    expect(exact.socket.response.methodResponses.at(-1)).toEqual(tooLarge("c"));

    const over = await overBoth(echoPairRequest(pad + 1, n));
    expect(over.socket.response).toEqual(over.http);
    expect(over.socket.response.methodResponses.slice(2)).toEqual([
      tooLarge("b"),
      ["Core/echo", {}, "c"],
    ]);
  });

  test("keeps the implicit Email/set response and request createdIds across a mixed request", async () => {
    const body = {
      createdIds: {},
      methodCalls: [
        [
          "PushSubscription/set",
          { create: { device: { deviceClientId: "d" } } },
          "push",
        ],
        [
          "EmailSubmission/set",
          {
            accountId: "accountA",
            create: { send: { emailId: "M1" } },
            onSuccessUpdateEmail: { "#send": { keywords: { $draft: null } } },
          },
          "submit",
        ],
        ["PushSubscription/set", { destroy: ["#device"] }, "drop"],
      ],
      using: [CORE, MAIL, SUBMISSION],
    };
    const { http, socket } = await overBoth(body, submitAccount);

    expect(socket.response).toEqual(http);
    const { response } = socket;

    expect(response.methodResponses.map(([name, , id]) => [name, id])).toEqual([
      ["PushSubscription/set", "push"],
      ["EmailSubmission/set", "submit"],
      ["Email/set", "submit"],
      ["PushSubscription/set", "drop"],
    ]);
    expect(socket.push).toHaveBeenLastCalledWith(
      "PushSubscription/set",
      {
        destroy: ["P-device"],
      },
      false
    );
    // The Account saw the push creation id, and the Response carries both.
    expect(socket.calls[0]?.body).toMatchObject({
      createdIds: { device: "P-device" },
    });
    expect(response.createdIds).toEqual({ device: "P-device", send: "S1" });
  });

  test("sends each call on one Account alone, with the creation ids and implicit responses before it", async () => {
    const body = {
      createdIds: { draft: "M0" },
      methodCalls: [
        ["Email/query", { accountId: "accountA" }, "query"],
        [
          "EmailSubmission/set",
          {
            accountId: "accountA",
            create: { send: { emailId: "#draft" } },
            onSuccessUpdateEmail: { "#send": { keywords: { $draft: null } } },
          },
          "submit",
        ],
        [
          "Email/get",
          {
            "#ids": { name: "Email/query", path: "/ids", resultOf: "query" },
            accountId: "accountA",
          },
          "get",
        ],
        // RFC 8620 §3.7 resolves `resultOf` to the call's first response, never its implicit one.
        [
          "Email/get",
          {
            "#ids": { name: "Email/set", path: "/updated", resultOf: "submit" },
            accountId: "accountA",
          },
          "implicit",
        ],
        ["Email/get", { accountId: "accountA", ids: ["#draft"] }, "draft"],
      ],
      using: [CORE, MAIL, SUBMISSION],
    };
    const { http, socket } = await overBoth(body, submitAccount);

    expect(socket.response).toEqual(http);
    // A read that names no creation id goes without the map; a write and a `#` reference get it.
    expect(socket.calls.map(({ body: sent }) => sent)).toEqual([
      { methodCalls: [body.methodCalls[0]], using: body.using },
      {
        createdIds: { draft: "M0" },
        methodCalls: [body.methodCalls[1]],
        using: body.using,
      },
      {
        methodCalls: [
          [
            "Email/get",
            { accountId: "accountA", ids: ["email-accountA"] },
            "get",
          ],
        ],
        using: body.using,
      },
      {
        createdIds: { draft: "M0", send: "S1" },
        methodCalls: [body.methodCalls[4]],
        using: body.using,
      },
    ]);
    expect(
      socket.response.methodResponses.map(([name, args, id]) => [
        name,
        name === "error" ? args.type : null,
        id,
      ])
    ).toEqual([
      ["Email/query", null, "query"],
      ["EmailSubmission/set", null, "submit"],
      ["Email/set", null, "submit"],
      ["Email/get", null, "get"],
      ["error", "invalidResultReference", "implicit"],
      ["Email/get", null, "draft"],
    ]);
    expect(socket.response.createdIds).toEqual({ draft: "M0", send: "S1" });
  });

  test("answers each /get state at most where the Request's view ended once another write came between its calls", async () => {
    // The Account's change counter as each call starts and ends: a write lands between calls 1 and 2.
    const counters = [
      [10, 10],
      [12, 12],
      [12, 13],
    ];
    const answers: Record<string, Record<string, unknown>> = {
      "Email/changes": { newState: "1.12", oldState: "1.5" },
      "Email/get": { list: [], state: "1.12" },
      "Mailbox/get": { list: [], state: "1.10" },
    };
    let call = 0;
    const reply = (id: string, sent: AccountCall["body"]) => {
      const [start = 0, end = 0] = counters[call] ?? [];
      call += 1;
      const [name = "", , callId = ""] = sent.methodCalls[0] ?? [];
      return {
        marks: {
          end: { counter: end, epoch: 1 },
          start: { counter: start, epoch: 1 },
        },
        methodResponses: [[name, answers[name] ?? {}, callId]],
        sessionState: `account-${id}`,
      } as JmapResponse;
    };
    const { response } = await unwrap(
      {
        methodCalls: [
          ["Mailbox/get", { accountId: "accountA" }, "m"],
          ["Email/changes", { accountId: "accountA" }, "c"],
          ["Email/get", { accountId: "accountA" }, "g"],
        ],
        using: [CORE, MAIL],
      },
      harness(reply)
    );
    expect(response.methodResponses).toEqual([
      ["Mailbox/get", { list: [], state: "1.10" }, "m"],
      // A /changes answer keeps its own states.
      ["Email/changes", { newState: "1.12", oldState: "1.5" }, "c"],
      ["Email/get", { list: [], state: "1.10" }, "g"],
    ]);
  });

  test("sends a 16-call Request's large creation id map only to the calls that may use it", async () => {
    const createdIds = Object.fromEntries(
      Array.from({ length: 2000 }, (_, i) => [`c${i}`, `M${i}`])
    );
    const reads = Array.from({ length: 14 }, (_, i): Call => [
      "Email/get",
      { accountId: "accountA", ids: [`M${i}`] },
      `r${i}`,
    ]);
    const body = {
      createdIds,
      methodCalls: [
        ...reads,
        ["Email/set", { accountId: "accountA", update: {} }, "write"],
        ["Email/get", { accountId: "accountA", ids: ["#c1"] }, "named"],
      ],
      using: [CORE, MAIL],
    };
    const { http, socket } = await overBoth(body);

    expect(socket.response).toEqual(http);
    const sent = socket.calls.map(({ body: call }) =>
      "createdIds" in call
        ? utf8((call as { createdIds: unknown }).createdIds)
        : 0
    );
    // Counted work: the map crosses twice, where it crossed with each of the 16 calls.
    expect(sent.filter((bytes) => bytes > 0)).toEqual([
      utf8(createdIds),
      utf8(createdIds),
    ]);
    expect(
      socket.calls.map(({ body: call }) => call.methodCalls[0]?.[2])
    ).toEqual([...reads.map((call) => call[2]), "write", "named"]);
    expect(socket.response.createdIds).toEqual(createdIds);
  });

  test("gives each Account call only what remains of the budget", async () => {
    const echo: Call = ["Core/echo", { data: "é".repeat(1000) }, "echo"];
    const body = {
      methodCalls: [
        echo,
        ["PushSubscription/get", {}, "push"],
        ["Email/get", { accountId: "accountA", ids: [] }, "get"],
      ],
      using: [CORE, MAIL],
    };

    const { http, httpSetup, socket } = await overBoth(body);

    expect(socket.response).toEqual(http);
    const spent = utf8([
      echo,
      ["PushSubscription/get", { ids: ["push-id"] }, "push"],
    ]);
    // `methodResponses` brackets count once, in the call's own count too.
    for (const setup of [socket, httpSetup]) {
      expect(setup.calls.map(({ options }) => options)).toEqual([
        { edgeCall: true, responseBudget: RESPONSE_BUDGET - spent + 1 },
      ]);
    }
    // A Request's first call gets the whole budget.
    const single = await overBoth({
      methodCalls: [["Email/get", { accountId: "accountA", ids: [] }, "get"]],
      using: [CORE, MAIL],
    });
    for (const setup of [single.socket, single.httpSetup]) {
      expect(setup.calls.map(({ options }) => options)).toEqual([
        { edgeCall: true, responseBudget: RESPONSE_BUDGET },
      ]);
    }
  });

  test("keeps a write's response past the budget and refuses the calls after it", async () => {
    const big = "x".repeat(9 * 1024 * 1024);
    const reply = (id: string, body: AccountCall["body"]): JmapResponse =>
      body.methodCalls[0]?.[0] === "Email/set"
        ? {
            methodResponses: [
              ["Email/set", { created: { draft: { big, id: "M1" } } }, "write"],
            ],
            sessionState: `account-${id}`,
          }
        : echoAccount(id, body);
    const body = {
      methodCalls: [
        ["PushSubscription/get", {}, "push"],
        ["Core/echo", { data: big }, "echo"],
        ["Email/set", { accountId: "accountA", create: {} }, "write"],
        ["Email/get", { accountId: "accountB", ids: [] }, "read"],
        ["PushSubscription/set", { destroy: ["P1"] }, "drop"],
      ],
      using: [CORE, MAIL],
    };

    const { http, httpSetup, socket } = await overBoth(body, reply);

    expect(socket.response).toEqual(http);
    expect(
      socket.response.methodResponses.map(([name, , id]) => [name, id])
    ).toEqual([
      ["PushSubscription/get", "push"],
      ["Core/echo", "echo"],
      ["Email/set", "write"],
      ["error", "read"],
      ["error", "drop"],
    ]);
    expect(socket.response.methodResponses.slice(3)).toEqual([
      tooLarge("read"),
      tooLarge("drop"),
    ]);
    // Neither transport ran a call once the budget was spent.
    expect(socket.calls).toHaveLength(1);
    expect(httpSetup.calls).toHaveLength(1);
    expect(socket.push).toHaveBeenCalledTimes(1);
  });

  test("routes a mixed push and cross-Account request as HTTP does", async () => {
    const body = {
      methodCalls: [
        ["Email/query", { accountId: "accountA" }, "query-a"],
        ["PushSubscription/get", {}, "push"],
        [
          "Email/get",
          {
            "#ids": { name: "Email/query", path: "/ids", resultOf: "query-a" },
            accountId: "accountB",
          },
          "get-b",
        ],
        [
          "Email/copy",
          { accountId: "accountB", create: {}, fromAccountId: "accountA" },
          "copy",
        ],
      ],
      using: [CORE, MAIL],
    };

    const { http, httpSetup, socket } = await overBoth(body);

    expect(socket.response).toEqual(http);
    expect(socket.calls.map(({ id }) => id)).toEqual(
      httpSetup.calls.map(({ id }) => id)
    );
    // accountB is read-only for this caller: the copy is refused at the edge.
    expect(socket.response.methodResponses.at(-1)).toEqual([
      "error",
      { type: "accountReadOnly" },
      "copy",
    ]);
  });
});

/** A Request echoing `count` zeros: 8 values besides them (6 containers and 2 commas, plus the one between members). */
const zeros = (count: number) =>
  JSON.stringify({
    methodCalls: [
      ["Core/echo", { list: Array.from({ length: count }, () => 0) }, "c"],
    ],
    using: [CORE],
  });

/** A Request echoing `depth` nested arrays; the Request itself nests 4 deep around them. */
const nested = (depth: number) =>
  `{"using":["${CORE}"],"methodCalls":[["Core/echo",{"a":${"[".repeat(depth)}${"]".repeat(depth)}},"c"]]}`;

describe("the request shape bound", () => {
  test("skips a quote escaped inside a string, and lone surrogates beside punctuation", async () => {
    const many = ",[{".repeat(MAX_JSON_VALUES);
    // Written by hand. `a` holds an escaped quote and ends in an escaped backslash; `b` and `c`
    // hold raw lone surrogates, high and low, beside punctuation; `d` the same escaped as \uXXXX;
    // `e` a raw surrogate pair just before an escaped quote.
    const strings = [
      `"a":"\\"${many}\\\\"`,
      `"b":"\uD800${many}\uD800"`,
      `"c":"\uDFFF\\"${many}\uDFFF"`,
      `"d":"\\ud800${many}\\udfff"`,
      `"e":"😀\\"${many}"`,
    ];
    const text = `{"using":["${CORE}"],"methodCalls":[["Core/echo",{${strings.join(",")}},"c"]]}`;
    // The scan reads the text as the hub does, lone surrogates intact; HTTP carries UTF-8, where
    // a lone surrogate arrives as U+FFFD.
    expect(parseJson(text).isOk()).toBe(true);
    const response = await post(text);
    expect(response.status).toBe(200);
    const echoed = await response.json<JmapResponse>();
    expect(Object.keys(echoed.methodResponses[0]?.[1] ?? {})).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
    // A lone surrogate outside any string is not JSON.
    const outside = await post(`{"using":["${CORE}"],"methodCalls":[]\uD800}`);
    expect(outside.status).toBe(400);
  });

  test("parses a Request of at most MAX_JSON_VALUES values and refuses one more", async () => {
    const at = await post(zeros(MAX_JSON_VALUES - 8));
    expect(at.status).toBe(200);
    const over = await post(zeros(MAX_JSON_VALUES - 7));
    expect(over.status).toBe(413);
    expect(await over.json()).toEqual({
      detail: `the request holds more than ${MAX_JSON_VALUES} JSON values; split it`,
      limit: "maxSizeRequest",
      status: 413,
      type: "urn:ietf:params:jmap:error:limit",
    });
  });

  test("does not count commas, brackets or escaped quotes inside strings", async () => {
    const text = `\\"${",[{".repeat(MAX_JSON_VALUES)}\\`;
    const response = await post(
      JSON.stringify({
        methodCalls: [["Core/echo", { text }, "c"]],
        using: [CORE],
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      methodResponses: [["Core/echo", { text }, "c"]],
    });
  });

  test("refuses nesting deeper than MAX_JSON_DEPTH", async () => {
    const fits = await post(nested(MAX_JSON_DEPTH - 4));
    expect(fits.status).toBe(200);
    const deep = await post(nested(MAX_JSON_DEPTH - 3));
    expect(deep.status).toBe(413);
    expect(await deep.json()).toMatchObject({
      limit: "maxSizeRequest",
      type: "urn:ietf:params:jmap:error:limit",
    });
  });
});

describe("who the caller is", () => {
  test("reaches the Account as over HTTP: a Shared Account, the caller's Addresses and the credential", async () => {
    const setup = harness();
    const result = await dispatchPushRequest(
      {
        methodCalls: [
          ["Mailbox/get", { accountId: "accountB" }, "shared"],
          ["Mailbox/get", { accountId: "accountC" }, "sharee"],
        ],
        using: [CORE, MAIL],
      },
      setup.env,
      { ...context, credentialId: "app:1" },
      {
        ...caller,
        identity: {
          ...caller.identity,
          accounts: {
            ...caller.identity.accounts,
            accountC: { isPersonal: false, isShared: false, name: "Bob" },
          },
          credentialLabel: "phone",
          kind: "appPassword",
        },
        shares: { accountC: { kinds: ["Mailbox"], subscribed: true } },
      },
      setup.push
    );
    expect(result.isOk()).toBe(true);
    const [shared, sharee] = setup.calls.map((call) => call.ctx);
    // An admin's Calendar/set there changes the shared values, not their own.
    expect(shared).toMatchObject({ ownsAccount: false, sharedAccount: true });
    // A sharee's Participant identities are their own Addresses, and a notice names them.
    expect(sharee).toMatchObject({
      access: "shares",
      callerAddresses: ["ada@example.org"],
      callerName: { email: "ada@example.org", name: "Ada" },
      principalId: "accountA",
    });
    // A share change is audited as the app password's.
    expect(shared?.credential).toEqual({ kind: "appPassword", label: "phone" });
  });

  test("leaves out an Account revoked since the identity was read", async () => {
    const setup = harness();
    const { accountB: _revoked, ...roles } = caller.roles;
    const result = await dispatchPushRequest(
      {
        methodCalls: [["Mailbox/get", { accountId: "accountB" }, "b"]],
        using: [CORE, MAIL],
      },
      setup.env,
      context,
      { ...caller, roles },
      setup.push
    );
    expect(result.isOk() && result.value.methodResponses).toEqual([
      ["error", { type: "accountNotFound" }, "b"],
    ]);
    expect(setup.calls).toEqual([]);
  });
});

describe("an Account never used", () => {
  test("is no first use from a hub's WebSocket request, but is from the edge", async () => {
    const unused: IdentifiedCaller = {
      ...caller,
      objects: { accountA: { unplaced: true } },
    };
    const setup = harness();
    const result = await dispatchPushRequest(
      {
        methodCalls: [
          ["Mailbox/get", { accountId: "accountA" }, "a"],
          ["Mailbox/get", { accountId: "accountB" }, "b"],
        ],
        using: [CORE, MAIL],
      },
      setup.env,
      context,
      unused,
      setup.push
    );
    expect(result.isOk() && result.value.methodResponses).toEqual([
      ["error", { type: "serverUnavailable" }, "a"],
      ["Mailbox/get", { accountId: "accountB" }, "b"],
    ]);
    expect(setup.calls.map((call) => call.id)).toEqual(["accountB"]);
    // A request through the edge carries where it entered, and places the Account.
    const edge = await dispatchPushRequest(
      {
        methodCalls: [["Mailbox/get", { accountId: "accountA" }, "a"]],
        using: [CORE, MAIL],
      },
      setup.env,
      { ...context, entry: { colo: "MRS", continent: "EU" } },
      unused,
      setup.push
    );
    expect(edge.isOk()).toBe(true);
    expect(setup.calls.at(-1)).toMatchObject({
      ctx: { via: "jmap" },
      id: "accountA",
    });
  });
});

/** Account A never answers, or fails with `fault`; any other echoes. */
const stalled =
  (fault?: Error) =>
  (id: string, body: AccountCall["body"]): Promise<JmapResponse> => {
    if (id !== "accountA") {
      return Promise.resolve(echoAccount(id, body));
    }
    // oxlint-disable-next-line promise/avoid-new -- a call that never answers
    return fault ? Promise.reject(fault) : new Promise(() => {});
  };

/** POSTs `methodCalls` under fake timers advanced by `ms`, and reads the Response's calls. */
const answered = async (
  methodCalls: [string, Record<string, unknown>, string][],
  ms: number,
  setup: ReturnType<typeof harness>
): Promise<Call[]> => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {
    // Kept out of the test output.
  });
  const pending = post(
    JSON.stringify({ methodCalls, using: [CORE, MAIL] }),
    setup
  );
  if (ms > 0) {
    await vi.advanceTimersByTimeAsync(ms - 1);
    // Nothing answers before the deadline.
    expect(await Promise.race([pending, "waiting"])).toBe("waiting");
  }
  await vi.advanceTimersByTimeAsync(1);
  const response = await pending;
  expect(response.status).toBe(200);
  const json = await response.json<JmapResponse>();
  return json.methodResponses;
};

describe("an Account that does not answer", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("answers a stalled read serverUnavailable at the read deadline, and the other Account's call still answers", async () => {
    const setup = harness(stalled());
    const responses = await answered(
      [
        ["Mailbox/get", { accountId: "accountA" }, "a"],
        ["Mailbox/get", { accountId: "accountB" }, "b"],
        ["Email/get", { accountId: "accountA" }, "c"],
      ],
      READ_DEADLINE_MS,
      setup
    );
    expect(responses).toEqual([
      ["error", { type: "serverUnavailable" }, "a"],
      ["Mailbox/get", { accountId: "accountB" }, "b"],
      ["error", { type: "serverUnavailable" }, "c"],
    ]);
    // The first attempt and its hedge; the later batch is not sent to an Account that did not answer.
    expect(setup.calls.map((call) => call.id)).toEqual([
      "accountA",
      "accountA",
      "accountB",
    ]);
  });

  test("answers each call of a stalled single-Account read without calling it again", async () => {
    const setup = harness(stalled());
    const responses = await answered(
      [
        ["Mailbox/get", { accountId: "accountA" }, "a"],
        ["Email/query", { accountId: "accountA" }, "b"],
      ],
      READ_DEADLINE_MS,
      setup
    );
    expect(responses).toEqual([
      ["error", { type: "serverUnavailable" }, "a"],
      ["error", { type: "serverUnavailable" }, "b"],
    ]);
    expect(setup.calls).toHaveLength(2);
  });

  test.each([
    ["past the write deadline", undefined, WRITE_DEADLINE_MS],
    ["failing in transit", new Error("Network connection lost."), 0],
  ])(
    "answers a write batch %s serverFail for its writes and serverUnavailable for its reads",
    async (_case, fault, ms) => {
      const setup = harness(stalled(fault));
      const responses = await answered(
        [
          ["Email/set", { accountId: "accountA" }, "a"],
          ["Mailbox/get", { accountId: "accountA" }, "b"],
          ["Mailbox/get", { accountId: "accountB" }, "c"],
          ["Email/set", { accountId: "accountA" }, "d"],
        ],
        ms,
        setup
      );
      const unknown = {
        description:
          "outcome unknown; resynchronise with /changes before repeating the call",
        type: "serverFail",
      };
      expect(responses).toEqual([
        ["error", unknown, "a"],
        ["error", { type: "serverUnavailable" }, "b"],
        ["Mailbox/get", { accountId: "accountB" }, "c"],
        // Never sent, so it did not run.
        ["error", { type: "serverUnavailable" }, "d"],
      ]);
      expect(setup.calls.map((call) => call.id)).toEqual([
        "accountA",
        "accountB",
      ]);
    }
  );
});

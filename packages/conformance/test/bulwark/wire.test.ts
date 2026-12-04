import { describe, expect, test } from "vitest";

import {
  callErrors,
  errorToasts,
  eventSourceUrl,
  isRequestError,
  parseWire,
  refusals,
  sessionScheme,
  transportProblems,
  uploadsSince,
  wireCalls,
} from "../../src/bulwark/wire";
import type { WireEvent } from "../../src/bulwark/wire";

const API = "https://localhost:1/jmap/api";

/** An API response as the driver logs it: the request's body and the response's. */
const response = (
  at: number,
  calls: [string, Record<string, unknown>, string][],
  answers: unknown,
  status = 200
): WireEvent => ({
  at,
  body: JSON.stringify(answers),
  kind: "response",
  method: "POST",
  request: JSON.stringify({ methodCalls: calls, using: [] }),
  status,
  url: API,
});

const shared = { accountId: "shared" };

describe("Bulwark wire log", () => {
  test("parse one event per line and skip a torn last line", () => {
    const text = `${JSON.stringify({ at: 1, kind: "toast", text: "Hi", type: "info" })}\n{"at":2,"ki`;
    expect(parseWire(text)).toEqual([
      { at: 1, kind: "toast", text: "Hi", type: "info" },
    ]);
  });

  test("pair each call with its response by call id", () => {
    const events = [
      response(
        5,
        [
          ["Mailbox/get", shared, "0"],
          ["SieveScript/get", shared, "1"],
        ],
        {
          methodResponses: [
            ["error", { type: "forbidden" }, "1"],
            ["Mailbox/get", { list: [] }, "0"],
          ],
        }
      ),
    ];
    expect(
      wireCalls(events).map((call) => [call.name, call.answer, call.result])
    ).toEqual([
      ["Mailbox/get", "Mailbox/get", { list: [] }],
      ["SieveScript/get", "error", { type: "forbidden" }],
    ]);
  });

  test("give every call of a refused request the problem's type", () => {
    const refused = response(
      7,
      [["AddressBook/get", shared, "0"]],
      {
        detail: "unknown capabilities: urn:ietf:params:jmap:contacts",
        status: 400,
        type: "urn:ietf:params:jmap:error:unknownCapability",
      },
      400
    );
    expect(isRequestError(refused)).toBe(true);
    expect(callErrors([refused], "shared")).toEqual([
      "AddressBook/get: unknownCapability (HTTP 400)",
    ]);
  });

  test("name each error on the Account once, since the given time", () => {
    const forbidden = (at: number) =>
      response(at, [["SieveScript/get", shared, "0"]], {
        methodResponses: [["error", { type: "forbidden" }, "0"]],
      });
    const own = response(9, [["SieveScript/get", { accountId: "own" }, "0"]], {
      methodResponses: [["error", { type: "forbidden" }, "0"]],
    });
    const events = [forbidden(1), forbidden(10), forbidden(11), own];
    expect(callErrors(events, "shared", 10)).toEqual([
      "SieveScript/get: forbidden",
    ]);
    expect(callErrors(events, "shared", 12)).toEqual([]);
  });

  test("an answer that is not a JMAP problem is not a request error", () => {
    expect(
      isRequestError({ at: 1, body: "upstream down", kind: "response" })
    ).toBe(false);
  });

  test("list the error toasts since the given time", () => {
    const events: WireEvent[] = [
      { at: 1, kind: "toast", text: "Old", type: "error" },
      { at: 3, kind: "toast", text: "Sent", type: "info" },
      { at: 4, kind: "toast", text: "Too large", type: "error" },
    ];
    expect(errorToasts(events, 2)).toEqual(["Too large"]);
  });

  test("name the refusals of a method: method errors and SetErrors", () => {
    const events = [
      response(1, [["Identity/set", shared, "0"]], {
        methodResponses: [
          [
            "Identity/set",
            { notUpdated: { a: { type: "invalidProperties" } } },
            "0",
          ],
        ],
      }),
      response(2, [["Identity/set", shared, "0"]], {
        methodResponses: [["error", { type: "forbidden" }, "0"]],
      }),
      response(3, [["Identity/set", shared, "0"]], {
        methodResponses: [["Identity/set", { updated: { a: null } }, "0"]],
      }),
    ];
    expect(refusals(events, "Identity/set", 0)).toEqual([
      "invalidProperties",
      "forbidden",
    ]);
    expect(refusals(events, "Identity/set", 3)).toEqual([]);
  });
});

const ORIGIN = "https://localhost:1";

/** A request and its answer to `pathname`, as a browser fetch with `scheme` sends it. */
const exchange = (
  pathname: string,
  scheme = "Basic",
  status = 200,
  fetchMode = "cors"
): WireEvent[] => [
  {
    at: 1,
    authorization: scheme,
    fetchMode,
    kind: "request",
    method: "GET",
    url: `${ORIGIN}${pathname}`,
  },
  {
    at: 2,
    kind: "response",
    method: "GET",
    status,
    url: `${ORIGIN}${pathname}`,
  },
];

const everyEndpoint = (): WireEvent[] => [
  ...exchange("/.well-known/jmap"),
  ...exchange("/jmap/api"),
  ...exchange("/jmap/upload/a", "Basic", 201),
  ...exchange("/jmap/download/a/b/report.txt"),
  ...exchange("/jmap/eventsource?types=*&closeafter=no&ping=30"),
];

describe("Bulwark transport", () => {
  test("find the Session's scheme, the EventSource connection and the uploads", () => {
    const events = everyEndpoint();
    expect(sessionScheme(events)).toBe("Basic");
    expect(sessionScheme([])).toBeUndefined();
    expect(eventSourceUrl(events)).toBe(
      `${ORIGIN}/jmap/eventsource?types=*&closeafter=no&ping=30`
    );
    expect(uploadsSince(events, 0).map((event) => event.status)).toEqual([201]);
  });

  test("pass CORS fetches of every endpoint with the mode's scheme", () => {
    expect(transportProblems(everyEndpoint(), "Basic")).toEqual([]);
  });

  test("name a request that is not a CORS fetch with the mode's scheme", () => {
    const events = [
      ...everyEndpoint(),
      ...exchange("/jmap/download/a/b/c", "Basic", 200, "no-cors"),
      ...exchange("/jmap/api", "Bearer"),
    ];
    expect(transportProblems(events, "Basic")).toEqual([
      "download GET sent with Sec-Fetch-Mode no-cors and Basic Authorization",
      "API GET sent with Sec-Fetch-Mode cors and Bearer Authorization",
    ]);
  });

  test("name a refusal and a failure, but not a JMAP request error, an aborted request or the login probe", () => {
    const events: WireEvent[] = [
      ...everyEndpoint(),
      ...exchange("/jmap/upload/a", "Basic", 403),
      {
        at: 3,
        body: JSON.stringify({
          status: 400,
          type: "urn:ietf:params:jmap:error:unknownCapability",
        }),
        kind: "response",
        method: "POST",
        status: 400,
        url: `${ORIGIN}/jmap/api`,
      },
      {
        at: 4,
        error: "net::ERR_ABORTED",
        kind: "failed",
        method: "GET",
        url: `${ORIGIN}/jmap/eventsource?x`,
      },
      {
        at: 5,
        error: "net::ERR_FAILED",
        kind: "failed",
        method: "GET",
        url: `${ORIGIN}/jmap/download/x`,
      },
      {
        at: 6,
        error: "net::ERR_FAILED",
        kind: "failed",
        method: "POST",
        url: `${ORIGIN}/api/auth`,
      },
    ];
    expect(transportProblems(events, "Basic")).toEqual([
      "upload GET answered 403",
      "download GET failed: net::ERR_FAILED",
    ]);
  });

  test("name the endpoints never used", () => {
    expect(transportProblems(exchange("/jmap/api"), "Basic")).toEqual([
      "no Session, upload, download, EventSource request was made",
    ]);
  });
});

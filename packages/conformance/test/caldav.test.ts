import { describe, expect, test } from "vitest";

import { reportResults } from "../src/caldav";

describe("caldav-server-tester's report", () => {
  test("each feature is judged by its support level, or an observation by its value", () => {
    const results = reportResults({
      "create-calendar": {
        behaviour: "MKCALENDAR answered 501",
        support: "unsupported",
      },
      "get-current-user-principal": { support: "full" },
      "get-current-user-principal.has-calendar": { value: true },
      "save-load.journal": { support: "ungraceful" },
      "search-cache": { behaviour: "delay", delay: 1 },
      "search.time-range.alarm": { support: "unknown" },
      "sync-token": { value: false },
    });
    expect(Object.fromEntries(results)).toEqual({
      "create-calendar": {
        error:
          '{"behaviour":"MKCALENDAR answered 501","support":"unsupported"}',
        failures: ["support: unsupported"],
        required: false,
        status: "fail",
      },
      "get-current-user-principal": { required: false, status: "pass" },
      "get-current-user-principal.has-calendar": {
        required: false,
        status: "pass",
      },
      "save-load.journal": {
        error: '{"support":"ungraceful"}',
        failures: ["support: ungraceful"],
        required: false,
        status: "fail",
      },
      "search-cache": {
        error: '{"behaviour":"delay","delay":1}',
        required: false,
        status: "skip",
      },
      "search.time-range.alarm": {
        error: '{"support":"unknown"}',
        required: false,
        status: "skip",
      },
      "sync-token": {
        error: '{"value":false}',
        failures: ["false"],
        required: false,
        status: "fail",
      },
    });
  });
});

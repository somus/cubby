import { describe, expect, test } from "vitest";

import { sentMessageFiles } from "../src/mail";

describe("messages sent through the local SEND binding", () => {
  test("reads each message file Miniflare logs, colours and all", () => {
    const log = [
      "[wrangler:info] GET /jmap/api 200 OK (12ms)",
      "\u001B[34msend_email binding called with the following message:\u001B[39m",
      "Email: /tmp/miniflare/email/one.eml",
      "send_email binding called with MessageBuilder:",
      "From: someone@example.test",
      "send_email binding called with the following message:",
      "  Email: /tmp/miniflare/email/two.eml",
      "",
    ].join("\n");
    expect(sentMessageFiles(log)).toEqual([
      "/tmp/miniflare/email/one.eml",
      "/tmp/miniflare/email/two.eml",
    ]);
  });

  test("finds nothing in a log without sends", () => {
    expect(
      sentMessageFiles("[wrangler:info] Ready on https://localhost:8787\n")
    ).toEqual([]);
  });
});

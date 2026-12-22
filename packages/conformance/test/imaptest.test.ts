import { describe, expect, test } from "vitest";

import {
  scriptedResult,
  startedBeforeLogin,
  stressResult,
} from "../src/imaptest";

const summary = (failed: number, skipped: number) =>
  `1 test groups: ${failed} failed, ${skipped} skipped due to missing capabilities
base protocol: ${failed}/9 individual commands failed
extensions: 0/0 individual commands failed
`;

describe("ImapTest's output", () => {
  test("a test with no failed command and no tracking error passes; a skipped one skips", () => {
    expect(scriptedResult(summary(0, 0), true)).toEqual({
      required: true,
      status: "pass",
    });
    expect(scriptedResult(summary(0, 1), false)).toEqual({
      required: false,
      status: "skip",
    });
  });

  test("a failure names each failed command by line, and each tracking error", () => {
    const output = `${summary(1, 0)}Error: primary@conformance.test[1]: Unexpected RECENT: * 0 RECENT
*** Test select command 3/9 (line 7)
 - failed: Missing 2 untagged replies (5 mismatches)
 - first unexpanded: 2 recent
 - Command: examine $mailbox

*** Test store initialization failed: Unexpected disconnection
`;
    expect(scriptedResult(output, true)).toMatchObject({
      failures: [
        "Error: Unexpected RECENT: * 0 RECENT",
        "initialization: Unexpected disconnection",
        "line 7: Missing 2 untagged replies",
      ],
      status: "fail",
    });
    expect(
      scriptedResult(
        `${summary(0, 0)}Error: u@d[3]: Keyword used without being in FLAGS: $x`,
        true
      )
    ).toMatchObject({
      failures: ["Error: Keyword used without being in FLAGS: $x"],
      status: "fail",
    });
  });

  test("output without the summary is a failure", () => {
    expect(scriptedResult("Fatal: connect() failed", true)).toMatchObject({
      failures: ["no summary: Fatal: connect() failed"],
      status: "fail",
    });
  });

  test("a test started on a connection that never logged in is told from one that failed", () => {
    const greeting = "1797889705.270883 I: * OK [CAPABILITY IMAP4rev1] ready\n";
    const loggedIn = `${greeting}1797889705.270900 O: 1.1 LOGIN "u@d" "<app password>"\n1797889705.280000 O: 1.2 create imaptest/\n`;
    const early = `1797889705.270691 O: 3.1 create imaptest/test3/\n${greeting}1797889705.277175 I: 3.1 BAD CREATE is not valid in this state\n`;
    expect(startedBeforeLogin([loggedIn, loggedIn, early])).toBe(true);
    expect(startedBeforeLogin([loggedIn, greeting])).toBe(false);
    expect(
      startedBeforeLogin([loggedIn, `${greeting}1.5 O: 2.1 LOGOUT\n`])
    ).toBe(false);
  });

  test("the stress run fails on its errors, numbers written as N, or without its totals", () => {
    expect(stressResult("...\nTotals:\n 699 337\n")).toEqual({
      required: true,
      status: "pass",
    });
    expect(
      stressResult(
        "Error: u@d[2]: Unexpected RECENT: * 3 RECENT\nError: u@d[4]: Unexpected RECENT: * 5 RECENT\nTotals:\n"
      )
    ).toMatchObject({
      failures: ["Error: Unexpected RECENT: * N RECENT"],
      status: "fail",
    });
    expect(stressResult("Fatal: x")).toMatchObject({
      failures: ["no totals: Fatal: x"],
      status: "fail",
    });
  });
});

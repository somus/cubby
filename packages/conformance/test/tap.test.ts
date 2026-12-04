import { describe, expect, test } from "vitest";

import { parseTap } from "../src/tap";

const passing = `# tests
    # test from t/Identity/get/basic.t
        ok 1 - Identity/get
        # fetch by id
            ok 1 - Identity/get by id
            1..1
        ok 2 - fetch by id
        1..2
    ok 1 - test from t/Identity/get/basic.t
    1..1
ok 1 - tests
1..1
`;

const capabilitySkip = `# tests
    # test from t/MDN/parse/basic.t
        1..0 # SKIP server does not support urn:ietf:params:jmap:mdn
    ok 1 - test from t/MDN/parse/basic.t
    1..1
ok 1 - tests
1..1
`;

const failing = `# tests
    # test from t/Blob/copy/basic.t
        ok 1 - Blob/copy
        # unknown blob
            not ok 1 - notFound for unknown blob
            #   Failed test 'notFound for unknown blob'
            1..1
        not ok 2 - unknown blob
        1..2
    not ok 1 - test from t/Blob/copy/basic.t
    # Caught exception in subtest: no inbox
    1..1
not ok 1 - tests
1..1
# Looks like you failed 1 test of 1.
`;

describe("parseTap", () => {
  test("a run with only passing assertions passes", () => {
    expect(parseTap(passing, 0)).toEqual({ required: true, status: "pass" });
  });

  test("a whole-body skip is a skip with its reason", () => {
    expect(parseTap(capabilitySkip, 0)).toEqual({
      error: "server does not support urn:ietf:params:jmap:mdn",
      required: true,
      status: "skip",
    });
  });

  test("a top-level skip_all is a skip", () => {
    expect(
      parseTap("1..0 # SKIP test requires implementation of x\n", 0).status
    ).toBe("skip");
  });

  test("a skip inside a nested subtest does not skip a test that ran", () => {
    const nested = passing.replace(
      "            ok 1 - Identity/get by id\n            1..1",
      "            1..0 # SKIP not here"
    );
    expect(parseTap(nested, 0).status).toBe("pass");
  });

  test("a failure lists its failed assertions by subtest path, and exceptions", () => {
    expect(parseTap(failing, 1)).toEqual({
      error:
        "failed: unknown blob > notFound for unknown blob; exception: no inbox",
      failures: [
        "unknown blob > notFound for unknown blob",
        "exception: no inbox",
      ],
      required: true,
      status: "fail",
    });
  });

  test("assertions are named apart in sibling and nested subtests", () => {
    const output = `# tests
    # test from t/Mailbox/query.t
        not ok 1 - top-level check
        # sort
            ok 1 - Mailbox/query
            not ok 2 - sorted as expected
            # deeper
                not ok 1 - inner
                1..1
            not ok 3 - deeper
            1..3
        not ok 2 - sort
        # limit
            not ok 1 - sorted as expected
            1..1
        not ok 3 - limit
        # plan only
            ok 1 - one
            1..2
        not ok 4 - plan only
        1..4
    not ok 1 - test from t/Mailbox/query.t
    # Caught exception in subtest: no Mailbox at lib/JMAP/TestSuite.pm line 12.
    1..1
not ok 1 - tests
1..1
`;
    expect(parseTap(output, 1).failures).toEqual([
      "top-level check",
      "sort > sorted as expected",
      "sort > deeper > inner",
      "limit > sorted as expected",
      "plan only",
      "exception: no Mailbox",
    ]);
  });

  test("a non-zero exit without TAP fails", () => {
    expect(parseTap("Can't locate Moose.pm in @INC\n", 2)).toEqual({
      error: "exited with code 2",
      failures: [],
      required: true,
      status: "fail",
    });
  });

  test("a TODO failure does not fail the test", () => {
    expect(parseTap("not ok 1 - later # TODO not yet\n1..1\n", 0).status).toBe(
      "pass"
    );
  });
});

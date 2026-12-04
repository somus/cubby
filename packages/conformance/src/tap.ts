import type { ActualResult } from "./table";

/**
 * Indentation of the test body's own plan in fastmail/JMAP-TestSuite output: each file wraps its
 * one `test {}` block in two Test::Routine subtests ("tests", then "test from <file>"), four
 * spaces each. A `1..0 # SKIP` at this depth or above skips the whole test; deeper ones belong to
 * a nested subtest of a test that otherwise ran. Subtests above this depth are those wrappers, so
 * their names are left out of assertion names.
 */
const BODY_DEPTH = 8;

const MAX_FAILURES = 4;

const LINE = /^(?<indent> *)(?<rest>.*)$/u;
const SKIP_ALL = /^1\.\.0\s*#\s*skip\b\s*(?<reason>.*)$/iu;
const RESULT = /^(?<not>not )?ok \d+(?:\s*-\s*(?<name>.*))?$/u;
const TODO = /#\s*TODO\b/iu;
const DIRECTIVE = /\s+#\s*(?:TODO|SKIP)\b.*$/iu;
const EXCEPTION = /^#\s*Caught exception in subtest:\s*(?<message>.+)$/u;
/** Where Perl says an exception was thrown; the path depends on the checkout, so it is dropped. */
const THROWN_AT = /\s+at \S+ line \d+\.?$/u;

/** A failed assertion, with the names of the subtests closed around it so far. */
interface Failure {
  depth: number;
  path: string[];
}

interface Scan {
  failures: Failure[];
  exceptions: string[];
  topLevelFailure: boolean;
  skipReason: string | undefined;
  previousIndent: number;
}

const noteSkip = (scan: Scan, rest: string, depth: number): void => {
  const skip = SKIP_ALL.exec(rest);
  if (skip && depth <= BODY_DEPTH && scan.skipReason === undefined) {
    scan.skipReason = skip.groups?.reason?.trim() || "skipped";
  }
};

/**
 * Closes a subtest: every failure recorded inside it gets the subtest's name in front (below the
 * wrappers). A failed subtest with no failure inside (a plan mismatch, say) is a failure itself.
 */
const closeSubtest = (
  scan: Scan,
  name: string,
  depth: number,
  failed: boolean
): void => {
  let inside = 0;
  for (const failure of scan.failures) {
    if (failure.depth > depth) {
      inside += 1;
      failure.depth = depth;
      if (depth >= BODY_DEPTH) {
        failure.path.unshift(name);
      }
    }
  }
  if (failed && inside === 0 && depth >= BODY_DEPTH) {
    scan.failures.push({ depth, path: [name] });
  }
};

const noteResult = (scan: Scan, rest: string, depth: number): void => {
  const result = RESULT.exec(rest);
  if (!result) {
    return;
  }
  const failed = result.groups?.not !== undefined && !TODO.test(rest);
  scan.topLevelFailure ||= failed && depth === 0;
  const name =
    (result.groups?.name ?? "").replace(DIRECTIVE, "").trim() || rest;
  // A subtest's own result follows its deeper-indented body; a leaf assertion's does not.
  if (scan.previousIndent > depth) {
    closeSubtest(scan, name, depth, failed);
  } else if (failed) {
    scan.failures.push({ depth, path: [name] });
  }
};

/** Folds one TAP line into the scan. */
const scanLine = (scan: Scan, raw: string): void => {
  const { indent = "", rest = "" } = LINE.exec(raw)?.groups ?? {};
  const depth = indent.length;
  noteSkip(scan, rest, depth);
  const message = EXCEPTION.exec(rest)?.groups?.message;
  if (message) {
    scan.exceptions.push(message.trim().replace(THROWN_AT, ""));
  }
  noteResult(scan, rest, depth);
  if (RESULT.test(rest) || rest.startsWith("1..")) {
    scan.previousIndent = depth;
  }
};

/**
 * Each failed assertion once, named by the subtests it sits in below the test body and its own
 * name (`outer > inner > assertion`), then each exception (`exception: <message>`).
 */
const failedAssertions = (scan: Scan): string[] => [
  ...new Set([
    ...scan.failures.map(({ path }) => path.join(" > ")),
    ...scan.exceptions.map((message) => `exception: ${message}`),
  ]),
];

const failureText = (failures: string[], exitCode: number): string =>
  failures.length > 0
    ? failures
        .slice(0, MAX_FAILURES)
        .map((failure) =>
          failure.startsWith("exception: ") ? failure : `failed: ${failure}`
        )
        .join("; ")
    : `exited with code ${exitCode}`;

/**
 * The outcome of one suite test file from its TAP output (stdout and stderr merged) and exit
 * code. A non-zero exit or a top-level `not ok` fails it; otherwise a whole-body skip skips it;
 * otherwise it passes. A failure lists every failed assertion and exception in `failures` (what
 * the table pins), and its error names the first few.
 */
export const parseTap = (output: string, exitCode: number): ActualResult => {
  const scan: Scan = {
    exceptions: [],
    failures: [],
    previousIndent: 0,
    skipReason: undefined,
    topLevelFailure: false,
  };
  for (const raw of output.split("\n")) {
    scanLine(scan, raw);
  }
  if (scan.topLevelFailure || exitCode !== 0) {
    const failures = failedAssertions(scan);
    return {
      error: failureText(failures, exitCode),
      failures,
      required: true,
      status: "fail",
    };
  }
  if (scan.skipReason !== undefined) {
    return { error: scan.skipReason, required: true, status: "skip" };
  }
  return { required: true, status: "pass" };
};

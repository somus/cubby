/** A test outcome as the suite reports it. */
export type Outcome = "pass" | "fail" | "skip";

/**
 * `"pass"`, or a non-pass with the reason it is expected. A failure also pins `failing`, the
 * failed assertions the suite reports for it, when the suite reports them, so a new failure inside
 * an already failing test is a difference too.
 */
export type Expectation =
  | "pass"
  | { result: Exclude<Outcome, "pass">; reason: string; failing?: string[] };

/**
 * The checked-in expected results, in the style of Stalwart's `expected.rs`: per auth mode, each
 * test id maps to its expected outcome. `commit` pins the suite revision the table was made against.
 */
export interface ExpectedTable {
  suite: string;
  commit: string;
  modes: Record<string, Record<string, Expectation>>;
  /**
   * Per-target overrides of `modes`, for a target other than `local` (`wrangler dev`): target, then
   * mode, then test id. Each override pins the outcome on that target and why it differs there; a
   * test without one is expected as `modes` pins it.
   */
  targets?: Record<string, Record<string, Record<string, Override>>>;
}

/** A per-target outcome: always with the reason the target differs, a pass included. */
export interface Override {
  result: Outcome;
  reason: string;
  failing?: string[];
}

export interface ActualResult {
  status: Outcome;
  required: boolean;
  error?: string;
  /** For a failure, every failed assertion, when the suite reports them (the table pins these). */
  failures?: string[];
}

export interface Difference {
  testId: string;
  expected: Outcome | "absent";
  actual: Outcome | "absent";
  error?: string;
  /** Failed assertions the table does not pin, for a failure the table expects. */
  newlyFailing?: string[];
  /** Pinned failed assertions the run no longer reports. */
  noLongerFailing?: string[];
}

/** Placeholder reason `--update` writes for a non-pass nobody has explained yet. */
const UNTRIAGED = "UNTRIAGED";

const OUTCOMES = new Set<string>(["pass", "fail", "skip"]);

export const isOutcome = (value: unknown): value is Outcome =>
  typeof value === "string" && OUTCOMES.has(value);

const expectedOutcome = (expectation: Expectation): Outcome =>
  expectation === "pass" ? "pass" : expectation.result;

const isExpectation = (value: unknown): value is Expectation => {
  if (value === "pass") {
    return true;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { result, reason, failing } = value as Record<string, unknown>;
  const failingOk =
    failing === undefined ||
    (result === "fail" &&
      Array.isArray(failing) &&
      failing.every((name) => typeof name === "string"));
  return (
    (result === "fail" || result === "skip") &&
    typeof reason === "string" &&
    reason.trim() !== "" &&
    failingOk
  );
};

const isOverride = (value: unknown): value is Override => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { result, reason, failing } = value as Record<string, unknown>;
  return (
    isOutcome(result) &&
    typeof reason === "string" &&
    reason.trim() !== "" &&
    (failing === undefined ||
      (result === "fail" &&
        Array.isArray(failing) &&
        failing.every((name) => typeof name === "string")))
  );
};

const checkOverrides = (targets: unknown): void => {
  if (targets === undefined) {
    return;
  }
  if (typeof targets !== "object" || targets === null) {
    throw new Error("targets must map target to mode to test id");
  }
  for (const [target, modes] of Object.entries(targets)) {
    for (const [mode, entries] of Object.entries(
      (modes ?? {}) as Record<string, unknown>
    )) {
      for (const [testId, override] of Object.entries(
        (entries ?? {}) as Record<string, unknown>
      )) {
        if (!isOverride(override)) {
          throw new Error(
            `${target} ${mode} ${testId}: expected { result: "pass" | "fail" | "skip", reason, failing?: string[] } (failing only for "fail")`
          );
        }
      }
    }
  }
};

export const parseTable = (text: string): ExpectedTable => {
  const value = JSON.parse(text) as Partial<ExpectedTable>;
  if (
    typeof value.suite !== "string" ||
    typeof value.commit !== "string" ||
    !/^[0-9a-f]{40}$/u.test(value.commit) ||
    typeof value.modes !== "object" ||
    value.modes === null
  ) {
    throw new Error(
      "The expected table needs suite, a 40-hex commit and modes"
    );
  }
  for (const [mode, entries] of Object.entries(value.modes)) {
    for (const [testId, expectation] of Object.entries(entries)) {
      if (!isExpectation(expectation)) {
        throw new Error(
          `${mode} ${testId}: expected "pass" or { result: "fail" | "skip", reason, failing?: string[] } (failing only for "fail")`
        );
      }
    }
  }
  checkOverrides(value.targets);
  return value as ExpectedTable;
};

const fromOverride = ({ failing, reason, result }: Override): Expectation =>
  result === "pass"
    ? "pass"
    : { reason, result, ...(failing === undefined ? {} : { failing }) };

/** The entries a run on `target` in `mode` is compared with: the mode's pins, then the target's overrides. */
export const expectedFor = (
  table: ExpectedTable,
  target: string,
  mode: string
): Record<string, Expectation> => {
  const overrides = table.targets?.[target]?.[mode] ?? {};
  return {
    ...table.modes[mode],
    ...Object.fromEntries(
      Object.entries(overrides).map(([testId, override]) => [
        testId,
        fromOverride(override),
      ])
    ),
  };
};

/** One entry in its stable form: reason, result, then the failing assertions sorted. */
const formatExpectation = (expectation: Expectation): Expectation => {
  if (expectation === "pass") {
    return expectation;
  }
  const { failing, reason, result } = expectation;
  return {
    reason,
    result,
    ...(failing === undefined ? {} : { failing: failing.toSorted() }),
  };
};

const sortedKeys = <T>(record: Record<string, T>, each: (value: T) => T) =>
  Object.fromEntries(
    Object.keys(record)
      .toSorted()
      .map((key) => [key, each(record[key] as T)])
  );

const formatOverride = ({ failing, reason, result }: Override): Override => ({
  reason,
  result,
  ...(failing === undefined ? {} : { failing: failing.toSorted() }),
});

/** Stable text: test ids sorted, two-space JSON (one failing assertion per line), trailing newline. */
export const formatTable = (table: ExpectedTable): string => {
  const modes: ExpectedTable["modes"] = {};
  for (const mode of Object.keys(table.modes).toSorted()) {
    const entries = table.modes[mode] ?? {};
    modes[mode] = Object.fromEntries(
      Object.keys(entries)
        .toSorted()
        .map((testId) => [
          testId,
          formatExpectation(entries[testId] as Expectation),
        ])
    );
  }
  const targets =
    table.targets === undefined
      ? {}
      : {
          targets: sortedKeys(table.targets, (byMode) =>
            sortedKeys(byMode, (entries) => sortedKeys(entries, formatOverride))
          ),
        };
  return `${JSON.stringify({ ...table, modes, ...targets }, null, 2)}\n`;
};

/** Failed assertions in `actual` but not in `pinned`. */
const missingFrom = (pinned: string[], actual: string[]): string[] => {
  const known = new Set(pinned);
  return [...new Set(actual)].filter((name) => !known.has(name)).toSorted();
};

/**
 * How the run's failed assertions differ from the pinned ones, for a test that fails as the
 * table expects. Nothing when the suite does not report assertions or the table pins none yet.
 */
const assertionChanges = (
  want: Expectation | undefined,
  got: ActualResult | undefined
): Pick<Difference, "newlyFailing" | "noLongerFailing"> | undefined => {
  if (
    want === undefined ||
    want === "pass" ||
    want.result !== "fail" ||
    got?.status !== "fail" ||
    got.failures === undefined
  ) {
    return undefined;
  }
  const pinned = want.failing ?? [];
  const newlyFailing = missingFrom(pinned, got.failures);
  const noLongerFailing = missingFrom(got.failures, pinned);
  return newlyFailing.length > 0 || noLongerFailing.length > 0
    ? { newlyFailing, noLongerFailing }
    : undefined;
};

/**
 * Every test whose actual outcome differs from the table, including tests the table lacks and
 * table entries the run did not report, and every expected failure whose failed assertions differ
 * from the pinned `failing` set. With `partial` (a filtered run) entries the run did not report
 * are not differences.
 */
export const compareMode = (
  expected: Record<string, Expectation>,
  actual: Map<string, ActualResult>,
  partial = false
): Difference[] => {
  const differences: Difference[] = [];
  const ids = new Set([...Object.keys(expected), ...actual.keys()]);
  for (const testId of [...ids].toSorted()) {
    const want = expected[testId];
    const got = actual.get(testId);
    if (!got && partial) {
      continue;
    }
    const wanted = want === undefined ? "absent" : expectedOutcome(want);
    const status = got?.status ?? "absent";
    const changes = assertionChanges(want, got);
    if (wanted !== status || changes) {
      differences.push({
        actual: status,
        expected: wanted,
        testId,
        ...(got?.error ? { error: got.error } : {}),
        ...changes,
      });
    }
  }
  return differences;
};

/** Whether two lists name the same failed assertions. */
const sameAssertions = (a: string[], b: string[]): boolean =>
  missingFrom(a, b).length === 0 && missingFrom(b, a).length === 0;

/** The table entry for a non-pass from a full run, given the entry it replaces. */
const updateEntry = (
  previous: Expectation | undefined,
  got: ActualResult & { status: Exclude<Outcome, "pass"> }
): Expectation => {
  const failing =
    got.status === "fail" && got.failures !== undefined
      ? { failing: got.failures.toSorted() }
      : {};
  if (previous === undefined || expectedOutcome(previous) !== got.status) {
    return {
      reason: `${UNTRIAGED}: ${got.error ?? "no error reported"}`,
      result: got.status,
      ...failing,
    };
  }
  if (previous === "pass") {
    return previous;
  }
  // The first run that reports assertions for an entry pins them under its reason as it stands.
  if (
    previous.failing === undefined ||
    failing.failing === undefined ||
    sameAssertions(previous.failing, failing.failing)
  ) {
    return { reason: previous.reason, result: previous.result, ...failing };
  }
  const was = previous.reason.startsWith(UNTRIAGED)
    ? ""
    : `; the reason was: ${previous.reason}`;
  return {
    reason: `${UNTRIAGED}: the failed assertions changed (now failing: ${missingFrom(previous.failing, failing.failing).join(", ") || "none new"}; no longer failing: ${missingFrom(failing.failing, previous.failing).join(", ") || "none"})${was}`,
    result: previous.result,
    ...failing,
  };
};

/**
 * The mode's entries rewritten from a full run. A test whose outcome and failed assertions are
 * unchanged keeps its reason; a new non-pass, or a failure whose failed assertions changed, gets an
 * `UNTRIAGED` reason carrying the suite's error, to be replaced by hand.
 */
export const updateMode = (
  expected: Record<string, Expectation>,
  actual: Map<string, ActualResult>
): Record<string, Expectation> => {
  const next: Record<string, Expectation> = {};
  for (const [testId, got] of actual) {
    next[testId] =
      got.status === "pass"
        ? "pass"
        : updateEntry(expected[testId], { ...got, status: got.status });
  }
  return next;
};

/**
 * A target's overrides for one mode rewritten from a full run there: a test whose outcome and failed
 * assertions match the mode's pins needs none; one that differs keeps its override's reason while
 * the override still says what happened, and otherwise gets an `UNTRIAGED` reason.
 */
export const updateOverrides = (
  pins: Record<string, Expectation>,
  overrides: Record<string, Override>,
  actual: Map<string, ActualResult>
): Record<string, Override> => {
  const next: Record<string, Override> = {};
  for (const [testId, got] of actual) {
    const failing =
      got.status === "fail" && got.failures !== undefined
        ? { failing: got.failures.toSorted() }
        : {};
    const pin = pins[testId];
    if (
      pin !== undefined &&
      compareMode({ [testId]: pin }, new Map([[testId, got]])).length === 0
    ) {
      continue;
    }
    const previous = overrides[testId];
    const kept =
      previous !== undefined &&
      compareMode(
        { [testId]: fromOverride(previous) },
        new Map([[testId, got]])
      ).length === 0;
    next[testId] = {
      reason: kept
        ? previous.reason
        : `${UNTRIAGED}: ${got.error ?? `${got.status} on this target`}`,
      result: got.status,
      ...failing,
    };
  }
  return next;
};

/** Entries still carrying the `UNTRIAGED` placeholder, overrides included. */
export const untriaged = (table: ExpectedTable): string[] => [
  ...Object.entries(table.modes).flatMap(([mode, entries]) =>
    Object.entries(entries)
      .filter(
        ([, expectation]) =>
          expectation !== "pass" && expectation.reason.startsWith(UNTRIAGED)
      )
      .map(([testId]) => `${mode} ${testId}`)
  ),
  ...Object.entries(table.targets ?? {}).flatMap(([target, byMode]) =>
    Object.entries(byMode).flatMap(([mode, entries]) =>
      Object.entries(entries)
        .filter(([, override]) => override.reason.startsWith(UNTRIAGED))
        .map(([testId]) => `${target} ${mode} ${testId}`)
    )
  ),
];

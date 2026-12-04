// Reading BENCH_RESULT lines and comparing them with the baseline, for scripts/bench-all.ts.

export interface Result {
  ms: number;
  rowsRead?: number;
  rowsWritten?: number;
  statements?: number;
  r2Ops?: number;
  /** A session's writes to its client, and their bytes. */
  outputWrites?: number;
  outputBytes?: number;
}

/** The counts a case may report; each is compared with the baseline the same way. */
const COUNTS = [
  "outputBytes",
  "outputWrites",
  "r2Ops",
  "rowsRead",
  "rowsWritten",
  "statements",
] as const;

export interface Baseline {
  emails: string;
  results: Record<string, Result>;
}

/** A count may grow this much before a run fails. */
const COUNT_TOLERANCE = 0.05;
/** Time may grow this much, and by more than TIME_FLOOR_MS, before a run warns. */
const TIME_TOLERANCE = 0.2;
const TIME_FLOOR_MS = 10;

const median = (values: number[]): number => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

/** Repeated runs of a case: the median time, and the largest count (counts should not vary). */
const summarise = (runs: Result[]): Result => {
  const largest = (key: (typeof COUNTS)[number]) => {
    const values = runs.flatMap((run) => run[key] ?? []);
    return values.length > 0 ? { [key]: Math.max(...values) } : {};
  };
  return {
    ms: Math.round(median(runs.map((run) => run.ms)) * 10) / 10,
    ...largest("outputBytes"),
    ...largest("outputWrites"),
    ...largest("r2Ops"),
    ...largest("rowsRead"),
    ...largest("rowsWritten"),
    ...largest("statements"),
  };
};

/** Every case the benches reported in `output`, its runs summarised. */
export const collect = (output: string): Record<string, Result> => {
  const runs = new Map<string, Result[]>();
  for (const match of output.matchAll(/BENCH_RESULT (?<json>\{.*\})/gu)) {
    const { name, ...result } = JSON.parse(
      match.groups?.json ?? "{}"
    ) as Result & {
      name: string;
    };
    runs.set(name, [...(runs.get(name) ?? []), result]);
  }
  return Object.fromEntries(
    [...runs].map(([name, list]) => [name, summarise(list)])
  );
};

const grewCounts = (name: string, now: Result, then: Result): string[] =>
  COUNTS.flatMap((key) => {
    const [value, base] = [now[key] ?? 0, then[key] ?? 0];
    return then[key] !== undefined && value > base * (1 + COUNT_TOLERANCE)
      ? [`${name}: ${key} ${value}, baseline ${base}`]
      : [];
  });

const slower = (now: Result, then: Result): boolean =>
  now.ms > then.ms * (1 + TIME_TOLERANCE) && now.ms - then.ms > TIME_FLOOR_MS;

/** Regressions fail the run; slower times and new cases are warnings. */
export const compare = (
  baseline: Baseline,
  results: Record<string, Result>
) => {
  const regressions: string[] = [];
  const warnings: string[] = [];
  for (const [name, then] of Object.entries(baseline.results)) {
    const now = results[name];
    if (!now) {
      regressions.push(`${name}: in the baseline but not measured`);
      continue;
    }
    regressions.push(...grewCounts(name, now, then));
    if (slower(now, then)) {
      warnings.push(`${name}: ${now.ms} ms, baseline ${then.ms} ms`);
    }
  }
  for (const name of Object.keys(results)) {
    if (!(name in baseline.results)) {
      warnings.push(`${name}: not in the baseline (--update adds it)`);
    }
  }
  return { regressions, warnings };
};

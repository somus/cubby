import type { ActualResult } from "./table";

/** One test's line as it finishes, so a run that crawls shows it: `<label> 12/166 <id>: pass (4 s)`. */
export const progressLine = (
  label: string,
  done: number,
  total: number,
  testId: string,
  result: ActualResult,
  seconds: number
): string => {
  const error = result.error?.split("\n")[0];
  const reason = result.status === "pass" || !error ? "" : ` ${error}`;
  return `${label} ${done}/${total} ${testId}: ${result.status}${reason} (${Math.round(seconds)} s)`;
};

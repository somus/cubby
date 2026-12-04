import type { AccountSettings } from "../contracts";
import type { MetricOutcomes } from "../metrics/points";

/** SQLite's `SQLITE_FULL`: the Durable Object reached its storage limit. */
export const storageFull = (error: unknown): boolean =>
  error instanceof Error &&
  /SQLITE_FULL|database or disk is full/u.test(error.message);

/** The quota limits a usage change rose through, soft before hard. */
export const quotaCrossings = (
  settings: Pick<AccountSettings, "quotaSoftBytes" | "quotaHardBytes">,
  before: number,
  after: number
): MetricOutcomes["quotaCrossings"][] =>
  (
    [
      ["soft", settings.quotaSoftBytes],
      ["hard", settings.quotaHardBytes],
    ] as const
  )
    .filter(([, limit]) => before <= limit && after > limit)
    .map(([outcome]) => outcome);

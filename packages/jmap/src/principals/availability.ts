// Principal/getAvailability's arguments and response (JMAP Calendars §2.2). The edge answers the
// method from the target's Account (ADR 0031); this checks what a client sent and the window's
// length, and writes the BusyPeriods.
import { DAY_MS, formatUtc, parseUtc } from "@cubby/calendar";
import { Result } from "@cubby/result";
import type { BusyPeriod } from "@cubby/store";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args } from "../core/types";
import { Id, parseArgs } from "../mail/common";

export const PRINCIPALS_AVAILABILITY =
  "urn:ietf:params:jmap:principals:availability";

/** `maxAvailabilityDuration` (§1.5.2): two months, the longest window Bulwark's month view needs. */
export const MAX_AVAILABILITY_DAYS = 62;
export const MAX_AVAILABILITY_DURATION = `P${MAX_AVAILABILITY_DAYS}D`;

const UTCDateTime = z
  .string()
  .refine((value) => parseUtc(value) !== null, "must be a UTCDateTime");

const AvailabilityArgs = z.object({
  accountId: Id,
  // Accepted and never acted on: no event details are returned (docs/jmap-conformance.md FB1).
  eventProperties: z.array(z.string()).nullable().optional(),
  id: Id,
  showDetails: z.boolean().optional(),
  utcEnd: UTCDateTime,
  utcStart: UTCDateTime,
});

/** The window asked for, as epoch milliseconds [utcStart, utcEnd). */
interface AvailabilityWindow {
  id: string;
  utcStart: number;
  utcEnd: number;
}

/** The call's Principal and window; `tooLarge` past `maxAvailabilityDuration`. */
export const availabilityArgs = (
  args: Args
): Result<AvailabilityWindow, JmapError> =>
  parseArgs(AvailabilityArgs, args).andThen(({ id, utcStart, utcEnd }) => {
    const start = parseUtc(utcStart) ?? 0;
    const end = parseUtc(utcEnd) ?? 0;
    if (end < start) {
      return Result.err(
        jmapError("invalidArguments", "utcEnd is before utcStart")
      );
    }
    if (end - start > MAX_AVAILABILITY_DAYS * DAY_MS) {
      return Result.err(
        jmapError(
          "tooLarge",
          `at most ${MAX_AVAILABILITY_DURATION} (maxAvailabilityDuration)`
        )
      );
    }
    return Result.ok({ id, utcEnd: end, utcStart: start });
  });

/**
 * The response's `list`: each BusyPeriod with `event` and `accountId` null, as every one is here
 * (docs/jmap-conformance.md FB1).
 */
export const availabilityList = (
  periods: readonly BusyPeriod[]
): Record<string, unknown>[] =>
  periods.map((period) => ({
    accountId: null,
    busyStatus: period.busyStatus,
    event: null,
    utcEnd: formatUtc(period.utcEnd),
    utcStart: formatUtc(period.utcStart),
  }));

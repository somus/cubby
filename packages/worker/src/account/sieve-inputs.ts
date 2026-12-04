// What a Sieve script that tests `:mime :anychild` (RFC 5703) examines beyond the record: every
// MIME entity's header fields. Read from the message object before the delivery transaction opens,
// as the spam inputs are; bounded, and never failing the message.
import { readPartHeaders } from "@cubby/mime";
import type { RangeStream } from "@cubby/mime";
import type { DeliveryRecord } from "@cubby/model";
import type { PartField } from "@cubby/sieve";

import { deadline } from "./dqs";

/** A slow read leaves the script the message header alone, as a slow ZIP listing lists nothing. */
const PART_HEADER_BUDGET_MS = 2000;

/**
 * At most 2 MiB in at most 32 ranges: leaf bodies of 64 KiB and more are skipped, the 31 largest
 * of them, so a message of many mid-size attachments costs ranges, not their bytes. Email/get reads
 * with readPartHeaders' defaults.
 */
const SIEVE_READ = {
  maxBytes: 2 * 1024 * 1024,
  ranges: { maxRanges: 32, skipAtLeast: 64 * 1024 },
};

/**
 * Every entity's header fields in the order they appear, the message's own first. Null when the
 * read fails, would pass `SIEVE_READ` or the deadline, which aborts it: the run then examines the
 * message header only, with a warning, and the reason is logged.
 */
export const sievePartHeaders = async (
  record: DeliveryRecord,
  read: RangeStream,
  requestId: string
): Promise<PartField[][] | null> => {
  const controller = new AbortController();
  const budget = deadline<"late">(PART_HEADER_BUDGET_MS, "late", () =>
    controller.abort()
  );
  const skipped = (reason: string): null => {
    console.warn(
      JSON.stringify({ outcome: "sievePartHeadersSkipped", reason, requestId })
    );
    return null;
  };
  try {
    const headers = await Promise.race([
      readPartHeaders(record.bodyStructure, record.size, read, {
        containers: true,
        signal: controller.signal,
        ...SIEVE_READ,
      }),
      budget.expired,
    ]);
    return headers instanceof Map ? [...headers.values()] : skipped(headers);
  } catch {
    return skipped("failed");
  } finally {
    budget.cancel();
  }
};

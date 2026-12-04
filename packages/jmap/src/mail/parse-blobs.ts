// What the /parse methods over blobs share (MDN/parse, CalendarEvent/parse): at most so many
// blobIds a call, one blob read at a time, and each result in `parsed`, `notFound` or
// `notParsable`, each null when empty.
import { Result } from "@cubby/result";

import { overBudget } from "../core/budget";
import { jmapError } from "../core/errors";
import type { BlobAccess, MethodContext, MethodResult } from "../core/types";
import { resolveId } from "./common";

/** One blob's parse: its result, or which list it goes in. */
export type BlobParse<T> = T | "notFound" | "notParsable";

/**
 * Parses each of `blobIds` with `parseOne`, one after another; a `#creationId` names a blob
 * uploaded earlier in the request (RFC 8620 §5.3). Each result is counted against the call's
 * Response budget as it is made, and the call is `requestTooLarge` once they pass it
 * (docs/jmap-conformance.md item Q8), before any further blob is read.
 */
export const parseBlobs = async <T>(
  ctx: MethodContext,
  blobIds: readonly string[],
  max: number,
  parseOne: (blobs: BlobAccess, blobId: string) => Promise<BlobParse<T>>
): Promise<MethodResult> => {
  if (blobIds.length > max) {
    return Result.err(
      jmapError("requestTooLarge", `at most ${max} blobIds per call`)
    );
  }
  const { blobs } = ctx;
  if (!blobs) {
    return Result.err(
      jmapError("serverFail", "the blob reader is not configured")
    );
  }
  const budget = ctx.responseBudget;
  let spent = 0;
  const results: [string, BlobParse<T>][] = [];
  for (const id of blobIds) {
    const blobId = resolveId(ctx, id);
    // oxlint-disable-next-line no-await-in-loop -- one blob at a time is read, within the budget
    const result = blobId === null ? "notFound" : await parseOne(blobs, blobId);
    spent += budget ? budget.size(result) : 0;
    if (budget && spent > budget.remaining) {
      return Result.err(overBudget());
    }
    results.push([id, result]);
  }
  const listed = (kind: "notFound" | "notParsable") => {
    const ids = results.flatMap(([id, result]) =>
      result === kind ? [id] : []
    );
    return ids.length > 0 ? ids : null;
  };
  const parsed = results.filter(
    (entry): entry is [string, T] =>
      entry[1] !== "notFound" && entry[1] !== "notParsable"
  );
  return Result.ok({
    accountId: ctx.accountId,
    notFound: listed("notFound"),
    notParsable: listed("notParsable"),
    parsed: parsed.length > 0 ? Object.fromEntries(parsed) : null,
  });
};

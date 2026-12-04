// CalendarEvent/parse (JMAP Calendars 5.13): iCalendar blobs as CalendarEvents, mapped by
// @cubby/calendar (ADR 0027).
import { parseEvents } from "@cubby/calendar";
import { z } from "zod";

import { sizeAtMost } from "../core/buffered";
import type {
  Args,
  BlobAccess,
  MethodContext,
  MethodResult,
} from "../core/types";
import { BlobRef, Id, parseArgs } from "../mail/common";
import { parseBlobs } from "../mail/parse-blobs";

/** The most blobs one call parses, and the largest it reads (docs/jmap-conformance.md item CAL14). */
const MAX_PARSE = 50;
const MAX_PARSE_BYTES = 1024 * 1024;

const ParseArgs = z.object({
  accountId: Id,
  blobIds: z.array(BlobRef),
  properties: z.array(z.string()).nullable().optional(),
});

/** JMAP's own properties, which a parsed event has as null when asked for (5.13). */
const METADATA = new Set([
  "id",
  "baseEventId",
  "calendarIds",
  "isDraft",
  "isOrigin",
]);

const decoder = new TextDecoder();

/** One blob's events, or which list it goes in: too large to read counts as not parsable. */
const parseBlob = async (
  blobs: BlobAccess,
  blobId: string
): Promise<Record<string, unknown>[] | "notFound" | "notParsable"> => {
  const bound = await sizeAtMost(blobs, blobId);
  if (bound === null) {
    return "notFound";
  }
  if (bound !== undefined && bound > MAX_PARSE_BYTES) {
    return "notParsable";
  }
  const bytes = await blobs.read(blobId);
  if (bytes === null) {
    return "notFound";
  }
  if (bytes.length > MAX_PARSE_BYTES) {
    return "notParsable";
  }
  return parseEvents(decoder.decode(bytes)) ?? "notParsable";
};

const project = (
  event: Record<string, unknown>,
  properties: readonly string[] | null | undefined
): Record<string, unknown> => {
  if (!properties) {
    return event;
  }
  return Object.fromEntries(
    properties.flatMap((name): [string, unknown][] => {
      if (METADATA.has(name)) {
        return [[name, null]];
      }
      return event[name] === undefined ? [] : [[name, event[name]]];
    })
  );
};

export const calendarEventParse = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(ParseArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { blobIds, properties } = parsed.value;
  return await parseBlobs(ctx, blobIds, MAX_PARSE, async (blobs, blobId) => {
    // A caller with shares alone reads no blob of the Account: nothing they see names one, as
    // event attachments by blobId are refused (CAL4, ADR 0031).
    if (ctx.sharesOnly === true) {
      return "notFound";
    }
    const events = await parseBlob(blobs, blobId);
    return typeof events === "string"
      ? events
      : events.map((event) => project(event, properties));
  });
};

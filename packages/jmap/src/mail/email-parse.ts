// Email/parse (RFC 8621 §4.9): renders Emails from blobs without storing them. A blob past the
// buffered limit, up to MAX_STREAMED, is parsed from one streamed read and its body values read in
// ranges, so it is never held (ADR 0015,
// docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
import {
  allPartHeaders,
  decodePartBlobId,
  deliveryParser,
  encodePartBlobId,
  parseDelivery,
} from "@cubby/mime";
import type { HeaderField } from "@cubby/mime";
import type { DeliveryRecord } from "@cubby/model";
import { Result } from "@cubby/result";
import { z } from "zod";

import { StreamDeadlineError, withinDeadline } from "../core/blob-errors";
import type { Deadline } from "../core/blob-errors";
import {
  MAX_BUFFERED,
  MAX_STREAMED,
  readSized,
  sizeAtMost,
  STREAMED_PER_CALL,
} from "../core/buffered";
import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import {
  admits,
  knownParts,
  parseAllowance,
  parseBound,
} from "../core/parse-allowance";
import type {
  Args,
  BlobAccess,
  MethodContext,
  MethodResult,
} from "../core/types";
import {
  BlobRef,
  Id,
  parseArgs,
  resolveId,
  UnsignedInt,
  utcDate,
} from "./common";
import { BODY_VALUES_BUDGET, bodyOptions } from "./email-get";
import {
  checkProperties,
  DEFAULT_BODY_PROPERTIES,
  renderEmail,
  rendersPartHeaders,
  spendBodyValues,
} from "./email-render";
import type { EmailSource } from "./email-render";
import { tooLarge } from "./email-store";
import { shareeHidesBlob } from "./sharing";

const PARSE_DEFAULT = [
  "messageId",
  "inReplyTo",
  "references",
  "sender",
  "from",
  "to",
  "cc",
  "bcc",
  "replyTo",
  "subject",
  "sentAt",
  "hasAttachment",
  "preview",
  "bodyValues",
  "textBody",
  "htmlBody",
  "attachments",
];

const ParseArgs = z.object({
  accountId: Id,
  blobIds: z.array(BlobRef),
  bodyProperties: z.array(z.string()).nullable().optional(),
  fetchAllBodyValues: z.boolean().optional(),
  fetchHTMLBodyValues: z.boolean().optional(),
  fetchTextBodyValues: z.boolean().optional(),
  maxBodyValueBytes: UnsignedInt.optional(),
  properties: z.array(z.string()).nullable().optional(),
});

/**
 * Where the parts of a parsed blob sit in a stored message, so they get part blobIds: a whole
 * message (`b<hash>`) at offset 0, or an unencoded attached message (`p...7bit|8bit`) at its offset.
 * Other blobs (Uploads, encoded parts) have no addressable parts.
 */
const partBase = (blobId: string): { hash: string; offset: number } | null => {
  if (blobId.startsWith("b")) {
    return { hash: blobId.slice(1), offset: 0 };
  }
  const part = decodePartBlobId(blobId);
  if (part && (part.encoding === "7bit" || part.encoding === "8bit")) {
    return { hash: part.hash, offset: part.offset };
  }
  return null;
};

/** An EmailSource over a parsed blob of `size` bytes, its part bytes and headers read by `reads`. */
const sourceOf = (
  blobId: string,
  record: DeliveryRecord,
  size: number,
  reads: Pick<EmailSource, "partHeaders" | "readPart">
): EmailSource => {
  const base = partBase(blobId);
  return {
    bodyStructure: record.bodyStructure,
    hasAttachment: record.hasAttachment,
    headerBlock: record.headerBlock,
    metadata: {
      blobId,
      id: null,
      keywords: null,
      mailboxIds: null,
      receivedAt: null,
      size,
      threadId: null,
    },
    partBlobId: (part) =>
      base === null
        ? null
        : encodePartBlobId(base.hash, {
            ...part,
            offset: base.offset + part.offset,
          }),
    preview: record.preview,
    typed: record,
    ...reads,
  };
};

/** An EmailSource over raw bytes: parseDelivery never fails, so notParsable stays empty. */
const parsedSource = (
  blobId: string,
  raw: Uint8Array,
  now: number
): EmailSource =>
  sourceOf(
    blobId,
    parseDelivery(raw, { from: null, to: null }, "", utcDate(now), {
      trustAuth: false,
    }),
    raw.length,
    {
      partHeaders: () => Promise.resolve(allPartHeaders(raw)),
      readPart: (part, offset, length) => {
        const start = part.offset + Math.min(offset, part.length);
        const end = part.offset + Math.min(offset + length, part.length);
        return Promise.resolve(raw.subarray(start, end));
      },
    }
  );

/**
 * Where a streamed blob's bytes can be read in ranges: a whole object from its start, or an
 * unencoded part within its message. Null for an encoded part, whose parts sit in decoded bytes.
 */
const rangeBase = (
  blobId: string
): { blobId: string; offset: number } | null => {
  const part = decodePartBlobId(blobId);
  if (!part) {
    return { blobId, offset: 0 };
  }
  return part.encoding === "7bit" || part.encoding === "8bit"
    ? { blobId: `b${part.hash}`, offset: part.offset }
    : null;
};

/** How one Email/parse call streams: its clock and whether it renders part headers. */
interface ParseStreaming {
  now: () => number;
  headers: boolean;
}

/**
 * Where a blob streams from: one past the buffered limit, up to MAX_STREAMED, whose bytes can be read
 * in ranges, when the blob access can stream. Null for any other, which is read whole or refused.
 */
const streamBase = (
  blobs: BlobAccess,
  blobId: string,
  bound: number | null | undefined
): { blobId: string; offset: number } | null =>
  typeof bound === "number" &&
  bound > MAX_BUFFERED &&
  bound <= MAX_STREAMED &&
  blobs.open
    ? rangeBase(blobId)
    : null;

/** Pushes one streamed read through `parser`, each chunk within the deadline; past it the read is cancelled. */
const pushWithin = async (
  stream: ReadableStream<Uint8Array>,
  parser: { push: (chunk: Uint8Array) => void },
  deadline: Deadline
): Promise<number> => {
  const reader = stream.getReader();
  let pushed = 0;
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one chunk at a time, in order
      const chunk = await deadline.within(reader.read());
      if (chunk.done) {
        return pushed;
      }
      pushed += chunk.value.length;
      parser.push(chunk.value);
    }
  } catch (error) {
    void Promise.allSettled([reader.cancel(error)]);
    throw error;
  }
};

/**
 * An EmailSource over a blob of about `size` bytes past the buffered limit: one streamed read
 * through the delivery parser, which also collects the part headers when the call renders them,
 * and each body value read in a range of the blob, every read within `deadline`. Null when the
 * blob is missing.
 */
const streamedSource = async (
  open: NonNullable<BlobAccess["open"]>,
  blob: { id: string; size: number; base: { blobId: string; offset: number } },
  streaming: ParseStreaming,
  deadline: Deadline
): Promise<EmailSource | null> => {
  const { base, id: blobId } = blob;
  const stream = await deadline.within(open(blobId));
  if (!stream) {
    return null;
  }
  const headers = new Map<string, HeaderField[]>();
  const parser = deliveryParser(
    { from: null, to: null },
    "",
    utcDate(streaming.now()),
    { trustAuth: false, ...(streaming.headers ? { headers } : {}) }
  );
  const size = await pushWithin(stream, parser, deadline);
  return sourceOf(blobId, parser.end().record, size, {
    partHeaders: () => Promise.resolve(headers),
    readPart: async (part, offset, length) => {
      const start = Math.min(offset, part.length);
      const end = Math.min(offset + length, part.length);
      if (end <= start) {
        return new Uint8Array();
      }
      const range = await deadline.within(
        open(base.blobId, {
          length: end - start,
          offset: base.offset + part.offset + start,
        })
      );
      return range
        ? new Uint8Array(
            await deadline.within(new Response(range).arrayBuffer())
          )
        : null;
    },
  });
};

/** Renders an Email from a parsed blob. */
type Render = (source: EmailSource) => Promise<Record<string, unknown>>;

/**
 * Streams and renders a blob past the buffered limit within its scaled deadline, which covers its
 * open, its one read and the ranged reads of its body values. Null when the blob is missing.
 */
const streamParse = async (
  open: NonNullable<BlobAccess["open"]>,
  blob: { id: string; size: number; base: { blobId: string; offset: number } },
  streaming: ParseStreaming,
  render: Render
): Promise<Result<Record<string, unknown> | null, JmapError>> => {
  try {
    return Result.ok(
      await withinDeadline(blob.size, streaming.now, async (deadline) => {
        const source = await streamedSource(open, blob, streaming, deadline);
        return source && render(source);
      })
    );
  } catch (error) {
    if (error instanceof StreamDeadlineError) {
      return Result.err(jmapError("tooLarge", error.message));
    }
    throw error;
  }
};

/** A requested blob, sized before any is read: `bound` is `sizeAtMost`, null when it cannot be found. */
interface SizedBlob {
  id: string;
  blobId: string | null;
  bound: number | null | undefined;
}

/**
 * Renders one sized blob: one past the buffered limit up to MAX_STREAMED streamed when the blob
 * access can, any other read whole under the buffered limit. Null when it cannot be read; an
 * error when it is not parsed: too large or past its deadline.
 */
const parseOne = async (
  blobs: BlobAccess,
  { blobId, bound }: SizedBlob,
  streaming: ParseStreaming,
  render: Render
): Promise<Result<Record<string, unknown> | null, JmapError>> => {
  if (blobId === null) {
    return Result.ok(null);
  }
  const base = streamBase(blobs, blobId, bound);
  if (base && blobs.open && typeof bound === "number") {
    return streamParse(
      blobs.open,
      { base, id: blobId, size: bound },
      streaming,
      render
    );
  }
  const read = await readSized(blobs, blobId, bound);
  if (read.isErr()) {
    return read;
  }
  return Result.ok(
    read.value &&
      (await render(parsedSource(blobId, read.value, streaming.now())))
  );
};

/** Sizes each requested blob, in order, before any is read. */
const sizeEach = async (
  ctx: MethodContext,
  blobs: BlobAccess,
  requested: readonly string[]
): Promise<SizedBlob[]> => {
  const sized: SizedBlob[] = [];
  for (const id of requested) {
    // A `#creationId` names a blob uploaded earlier in the request (RFC 8620 §5.3).
    const blobId = resolveId(ctx, id);
    sized.push({
      blobId,
      // oxlint-disable-next-line no-await-in-loop -- one size at a time, as the reads go
      bound: blobId === null ? null : await sizeAtMost(blobs, blobId),
      id,
    });
  }
  return sized;
};

/**
 * The method error for a call whose blobs to stream pass `STREAMED_PER_CALL` together, so the client
 * splits it; checked from their sizes before any is read.
 */
const streamedTooMuch = (
  blobs: BlobAccess,
  sized: readonly SizedBlob[]
): Result<void, JmapError> => {
  let streamed = 0;
  for (const { blobId, bound } of sized) {
    if (blobId !== null && streamBase(blobs, blobId, bound)) {
      streamed += bound ?? 0;
    }
  }
  return streamed > STREAMED_PER_CALL
    ? Result.err(
        jmapError(
          "requestTooLarge",
          `one call may stream at most ${STREAMED_PER_CALL} bytes of blobs past ${MAX_BUFFERED} bytes; this one would stream ${streamed}`
        )
      )
    : Result.ok();
};

/** The bounds of the sized blobs the call will read (a blob answered notParsable unread costs nothing), and how many. */
const boundsOf = (
  blobs: BlobAccess,
  sized: readonly SizedBlob[],
  stored: (blobId: string) => number | undefined
): { bound: number; count: number } => {
  let bound = 0;
  let count = 0;
  for (const blob of sized) {
    if (
      blob.blobId !== null &&
      typeof blob.bound === "number" &&
      (blob.bound <= MAX_BUFFERED ||
        streamBase(blobs, blob.blobId, blob.bound) !== null)
    ) {
      bound += parseBound(blob.bound, false, stored(blob.blobId));
      count += 1;
    }
  }
  return { bound, count };
};

/**
 * The method error for a call whose blobs to parse pass, together, what the request may still parse
 * (ADR 0047), so the client splits it; else their bounds are taken from the allowance. Checked
 * from their sizes before any is read, as `streamedTooMuch` is; a blob answered notParsable unread
 * costs nothing.
 */
const parsesTooMuch = (
  ctx: MethodContext,
  blobs: BlobAccess,
  sized: readonly SizedBlob[]
): Result<void, JmapError> => {
  const parses = ctx.parseAllowance ?? parseAllowance();
  // A stored message's parts are known from its Email's structure (`knownParts`).
  const known = ctx.store.storedParts(
    sized.flatMap(({ blobId }) =>
      blobId?.startsWith("b") ? [blobId.slice(1)] : []
    )
  );
  const { bound, count } = boundsOf(blobs, sized, (blobId) => {
    const parts = known.get(blobId.slice(1));
    return blobId.startsWith("b") && parts ? knownParts(parts) : undefined;
  });
  // One blob is parsed whatever its bound when the request has parsed nothing yet (`admits`).
  if (bound > parses.bytes && !(count === 1 && admits(parses, bound))) {
    return Result.err(
      jmapError(
        "requestTooLarge",
        `the request may parse ${parses.bytes} more parse bytes (ADR 0047); these blobs would take ${bound}: split them into separate Requests`
      )
    );
  }
  parses.bytes -= bound;
  return Result.ok();
};

/**
 * Renders each sized blob in order, one at a time: at most one message is held, or streamed. One
 * too large is notParsable, one that cannot be read notFound. Each of the three lists is null when
 * empty (RFC 8621 §4.9).
 */
const parseEach = async (
  blobs: BlobAccess,
  sized: readonly SizedBlob[],
  streaming: ParseStreaming,
  render: Render
) => {
  const outcome = {
    notFound: [] as string[],
    notParsable: [] as string[],
    parsed: {} as Record<string, unknown>,
  };
  for (const blob of sized) {
    // oxlint-disable-next-line no-await-in-loop
    const email = await parseOne(blobs, blob, streaming, render);
    if (email.isErr()) {
      outcome.notParsable.push(blob.id);
    } else if (email.value) {
      outcome.parsed[blob.id] = email.value;
    } else {
      outcome.notFound.push(blob.id);
    }
  }
  return {
    notFound: outcome.notFound.length > 0 ? outcome.notFound : null,
    notParsable: outcome.notParsable.length > 0 ? outcome.notParsable : null,
    parsed: Object.keys(outcome.parsed).length > 0 ? outcome.parsed : null,
  };
};

/** The blobs a sharee may not parse: any but a visible Email's message or its parts (ADR 0033). */
const hiddenBlobs = (
  ctx: MethodContext,
  blobIds: readonly string[]
): string[] => blobIds.filter((blobId) => shareeHidesBlob(ctx, blobId));

/** Email/parse's `notFound` with the blobs a sharee may not parse (`hiddenBlobs`), null if none. */
const withHidden = (
  notFound: string[] | null,
  hidden: readonly string[]
): string[] | null => {
  const all = [...(notFound ?? []), ...hidden];
  return all.length > 0 ? all : null;
};

const emailParse = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(ParseArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  const properties = input.properties ?? PARSE_DEFAULT;
  const options = bodyOptions({
    ...input,
    bodyProperties: input.bodyProperties ?? DEFAULT_BODY_PROPERTIES,
  });
  const { blobs } = ctx;
  if (!blobs) {
    return Result.err(
      jmapError("serverFail", "the blob reader is not configured")
    );
  }
  for (const check of [
    tooLarge(ctx, input.blobIds.length),
    checkProperties(properties, "email"),
    checkProperties(options.bodyProperties, "part"),
  ]) {
    if (check.isErr()) {
      return check;
    }
  }
  const hidden = hiddenBlobs(ctx, input.blobIds);
  const sized = await sizeEach(
    ctx,
    blobs,
    input.blobIds.filter((blobId) => !hidden.includes(blobId))
  );
  const streamed = streamedTooMuch(blobs, sized);
  if (streamed.isErr()) {
    return streamed;
  }
  const parses = parsesTooMuch(ctx, blobs, sized);
  if (parses.isErr()) {
    return parses;
  }
  const budget = { remaining: BODY_VALUES_BUDGET };
  const streaming: ParseStreaming = {
    headers: rendersPartHeaders(properties, options.bodyProperties),
    now: ctx.now,
  };
  const outcome = await parseEach(blobs, sized, streaming, (source) =>
    renderEmail(source, properties, {
      ...options,
      bodyBudget: budget.remaining,
    }).then((email) => {
      spendBodyValues(email, budget);
      return email;
    })
  );
  return Result.ok({
    accountId: ctx.accountId,
    ...outcome,
    notFound: withHidden(outcome.notFound, hidden),
  });
};

export const emailParseMethod = emailParse;

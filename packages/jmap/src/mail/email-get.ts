// Email/get (RFC 8621 §4.2) over the store's tables, with body values read through the caller's BlobAccess.
import { encodePartBlobId, readPartHeaders } from "@cubby/mime";
import type { HeaderField } from "@cubby/mime";
import type { BodyPart, MailAddress } from "@cubby/model";
import { Result } from "@cubby/result";
import { keywordsOf } from "@cubby/store";
import { z } from "zod";

import { jsonSizer, overBudget } from "../core/budget";
import { MAX_STREAMED } from "../core/buffered";
import type {
  Args,
  BlobAccess,
  MethodContext,
  MethodResult,
} from "../core/types";
import {
  Id,
  IdRef,
  numericId,
  parseArgs,
  resolveId,
  emailState,
  subscriberOf,
  tooManyIds,
  UnsignedInt,
  utcDate,
  requireDependency,
} from "./common";
import {
  checkProperties,
  DEFAULT_BODY_PROPERTIES,
  DEFAULT_EMAIL_PROPERTIES,
  renderEmail,
  rendersPartHeaders,
  spendBodyValues,
  wantsPartLists,
} from "./email-render";
import type { EmailSource } from "./email-render";

const GetArgs = z.object({
  accountId: Id,
  bodyProperties: z.array(z.string()).nullable().optional(),
  fetchAllBodyValues: z.boolean().optional(),
  fetchHTMLBodyValues: z.boolean().optional(),
  fetchTextBodyValues: z.boolean().optional(),
  ids: z.array(IdRef).nullable().optional(),
  maxBodyValueBytes: UnsignedInt.optional(),
  properties: z.array(z.string()).nullable().optional(),
});

interface EmailRow {
  id: number;
  blobHash: string;
  size: number;
  receivedAt: number;
  sentAt: string | null;
  subject: string | null;
  preview: string;
  hasAttachment: number;
  fromJson: string;
  toJson: string;
  ccJson: string;
  bccJson: string;
  replyToJson: string;
  threadId: number;
  headerBlock: string;
  bodyStructureJson: string;
}

/** Scalar and typed-header columns; MIME and blob dependencies are added below. */
const PROPERTY_COLUMNS: Record<string, keyof EmailRow> = {
  bcc: "bccJson",
  blobId: "blobHash",
  cc: "ccJson",
  from: "fromJson",
  hasAttachment: "hasAttachment",
  headers: "headerBlock",
  inReplyTo: "headerBlock",
  messageId: "headerBlock",
  preview: "preview",
  receivedAt: "receivedAt",
  references: "headerBlock",
  replyTo: "replyToJson",
  sender: "headerBlock",
  sentAt: "sentAt",
  size: "size",
  subject: "subject",
  threadId: "threadId",
  to: "toJson",
};

/** Select only inputs the requested Email and BodyPart properties can read. */
const columnsFor = (
  properties: readonly string[],
  bodyProperties: readonly string[],
  fetchesValues: boolean,
  readsPartHeaders: boolean
): ReadonlySet<keyof EmailRow> => {
  const wantsParts = wantsPartLists(properties);
  const columns = new Set<keyof EmailRow>([
    "id",
    ...properties.flatMap((property) => {
      const column = property.startsWith("header:")
        ? "headerBlock"
        : PROPERTY_COLUMNS[property];
      return column ? [column] : [];
    }),
  ]);
  if (wantsParts || fetchesValues) {
    columns.add("bodyStructureJson");
  }
  if (
    fetchesValues ||
    readsPartHeaders ||
    (wantsParts && bodyProperties.includes("blobId"))
  ) {
    columns.add("blobHash");
  }
  if (readsPartHeaders) {
    columns.add("size");
  }
  return columns;
};

interface LoadedEmail {
  row: EmailRow;
  keywords: string[];
  mailboxIds: string[];
}

/** Each Email's values, in row order. */
const byEmail = <T extends { emailId: number }>(
  rows: readonly T[],
  value: (row: T) => string
) => {
  const out = new Map<number, string[]>();
  for (const row of rows) {
    const list = out.get(row.emailId);
    if (list) {
      list.push(value(row));
    } else {
      out.set(row.emailId, [value(row)]);
    }
  }
  return out;
};

/**
 * The Keywords and Mailbox ids of every Email the call returns, read once, one statement each and
 * one viewer lookup: a few short rows an Email. The rows of `loadEmails`, which can hold address
 * lists and header blocks, stay in batches of `EMAIL_GET_BATCH`. The Keywords are as User `viewer`
 * has them: their own `$seen` in place of the shared one (ADR 0024). Both are read with the call's
 * state, before any batch's render reads a blob, so an Email made by a request that ran meanwhile
 * has no lists here: `known` tells it apart, and it answers notFound rather than in no Mailbox.
 */
const loadLists = (
  ctx: Pick<MethodContext, "db" | "shares" | "sharesOnly" | "store">,
  ids: readonly number[],
  properties: readonly string[],
  viewer: string | null
): {
  keywords: Map<number, string[]>;
  mailboxIds: Map<number, string[]>;
  known: (id: number) => boolean;
} => {
  const keywords = byEmail(
    properties.includes("keywords") ? keywordsOf(ctx.db, ids, viewer) : [],
    (k) => k.keyword
  );
  const { shares } = ctx;
  if (shares !== undefined && ctx.sharesOnly === true) {
    // A sharee sees an Email only in the Mailboxes they read, and none in no such one (ADR 0033).
    const mailboxIds = ctx.store.shareeEmailMailboxes(shares, ids);
    return { keywords, known: (id) => mailboxIds.has(id), mailboxIds };
  }
  if (properties.includes("mailboxIds")) {
    const mailboxIds = byEmail(
      ctx.db.exec<{ emailId: number; mailboxId: number }>(
        "SELECT m.emailId, m.mailboxId FROM json_each(?) j JOIN memberships m ON m.emailId = j.value",
        JSON.stringify(ids)
      ),
      (m) => String(m.mailboxId)
    );
    // Every Email has a Membership (store invariant 6): one without any did not exist yet.
    return { keywords, known: (id) => mailboxIds.has(id), mailboxIds };
  }
  if (properties.includes("keywords")) {
    // Ids are never given twice (store invariant 8): one at or past this did not exist yet.
    const [next] = ctx.db.exec<{ value: number }>(
      "SELECT value FROM meta WHERE key = 'next_email_id'"
    );
    const bound = Number(next?.value ?? 0);
    return { keywords, known: (id) => id < bound, mailboxIds: new Map() };
  }
  return { keywords, known: () => true, mailboxIds: new Map() };
};

/**
 * The projected rows of one batch of Emails, with their lists from `loadLists`. Measured in workerd
 * (2026-10-22): a join driven from `json_each` reads what an `IN (?, ...)` list does, two rows an
 * id; `id IN (SELECT value FROM json_each(?))` reads one more, and 500 `?` fail as too many
 * variables.
 */
const loadEmails = (
  ctx: Pick<MethodContext, "db">,
  ids: readonly number[],
  columns: ReadonlySet<keyof EmailRow>,
  lists: ReturnType<typeof loadLists>
): Map<number, LoadedEmail> =>
  new Map(
    ctx.db
      .exec<EmailRow>(
        `SELECT ${[...columns].map((c) => `e.${c}`).join(", ")} FROM json_each(?) j JOIN emails e ON e.id = j.value`,
        JSON.stringify(ids)
      )
      .filter((row) => lists.known(row.id))
      .map((row) => [
        row.id,
        {
          keywords: lists.keywords.get(row.id) ?? [],
          mailboxIds: lists.mailboxIds.get(row.id) ?? [],
          row,
        },
      ])
  );

const flags = (list: readonly string[]): Record<string, true> =>
  Object.fromEntries(list.map((k) => [k, true]));

const parseList = (json: string): MailAddress[] =>
  JSON.parse(json) as MailAddress[];

/** Runs tasks one at a time, in call order; a failed task does not stop the next. */
const serial = () => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const previous = tail;
    const run = (async () => {
      try {
        await previous;
      } catch {
        // The previous task's caller sees its failure.
      }
      return await task();
    })();
    tail = run;
    return run;
  };
};

type Serial = ReturnType<typeof serial>;

/**
 * The part headers of a stored message (`readPartHeaders`). Empty when the message cannot be read,
 * or when the ranges that hold them pass `MAX_STREAMED` (many large parts, or an old structure
 * that does not fit the message).
 */
const storedPartHeaders = async (
  blobs: BlobAccess | undefined,
  hash: string,
  size: number,
  root: BodyPart
): Promise<Map<string, HeaderField[]>> => {
  if (!blobs) {
    return new Map();
  }
  const headers = await readPartHeaders(
    root,
    size,
    (range) =>
      blobs.open
        ? blobs.open(`b${hash}`, range)
        : blobs
            .readRange(hash, range.offset, range.length)
            .then((bytes) => bytes && [bytes]),
    { maxBytes: MAX_STREAMED }
  );
  return headers instanceof Map ? headers : new Map();
};

const sourceFromRow = (
  ctx: Pick<MethodContext, "blobs">,
  loaded: LoadedEmail,
  headerReads: Serial
): EmailSource => {
  const { row } = loaded;
  let structure: BodyPart | undefined;
  const bodyStructure = (): BodyPart => {
    structure ??= JSON.parse(row.bodyStructureJson) as BodyPart;
    return structure;
  };
  const addresses: Partial<EmailSource["typed"]> = {};
  return {
    get bodyStructure() {
      return bodyStructure();
    },
    hasAttachment: row.hasAttachment === 1,
    headerBlock: row.headerBlock,
    metadata: {
      blobId: `b${row.blobHash}`,
      id: String(row.id),
      // Sorted here, not in SQL, where a sort reads each row once more (measured 2026-10-22).
      // Mailbox ids need none: an object's integer keys come out ascending.
      get keywords() {
        return flags(loaded.keywords.toSorted());
      },
      get mailboxIds() {
        return flags(loaded.mailboxIds);
      },
      get receivedAt() {
        return utcDate(row.receivedAt);
      },
      size: row.size,
      threadId: String(row.threadId),
    },
    partBlobId: (part) => encodePartBlobId(row.blobHash, part),
    // Part headers are read one message at a time per request, from the ranges between its
    // largest leaf bodies.
    partHeaders: () =>
      headerReads(() =>
        storedPartHeaders(ctx.blobs, row.blobHash, row.size, bodyStructure())
      ),
    preview: row.preview,
    readPart: (part: BodyPart, offset: number, length: number) =>
      ctx.blobs
        ? ctx.blobs.readRange(
            row.blobHash,
            part.offset + offset,
            Math.max(0, Math.min(length, part.length - offset))
          )
        : Promise.resolve(null),
    typed: {
      get bcc() {
        addresses.bcc ??= parseList(row.bccJson);
        return addresses.bcc;
      },
      get cc() {
        addresses.cc ??= parseList(row.ccJson);
        return addresses.cc;
      },
      get from() {
        addresses.from ??= parseList(row.fromJson);
        return addresses.from;
      },
      get replyTo() {
        addresses.replyTo ??= parseList(row.replyToJson);
        return addresses.replyTo;
      },
      sentAt: row.sentAt,
      subject: row.subject,
      get to() {
        addresses.to ??= parseList(row.toJson);
        return addresses.to;
      },
    },
  };
};

export type BodyArgs = Pick<
  z.infer<typeof GetArgs>,
  | "bodyProperties"
  | "fetchAllBodyValues"
  | "fetchHTMLBodyValues"
  | "fetchTextBodyValues"
  | "maxBodyValueBytes"
>;

export const bodyOptions = (args: BodyArgs) => ({
  bodyProperties: args.bodyProperties ?? DEFAULT_BODY_PROPERTIES,
  fetchAllBodyValues: args.fetchAllBodyValues ?? false,
  fetchHTMLBodyValues: args.fetchHTMLBodyValues ?? false,
  fetchTextBodyValues: args.fetchTextBodyValues ?? false,
  maxBodyValueBytes: args.maxBodyValueBytes ?? 0,
});

/** Emails rendered at once by one Email/get; the rest wait for a slot in list order. */
const EMAIL_GET_CONCURRENCY = 8;
/** Projected rows loaded together, plus up to seven earlier renders still in flight. */
const EMAIL_GET_BATCH = 50;
/**
 * Decoded UTF-8 bytes of body values one Email/get returns in total (docs/jmap-conformance.md
 * item E8).
 */
export const BODY_VALUES_BUDGET = 4 * 1024 * 1024;

/**
 * Renders items at most `width` at a time and consumes the results in list order. An item starts
 * only once the one `width` places before it is consumed, so what it sees of the consumer's state
 * does not depend on timing.
 */
const renderInOrder = async <T, R>(
  items: Iterable<T>,
  width: number,
  render: (item: T) => Promise<R>,
  consume: (result: R) => boolean
): Promise<void> => {
  type Settled = { ok: true; value: R } | { ok: false; error: unknown };
  // Settled at once, so a failure waiting for its turn is never an unhandled rejection.
  const settle = async (item: T): Promise<Settled> => {
    try {
      return { ok: true, value: await render(item) };
    } catch (error) {
      return { error, ok: false };
    }
  };
  const iterator = items[Symbol.iterator]();
  const pending: Promise<Settled>[] = [];
  const start = () => {
    const item = iterator.next();
    if (!item.done) {
      pending.push(settle(item.value));
    }
  };
  try {
    for (let i = 0; i < width; i += 1) {
      start();
    }
    while (pending.length > 0) {
      // Remove consumed promises so their results cannot accumulate behind the queue.
      // oxlint-disable-next-line no-await-in-loop
      const result = await (pending.shift() as Promise<Settled>);
      if (!result.ok) {
        throw result.error;
      }
      if (!consume(result.value)) {
        return;
      }
      start();
    }
  } finally {
    iterator.return?.();
    // Finish in-flight reads before another method runs, including on overflow or a render fault.
    await Promise.all(pending);
  }
};

/** The first `limit` Emails in id order the caller sees, for an Email/get with `ids` null. */
const allEmailIds = (ctx: MethodContext, limit: number): string[] =>
  ctx.shares !== undefined && ctx.sharesOnly === true
    ? ctx.store.shareeEmailIds(ctx.shares, limit)
    : ctx.db
        .exec<{ id: number }>(
          "SELECT id FROM emails ORDER BY id LIMIT ?",
          limit
        )
        .map((r) => String(r.id));

const emailGet = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(GetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  const properties = input.properties ?? DEFAULT_EMAIL_PROPERTIES;
  const options = bodyOptions(input);
  const fetchesValues =
    properties.includes("bodyValues") &&
    (options.fetchTextBodyValues ||
      options.fetchHTMLBodyValues ||
      options.fetchAllBodyValues);
  const readsPartHeaders = rendersPartHeaders(
    properties,
    options.bodyProperties
  );
  for (const check of [
    requireDependency(
      !(fetchesValues || readsPartHeaders) || ctx.blobs,
      "the blob reader"
    ),
    tooManyIds(input.ids, ctx.limits.maxObjectsInGet),
    checkProperties(properties, "email"),
    checkProperties(options.bodyProperties, "part"),
  ]) {
    if (check.isErr()) {
      return check;
    }
  }
  const state = emailState(ctx);
  const viewer = subscriberOf(ctx);
  let requested: string[];
  if (input.ids) {
    // An id given twice is returned once (RFC 8620 §5.1).
    requested = [...new Set(input.ids)];
  } else {
    requested = allEmailIds(ctx, ctx.limits.maxObjectsInGet + 1);
    const tooMany = tooManyIds(requested, ctx.limits.maxObjectsInGet);
    if (tooMany.isErr()) {
      return tooMany;
    }
  }
  const resolved = requested.map((raw) => ({
    id: numericId(resolveId(ctx, raw) ?? ""),
    raw,
  }));
  const columns = columnsFor(
    properties,
    options.bodyProperties,
    fetchesValues,
    readsPartHeaders
  );
  const wanted = ["id", ...properties.filter((p) => p !== "id")];
  const notFound: string[] = [];
  const list: Record<string, unknown>[] = [];
  const {
    responseBudget = { remaining: Number.POSITIVE_INFINITY, size: jsonSizer() },
  } = ctx;
  const { size } = responseBudget;
  // Count the empty arrays and fixed fields once, then each entry and its separator as it arrives.
  // Keep the growing response out of the shared size cache until the dispatcher sees it complete.
  let responseBytes = size({
    accountId: ctx.accountId,
    list: [],
    notFound: [],
    state,
  });
  const found = function* found() {
    if (responseBytes > responseBudget.remaining) {
      return;
    }
    const seen = new Set<number | null>();
    const lists = loadLists(
      ctx,
      [...new Set(resolved.flatMap(({ id }) => (id === null ? [] : [id])))],
      properties,
      viewer
    );
    let loaded: ReturnType<typeof loadEmails> = new Map();
    for (const [index, { id, raw }] of resolved.entries()) {
      if (index % EMAIL_GET_BATCH === 0) {
        const slice = resolved.slice(index, index + EMAIL_GET_BATCH);
        loaded = loadEmails(
          ctx,
          slice.flatMap(({ id: candidate }) =>
            candidate === null || seen.has(candidate) ? [] : [candidate]
          ),
          columns,
          lists
        );
      }
      if (seen.has(id)) {
        continue;
      }
      const email = id === null ? undefined : loaded.get(id);
      if (email) {
        loaded.delete(email.row.id);
        seen.add(email.row.id);
        yield email;
        continue;
      }
      responseBytes += size(raw) + (notFound.length > 0 ? 1 : 0);
      notFound.push(raw);
      if (responseBytes > responseBudget.remaining) {
        return;
      }
    }
  };
  const headerReads = serial();
  const budget = { remaining: BODY_VALUES_BUDGET };
  await renderInOrder(
    found(),
    EMAIL_GET_CONCURRENCY,
    (email) =>
      renderEmail(sourceFromRow(ctx, email, headerReads), wanted, {
        ...options,
        bodyBudget: budget.remaining,
      }),
    (email) => {
      spendBodyValues(email, budget);
      responseBytes += size(email) + (list.length > 0 ? 1 : 0);
      if (responseBytes > responseBudget.remaining) {
        return false;
      }
      list.push(email);
      return true;
    }
  );
  return responseBytes > responseBudget.remaining
    ? Result.err(overBudget())
    : Result.ok({ accountId: ctx.accountId, list, notFound, state });
};

export const emailGetMethod = emailGet;

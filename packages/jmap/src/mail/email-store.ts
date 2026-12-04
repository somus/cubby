// Shared steps of Email/set create, Email/import and Email/copy: argument shapes, placement, and
// storing raw bytes through the store's single creation path.
import { parseDelivery } from "@cubby/mime";
import type { DeliveryRecord } from "@cubby/model";
import { Result } from "@cubby/result";
import type {
  DeliveryPlacement,
  DestroyedDraft,
  QuotaBudget,
} from "@cubby/store";
import { z } from "zod";

import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import {
  chargeParse,
  parseSpent,
  settleParse,
  takeParse,
} from "../core/parse-allowance";
import type { ParseAllowance } from "../core/parse-allowance";
import type {
  AccountBinding,
  Args,
  BlobAccess,
  MethodContext,
  PreparedMessage,
} from "../core/types";
import { resolveId, utcDate } from "./common";
import { readableMailboxes } from "./sharing";

const UTC_DATE = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u);
export const Flags = z.record(z.string(), z.literal(true));

/** RFC 8621 keywords: 1 to 255 printable ASCII characters, none of `( ) { ] % * " \\`. */
const isKeyword = (keyword: string): boolean =>
  /^[!-~]{1,255}$/u.test(keyword) && !/[(){\]%*"\\]/u.test(keyword);

/**
 * The placement properties shared by Email/set create, Email/import and Email/copy, validated before any
 * blob is written so a rejected create leaves no object behind.
 */
export const PLACEMENT = {
  keywords: z
    .record(z.string().refine(isKeyword, "invalid keyword"), z.literal(true))
    .optional(),
  mailboxIds: Flags.refine(
    (ids) => Object.keys(ids).length > 0,
    "an Email must be in at least one Mailbox"
  ),
  // A UTCDate with a server default (RFC 8621 §4.8). A null is strictly outside its type; it is
  // read as omitted, the default, because deployed clients send it (meli 0.8.13 sends
  // `"receivedAt": null` in every Email/import, including the draft of each message it sends).
  receivedAt: UTC_DATE.nullish()
    .transform((value) => value ?? undefined)
    .optional(),
};

export const tooLarge = (
  ctx: MethodContext,
  n: number
): Result<void, JmapError> =>
  n > ctx.limits.maxObjectsInSet
    ? Result.err(
        jmapError(
          "requestTooLarge",
          `at most ${ctx.limits.maxObjectsInSet} objects per call`
        )
      )
    : Result.ok();

/** Resolves `#creationId` Mailbox ids; null for an unknown creation id. */
export const resolveMailboxIds = (
  ctx: MethodContext,
  ids: readonly string[]
): string[] | null => {
  const out: string[] = [];
  for (const raw of ids) {
    const id = resolveId(ctx, raw);
    if (id === null) {
      return null;
    }
    out.push(id);
  }
  return out;
};

/**
 * The store reports an unknown Mailbox as notFound; once the Email itself is known to exist, that is
 * `invalidProperties` on mailboxIds for the client (RFC 8621 §4.6).
 */
export const mailboxError = (
  error: Parameters<typeof fromTagged>[0]
): JmapError =>
  error._tag === "notFound"
    ? jmapError("invalidProperties", error.description, {
        properties: ["mailboxIds"],
      })
    : fromTagged(error);

/**
 * `{ mailboxIds }` with the Mailboxes the store kept, when the label rules changed the set the client
 * asked for (Trash or Junk alone); else nothing. RFC 8620 §5.3: the server returns the properties
 * it set differently from the request.
 */
export const placedMailboxes = (
  requested: readonly string[],
  stored: readonly string[]
): { mailboxIds?: Record<string, true> } => {
  const asked = new Set(requested);
  return stored.length === asked.size && stored.every((id) => asked.has(id))
    ? {}
    : { mailboxIds: Object.fromEntries(stored.map((id) => [id, true])) };
};

export interface Placement {
  mailboxIds: string[];
  keywords: string[];
  receivedAt: string;
  /** A create through Mailbox shares (`DeliveryPlacement.sharee`). */
  sharee?: DeliveryPlacement["sharee"];
}

/** A creation whose message an Email of the Account already holds (deliver's dedup). */
export const alreadyStored = (existingId: string): JmapError =>
  jmapError("alreadyExists", "this message is already stored", { existingId });

export const overQuota = (): Result<never, JmapError> =>
  Result.err(
    jmapError("overQuota", "the Account is above its storage soft limit")
  );

/**
 * Commits a parsed message whose bytes are in R2 through `deliver`, maps a dedup to alreadyExists
 * and counts the bytes a new blob adds in `budget`.
 */
const commitMessage = (
  binding: Pick<AccountBinding, "store">,
  record: DeliveryRecord,
  placement: Placement,
  budget: QuotaBudget
): Result<Args, JmapError> => {
  const { keywords, mailboxIds, sharee } = placement;
  const outcome = binding.store.deliver(record, {
    clientCopy: true,
    keywords,
    mailboxIds,
    ...(sharee && { sharee }),
  });
  if (outcome.isErr()) {
    return Result.err(mailboxError(outcome.error));
  }
  if (!outcome.value.created) {
    return Result.err(alreadyStored(outcome.value.emailId));
  }
  // A create through shares that leave Mailboxes unread counts its bytes as new, whatever hidden
  // Email holds them, so the call's later creates fit alike (ADR 0057 R11). A reader by Grant reads
  // every Mailbox and is charged as the owner.
  if (outcome.value.blobWasNew || (sharee?.readable ?? null) !== null) {
    budget.add(record.size);
  }
  return Result.ok({
    blobId: `b${record.blobHash}`,
    id: outcome.value.emailId,
    size: record.size,
    threadId: outcome.value.threadId,
    ...placedMailboxes(placement.mailboxIds, outcome.value.mailboxIds),
  });
};

/** How `storeMessage` parses and counts a message. */
export interface StoreOptions {
  trustAuth: boolean;
  /** The request's parse allowance (ADR 0047); null for a store no request makes, a job's. */
  parses: ParseAllowance | null;
  /** Whether the parse is taken whatever is left: one admitted already, or one never refused. */
  forced?: boolean;
  /** The call's quota budget, read once per call; the Account's by default. */
  budget?: QuotaBudget;
  /** The message's parts when its stored structure shows them (`knownParts`). */
  parts?: number | undefined;
}

/** The parse bytes `options` take for a message of `size` bytes, null when refused. */
const takeFor = (options: StoreOptions, size: number): number | null => {
  const { forced, parses } = options;
  if (parses === null) {
    return 0;
  }
  return forced === true
    ? chargeParse(parses, size, true, options.parts)
    : takeParse(parses, size, true, options.parts);
};

/**
 * Parses raw bytes, stores the record through `deliver` and maps a dedup to alreadyExists. A call
 * that creates many passes one `budget`, so usage is read once per call, not once per message. The
 * parse is taken from the request's allowance before anything is written.
 */
export const storeMessage = async (
  binding: Pick<AccountBinding, "store">,
  blobs: BlobAccess,
  raw: Uint8Array,
  placement: Placement,
  options: StoreOptions
): Promise<Result<Args, JmapError>> => {
  const { parses, trustAuth } = options;
  const budget = options.budget ?? binding.store.quotaBudget();
  if (!budget.fits(raw.length)) {
    return overQuota();
  }
  const taken = takeFor(options, raw.length);
  if (taken === null) {
    return Result.err(parseSpent());
  }
  // A hash a root references is in R2: writing it again would only risk R2's limit of one write
  // per second to a key. A refcount-0 row may be the cleanup row of a write that never landed, so
  // its object is written again. A create through shares that leave Mailboxes unread writes a
  // referenced hash's bytes to a scratch key, so its time tells nothing of whether hidden mail
  // holds them, and the stored object is left as it is (ADR 0057 R11).
  const { hash } = await blobs.storeMessage(raw, {
    scratch: (placement.sharee?.readable ?? null) !== null,
    stored: (known) => binding.store.blobStatus(known) === "referenced",
  });
  const record = parseDelivery(
    raw,
    { from: null, to: null },
    hash,
    placement.receivedAt,
    { trustAuth }
  );
  if (parses !== null) {
    settleParse(parses, taken, record, true);
  }
  return commitMessage(binding, record, placement, budget);
};

/** Commits an Email/import creation whose Upload the Account's preparation already wrote and parsed. */
export const storePrepared = (
  binding: Pick<AccountBinding, "store">,
  prepared: PreparedMessage,
  placement: Placement,
  budget: QuotaBudget
): Result<Args, JmapError> =>
  budget.fits(prepared.size)
    ? commitMessage(
        binding,
        { ...prepared.record, receivedAt: placement.receivedAt },
        placement,
        budget
      )
    : overQuota();

/**
 * Stores again a draft a send's `onSuccessDestroyEmail` destroyed, when the send is undone, fails
 * for every recipient or is canceled by a suspension (docs/jmap-conformance.md item S8): a new
 * Email from the same message, in its Mailboxes that still exist (else Drafts), with its keywords
 * and `receivedAt`. The destroyed blob stays readable through the blob grace period, far longer
 * than any undo window or send retry schedule.
 */
export const restoreDraft = async (
  binding: Pick<AccountBinding, "store">,
  blobs: BlobAccess | undefined,
  draft: DestroyedDraft,
  parses: ParseAllowance | null
): Promise<Result<Args, JmapError>> => {
  const raw = blobs ? await blobs.read(`b${draft.blobHash}`) : null;
  if (!(raw && blobs)) {
    return Result.err(jmapError("blobNotFound"));
  }
  const existing = new Set(
    binding.store.listMailboxes().map((mailbox) => mailbox.id)
  );
  const mailboxIds = draft.mailboxIds.filter((id) => existing.has(id));
  return storeMessage(
    binding,
    blobs,
    raw,
    {
      keywords: draft.keywords,
      mailboxIds:
        mailboxIds.length > 0
          ? mailboxIds
          : [binding.store.mailboxIdByRole("drafts")],
      receivedAt: draft.receivedAt,
    },
    // A draft restored when its send is undone or fails is never refused; an undo's request
    // parses less after it.
    { forced: true, parses, trustAuth: false }
  );
};

const invalidMailboxes = (description: string) =>
  Result.err(
    jmapError("invalidProperties", description, { properties: ["mailboxIds"] })
  );

export const placementOf = (
  ctx: MethodContext,
  object: {
    mailboxIds: Record<string, true>;
    keywords?: Record<string, true> | undefined;
    receivedAt?: string | undefined;
  }
): Result<
  { mailboxIds: string[]; keywords: string[]; receivedAt: string },
  JmapError
> => {
  const mailboxIds = resolveMailboxIds(ctx, Object.keys(object.mailboxIds));
  if (mailboxIds === null) {
    return invalidMailboxes("unknown creation id");
  }
  // A sharee's Mailbox they do not read is one that does not exist (ADR 0057).
  const readable = readableMailboxes(ctx);
  const roles = new Map(
    ctx.store
      .listMailboxes()
      .filter((m) => readable?.includes(Number(m.id)) ?? true)
      .map((m) => [m.id, m.role])
  );
  const unknown = mailboxIds.filter((id) => !roles.has(id));
  if (unknown.length > 0) {
    return invalidMailboxes(`unknown Mailboxes: ${unknown.join(", ")}`);
  }
  const placed = new Set(mailboxIds.map((id) => roles.get(id)));
  if (placed.has("trash") && placed.has("junk")) {
    return invalidMailboxes("an Email cannot be in both Trash and Junk");
  }
  return Result.ok({
    keywords: Object.keys(object.keywords ?? {}),
    mailboxIds,
    // A receivedAt the server picks is whole seconds, like IMAP's INTERNALDATE
    // (docs/jmap-conformance.md item E8).
    receivedAt:
      object.receivedAt ?? utcDate(Math.floor(ctx.now() / 1000) * 1000),
  });
};

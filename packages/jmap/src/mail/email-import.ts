// Email/import and Email/copy (RFC 8621 §4.8, §4.7): raw messages from a blob or another Account,
// stored through the store's single creation path.
import { Result } from "@cubby/result";
import type { Db, DestroyBudget, QuotaBudget } from "@cubby/store";
import { z } from "zod";

import { StreamDeadlineError, UploadDigestError } from "../core/blob-errors";
import {
  MAX_BUFFERED,
  MAX_STREAMED,
  readSized,
  sizeAtMost,
  STREAMED_PER_CALL,
  streamAllowance,
} from "../core/buffered";
import type { StreamAllowance } from "../core/buffered";
import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import {
  admits,
  knownParts,
  parseAllowance,
  parseBound,
  parseSpent,
  settleParse,
  takeParse,
} from "../core/parse-allowance";
import type { ParseAllowance } from "../core/parse-allowance";
import { lacking } from "../core/permissions";
import type {
  AccountBinding,
  Args,
  BlobAccess,
  Limits,
  MethodContext,
  MethodNeeds,
  MethodResult,
  RemoteEmail,
} from "../core/types";
import {
  BlobRef,
  checkIfInState,
  Id,
  parseArgs,
  requireWrite,
  emailState,
  subscriberOf,
  requireDependency,
  invalidObject,
  resolveId,
  setResponse,
} from "./common";
import { copyArgs, destroyFailed, destroyOriginalsOf, parseCopy } from "./copy";
import type { CopyType } from "./copy";
import type { Placement } from "./email-store";
import {
  alreadyStored,
  overQuota,
  PLACEMENT,
  placementOf,
  storeMessage,
  storePrepared,
  tooLarge,
} from "./email-store";

export const ImportItem = z.strictObject({ blobId: BlobRef, ...PLACEMENT });

/**
 * The largest Upload Email/import and IMAP APPEND take: `maxSizeUpload` up to MAX_STREAMED, the
 * inbound limit, when the blob access streams Uploads, else the buffered limit. A larger message
 * would parse past what one request into the Account may (ADR 0047).
 */
export const importLimit = (
  limits: Pick<Limits, "maxSizeUpload">,
  blobs: BlobAccess | undefined
): number =>
  blobs?.streamUpload
    ? Math.min(limits.maxSizeUpload ?? MAX_BUFFERED, MAX_STREAMED)
    : MAX_BUFFERED;

/** The refusal of a message past `importLimit`, unread. */
export const pastImportLimit = (limit: number): JmapError =>
  jmapError("tooLarge", `an imported message may be at most ${limit} bytes`, {
    maxSize: limit,
  });

/** A refusal a retry can get past. */
export const retryLater = (reason: string): JmapError =>
  jmapError("rateLimit", `${reason}; retry the creation`);

/**
 * The refusal of a creation over the buffered limit that no preparation can plan: one whose call
 * names its `emails` through a result reference, known only once the request runs. A retry meets
 * the same, so it is too large for the buffered path that remains.
 */
export const UNPLANNABLE: JmapError = jmapError(
  "tooLarge",
  `a message over ${MAX_BUFFERED} bytes is imported only from an Upload named in the Email/import call itself, not through a result reference`,
  { maxSize: MAX_BUFFERED }
);

/** The Email holding the content `hash`, the one deliver answers a duplicate with; null if none. */
export const emailHolding = (db: Db, hash: string): string | null => {
  const [row] = db.exec<{ id: number }>(
    "SELECT id FROM emails WHERE blobHash = ? ORDER BY id LIMIT 1",
    hash
  );
  return row ? String(row.id) : null;
};

/**
 * The SetError of a message that failed to stream (`BlobAccess.streamUpload`, `streamMessage`): a
 * missed scaled deadline is too large, bytes that do not match their hash are `mismatch`'s answer,
 * both terminal, and any other failure an R2 fault a retry can get past.
 */
export const streamRefusal = (
  error: unknown,
  mismatch: (description: string) => JmapError
): JmapError => {
  if (error instanceof StreamDeadlineError) {
    return jmapError(
      "tooLarge",
      `${error.message}, the time a message of its size is given`
    );
  }
  if (error instanceof UploadDigestError) {
    return mismatch(error.message);
  }
  return retryLater("reading or writing the message in R2 failed");
};

const ImportArgs = z.object({
  accountId: Id,
  emails: z.record(z.string(), z.unknown()),
  ifInState: z.string().nullable().optional(),
});

/** An unknown blobId is an invalid property here, not blobNotFound (RFC 8621 §4.8). */
const blobNotFoundError = (blobId: string): JmapError =>
  jmapError("invalidProperties", `blob ${blobId} not found`, {
    properties: ["blobId"],
  });

const blobNotFound = (blobId: string): Result<never, JmapError> =>
  Result.err(blobNotFoundError(blobId));

/**
 * The answer to a creation over the buffered limit with no prepared message. It is never read in
 * the queue (ADR 0016, docs/adr/0016-import-bounds.md): past the import limit it is too large,
 * past the soft limit over quota, and otherwise refused for the reason its preparation recorded.
 */
const refuseUnprepared = (
  ctx: MethodContext,
  blobId: string,
  size: number,
  budget: QuotaBudget
): Result<never, JmapError> => {
  const limit = importLimit(ctx.limits, ctx.blobs);
  if (size > limit) {
    return Result.err(pastImportLimit(limit));
  }
  if (!budget.fits(size)) {
    return overQuota();
  }
  // Without a preparation the request had nothing to plan, so neither has a retry.
  return Result.err(ctx.preparedImports?.refusal(blobId) ?? UNPLANNABLE);
};

/**
 * Whether a message read whole, under the buffered limit, would pass what the request may still
 * parse: it is refused before it is read, so a creation past the allowance costs no read.
 */
const pastParses = (
  parses: ParseAllowance,
  size: number | null | undefined,
  parts?: number
): boolean =>
  typeof size === "number" &&
  size <= MAX_BUFFERED &&
  !admits(parses, parseBound(size, true, parts));

/** The parts this Account's stored message `hash` opens, when an Email holds it. */
const storedPartsOf = (
  ctx: MethodContext,
  hash: string
): number | undefined => {
  const stored = ctx.store.storedParts([hash]).get(hash);
  return stored ? knownParts(stored) : undefined;
};

/** The allowances of one Email/import or Email/copy call. */
const allowancesOf = (ctx: MethodContext): Allowances => ({
  parses: ctx.parseAllowance ?? parseAllowance(),
  streams: streamAllowance(),
});

/**
 * Why a stored message over the buffered limit is answered unread, or null: an Email of this
 * Account holds it (a duplicate, as `deliver` would answer), it is past `MAX_STREAMED`, it would
 * pass the soft limit, or the call has streamed its `STREAMED_PER_CALL` (a later call takes it).
 */
const unreadAnswer = (
  ctx: MethodContext,
  stored: { hash: string; size: number },
  budget: QuotaBudget,
  allowance: StreamAllowance
): Result<never, JmapError> | null => {
  const existing = emailHolding(ctx.db, stored.hash);
  if (existing !== null) {
    return Result.err(alreadyStored(existing));
  }
  if (stored.size > MAX_STREAMED) {
    return Result.err(
      jmapError(
        "tooLarge",
        `a stored message is copied or imported up to ${MAX_STREAMED} bytes`,
        { maxSize: MAX_STREAMED }
      )
    );
  }
  if (!budget.fits(stored.size)) {
    return overQuota();
  }
  return allowance.take(stored.size)
    ? null
    : Result.err(
        retryLater(
          `the call streamed the ${STREAMED_PER_CALL} bytes one call may`
        )
      );
};

/**
 * The answer for a live Upload that its preparation or its size decides: its prepared message
 * committed, or, over the buffered limit and unprepared, its refusal. Null when the commit reads
 * and stores the blob itself. An Upload that expired since its preparation takes that path too,
 * which answers it as before.
 */
const importUpload = (
  ctx: MethodContext,
  blobId: string,
  placement: Placement,
  { budget, parses }: { budget: QuotaBudget; parses: ParseAllowance }
): Result<Args, JmapError> | null => {
  const upload = blobId.startsWith("u") ? ctx.store.upload(blobId) : null;
  if (!upload) {
    return null;
  }
  const prepared = ctx.preparedImports?.take(blobId);
  if (prepared) {
    return ctx.revivedDeleted?.(prepared) === true
      ? Result.err(
          retryLater("the blob delete job removed the message meanwhile")
        )
      : storePrepared(ctx, prepared, placement, budget);
  }
  if (upload.size <= MAX_BUFFERED) {
    // Past the parse allowance, refused by its recorded size, with no read: 650 refused in one
    // request took about 200 ms read first (local workerd, 2026-10-28).
    return pastParses(parses, upload.size) ? Result.err(parseSpent()) : null;
  }
  // A message an Email already holds is a duplicate, unread: a rerun of a push streams nothing.
  const existing = emailHolding(ctx.db, upload.sha256);
  return existing === null
    ? refuseUnprepared(ctx, blobId, upload.size, budget)
    : Result.err(alreadyStored(existing));
};

/** A refcount-0 row's grace for a streamed write no Email kept, as for the preparation's writes. */
const UNHELD_GRACE = 60 * 60_000;

/** How a creation from a stored message is streamed, and answered when it cannot be. */
interface StoredOptions {
  /** Whether to write it under this Account's key of its hash; else only parse and hash it. */
  store: boolean;
  trustAuth: boolean;
  missing: JmapError;
  mismatch: (description: string) => JmapError;
  /** The call's share of `STREAMED_PER_CALL`, and what the request may still parse. */
  allowances: Allowances;
  /** The message's parts when its stored structure shows them (`knownParts`). */
  parts?: number | undefined;
}

/** A call's share of `STREAMED_PER_CALL`, and the request's parse allowance (ADR 0047). */
interface Allowances {
  streams: StreamAllowance;
  parses: ParseAllowance;
}

/**
 * Creates an Email from a stored message over the buffered limit, up to `MAX_STREAMED`, never held
 * whole (ADR 0015, docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md): `open` reads it
 * from the Account that holds it, another one for Email/copy, this one for Email/import of a `b`
 * blob. With `store`, it is streamed into this Account's key of its hash, which R2 checks; without,
 * only parsed and hashed. A write no Email keeps gets a refcount-0 row.
 */
const streamStored = async (
  ctx: MethodContext,
  stream: NonNullable<BlobAccess["streamMessage"]>,
  source: Parameters<NonNullable<BlobAccess["streamMessage"]>>[0],
  placement: Placement,
  budget: QuotaBudget,
  options: StoredOptions
): Promise<Result<Args, JmapError>> => {
  const { parses } = options.allowances;
  const taken = takeParse(parses, source.size, true, options.parts);
  if (taken === null) {
    return Result.err(parseSpent());
  }
  const written: { hash: string; size: number }[] = [];
  try {
    const streamed = await stream(source, written, {
      receivedAt: placement.receivedAt,
      store: options.store,
      trustAuth: options.trustAuth,
    });
    if (!streamed) {
      return Result.err(options.missing);
    }
    settleParse(parses, taken, streamed.record, true);
    return storePrepared(ctx, streamed, placement, budget);
  } catch (error) {
    return Result.err(streamRefusal(error, options.mismatch));
  } finally {
    for (const { hash, size } of written) {
      ctx.store.retainUnreferencedBlob(hash, size, ctx.now() + UNHELD_GRACE);
    }
  }
};

/**
 * A creation from a stored message over the buffered limit, streamed (`streamStored`) or answered
 * unread; null when either blob access cannot stream, so it is answered as before.
 */
const streamOrAnswer = (
  ctx: MethodContext,
  from: BlobAccess,
  stored: { hash: string; size: number },
  placement: Placement,
  budget: QuotaBudget,
  options: StoredOptions
): Promise<Result<Args, JmapError>> | Result<never, JmapError> | null => {
  const { open } = from;
  const stream = ctx.blobs?.streamMessage;
  if (!(open && stream)) {
    return null;
  }
  return (
    unreadAnswer(ctx, stored, budget, options.allowances.streams) ??
    streamStored(
      ctx,
      stream,
      { open: () => open(`b${stored.hash}`), sha256: stored.hash, ...stored },
      placement,
      budget,
      options
    )
  );
};

/**
 * Creates an Email from the stored message `hash` of the Account `from` holds, sized first: past
 * the buffered limit it is streamed when both blob accesses can; else read whole and stored, or
 * refused unread past the buffered limit, as before.
 */
const fromStored = async (
  ctx: MethodContext,
  from: BlobAccess,
  hash: string,
  placement: Placement,
  budget: QuotaBudget,
  options: StoredOptions
): Promise<Result<Args, JmapError>> => {
  const blobId = `b${hash}`;
  const size = await sizeAtMost(from, blobId);
  const streamed =
    typeof size === "number" && size > MAX_BUFFERED
      ? await streamOrAnswer(
          ctx,
          from,
          { hash, size },
          placement,
          budget,
          options
        )
      : null;
  if (streamed) {
    return streamed;
  }
  if (pastParses(options.allowances.parses, size, options.parts)) {
    return Result.err(parseSpent());
  }
  const read = await readSized(from, blobId, size);
  if (read.isErr()) {
    return read;
  }
  return read.value && ctx.blobs
    ? storeMessage(ctx, ctx.blobs, read.value, placement, {
        budget,
        parses: options.allowances.parses,
        parts: options.parts,
        trustAuth: options.trustAuth,
      })
    : Result.err(options.missing);
};

/**
 * Email/import of a stored message of this Account (a `b` blobId), already under its key: past the
 * buffered limit it is only parsed there. Null for any other blob.
 */
const importStored = (
  ctx: MethodContext,
  item: { blobId: string },
  blobId: string | null,
  placement: Placement,
  budget: QuotaBudget,
  allowances: Allowances
): Promise<Result<Args, JmapError>> | null =>
  ctx.blobs && blobId?.startsWith("b")
    ? fromStored(ctx, ctx.blobs, blobId.slice(1), placement, budget, {
        allowances,
        mismatch: (description) =>
          jmapError(
            "invalidProperties",
            `the stored message does not match its hash: ${description}`,
            { properties: ["blobId"] }
          ),
        missing: blobNotFoundError(item.blobId),
        parts: storedPartsOf(ctx, blobId.slice(1)),
        store: false,
        trustAuth: false,
      })
    : null;

/** Email/import of any other blob: read whole, up to the buffered limit, and stored. */
const importRead = async (
  ctx: MethodContext,
  item: { blobId: string },
  blobId: string | null,
  placement: Placement,
  { budget, parses }: { budget: QuotaBudget; parses: ParseAllowance }
): Promise<Result<Args, JmapError>> => {
  const { blobs } = ctx;
  if (!blobs || blobId === null) {
    return blobNotFound(item.blobId);
  }
  const size = await sizeAtMost(blobs, blobId);
  if (pastParses(parses, size)) {
    return Result.err(parseSpent());
  }
  const read = await readSized(blobs, blobId, size);
  if (read.isErr()) {
    // An Upload with no live record is expired, whatever its object's size.
    return item.blobId.startsWith("u") && ctx.store.upload(item.blobId) === null
      ? blobNotFound(item.blobId)
      : read;
  }
  const raw = read.value;
  if (!raw) {
    return blobNotFound(item.blobId);
  }
  return storeMessage(ctx, blobs, raw, placement, {
    budget,
    parses,
    trustAuth: false,
  });
};

const importOne = async (
  ctx: MethodContext,
  value: unknown,
  budget: QuotaBudget,
  allowances: Allowances
): Promise<Result<Args, JmapError>> => {
  const parsed = ImportItem.safeParse(value);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const item = parsed.data;
  const placement = placementOf(ctx, item);
  if (placement.isErr()) {
    return placement;
  }
  const decided = importUpload(ctx, item.blobId, placement.value, {
    budget,
    parses: allowances.parses,
  });
  if (decided) {
    return decided;
  }
  // A `#creationId` names a blob uploaded earlier in the request (RFC 8620 §5.3).
  const blobId = resolveId(ctx, item.blobId);
  return await (importStored(
    ctx,
    item,
    blobId,
    placement.value,
    budget,
    allowances
  ) ??
    importRead(ctx, item, blobId, placement.value, {
      budget,
      parses: allowances.parses,
    }));
};

const emailImport = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(ImportArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { emails, ifInState } = parsed.value;
  const oldState = emailState(ctx);
  const count = Object.keys(emails).length;
  for (const check of [
    requireWrite(ctx),
    requireDependency(ctx.blobs, "the blob reader"),
    count > ctx.limits.maxImport
      ? Result.err(
          jmapError(
            "requestTooLarge",
            `at most ${ctx.limits.maxImport} Emails per import`
          )
        )
      : Result.ok(),
    checkIfInState(ifInState, oldState),
  ]) {
    if (check.isErr()) {
      return check;
    }
  }
  const created: Record<string, Args> = {};
  const notCreated: Record<string, JmapError> = {};
  const budget = ctx.store.quotaBudget();
  const allowances = allowancesOf(ctx);
  for (const [creationId, item] of Object.entries(emails)) {
    // Creations run in order: a later one may name an earlier one, and deliver dedups by hash.
    // oxlint-disable-next-line no-await-in-loop
    const result = await importOne(ctx, item, budget, allowances);
    if (result.isOk()) {
      created[creationId] = result.value;
      ctx.createdIds.set(creationId, String(result.value.id));
    } else {
      notCreated[creationId] = result.error;
    }
  }
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created,
      newState: emailState(ctx),
      notCreated,
      oldState,
    })
  );
};

const CopyItem = z.strictObject({ id: Id, ...PLACEMENT });

const CopyArgs = copyArgs(z.unknown());
type CopyInput = z.infer<typeof CopyArgs>;

/** What a restricted app password needs for Email/import (ADR 0065): to make new Emails. */
export const EMAIL_IMPORT_NEEDS = {
  all: ["read", "mail:compose"],
} as const satisfies MethodNeeds;

/** Email/copy's needs: Email/import's, and destroying the originals on the source too. */
export const EMAIL_COPY_NEEDS = {
  ...EMAIL_IMPORT_NEEDS,
  when: { onSuccessDestroyOriginal: ["mail:destroy"] },
} as const satisfies MethodNeeds;

/** A restricted app password's refusal of `onSuccessDestroyOriginal`, before anything is copied. */
const destroysOriginals = (
  ctx: MethodContext,
  input: CopyInput
): Result<void, JmapError> => {
  const refused = input.onSuccessDestroyOriginal
    ? lacking(ctx.allow, EMAIL_COPY_NEEDS.when.onSuccessDestroyOriginal)
    : null;
  return refused === null ? Result.ok() : Result.err(refused);
};

/** The source of a copy: a local binding, or a remote Account read in one round trip. */
interface CopySource {
  blobs: BlobAccess | undefined;
  email: (id: string) => RemoteEmail | null;
}

const localSource = (source: AccountBinding): CopySource => ({
  blobs: source.blobs,
  email: (id) => {
    // The caller's own `$seen` goes with the copy (ADR 0024).
    const email = source.store.getEmail(id, subscriberOf(source));
    const stored = email && source.store.storedParts([email.blobHash]);
    const known = email && stored?.get(email.blobHash);
    return email
      ? {
          blobHash: email.blobHash,
          keywords: email.keywords,
          receivedAt: email.receivedAt,
          ...(known ? { parts: knownParts(known) } : {}),
        }
      : null;
  },
});

const copyOne = async (
  ctx: MethodContext,
  source: CopySource,
  value: unknown,
  budget: QuotaBudget,
  allowances: Allowances
): Promise<Result<Args, JmapError>> => {
  const parsed = CopyItem.safeParse(value);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const item = parsed.data;
  const original = source.email(item.id);
  if (!original) {
    return Result.err(jmapError("notFound", `Email ${item.id} not found`));
  }
  // Properties the item leaves out are copied from the original (RFC 8620 §5.4).
  const placement = placementOf(ctx, {
    ...item,
    keywords:
      item.keywords ??
      Object.fromEntries(original.keywords.map((keyword) => [keyword, true])),
    receivedAt: item.receivedAt ?? original.receivedAt,
  });
  if (placement.isErr()) {
    return placement;
  }
  const missing = jmapError(
    "blobNotFound",
    `the message of Email ${item.id} could not be read`
  );
  if (!source.blobs) {
    return Result.err(missing);
  }
  return await fromStored(
    ctx,
    source.blobs,
    original.blobHash,
    placement.value,
    budget,
    {
      allowances,
      mismatch: (description) =>
        jmapError(
          "serverFail",
          `the source's stored message does not match its hash: ${description}`
        ),
      missing,
      parts: original.parts,
      // Only a hash a root references is surely in R2: a refcount-0 row may be the cleanup row of
      // a write that never landed, so its object is written again (as the pull does).
      store: ctx.store.blobStatus(original.blobHash) !== "referenced",
      trustAuth: true,
    }
  );
};

/**
 * Runs every creation of an Email/copy in order: a later one may name an earlier one, and deliver
 * dedups by hash. `copied` lists the source ids of the copies that succeeded.
 */
const copyAll = async (
  ctx: MethodContext,
  source: CopySource,
  create: Record<string, unknown>
): Promise<{
  copied: string[];
  created: Record<string, Args>;
  notCreated: Record<string, JmapError>;
}> => {
  const created: Record<string, Args> = {};
  const notCreated: Record<string, JmapError> = {};
  const copied: string[] = [];
  const budget = ctx.store.quotaBudget();
  const allowances = allowancesOf(ctx);
  for (const [creationId, item] of Object.entries(create)) {
    // oxlint-disable-next-line no-await-in-loop -- creations run in order
    const result = await copyOne(ctx, source, item, budget, allowances);
    if (result.isOk()) {
      created[creationId] = result.value;
      ctx.createdIds.set(creationId, String(result.value.id));
      // A copy succeeded, so the item parsed and has an id.
      copied.push(String((item as { id: string }).id));
    } else {
      notCreated[creationId] = result.error;
    }
  }
  return { copied, created, notCreated };
};

/** Email/copy's originals: the caller's Email state, and the store's normal destroy. */
const EMAILS: CopyType = {
  destroy: (source, id, budget) => source.store.destroyEmail(id, budget),
  state: (source) => emailState(source),
  type: "Email",
};

/**
 * The implicit Email/set of onSuccessDestroyOriginal (RFC 8620 §5.4, `destroyOriginalsOf`): a stale
 * destroyFromIfInState is a method error stateMismatch for that call, never per-id notDestroyed
 * entries; one gone since the copy is `notFound`. The source Account DO calls it too, for a copy
 * made by another Account DO.
 */
export const destroyOriginals = (
  source: Pick<AccountBinding, "accountId" | "store" | "subscriber">,
  ids: readonly string[],
  ifInState: string | null | undefined,
  budget?: DestroyBudget
): [string, Args] => destroyOriginalsOf(EMAILS, source, ids, ifInState, budget);

/**
 * Email/copy from an Account served elsewhere (`MethodContext.remoteAccount`): one read of the
 * source's state and Emails, then the same per-item copy as the local path. With
 * `onSuccessDestroyOriginal`, the source destroys the copied originals itself afterwards, checking
 * the caller's Role there; its implicit Email/set follows the Email/copy response.
 */
const remoteEmailCopy = async (
  ctx: MethodContext,
  input: CopyInput
): Promise<MethodResult> => {
  const remote = ctx.remoteAccount?.(input.fromAccountId) ?? null;
  if (!remote) {
    return Result.err(jmapError("fromAccountNotFound"));
  }
  const ids = Object.values(input.create).flatMap((item) => {
    const parsed = CopyItem.safeParse(item);
    return parsed.success ? [parsed.data.id] : [];
  });
  const oldState = emailState(ctx);
  for (const check of [
    requireWrite(ctx),
    requireDependency(ctx.blobs, "the blob reader"),
    // As on the local path: a reader on the source cannot move, so nothing is copied.
    input.onSuccessDestroyOriginal ? requireWrite(remote) : Result.ok(),
    destroysOriginals(ctx, input),
    tooLarge(ctx, Object.keys(input.create).length),
    checkIfInState(input.ifInState, oldState),
  ]) {
    if (check.isErr()) {
      return check;
    }
  }
  const read = await remote.readEmails(ids);
  if (!read) {
    return Result.err(jmapError("fromAccountNotFound"));
  }
  const fromState = checkIfInState(input.ifFromInState, read.state);
  if (fromState.isErr()) {
    return fromState;
  }
  const source: CopySource = {
    blobs: remote.blobs,
    email: (id) => read.emails[id] ?? null,
  };
  const { copied, created, notCreated } = await copyAll(
    ctx,
    source,
    input.create
  );
  if (input.onSuccessDestroyOriginal && copied.length > 0) {
    ctx.emit(
      ...(await remote
        .destroyEmails(copied, input.destroyFromIfInState)
        .catch((error: unknown) =>
          destroyFailed(
            ctx,
            EMAILS,
            remote.accountId,
            read.state,
            copied,
            error
          )
        ))
    );
  }
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created,
      fromAccountId: input.fromAccountId,
      newState: emailState(ctx),
      notCreated,
      oldState,
    })
  );
};

/**
 * Email/copy between two Accounts of the caller. The source message is read through the source
 * Account's BlobAccess, stored under the target's prefix and parsed again into a delivery record.
 */
const emailCopy = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseCopy(CopyArgs, args, ctx);
  if (parsed.isErr()) {
    return parsed;
  }
  const source = ctx.account(parsed.value.fromAccountId);
  if (!source) {
    return remoteEmailCopy(ctx, parsed.value);
  }
  const input = parsed.value;
  const oldState = emailState(ctx);
  const sourceState = emailState(source);
  for (const check of [
    requireWrite(ctx),
    requireDependency(ctx.blobs, "the blob reader"),
    requireDependency(source.blobs, "the source Account's blob reader"),
    input.onSuccessDestroyOriginal ? requireWrite(source) : Result.ok(),
    destroysOriginals(ctx, input),
    tooLarge(ctx, Object.keys(input.create).length),
    checkIfInState(input.ifInState, oldState),
    checkIfInState(input.ifFromInState, sourceState),
  ]) {
    if (check.isErr()) {
      return check;
    }
  }
  const { copied, created, notCreated } = await copyAll(
    ctx,
    localSource(source),
    input.create
  );
  if (input.onSuccessDestroyOriginal && copied.length > 0) {
    // The source is this request's Account: its destroys share the request's budget.
    ctx.emit(
      ...destroyOriginals(
        source,
        copied,
        input.destroyFromIfInState,
        ctx.destroyBudget
      )
    );
  }
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created,
      fromAccountId: input.fromAccountId,
      newState: emailState(ctx),
      notCreated,
      oldState,
    })
  );
};

export const emailImportMethods = { copy: emailCopy, import: emailImport };

// Cubby Share methods: expiring public links backed by copied blobs.
import { Result } from "@cubby/result";
import type { ShareInput, SharePatch, ShareView } from "@cubby/store";
import { z } from "zod";

import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import { blobSize } from "./blob";
import { Comparator } from "./collation";
import {
  BlobRef,
  changesHandler,
  countSet,
  destroyEach,
  Id,
  invalidObject,
  parseArgs,
  pick,
  resolveId,
  setPreconditions,
  stateOf,
  UnsignedInt,
  updateEach,
  utcDate,
  wire,
  setResponse,
  withoutUnchanged,
  SET_ARGS,
  getArgsOf,
  listFound,
} from "./common";
import { pageList, PagingArgs } from "./paging";

export const CUBBY_EXT = "urn:cubby:ext";

const DAY = 86_400_000;
const DEFAULT_EXPIRY = 30 * DAY;
const MAX_EXPIRY = 365 * DAY;
const SHARE_PROPERTIES = new Set([
  "id",
  "blobId",
  "name",
  "type",
  "size",
  "url",
  "expiresAt",
  "maxDownloads",
  "downloadCount",
  "createdAt",
]);

const randomId = (): string =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const requireShare = (ctx: MethodContext): Result<void, JmapError> =>
  ctx.role === "reader"
    ? Result.err(jmapError("forbidden", "Shares need the member Role"))
    : Result.ok();

export const shareUrl = (
  ctx: MethodContext,
  share: Pick<ShareView, "name" | "token">
): string => {
  const base = ctx.shareBaseUrl?.replace(/\/$/u, "") ?? "";
  return `${base}/s/${share.token}/${encodeURIComponent(share.name)}`;
};

const render = (ctx: MethodContext, share: ShareView): Args => ({
  blobId: share.blobHash,
  createdAt: utcDate(share.createdAt),
  downloadCount: share.downloadCount,
  expiresAt: utcDate(share.expiresAt),
  id: share.id,
  maxDownloads: share.maxDownloads,
  name: share.name,
  size: share.size,
  type: share.type,
  url: shareUrl(ctx, share),
});

const shareGet = (args: Args, ctx: MethodContext): MethodResult => {
  const allowed = requireShare(ctx);
  if (allowed.isErr()) {
    return allowed;
  }
  const parsed = getArgsOf(args, ctx, SHARE_PROPERTIES);
  if (parsed.isErr()) {
    return parsed;
  }
  const { ids, properties } = parsed.value;
  const all = new Map(ctx.store.listShares().map((share) => [share.id, share]));
  const wanted = properties ?? [...SHARE_PROPERTIES];
  const { list, notFound } = listFound(
    ctx,
    ids ?? [...all.keys()],
    (id) => all.get(id),
    (share) => pick(render(ctx, share), wanted)
  );
  return Result.ok({
    accountId: ctx.accountId,
    list,
    notFound,
    state: stateOf(ctx.store, "Share"),
  });
};

const CreateObject = z.strictObject({
  blobId: BlobRef,
  expiresAt: z.iso.datetime({ offset: true }).optional(),
  maxDownloads: UnsignedInt.nullable().optional(),
  name: z.string().min(1),
  type: z.string().min(1),
});

const validExpiry = (
  ctx: MethodContext,
  value: string | undefined
): Result<number, JmapError> => {
  const expiresAt =
    value === undefined ? ctx.now() + DEFAULT_EXPIRY : Date.parse(value);
  return expiresAt > ctx.now() && expiresAt <= ctx.now() + MAX_EXPIRY
    ? Result.ok(expiresAt)
    : Result.err(
        jmapError(
          "invalidProperties",
          "expiresAt must be within the next 365 days",
          {
            properties: ["expiresAt"],
          }
        )
      );
};

/** Validates and prepares a Share row without performing blob I/O or mutating the store. */
export const planShare = (
  ctx: MethodContext,
  raw: Record<string, unknown>,
  size: number
): Result<ShareInput, JmapError> => {
  const parsed = CreateObject.safeParse(raw);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const expiry = validExpiry(ctx, parsed.data.expiresAt);
  if (expiry.isErr()) {
    return expiry;
  }
  const { quotaSoftBytes, shareLimit } = ctx.store.settings();
  const now = ctx.now();
  const active = ctx.store
    .listShares()
    .filter((share) => share.expiresAt > now).length;
  if (active >= shareLimit || ctx.store.usedBytes() + size > quotaSoftBytes) {
    return Result.err(jmapError("overQuota"));
  }
  const blobId = resolveId(ctx, parsed.data.blobId);
  if (!blobId) {
    return Result.err(
      jmapError("blobNotFound", `blob ${parsed.data.blobId} not found`)
    );
  }
  const input: ShareInput = {
    blobHash: blobId,
    expiresAt: expiry.value,
    id: randomId(),
    name: parsed.data.name,
    size,
    token: randomId(),
    type: parsed.data.type,
  };
  if (parsed.data.maxDownloads !== undefined) {
    input.maxDownloads = parsed.data.maxDownloads;
  }
  return Result.ok(input);
};

/** Removes a Share copy whose store commit failed; a failed delete is left for reconciliation. */
const discardShareCopy = async (
  ctx: MethodContext,
  token: string
): Promise<void> => {
  try {
    await ctx.blobs?.deleteShareCopy?.(token);
  } catch {
    // The orphaned object is reported by the low-frequency blob reconciliation.
  }
};

/**
 * Creates one Share: sizes the source without reading it, copies it to the Share key, then commits
 * the row. A failed copy is a per-creation serverFail; a refused commit deletes the copy.
 */
const createShareFromBlob = async (
  ctx: MethodContext,
  raw: Record<string, unknown>
): Promise<Result<Args, JmapError>> => {
  const parsed = CreateObject.safeParse(raw);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  if (!ctx.blobs?.copyToShare) {
    return Result.err(
      jmapError("serverFail", "the Share blob writer is not configured")
    );
  }
  const blobId = resolveId(ctx, parsed.data.blobId);
  const size = blobId ? await blobSize(ctx.blobs, blobId) : null;
  if (size === null) {
    return Result.err(
      jmapError("blobNotFound", `blob ${parsed.data.blobId} not found`)
    );
  }
  const planned = planShare(ctx, raw, size);
  if (planned.isErr()) {
    return planned;
  }
  const input = planned.value;
  try {
    await ctx.blobs.copyToShare(input.blobHash, input.token, {
      name: input.name,
      shareId: input.id,
      size: input.size,
      type: input.type,
    });
  } catch {
    return Result.err(jmapError("serverFail", "the Share copy failed"));
  }
  let stored: ReturnType<typeof ctx.store.createShare>;
  try {
    stored = ctx.store.createShare(input);
  } catch (error) {
    await discardShareCopy(ctx, input.token);
    throw error;
  }
  if (stored.isErr()) {
    await discardShareCopy(ctx, input.token);
    return Result.err(fromTagged(stored.error));
  }
  const share = ctx.store.getShare(input.id);
  return share
    ? Result.ok(render(ctx, share))
    : Result.err(
        jmapError("serverFail", "the created Share could not be read")
      );
};

const PatchObject = z.strictObject({
  expiresAt: z.iso.datetime({ offset: true }).optional(),
  maxDownloads: UnsignedInt.nullable().optional(),
});

const updateOne = (
  ctx: MethodContext,
  id: string,
  raw: Record<string, unknown>
): Result<void, JmapError> => {
  const current = ctx.store.getShare(id);
  if (!current) {
    return Result.err(jmapError("notFound"));
  }
  // Server-set properties repeated unchanged are not a change (RFC 8620 §5.3).
  const parsed = PatchObject.safeParse(
    withoutUnchanged(raw, render(ctx, current), [
      "blobId",
      "createdAt",
      "downloadCount",
      "id",
      "name",
      "size",
      "type",
      "url",
    ])
  );
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const patch: SharePatch = {};
  if (parsed.data.expiresAt !== undefined) {
    const expiry = validExpiry(ctx, parsed.data.expiresAt);
    if (expiry.isErr()) {
      return expiry;
    }
    patch.expiresAt = expiry.value;
  }
  if (parsed.data.maxDownloads !== undefined) {
    patch.maxDownloads = parsed.data.maxDownloads;
  }
  return wire(ctx.store.updateShare(id, patch));
};

const SetArgs = z.object(SET_ARGS);

const shareSet = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(SetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const oldState = stateOf(ctx.store, "Share");
  const ready = setPreconditions(ctx, {
    allowed: requireShare(ctx),
    count: countSet(parsed.value),
    ifInState: parsed.value.ifInState,
    state: oldState,
  });
  if (ready.isErr()) {
    return ready;
  }
  const created: Record<string, Args> = {};
  const notCreated: Record<string, JmapError> = {};
  for (const [creationId, value] of Object.entries(parsed.value.create ?? {})) {
    // Each copy is external I/O and must complete before its synchronous store mutation.
    // oxlint-disable-next-line no-await-in-loop
    const result = await createShareFromBlob(ctx, value);
    if (result.isErr()) {
      notCreated[creationId] = result.error;
    } else {
      created[creationId] = result.value;
      ctx.createdIds.set(creationId, String(result.value.id));
    }
  }
  const updates = updateEach(ctx, parsed.value.update, (id, patch) =>
    updateOne(ctx, id, patch)
  );
  const destroys = destroyEach(ctx, parsed.value.destroy, (id) =>
    wire(ctx.store.destroyShare(id))
  );
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created,
      newState: stateOf(ctx.store, "Share"),
      notCreated,
      oldState,
      ...updates,
      ...destroys,
    })
  );
};

const QueryArgs = z.object({
  accountId: Id,
  filter: z.record(z.string(), z.unknown()).nullable().optional(),
  sort: z.array(Comparator).nullable().optional(),
  ...PagingArgs,
});

const shareQuery = (args: Args, ctx: MethodContext): MethodResult => {
  const allowed = requireShare(ctx);
  if (allowed.isErr()) {
    return allowed;
  }
  if (args.filter !== undefined && args.filter !== null) {
    return Result.err(
      jmapError("unsupportedFilter", "Share/query has no filters")
    );
  }
  const parsed = parseArgs(QueryArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  for (const comparator of parsed.value.sort ?? []) {
    if (
      comparator.property !== "createdAt" ||
      comparator.collation !== undefined
    ) {
      return Result.err(
        jmapError(
          "unsupportedSort",
          `cannot sort Share by ${comparator.property}`
        )
      );
    }
  }
  const ascending = parsed.value.sort?.[0]?.isAscending !== false;
  const ids = ctx.store
    .listShares()
    .toSorted((left, right) =>
      ascending
        ? left.createdChange - right.createdChange ||
          left.id.localeCompare(right.id)
        : right.createdChange - left.createdChange ||
          right.id.localeCompare(left.id)
    )
    .map((share) => share.id);
  const page = pageList(ids, parsed.value, ctx.limits);
  return page.isErr()
    ? page
    : Result.ok({
        accountId: ctx.accountId,
        canCalculateChanges: false,
        queryState: stateOf(ctx.store, "Share"),
        ...page.value,
      });
};

const UploadUrlArgs = z.object({
  accountId: Id,
  name: z.string().min(1),
  size: UnsignedInt,
  type: z.string().min(1),
});

const shareUploadUrl = (
  args: Args,
  ctx: MethodContext
): MethodResult | Promise<MethodResult> => {
  const allowed = requireShare(ctx);
  if (allowed.isErr()) {
    return allowed;
  }
  const parsed = parseArgs(UploadUrlArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  if (!ctx.shareUploadUrl) {
    return Result.err(
      jmapError("serverUnavailable", "multipart Share uploads are disabled")
    );
  }
  return ctx.shareUploadUrl(parsed.value);
};

const shareChanges = (args: Args, ctx: MethodContext): MethodResult => {
  const allowed = requireShare(ctx);
  return allowed.isErr() ? allowed : changesHandler("Share")(args, ctx);
};

export const shareMethods = {
  changes: shareChanges,
  get: shareGet,
  query: shareQuery,
  set: shareSet,
  uploadUrl: shareUploadUrl,
};

// A collection type with one default, Address books (RFC 9610 §2) and Calendars
// (JMAP Calendars §4): their /set, with `onSuccessSetIsDefault` and a destroy that may take the
// contents along, over the store's own create, update, destroy and default.
import type { Permission } from "@cubby/model";
import { Result } from "@cubby/result";
import type { ChangeType, StateView } from "@cubby/store";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError, TaggedLike } from "../core/errors";
import { lacking } from "../core/permissions";
import type { Args, MethodContext, MethodResult } from "../core/types";
import {
  createEach,
  destroyEach,
  IdRef,
  invalidObject,
  parseArgs,
  resolveId,
  SET_ARGS,
  setResponse,
  startWriteSet,
  stateOf,
  subscriberOf,
  updateEach,
  wire,
  withoutUnchanged,
} from "./common";

/** A store result whose error maps to a wire error. */
type StoreResult<T> = Result<T, TaggedLike>;

/** One collection type, as its /set needs it. */
export interface CollectionSpec<V extends { id: string; isDefault: boolean }> {
  type: ChangeType & ("AddressBook" | "Calendar");
  /** The argument that has a destroy take the contents along. */
  removeArgument: "onDestroyRemoveContents" | "onDestroyRemoveEvents";
  createSchema: z.ZodType<Record<string, unknown>>;
  patchSchema: z.ZodType<Record<string, unknown>>;
  /** The client-set properties a create reports the defaults of when left out (RFC 8620 §5.3). */
  clientSet: readonly string[];
  /** The server-set properties a client may repeat unchanged in an update. */
  serverSet: readonly string[];
  /**
   * The properties a reader may change, their own values (JMAP Calendars 4.3: anyone subscribed
   * may set them); without it a reader changes nothing. A function decides it per caller.
   */
  ownProperties?:
    | readonly string[]
    | ((ctx: MethodContext) => readonly string[] | undefined);
  /**
   * Lets a caller below member into the set for its rights on each object to decide (a sharee,
   * ADR 0031); `create` and `destroy` then refuse what the caller may not do.
   */
  rightsPerObject?: (ctx: MethodContext) => boolean;
  /** Whose state the set reports; the caller's Subscriber's when left out. */
  view?: (ctx: MethodContext) => StateView;
  /**
   * `shareWith` (RFC 9670): its paths are taken out of each create and update. A create's are
   * checked before the collection is made and written by `create` in its transaction; an update's
   * are written after the rest of the object. What `report` or `write` returns, when an object,
   * joins the `created` or `updated` entry.
   */
  shareWith: {
    check: (
      ctx: MethodContext,
      raw: Record<string, unknown>
    ) => Result<null, JmapError>;
    report: (
      ctx: MethodContext,
      id: string,
      raw: Record<string, unknown>
    ) => Record<string, unknown> | null;
    write: (
      ctx: MethodContext,
      id: string,
      raw: Record<string, unknown>
    ) => Result<Record<string, unknown> | null, JmapError>;
  };
  /** The collection as /get renders it. */
  render: (collection: V, ctx: MethodContext) => Record<string, unknown>;
  rights: (isDefault: boolean, ctx: MethodContext) => Record<string, boolean>;
  get: (ctx: MethodContext, id: string) => V | null;
  /** Makes the collection, with `shares`, the create's `shareWith` paths, once checked. */
  create: (
    ctx: MethodContext,
    input: Record<string, unknown>,
    shares: Record<string, unknown>
  ) => StoreResult<string>;
  update: (
    ctx: MethodContext,
    id: string,
    patch: Record<string, unknown>
  ) => StoreResult<void>;
  destroy: (
    ctx: MethodContext,
    id: string,
    removeContents: boolean
  ) => StoreResult<void>;
  setDefault: (ctx: MethodContext, id: string) => StoreResult<string[]>;
}

/** What a restricted app password needs, beside its type's write, to change `shareWith` (ADR 0065). */
export const SHARE_WITH_NEEDS: readonly Permission[] = ["manage"];

/**
 * The refusal of a create's or an update's `shareWith` paths by a restricted app password, checked
 * before anything is written; null when it has none or may share.
 */
const shareWithRefusal = (
  ctx: MethodContext,
  shares: Record<string, unknown>
): JmapError | null =>
  Object.keys(shares).length > 0 ? lacking(ctx.allow, SHARE_WITH_NEEDS) : null;

/** Whether a property path writes `shareWith`, whole or one sharee. */
const isShareWith = (path: string): boolean =>
  path === "shareWith" || path.startsWith("shareWith/");

/** An object without its `shareWith` paths, and those paths apart. */
export const splitShareWith = (
  raw: Record<string, unknown>
): { rest: Record<string, unknown>; shares: Record<string, unknown> } => ({
  rest: Object.fromEntries(
    Object.entries(raw).filter(([path]) => !isShareWith(path))
  ),
  shares: Object.fromEntries(
    Object.entries(raw).filter(([path]) => isShareWith(path))
  ),
});

/** Writes `shares`, an update's `shareWith` paths; what it reports joins the result. */
const writeSharesOf = <V extends { id: string; isDefault: boolean }>(
  spec: CollectionSpec<V>,
  ctx: MethodContext,
  id: string,
  shares: Record<string, unknown>
): Result<Record<string, unknown> | null, JmapError> =>
  Object.keys(shares).length === 0
    ? Result.ok(null)
    : spec.shareWith.write(ctx, id, shares);

/** The refusal of a reader's, or a sharee's, change of a property not their own; else null. */
const readerRefusal = (
  ctx: MethodContext,
  patch: Record<string, unknown>,
  own: readonly string[] | undefined
): JmapError | null => {
  const shared = Object.keys(patch).find((name) => !own?.includes(name));
  if (ctx.role !== "reader" || shared === undefined) {
    return null;
  }
  return jmapError(
    "forbidden",
    ctx.sharesOnly === true
      ? `changing ${shared} needs a Grant on the Account`
      : `the reader Role cannot change ${shared}`
  );
};

/** The properties a caller below member may change on this type, if any. */
const ownPropertiesOf = <V extends { id: string; isDefault: boolean }>(
  spec: CollectionSpec<V>,
  ctx: MethodContext
): readonly string[] | undefined =>
  typeof spec.ownProperties === "function"
    ? spec.ownProperties(ctx)
    : spec.ownProperties;

/** The defined client-set properties of a parsed object. */
const definedOf = (object: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined)
  );

/** A create's server-set properties and the defaults of those the client left out (RFC 8620 §5.3). */
const createdDefaults = <V extends { id: string; isDefault: boolean }>(
  spec: CollectionSpec<V>,
  ctx: MethodContext,
  id: string,
  raw: Record<string, unknown>
): Args => {
  const collection = spec.get(ctx, id) as Record<string, unknown> | null;
  const out: Args = {
    id,
    isDefault: false,
    myRights: spec.rights(false, ctx),
  };
  for (const property of spec.clientSet) {
    if (raw[property] === undefined) {
      out[property] = collection?.[property];
    }
  }
  return out;
};

const createOne = <V extends { id: string; isDefault: boolean }>(
  spec: CollectionSpec<V>,
  ctx: MethodContext,
  input: Record<string, unknown>
): Result<Args, JmapError> => {
  const { rest: raw, shares } = splitShareWith(input);
  const refused = shareWithRefusal(ctx, shares);
  if (refused !== null) {
    return Result.err(refused);
  }
  const shareWith = Object.keys(shares).length > 0 ? spec.shareWith : undefined;
  const checked = shareWith?.check(ctx, shares);
  if (checked?.isErr()) {
    return checked;
  }
  const parsed = spec.createSchema.safeParse(raw);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const created = wire(spec.create(ctx, definedOf(parsed.data), shares));
  if (created.isErr()) {
    return created;
  }
  return Result.ok({
    ...createdDefaults(spec, ctx, created.value, raw),
    ...(shareWith === undefined
      ? { shareWith: null }
      : shareWith.report(ctx, created.value, shares)),
  });
};

const updateOne = <V extends { id: string; isDefault: boolean }>(
  spec: CollectionSpec<V>,
  ctx: MethodContext,
  id: string,
  input: Record<string, unknown>
): Result<Record<string, unknown> | null, JmapError> => {
  const current = spec.get(ctx, id);
  if (!current) {
    return Result.err(jmapError("notFound"));
  }
  const { rest: raw, shares } = splitShareWith(input);
  const refused = shareWithRefusal(ctx, shares);
  if (refused !== null) {
    return Result.err(refused);
  }
  const patch = withoutUnchanged(
    raw,
    spec.render(current, ctx),
    spec.serverSet
  );
  const notOwn = readerRefusal(ctx, patch, ownPropertiesOf(spec, ctx));
  if (notOwn) {
    return Result.err(notOwn);
  }
  const parsed = spec.patchSchema.safeParse(patch);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const updated = wire(spec.update(ctx, id, definedOf(parsed.data)));
  if (updated.isErr()) {
    return updated;
  }
  return writeSharesOf(spec, ctx, id, shares);
};

/**
 * The collections whose `isDefault` the call's `onSuccessSetIsDefault` changed, into its results.
 * An id not found is ignored, and the current default stays.
 */
const applyDefault = <V extends { id: string; isDefault: boolean }>(
  spec: CollectionSpec<V>,
  ctx: MethodContext,
  raw: string,
  results: {
    created: Record<string, Args>;
    updated: Record<string, Record<string, unknown> | null>;
  }
): void => {
  const id = resolveId(ctx, raw);
  const changed = id === null ? null : spec.setDefault(ctx, id);
  if (changed === null || changed.isErr()) {
    return;
  }
  const creationOf = new Map(
    Object.entries(results.created).map(([creationId, object]) => [
      String(object.id),
      creationId,
    ])
  );
  for (const changedId of changed.value) {
    const isDefault = changedId === id;
    const value = { isDefault, myRights: spec.rights(isDefault, ctx) };
    const creationId = creationOf.get(changedId);
    if (creationId === undefined) {
      results.updated[changedId] = { ...results.updated[changedId], ...value };
    } else {
      results.created[creationId] = {
        ...results.created[creationId],
        ...value,
      };
    }
  }
};

/**
 * A call a reader may make: one that only updates, of a type with own values (`ownProperties`),
 * which `updateOne` keeps them to.
 */
const ownUpdatesOnly = <V extends { id: string; isDefault: boolean }>(
  spec: CollectionSpec<V>,
  ctx: MethodContext,
  input: {
    create?: Record<string, unknown> | null | undefined;
    destroy?: unknown[] | null | undefined;
    onSuccessSetIsDefault?: string | null | undefined;
  }
): boolean =>
  ownPropertiesOf(spec, ctx) !== undefined &&
  Object.keys(input.create ?? {}).length === 0 &&
  (input.destroy ?? []).length === 0 &&
  (input.onSuccessSetIsDefault ?? null) === null;

/** The collection type's /set (RFC 8620 §5.3, with `onSuccessSetIsDefault` and the destroy argument). */
export const collectionSet =
  <V extends { id: string; isDefault: boolean }>(spec: CollectionSpec<V>) =>
  (args: Args, ctx: MethodContext): MethodResult => {
    const parsed = parseArgs(
      z.object({
        ...SET_ARGS,
        [spec.removeArgument]: z.boolean().optional(),
        onSuccessSetIsDefault: IdRef.nullable().optional(),
      }),
      args
    );
    if (parsed.isErr()) {
      return parsed;
    }
    const input = parsed.value as z.infer<z.ZodObject<typeof SET_ARGS>> & {
      onSuccessSetIsDefault?: string | null;
    } & Record<string, unknown>;
    const view = spec.view?.(ctx) ?? subscriberOf(ctx);
    const oldState = startWriteSet(
      ctx,
      spec.type,
      input,
      ownUpdatesOnly(spec, ctx, input) || spec.rightsPerObject?.(ctx) === true,
      view
    );
    if (oldState.isErr()) {
      return oldState;
    }
    const removeContents = input[spec.removeArgument] === true;
    const { created, notCreated } = createEach(ctx, input.create, (raw) =>
      createOne(spec, ctx, raw)
    );
    const updates = updateEach(ctx, input.update, (id, patch) =>
      updateOne(spec, ctx, id, patch)
    );
    const destroys = destroyEach(ctx, input.destroy, (id) =>
      wire(spec.destroy(ctx, id, removeContents))
    );
    const failed =
      Object.keys(notCreated).length +
      Object.keys(updates.notUpdated).length +
      Object.keys(destroys.notDestroyed).length;
    if (failed === 0 && typeof input.onSuccessSetIsDefault === "string") {
      applyDefault(spec, ctx, input.onSuccessSetIsDefault, {
        created,
        updated: updates.updated,
      });
    }
    return Result.ok(
      setResponse({
        accountId: ctx.accountId,
        created,
        newState: stateOf(ctx.store, spec.type, view),
        notCreated,
        oldState: oldState.value,
        ...updates,
        ...destroys,
      })
    );
  };

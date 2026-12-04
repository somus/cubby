// `shareWith` (RFC 9670 §4) on a shared collection type, Address books (RFC 9610 §2) and Calendars
// (JMAP Calendars 4): parsing a create's or update's `shareWith` into the store's share requests,
// writing them, and reporting the stored value. The rights are the store's letters (ADR 0031); a
// type gives only how its rights object maps onto them.
import { Result } from "@cubby/result";
import type {
  Letters,
  ShareActor,
  ShareRequest,
  ShareTarget,
  StateView,
} from "@cubby/store";
import { z } from "zod";

import { listedGet } from "../mail/common";
import { fromTagged, jmapError } from "./errors";
import type { JmapError, TaggedLike } from "./errors";
import type { MethodContext } from "./types";

/**
 * Whether the caller's rights are decided object by object, by the shares on each collection: a
 * sharee, or a reader who also has shares. Everyone else's follow their Role (ADR 0031).
 */
export const rightsPerObject = (
  ctx: Partial<Pick<MethodContext, "role" | "shares" | "sharesOnly">>
): boolean =>
  ctx.shares !== undefined &&
  (ctx.sharesOnly === true || ctx.role === "reader");

/** How one collection type shares (`shareWith`) through the store. */
export interface SharedType {
  /** The type's rights, each a key a `shareWith` value names. */
  rights: readonly string[];
  /** The letters a rights object grants. */
  letters: (rights: Record<string, boolean | undefined>) => Letters;
  /** One sharee's `shareWith` value, every key named (Bulwark compares all). */
  render: (letters: Letters, isDefault: boolean) => Record<string, boolean>;
  /** Every collection's shares, by collection id then Principal id. */
  shares: (ctx: MethodContext) => Map<string, Map<string, Letters>>;
  isDefault: (ctx: MethodContext, id: string) => boolean;
  /** Whether the caller holds `mayShare` on a new collection. */
  mayShareNew: (ctx: MethodContext) => boolean;
  write: (
    ctx: MethodContext,
    id: string,
    requests: readonly ShareRequest[],
    context: { actor: ShareActor; targets: ReadonlyMap<string, ShareTarget> }
  ) => Result<void, TaggedLike>;
}

/** A collection's `shareWith`: each sharee with every right named, or null. */
export const shareWithOf = (
  type: SharedType,
  shares: ReadonlyMap<string, Letters> | undefined,
  isDefault: boolean
): Record<string, Record<string, boolean>> | null =>
  shares === undefined || shares.size === 0
    ? null
    : Object.fromEntries(
        [...shares].map(([principalId, letters]) => [
          principalId,
          type.render(letters, isDefault),
        ])
      );

const invalidShare = (path: string, description: string) =>
  Result.err(
    jmapError("invalidProperties", description, { properties: [path] })
  );

/** One sharee's requested letters, from a rights object or null; null when it is malformed. */
const lettersOf = (type: SharedType, value: unknown): Letters | null => {
  const parsed = z
    .strictObject(
      Object.fromEntries(
        type.rights.map((right) => [right, z.boolean().optional()])
      )
    )
    .nullable()
    .safeParse(value);
  if (!parsed.success) {
    return null;
  }
  return parsed.data === null ? "" : type.letters(parsed.data);
};

const rightsMessage = (type: SharedType): string =>
  `rights are ${type.rights.join(", ")}, each a boolean`;

/** A whole `shareWith`: each sharee it names, and the removal of each it leaves out of `current`. */
const wholeRequests = (
  type: SharedType,
  value: unknown,
  current: ReadonlyMap<string, Letters>
): Result<ShareRequest[], JmapError> => {
  if (value !== null && (typeof value !== "object" || Array.isArray(value))) {
    return invalidShare(
      "shareWith",
      "shareWith must be a map of Principal ids to rights"
    );
  }
  const asked = (value ?? {}) as Record<string, unknown>;
  const requests: ShareRequest[] = [...current.keys()]
    .filter((principalId) => !Object.hasOwn(asked, principalId))
    .map((principalId) => ({ letters: "", principalId }));
  for (const [principalId, rights] of Object.entries(asked)) {
    const letters = lettersOf(type, rights);
    if (letters === null) {
      return invalidShare(`shareWith/${principalId}`, rightsMessage(type));
    }
    requests.push({ letters, principalId });
  }
  return Result.ok(requests);
};

/** A `shareWith/<principalId>` path: one sharee, with rights or null. */
const pathRequest = (
  type: SharedType,
  path: string,
  value: unknown
): Result<ShareRequest, JmapError> => {
  const principalId = path.slice("shareWith/".length);
  const letters = lettersOf(type, value);
  return principalId === "" || principalId.includes("/") || letters === null
    ? invalidShare(
        path,
        "a shareWith path names one Principal, with rights or null"
      )
    : Result.ok({ letters, principalId });
};

/**
 * The share requests in a create or a patch: a whole `shareWith`, which also removes every sharee it
 * leaves out of `current`, or `shareWith/<principalId>` paths, one sharee each. Empty when the
 * object names neither.
 */
const shareRequestsOf = (
  type: SharedType,
  raw: Record<string, unknown>,
  current: ReadonlyMap<string, Letters>
): Result<ShareRequest[], JmapError> => {
  const requests: ShareRequest[] = [];
  for (const [path, value] of Object.entries(raw)) {
    const found =
      path === "shareWith"
        ? wholeRequests(type, value, current)
        : pathRequest(type, path, value).map((request) => [request]);
    if (found.isErr()) {
      return found;
    }
    requests.push(...found.value);
  }
  return Result.ok(requests);
};

const sharingOff = () =>
  Result.err(jmapError("forbidden", "sharing is switched off on this server"));

/** Writes a collection's share requests through the store; `forbidden` while sharing is off. */
const writeShares = (
  type: SharedType,
  ctx: MethodContext,
  id: string,
  requests: readonly ShareRequest[]
): Result<void, JmapError> => {
  if (requests.length === 0) {
    return Result.ok();
  }
  if (!ctx.sharing?.enabled) {
    return sharingOff();
  }
  const written = type.write(ctx, id, requests, {
    actor: ctx.sharing.actor,
    targets: ctx.sharing.targets,
  });
  return written.isErr() ? Result.err(fromTagged(written.error)) : Result.ok();
};

/**
 * A new collection's `shareWith`, checked before the collection is made: sharing on, the creator
 * may share, and every Principal one the edge resolved and not this Account's own.
 */
const checkNewShares = (
  type: SharedType,
  ctx: MethodContext,
  raw: Record<string, unknown>
): Result<null, JmapError> => {
  const requests = shareRequestsOf(type, raw, new Map());
  if (requests.isErr()) {
    return requests;
  }
  const granted = requests.value.filter((request) => request.letters !== "");
  if (granted.length === 0) {
    return Result.ok(null);
  }
  if (!ctx.sharing?.enabled) {
    return sharingOff();
  }
  if (!type.mayShareNew(ctx)) {
    return Result.err(
      jmapError("forbidden", "changing shareWith needs mayShare")
    );
  }
  const unknown = granted.find(
    ({ principalId }) =>
      principalId === ctx.accountId || !ctx.sharing?.targets.has(principalId)
  );
  return unknown === undefined
    ? Result.ok(null)
    : Result.err(
        jmapError("invalidProperties", `no Principal ${unknown.principalId}`, {
          properties: [`shareWith/${unknown.principalId}`],
        })
      );
};

/**
 * The stored `shareWith` of a collection, when it differs from what was asked: a right granted
 * alone carries the read it implies (RFC 8620 §5.3: a value stored otherwise is reported).
 */
const reportShareWith = (
  type: SharedType,
  ctx: MethodContext,
  id: string,
  raw: Record<string, unknown>
): Record<string, unknown> | null => {
  const stored = shareWithOf(
    type,
    type.shares(ctx).get(id),
    type.isDefault(ctx, id)
  );
  const same = Object.entries(raw).every(([path, value]) =>
    path === "shareWith"
      ? JSON.stringify(value ?? null) === JSON.stringify(stored)
      : JSON.stringify(value ?? null) ===
        JSON.stringify(stored?.[path.slice("shareWith/".length)] ?? null)
  );
  return same ? null : { shareWith: stored };
};

/** An update's `shareWith` paths, written; the stored `shareWith` when it differs from the ask. */
const writeShareWith = (
  type: SharedType,
  ctx: MethodContext,
  id: string,
  raw: Record<string, unknown>
): Result<Record<string, unknown> | null, JmapError> => {
  const requests = shareRequestsOf(
    type,
    raw,
    type.shares(ctx).get(id) ?? new Map<string, Letters>()
  );
  if (requests.isErr()) {
    return requests;
  }
  const written = writeShares(type, ctx, id, requests.value);
  return written.isErr()
    ? written
    : Result.ok(reportShareWith(type, ctx, id, raw));
};

/**
 * A shared collection type's /get. The shares table is read only when `shareWith` is asked for,
 * so a get without it costs the owner and a Grant holder what it did.
 */
export const sharedGet = <V extends { id: string }>(spec: {
  type: "AddressBook" | "Calendar";
  shared: SharedType;
  known: ReadonlySet<string>;
  view: (ctx: MethodContext) => StateView;
  list: (ctx: MethodContext) => readonly V[];
  render: (
    collection: V,
    ctx: MethodContext,
    shares: ReadonlyMap<string, Map<string, Letters>> | null
  ) => Record<string, unknown>;
}) =>
  listedGet<V, ReadonlyMap<string, Map<string, Letters>> | null>({
    ...spec,
    prepare: (ctx, properties) =>
      properties === null || properties.includes("shareWith")
        ? spec.shared.shares(ctx)
        : null,
  });

/** `collectionSet`'s `shareWith` for a type. */
export const shareWithSpec = (type: SharedType) => ({
  check: (ctx: MethodContext, raw: Record<string, unknown>) =>
    checkNewShares(type, ctx, raw),
  report: (ctx: MethodContext, id: string, raw: Record<string, unknown>) =>
    reportShareWith(type, ctx, id, raw),
  write: (ctx: MethodContext, id: string, raw: Record<string, unknown>) =>
    writeShareWith(type, ctx, id, raw),
});

/** A new collection's share requests, which `check` passed; none when they grant nothing. */
export const newShares = (
  type: SharedType,
  ctx: MethodContext,
  raw: Record<string, unknown>
):
  | {
      actor: ShareActor;
      requests: ShareRequest[];
      targets: ReadonlyMap<string, ShareTarget>;
    }
  | undefined => {
  const requests = shareRequestsOf(type, raw, new Map()).unwrap();
  return ctx.sharing === undefined ||
    requests.every((request) => request.letters === "")
    ? undefined
    : { actor: ctx.sharing.actor, requests, targets: ctx.sharing.targets };
};

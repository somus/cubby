// Mailbox/set (RFC 8621 §2.5): create, update (rename, move, sortOrder, isSubscribed, shareWith)
// and destroy. A sharee changes their own `isSubscribed` (ADR 0033), makes children where their
// shares give `mayCreateChild` (ADR 0057 R8), and renames, moves and destroys where they give
// `mayRename` and `mayDelete` (R9).
import { Result } from "@cubby/result";
import { roleLetters, withChild } from "@cubby/store";
import type {
  DestroyBudget,
  MailboxPatch,
  MailboxView,
  ShareCreator,
} from "@cubby/store";
import { z } from "zod";

import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import { lacking } from "../core/permissions";
import { newShares, shareWithSpec } from "../core/share-with";
import type {
  Args,
  MethodContext,
  MethodNeeds,
  MethodResult,
} from "../core/types";
import { splitShareWith } from "./collection";
import {
  countSet,
  destroyEach,
  IdRef,
  parseArgs,
  requireWrite,
  resolveId,
  setPreconditions,
  subscriberOf,
  UnsignedInt,
  updateEach,
  wire,
  invalidObject,
  setResponse,
  withoutUnchanged,
  SET_ARGS,
} from "./common";
import { mailboxState, renderMailbox } from "./mailbox";
import {
  MAILBOXES_SHARED,
  mailboxRightsOf,
  readableMailboxes,
  throughShares,
  visibleMailboxes,
} from "./sharing";

const SHARE_WITH = shareWithSpec(MAILBOXES_SHARED);

/**
 * What a restricted app password needs for each object of a Mailbox/set (ADR 0065): an update by
 * the properties it changes, its own subscription a matter of organising; destroying a Mailbox's
 * Emails with it (`onDestroyRemoveEmails`) also needs `mail:destroy`.
 */
export const MAILBOX_SET_NEEDS = {
  all: [],
  create: ["manage"],
  destroy: ["manage"],
  update: [],
  when: {
    isSubscribed: ["mail:organise"],
    name: ["manage"],
    onDestroyRemoveEmails: ["mail:destroy"],
    parentId: ["manage"],
    shareWith: ["manage"],
    sortOrder: ["manage"],
  },
} as const satisfies MethodNeeds;

const CreateObject = z.strictObject({
  isSubscribed: z.boolean().optional(),
  name: z.string(),
  parentId: IdRef.nullable().optional(),
  role: z.null().optional(),
  sortOrder: UnsignedInt.optional(),
});

// In a PatchObject a null sets a property to its default (RFC 8620 §5.3): 0 for sortOrder.
const PatchSortOrder = UnsignedInt.nullable()
  .transform((value) => value ?? 0)
  .optional();
const PatchObject = z.strictObject({
  isSubscribed: z.boolean().optional(),
  name: z.string().optional(),
  parentId: IdRef.nullable().optional(),
  role: z.string().nullable().optional(),
  sortOrder: PatchSortOrder,
});

// SET_ARGS with this type's own arguments in their sorted place: zod reports issues in key order.
const { update: UPDATE, ...BEFORE_UPDATE } = SET_ARGS;
const SetArgs = z.object({
  ...BEFORE_UPDATE,
  onDestroyRemoveEmails: z.boolean().optional(),
  update: UPDATE,
});

/** A `parentId` naming a creation id the request did not create. */
const unknownParent = () =>
  Result.err(
    jmapError("invalidProperties", "unknown parent creation id", {
      properties: ["parentId"],
    })
  );

/** Who makes a Mailbox through Mailbox shares (`throughShares`), as the store checks them. */
const creatorOf = (ctx: MethodContext): ShareCreator | undefined =>
  throughShares(ctx) && ctx.shares !== undefined
    ? {
        access: ctx.shares,
        role: ctx.sharesOnly === true ? "" : roleLetters(ctx.role),
        sharesOnly: ctx.sharesOnly === true,
      }
    : undefined;

/**
 * The store's refusal of a create, rename or move, as the caller may see it: a sibling's name held
 * by a Mailbox a sharee cannot see is told taken, never with its id (SH6), as a ContactCard's uid is.
 */
const nameRefusal = (
  ctx: MethodContext,
  error: Parameters<typeof fromTagged>[0]
): JmapError =>
  error._tag === "alreadyExists" &&
  readableMailboxes(ctx)?.includes(Number(error.existingId)) === false
    ? jmapError(
        "invalidProperties",
        "a sibling Mailbox already has this name",
        {
          properties: ["name"],
        }
      )
    : fromTagged(error);

/**
 * A Mailbox made under `parentId`: one made through shares holds the maker's copy of its parent's
 * share, which the rest of the call sees (`withChild`).
 */
const madeUnder = (
  ctx: MethodContext,
  creator: ShareCreator | undefined,
  parentId: string | null,
  id: string
): string => {
  if (creator !== undefined && parentId !== null) {
    ctx.shares = withChild(creator.access, parentId, id);
  }
  return id;
};

const createOne = (
  ctx: MethodContext,
  object: z.infer<typeof CreateObject>,
  shares: Record<string, unknown>
): Result<string, JmapError> => {
  let parentId: string | null = null;
  if (object.parentId !== undefined && object.parentId !== null) {
    parentId = resolveId(ctx, object.parentId);
    if (parentId === null) {
      return unknownParent();
    }
  }
  const options: { sortOrder?: number; isSubscribed?: boolean } = {};
  if (object.sortOrder !== undefined) {
    options.sortOrder = object.sortOrder;
  }
  if (object.isSubscribed !== undefined) {
    options.isSubscribed = object.isSubscribed;
  }
  const creator = creatorOf(ctx);
  const created = ctx.store.createMailbox(
    object.name,
    parentId,
    options,
    subscriberOf(ctx),
    ctx.sharing?.actor,
    newShares(MAILBOXES_SHARED, ctx, shares),
    creator
  );
  return created.isErr()
    ? Result.err(nameRefusal(ctx, created.error))
    : Result.ok(madeUnder(ctx, creator, parentId, created.value));
};

/**
 * A create asking for role `all` names the Archive instead (docs/jmap-conformance.md item M2):
 * Cubby stores no All Mail Mailbox, and Archive holds mail in no other Mailbox. A migration tool
 * that reuses `existingId` then files Gmail's All Mail there. Other roles stay refused.
 */
const allMailToArchive = (ctx: MethodContext): JmapError =>
  jmapError(
    "alreadyExists",
    "there is no All Mail Mailbox; mail in no other Mailbox belongs in Archive",
    { existingId: ctx.store.mailboxIdByRole("archive") }
  );

/**
 * A create through Mailbox shares names no role: refused before any role Mailbox is looked up, so
 * the answer is the same whether that role's Mailbox exists or is one they see (SH6).
 */
const roleThroughShares = (
  ctx: MethodContext,
  role: unknown
): JmapError | null =>
  role !== undefined && role !== null && throughShares(ctx)
    ? jmapError(
        "invalidProperties",
        "a Mailbox made through a share takes no role",
        {
          properties: ["role"],
        }
      )
    : null;

interface PendingCreate {
  object: z.infer<typeof CreateObject>;
  shares: Record<string, unknown>;
}

/** One create's object and its `shareWith` paths, checked; or why it is refused before anything is made. */
const parseCreate = (
  ctx: MethodContext,
  input: Record<string, unknown>
): Result<PendingCreate, JmapError> => {
  const refused = lacking(ctx.allow, MAILBOX_SET_NEEDS.create);
  if (refused !== null) {
    return Result.err(refused);
  }
  const { rest: raw, shares } = splitShareWith(input);
  const roleRefused = roleThroughShares(ctx, raw.role);
  if (roleRefused !== null) {
    return Result.err(roleRefused);
  }
  if (raw.role === "all") {
    return Result.err(allMailToArchive(ctx));
  }
  const checked =
    Object.keys(shares).length === 0
      ? Result.ok(null)
      : SHARE_WITH.check(ctx, shares);
  if (checked.isErr()) {
    return checked;
  }
  const parsed = CreateObject.safeParse(raw);
  return parsed.success
    ? Result.ok({ object: parsed.data, shares })
    : Result.err(invalidObject(parsed.error));
};

/** A made Mailbox's `created` entry: its server-set values and the defaults left out. */
const createdEntry = (
  ctx: MethodContext,
  id: string,
  shares: Record<string, unknown>
): Args => {
  const view = ctx.store
    .listMailboxes(subscriberOf(ctx))
    .find((m) => m.id === id);
  return {
    id,
    isSubscribed: view?.isSubscribed ?? true,
    myRights: mailboxRightsOf(ctx, id, false),
    role: null,
    ...SHARE_WITH.report(ctx, id, shares),
    sortOrder: view?.sortOrder ?? 0,
    totalEmails: 0,
    totalThreads: 0,
    unreadEmails: 0,
    unreadThreads: 0,
  };
};

/** Creates in dependency order, so a child may name a parent created in the same call. */
const createAll = (
  ctx: MethodContext,
  create: Record<string, Record<string, unknown>>,
  created: Record<string, Args>,
  notCreated: Record<string, JmapError>
): void => {
  const pending = new Map<string, PendingCreate>();
  for (const [creationId, input] of Object.entries(create)) {
    const parsed = parseCreate(ctx, input);
    if (parsed.isErr()) {
      notCreated[creationId] = parsed.error;
    } else {
      pending.set(creationId, parsed.value);
    }
  }
  const waitsOnPending = ({ object: o }: PendingCreate) =>
    typeof o.parentId === "string" &&
    o.parentId.startsWith("#") &&
    pending.has(o.parentId.slice(1));
  let progress = true;
  while (pending.size > 0 && progress) {
    progress = false;
    for (const [creationId, next] of pending) {
      if (waitsOnPending(next) && pending.size > 1) {
        continue;
      }
      pending.delete(creationId);
      progress = true;
      const result = createOne(ctx, next.object, next.shares);
      if (result.isErr()) {
        notCreated[creationId] = result.error;
        continue;
      }
      ctx.createdIds.set(creationId, result.value);
      created[creationId] = createdEntry(ctx, result.value, next.shares);
    }
  }
  for (const creationId of pending.keys()) {
    notCreated[creationId] = jmapError(
      "invalidProperties",
      "parentId refers to a creation that failed",
      {
        properties: ["parentId"],
      }
    );
  }
};

/** Server-set Mailbox properties a client may repeat unchanged in an update (RFC 8620 §5.3). */
const SERVER_SET = [
  "id",
  "myRights",
  "totalEmails",
  "unreadEmails",
  "totalThreads",
  "unreadThreads",
];

/** A patch value that changes the current one. */
const differs = <T>(next: T | undefined, current: T): boolean =>
  next !== undefined && next !== current;

/** Why a restricted app password may not apply a patch, by each property it changes, or null. */
const permissionRefusal = (
  ctx: MethodContext,
  current: MailboxView,
  patch: MailboxPatch
): JmapError | null => {
  if (ctx.allow === undefined) {
    return null;
  }
  for (const key of [
    "isSubscribed",
    "name",
    "parentId",
    "sortOrder",
  ] as const) {
    const refused = differs(patch[key], current[key])
      ? lacking(ctx.allow, MAILBOX_SET_NEEDS.when[key])
      : null;
    if (refused !== null) {
      return refused;
    }
  }
  return null;
};

/**
 * Why the caller's Role may not apply a patch, or null. A reader changes only their own subscription
 * (docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md); values equal to the current ones
 * change nothing.
 */
const refusal = (
  ctx: MethodContext,
  current: MailboxView,
  patch: MailboxPatch
): JmapError | null => {
  const renames =
    differs(patch.name, current.name) ||
    differs(patch.parentId, current.parentId);
  if (
    ctx.role === "reader" &&
    ((renames && !throughShares(ctx)) ||
      differs(patch.sortOrder, current.sortOrder))
  ) {
    return jmapError(
      "forbidden",
      "the reader Role can change only isSubscribed"
    );
  }
  if (
    renames &&
    !mailboxRightsOf(ctx, current.id, current.role !== null).mayRename
  ) {
    return jmapError("forbidden", "this Mailbox cannot be renamed or moved");
  }
  return null;
};

/** The caller's Principal id when they reach the Account by shares alone, else null. */
const shareeOf = (ctx: MethodContext): string | null =>
  ctx.sharesOnly === true ? (ctx.shares?.principalId ?? null) : null;

const writePatch = (
  ctx: MethodContext,
  current: MailboxView,
  raw: Record<string, unknown>
): Result<void, JmapError> => {
  const parsed = PatchObject.safeParse(
    withoutUnchanged(raw, renderMailbox(current, ctx), SERVER_SET)
  );
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const { role, parentId, ...rest } = parsed.data;
  if (role !== undefined && role !== current.role) {
    return Result.err(
      jmapError("invalidProperties", "role cannot be changed", {
        properties: ["role"],
      })
    );
  }
  const patch: MailboxPatch = Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value !== undefined)
  );
  if (parentId !== undefined) {
    const resolved = parentId === null ? null : resolveId(ctx, parentId);
    if (parentId !== null && resolved === null) {
      return unknownParent();
    }
    patch.parentId = resolved;
  }
  const refused =
    permissionRefusal(ctx, current, patch) ?? refusal(ctx, current, patch);
  if (refused) {
    return Result.err(refused);
  }
  return ctx.store
    .updateMailbox(
      current.id,
      patch,
      subscriberOf(ctx),
      shareeOf(ctx),
      creatorOf(ctx),
      ctx.sharedAccount === true
    )
    .mapError((problem) => nameRefusal(ctx, problem));
};

/**
 * An update's Mailbox patch, written, then its `shareWith` paths; what the shares write reports.
 * A sharee's own subscription moves the Directory's edge (`updateMailbox`'s `sharee`).
 */
const updateOne = (
  ctx: MethodContext,
  current: MailboxView,
  input: Record<string, unknown>
): Result<Record<string, unknown> | null, JmapError> => {
  const { rest: raw, shares } = splitShareWith(input);
  // A refused `shareWith` refuses the whole update, so check it before anything is written.
  const refused =
    Object.keys(shares).length > 0
      ? lacking(ctx.allow, MAILBOX_SET_NEEDS.when.shareWith)
      : null;
  if (refused !== null) {
    return Result.err(refused);
  }
  if (
    Object.keys(shares).length > 0 &&
    !mailboxRightsOf(ctx, current.id, current.role !== null).mayShare
  ) {
    return Result.err(
      jmapError("forbidden", "changing shareWith needs mayShare")
    );
  }
  const updated = writePatch(ctx, current, raw);
  return updated.isErr() || Object.keys(shares).length === 0
    ? updated.map(() => null)
    : SHARE_WITH.write(ctx, current.id, shares);
};

/** How many Mailboxes are above `id`, up to the first the caller does not see (`seen`). */
const depth = (
  byId: Map<string, MailboxView>,
  id: string,
  seen: (id: string) => boolean
): number => {
  let n = 0;
  let cursor = byId.get(id)?.parentId ?? null;
  while (cursor !== null && seen(cursor) && n <= byId.size) {
    n += 1;
    cursor = byId.get(cursor)?.parentId ?? null;
  }
  return n;
};

const destroyOne = (
  ctx: MethodContext,
  byId: Map<string, MailboxView>,
  id: string,
  onDestroyRemoveEmails: boolean,
  budget: DestroyBudget | null | undefined
): Result<boolean, JmapError> => {
  const mailbox = byId.get(id);
  if (!mailbox || readableMailboxes(ctx)?.includes(Number(id)) === false) {
    return Result.err(jmapError("notFound"));
  }
  const refused =
    lacking(ctx.allow, MAILBOX_SET_NEEDS.destroy) ??
    (onDestroyRemoveEmails && mailbox.totalEmails > 0
      ? lacking(ctx.allow, MAILBOX_SET_NEEDS.when.onDestroyRemoveEmails)
      : null);
  if (refused !== null) {
    return Result.err(refused);
  }
  if (!mailboxRightsOf(ctx, mailbox.id, mailbox.role !== null).mayDelete) {
    return Result.err(
      jmapError(
        "forbidden",
        mailbox.role === null
          ? "this Mailbox gives no mayDelete"
          : "role Mailboxes cannot be destroyed"
      )
    );
  }
  return wire(
    ctx.store.destroyMailbox(
      mailbox.id,
      onDestroyRemoveEmails,
      ctx.sharing?.actor,
      budget,
      creatorOf(ctx)
    )
  );
};

/**
 * A call a reader may make: one that destroys nothing and creates nothing, or any through Mailbox
 * shares (`throughShares`, each create checked by its parent's letters, each rename, move and
 * destroy by the Mailbox's). `updateOne` lets other readers change their own `isSubscribed` and
 * nothing else, which is a preference of theirs, not Account data.
 */
const readerMay = (
  ctx: MethodContext,
  value: z.infer<typeof SetArgs>
): boolean =>
  throughShares(ctx) ||
  (Object.keys(value.create ?? {}).length === 0 &&
    (value.destroy ?? []).length === 0);

const mailboxSet = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(SetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { create, update, destroy, ifInState, onDestroyRemoveEmails } =
    parsed.value;
  const oldState = mailboxState(ctx);
  const ready = setPreconditions(ctx, {
    allowed: readerMay(ctx, parsed.value) ? Result.ok() : requireWrite(ctx),
    count: countSet(parsed.value),
    ifInState,
    state: oldState,
  });
  if (ready.isErr()) {
    return ready;
  }
  const created: Record<string, Args> = {};
  const notCreated: Record<string, JmapError> = {};
  createAll(ctx, create ?? {}, created, notCreated);

  const updates = updateEach(ctx, update, (id, patch) => {
    const current = visibleMailboxes(ctx).find((m) => m.id === id);
    return current
      ? updateOne(ctx, current, patch)
      : Result.err(jmapError("notFound"));
  });

  // Children before parents, so a whole subtree can be destroyed in one call; for a sharee, by the
  // depth they see, so the order counts no ancestor hidden from them.
  const byId = new Map(ctx.store.listMailboxes().map((m) => [m.id, m]));
  const readable = readableMailboxes(ctx);
  const seen = (id: string) => readable?.includes(Number(id)) ?? true;
  const level = (raw: string) => {
    const id = resolveId(ctx, raw);
    return id === null ? 0 : depth(byId, id, seen);
  };
  const ordered = (destroy ?? []).toSorted((a, b) => level(b) - level(a));
  // Only the first Mailbox whose Emails go removes a slice of them in this call; the others' go in
  // their jobs, so the call does one slice of work however many Mailboxes it destroys (ADR 0044),
  // and the slice draws on the request's destroy budget (ADR 0046).
  let sliced = false;
  const destroys = destroyEach(ctx, ordered, (id) => {
    const done = destroyOne(
      ctx,
      byId,
      id,
      onDestroyRemoveEmails ?? false,
      sliced ? null : ctx.destroyBudget
    );
    sliced ||= done.isOk() && done.value;
    return done.isOk() ? Result.ok() : Result.err(done.error);
  });
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created,
      newState: mailboxState(ctx),
      notCreated,
      oldState,
      ...updates,
      ...destroys,
    })
  );
};

export const mailboxSetMethod = mailboxSet;

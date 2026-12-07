// Email/set (RFC 8621 §4.6): create drafts through the caller's MIME builder, patch Keywords and
// Mailboxes, destroy.
import { MAX_DEPTH } from "@cubby/mime";
import { Panic, Result } from "@cubby/result";
import type { EmailPatch } from "@cubby/store";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import {
  admits,
  draftBuild,
  parseAllowance,
  parseBound,
  parseSpent,
} from "../core/parse-allowance";
import { lacking } from "../core/permissions";
import type {
  Args,
  BlobAccess,
  MethodContext,
  MethodNeeds,
  MethodResult,
} from "../core/types";
import { draftAttachmentLimit } from "./blob";
import {
  countSet,
  destroyEach,
  invalidObject,
  parseArgs,
  requireDependency,
  requireWrite,
  resolveId,
  setPreconditions,
  emailState,
  wire,
  setResponse,
  subscriberOf,
  utcDate,
  withoutUnchanged,
  SET_ARGS,
} from "./common";
import { planEmailPatch } from "./email-patch";
import {
  mailboxError,
  PLACEMENT,
  placedMailboxes,
  placementOf,
  storeMessage,
} from "./email-store";
import type { Placement } from "./email-store";
import {
  mailboxRightsOf,
  readableMailboxes,
  shareeHidesBlob,
  throughShares,
} from "./sharing";

const SetArgs = z.object(SET_ARGS);

/** What a restricted app password needs for each object of an Email/set (ADR 0065). */
export const EMAIL_SET_NEEDS = {
  all: [],
  create: ["mail:compose"],
  destroy: ["mail:destroy"],
  // A move to Trash is an update.
  update: ["mail:organise"],
} as const satisfies MethodNeeds;

const CreateObject = z.looseObject(PLACEMENT);

/** Body-part nesting the resolver follows; the MIME builder refuses anything deeper. */
const MAX_PART_DEPTH = MAX_DEPTH + 1;

/**
 * One body part with a `#creationId` blobId replaced by the blob created earlier in the request
 * (RFC 8620 §5.3), its subParts likewise. An unknown creation id is added to `missing`.
 */
const resolvePart = (
  ctx: MethodContext,
  part: unknown,
  depth: number,
  missing: string[]
): unknown => {
  if (typeof part !== "object" || part === null || Array.isArray(part)) {
    return part;
  }
  const out: Record<string, unknown> = { ...part };
  if (typeof out.blobId === "string" && out.blobId.startsWith("#")) {
    const id = resolveId(ctx, out.blobId);
    if (id === null) {
      missing.push(out.blobId);
    } else {
      out.blobId = id;
    }
  }
  if (Array.isArray(out.subParts) && depth < MAX_PART_DEPTH) {
    out.subParts = out.subParts.map((sub) =>
      resolvePart(ctx, sub, depth + 1, missing)
    );
  }
  return out;
};

/**
 * The create object with every blob reference in its body parts resolved, for the MIME builder.
 * Unknown creation ids are blobNotFound, listing each in `notFound` (RFC 8621 §4.6).
 */
const resolveBlobRefs = (
  ctx: MethodContext,
  object: Record<string, unknown>
): Result<Record<string, unknown>, JmapError> => {
  const missing: string[] = [];
  const out: Record<string, unknown> = { ...object };
  if (object.bodyStructure !== undefined) {
    out.bodyStructure = resolvePart(ctx, object.bodyStructure, 0, missing);
  }
  for (const key of ["textBody", "htmlBody", "attachments"]) {
    const list = object[key];
    if (Array.isArray(list)) {
      out[key] = list.map((part) => resolvePart(ctx, part, 0, missing));
    }
  }
  return missing.length === 0
    ? Result.ok(out)
    : Result.err(
        jmapError("blobNotFound", `blob ${missing.join(", ")} not found`, {
          notFound: [...new Set(missing)],
        })
      );
};

/** The Keywords a plan adds or removes. */
const keywordsOf = (plan: EmailPatch): string[] => [
  ...(plan.addKeywords ?? []),
  ...(plan.removeKeywords ?? []),
];

/** The Mailboxes a plan adds to `mailboxIds` and removes from them. */
const movesOf = (
  mailboxIds: readonly string[],
  plan: EmailPatch
): { added: string[]; removed: string[] } => {
  const next = plan.mailboxIds;
  return next === undefined
    ? { added: [], removed: [] }
    : {
        added: next.filter((id) => !mailboxIds.includes(id)),
        removed: mailboxIds.filter((id) => !next.includes(id)),
      };
};

/** Whether the caller's rights give `maySetKeywords` on every one of `mailboxIds`. */
const setsKeywordsIn = (
  ctx: MethodContext,
  mailboxIds: readonly string[]
): boolean =>
  mailboxIds.length > 0 &&
  mailboxIds.every((id) => mailboxRightsOf(ctx, id, false).maySetKeywords);

/**
 * Whether the caller's rights move an Email as planned from `mailboxIds` (ADR 0057 R2):
 * `mayAddItems` on each Mailbox added, `mayRemoveItems` on each removed. An update leaves the Email
 * in a Mailbox (M6), so taking it out of one organises and destroys nothing: a restricted app
 * password's ceiling, which keeps `mayRemoveItems` for `mail:destroy`, is not applied to it, and
 * `permissionRefusal` asks `mail:organise` of the update (ADR 0065).
 */
const movesAllowed = (
  ctx: MethodContext,
  moved: { added: readonly string[]; removed: readonly string[] }
): boolean => {
  const { allow, ...uncapped } = ctx;
  return (
    moved.added.every((id) => mailboxRightsOf(ctx, id, false).mayAddItems) &&
    moved.removed.every(
      (id) =>
        mailboxRightsOf(allow === undefined ? ctx : uncapped, id, false)
          .mayRemoveItems
    )
  );
};

/** The Mailboxes of an Email a plan's Keywords are written on: those it is in before or after. */
const keywordMailboxes = (
  mailboxIds: readonly string[],
  moved: { added: readonly string[] }
): string[] => [...mailboxIds, ...moved.added];

/**
 * Why the caller's Role may not apply a planned update, or null. A reader changes their own `$seen`
 * (ADR 0024), as they change only their own `isSubscribed` in Mailbox/set; the other Keywords only
 * where their Role and their Mailbox shares together give `maySetKeywords` on every Mailbox of the
 * Email, and its Mailboxes only where they give `mayAddItems` on each added and `mayRemoveItems` on
 * each removed (ADR 0031's union, ADR 0057); values equal to the current ones change nothing. A
 * sharee's stand-in Role is decided by `shareeRefusal`.
 */
const readerRefusal = (
  ctx: MethodContext,
  mailboxIds: readonly string[],
  plan: EmailPatch
): JmapError | null => {
  if (ctx.role !== "reader") {
    return null;
  }
  const moved = movesOf(mailboxIds, plan);
  return movesAllowed(ctx, moved) &&
    (keywordsOf(plan).every((k) => k === "$seen") ||
      setsKeywordsIn(ctx, keywordMailboxes(mailboxIds, moved)))
    ? null
    : jmapError("forbidden", "the reader Role can change only $seen");
};

/**
 * Why a restricted app password may not apply a planned update, or null: any change to an Email's
 * Keywords or Mailboxes needs `mail:organise` (ADR 0065), and values equal to the current ones change
 * nothing.
 */
const permissionRefusal = (
  ctx: MethodContext,
  mailboxIds: readonly string[],
  plan: EmailPatch
): JmapError | null => {
  if (ctx.allow === undefined) {
    return null;
  }
  const moved = movesOf(mailboxIds, plan);
  return keywordsOf(plan).length === 0 &&
    moved.added.length === 0 &&
    moved.removed.length === 0
    ? null
    : lacking(ctx.allow, EMAIL_SET_NEEDS.update);
};

/**
 * The answer to a `mailboxIds` that leaves an Email in no Mailbox (M6), as the store gives it. A
 * sharee gets it whenever they would leave none they see, whatever hidden Mailboxes it is also in:
 * telling the two apart would name a hidden Membership. Taking an Email out of everything they see
 * is Email/set destroy's (ADR 0057 D3).
 */
const NO_MAILBOX = jmapError(
  "invalidProperties",
  "an Email must be in at least one Mailbox",
  { properties: ["mailboxIds"] }
);

/**
 * Why a sharee may not move an Email as planned (`moved`, of the Mailboxes they see), or null (ADR
 * 0057 R2). A Mailbox they do not read is named as one that does not exist, as the store names a
 * missing one (`mailboxError`), so adding to it is refused alike; removing it changes nothing, since
 * they see it in none. Each Mailbox added needs `mayAddItems`, each removed `mayRemoveItems`, and
 * none they see left is M6's answer (`NO_MAILBOX`).
 */
const shareeMoveRefusal = (
  ctx: MethodContext,
  moved: { added: readonly string[]; removed: readonly string[] },
  plan: EmailPatch
): JmapError | null => {
  const readable = readableMailboxes(ctx) ?? [];
  const hidden = moved.added.find((id) => !readable.includes(Number(id)));
  if (hidden !== undefined) {
    return jmapError("invalidProperties", `Mailbox ${hidden} not found`, {
      properties: ["mailboxIds"],
    });
  }
  if (!movesAllowed(ctx, moved)) {
    return jmapError(
      "forbidden",
      "moving needs mayAddItems on each Mailbox added and mayRemoveItems on each removed"
    );
  }
  return plan.mailboxIds?.length === 0 ? NO_MAILBOX : null;
};

/**
 * Why the caller may not write `keywords` on an Email in `mailboxIds`, the Mailboxes of it they
 * see, or null: a Keyword but `$seen` needs `maySetKeywords` on every one (D1), their own `$seen`
 * `maySetSeen` on one. The Mailboxes they do not see neither count nor are named.
 */
const keywordRefusal = (
  ctx: MethodContext,
  mailboxIds: readonly string[],
  keywords: readonly string[]
): JmapError | null => {
  if (keywords.some((k) => k !== "$seen") && !setsKeywordsIn(ctx, mailboxIds)) {
    return jmapError(
      "forbidden",
      "setting keywords needs maySetKeywords on every Mailbox of the Email"
    );
  }
  return keywords.includes("$seen") &&
    !mailboxIds.some((id) => mailboxRightsOf(ctx, id, false).maySetSeen)
    ? jmapError(
        "forbidden",
        "setting $seen needs maySetSeen on a Mailbox of the Email"
      )
    : null;
};

/**
 * Why a sharee may not apply a planned update to an Email they see in `visible`, or null: its move
 * (`shareeMoveRefusal`), then its Keywords. A Keyword but `$seen` needs `maySetKeywords` on every
 * Mailbox they see the Email in, before or after the move (D1), and their own `$seen` `maySetSeen`
 * on one of them. The Mailboxes they do not see neither count nor are named.
 */
const shareeRefusal = (
  ctx: MethodContext,
  visible: readonly string[],
  plan: EmailPatch
): JmapError | null => {
  const moved = movesOf(visible, plan);
  const refused = shareeMoveRefusal(ctx, moved, plan);
  if (refused) {
    return refused;
  }
  return keywordRefusal(
    ctx,
    keywordMailboxes(visible, moved),
    keywordsOf(plan)
  );
};

/**
 * A call that creates nothing needs no write right to update: a reader may, to set their own
 * `$seen` (`readerRefusal`), and a sharee as their letters let them (`shareeRefusal`). One writing
 * through shares creates and destroys as their letters let them too (`createRefusal`,
 * `destroyAll`).
 */
const roleAllows = (
  ctx: MethodContext,
  hasCreates: boolean,
  destroy: readonly unknown[] | null | undefined
): Result<void, JmapError> =>
  throughShares(ctx) || (!hasCreates && (destroy ?? []).length === 0)
    ? Result.ok()
    : requireWrite(ctx);

/**
 * Why one writing through shares, a sharee or a reader by Grant beside their Mailbox shares, may
 * not create an Email as placed, or null (ADR 0057 R11): `mayAddItems` on every Mailbox, then the
 * Keyword rules of an update (`keywordRefusal`). Every Mailbox it names is one they see:
 * `placementOf` answers any other as one that does not exist.
 */
const createRefusal = (
  ctx: MethodContext,
  placement: Placement
): JmapError | null =>
  placement.mailboxIds.every(
    (id) => mailboxRightsOf(ctx, id, false).mayAddItems
  )
    ? keywordRefusal(
        ctx,
        placement.mailboxIds,
        placement.keywords.map((k) => k.toLowerCase())
      )
    : jmapError(
        "forbidden",
        "creating needs mayAddItems on every Mailbox of the Email"
      );

/**
 * The placement a create stores. One writing through shares is held to `createRefusal`, and their
 * Email is stored with their own `$seen` and the Mailboxes they read (`DeliveryPlacement.sharee`).
 */
const createPlacement = (
  ctx: MethodContext,
  placement: Placement
): Result<Placement, JmapError> => {
  if (!throughShares(ctx)) {
    return Result.ok(placement);
  }
  const refused = createRefusal(ctx, placement);
  if (refused) {
    return Result.err(refused);
  }
  const viewer = subscriberOf(ctx);
  return Result.ok(
    viewer === null
      ? placement
      : {
          ...placement,
          sharee: { readable: readableMailboxes(ctx), userId: viewer },
        }
  );
};

/**
 * The blobs a draft is built from. A sharee's blob they may not read (`shareeHidesBlob`) is one
 * that does not exist, so the builder answers it as a missing one (ADR 0057 R11). Each blobId is
 * checked once a draft, though the builder sizes it, then reads it.
 */
const draftBlobs = (ctx: MethodContext, blobs: BlobAccess): BlobAccess => {
  if (readableMailboxes(ctx) === null) {
    return blobs;
  }
  const { size, sizeBound } = blobs;
  const checked = new Map<string, boolean>();
  const hidden = (blobId: string) => {
    let hides = checked.get(blobId);
    if (hides === undefined) {
      hides = shareeHidesBlob(ctx, blobId);
      checked.set(blobId, hides);
    }
    return hides;
  };
  return {
    ...blobs,
    read: (blobId) =>
      hidden(blobId) ? Promise.resolve(null) : blobs.read(blobId),
    ...(size && {
      size: (blobId: string) =>
        hidden(blobId) ? Promise.resolve(null) : size(blobId),
    }),
    ...(sizeBound && {
      sizeBound: (blobId: string) =>
        hidden(blobId) ? Promise.resolve(null) : sizeBound(blobId),
    }),
  };
};

const createDraft = async (
  ctx: MethodContext,
  object: Record<string, unknown>
): Promise<Result<Args, JmapError>> => {
  const parsed = CreateObject.safeParse(object);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const placement = placementOf(ctx, parsed.data).andThen((placed) =>
    createPlacement(ctx, placed)
  );
  if (placement.isErr()) {
    return placement;
  }
  const { mimeBuilder, blobs } = ctx;
  if (!(mimeBuilder && blobs)) {
    throw new Panic({
      message: "Email/set create ran without its dependencies",
    });
  }
  // The parsed object: the builder gets a null receivedAt as omitted, like the placement does.
  const email = resolveBlobRefs(ctx, parsed.data);
  if (email.isErr()) {
    return email;
  }
  // A draft is built only when the request may still parse and store it, its building taken
  // with it (`draftBuild`); the first draft of a request always is.
  const parses = ctx.parseAllowance ?? parseAllowance();
  // The draft limit, not the advertised maxSizeAttachmentsPerEmail: only sending is capped lower.
  const raw = await mimeBuilder.build(email.value, draftBlobs(ctx, blobs), {
    admit: (size) =>
      admits(parses, parseBound(size, true) + draftBuild(size))
        ? null
        : parseSpent(),
    maxSizeAttachments: draftAttachmentLimit(ctx.limits),
  });
  if (raw.isErr()) {
    return raw;
  }
  parses.bytes -= draftBuild(raw.value.length);
  return storeMessage(ctx, blobs, raw.value, placement.value, {
    forced: true,
    parses,
    trustAuth: false,
  });
};

/**
 * Plans one update against the current Email, including earlier updates through another id
 * reference. A sharee sees it only in the Mailboxes they read (`readable`, ADR 0033), and not at all
 * outside them; `readable` is null for every other caller, who sees every Mailbox.
 */
const planUpdate = (
  ctx: MethodContext,
  id: string,
  patch: Record<string, unknown>,
  readable: readonly number[] | null
): Result<EmailPatch, JmapError> => {
  const found = ctx.store.getEmail(id, subscriberOf(ctx));
  const reads = (mailboxId: string) =>
    readable?.includes(Number(mailboxId)) ?? true;
  const visible =
    found && readable !== null ? found.mailboxIds.filter(reads) : undefined;
  const hidden = found?.mailboxIds.filter((m) => !reads(m)) ?? [];
  let current = found;
  if (found && visible !== undefined) {
    current = visible.length === 0 ? null : { ...found, mailboxIds: visible };
  }
  if (!current) {
    return Result.err(jmapError("notFound"));
  }
  // Immutable metadata repeated unchanged is not a change (RFC 8620 §5.3).
  const metadata = {
    blobId: `b${current.blobHash}`,
    id: current.id,
    receivedAt: utcDate(Date.parse(current.receivedAt)),
    size: current.size,
    threadId: current.threadId,
  };
  return planEmailPatch(
    ctx,
    current,
    withoutUnchanged(patch, metadata, Object.keys(metadata))
  ).andThen((plan) => {
    const refused =
      permissionRefusal(ctx, current.mailboxIds, plan) ??
      (visible
        ? shareeRefusal(ctx, visible, plan)
        : readerRefusal(ctx, current.mailboxIds, plan));
    if (refused) {
      return Result.err(refused);
    }
    if (!(visible && plan.mailboxIds)) {
      return Result.ok(plan);
    }
    // A sharee's `mailboxIds` names only what they see: the Mailboxes they do not see stay (R2),
    // and one left unchanged is not written.
    const { added, removed } = movesOf(visible, plan);
    const { mailboxIds, ...keywords } = plan;
    return Result.ok(
      added.length === 0 && removed.length === 0
        ? keywords
        : {
            ...keywords,
            mailboxIds: [...hidden, ...mailboxIds],
          }
    );
  });
};

/**
 * Reports a server-changed Mailbox set after the Trash/Junk label rules (RFC 8620 §5.3), of the
 * Mailboxes the caller sees: a sharee's readable ones (`readable`), else every one.
 */
const updatePlacement = (
  requested: EmailPatch["mailboxIds"],
  stored: string[] | null,
  readable: readonly number[] | null
): Args | null => {
  if (requested === undefined || stored === null) {
    return null;
  }
  const seen = (ids: readonly string[]) =>
    readable === null ? ids : ids.filter((id) => readable.includes(Number(id)));
  const placed = placedMailboxes(seen(requested), seen(stored));
  return placed.mailboxIds ? placed : null;
};

/** Whose labels the call writes (`throughShares`). */
const originOf = (ctx: MethodContext): "jmap" | "sharee" =>
  throughShares(ctx) ? "sharee" : "jmap";

/**
 * The destroys' results in order. One writing through shares destroys by D3 (ADR 0057): an Email
 * leaves every Mailbox they see, which needs `mayRemoveItems` on each, and is destroyed only when
 * none is left; a sharee sees their readable Mailboxes (`readable`), a reader by Grant every one.
 */
const destroyAll = (ctx: MethodContext, ids: readonly string[]) => {
  if (ids.length === 0) {
    return [];
  }
  if (!throughShares(ctx)) {
    return ctx.store.destroyEmailBatch(ids, ctx.destroyBudget);
  }
  const readable = readableMailboxes(ctx);
  return ctx.store.destroyEmailBatchAs(
    ids,
    {
      removes: (id) => mailboxRightsOf(ctx, String(id), false).mayRemoveItems,
      sees: (id) => readable?.includes(id) ?? true,
    },
    ctx.destroyBudget
  );
};

const updateAll = (
  ctx: MethodContext,
  update: Record<string, Record<string, unknown>> | null | undefined
) => {
  const updated: Record<string, Args | null> = {};
  const notUpdated: Record<string, JmapError> = {};
  const entries = Object.entries(update ?? {});
  if (entries.length === 0) {
    return { notUpdated, updated };
  }
  const plans = new Map<string, Result<EmailPatch, JmapError>>();
  const ids = entries
    .map(([raw]) => resolveId(ctx, raw))
    .filter((id) => id !== null);
  const readable = readableMailboxes(ctx);
  // Plan lazily: two raw ids may resolve to the same Email and must see each other's changes.
  const patches = function* patches(): Generator<
    readonly [string, EmailPatch]
  > {
    for (const [raw, patch] of entries) {
      const id = resolveId(ctx, raw);
      const plan =
        id === null
          ? Result.err(jmapError("notFound"))
          : planUpdate(ctx, id, patch, readable);
      plans.set(raw, plan);
      if (id !== null && plan.isOk()) {
        yield [id, plan.value];
      }
    }
  };
  // A storage exception rolls back only the current update or destroy batch: earlier per-message
  // creates, and an update batch committed before a failed destroy, stay. The method still answers
  // serverFail, since RFC 8620 §3.6.2 discourages serverPartialFail. Creates commit one at a time
  // because MIME and blob preparation await between messages.
  const updates = ctx.store.updateEmails(
    patches(),
    originOf(ctx),
    subscriberOf(ctx),
    ids
  );
  const results = updates[Symbol.iterator]();
  for (const [raw, plan] of plans) {
    if (plan.isErr()) {
      notUpdated[raw] = plan.error;
      continue;
    }
    const next = results.next();
    if (next.done) {
      throw new Panic({ message: "Email update batch omitted a result" });
    }
    const result = next.value;
    if (result.isErr()) {
      const { error } = result;
      // Only a patch with IMAP's unchangedSince is refused as modified; Email/set sends none.
      if (error._tag === "modified") {
        throw new Panic({ message: "Email/set was refused as modified" });
      }
      notUpdated[raw] = mailboxError(error);
      continue;
    }
    updated[raw] = updatePlacement(
      plan.value.mailboxIds,
      result.value.mailboxIds,
      readable
    );
  }
  return { notUpdated, updated };
};

const emailSet = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(SetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { create, update, destroy, ifInState } = parsed.value;
  const oldState = emailState(ctx);
  const hasCreates = Object.keys(create ?? {}).length > 0;
  const ready = setPreconditions(ctx, {
    allowed: roleAllows(ctx, hasCreates, destroy)
      .andThen(() =>
        requireDependency(!hasCreates || ctx.mimeBuilder, "the MIME builder")
      )
      .andThen(() =>
        requireDependency(!hasCreates || ctx.blobs, "the blob reader")
      ),
    count: countSet(parsed.value),
    ifInState,
    state: oldState,
  });
  if (ready.isErr()) {
    return ready;
  }
  const created: Record<string, Args> = {};
  const notCreated: Record<string, JmapError> = {};
  // A restricted app password's creates and destroys are refused each, its updates by their plans.
  const createRefused = lacking(ctx.allow, EMAIL_SET_NEEDS.create);
  const destroyRefused = lacking(ctx.allow, EMAIL_SET_NEEDS.destroy);
  for (const [creationId, object] of Object.entries(create ?? {})) {
    if (createRefused !== null) {
      notCreated[creationId] = createRefused;
      continue;
    }
    // Creations run in order: a later one may name an earlier one, and deliver dedups by hash.
    // oxlint-disable-next-line no-await-in-loop
    const result = await createDraft(ctx, object);
    if (result.isErr()) {
      notCreated[creationId] = result.error;
      continue;
    }
    created[creationId] = result.value;
    ctx.createdIds.set(creationId, String(result.value.id));
  }
  const updates = updateAll(ctx, update);
  const ids =
    destroyRefused === null
      ? (destroy ?? [])
          .map((raw) => resolveId(ctx, raw))
          .filter((id) => id !== null)
      : [];
  const results = destroyAll(ctx, ids)[Symbol.iterator]();
  const destroys = destroyEach(ctx, destroy, () => {
    if (destroyRefused !== null) {
      return Result.err(destroyRefused);
    }
    const next = results.next();
    if (next.done) {
      throw new Panic({ message: "Email destroy batch omitted a result" });
    }
    return wire(next.value);
  });
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created,
      newState: emailState(ctx),
      notCreated,
      oldState,
      ...updates,
      ...destroys,
    })
  );
};

export const emailSetMethod = emailSet;

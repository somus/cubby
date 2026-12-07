import {
  assembleOutgoing,
  formatDate,
  messageBounds,
  parseDelivery,
} from "@cubby/mime";
import type { DeliveryRecord, Permission } from "@cubby/model";
import { Panic, Result } from "@cubby/result";
import {
  checkRecipientCount,
  MAX_SEND_SIZE,
  submissionSendAt,
} from "@cubby/store";
import type {
  DeferredEmailPatch,
  DestroyedDraft,
  SubmissionEmailEffects,
  SubmissionEmailOutcome,
  SubmissionInput,
  SubmissionRevert,
  SubmissionView,
} from "@cubby/store";
import { z } from "zod";

import { MAX_BUFFERED, readMessage, sizeAtMost } from "../core/buffered";
import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import {
  admits,
  chargeParse,
  parseBound,
  parseSpent,
  settleParse,
} from "../core/parse-allowance";
import { lacking } from "../core/permissions";
import type {
  Args,
  BlobAccess,
  MethodContext,
  MethodNeeds,
  MethodResult,
} from "../core/types";
import {
  countSet,
  destroyEach,
  IdRef,
  parseArgs,
  requireDependency,
  requireWrite,
  resolveId,
  setPreconditions,
  emailState,
  stateOf,
  utcDate,
  wire,
  setResponse,
  SET_ARGS,
} from "./common";
import { planEmailEdits, planEmailPatch } from "./email-patch";
import { PLACEMENT, placementOf, restoreDraft } from "./email-store";
import { CUBBY_EXT } from "./share";
import { jmapSubmission } from "./submission-read";
import {
  bodyOverSendLimit,
  planSubmissionRewrite,
  commitRewriteShares,
  sendTooLarge,
} from "./submission-rewrite";
import type { RewritePlan } from "./submission-rewrite";
import type { ValidSubmission } from "./submission-validate";
import {
  LINK_ATTACHMENTS,
  SubmissionEnvelope,
  validateSubmission,
  validateSubmissionHeaders,
} from "./submission-validate";

// SET_ARGS with this type's own arguments in their sorted place: zod reports issues in key order.
const { update: UPDATE, ...BEFORE_UPDATE } = SET_ARGS;
const SetArgs = z.object({
  ...BEFORE_UPDATE,
  onSuccessDestroyEmail: z.array(IdRef).nullable().optional(),
  onSuccessUpdateEmail: z
    .record(IdRef, z.record(z.string(), z.unknown()))
    .nullable()
    .optional(),
  update: UPDATE,
});
type SetInput = z.infer<typeof SetArgs>;

/**
 * What a restricted app password needs for each object of an EmailSubmission/set (ADR 0065), and
 * for the Email edits its `onSuccess` arguments ask of it: an implicit edit needs what the explicit
 * Email/set would. They are applied through the store, never through Email/set (F9).
 */
export const SUBMISSION_SET_NEEDS = {
  all: [],
  create: ["mail:send"],
  // Destroying a Submission removes the record of a send.
  destroy: ["mail:destroy"],
  update: ["mail:send"],
  when: {
    onSuccessDestroyEmail: ["mail:destroy"],
    onSuccessUpdateEmail: ["mail:organise"],
  },
} as const satisfies MethodNeeds;

/**
 * A restricted app password's refusal of the `onSuccess` edits keyed by `key` (a Submission id, or
 * `#` and a creation id), or null.
 */
const onSuccessRefusal = (
  ctx: MethodContext,
  input: SetInput,
  key: string
): JmapError | null =>
  (input.onSuccessUpdateEmail?.[key] === undefined
    ? null
    : lacking(ctx.allow, SUBMISSION_SET_NEEDS.when.onSuccessUpdateEmail)) ??
  (input.onSuccessDestroyEmail?.includes(key) === true
    ? lacking(ctx.allow, SUBMISSION_SET_NEEDS.when.onSuccessDestroyEmail)
    : null);

const log = (
  ctx: MethodContext,
  event: string,
  fields: Record<string, unknown>
): void => {
  if (ctx.log) {
    ctx.log(event, fields);
  } else {
    console.log(JSON.stringify({ accountId: ctx.accountId, event, ...fields }));
  }
};

/**
 * Validates an onSuccessUpdateEmail patch against the Email as it is now and returns it as
 * member-level edits, which the store applies in the transaction that runs the effect.
 */
export const planSuccessEdits = (
  ctx: MethodContext,
  email: { keywords: readonly string[]; mailboxIds: readonly string[] },
  patch: Args | undefined
): Result<DeferredEmailPatch | null, JmapError> => {
  if (patch === undefined) {
    return Result.ok(null);
  }
  const result = planEmailPatch(ctx, email, patch);
  if (result.isErr()) {
    return result;
  }
  const planned = result.value;
  const keywords = new Set(email.keywords);
  for (const keyword of planned.removeKeywords) {
    keywords.delete(keyword);
  }
  for (const keyword of planned.addKeywords) {
    keywords.add(keyword);
  }
  const placement = z.object(PLACEMENT).safeParse({
    keywords: Object.fromEntries([...keywords].map((key) => [key, true])),
    mailboxIds: Object.fromEntries(
      (planned.mailboxIds ?? email.mailboxIds).map((id) => [id, true])
    ),
  });
  if (!placement.success) {
    return Result.err(
      jmapError("invalidProperties", "invalid onSuccessUpdateEmail placement")
    );
  }
  return placementOf(ctx, placement.data).andThen(() =>
    planEmailEdits(ctx, patch)
  );
};

/** Releases the reservation and any Share rows when the Submission was not committed. */
const rollBack = async (
  ctx: MethodContext,
  shares: readonly string[],
  release: { domain: string; count: number; day: string | undefined }
): Promise<void> => {
  for (const id of shares) {
    try {
      const destroyed = ctx.store.destroyShare(id);
      if (destroyed.isErr()) {
        log(ctx, "submission.shareRollbackFailed", { shareId: id });
      }
    } catch (error) {
      log(ctx, "submission.shareRollbackFailed", {
        error: String(error),
        shareId: id,
      });
    }
  }
  if (release.count > 0) {
    await ctx.outbound?.release(release.domain, release.count, release.day);
  }
};

/** A created Submission's response properties and what its onSuccess effects did. */
interface Created {
  args: Args;
  email: SubmissionEmailOutcome;
}

/**
 * The record of a rewritten send's Sent copy, parsed in the request: charged to its parse allowance
 * (ADR 0047), never refused, as the send is already decided.
 */
const sentCopy = (
  ctx: MethodContext,
  stored: Uint8Array,
  hash: string
): DeliveryRecord => {
  const parses = ctx.parseAllowance;
  const taken = parses ? chargeParse(parses, stored.length, true) : 0;
  const record = parseDelivery(
    stored,
    { from: null, to: null },
    hash,
    utcDate(ctx.now()),
    { trustAuth: false }
  );
  if (parses) {
    settleParse(parses, taken, record, true);
  }
  return record;
};

const persistSubmission = async (
  ctx: MethodContext,
  submission: ValidSubmission,
  rewrite: RewritePlan,
  callbacks: {
    onSuccessDestroyEmail: boolean;
    onSuccessUpdateEmail: DeferredEmailPatch | null;
  },
  reservationDay: string | null
): Promise<Result<Created, JmapError>> => {
  const { email, identity, envelope, domain } = submission;
  const settings = ctx.store.settings();
  let committed = false;
  const shares: string[] = [];
  try {
    if (!ctx.blobs) {
      return Result.err(
        jmapError("serverFail", "submission dependencies are not configured")
      );
    }
    const copied = await commitRewriteShares(ctx, rewrite, shares);
    if (copied.isErr()) {
      return copied;
    }
    const finalMime = await ctx.blobs.storeMessage(rewrite.raw);
    const input: SubmissionInput = {
      createdBy: ctx.subscriber ?? null,
      emailId: email.id,
      envelope,
      holdUntil: submission.holdUntil,
      identityId: identity.id,
      mimeHash: finalMime.hash,
      mimeSize: finalMime.size,
      onSuccessDestroyEmail: callbacks.onSuccessDestroyEmail,
      onSuccessUpdateEmail: callbacks.onSuccessUpdateEmail,
      origin: "jmap",
      recipients: envelope.rcptTo.map((a) => a.email),
      reservationDay,
      threadId: email.threadId,
      undoWindowSeconds: settings.undoWindowSeconds,
    };
    if (rewrite.stored) {
      // The Sent copy keeps the draft's Bcc; the send bytes above do not.
      const stored = await ctx.blobs.storeMessage(rewrite.stored);
      input.replacement = {
        placement: {
          clampKeywords: true,
          keywords: email.keywords,
          mailboxIds: email.mailboxIds,
        },
        record: sentCopy(ctx, rewrite.stored, stored.hash),
      };
    }
    const result = ctx.store.createSubmission({
      ...input,
      destroyBudget: ctx.destroyBudget,
    });
    if (result.isErr()) {
      const { error } = result;
      // RFC 4865 §6's per-user quota on held mail is RFC 8620's overQuota.
      return Result.err(
        error._tag === "heldQuotaExceeded"
          ? jmapError("overQuota", error.description)
          : fromTagged(error)
      );
    }
    committed = true;
    const { id } = result.value;
    const stored = ctx.store.getSubmission(id);
    if (!stored) {
      throw new Panic({ message: "a Submission just created is missing" });
    }
    return Result.ok({
      args: {
        emailId: stored.emailId,
        id,
        sendAt: utcDate(stored.sendAt),
        threadId: stored.threadId,
        undoStatus: stored.undoStatus,
      },
      email: result.value.email,
    });
  } finally {
    if (!committed) {
      // A held send reserved nothing.
      await rollBack(ctx, shares, {
        count: submission.holdUntil === null ? envelope.rcptTo.length : 0,
        day: reservationDay ?? undefined,
        domain,
      });
    }
  }
};

/** Whether the request's onSuccessDestroyEmail names this creation. */
const destroysCreation = (callbacks: SetInput, creationId: string): boolean =>
  callbacks.onSuccessDestroyEmail?.includes(`#${creationId}`) ?? false;

/**
 * Reads the draft and plans what is sent. It is sized before it is read: a draft past the buffered
 * limit is refused unread, and one whose body alone passes the send limit is refused from its
 * header block unless the rewrite may shrink it.
 */
const planSend = async (
  ctx: MethodContext,
  blobs: BlobAccess,
  valid: ValidSubmission
): Promise<Result<RewritePlan, JmapError>> => {
  const { email, domain, linkAttachments } = valid;
  if (
    !linkAttachments &&
    (await bodyOverSendLimit(blobs, email.blobHash, email.size))
  ) {
    return Result.err(sendTooLarge());
  }
  const read = await readMessage(blobs, `b${email.blobHash}`);
  if (read.isErr()) {
    // maxSize stays the largest message that can be sent (RFC 8621 §7.5); the reason is the draft's.
    return Result.err(
      jmapError(
        "tooLarge",
        `the draft is over the ${MAX_BUFFERED} bytes the server reads to send a message`,
        { maxSize: MAX_SEND_SIZE }
      )
    );
  }
  const source = read.value;
  if (!source) {
    return Result.err(jmapError("blobNotFound", "the Email's MIME is missing"));
  }
  const headers = validateSubmissionHeaders(valid, source);
  if (headers.isErr()) {
    return headers;
  }
  const bounds = messageBounds(source);
  const messageId = `${crypto.randomUUID()}@${domain}`;
  // A held send goes out dated its release (docs/jmap-conformance.md S3); the Sent copy keeps the draft's own Date.
  const releaseDate =
    valid.holdUntil === null
      ? null
      : formatDate(
          new Date(
            submissionSendAt(
              valid.holdUntil,
              ctx.store.settings().undoWindowSeconds,
              ctx.now()
            )
          )
        );
  const assembled = assembleOutgoing(
    source.subarray(0, bounds.headerEnd),
    source.subarray(bounds.bodyStart),
    releaseDate === null
      ? { date: formatDate(new Date(ctx.now())), messageId }
      : { date: releaseDate, messageId, replaceDate: true }
  );
  if (assembled.stripped.length > 0) {
    // Names only: header values may carry addresses or tokens.
    log(ctx, "submission.strippedHeaders", { names: assembled.stripped });
  }
  return planSubmissionRewrite(ctx, {
    assembled: assembled.raw,
    enabled: linkAttachments,
    hash: email.blobHash,
    messageId,
    releaseDate,
    source,
  });
};

/**
 * Checks the recipient count and the send budgets, then reserves; the reservation's UTC day. A
 * held send reserves nothing now: its budgets are checked and taken at its release (ADR 0022).
 */
const reserveSend = async (
  ctx: MethodContext,
  outbound: NonNullable<MethodContext["outbound"]>,
  domain: string,
  count: number,
  held: boolean
): Promise<Result<string | null, JmapError>> => {
  const counted = checkRecipientCount(count);
  if (counted.isErr()) {
    const { description, maxRecipients } = counted.error;
    return Result.err(
      jmapError("tooManyRecipients", description, { maxRecipients })
    );
  }
  if (held) {
    // No reservation day: none was taken.
    return Result.ok(null);
  }
  const limited = wire(ctx.store.checkSendBudget(count));
  if (limited.isErr()) {
    return limited;
  }
  const reserved = await outbound.reserve(domain, count);
  return reserved.isErr() ? reserved : Result.ok(reserved.value?.day ?? null);
};

/**
 * Whether a rewritten send's Sent copy, parsed in the request, fits its parse allowance: past it
 * the create is refused before anything is written or reserved (ADR 0047).
 */
const sentCopyFits = (ctx: MethodContext, rewrite: RewritePlan): boolean => {
  const parses = ctx.parseAllowance;
  const copy = rewrite.stored;
  return !(parses && copy) || admits(parses, parseBound(copy.length, true));
};

const createOne = async (
  ctx: MethodContext,
  creationId: string,
  raw: Args,
  callbacks: SetInput
): Promise<Result<Created, JmapError>> => {
  // Refused before anything is reserved or sent.
  const refused =
    lacking(ctx.allow, SUBMISSION_SET_NEEDS.create) ??
    onSuccessRefusal(ctx, callbacks, `#${creationId}`);
  if (refused !== null) {
    return Result.err(refused);
  }
  const validated = validateSubmission(ctx, raw);
  if (validated.isErr()) {
    return validated;
  }
  const { email, envelope, domain } = validated.value;
  const edits = planSuccessEdits(
    ctx,
    email,
    callbacks.onSuccessUpdateEmail?.[`#${creationId}`]
  );
  if (edits.isErr()) {
    return edits;
  }
  if (!(ctx.blobs && ctx.outbound)) {
    return Result.err(
      jmapError("serverFail", "submission dependencies are not configured")
    );
  }
  const rewrite = await planSend(ctx, ctx.blobs, validated.value);
  if (rewrite.isErr()) {
    return rewrite;
  }
  if (!sentCopyFits(ctx, rewrite.value)) {
    return Result.err(parseSpent());
  }
  const reserved = await reserveSend(
    ctx,
    ctx.outbound,
    domain,
    envelope.rcptTo.length,
    validated.value.holdUntil !== null
  );
  if (reserved.isErr()) {
    return reserved;
  }
  return persistSubmission(
    ctx,
    validated.value,
    rewrite.value,
    {
      onSuccessDestroyEmail: destroysCreation(callbacks, creationId),
      onSuccessUpdateEmail: edits.value,
    },
    reserved.value
  );
};

/**
 * The onSuccess requests keyed by an existing EmailSubmission id, for an update or destroy of
 * it in this call (RFC 8621 §7.5). `#creationId` keys belong to the creates, which apply them.
 * `needs` is what the operation on the Submission itself asks of a restricted app password.
 */
const effectsFor = (
  ctx: MethodContext,
  input: SetInput,
  id: string,
  needs: readonly Permission[] = []
): Result<SubmissionEmailEffects, JmapError> => {
  const refused = lacking(ctx.allow, needs) ?? onSuccessRefusal(ctx, input, id);
  if (refused !== null) {
    return Result.err(refused);
  }
  const patch = input.onSuccessUpdateEmail?.[id];
  const destroyEmail = input.onSuccessDestroyEmail?.includes(id) ?? false;
  if (patch === undefined) {
    return Result.ok({ destroyEmail });
  }
  const emailId = jmapSubmission(ctx, id)?.emailId;
  const email = emailId ? ctx.store.getEmail(emailId) : null;
  if (!email) {
    return Result.ok({ destroyEmail });
  }
  return planSuccessEdits(ctx, email, patch).map((updateEmail) => ({
    destroyEmail,
    updateEmail,
  }));
};

/**
 * One Email effect of this call for the implicit Email/set (RFC 8621 §7.5): what the store did,
 * a draft an undo stored again (keyed by the Submission id, as no creation id names it), or a
 * refused update of that draft.
 */
interface EmailOutcome extends Partial<SubmissionEmailOutcome> {
  created?: readonly [submissionId: string, email: Args];
  refused?: readonly [emailId: string, error: JmapError];
}

/**
 * Whether an undo's draft goes to the Account's `restore draft` job instead of being stored in the
 * request: when the request may not parse it any more (ADR 0047), so the undos of one request cost
 * at most its allowance; the draft comes back within the job's run.
 */
const restoreDeferred = async (
  ctx: MethodContext,
  submissionId: string,
  revert: { emailId: string; draft: DestroyedDraft }
): Promise<boolean> => {
  const parses = ctx.parseAllowance;
  if (!(parses && ctx.restoreLater && ctx.blobs)) {
    return false;
  }
  const size = await sizeAtMost(ctx.blobs, `b${revert.draft.blobHash}`);
  if (typeof size === "number" && admits(parses, parseBound(size, true))) {
    return false;
  }
  ctx.restoreLater(revert.draft, { emailId: revert.emailId, submissionId });
  log(ctx, "submission.undoRestoreQueued", {
    emailId: revert.emailId,
    submissionId,
  });
  return true;
};

/**
 * After a user undo: logs an update left alone, and stores again the draft an onSuccessDestroyEmail
 * destroyed (`restoreDraft`) unless this cancel asks to destroy it. Answers the new Email, or null.
 */
const afterUndo = async (
  ctx: MethodContext,
  submissionId: string,
  revert: SubmissionRevert,
  destroyRequested: boolean
): Promise<Args | null> => {
  if (revert.kind === "skipped") {
    log(ctx, "submission.undoLeftEmail", {
      emailId: revert.emailId,
      reason: revert.reason,
      submissionId,
    });
    return null;
  }
  if (revert.kind !== "recreate" || destroyRequested) {
    return null;
  }
  if (await restoreDeferred(ctx, submissionId, revert)) {
    return null;
  }
  const stored = await restoreDraft(
    ctx,
    ctx.blobs,
    revert.draft,
    ctx.parseAllowance ?? null
  );
  log(
    ctx,
    stored.isOk() ? "submission.undoRestoredDraft" : "submission.undoLostDraft",
    {
      emailId: revert.emailId,
      submissionId,
      ...(stored.isOk()
        ? { restoredId: stored.value.id }
        : { error: stored.error.type }),
    }
  );
  return stored.isOk() ? stored.value : null;
};

/**
 * The cancel's own onSuccessUpdateEmail when its Email was destroyed at create: it applies to the
 * draft stored again, or is notFound when none came back.
 */
const updateRestored = (
  ctx: MethodContext,
  emailId: string,
  restored: Args | null,
  patch: Args
): EmailOutcome => {
  const email = restored ? ctx.store.getEmail(String(restored.id)) : null;
  if (!(restored && email)) {
    return { refused: [emailId, jmapError("notFound")] };
  }
  const edits = planSuccessEdits(ctx, email, patch);
  if (edits.isErr()) {
    return { refused: [email.id, edits.error] };
  }
  return edits.value
    ? ctx.store.applySubmissionEmailEffects(email.id, {
        updateEmail: edits.value,
      })
    : {};
};

/**
 * Releases a canceled Submission's reservation for its recipients never accepted. A held one
 * canceled before its release reserved nothing.
 */
const releaseUnsent = async (
  outbound: NonNullable<MethodContext["outbound"]>,
  submission: SubmissionView
): Promise<void> => {
  if (!submission.reserved) {
    return;
  }
  const envelope = SubmissionEnvelope.parse(submission.envelope);
  const accepted = new Set(
    Object.keys(submission.providerIds).map((email) => email.toLowerCase())
  );
  await outbound.release(
    envelope.mailFrom.email.split("@")[1]?.toLowerCase() ?? "",
    submission.recipients.filter((recipient) => !accepted.has(recipient))
      .length,
    submission.reservationDay ?? undefined
  );
};

const cancelOne = async (
  ctx: MethodContext,
  id: string,
  patch: Args,
  success: { effects: SubmissionEmailEffects; update: Args | undefined },
  outcomes: EmailOutcome[]
): Promise<Result<void, JmapError>> => {
  const { effects } = success;
  const current = jmapSubmission(ctx, id);
  if (!current) {
    return Result.err(jmapError("notFound"));
  }
  if (Object.keys(patch).length !== 1 || patch.undoStatus !== "canceled") {
    return Result.err(
      jmapError("invalidProperties", "only undoStatus: canceled may be set", {
        properties: Object.keys(patch),
      })
    );
  }
  if (current.undoStatus === "canceled" && current.reservationReleased) {
    return Result.ok();
  }
  if (!ctx.outbound) {
    return Result.err(
      jmapError("serverFail", "outbound reservation hook is not configured")
    );
  }
  if (current.undoStatus !== "canceled") {
    const canceled = wire(ctx.store.cancelSubmission(id, effects));
    if (canceled.isErr()) {
      return canceled;
    }
    const { revert, ...outcome } = canceled.value;
    outcomes.push(outcome);
    if (revert.kind === "restored") {
      outcomes.push({ updated: revert.emailId });
    }
    const destroyRequested = effects.destroyEmail === true;
    const restored = await afterUndo(ctx, id, revert, destroyRequested);
    if (restored) {
      outcomes.push({ created: [id, restored] });
    }
    if (
      revert.kind === "recreate" &&
      !destroyRequested &&
      success.update !== undefined
    ) {
      outcomes.push(
        updateRestored(ctx, revert.emailId, restored, success.update)
      );
    }
  }
  await releaseUnsent(ctx.outbound, current);
  return wire(ctx.store.markSubmissionReservationReleased(id));
};

/** The implicit Email/set response for onSuccess effects applied in this call (RFC 8621 §7.5). */
export const emitEmailSet = (
  ctx: MethodContext,
  oldState: string,
  outcomes: readonly EmailOutcome[]
): void => {
  const created = outcomes.flatMap((o) => (o.created ? [o.created] : []));
  // RFC 8620 §5.3: an update the label rules changed answers the Mailboxes the Email kept.
  const updated = outcomes.flatMap((o) =>
    o.updated
      ? [
          [
            o.updated,
            o.placed
              ? {
                  mailboxIds: Object.fromEntries(
                    o.placed.map((id) => [id, true])
                  ),
                }
              : null,
          ] as const,
        ]
      : []
  );
  const destroyed = outcomes.flatMap((o) => (o.destroyed ? [o.destroyed] : []));
  const notDestroyed = outcomes.flatMap((o) =>
    o.notDestroyed
      ? [[o.notDestroyed.emailId, fromTagged(o.notDestroyed.error)] as const]
      : []
  );
  const notUpdated = outcomes.flatMap((o) => {
    if (o.refused) {
      return [o.refused];
    }
    return o.notUpdated
      ? [[o.notUpdated.emailId, fromTagged(o.notUpdated.error)] as const]
      : [];
  });
  if (
    created.length === 0 &&
    updated.length === 0 &&
    destroyed.length === 0 &&
    notDestroyed.length === 0 &&
    notUpdated.length === 0
  ) {
    return;
  }
  ctx.emit("Email/set", {
    accountId: ctx.accountId,
    created: created.length > 0 ? Object.fromEntries(created) : null,
    destroyed: destroyed.length > 0 ? destroyed : null,
    newState: emailState(ctx),
    notCreated: null,
    notDestroyed:
      notDestroyed.length > 0 ? Object.fromEntries(notDestroyed) : null,
    notUpdated: notUpdated.length > 0 ? Object.fromEntries(notUpdated) : null,
    oldState,
    updated: updated.length > 0 ? Object.fromEntries(updated) : null,
  });
};

const usesLinking = (input: SetInput): boolean =>
  Object.values(input.create ?? {}).some(
    (object) => LINK_ATTACHMENTS in object
  );

export const submissionSet = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(SetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  if (usesLinking(input) && !ctx.using?.has(CUBBY_EXT)) {
    return Result.err(
      jmapError(
        "invalidArguments",
        `${LINK_ATTACHMENTS} requires ${CUBBY_EXT} in using`
      )
    );
  }
  const oldState = stateOf(ctx.store, "EmailSubmission");
  const oldEmailState = emailState(ctx);
  const hasCreates = Object.keys(input.create ?? {}).length > 0;
  const ready = setPreconditions(ctx, {
    allowed: requireWrite(ctx)
      .andThen(() =>
        requireDependency(!hasCreates || ctx.blobs, "the blob reader")
      )
      .andThen(() =>
        requireDependency(!hasCreates || ctx.outbound, "outbound reservations")
      ),
    count: countSet(input),
    ifInState: input.ifInState,
    state: oldState,
  });
  if (ready.isErr()) {
    return ready;
  }
  const created: Record<string, Args> = {};
  const notCreated: Record<string, JmapError> = {};
  // Every Email effect of this call, creates first, for one implicit Email/set (RFC 8621 §7.5).
  const outcomes: EmailOutcome[] = [];
  for (const [key, object] of Object.entries(input.create ?? {})) {
    // oxlint-disable-next-line no-await-in-loop -- creates and their references are ordered
    const result = await createOne(ctx, key, object, input);
    if (result.isErr()) {
      notCreated[key] = result.error;
    } else {
      created[key] = result.value.args;
      outcomes.push(result.value.email);
      ctx.createdIds.set(key, String(result.value.args.id));
    }
  }
  const updated: Record<string, null> = {};
  const notUpdated: Record<string, JmapError> = {};
  for (const [rawId, patch] of Object.entries(input.update ?? {})) {
    const id = resolveId(ctx, rawId);
    const effects: Result<SubmissionEmailEffects, JmapError> =
      id === null
        ? Result.err(jmapError("notFound"))
        : effectsFor(ctx, input, id, SUBMISSION_SET_NEEDS.update);
    const result: Result<void, JmapError> =
      id === null || effects.isErr()
        ? Result.err(effects.isErr() ? effects.error : jmapError("notFound"))
        : // oxlint-disable-next-line no-await-in-loop -- cancellations release reservations in order
          await cancelOne(
            ctx,
            id,
            patch,
            {
              effects: effects.value,
              update: input.onSuccessUpdateEmail?.[id],
            },
            outcomes
          );
    if (result.isErr()) {
      notUpdated[rawId] = result.error;
    } else {
      updated[rawId] = null;
    }
  }
  const destroyRefused = lacking(ctx.allow, SUBMISSION_SET_NEEDS.destroy);
  const destroyed = destroyEach(ctx, input.destroy, (id) => {
    if (destroyRefused !== null) {
      return Result.err(destroyRefused);
    }
    if (!jmapSubmission(ctx, id)) {
      return Result.err(jmapError("notFound"));
    }
    const effects = effectsFor(ctx, input, id);
    if (effects.isErr()) {
      return effects;
    }
    const result = wire(ctx.store.destroySubmission(id, effects.value));
    if (result.isErr()) {
      return result;
    }
    outcomes.push(result.value);
    return Result.ok();
  });
  emitEmailSet(ctx, oldEmailState, outcomes);
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created,
      newState: stateOf(ctx.store, "EmailSubmission"),
      notCreated,
      notUpdated,
      oldState,
      updated,
      ...destroyed,
    })
  );
};

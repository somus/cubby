import { Result } from "@cubby/result";
// Identity/get, /changes and /set (RFC 8621 §6) over the store's identities table.
import type { IdentityInput, IdentityPatch } from "@cubby/store";
import { z } from "zod";

import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import {
  changesHandler,
  countSet,
  destroyEach,
  parseArgs,
  pick,
  setPreconditions,
  stateOf,
  updateEach,
  wire,
  invalidObject,
  setResponse,
  withoutUnchanged,
  SET_ARGS,
  getArgsOf,
  listFound,
} from "./common";

export const SUBMISSION = "urn:ietf:params:jmap:submission";

const IDENTITY_PROPERTIES = new Set([
  "id",
  "name",
  "email",
  "replyTo",
  "bcc",
  "textSignature",
  "htmlSignature",
  "mayDelete",
]);

const identityGet = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = getArgsOf(args, ctx, IDENTITY_PROPERTIES);
  if (parsed.isErr()) {
    return parsed;
  }
  const { ids, properties } = parsed.value;
  const state = stateOf(ctx.store, "Identity");
  const wanted = properties ?? [...IDENTITY_PROPERTIES];
  const all = new Map(ctx.store.listIdentities().map((i) => [i.id, i]));
  const { list, notFound } = listFound(
    ctx,
    ids ?? [...all.keys()],
    (id) => all.get(id),
    (identity) => pick({ ...identity }, wanted)
  );
  return Result.ok({ accountId: ctx.accountId, list, notFound, state });
};

const EmailAddress = z.object({
  email: z.string(),
  name: z.string().nullable(),
});
/** A String property whose default is "": a null is read as that default. */
const DefaultEmpty = z
  .string()
  .nullable()
  .transform((value) => value ?? "")
  .optional();
const Mutable = {
  bcc: z.array(EmailAddress).nullable().optional(),
  replyTo: z.array(EmailAddress).nullable().optional(),
};
// RFC 8621 §6 types both signatures as String (default ""), which does not admit null on create
// (RFC 8620 §3.5). A null is read as the default because deployed clients send it: Bulwark Mail
// before 1.15.0 sends `null` for every blank signature (fixed in 1.15.0, bulwarkmail/webmail#1240),
// and older self-hosted deployments are still in use.
const Signatures = { htmlSignature: DefaultEmpty, textSignature: DefaultEmpty };
const CreateObject = z.strictObject({
  email: z.string(),
  name: z.string().optional(),
  ...Mutable,
  ...Signatures,
});
// In a PatchObject a null sets a property to its default (RFC 8620 §5.3): "" for all three.
const PatchObject = z.strictObject({
  email: z.string().optional(),
  name: DefaultEmpty,
  ...Mutable,
  ...Signatures,
});

const SetArgs = z.object(SET_ARGS);

/** Copies the defined mutable properties, so exactOptionalPropertyTypes holds. */
const mutable = (object: z.infer<typeof PatchObject>): IdentityPatch => {
  const out: IdentityPatch = {};
  if (object.name !== undefined) {
    out.name = object.name;
  }
  if (object.replyTo !== undefined) {
    out.replyTo = object.replyTo;
  }
  if (object.bcc !== undefined) {
    out.bcc = object.bcc;
  }
  if (object.textSignature !== undefined) {
    out.textSignature = object.textSignature;
  }
  if (object.htmlSignature !== undefined) {
    out.htmlSignature = object.htmlSignature;
  }
  return out;
};

const createOne = (
  ctx: MethodContext,
  raw: Record<string, unknown>
): Result<Args, JmapError> => {
  const parsed = CreateObject.safeParse(raw);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const email = parsed.data.email.trim();
  if (!ctx.addresses) {
    return Result.err(jmapError("forbidden", "address list unavailable"));
  }
  if (!ctx.addresses.has(email.toLowerCase())) {
    return Result.err(
      jmapError("forbiddenFrom", `${email} is not an Address of this Account`)
    );
  }
  const input: IdentityInput = { email, ...mutable(parsed.data) };
  const created = ctx.store.createIdentity(input);
  if (created.isErr()) {
    return Result.err(fromTagged(created.error));
  }
  return Result.ok({ id: created.value, mayDelete: true });
};

const updateOne = (
  ctx: MethodContext,
  id: string,
  patch: Record<string, unknown>
): Result<void, JmapError> => {
  const current = ctx.store.getIdentity(id);
  if (!current) {
    return Result.err(jmapError("notFound"));
  }
  // Server-set properties repeated unchanged are not a change (RFC 8620 §5.3).
  const parsed = PatchObject.safeParse(
    withoutUnchanged(patch, { ...current }, ["id", "mayDelete"])
  );
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  if (parsed.data.email !== undefined && parsed.data.email !== current.email) {
    return Result.err(
      jmapError("invalidProperties", "email cannot be changed", {
        properties: ["email"],
      })
    );
  }
  return wire(ctx.store.updateIdentity(id, mutable(parsed.data)));
};

const identitySet = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(SetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { create, update, destroy, ifInState } = parsed.value;
  const oldState = stateOf(ctx.store, "Identity");
  const ready = setPreconditions(ctx, {
    allowed:
      ctx.role === "admin"
        ? Result.ok()
        : Result.err(jmapError("forbidden", "Identities need the admin Role")),
    count: countSet(parsed.value),
    ifInState,
    state: oldState,
  });
  if (ready.isErr()) {
    return ready;
  }
  const created: Record<string, Args> = {};
  const notCreated: Record<string, JmapError> = {};
  for (const [creationId, raw] of Object.entries(create ?? {})) {
    const result = createOne(ctx, raw);
    if (result.isOk()) {
      created[creationId] = result.value;
      ctx.createdIds.set(creationId, String(result.value.id));
    } else {
      notCreated[creationId] = result.error;
    }
  }
  const updates = updateEach(ctx, update, (id, patch) =>
    updateOne(ctx, id, patch)
  );
  const destroys = destroyEach(ctx, destroy, (id) =>
    wire(ctx.store.destroyIdentity(id))
  );
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created,
      newState: stateOf(ctx.store, "Identity"),
      notCreated,
      oldState,
      ...updates,
      ...destroys,
    })
  );
};

export const identityMethods = {
  changes: changesHandler("Identity"),
  get: identityGet,
  set: identitySet,
};

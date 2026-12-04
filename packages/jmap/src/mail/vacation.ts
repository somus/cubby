// VacationResponse/get and /set (RFC 8621 §8).
import { Result, Singleton } from "@cubby/result";
import type { VacationPatch, VacationView } from "@cubby/store";
import { z } from "zod";

import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import {
  countSet,
  invalidObject,
  parseArgs,
  pick,
  requireWrite,
  resolveId,
  setPreconditions,
  stateOf,
  wire,
  setResponse,
  withoutUnchanged,
  SET_ARGS,
  getArgsOf,
} from "./common";

export const VACATION = "urn:ietf:params:jmap:vacationresponse";

const VACATION_PROPERTIES = new Set([
  "id",
  "isEnabled",
  "fromDate",
  "toDate",
  "subject",
  "textBody",
  "htmlBody",
]);

const renderVacation = (vacation: VacationView): Record<string, unknown> => ({
  fromDate: vacation.fromDate,
  htmlBody: vacation.htmlBody,
  id: vacation.id,
  isEnabled: vacation.isEnabled,
  subject: vacation.subject,
  textBody: vacation.textBody,
  toDate: vacation.toDate,
});

const vacationGet = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = getArgsOf(args, ctx, VACATION_PROPERTIES);
  if (parsed.isErr()) {
    return parsed;
  }
  const { ids, properties } = parsed.value;
  const vacation = ctx.store.getVacation();
  const list: Record<string, unknown>[] = [];
  const notFound: string[] = [];
  for (const raw of ids ?? ["singleton"]) {
    const id = resolveId(ctx, raw);
    if (id === "singleton") {
      list.push(
        pick(renderVacation(vacation), properties ?? [...VACATION_PROPERTIES])
      );
    } else {
      notFound.push(raw);
    }
  }
  return Result.ok({
    accountId: ctx.accountId,
    list,
    notFound,
    state: stateOf(ctx.store, "VacationResponse"),
  });
};

const Mutable = {
  fromDate: z.string().datetime().nullable().optional(),
  htmlBody: z.string().nullable().optional(),
  isEnabled: z.boolean().optional(),
  subject: z.string().nullable().optional(),
  textBody: z.string().nullable().optional(),
  toDate: z.string().datetime().nullable().optional(),
};
const PatchObject = z.strictObject(Mutable);
const SetArgs = z.object(SET_ARGS);

const vacationPatch = (input: z.infer<typeof PatchObject>): VacationPatch => {
  const patch: VacationPatch = {};
  if (input.isEnabled !== undefined) {
    patch.isEnabled = input.isEnabled;
  }
  if (input.fromDate !== undefined) {
    patch.fromDate = input.fromDate;
  }
  if (input.toDate !== undefined) {
    patch.toDate = input.toDate;
  }
  if (input.subject !== undefined) {
    patch.subject = input.subject;
  }
  if (input.textBody !== undefined) {
    patch.textBody = input.textBody;
  }
  if (input.htmlBody !== undefined) {
    patch.htmlBody = input.htmlBody;
  }
  return patch;
};

const updateOne = (
  ctx: MethodContext,
  id: string,
  raw: Record<string, unknown>
): Result<void, JmapError> => {
  if (id !== "singleton") {
    return Result.err(jmapError("notFound"));
  }
  // The id repeated unchanged is not a change (RFC 8620 §5.3).
  const parsed = PatchObject.safeParse(
    withoutUnchanged(raw, { id: "singleton" }, ["id"])
  );
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  return wire(ctx.store.setVacation(vacationPatch(parsed.data)));
};

const vacationSet = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(SetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  const oldState = stateOf(ctx.store, "VacationResponse");
  const ready = setPreconditions(ctx, {
    allowed: requireWrite(ctx),
    count: countSet(input),
    ifInState: input.ifInState,
    state: oldState,
  });
  if (ready.isErr()) {
    return ready;
  }

  // RFC 8621 §8: the singleton can be neither created nor destroyed.
  const notCreated: Record<string, JmapError> = {};
  for (const creationId of Object.keys(input.create ?? {})) {
    notCreated[creationId] = fromTagged(
      new Singleton({
        description: "the VacationResponse singleton cannot be created",
      })
    );
  }
  const updated: Record<string, null> = {};
  const notUpdated: Record<string, JmapError> = {};
  for (const [rawId, patch] of Object.entries(input.update ?? {})) {
    const id = resolveId(ctx, rawId);
    const result =
      id === null
        ? Result.err(jmapError("notFound"))
        : updateOne(ctx, id, patch);
    if (result.isErr()) {
      notUpdated[rawId] = result.error;
    } else {
      updated[rawId] = null;
    }
  }
  const notDestroyed: Record<string, JmapError> = {};
  for (const rawId of input.destroy ?? []) {
    const id = resolveId(ctx, rawId);
    notDestroyed[rawId] =
      id === "singleton"
        ? fromTagged(
            new Singleton({
              description: "the VacationResponse singleton cannot be destroyed",
            })
          )
        : jmapError("notFound");
  }

  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created: null,
      destroyed: null,
      newState: stateOf(ctx.store, "VacationResponse"),
      notCreated,
      notDestroyed,
      notUpdated,
      oldState,
      updated,
    })
  );
};

export const vacationMethods = { get: vacationGet, set: vacationSet };

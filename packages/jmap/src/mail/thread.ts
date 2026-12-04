// Thread/get and Thread/changes (RFC 8621 §3). A sharee sees a Thread only through its visible
// Emails, and only those (ADR 0033).
import { Result } from "@cubby/result";
import { z } from "zod";

import type { Args, MethodContext, MethodResult } from "../core/types";
import {
  changesHandler,
  Id,
  parseArgs,
  stateOf,
  tooManyIds,
  subscriberOf,
  unknownProperties,
} from "./common";
import { mailChangesReader } from "./sharing";

const GetArgs = z.object({
  accountId: Id,
  ids: z.array(Id).nullable().optional(),
  properties: z.array(z.string()).nullable().optional(),
});
const THREAD_PROPERTIES = new Set(["id", "emailIds"]);

/** The caller's Thread state: a sharee's is their Email state (`shareeMailChangesSince`). */
const threadState = (ctx: MethodContext): string =>
  ctx.shares !== undefined && ctx.sharesOnly === true
    ? stateOf(ctx.store, "Email", subscriberOf(ctx))
    : stateOf(ctx.store, "Thread");

/** The first `limit` Threads in id order the caller sees, for a Thread/get with `ids` null. */
const allThreadIds = (ctx: MethodContext, limit: number): string[] =>
  ctx.shares !== undefined && ctx.sharesOnly === true
    ? ctx.store.shareeThreadIds(ctx.shares, limit)
    : ctx.db
        .exec<{ id: number }>(
          "SELECT id FROM threads ORDER BY id LIMIT ?",
          limit
        )
        .map((r) => String(r.id));

/** The Threads of `ids` the caller sees, in the order asked, and the ids not found. */
const threadList = (
  ctx: MethodContext,
  ids: readonly string[],
  wantEmails: boolean
): { list: Record<string, unknown>[]; notFound: string[] } => {
  const list: Record<string, unknown>[] = [];
  const notFound: string[] = [];
  // A page's ids repeat each Thread once per Email listed; each is read once, and answered as asked.
  const threads =
    ctx.shares !== undefined && ctx.sharesOnly === true
      ? ctx.store.shareeThreads(ctx.shares, ids)
      : ctx.store.getThreads(ids);
  for (const id of ids) {
    const thread = threads.get(id);
    if (thread === undefined) {
      notFound.push(id);
    } else {
      list.push(
        wantEmails
          ? { emailIds: thread.emailIds, id: thread.id }
          : { id: thread.id }
      );
    }
  }
  return { list, notFound };
};

const threadGet = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(GetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { properties } = parsed.value;
  let { ids } = parsed.value;
  for (const check of [
    tooManyIds(ids, ctx.limits.maxObjectsInGet),
    unknownProperties(properties, THREAD_PROPERTIES),
  ]) {
    if (check.isErr()) {
      return check;
    }
  }
  const state = threadState(ctx);
  if (ids === null || ids === undefined) {
    ids = allThreadIds(ctx, ctx.limits.maxObjectsInGet + 1);
    const tooMany = tooManyIds(ids, ctx.limits.maxObjectsInGet);
    if (tooMany.isErr()) {
      return tooMany;
    }
  }
  const wantEmails = properties?.includes("emailIds") ?? true;
  const { list, notFound } = threadList(ctx, ids, wantEmails);
  return Result.ok({ accountId: ctx.accountId, list, notFound, state });
};

export const threadMethods = {
  changes: changesHandler("Thread", {}, mailChangesReader("Thread")),
  get: threadGet,
};

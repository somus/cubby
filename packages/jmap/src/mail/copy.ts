// What ContactCard/copy (RFC 9610 §3.6) and CalendarEvent/copy (JMAP Calendars 5.10) share, after
// Email/copy (RFC 8620 §5.4): the source, local or served by another Account object, is read once,
// bounded by its stored sizes; each copy is a create in this Account; onSuccessDestroyOriginal has
// the source destroy the originals, answered as an implicit /set.
import { Result } from "@cubby/result";
import { destroyBudget } from "@cubby/store";
import type { ChangeType, DestroyBudget, StateView } from "@cubby/store";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError, TaggedLike } from "../core/errors";
import type {
  AccountBinding,
  Args,
  MethodContext,
  MethodResult,
} from "../core/types";
import {
  checkIfInState,
  Id,
  parseArgs,
  requireWrite,
  setResponse,
  startWriteSet,
  stateOf,
  wire,
} from "./common";

/** A /copy's arguments (RFC 8620 §5.4), each create item as `item` reads it. */
export const copyArgs = <T extends z.ZodType>(item: T) =>
  z.object({
    accountId: Id,
    create: z.record(z.string(), item),
    destroyFromIfInState: z.string().nullable().optional(),
    fromAccountId: Id,
    ifFromInState: z.string().nullable().optional(),
    ifInState: z.string().nullable().optional(),
    onSuccessDestroyOriginal: z.boolean().optional(),
  });

const CopyArgs = copyArgs(z.record(z.string(), z.unknown()));
export type CopyInput = z.infer<typeof CopyArgs>;

/** A /copy's arguments, refusing a copy within one Account. */
export const parseCopy = <T extends z.ZodType>(
  schema: T,
  args: Args,
  ctx: Pick<MethodContext, "accountId">
): Result<z.infer<T>, JmapError> => {
  const parsed = parseArgs(schema, args);
  if (parsed.isErr()) {
    return parsed;
  }
  return (parsed.value as { fromAccountId: string }).fromAccountId ===
    ctx.accountId
    ? Result.err(
        jmapError(
          "invalidArguments",
          "fromAccountId must differ from accountId"
        )
      )
    : parsed;
};

/** The originals the copies name, by `id`. */
const sourceIds = (input: CopyInput): string[] =>
  Object.values(input.create).flatMap((item) =>
    typeof item.id === "string" ? [item.id] : []
  );

/** One type's copy: its /set's name, its state as the caller sees it, and how one original goes. */
export interface CopyType {
  type: ChangeType & ("Email" | "ContactCard" | "CalendarEvent");
  state: (source: Pick<AccountBinding, "store" | "subscriber">) => string;
  destroy: (
    source: Pick<AccountBinding, "store" | "subscriber">,
    id: string,
    budget: DestroyBudget
  ) => Result<void, TaggedLike>;
}

/**
 * The implicit /set of onSuccessDestroyOriginal: a stale `destroyFromIfInState` is a method error
 * for that call; each id still there goes through the store's destroy. The source Account object
 * calls it too, for a copy another Account object made.
 */
export const destroyOriginalsOf = (
  kind: CopyType,
  source: Pick<AccountBinding, "accountId" | "store" | "subscriber">,
  ids: readonly string[],
  ifInState: string | null | undefined,
  budget: DestroyBudget = destroyBudget()
): [string, Args] => {
  const oldState = kind.state(source);
  const stale = checkIfInState(ifInState, oldState);
  if (stale.isErr()) {
    return ["error", { ...stale.error }];
  }
  const destroyed: string[] = [];
  const notDestroyed: Record<string, JmapError> = {};
  for (const id of ids) {
    const result = wire(kind.destroy(source, id, budget));
    if (result.isErr()) {
      notDestroyed[id] = result.error;
    } else {
      destroyed.push(id);
    }
  }
  return [
    `${kind.type}/set`,
    setResponse({
      accountId: source.accountId,
      created: null,
      destroyed,
      newState: kind.state(source),
      notCreated: null,
      notDestroyed,
      notUpdated: null,
      oldState,
      updated: null,
    }),
  ];
};

/**
 * The implicit /set for originals the source Account object could not be asked to destroy (a
 * platform fault), logged: the copy stands, and every original is `notDestroyed` with `serverFail`.
 */
export const destroyFailed = (
  ctx: Pick<MethodContext, "accountId" | "log">,
  kind: CopyType,
  sourceId: string,
  state: string,
  ids: readonly string[],
  error: unknown
): [string, Args] => {
  const fields = {
    count: ids.length,
    error: error instanceof Error ? error.message : String(error),
    fromAccountId: sourceId,
    outcome: "copyDestroyFailed",
  };
  if (ctx.log) {
    ctx.log("copyDestroyFailed", fields);
  } else {
    console.error(JSON.stringify({ accountId: ctx.accountId, ...fields }));
  }
  return [
    `${kind.type}/set`,
    setResponse({
      accountId: sourceId,
      created: null,
      destroyed: null,
      newState: state,
      notCreated: null,
      notDestroyed: Object.fromEntries(
        ids.map((id) => [
          id,
          jmapError(
            "serverFail",
            "the source Account could not destroy the original"
          ),
        ])
      ),
      notUpdated: null,
      oldState: state,
      updated: null,
    }),
  ];
};

/** Where the copies come from: a binding of this process, or an Account served elsewhere. */
export interface CopySource<S> {
  role: AccountBinding["role"];
  read: () => Promise<S | "tooLarge" | null>;
  destroy: (
    ids: readonly string[],
    ifInState: string | null | undefined
  ) => Promise<[string, Args]>;
}

/** What a copy method supplies; `P` is what `prepare` reads before the copies. */
export interface CopySpec<S extends { state: string }, P = undefined> {
  kind: CopyType;
  /** Whose state of the type the call answers, the one the type's /get and /set answer. */
  view: (ctx: MethodContext) => StateView;
  /** What `requestTooLarge` says when the originals pass the copy budget. */
  tooLarge: string;
  sourceOf: (ctx: MethodContext, input: CopyInput) => CopySource<S> | null;
  /** The copies, in order: each item with its `created` entry, or why it was not made. */
  copy: (
    ctx: MethodContext,
    source: S,
    items: readonly CopyItem[],
    prepared: P | undefined
  ) => [CopyItem, Result<Args, JmapError>][];
  /** Work before the copies, such as reading blobs a copy names (no store write may wait). */
  prepare?: (ctx: MethodContext, input: CopyInput) => Promise<P>;
}

/** The source's state and objects, once the call may copy from it at all. */
const readSource = async <S extends { state: string }, P>(
  spec: CopySpec<S, P>,
  input: CopyInput,
  source: CopySource<S>
): Promise<Result<S, JmapError>> => {
  // As for Email/copy: a reader on the source cannot move, so nothing is copied.
  const allowed = input.onSuccessDestroyOriginal
    ? requireWrite(source)
    : Result.ok();
  if (allowed.isErr()) {
    return allowed;
  }
  const read = await source.read();
  if (read === "tooLarge") {
    return Result.err(jmapError("requestTooLarge", spec.tooLarge));
  }
  if (!read) {
    return Result.err(jmapError("fromAccountNotFound"));
  }
  const fromState = checkIfInState(input.ifFromInState, read.state);
  return fromState.isErr() ? fromState : Result.ok(read);
};

/** One create item of a /copy: its creation id and its properties. */
export type CopyItem = [creationId: string, item: Record<string, unknown>];

/**
 * Copies made in one batch: `make` gets the inputs of the items that passed their checks, in
 * order, and makes one result for each; `answer` turns each into its copy's answer, which goes back
 * in among the refusals, each with its item.
 */
export const batchCopies = <T, R>(
  checked: readonly (readonly [CopyItem, Result<T, JmapError>])[],
  make: (inputs: T[]) => R[],
  answer: (input: T, made: R) => Result<Args, JmapError>
): [CopyItem, Result<Args, JmapError>][] => {
  const made = make(
    checked.flatMap(([, one]) => (one.isOk() ? [one.value] : []))
  );
  let next = 0;
  return checked.map(([item, one]) => {
    if (one.isErr()) {
      return [item, Result.err(one.error)];
    }
    const result = made[next];
    next += 1;
    if (result === undefined) {
      throw new Error("a batch of copies answered fewer than it was given");
    }
    return [item, answer(one.value, result)];
  });
};

/** Every copy, in order; `copied` lists the originals of those made. */
const copyEach = <S extends { state: string }, P>(
  spec: CopySpec<S, P>,
  ctx: MethodContext,
  read: S,
  create: CopyInput["create"],
  prepared: P | undefined
) => {
  const created: Record<string, Args> = {};
  const notCreated: Record<string, JmapError> = {};
  const copied: string[] = [];
  for (const [[creationId, item], result] of spec.copy(
    ctx,
    read,
    Object.entries(create),
    prepared
  )) {
    if (result.isOk()) {
      created[creationId] = result.value;
      ctx.createdIds.set(creationId, String(result.value.id));
      copied.push(String(item.id));
    } else {
      notCreated[creationId] = result.error;
    }
  }
  return { copied, created, notCreated };
};

/** A /copy method over `spec`. */
export const copyMethod =
  <S extends { state: string }, P = undefined>(spec: CopySpec<S, P>) =>
  async (args: Args, ctx: MethodContext): Promise<MethodResult> => {
    const parsed = parseCopy(CopyArgs, args, ctx);
    if (parsed.isErr()) {
      return parsed;
    }
    const input = parsed.value;
    const source = spec.sourceOf(ctx, input);
    if (!source) {
      return Result.err(jmapError("fromAccountNotFound"));
    }
    const view = spec.view(ctx);
    const oldState = startWriteSet(ctx, spec.kind.type, input, false, view);
    if (oldState.isErr()) {
      return oldState;
    }
    const read = await readSource(spec, input, source);
    if (read.isErr()) {
      return read;
    }
    const prepared = await spec.prepare?.(ctx, input);
    const { copied, created, notCreated } = copyEach(
      spec,
      ctx,
      read.value,
      input.create,
      prepared
    );
    if (input.onSuccessDestroyOriginal && copied.length > 0) {
      ctx.emit(
        ...(await source
          .destroy(copied, input.destroyFromIfInState)
          .catch((error: unknown) =>
            destroyFailed(
              ctx,
              spec.kind,
              input.fromAccountId,
              read.value.state,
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
        newState: stateOf(ctx.store, spec.kind.type, view),
        notCreated,
        oldState: oldState.value,
      })
    );
  };

/** A source for `spec`: this process's binding of the Account, or one another object serves. */
export const copySourceOf = <S extends { state: string }>(
  ctx: MethodContext,
  input: CopyInput,
  local: {
    read: (binding: AccountBinding, ids: readonly string[]) => S | "tooLarge";
    destroy: (
      binding: AccountBinding,
      ids: readonly string[],
      ifInState: string | null | undefined
    ) => [string, Args];
  },
  remote: (
    account: NonNullable<
      ReturnType<NonNullable<MethodContext["remoteAccount"]>>
    >,
    ids: readonly string[]
  ) => CopySource<S>
): CopySource<S> | null => {
  const ids = sourceIds(input);
  const binding = ctx.account(input.fromAccountId);
  if (binding) {
    return {
      destroy: (copied, ifInState) =>
        Promise.resolve(local.destroy(binding, copied, ifInState)),
      read: () => Promise.resolve(local.read(binding, ids)),
      role: binding.role,
    };
  }
  const account = ctx.remoteAccount?.(input.fromAccountId) ?? null;
  return account && remote(account, ids);
};

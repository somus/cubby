// Pieces shared by the mail methods: argument parsing, states, /changes and role checks.
import { Panic, Result } from "@cubby/result";
import { EVERY_USER } from "@cubby/store";
import type {
  AccountStore,
  ChangePosition,
  ChangeType,
  StateView,
} from "@cubby/store";
import { z } from "zod";

import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import { formatState, getChanges, parseState } from "./state";

export const MAIL = "urn:ietf:params:jmap:mail";

/** An Id as RFC 8620 §1.2 allows it on the wire. */
export const Id = z.string().regex(/^[\w-]{1,255}$/u);
/** A blobId: an Id, plus the dots of the part form `p<hash>.<offset>.<length>.<enc>`. */
export const BlobId = z.string().regex(/^[\w.-]{1,255}$/u);
/**
 * Any blob reference a method accepts: a stored blobId (`b`, `u`, `s`), a part blobId
 * `p<hash>.<offset>.<length>.<enc>`, or `#creationId` naming a blob created earlier in the request.
 * Resolve it with `resolveId`; BlobAccess validates the storage key again before any read.
 */
export const BlobRef = z.string().regex(/^#?[\w.-]{1,255}$/u);
/** An Id, or `#creationId` referring to an object created earlier in the request. */
export const IdRef = z.string().regex(/^#?[\w-]{1,255}$/u);
export const UnsignedInt = z
  .number()
  .int()
  .min(0)
  .max(2 ** 53 - 1);
const PositiveInt = z
  .number()
  .int()
  .min(1)
  .max(2 ** 53 - 1);

/** A zod failure on a create or update object, as invalidProperties naming the offending properties. */
export const invalidObject = (error: z.ZodError): JmapError =>
  jmapError("invalidProperties", z.prettifyError(error), {
    properties: [
      ...new Set(
        error.issues.flatMap((issue) =>
          issue.code === "unrecognized_keys"
            ? issue.keys
            : issue.path.slice(0, 1).map(String)
        )
      ),
    ],
  });

export const parseArgs = <T extends z.ZodType>(
  schema: T,
  args: Args
): Result<z.infer<T>, JmapError> => {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    return Result.err(
      jmapError("invalidArguments", z.prettifyError(parsed.error))
    );
  }
  return Result.ok(parsed.data);
};

/** Store ids are positive integers rendered as strings. */
export const numericId = (id: string): number | null => {
  if (!/^[1-9]\d{0,15}$/u.test(id)) {
    return null;
  }
  const n = Number(id);
  return Number.isSafeInteger(n) ? n : null;
};

/** Replaces `#creationId` with the id created earlier in the request; null when unknown. */
export const resolveId = (
  ctx: Pick<MethodContext, "createdIds">,
  id: string
): string | null => {
  if (!id.startsWith("#")) {
    return id;
  }
  return ctx.createdIds.get(id.slice(1)) ?? null;
};

/**
 * The viewer: whose `isSubscribed` and `$seen` the call reads and writes, and whose Mailbox and Email
 * states it sees (`AccountBinding.subscriber`, ADR 0015, ADR 0024).
 */
export const subscriberOf = (ctx: Pick<MethodContext, "subscriber">) =>
  ctx.subscriber ?? null;

/**
 * The type's state as `view` takes it. The types with an own state per User (the store's
 * `OwnStateType`: Mailbox and Email, ADR 0015 and ADR 0024, and the shared collection types,
 * ADR 0031) differ by `view`, so their callers pass the caller's Subscriber (`emailState`).
 */
export const stateOf = (
  store: AccountStore,
  type: ChangeType,
  view: StateView = EVERY_USER
): string => {
  const position = store.changePosition(type, view);
  if (position.isErr()) {
    throw new Panic({ message: `no state for ${type}` });
  }
  return formatState(position.value);
};

/** The Email state the caller sees: their own `$seen` changes move only theirs (ADR 0024). */
export const emailState = (
  ctx: Pick<MethodContext, "store" | "subscriber">
): string => stateOf(ctx.store, "Email", subscriberOf(ctx));

/** RFC 8620 §5.3 `ifInState`: a stale state is `stateMismatch`. */
export const checkIfInState = (
  ifInState: string | null | undefined,
  current: string
): Result<void, JmapError> =>
  ifInState === undefined || ifInState === null || ifInState === current
    ? Result.ok()
    : Result.err(jmapError("stateMismatch"));

/**
 * A dependency the caller must supply is missing: the method fails closed with serverFail
 * rather than returning degraded data.
 */
export const requireDependency = (
  present: unknown,
  what: string
): Result<void, JmapError> =>
  present
    ? Result.ok()
    : Result.err(jmapError("serverFail", `${what} is not configured`));

/** Writes need the member or admin Role; a reader's Account is read-only (RFC 8620 §3.6.2). */
export const requireWrite = (
  ctx: Pick<MethodContext, "role">
): Result<void, JmapError> =>
  ctx.role === "reader"
    ? Result.err(
        jmapError("accountReadOnly", "the reader Role cannot make changes")
      )
    : Result.ok();

/** UTCDate rendering: ISO 8601 in UTC without a zero fraction (RFC 8620 §1.4). */
export const utcDate = (ms: number): string =>
  new Date(ms).toISOString().replace(".000Z", "Z");

/** Picks the requested properties; `id` is always returned (RFC 8620 §5.1). */
export const pick = (
  object: Record<string, unknown>,
  properties: readonly string[]
): Record<string, unknown> => {
  const out: Record<string, unknown> = { id: object.id };
  for (const property of properties) {
    out[property] = object[property];
  }
  return out;
};

export const unknownProperties = (
  requested: readonly string[] | null | undefined,
  known: ReadonlySet<string>
): Result<void, JmapError> => {
  const bad = (requested ?? []).filter((p) => !known.has(p));
  return bad.length === 0
    ? Result.ok()
    : Result.err(
        jmapError("invalidArguments", `unknown properties: ${bad.join(", ")}`)
      );
};

export const tooManyIds = (
  ids: readonly unknown[] | null | undefined,
  max: number
): Result<void, JmapError> =>
  ids && ids.length > max
    ? Result.err(
        jmapError("requestTooLarge", `at most ${max} objects per call`)
      )
    : Result.ok();

/**
 * A /get's arguments and the ids it answers: those asked, or with `ids: null` every one `all`
 * lists, which is only answered while it fits one call (`maxObjectsInGet`).
 */
export const parseGet = <
  T extends z.ZodType<{ ids?: readonly string[] | null | undefined }>,
>(
  schema: T,
  args: Args,
  ctx: Pick<MethodContext, "limits">,
  all: () => readonly string[],
  noun: string
): Result<{ input: z.infer<T>; asked: readonly string[] }, JmapError> => {
  const parsed = parseArgs(schema, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  const max = ctx.limits.maxObjectsInGet;
  const tooMany = tooManyIds(input.ids, max);
  if (tooMany.isErr()) {
    return tooMany;
  }
  const asked = input.ids ?? all();
  return asked.length > max
    ? Result.err(
        jmapError("requestTooLarge", `more than ${max} ${noun}; ask for ids`)
      )
    : Result.ok({ asked, input });
};

const ChangesArgs = z.object({
  accountId: Id,
  maxChanges: PositiveInt.nullable().optional(),
  sinceState: z.string(),
});

/** Whose changes a /changes takes, and how they are read when the caller sees only some. */
export interface ChangesReader {
  view: StateView;
  pageOf?: ChangePager;
}

/**
 * A standard /changes method over the store's change log, as the caller's Subscriber sees it, or
 * as `readerOf` says.
 */
export const changesHandler =
  (
    type: ChangeType,
    extra: Args = {},
    readerOf: (ctx: MethodContext) => ChangesReader = (ctx) => ({
      view: subscriberOf(ctx),
    })
  ) =>
  (args: Args, ctx: MethodContext): MethodResult => {
    const parsed = parseArgs(ChangesArgs, args);
    if (parsed.isErr()) {
      return parsed;
    }
    const { sinceState, maxChanges } = parsed.value;
    const limit = Math.min(
      maxChanges ?? ctx.limits.defaultMaxChanges,
      ctx.limits.maxMaxChanges
    );
    const { view, pageOf } = readerOf(ctx);
    const changes = getChanges(
      ctx.store,
      type,
      sinceState,
      limit,
      view,
      pageOf
    );
    if (changes.isErr()) {
      return Result.err(fromTagged(changes.error));
    }
    return Result.ok({ accountId: ctx.accountId, ...changes.value, ...extra });
  };

/** One page of a type's changes after a position, as the caller may see them. */
export type ChangePager = (
  since: ChangePosition,
  pageSize: number
) => ReturnType<AccountStore["changesSince"]>;

export interface TouchedIds {
  /** Ids created since the state (and not destroyed again). */
  created: Set<string>;
  /** Every id touched since the state, including created ones. */
  touched: Set<string>;
}

/**
 * Every id of `type` touched since `sinceState`, paging through the change log until the end.
 */
export const touchedSince = (
  store: AccountStore,
  type: ChangeType,
  sinceState: string,
  pageSize: number,
  view: StateView = EVERY_USER,
  pageOf: ChangePager = (since, size) =>
    store.changesSince(type, since, size, view)
): Result<TouchedIds, JmapError> => {
  const created = new Set<string>();
  const touched = new Set<string>();
  const parsed = parseState(sinceState);
  if (parsed.isErr()) {
    return Result.err(fromTagged(parsed.error));
  }
  let since = parsed.value;
  for (;;) {
    const page = pageOf(since, pageSize);
    if (page.isErr()) {
      return Result.err(fromTagged(page.error));
    }
    for (const id of page.value.created) {
      if (!touched.has(id)) {
        created.add(id);
      }
      touched.add(id);
    }
    for (const id of [...page.value.updated, ...page.value.destroyed]) {
      touched.add(id);
    }
    // An id created on an earlier page and destroyed later is not in the results either way.
    for (const id of page.value.destroyed) {
      created.delete(id);
    }
    if (!page.value.hasMore) {
      return Result.ok({ created, touched });
    }
    since = page.value.next;
  }
};

/** A standard /get's arguments (RFC 8620 §5.1). */
export const GetArgs = z.object({
  accountId: Id,
  ids: z.array(IdRef).nullable().optional(),
  properties: z.array(z.string()).nullable().optional(),
});

/** A /get's `list` and `notFound`: each id resolved and looked up, in the order asked. */
export const listFound = <T>(
  ctx: MethodContext,
  ids: readonly string[],
  lookup: (id: string) => T | undefined,
  render: (object: T) => Record<string, unknown>
): { list: Record<string, unknown>[]; notFound: string[] } => {
  const list: Record<string, unknown>[] = [];
  const notFound: string[] = [];
  for (const raw of ids) {
    const id = resolveId(ctx, raw);
    const object = id === null ? undefined : lookup(id);
    if (object === undefined) {
      notFound.push(raw);
    } else {
      list.push(render(object));
    }
  }
  return { list, notFound };
};

/** A standard /get's arguments, within the id count and naming only `known` properties. */
export const getArgsOf = (
  args: Args,
  ctx: Pick<MethodContext, "limits">,
  known: ReadonlySet<string>
): Result<z.infer<typeof GetArgs>, JmapError> => {
  const parsed = parseArgs(GetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const tooMany = tooManyIds(parsed.value.ids, ctx.limits.maxObjectsInGet);
  if (tooMany.isErr()) {
    return tooMany;
  }
  const unknown = unknownProperties(parsed.value.properties, known);
  return unknown.isErr() ? unknown : parsed;
};

/**
 * A standard /get (RFC 8620 §5.1) over a type the store lists whole: each asked id, or all of them,
 * rendered and cut to the asked properties. `view` says whose state it takes (the caller's
 * Subscriber's by default), and `prepare` reads once, for the asked properties, what every object's
 * rendering needs.
 */
export const listedGet =
  <T extends { id: string }, P = undefined>(spec: {
    type: ChangeType;
    known: ReadonlySet<string>;
    list: (ctx: MethodContext) => readonly T[];
    render: (
      object: T,
      ctx: MethodContext,
      prepared: P
    ) => Record<string, unknown>;
    view?: (ctx: MethodContext) => StateView;
    prepare?: (ctx: MethodContext, properties: readonly string[] | null) => P;
  }) =>
  (args: Args, ctx: MethodContext): MethodResult => {
    const parsed = getArgsOf(args, ctx, spec.known);
    if (parsed.isErr()) {
      return parsed;
    }
    const { ids, properties } = parsed.value;
    const view = spec.view?.(ctx) ?? subscriberOf(ctx);
    const state = stateOf(ctx.store, spec.type, view);
    const all = new Map(spec.list(ctx).map((object) => [object.id, object]));
    const prepared = spec.prepare?.(ctx, properties ?? null) as P;
    const found = listFound(
      ctx,
      ids ?? [...all.keys()],
      (id) => all.get(id),
      (object) =>
        pick(spec.render(object, ctx, prepared), properties ?? [...spec.known])
    );
    return Result.ok({ accountId: ctx.accountId, ...found, state });
  };

/** A standard /set's arguments (RFC 8620 §5.3), for a type to extend. */
export const SET_ARGS = {
  accountId: Id,
  create: z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .nullable()
    .optional(),
  destroy: z.array(IdRef).nullable().optional(),
  ifInState: z.string().nullable().optional(),
  update: z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .nullable()
    .optional(),
};

/** Runs each create; a created object's id serves later `#creationId` references (RFC 8620 §3.3). */
export const createEach = (
  ctx: MethodContext,
  create: Record<string, Record<string, unknown>> | null | undefined,
  apply: (raw: Record<string, unknown>) => Result<Args, JmapError>
): { created: Record<string, Args>; notCreated: Record<string, JmapError> } => {
  const created: Record<string, Args> = {};
  const notCreated: Record<string, JmapError> = {};
  for (const [creationId, raw] of Object.entries(create ?? {})) {
    const result = apply(raw);
    if (result.isOk()) {
      created[creationId] = result.value;
      ctx.createdIds.set(creationId, String(result.value.id));
    } else {
      notCreated[creationId] = result.error;
    }
  }
  return { created, notCreated };
};

/** The checks every /set runs first: the Role, the object count and `ifInState`. */
export const setPreconditions = (
  ctx: MethodContext,
  input: {
    allowed: Result<void, JmapError>;
    count: number;
    ifInState: string | null | undefined;
    state: string;
  }
): Result<void, JmapError> => {
  if (input.allowed.isErr()) {
    return input.allowed;
  }
  if (input.count > ctx.limits.maxObjectsInSet) {
    return Result.err(
      jmapError(
        "requestTooLarge",
        `at most ${ctx.limits.maxObjectsInSet} objects per call`
      )
    );
  }
  return checkIfInState(input.ifInState, input.state);
};

export const countSet = (input: {
  create?: Record<string, unknown> | null | undefined;
  update?: Record<string, unknown> | null | undefined;
  destroy?: readonly unknown[] | null | undefined;
}): number =>
  Object.keys(input.create ?? {}).length +
  Object.keys(input.update ?? {}).length +
  (input.destroy?.length ?? 0);

/**
 * A /set's old state once its preconditions hold, for a type whose writes need the member or
 * admin Role.
 */
export const startWriteSet = (
  ctx: MethodContext,
  type: ChangeType,
  input: Parameters<typeof countSet>[0] & {
    ifInState?: string | null | undefined;
  },
  readerMay = false,
  view: StateView = subscriberOf(ctx)
): Result<string, JmapError> => {
  const state = stateOf(ctx.store, type, view);
  const ready = setPreconditions(ctx, {
    allowed: readerMay ? Result.ok() : requireWrite(ctx),
    count: countSet(input),
    ifInState: input.ifInState,
    state,
  });
  return ready.isErr() ? ready : Result.ok(state);
};

const SET_RESULTS = [
  "created",
  "notCreated",
  "updated",
  "notUpdated",
  "destroyed",
  "notDestroyed",
  "copied",
  "notCopied",
] as const;

/**
 * Every create, update and destroy of a /set refused with one error, as its `not*` maps: only the
 * maps of the operations `input` names, so two calls with different errors spread together.
 */
export const refusedEach = (
  input: {
    create?: Record<string, unknown> | null | undefined;
    update?: Record<string, unknown> | null | undefined;
    destroy?: readonly string[] | null | undefined;
  },
  error: JmapError
): {
  notCreated?: Record<string, JmapError>;
  notUpdated?: Record<string, JmapError>;
  notDestroyed?: Record<string, JmapError>;
} => ({
  ...("create" in input && {
    notCreated: Object.fromEntries(
      Object.keys(input.create ?? {}).map((id) => [id, error])
    ),
  }),
  ...("destroy" in input && {
    notDestroyed: Object.fromEntries(
      (input.destroy ?? []).map((id) => [id, error])
    ),
  }),
  ...("update" in input && {
    notUpdated: Object.fromEntries(
      Object.keys(input.update ?? {}).map((id) => [id, error])
    ),
  }),
});

/**
 * A /set, /copy or /import response with each empty result map or list as null: RFC 8620 §5.3 and
 * §5.4 type them `...|null`, "null if none". Blob/copy's `copied` and `notCopied` follow the same rule.
 */
export const setResponse = <T extends Args>(response: T): T => {
  const out: Args = { ...response };
  for (const key of SET_RESULTS) {
    const value = out[key];
    if (
      typeof value === "object" &&
      value !== null &&
      Object.keys(value).length === 0
    ) {
      out[key] = null;
    }
  }
  return out as T;
};

/** Structural equality of JSON values; object key order does not matter. */
const sameJson = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) => Object.hasOwn(right, key) && sameJson(left[key], right[key])
    )
  );
};

/**
 * Drops the server-set or immutable `properties` an update repeats with their current value: RFC
 * 8620 §5.3 lets a client send them when unchanged. Any other value is left for the patch schema to
 * refuse as invalidProperties.
 */
export const withoutUnchanged = (
  patch: Record<string, unknown>,
  current: Record<string, unknown>,
  properties: readonly string[]
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(patch).filter(
      ([property, value]) =>
        !(properties.includes(property) && sameJson(value, current[property]))
    )
  );

/**
 * Runs each update; `apply` receives the resolved id, or null for an unknown creation id. Its value
 * is the `updated` entry when it is an object: the properties the server changed other than as the
 * patch asked (RFC 8620 §5.3); any other value gives null.
 */
export const updateEach = (
  ctx: MethodContext,
  update: Record<string, Record<string, unknown>> | null | undefined,
  apply: (
    id: string,
    patch: Record<string, unknown>
  ) => Result<unknown, JmapError>
): {
  updated: Record<string, Record<string, unknown> | null>;
  notUpdated: Record<string, JmapError>;
} => {
  const updated: Record<string, Record<string, unknown> | null> = {};
  const notUpdated: Record<string, JmapError> = {};
  for (const [raw, patch] of Object.entries(update ?? {})) {
    const id = resolveId(ctx, raw);
    const result =
      id === null ? Result.err(jmapError("notFound")) : apply(id, patch);
    if (result.isErr()) {
      notUpdated[raw] = result.error;
    } else {
      updated[raw] =
        typeof result.value === "object" && result.value !== null
          ? (result.value as Record<string, unknown>)
          : null;
    }
  }
  return { notUpdated, updated };
};

/** Runs each destroy in the given order. */
export const destroyEach = (
  ctx: MethodContext,
  destroy: readonly string[] | null | undefined,
  apply: (id: string) => Result<void, JmapError>
): { destroyed: string[]; notDestroyed: Record<string, JmapError> } => {
  const destroyed: string[] = [];
  const notDestroyed: Record<string, JmapError> = {};
  for (const raw of destroy ?? []) {
    const id = resolveId(ctx, raw);
    const result = id === null ? Result.err(jmapError("notFound")) : apply(id);
    if (result.isErr()) {
      notDestroyed[raw] = result.error;
    } else {
      destroyed.push(raw);
    }
  }
  return { destroyed, notDestroyed };
};

/** Maps a store Result to a wire Result. */
export const wire = <T>(
  result: Result<T, Parameters<typeof fromTagged>[0]>
): Result<T, JmapError> =>
  result.isErr()
    ? Result.err(fromTagged(result.error))
    : Result.ok(result.value);

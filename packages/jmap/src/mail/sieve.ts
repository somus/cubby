import { Result } from "@cubby/result";
// SieveScript/get, /changes, /set, /query and /validate (RFC 9661).
import { compile, LIMITS, serialize } from "@cubby/sieve";
import { MAX_SIEVE_SCRIPTS } from "@cubby/store";
import type { SieveScriptPatch, SieveScriptView } from "@cubby/store";
import { z } from "zod";

import { sizeAtMost } from "../core/buffered";
import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type {
  Args,
  BlobAccess,
  MethodContext,
  MethodResult,
} from "../core/types";
import { COLLATIONS, compareCollated, Comparator } from "./collation";
import {
  BlobRef,
  changesHandler,
  countSet,
  Id,
  IdRef,
  invalidObject,
  parseArgs,
  pick,
  resolveId,
  setPreconditions,
  stateOf,
  wire,
  setResponse,
  withoutUnchanged,
  getArgsOf,
  SET_ARGS,
} from "./common";
import { pageList, PagingArgs, queryChanges, QueryChangesArgs } from "./paging";

export const SIEVE = "urn:ietf:params:jmap:sieve";

const SCRIPT_PROPERTIES = new Set(["id", "name", "blobId", "isActive"]);
export const MAX_SIEVE_NAME_BYTES = 512;

const requireAdmin = (ctx: MethodContext): Result<void, JmapError> =>
  ctx.role === "admin"
    ? Result.ok()
    : Result.err(jmapError("forbidden", "Sieve scripts need the admin Role"));

const invalidSieveError = (error: {
  column: number;
  description: string;
  line: number;
}): JmapError =>
  jmapError("invalidSieve", error.description, {
    column: error.column,
    line: error.line,
  });

const invalidSieveAtStart = (description: string): JmapError =>
  jmapError("invalidSieve", description, { column: 1, line: 1 });

/** A script's blobId is its stored source, `b<hash>`; a script without one is a data fault. */
const renderScript = (
  script: SieveScriptView
): Result<Record<string, unknown>, JmapError> =>
  script.blobHash === null
    ? Result.err(
        jmapError("serverFail", `Sieve script ${script.id} has no source blob`)
      )
    : Result.ok({
        blobId: `b${script.blobHash}`,
        id: script.id,
        isActive: script.isActive,
        name: script.name,
      });

const sieveGet = (args: Args, ctx: MethodContext): MethodResult => {
  const allowed = requireAdmin(ctx);
  if (allowed.isErr()) {
    return allowed;
  }
  const parsed = getArgsOf(args, ctx, SCRIPT_PROPERTIES);
  if (parsed.isErr()) {
    return parsed;
  }
  const { ids, properties } = parsed.value;
  const all = new Map(ctx.store.listSieveScripts().map((s) => [s.id, s]));
  const list: Record<string, unknown>[] = [];
  const notFound: string[] = [];
  for (const raw of ids ?? [...all.keys()]) {
    const id = resolveId(ctx, raw);
    const script = id === null ? undefined : all.get(id);
    if (script) {
      const rendered = renderScript(script);
      if (rendered.isErr()) {
        return rendered;
      }
      list.push(pick(rendered.value, properties ?? [...SCRIPT_PROPERTIES]));
    } else {
      notFound.push(raw);
    }
  }
  return Result.ok({
    accountId: ctx.accountId,
    list,
    notFound,
    state: stateOf(ctx.store, "SieveScript"),
  });
};

const validName = (name: string): Result<string, JmapError> => {
  const normalized = name.normalize("NFC");
  const forbidden = [...normalized].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x20_28 ||
      code === 0x20_29
    );
  });
  if (
    normalized.length === 0 ||
    forbidden ||
    new TextEncoder().encode(normalized).length > MAX_SIEVE_NAME_BYTES
  ) {
    return Result.err(
      jmapError("invalidProperties", "invalid Sieve script name", {
        properties: ["name"],
      })
    );
  }
  return Result.ok(normalized);
};

const defaultName = (ctx: MethodContext): string => {
  const used = new Set(ctx.store.listSieveScripts().map((s) => s.name));
  let suffix = 1;
  while (used.has(`script-${suffix}`)) {
    suffix += 1;
  }
  return `script-${suffix}`;
};

const scriptTooLarge = (): JmapError =>
  jmapError("tooLarge", `script exceeds ${LIMITS.maxScriptBytes} bytes`, {
    maxSize: LIMITS.maxScriptBytes,
  });

/**
 * Reads a script source, refusing one over the size limit before reading: its size, or for an
 * encoded part the most its encoded length can decode to (ADR 0015,
 * docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
 */
const readSource = async (
  blobs: BlobAccess,
  blobId: string
): Promise<Result<Uint8Array, JmapError>> => {
  const size = await sizeAtMost(blobs, blobId);
  if (size === null) {
    return Result.err(jmapError("blobNotFound"));
  }
  if (size !== undefined && size > LIMITS.maxScriptBytes) {
    return Result.err(scriptTooLarge());
  }
  const bytes = await blobs.read(blobId);
  if (bytes === null) {
    return Result.err(jmapError("blobNotFound"));
  }
  return bytes.length > LIMITS.maxScriptBytes
    ? Result.err(scriptTooLarge())
    : Result.ok(bytes);
};

/** A script source decoded and compiled, or the SetError a create, update or validate answers. */
const compileSource = (
  bytes: Uint8Array
): Result<
  { ast: Parameters<typeof serialize>[0]; script: string },
  JmapError
> => {
  let script: string;
  try {
    script = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      bytes
    );
  } catch {
    return Result.err(invalidSieveAtStart("script is not valid UTF-8"));
  }
  if (script.length === 0) {
    return Result.err(invalidSieveAtStart("script must not be empty"));
  }
  const compiled = compile(script);
  return compiled.isErr()
    ? Result.err(invalidSieveError(compiled.error))
    : Result.ok({ ast: compiled.value, script });
};

const sourceFromBlob = async (
  ctx: MethodContext,
  rawBlobId: string
): Promise<
  Result<
    {
      astJson: string;
      blobHash: string;
      blobSize: number;
      scriptText: string;
    },
    JmapError
  >
> => {
  const blobId = resolveId(ctx, rawBlobId);
  if (blobId === null) {
    return Result.err(jmapError("blobNotFound"));
  }
  if (!ctx.blobs) {
    return Result.err(
      jmapError("serverFail", "the blob reader is not configured")
    );
  }
  const read = await readSource(ctx.blobs, blobId);
  if (read.isErr()) {
    return read;
  }
  const compiled = compileSource(read.value);
  if (compiled.isErr()) {
    return compiled;
  }
  const stored = await ctx.blobs.storeMessage(read.value, { kind: "sieve" });
  return Result.ok({
    astJson: serialize(compiled.value.ast),
    blobHash: stored.hash,
    blobSize: stored.size,
    scriptText: compiled.value.script,
  });
};

const CreateObject = z.strictObject({
  blobId: BlobRef,
  name: z.string().nullable().optional(),
});
const PatchObject = z.strictObject({
  blobId: BlobRef.optional(),
  isActive: z.boolean().optional(),
  name: z.string().nullable().optional(),
});

// SET_ARGS with this type's own arguments in their sorted place: zod reports issues in key order.
const { update: UPDATE, ...BEFORE_UPDATE } = SET_ARGS;
const SetArgs = z.object({
  ...BEFORE_UPDATE,
  onSuccessActivateScript: IdRef.nullable().optional(),
  onSuccessDeactivateScript: z.boolean().optional(),
  update: UPDATE,
});

const duplicateName = (
  ctx: MethodContext,
  name: string,
  exceptId?: string
): JmapError | null => {
  const existing = ctx.store
    .listSieveScripts()
    .find((script) => script.name === name && script.id !== exceptId);
  return existing
    ? jmapError("alreadyExists", "a Sieve script already has this name", {
        existingId: existing.id,
      })
    : null;
};

/**
 * Runs the store write that references a just-stored source. When it fails, the source is handed
 * to the blob GC rather than deleted, since the same hash may be written again concurrently.
 */
const committed = <T, E>(
  ctx: MethodContext,
  source: { blobHash: string; blobSize: number },
  write: () => Result<T, E>
): Result<T, E> => {
  let result: Result<T, E>;
  try {
    result = write();
  } catch (error) {
    ctx.store.abandonSieveBlob(source.blobHash, source.blobSize);
    throw error;
  }
  if (result.isErr()) {
    ctx.store.abandonSieveBlob(source.blobHash, source.blobSize);
  }
  return result;
};

const createOne = async (
  ctx: MethodContext,
  creationId: string,
  raw: Record<string, unknown>
): Promise<Result<Record<string, unknown>, JmapError>> => {
  const parsed = CreateObject.safeParse(raw);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  if (ctx.store.listSieveScripts().length >= MAX_SIEVE_SCRIPTS) {
    return Result.err(
      jmapError("overQuota", `at most ${MAX_SIEVE_SCRIPTS} Sieve scripts`)
    );
  }
  const checkedName = validName(parsed.data.name ?? defaultName(ctx));
  if (checkedName.isErr()) {
    return checkedName;
  }
  const duplicate = duplicateName(ctx, checkedName.value);
  if (duplicate) {
    return Result.err(duplicate);
  }
  const source = await sourceFromBlob(ctx, parsed.data.blobId);
  if (source.isErr()) {
    return source;
  }
  const created = committed(ctx, source.value, () =>
    ctx.store.createSieveScript({
      astJson: source.value.astJson,
      blobHash: source.value.blobHash,
      blobSize: source.value.blobSize,
      name: checkedName.value,
      scriptText: source.value.scriptText,
    })
  );
  if (created.isErr()) {
    return Result.err(fromTagged(created.error));
  }
  ctx.createdIds.set(creationId, created.value);
  const script = ctx.store.getSieveScript(created.value);
  return script ? renderScript(script) : Result.ok({ id: created.value });
};

const updateOne = async (
  ctx: MethodContext,
  id: string,
  raw: Record<string, unknown>
): Promise<Result<void, JmapError>> => {
  const current = ctx.store.getSieveScript(id);
  if (!current) {
    return Result.err(jmapError("notFound"));
  }
  // Server-set properties repeated unchanged are not a change (RFC 8620 §5.3).
  const parsed = PatchObject.safeParse(
    withoutUnchanged(raw, { id, isActive: current.isActive }, [
      "id",
      "isActive",
    ])
  );
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  if (parsed.data.isActive !== undefined) {
    return Result.err(
      jmapError("invalidProperties", "isActive is server-set", {
        properties: ["isActive"],
      })
    );
  }
  const patch: SieveScriptPatch = {};
  if (parsed.data.name !== undefined) {
    const checked = validName(parsed.data.name ?? defaultName(ctx));
    if (checked.isErr()) {
      return checked;
    }
    const duplicate = duplicateName(ctx, checked.value, id);
    if (duplicate) {
      return Result.err(duplicate);
    }
    patch.name = checked.value;
  }
  if (parsed.data.blobId === undefined) {
    return wire(ctx.store.updateSieveScript(id, patch));
  }
  const source = await sourceFromBlob(ctx, parsed.data.blobId);
  if (source.isErr()) {
    return source;
  }
  patch.blobHash = source.value.blobHash;
  patch.blobSize = source.value.blobSize;
  patch.astJson = source.value.astJson;
  patch.scriptText = source.value.scriptText;
  return wire(
    committed(ctx, source.value, () => ctx.store.updateSieveScript(id, patch))
  );
};

const succeeded = (...errors: Record<string, unknown>[]): boolean =>
  errors.every((group) => Object.keys(group).length === 0);

// This is the one orchestration point for the RFC's create/update/destroy plus activation response.
// oxlint-disable-next-line complexity
const sieveSet = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(SetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  const oldState = stateOf(ctx.store, "SieveScript");
  const ready = setPreconditions(ctx, {
    allowed: requireAdmin(ctx),
    count: countSet(input),
    ifInState: input.ifInState,
    state: oldState,
  });
  if (ready.isErr()) {
    return ready;
  }

  const created: Record<string, Record<string, unknown>> = {};
  const notCreated: Record<string, JmapError> = {};
  for (const [creationId, raw] of Object.entries(input.create ?? {})) {
    // Creations are ordered because later ids may be activation references.
    // oxlint-disable-next-line no-await-in-loop
    const result = await createOne(ctx, creationId, raw);
    if (result.isErr()) {
      notCreated[creationId] = result.error;
    } else {
      created[creationId] = result.value;
    }
  }

  const updated: Record<string, null | Record<string, unknown>> = {};
  const notUpdated: Record<string, JmapError> = {};
  for (const [rawId, patch] of Object.entries(input.update ?? {})) {
    const id = resolveId(ctx, rawId);
    let result: Result<void, JmapError>;
    // Keeping the await in an explicit branch makes the ordered dependency clear.
    // oxlint-disable-next-line unicorn/prefer-ternary
    if (id === null) {
      result = Result.err(jmapError("notFound"));
    } else {
      // Updates are ordered after creations so they may use creation references.
      // oxlint-disable-next-line no-await-in-loop
      result = await updateOne(ctx, id, patch);
    }
    if (result.isErr()) {
      notUpdated[rawId] = result.error;
    } else {
      updated[rawId] = null;
    }
  }

  const destroyed: string[] = [];
  const notDestroyed: Record<string, JmapError> = {};
  for (const rawId of input.destroy ?? []) {
    const id = resolveId(ctx, rawId);
    const result =
      id === null
        ? Result.err(jmapError("notFound"))
        : wire(ctx.store.destroySieveScript(id));
    if (result.isErr()) {
      notDestroyed[rawId] = result.error;
    } else {
      destroyed.push(rawId);
    }
  }

  if (succeeded(notCreated, notUpdated, notDestroyed)) {
    const before = ctx.store
      .listSieveScripts()
      .find((script) => script.isActive);
    if (input.onSuccessDeactivateScript === true && before) {
      const result = wire(ctx.store.activateSieveScript(null));
      if (result.isOk()) {
        updated[before.id] = { isActive: false };
      }
    }
    if (
      input.onSuccessActivateScript !== null &&
      input.onSuccessActivateScript !== undefined
    ) {
      const target = resolveId(ctx, input.onSuccessActivateScript);
      if (target !== null && ctx.store.getSieveScript(target)) {
        const activeBefore = ctx.store
          .listSieveScripts()
          .find((script) => script.isActive);
        const result = wire(ctx.store.activateSieveScript(target));
        if (result.isOk()) {
          if (activeBefore && activeBefore.id !== target) {
            updated[activeBefore.id] = { isActive: false };
          }
          const creationId = input.onSuccessActivateScript.startsWith("#")
            ? input.onSuccessActivateScript.slice(1)
            : null;
          if (creationId !== null && created[creationId]) {
            created[creationId] = { ...created[creationId], isActive: true };
          } else {
            updated[target] = { isActive: true };
          }
        }
      }
    }
  }

  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created,
      destroyed,
      newState: stateOf(ctx.store, "SieveScript"),
      notCreated,
      notDestroyed,
      notUpdated,
      oldState,
      updated,
    })
  );
};

interface ScriptFilterCondition {
  isActive?: boolean | undefined;
  name?: string | undefined;
}
interface ScriptFilterOperator {
  conditions: ScriptFilter[];
  operator: "AND" | "OR" | "NOT";
}
type ScriptFilter = ScriptFilterCondition | ScriptFilterOperator;

const Condition = z.strictObject({
  isActive: z.boolean().optional(),
  name: z.string().optional(),
});
const Filter: z.ZodType<ScriptFilter> = z.lazy(() =>
  z.union([
    z.strictObject({
      conditions: z.array(Filter),
      operator: z.enum(["AND", "OR", "NOT"]),
    }),
    Condition,
  ])
);
const QueryArgs = z.object({
  accountId: Id,
  filter: Filter.nullable().optional(),
  sort: z.array(Comparator).nullable().optional(),
  ...PagingArgs,
});

const unknownFilter = (filter: unknown): string | null => {
  if (typeof filter !== "object" || filter === null || Array.isArray(filter)) {
    return null;
  }
  if ("operator" in filter) {
    const { conditions } = filter as { conditions?: unknown };
    if (Array.isArray(conditions)) {
      for (const condition of conditions) {
        const unknown = unknownFilter(condition);
        if (unknown !== null) {
          return unknown;
        }
      }
    }
    return null;
  }
  return (
    Object.keys(filter).find((key) => key !== "name" && key !== "isActive") ??
    null
  );
};

const checkQuery = (args: Args): Result<void, JmapError> => {
  const unknown = unknownFilter(args.filter);
  if (unknown !== null) {
    return Result.err(
      jmapError("unsupportedFilter", `unknown filter property ${unknown}`)
    );
  }
  for (const raw of Array.isArray(args.sort) ? args.sort : []) {
    const comparator = (raw ?? {}) as {
      collation?: unknown;
      property?: unknown;
    };
    if (
      typeof comparator.property === "string" &&
      comparator.property !== "name" &&
      comparator.property !== "isActive"
    ) {
      return Result.err(
        jmapError("unsupportedSort", `cannot sort by ${comparator.property}`)
      );
    }
    if (
      typeof comparator.collation === "string" &&
      !COLLATIONS.has(comparator.collation)
    ) {
      return Result.err(
        jmapError(
          "unsupportedSort",
          `unsupported collation ${comparator.collation}`
        )
      );
    }
  }
  return Result.ok();
};

const matches = (script: SieveScriptView, filter: ScriptFilter): boolean => {
  if ("operator" in filter) {
    const results = filter.conditions.map((condition) =>
      matches(script, condition)
    );
    if (filter.operator === "AND") {
      return results.every(Boolean);
    }
    if (filter.operator === "OR") {
      return results.some(Boolean);
    }
    return !results.some(Boolean);
  }
  return (
    (filter.name === undefined ||
      script.name.toLowerCase().includes(filter.name.toLowerCase())) &&
    (filter.isActive === undefined || script.isActive === filter.isActive)
  );
};

const scriptIds = (
  ctx: MethodContext,
  input: Pick<z.infer<typeof QueryArgs>, "filter" | "sort">
): string[] => {
  const sort = input.sort ?? [{ property: "name" }];
  return ctx.store
    .listSieveScripts()
    .filter(
      (script) =>
        input.filter === null ||
        input.filter === undefined ||
        matches(script, input.filter)
    )
    .toSorted((a, b) => {
      for (const comparator of sort) {
        const sign = comparator.isAscending === false ? -1 : 1;
        const difference =
          comparator.property === "isActive"
            ? Number(a.isActive) - Number(b.isActive)
            : compareCollated(comparator.collation, a.name, b.name);
        if (difference !== 0) {
          return sign * difference;
        }
      }
      return a.id.localeCompare(b.id);
    })
    .map((script) => script.id);
};

const sieveQuery = (args: Args, ctx: MethodContext): MethodResult => {
  const allowed = requireAdmin(ctx);
  if (allowed.isErr()) {
    return allowed;
  }
  const supported = checkQuery(args);
  if (supported.isErr()) {
    return supported;
  }
  const parsed = parseArgs(QueryArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const page = pageList(scriptIds(ctx, parsed.value), parsed.value, ctx.limits);
  if (page.isErr()) {
    return page;
  }
  return Result.ok({
    accountId: ctx.accountId,
    canCalculateChanges: true,
    queryState: stateOf(ctx.store, "SieveScript"),
    ...page.value,
  });
};

const QueryChangesSchema = z.object({
  accountId: Id,
  filter: Filter.nullable().optional(),
  sort: z.array(Comparator).nullable().optional(),
  ...QueryChangesArgs,
});

/** The standard touched-ids queryChanges: the query depends only on each script's own properties. */
const sieveQueryChanges = (args: Args, ctx: MethodContext): MethodResult => {
  const allowed = requireAdmin(ctx);
  if (allowed.isErr()) {
    return allowed;
  }
  const supported = checkQuery(args);
  if (supported.isErr()) {
    return supported;
  }
  const parsed = parseArgs(QueryChangesSchema, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  return queryChanges({
    calculateTotal: input.calculateTotal,
    ctx,
    current: () => scriptIds(ctx, input),
    maxChanges: input.maxChanges,
    sinceQueryState: input.sinceQueryState,
    type: "SieveScript",
  });
};

const ValidateArgs = z.object({ accountId: Id, blobId: BlobRef });

const sieveValidate = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const allowed = requireAdmin(ctx);
  if (allowed.isErr()) {
    return allowed;
  }
  const parsed = parseArgs(ValidateArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  if (!ctx.blobs) {
    return Result.err(
      jmapError("serverFail", "the blob reader is not configured")
    );
  }
  const blobId = resolveId(ctx, parsed.value.blobId);
  const read =
    blobId === null
      ? Result.err(jmapError("blobNotFound"))
      : await readSource(ctx.blobs, blobId);
  if (read.isErr()) {
    return Result.ok({ accountId: ctx.accountId, error: read.error });
  }
  const compiled = compileSource(read.value);
  return Result.ok({
    accountId: ctx.accountId,
    error: compiled.isErr() ? compiled.error : null,
  });
};

const sieveChanges = (args: Args, ctx: MethodContext): MethodResult => {
  const allowed = requireAdmin(ctx);
  return allowed.isErr() ? allowed : changesHandler("SieveScript")(args, ctx);
};

export const sieveMethods = {
  changes: sieveChanges,
  get: sieveGet,
  query: sieveQuery,
  queryChanges: sieveQueryChanges,
  set: sieveSet,
  validate: sieveValidate,
};

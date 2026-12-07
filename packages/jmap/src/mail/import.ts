// Cubby Import methods: an IMAP pull from another provider, run by the Account's alarm. The
// Worker seals the password, checks the host and runs the job (`AccountBinding.imports`); these
// methods validate, store and render the Import objects.
import { Result } from "@cubby/result";
import { ACTIVE_IMPORT_STATUSES, IMPORT_SLICE_RUNNING } from "@cubby/store";
import type { ImportStatus, ImportView } from "@cubby/store";
import { z } from "zod";

import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type {
  Args,
  ImportHooks,
  MethodContext,
  MethodResult,
} from "../core/types";
import {
  changesHandler,
  countSet,
  destroyEach,
  Id,
  IdRef,
  invalidObject,
  parseArgs,
  pick,
  resolveId,
  setPreconditions,
  setResponse,
  stateOf,
  tooManyIds,
  unknownProperties,
  updateEach,
  utcDate,
  wire,
  withoutUnchanged,
  SET_ARGS,
} from "./common";

/**
 * The one port the pull uses: IMAP over implicit TLS (ADR 0016, docs/adr/0016-import-bounds.md).
 */
const IMPORT_PORT = 993;
/** How long the sealed password is kept: deleted when the Import ends, or after this. */
const IMPORT_CREDENTIAL_TTL = 7 * 86_400_000;

const IMPORT_PROPERTIES = new Set([
  "id",
  "host",
  "port",
  "username",
  "folderMap",
  "status",
  "progress",
  "imported",
  "duplicates",
  "skipped",
  "skippedMessages",
  "error",
  "createdAt",
  "updatedAt",
  "completedAt",
  "credentialExpiresAt",
]);

const requireImport = (ctx: MethodContext): Result<void, JmapError> =>
  ctx.role === "reader"
    ? Result.err(jmapError("forbidden", "Imports need the member Role"))
    : Result.ok();

const sum = (
  view: ImportView,
  key: "imported" | "duplicates" | "skipped"
): number => view.progress.reduce((total, folder) => total + folder[key], 0);

const render = (view: ImportView): Args => ({
  completedAt: view.completedAt === null ? null : utcDate(view.completedAt),
  createdAt: utcDate(view.createdAt),
  credentialExpiresAt:
    view.credentialExpiresAt === null
      ? null
      : utcDate(view.credentialExpiresAt),
  duplicates: sum(view, "duplicates"),
  error:
    view.error === null || view.error.type === IMPORT_SLICE_RUNNING
      ? null
      : {
          at: utcDate(view.error.at),
          description: view.error.description,
          type: view.error.type,
          ...(view.error.size === undefined ? {} : { size: view.error.size }),
        },
  folderMap: view.folderMap,
  host: view.host,
  id: view.id,
  imported: sum(view, "imported"),
  port: view.port,
  progress: view.progress.map((folder) => ({
    done: folder.done,
    duplicates: folder.duplicates,
    folder: folder.folder,
    imported: folder.imported,
    lastUid: folder.lastUid,
    mailboxId: folder.mailboxId,
    skipped: folder.skipped,
    total: folder.total,
    uidValidity: folder.uidValidity,
  })),
  skipped: sum(view, "skipped"),
  skippedMessages: view.skippedMessages,
  status: view.status,
  updatedAt: utcDate(view.updatedAt),
  username: view.username,
});

const Ids = z.array(IdRef).nullable().optional();

const ImportGetArgs = z.object({
  accountId: Id,
  ids: Ids,
  properties: z.array(z.string()).nullable().optional(),
});

/** The Imports `ids` names (every one when null), with the `properties` asked for. */
const listImports = (
  ctx: MethodContext,
  ids: readonly string[] | null | undefined,
  properties: readonly string[] | null | undefined
): { list: Args[]; notFound: string[] } => {
  const views = new Map(ctx.store.listImports().map((view) => [view.id, view]));
  const wanted = properties ?? [...IMPORT_PROPERTIES];
  const found = (ids ?? [...views.keys()]).map((raw) => ({
    raw,
    view: views.get(resolveId(ctx, raw) ?? ""),
  }));
  return {
    list: found.flatMap(({ view }) =>
      view ? [pick(render(view), wanted)] : []
    ),
    notFound: found.flatMap(({ raw, view }) => (view ? [] : [raw])),
  };
};

const importGet = (args: Args, ctx: MethodContext): MethodResult =>
  requireImport(ctx)
    .andThen(() => parseArgs(ImportGetArgs, args))
    .andThen(({ ids, properties }) =>
      tooManyIds(ids, ctx.limits.maxObjectsInGet)
        .andThen(() => unknownProperties(properties, IMPORT_PROPERTIES))
        .map(() => ({
          accountId: ctx.accountId,
          ...listImports(ctx, ids, properties),
          state: stateOf(ctx.store, "Import"),
        }))
    );

/** A Mailbox path: `/`-separated names, none empty. */
const MailboxPath = z
  .string()
  .refine(
    (path) =>
      path.length > 0 &&
      path.length <= 1000 &&
      path.split("/").every((name) => name.trim().length > 0),
    "a Mailbox path is non-empty names separated by /"
  );

const CreateObject = z.strictObject({
  folderMap: z
    .record(z.string().min(1).max(1000), MailboxPath.nullable())
    .nullable()
    .optional(),
  host: z.string().min(1).max(253),
  password: z.string().min(1).max(1024),
  port: z.number().int().optional(),
  username: z.string().min(1).max(320),
});

const GOOGLE_HOSTS = new Set(["imap.gmail.com", "imap.googlemail.com"]);
const GOOGLE_CONSUMER = new Set(["gmail.com", "googlemail.com"]);

/**
 * Google Workspace mailboxes sign in to IMAP with OAuth (XOAUTH2) only; consumer Gmail takes an app
 * password (ADR 0016). A Google host with a username outside gmail.com is Workspace.
 */
export const unsupportedProvider = (
  host: string,
  username: string
): string | null => {
  const domain = username.toLowerCase().split("@").at(-1) ?? "";
  return GOOGLE_HOSTS.has(host) && !GOOGLE_CONSUMER.has(domain)
    ? "Google Workspace mailboxes need OAuth (XOAUTH2) for IMAP, which Cubby does not support; consumer Gmail works with an app password"
    : null;
};

const randomId = (): string =>
  [...crypto.getRandomValues(new Uint8Array(12))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const refused = (
  type: JmapError["type"],
  description: string,
  properties?: string[]
): Result<never, JmapError> =>
  Result.err(jmapError(type, description, properties ? { properties } : {}));

/**
 * Why an Import create may not go ahead, from the object alone: its shape, port, host and provider;
 * else the object with its host lowercased and without a trailing dot. `refuseHost` is
 * `ImportHooks.refuseHost`. The admin API runs this before it reaches the Account, which runs it
 * again in Import/set.
 */
export const checkImportCreate = (
  raw: unknown,
  refuseHost: ImportHooks["refuseHost"]
): Result<z.infer<typeof CreateObject>, JmapError> => {
  const parsed = CreateObject.safeParse(raw);
  if (parsed.error) {
    return Result.err(invalidObject(parsed.error));
  }
  const host = parsed.data.host.trim().toLowerCase().replace(/\.$/u, "");
  if ((parsed.data.port ?? IMPORT_PORT) !== IMPORT_PORT) {
    return refused(
      "invalidProperties",
      "only IMAP over implicit TLS on port 993 is supported",
      ["port"]
    );
  }
  const badHost = refuseHost(host);
  if (badHost !== null) {
    return refused("invalidProperties", badHost, ["host"]);
  }
  const unsupported = unsupportedProvider(host, parsed.data.username);
  return unsupported === null
    ? Result.ok({ ...parsed.data, host })
    : refused("unsupportedProvider", unsupported);
};

/** Seals the password and writes the Import, then wakes its job. */
const storeImport = async (
  ctx: MethodContext,
  imports: ImportHooks,
  item: z.infer<typeof CreateObject>
): Promise<Result<Args, JmapError>> => {
  const id = randomId();
  const created = ctx.store.createImport({
    credentialExpiresAt: ctx.now() + IMPORT_CREDENTIAL_TTL,
    encryptedPassword: await imports.seal(id, item.password),
    folderMap: item.folderMap ?? null,
    host: item.host,
    id,
    port: IMPORT_PORT,
    username: item.username,
  });
  if (created.isErr()) {
    return Result.err(fromTagged(created.error));
  }
  imports.wake();
  const view = ctx.store.getImport(id);
  return view
    ? Result.ok(render(view))
    : refused("serverFail", "the Import could not be read");
};

/** `alreadyExists` while another Import has not finished, before the rate limit counts the create. */
const unfinished = (ctx: MethodContext): Result<void, JmapError> => {
  const active = ctx.store
    .listImports()
    .find((view) => ACTIVE_IMPORT_STATUSES.includes(view.status));
  return active
    ? Result.err(
        jmapError(
          "alreadyExists",
          "the Account already has an Import that has not finished; cancel it first",
          { existingId: active.id }
        )
      )
    : Result.ok();
};

const createImport = async (
  ctx: MethodContext,
  raw: Record<string, unknown>
): Promise<Result<Args, JmapError>> => {
  const { imports } = ctx;
  if (!imports) {
    return refused("serverFail", "the import job is not configured");
  }
  const checked = checkImportCreate(raw, imports.refuseHost);
  if (checked.isErr()) {
    return checked;
  }
  const vetted = unfinished(ctx);
  if (vetted.isErr()) {
    return vetted;
  }
  // After every check that needs no login, so a refused create does not use up the rate limit.
  const limited = await imports.admit();
  return limited === null
    ? storeImport(ctx, imports, checked.value)
    : refused("rateLimit", limited);
};

const PatchObject = z.strictObject({
  status: z.enum(["paused", "running", "canceled"]).optional(),
});

/** The statuses a client may move an Import from, by the status it asks for. */
const MOVES: Record<"paused" | "running" | "canceled", ImportStatus[]> = {
  canceled: ["queued", "running", "paused", "paused:quota"],
  paused: ["queued", "running", "paused:quota"],
  running: ["paused", "paused:quota"],
};

const updateImport = (
  ctx: MethodContext,
  id: string,
  raw: Record<string, unknown>
): Result<void, JmapError> => {
  const current = ctx.store.getImport(id);
  if (!current) {
    return Result.err(jmapError("notFound"));
  }
  // Properties repeated unchanged are not a change (RFC 8620 §5.3); an empty patch changes nothing.
  const parsed = PatchObject.safeParse(
    withoutUnchanged(raw, render(current), [...IMPORT_PROPERTIES])
  );
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const { status } = parsed.data;
  if (status === undefined) {
    return Result.ok();
  }
  if (!MOVES[status].includes(current.status)) {
    return Result.err(
      jmapError(
        "invalidProperties",
        `an Import that is ${current.status} cannot become ${status}`,
        { properties: ["status"] }
      )
    );
  }
  const updated = ctx.store.updateImport(id, { status });
  if (updated.isErr()) {
    return Result.err(fromTagged(updated.error));
  }
  if (status === "running") {
    ctx.imports?.wake();
  }
  return Result.ok();
};

const ImportSetArgs = z.object(SET_ARGS);

/** Each create in order: the password is sealed before its row is written. */
const createEach = async (
  ctx: MethodContext,
  create: Readonly<Record<string, Record<string, unknown>>>
): Promise<{
  created: Record<string, Args>;
  notCreated: Record<string, JmapError>;
}> => {
  const results: [string, Result<Args, JmapError>][] = [];
  for (const [creationId, value] of Object.entries(create)) {
    // oxlint-disable-next-line no-await-in-loop -- creates run in order
    results.push([creationId, await createImport(ctx, value)]);
    const last = results.at(-1)?.[1];
    if (last?.isOk()) {
      ctx.createdIds.set(creationId, String(last.value.id));
    }
  }
  return {
    created: Object.fromEntries(
      results.flatMap(([id, result]) =>
        result.isOk() ? [[id, result.value]] : []
      )
    ),
    notCreated: Object.fromEntries(
      results.flatMap(([id, result]) =>
        result.isErr() ? [[id, result.error]] : []
      )
    ),
  };
};

const importSet = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(ImportSetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const request = parsed.value;
  const oldState = stateOf(ctx.store, "Import");
  const ready = setPreconditions(ctx, {
    allowed: requireImport(ctx),
    count: countSet(request),
    ifInState: request.ifInState,
    state: oldState,
  });
  if (ready.isErr()) {
    return ready;
  }
  const creates = await createEach(ctx, request.create ?? {});
  const updates = updateEach(ctx, request.update, (id, patch) =>
    updateImport(ctx, id, patch)
  );
  const destroys = destroyEach(ctx, request.destroy, (id) =>
    wire(ctx.store.destroyImport(id))
  );
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      newState: stateOf(ctx.store, "Import"),
      oldState,
      ...creates,
      ...updates,
      ...destroys,
    })
  );
};

const importChanges = (args: Args, ctx: MethodContext): MethodResult => {
  const allowed = requireImport(ctx);
  return allowed.isErr() ? allowed : changesHandler("Import")(args, ctx);
};

export const importMethods = {
  changes: importChanges,
  get: importGet,
  set: importSet,
};

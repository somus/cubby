/* oxlint-disable no-await-in-loop -- JMAP calls and stream reads must preserve request order */
import {
  CORE,
  DEFAULT_LIMITS,
  EMAIL_PUSH,
  GRANTS,
  isReadOnly,
  isReadOnlyMethod,
  jsonSizer,
  METHODS,
  overBudget,
  CALENDARS,
  PRINCIPAL_METHODS,
  PRINCIPALS,
  PRINCIPALS_AVAILABILITY,
  problem,
  READ_NEEDS,
  requestFrom,
  RESPONSE_BUDGET,
  RESPONSES_START,
  resolveReferences,
  restrictedRefusal,
  tupleSize,
} from "@cubby/jmap";
import type {
  JmapRequest,
  JmapResponse,
  MethodNeeds,
  RequestProblem,
} from "@cubby/jmap";
import { Result } from "@cubby/result";
import type { ChangeMark } from "@cubby/store";

import type {
  AccountObject,
  CallMarks,
  InternalContext,
  PushContext,
  PushMethodsRpc,
  VerifiedCaller,
} from "../contracts";
import type { Env } from "../env";
import { faultOf } from "../mail-session/session";
import { PUSH_METHODS, PUSH_NEEDS } from "../push/subscriptions";
import { readOnlyRequest } from "../rpc-join";
import { errorStatus } from "../status-error";
import { callerReaching, reaches } from "./auth";
import { availabilityCall } from "./availability";
import { GRANT_METHOD_NAMES, GRANT_SET, grantCall } from "./grants";
import { principalCall } from "./principals";
import { account, directory, rpcFault } from "./rpc";
import { capabilityNames, MAX_REQUEST } from "./session";

type Invocation = JmapRequest["methodCalls"][number];
/** The arguments of an `error` response. */
type CallError = Record<string, unknown>;
/** Resolves one call's references within the request's response budget. */
type ResolveCall = (args: Invocation[1]) => Result<Invocation[1], CallError>;
/**
 * Runs one User-scoped push method (`PushSubscription/*`) on the caller's Push hub. `emailPush`:
 * the Request's `using` names `urn:ietf:params:jmap:emailpush`.
 */
export type PushCall = (
  name: string,
  args: Invocation[1],
  emailPush: boolean
) => Promise<{ name: string; args: Record<string, unknown> }>;

/** An RFC 8620 §3.6.1 request-level error: `application/problem+json` with type, status and detail. */
export const problemResponse = (body: RequestProblem): Response =>
  Response.json(body, {
    headers: { "content-type": "application/problem+json" },
    status: body.status,
  });

/** A request body over `maxSizeRequest`: the RFC 8620 §3.6.1 limit problem, with status 413. */
const tooLargeBody = (): Response =>
  problemResponse({
    ...problem.limit("maxSizeRequest", "the request body is too large"),
    status: 413,
  });

export const readBody = async (
  request: Request
): Promise<Result<string, Response>> => {
  if (Number(request.headers.get("content-length")) > MAX_REQUEST) {
    return Result.err(tooLargeBody());
  }
  if (!request.body) {
    return Result.ok("");
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  while (true) {
    const next = await reader.read();
    if (next.done) {
      break;
    }
    size += next.value.byteLength;
    if (size > MAX_REQUEST) {
      await reader.cancel();
      return Result.err(tooLargeBody());
    }
    text += decoder.decode(next.value, { stream: true });
  }
  return Result.ok(text + decoder.decode());
};

const extraMethods: Record<
  string,
  { capability: string; verbs: readonly string[] }
> = {
  Blob: {
    capability: "urn:ietf:params:jmap:blob",
    verbs: ["upload", "get", "copy", "lookup"],
  },
  EmailSubmission: {
    capability: "urn:ietf:params:jmap:submission",
    verbs: ["get", "query", "changes", "queryChanges", "set"],
  },
  Import: {
    capability: "urn:cubby:ext",
    verbs: ["get", "query", "changes", "set"],
  },
  Quota: {
    capability: "urn:ietf:params:jmap:quota",
    verbs: ["get", "query", "changes", "queryChanges"],
  },
  Share: {
    capability: "urn:cubby:ext",
    verbs: ["get", "query", "changes", "set", "uploadUrl"],
  },
  SieveScript: {
    capability: "urn:ietf:params:jmap:sieve",
    verbs: ["get", "query", "changes", "queryChanges", "set", "validate"],
  },
  VacationResponse: {
    capability: "urn:ietf:params:jmap:vacationresponse",
    verbs: ["get", "set"],
  },
};

/**
 * The capabilities whose presence in `using` admits a method: its own, and a second one some name
 * (CalendarEvent/parse, docs/jmap-conformance.md item CAL14). Empty for an unknown method.
 */
const methodCapabilities = (name: string): string[] => {
  const known = METHODS.get(name);
  if (known) {
    return known.alsoUsing === undefined
      ? [known.capability]
      : [known.capability, known.alsoUsing];
  }
  const [type = "", verb = ""] = name.split("/");
  const extra = Object.hasOwn(extraMethods, type)
    ? extraMethods[type]
    : undefined;
  return extra?.verbs.includes(verb) ? [extra.capability] : [];
};

/** Replaces `#creationId` ids in a PushSubscription call with ids created earlier (RFC 8620 §5.3). */
const withCreatedIds = (
  args: Invocation[1],
  createdIds: Record<string, string>
): Invocation[1] => {
  const id = (value: unknown): unknown =>
    typeof value === "string" &&
    value.startsWith("#") &&
    Object.hasOwn(createdIds, value.slice(1))
      ? createdIds[value.slice(1)]
      : value;
  const output = { ...args };
  for (const key of ["ids", "destroy"]) {
    const list = output[key];
    if (Array.isArray(list)) {
      output[key] = list.map(id);
    }
  }
  const { update } = output;
  if (update && typeof update === "object" && !Array.isArray(update)) {
    output.update = Object.fromEntries(
      Object.entries(update).map(([key, value]) => [id(key), value])
    );
  }
  return output;
};

/** The creation ids a `PushSubscription/set` response assigned. */
const createdBy = (args: Record<string, unknown>): Record<string, string> => {
  const { created } = args;
  if (!created || typeof created !== "object") {
    return {};
  }
  return Object.fromEntries(
    Object.entries(created).flatMap(([creationId, value]) =>
      value &&
      typeof value === "object" &&
      typeof (value as { id?: unknown }).id === "string"
        ? [[creationId, (value as { id: string }).id]]
        : []
    )
  );
};

/**
 * The caller's Personal Account as `PushContext.personalAccountId`, for a context forwarded to the
 * Push hub with the Roles: its WebSocket JMAP calls set `ownsAccount` from it.
 */
export const personalAccount = (
  caller: Pick<VerifiedCaller, "accounts">
): { personalAccountId?: string } => {
  const id = Object.entries(caller.accounts).find(
    ([, entry]) => entry.isPersonal
  )?.[0];
  return id === undefined ? {} : { personalAccountId: id };
};

/** The authenticated caller as a push context; Roles and Session state prime the hub's cache. */
export const pushContext = (
  internal: InternalContext,
  caller: VerifiedCaller
): PushContext => ({
  ...internal,
  roles: caller.roles,
  sessionState: caller.sessionState,
  ...(caller.objects === undefined ? {} : { objects: caller.objects }),
  ...(caller.shares === undefined ? {} : { shares: caller.shares }),
  personalAccountId: caller.principalId,
  ...(caller.scope === undefined ? {} : { scope: caller.scope }),
  ...(caller.credentialId === undefined
    ? {}
    : { credentialId: caller.credentialId }),
});

/**
 * Runs a User-scoped push method on the caller's Push hub. These methods name no Account; the hub
 * scopes subscriptions to the presented credential.
 */
const pushMethod = (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  name: string,
  args: Invocation[1],
  emailPush: boolean
) =>
  (
    env.PUSH_HUB.get(
      env.PUSH_HUB.idFromName(caller.userId)
    ) as unknown as PushMethodsRpc
  ).pushMethod(
    {
      ...ctx,
      role: null,
      roles: caller.roles,
      sessionState: caller.sessionState,
      ...(caller.shares === undefined ? {} : { shares: caller.shares }),
      personalAccountId: caller.principalId,
      userId: caller.userId,
      ...(caller.scope === undefined ? {} : { scope: caller.scope }),
      ...(caller.credentialId === undefined
        ? {}
        : { credentialId: caller.credentialId }),
    },
    name,
    args,
    emailPush
  );

/** One push method call, in call order: resolve, run on the hub, record ids. */
const runPushCall = async (
  push: PushCall,
  using: readonly string[],
  [name, args, callId]: Invocation,
  resolveCall: ResolveCall,
  createdIds: Record<string, string>
): Promise<{
  response: JmapResponse["methodResponses"][number];
  createdIds: Record<string, string>;
}> => {
  if (!using.includes(CORE)) {
    return {
      createdIds,
      response: ["error", { type: "unknownMethod" }, callId],
    };
  }
  const resolved = resolveCall(args);
  if (resolved.isErr()) {
    return {
      createdIds,
      response: ["error", resolved.error, callId],
    };
  }
  const result = await push(
    name,
    withCreatedIds(resolved.value, createdIds),
    using.includes(EMAIL_PUSH)
  );
  return {
    createdIds:
      result.name === "PushSubscription/set"
        ? { ...createdIds, ...createdBy(result.args) }
        : createdIds,
    response: [result.name, result.args, callId],
  };
};

/**
 * How a refusing Account DO answers each call routed to it: only 410 (disabled) is per call. The
 * Account raises no Role refusal on `jmap` (it answers Role checks as method errors); any other
 * refusal throws through to its HTTP status, until a call of the Request has run (`afterRun`).
 */
const REFUSALS: Readonly<Record<number, string>> = {
  410: "accountNotFound",
};

/**
 * The method error for a refusal with another status once a call of the Request has run, so the
 * answers before it stay: the Account refused before any work (a move, a hold), and a full store
 * is `overQuota`, as the Account answers a method that fills it.
 */
const afterRun = (status: number): string =>
  status === 507 ? "overQuota" : "serverUnavailable";

/**
 * Why an Account did not answer a call: the method error, and, when the call failed after it may
 * have run, that a write's outcome is unknown. `thisCall`: the refusal is the call's own, and the
 * Account's later calls are still sent.
 */
interface Refusal {
  refused: string;
  writesUnknown?: true;
  thisCall?: true;
}

type AccountFailure = { problem: RequestProblem } | Refusal;

/**
 * A write whose call failed after it may have run (ADR 0042, docs/jmap-conformance.md C4): RFC 8620
 * has no error for an unknown outcome, and `serverFail` keeps the client from repeating it blindly.
 */
const OUTCOME_UNKNOWN = {
  description:
    "outcome unknown; resynchronise with /changes before repeating the call",
  type: "serverFail",
} as const;

/** The error a call the Account did not answer gets. */
const refusedCall = (
  [name, , callId]: Invocation,
  refusal: Refusal
): JmapResponse["methodResponses"][number] => [
  "error",
  refusal.writesUnknown && !isReadOnlyMethod(name)
    ? OUTCOME_UNKNOWN
    : { type: refusal.refused },
  callId,
];

const isProblem = (reply: unknown): reply is RequestProblem =>
  typeof reply === "object" &&
  reply !== null &&
  !("methodResponses" in reply) &&
  typeof (reply as { type?: unknown }).type === "string" &&
  typeof (reply as { status?: unknown }).status === "number";

/**
 * Only a request from the edge, which carries its entry colo, may be an Account's first use; a
 * Push hub's WebSocket request waits until one has placed it.
 */
const refusesFirstUse = (
  ctx: InternalContext,
  object: AccountObject | undefined
): boolean => object?.unplaced === true && ctx.entry === undefined;

/** The credential's kind and label, for the audit of a share change and the owner's notice. */
const credentialOf = (
  caller: VerifiedCaller
): NonNullable<InternalContext["credential"]> => {
  const fallback = caller.kind === "sessionToken" ? "Access login" : "";
  return { kind: caller.kind, label: caller.credentialLabel ?? fallback };
};

/** How the caller reaches the Account by shares: alone (`access`), beside a Grant, or not at all. */
const shareReach = (
  caller: VerifiedCaller,
  accountId: string
): Partial<InternalContext> => {
  const edge = caller.shares?.[accountId];
  if (edge === undefined) {
    return {};
  }
  return Object.hasOwn(caller.roles, accountId)
    ? { shareEdge: true }
    : { access: "shares", shareKinds: edge.kinds };
};

/** Who the caller is, as a sharee acts and a CalendarEventNotification names them. */
const callerIdentity = (caller: VerifiedCaller): Partial<InternalContext> => ({
  principalId: caller.principalId,
  ...(caller.personalAddresses === undefined
    ? {}
    : { callerAddresses: caller.personalAddresses }),
  callerName: {
    email: caller.primaryAddress,
    name: caller.displayName || caller.primaryAddress,
  },
});

/**
 * What a call to one Account says of Object shares (ADR 0031): whether the caller reaches it by
 * shares alone (`access`) or beside a Grant (`shareEdge`), their Principal and Addresses, and the
 * credential.
 */
const shareContext = (
  caller: VerifiedCaller,
  accountId: string
): Partial<InternalContext> => ({
  ...shareReach(caller, accountId),
  ...callerIdentity(caller),
  credential: credentialOf(caller),
});

/**
 * The context of a call to one Account: the caller's Role there and how to reach the others, and
 * what Object shares need (ADR 0031): whether they reach it by shares, their Principal, their own
 * Addresses and the credential, for the audit of a share change. A read-only app password's calls
 * are read only (ADR 0056), and a restricted one's carry its Permissions (ADR 0065); a route that
 * does not enforce them yet marks its own calls read only.
 */
export const accountContext = (
  ctx: InternalContext,
  caller: VerifiedCaller,
  accountId: string
): InternalContext => ({
  ...ctx,
  ownsAccount: caller.accounts[accountId]?.isPersonal === true,
  role: caller.roles[accountId] ?? null,
  roles: caller.roles,
  sharedAccount: caller.accounts[accountId]?.isShared === true,
  via: "jmap",
  ...(caller.scope?.readOnly === true ? { readOnly: true } : {}),
  ...(caller.scope?.allow ? { allow: caller.scope.allow } : {}),
  ...(caller.objects === undefined ? {} : { objects: caller.objects }),
  ...(caller.shares === undefined
    ? {}
    : { shareEdges: Object.keys(caller.shares) }),
  ...shareContext(caller, accountId),
});

/** An object value as a record; an empty one for anything else. */
const objectOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The Principal ids one property path of a create or patch names: `shareWith` keys, or its own. */
const keysOfPath = (path: string, value: unknown): string[] => {
  if (path === "shareWith") {
    return Object.keys(objectOf(value));
  }
  return path.startsWith("shareWith/") ? [path.slice("shareWith/".length)] : [];
};

/** The collection types whose /set may write `shareWith` (ADR 0031). */
const SHARED_SETS: ReadonlySet<string> = new Set([
  "AddressBook/set",
  "Calendar/set",
  "Mailbox/set",
]);

/** The Principal ids a Request's `SHARED_SETS` calls write `shareWith` for. */
const shareWithKeys = (input: JmapRequest): Set<string> =>
  new Set(
    input.methodCalls
      .filter(([name]) => SHARED_SETS.has(name))
      .flatMap(([, args]) => [
        ...Object.values(objectOf(args.create)),
        ...Object.values(objectOf(args.update)),
      ])
      .flatMap((object) => Object.entries(objectOf(object)))
      .flatMap(([path, value]) => keysOfPath(path, value))
  );

/**
 * The Principals a Request's `shareWith` writes name that the caller may see, with their User ids
 * (`InternalContext.shareTargets`): the Account cannot tell a Principal from an invented id
 * (ADR 0031). Read only for a Request that writes `shareWith`.
 */
const shareTargetsFor = async (
  input: JmapRequest,
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller
): Promise<InternalContext> => {
  const keys = shareWithKeys(input);
  if (keys.size === 0) {
    return ctx;
  }
  const users = await directory(env).shareTargets(ctx, caller.userId, [
    ...keys,
  ]);
  return {
    ...ctx,
    shareTargets: Object.fromEntries(
      Object.entries(users).map(([id, userId]) => [id, { userId }])
    ),
  };
};

/**
 * The refusal for a call to an Account that failed without a status (a deadline, a lost connection,
 * a fault of the object), logged: a read changed nothing; a write may have run (ADR 0042).
 */
const unanswered = (
  error: unknown,
  ctx: InternalContext,
  accountId: string,
  body: JmapRequest
): Refusal => {
  const write = !readOnlyRequest(body);
  console.error(
    JSON.stringify({
      accountId,
      ...faultOf(error),
      outcome: "accountCallFailed",
      requestId: ctx.requestId,
      rpcAttempts: rpcFault(error)?.attempts ?? null,
      write,
    })
  );
  return write
    ? { refused: "serverUnavailable", writesUnknown: true }
    : { refused: "serverUnavailable" };
};

/** An Account's answer to one call of an edge Request (`AccountRpc.jmap`, `edgeCall`). */
type CallReply = JmapResponse & { marks?: CallMarks };

/**
 * Runs one call of a Request on its Account DO, within `responseBudget` bytes of responses. A
 * request-level problem from the DO, a 410 refusal and a call that failed without a status
 * (`unanswered`) come back as errors; any other refusal throws, unless a call of the Request has
 * `ran` already (`afterRun`).
 */
const callAccount = async (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  accountId: string,
  body: JmapRequest,
  { ran, responseBudget }: { ran: boolean; responseBudget: number }
): Promise<Result<CallReply, AccountFailure>> => {
  const object = caller.objects?.[accountId];
  if (refusesFirstUse(ctx, object)) {
    return Result.err({ refused: "serverUnavailable" });
  }
  let reply: unknown;
  try {
    reply = await account(env, accountId, object).jmap(
      accountContext(ctx, caller, accountId),
      body,
      { edgeCall: true, responseBudget }
    );
  } catch (error) {
    const status = errorStatus(error);
    if (status === null) {
      return Result.err(unanswered(error, ctx, accountId, body));
    }
    const refused = REFUSALS[status];
    if (refused !== undefined) {
      return Result.err({ refused });
    }
    if (!ran) {
      throw error;
    }
    console.error(
      JSON.stringify({
        accountId,
        outcome: "accountCallRefused",
        requestId: ctx.requestId,
        status,
      })
    );
    return Result.err({ refused: afterRun(status), thisCall: true });
  }
  return isProblem(reply)
    ? Result.err({ problem: reply })
    : Result.ok(reply as CallReply);
};

/**
 * The state a /get answered after another operation wrote in the Account between the Request's
 * calls there: at most `ceiling`, the mark where the Request's view of the Account ended, so a
 * client that keeps it as its sync point still gets those writes from /changes (RFC 8620 §5.2).
 * States are `<epoch>.<changeId>` (ADR 0007); any change id up to the counter is a valid position
 * for every type, so an older one only has /changes answer again what the client already has.
 */
const capState = (
  [name, args, callId]: JmapResponse["methodResponses"][number],
  ceiling: ChangeMark
): JmapResponse["methodResponses"][number] => {
  const state = /^(?<epoch>\d+)\.(?<change>\d+)$/u.exec(
    name.endsWith("/get") && typeof args.state === "string" ? args.state : ""
  )?.groups;
  return state &&
    Number(state.epoch) === ceiling.epoch &&
    Number(state.change) > ceiling.counter
    ? [name, { ...args, state: `${ceiling.epoch}.${ceiling.counter}` }, callId]
    : [name, args, callId];
};

/** Whether anything wrote in the Account between two marks. */
const moved = (from: ChangeMark, to: ChangeMark): boolean =>
  from.epoch !== to.epoch || from.counter !== to.counter;

/** Whether a call may read or write creation ids: it may write, or names one (`#id`). */
const usesCreatedIds = (name: string, args: Invocation[1]): boolean =>
  !isReadOnlyMethod(name) || JSON.stringify(args).includes('"#');

/** `Core/echo` answered at the edge, after resolving its references against earlier responses. */
const echoResponse = (
  usesCore: boolean,
  args: Invocation[1],
  callId: string,
  resolveCall: ResolveCall
): JmapResponse["methodResponses"][number] => {
  if (!usesCore) {
    return ["error", { type: "unknownMethod" }, callId];
  }
  const resolved = resolveCall(args);
  return resolved.isErr()
    ? ["error", resolved.error, callId]
    : ["Core/echo", resolved.value, callId];
};

const GET_AVAILABILITY = "Principal/getAvailability";

/** The methods the edge answers itself: Core/echo, Principal's and Grant's. */
export const EDGE_METHODS: ReadonlySet<string> = new Set([
  "Core/echo",
  ...Object.keys(PRINCIPAL_METHODS),
  GET_AVAILABILITY,
  ...GRANT_METHOD_NAMES,
]);

/**
 * What a restricted app password needs for every JMAP method (ADR 0065): the Account's registry,
 * Principal's, which the edge answers, and the Push hub's. The edge refuses a call by it
 * (`restrictedDenial`), and the Account again by its registry's.
 */
export const METHOD_NEEDS: ReadonlyMap<string, MethodNeeds> = new Map([
  ...[...METHODS].map(([name, { needs }]) => [name, needs] as const),
  ["Principal/get", READ_NEEDS],
  ["Principal/changes", READ_NEEDS],
  ["Principal/query", READ_NEEDS],
  ["Principal/queryChanges", READ_NEEDS],
  ["Principal/set", { all: ["manage"] }],
  [GET_AVAILABILITY, READ_NEEDS],
  ["Grant/get", READ_NEEDS],
  ["Grant/changes", READ_NEEDS],
  [GRANT_SET, { all: ["manage"] }],
  ...Object.entries(PUSH_NEEDS),
]);

/**
 * Whether `using` admits an edge method: Grant's need `urn:cubby:ext:grants`, Principal's
 * `principals`, and getAvailability also its own capability or Calendars' (docs/jmap-conformance.md
 * FB5).
 */
const admits = (name: string, using: readonly string[]): boolean =>
  name.startsWith("Grant/")
    ? using.includes(GRANTS)
    : using.includes(PRINCIPALS) &&
      (name !== GET_AVAILABILITY ||
        using.includes(PRINCIPALS_AVAILABILITY) ||
        using.includes(CALENDARS));

/** A call of `EDGE_METHODS`, answered here after resolving its references. */
const edgeResponse = async (
  request: {
    env: Env;
    ctx: InternalContext;
    caller: VerifiedCaller;
    using: readonly string[];
  },
  [name, args, callId]: Invocation,
  resolveCall: ResolveCall
): Promise<JmapResponse["methodResponses"][number]> => {
  if (name === "Core/echo") {
    return echoResponse(
      request.using.includes(CORE),
      args,
      callId,
      resolveCall
    );
  }
  if (!admits(name, request.using)) {
    return ["error", { type: "unknownMethod" }, callId];
  }
  const resolved = resolveCall(args);
  if (resolved.isErr()) {
    return ["error", resolved.error, callId];
  }
  const { env, ctx, caller } = request;
  let answered: [string, Record<string, unknown>];
  if (name === GET_AVAILABILITY) {
    answered = await availabilityCall(env, ctx, caller, resolved.value);
  } else if (name.startsWith("Grant/")) {
    answered = await grantCall(env, ctx, caller, name, resolved.value);
  } else {
    answered = await principalCall(env, ctx, caller, name, resolved.value);
  }
  const [answer, result] = answered;
  return [answer, result, callId];
};

/** Whether the caller's Grant on the Account lets them write it: member or admin. */
const writes = (caller: VerifiedCaller, accountId: string): boolean => {
  const role = Object.hasOwn(caller.roles, accountId)
    ? caller.roles[accountId]
    : undefined;
  return role === "member" || role === "admin";
};

/**
 * Whether the call writes where the caller may not: anything but a read by a read-only app password
 * (ADR 0056), which writes nothing, not even what a reader may (its own `$seen` and `isSubscribed`,
 * a Calendar's own values, a notification's dismissal); and a copy by a reader or a sharee (no
 * upload by a sharee, S12).
 */
const writeRefused = (
  name: string,
  caller: VerifiedCaller,
  accountId: string
): boolean =>
  (caller.scope?.readOnly === true && !isReadOnlyMethod(name)) ||
  (name.endsWith("/copy") && !writes(caller, accountId));

/**
 * A restricted app password's refusal of a call by its method's needs (`METHOD_NEEDS`, ADR 0065),
 * or null: `accountReadOnly` when its Permissions allow no write, else `forbidden` naming what it
 * lacks. The methods the edge and the Push hub answer are held to it too (F4).
 */
const restrictedDenial = (
  name: string,
  caller: VerifiedCaller
): CallError | null => {
  const allow = caller.scope?.allow;
  return allow ? restrictedRefusal(allow, name, METHOD_NEEDS.get(name)) : null;
};

/** The edge-side authorization of one resolved call; null when it may be forwarded. */
const denial = (
  name: string,
  args: Invocation[1],
  caller: VerifiedCaller
): CallError | null => {
  const id = args.accountId;
  if (typeof id !== "string") {
    return { type: "invalidArguments" };
  }
  if (!reaches(caller, id)) {
    return { type: "accountNotFound" };
  }
  const from = args.fromAccountId;
  if (
    typeof from === "string" &&
    from !== id &&
    !Object.hasOwn(caller.roles, from)
  ) {
    // Any Grant includes reader; without one the source Account does not exist for the caller.
    return { type: "fromAccountNotFound" };
  }
  return (
    restrictedDenial(name, caller) ??
    (writeRefused(name, caller, id) ? { type: "accountReadOnly" } : null)
  );
};

/**
 * Executes a Request in call order. Result references are resolved here against every earlier
 * response, then each call is authorized and routed on its resolved `accountId`. Each call on an
 * Account is a request of its own into its DO (ADR 0049), so its CPU and its search, destroy and
 * parse budgets are its own; an implicit call it makes (EmailSubmission/set's Email/set, a copy's
 * destroy of the originals) runs in the same request. Every call takes the creation ids made so
 * far and brings back the ones it adds.
 * Responses count against the request's response budget, in UTF-8 bytes, as they arrive: a call
 * whose resolved references would pass it, or any call once it is spent, answers requestTooLarge,
 * and so does a read-only call answered here whose own response would pass it. A call goes to its
 * Account only while the budget is unspent, with what remains of it, so the Response holds at most
 * the budget plus the results of writes, which are never dropped and are bounded by
 * maxObjectsInSet. The echoed `createdIds` are not counted: they are the Request's own map, already
 * held and bounded by maxSizeRequest, plus one id per created object, whose counted `created` entry
 * is larger.
 * An Account that refused a call or did not answer it is not called again in the Request: each of
 * its later calls answers that refusal at once, `serverUnavailable` after no answer. A refusal with
 * another status is the Request's HTTP status only while no call has run on an Account or the hub;
 * after one has, it is answered as a call that got no answer, so the answers before it are kept.
 */
const dispatchCalls = async (
  input: JmapRequest,
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  push: PushCall
): Promise<Result<JmapResponse, RequestProblem>> => {
  const responses: JmapResponse["methodResponses"] = [];
  const size = jsonSizer();
  let used = RESPONSES_START;
  const record = (...added: JmapResponse["methodResponses"]) => {
    for (const response of added) {
      used += tupleSize(size, ...response);
      responses.push(response);
    }
  };
  /** Records a response made here, replacing a read-only one that would pass the budget. */
  const recordOwn = (response: JmapResponse["methodResponses"][number]) => {
    const [name, , callId] = response;
    record(
      name !== "error" &&
        isReadOnly(name) &&
        used + tupleSize(size, ...response) > RESPONSE_BUDGET
        ? ["error", overBudget(), callId]
        : response
    );
  };
  /** The serialized size of the references resolved here, by occurrence. */
  const referenced = (args: Invocation[1], resolved: Invocation[1]): number =>
    Object.keys(args)
      .filter((key) => key.startsWith("#"))
      .reduce((sum, key) => sum + size(resolved[key.slice(1)]), 0);
  const resolveCall = (
    args: Invocation[1]
  ): Result<Invocation[1], CallError> => {
    if (used > RESPONSE_BUDGET) {
      return Result.err(overBudget());
    }
    const resolved = resolveReferences(
      args,
      responses.map(([name, prior, callId]) => ({ args: prior, callId, name }))
    );
    if (resolved.isErr()) {
      return Result.err({ type: resolved.error.type });
    }
    return used + referenced(args, resolved.value) > RESPONSE_BUDGET
      ? Result.err(overBudget())
      : resolved;
  };
  let createdIds: Record<string, string> = { ...input.createdIds };
  const refused = new Map<string, Refusal>();
  // Per Account: the mark its last call ended at, and once another operation wrote there between
  // two of the Request's calls, the mark before it, above which no later /get state is answered.
  const views = new Map<string, { last: ChangeMark; ceiling?: ChangeMark }>();
  // Set once a call has run on an Account or the hub, whose answer a later refusal must not lose.
  let ran = false;
  /** Records an Account's answer, each /get state at most where the Request's view of it ended. */
  const recordReply = (accountId: string, reply: CallReply) => {
    const { marks } = reply;
    let ceiling: ChangeMark | undefined;
    if (marks) {
      const view = views.get(accountId);
      ceiling =
        view?.ceiling ??
        (view && moved(view.last, marks.start) ? view.last : undefined);
      views.set(accountId, {
        last: marks.end,
        ...(ceiling ? { ceiling } : {}),
      });
    }
    record(
      ...(ceiling
        ? reply.methodResponses.map((response) => capState(response, ceiling))
        : reply.methodResponses)
    );
    // The Account answers only the creation ids the call added.
    Object.assign(createdIds, reply.createdIds);
  };
  /** Runs one resolved call on its Account; the request-level problem it raised, if any. */
  const callOn = async (
    accountId: string,
    call: Invocation
  ): Promise<RequestProblem | null> => {
    const known = refused.get(accountId);
    if (known) {
      record(refusedCall(call, known));
      return null;
    }
    const [name, args, callId] = call;
    // Only a call that may use the creation ids gets them: the map grows with the Request.
    const body = {
      ...(usesCreatedIds(name, args) ? { createdIds } : {}),
      methodCalls: [call],
      using: input.using,
    };
    const earlier = ran;
    // The call gets only what the responses so far left of the budget, so the Response stays
    // within the budget plus the results of writes.
    const result = await callAccount(env, ctx, caller, accountId, body, {
      ran: earlier,
      responseBudget: RESPONSE_BUDGET - used + RESPONSES_START,
    });
    ran = true;
    if (result.isOk()) {
      recordReply(accountId, result.value);
      return null;
    }
    if ("problem" in result.error) {
      if (!earlier) {
        return result.error.problem;
      }
      // Raised before the call ran, so the answers before it stay.
      record([
        "error",
        { description: result.error.problem.detail, type: "serverFail" },
        callId,
      ]);
      return null;
    }
    record(refusedCall(call, result.error));
    if (!result.error.thisCall) {
      // A later call is never sent, so none of its writes ran.
      refused.set(accountId, { refused: result.error.refused });
    }
    return null;
  };
  /**
   * Answers a call the edge or the Push hub owns, a restricted app password held to its Permissions
   * first (F4); false when the call is an Account's.
   */
  const answerOwn = async (call: Invocation): Promise<boolean> => {
    const [name, , callId] = call;
    const edge = EDGE_METHODS.has(name);
    if (!(edge || Object.hasOwn(PUSH_METHODS, name))) {
      return false;
    }
    const restricted = restrictedDenial(name, caller);
    if (restricted) {
      record(["error", restricted, callId]);
      return true;
    }
    if (edge) {
      recordOwn(
        await edgeResponse(
          { caller, ctx, env, using: input.using },
          call,
          resolveCall
        )
      );
      return true;
    }
    const { createdIds: next, response } = await runPushCall(
      push,
      input.using,
      call,
      resolveCall,
      createdIds
    );
    ran = true;
    recordOwn(response);
    createdIds = next;
    return true;
  };
  for (const [name, args, callId] of input.methodCalls) {
    if (await answerOwn([name, args, callId])) {
      continue;
    }
    if (
      !methodCapabilities(name).some((capability) =>
        input.using.includes(capability)
      )
    ) {
      record(["error", { type: "unknownMethod" }, callId]);
      continue;
    }
    const resolved = resolveCall(args);
    if (resolved.isErr()) {
      record(["error", resolved.error, callId]);
      continue;
    }
    const denied = denial(name, resolved.value, caller);
    if (denied) {
      record(["error", denied, callId]);
      continue;
    }
    const failed = await callOn(resolved.value.accountId as string, [
      name,
      resolved.value,
      callId,
    ]);
    if (failed) {
      return Result.err(failed);
    }
  }
  return Result.ok({
    methodResponses: responses,
    sessionState: caller.sessionState,
    ...(input.createdIds
      ? {
          createdIds,
        }
      : {}),
  });
};

/**
 * Whether a Content-Type names `application/json`, with any parameters such as charset. RFC 8620
 * §3.6.1 answers any other type, or none, with the request-level `notJSON` problem; the admin and
 * account APIs apply the same test to their JSON bodies.
 */
export const isJsonContentType = (header: string | null): boolean =>
  header?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";

/**
 * The most JSON values (object members and array elements, counted by their separating commas,
 * plus objects and arrays) one Request may hold. `JSON.parse` allocates per value, far more than the
 * value's bytes: a 10 MB body of small objects with distinct member names costs over 400 MB of
 * heap; at this bound the worst shape measured costs 30 MB, plus its strings. Large real Requests
 * stay well below it: 16 Email/set calls of 500 keyword and Mailbox updates hold about 32,000, and
 * one Email/set creating 500 Emails with full bodyStructure about 24,500.
 */
export const MAX_JSON_VALUES = 100_000;

/** The deepest a Request may nest objects and arrays. */
export const MAX_JSON_DEPTH = 128;

/** A body too large in shape to parse: the RFC 8620 §3.6.1 limit problem, as for too many bytes. */
const tooLargeShape = (detail: string): RequestProblem => ({
  ...problem.limit("maxSizeRequest", detail),
  status: 413,
});

// The scan reads UTF-16 code units: it looks only for ASCII punctuation, which never occurs inside
// a surrogate pair, and `charCodeAt` is several times faster here than `codePointAt`.
/* oxlint-disable unicorn/prefer-code-point */

/** The index of the quote that closes the string opening at `start`, or -1. */
const stringEnd = (body: string, start: number): number => {
  let end = body.indexOf('"', start + 1);
  while (end !== -1) {
    let slashes = 0;
    while (body.charCodeAt(end - 1 - slashes) === 0x5c) {
      slashes += 1;
    }
    if (slashes % 2 === 0) {
      return end;
    }
    end = body.indexOf('"', end + 1);
  }
  return -1;
};

/** The index of the quote closing the string opening at `start`; the text's length if it is unterminated. */
const skipString = (body: string, start: number): number => {
  const end = stringEnd(body, start);
  return end === -1 ? body.length : end;
};

/** What each ASCII character outside strings adds to the count of values: `,`, `[` and `{`. */
const VALUE_STEP = new Int8Array(0x80);
/** What each ASCII character outside strings adds to the nesting depth. */
const DEPTH_STEP = new Int8Array(0x80);
for (const [unit, value, depth] of [
  [0x2c, 1, 0],
  [0x5b, 1, 1],
  [0x5d, 0, -1],
  [0x7b, 1, 1],
  [0x7d, 0, -1],
] as const) {
  VALUE_STEP[unit] = value;
  DEPTH_STEP[unit] = depth;
}

/** The problem for a body past one of the shape bounds. */
const shapeProblem = (depth: number): RequestProblem =>
  tooLargeShape(
    depth > MAX_JSON_DEPTH
      ? `the request nests deeper than ${MAX_JSON_DEPTH}`
      : `the request holds more than ${MAX_JSON_VALUES} JSON values; split it`
  );

/** The characters the shape scan acts on; the engine skips everything between them natively. */
const SHAPE_TOKEN = /["[\]{},]/gu;

/**
 * Counts the values and nesting of a JSON text without parsing it, skipping string contents, and
 * refuses one past `MAX_JSON_VALUES` or `MAX_JSON_DEPTH`. Malformed text is left to `JSON.parse`.
 */
const checkShape = (body: string): Result<void, RequestProblem> => {
  let values = 0;
  let depth = 0;
  SHAPE_TOKEN.lastIndex = 0;
  for (
    let token = SHAPE_TOKEN.exec(body);
    token !== null;
    token = SHAPE_TOKEN.exec(body)
  ) {
    const unit = body.charCodeAt(token.index);
    if (unit === 0x22) {
      SHAPE_TOKEN.lastIndex = skipString(body, token.index) + 1;
      continue;
    }
    values += VALUE_STEP[unit] ?? 0;
    depth += DEPTH_STEP[unit] ?? 0;
    if (values > MAX_JSON_VALUES || depth > MAX_JSON_DEPTH) {
      return Result.err(shapeProblem(depth));
    }
  }
  return Result.ok();
};
/* oxlint-enable unicorn/prefer-code-point */

/**
 * Parses a frame or body as JSON, once its shape is within bounds: the request-level `limit`
 * problem past them, `notJSON` when it does not parse.
 */
export const parseJson = (body: string): Result<unknown, RequestProblem> => {
  const shape = checkShape(body);
  if (shape.isErr()) {
    return shape;
  }
  try {
    return Result.ok(JSON.parse(body) as unknown);
  } catch {
    return Result.err(problem.notJSON("the request body is not valid JSON"));
  }
};

/**
 * Applies the checks every transport makes to a parsed Request object before any call runs: a
 * Request, a known `using` capability and at most `maxCallsInRequest` calls (RFC 8620 §3.6.1).
 */
export const checkRequestValue = (
  json: unknown
): Result<JmapRequest, RequestProblem> => {
  const parsed = requestFrom(json);
  if (parsed.isErr()) {
    return parsed;
  }
  const unknown = parsed.value.using.filter(
    (capability) => !capabilityNames.has(capability)
  );
  if (unknown.length > 0) {
    return Result.err(
      problem.unknownCapability(`unknown capabilities: ${unknown.join(", ")}`)
    );
  }
  if (parsed.value.methodCalls.length > DEFAULT_LIMITS.maxCallsInRequest) {
    return Result.err(
      problem.limit(
        "maxCallsInRequest",
        `at most ${DEFAULT_LIMITS.maxCallsInRequest} method calls per request`
      )
    );
  }
  return parsed;
};

/** Parses a Request body and applies `checkRequestValue`. */
const checkRequest = (body: string): Result<JmapRequest, RequestProblem> => {
  const json = parseJson(body);
  return json.isErr() ? json : checkRequestValue(json.value);
};

/**
 * Runs a checked Request for a verified caller. Both transports call this one dispatcher, HTTP
 * from `forwardJmap` and RFC 8887 WebSocket from the Push hub, so every call, push methods
 * included, answers within the same request-wide response budget. `push` runs the User-scoped
 * push methods; HTTP calls the caller's hub, and the hub, already holding the socket, runs them
 * itself.
 */
export const runJmap = async (
  input: JmapRequest,
  env: Env,
  base: InternalContext,
  caller: VerifiedCaller,
  push: PushCall
): Promise<Result<JmapResponse, RequestProblem>> => {
  const ctx = await shareTargetsFor(input, env, base, caller);
  return dispatchCalls(input, env, ctx, caller, push);
};

/** The Accounts a Request's calls name outright; one named by a result reference is not seen. */
const namedAccounts = (input: JmapRequest): string[] =>
  input.methodCalls.flatMap(([, args]) =>
    [args.accountId, args.fromAccountId].filter(
      (id): id is string => typeof id === "string"
    )
  );

export const forwardJmap = async (
  request: Request,
  env: Env,
  ctx: InternalContext,
  cached: VerifiedCaller,
  secret: string
): Promise<Response> => {
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return problemResponse({
      detail: "the request content type is not application/json",
      status: 400,
      type: "urn:ietf:params:jmap:error:notJSON",
    });
  }
  const body = await readBody(request);
  if (body.isErr()) {
    return body.error;
  }
  const parsed = checkRequest(body.value);
  if (parsed.isErr()) {
    return problemResponse(parsed.error);
  }
  // An Account shared or granted since the caller was cached is found here, not after 60 s.
  const caller = await callerReaching(
    env,
    ctx,
    secret,
    cached,
    namedAccounts(parsed.value)
  );
  const result = await runJmap(
    parsed.value,
    env,
    ctx,
    caller,
    (name, args, emailPush) =>
      pushMethod(env, ctx, caller, name, args, emailPush)
  );
  return result.isOk()
    ? Response.json(result.value)
    : problemResponse(result.error);
};

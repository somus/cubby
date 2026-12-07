// Runs a JMAP Request: checks capabilities and limits, then each method call in order,
// resolving result references against earlier responses (RFC 8620 §3.3 to §3.7).
import { Result } from "@cubby/result";
import { destroyBudget, searchBudget } from "@cubby/store";

import { withCardMedia } from "../contacts/card-media";
import {
  isReadOnly,
  jsonSizer,
  overBudget,
  RESPONSE_BUDGET,
  RESPONSES_START,
  tupleSize,
} from "./budget";
import { jmapError, problem } from "./errors";
import type { JmapError, RequestProblem } from "./errors";
import { parseAllowance } from "./parse-allowance";
import type { ParseAllowance } from "./parse-allowance";
import { restrictedRefusal } from "./permissions";
import { resolveReferences } from "./refs";
import type { PriorResponse } from "./refs";
import { parseRequest } from "./request";
import type { JmapRequest, JmapResponse } from "./request";
import type {
  AccountBinding,
  Args,
  Limits,
  MethodDefinition,
  MethodContext,
  MethodResult,
  RemoteAccount,
} from "./types";

export interface ServerConfig {
  methods: ReadonlyMap<string, MethodDefinition>;
  /** Capabilities the server implements; any other `using` entry is `unknownCapability`. */
  capabilities: ReadonlySet<string>;
  limits: Limits;
  now: () => number;
  /**
   * Called with any platform fault a method threw. The call answers the method error it returns
   * (`overQuota` for a full store, say), else `serverFail`.
   */
  onFault?: (error: unknown, method: string) => JmapError | undefined;
  /**
   * Called as a method call starts to run, with the method's name; the function it returns is
   * called once the call has its result. Calls that do not run (an unknown method, a refused
   * reference) are not observed. The host measures each call's work with it. A throw from either
   * function is ignored: observing a call never changes its answer.
   */
  onMethod?: (method: string) => () => void;
  /**
   * What remains of the Request's response budget, when this run answers part of a larger Request
   * (an edge call into one Account): `RESPONSE_BUDGET` less the bytes earlier responses spent, plus
   * `RESPONSES_START`. Defaults to `RESPONSE_BUDGET`.
   */
  responseBudget?: number;
  /**
   * What the run may parse (`parseAllowance`) when the host parsed for it already, as the
   * Account's Email/import preparation does; else the run has its own.
   */
  parseAllowance?: ParseAllowance;
}

export interface RequestScope {
  sessionState: string;
  /** The Accounts this caller may reach, by id; null for an unknown or forbidden id. */
  account: (accountId: string) => AccountBinding | null;
  /** Source Accounts served elsewhere, for Email/copy and Blob/copy (see `RemoteAccount`). */
  remoteAccount?: (accountId: string) => RemoteAccount | null;
}

const errorResponse = (error: JmapError): Args => ({ ...error });

const unobserved = (): void => {
  // The host's observer failed to start; there is nothing to end.
};

/** Calls the host's `onMethod`, ignoring a throw from it or from the function it returns. */
const observe = (config: ServerConfig, method: string): (() => void) => {
  let finished: () => void = unobserved;
  try {
    finished = config.onMethod?.(method) ?? unobserved;
  } catch {
    // An observer's fault is the host's to log; the call runs as if unobserved.
  }
  return () => {
    try {
      finished();
    } catch {
      // As above: the call's answer stands.
    }
  };
};

/** The entries one call adds to `methodResponses`: its own response, then any it emitted. */
const responsesOf = (
  result: MethodResult,
  name: string,
  callId: string,
  emitted: readonly [string, Args][]
): PriorResponse[] =>
  result.isErr()
    ? [{ args: errorResponse(result.error), callId, name: "error" }]
    : [
        { args: result.value, callId, name },
        ...emitted.map(([extraName, extraArgs]) => ({
          args: extraArgs,
          callId,
          name: extraName,
        })),
      ];

/** The bytes the entries add to the Response. */
const measure = (
  size: (value: unknown) => number,
  list: readonly PriorResponse[]
): number =>
  list.reduce((sum, r) => sum + tupleSize(size, r.name, r.args, r.callId), 0);

const run = (
  name: string,
  definition: MethodDefinition,
  args: Args,
  scope: RequestScope,
  config: ServerConfig,
  createdIds: Map<string, string>,
  emitted: [string, Args][],
  using: ReadonlySet<string>,
  budgets: Pick<
    Required<MethodContext>,
    "destroyBudget" | "parseAllowance" | "responseBudget" | "searchBudget"
  >
): MethodResult | Promise<MethodResult> => {
  if (definition.kind === "plain") {
    return definition.handler(args);
  }
  const { accountId } = args;
  if (typeof accountId !== "string") {
    return Result.err(jmapError("invalidArguments", "accountId is required"));
  }
  const binding = scope.account(accountId);
  if (!binding) {
    return Result.err(jmapError("accountNotFound"));
  }
  if (
    binding.capabilities &&
    !binding.capabilities.has(definition.capability)
  ) {
    return Result.err(jmapError("accountNotSupportedByMethod"));
  }
  // A restricted app password's call is refused here too, not only at the edge (ADR 0065).
  const refused =
    binding.allow === undefined
      ? null
      : restrictedRefusal(binding.allow, name, definition.needs);
  if (refused !== null) {
    return Result.err(refused);
  }
  return definition.handler(args, {
    ...binding,
    // A card's photos are blobs of its Account too (`k` blobIds, RFC 9610 §3).
    ...(binding.blobs
      ? { blobs: withCardMedia(binding.blobs, binding.store) }
      : {}),
    account: scope.account,
    createdIds,
    emit: (emittedName, extra) => emitted.push([emittedName, extra]),
    limits: config.limits,
    now: config.now,
    ...budgets,
    ...(scope.remoteAccount ? { remoteAccount: scope.remoteAccount } : {}),
    using,
  });
};

/** The method error a platform fault answers: the host's own, else `serverFail`. */
const faultError = (
  config: ServerConfig,
  error: unknown,
  method: string
): JmapError =>
  config.onFault?.(error, method) ?? jmapError("serverFail", "internal error");

/** The bytes this run's responses may add up to: what remains of the Request's budget. */
const budgetOf = (config: ServerConfig): number =>
  config.responseBudget ?? RESPONSE_BUDGET;

/** Whether the Request's `using` admits a method: its capability, or its second one. */
const admitted = (
  definition: MethodDefinition,
  using: ReadonlySet<string>
): boolean =>
  using.has(definition.capability) ||
  (definition.alsoUsing !== undefined && using.has(definition.alsoUsing));

/**
 * One run's budgets: one run is one request into the Account, whose CPU the searches, destroys and
 * parses of all its calls share. The edge sends each of a client's calls as a run of its own
 * (ADR 0049), so each has them to itself.
 */
const runBudgets = (
  config: ServerConfig
): Pick<
  Required<MethodContext>,
  "destroyBudget" | "parseAllowance" | "searchBudget"
> => ({
  destroyBudget: destroyBudget(),
  parseAllowance: config.parseAllowance ?? parseAllowance(),
  searchBudget: searchBudget(),
});

/** Runs an already-parsed Request. */
export const runRequest = async (
  request: JmapRequest,
  scope: RequestScope,
  config: ServerConfig
): Promise<Result<JmapResponse, RequestProblem>> => {
  const unknown = request.using.filter((c) => !config.capabilities.has(c));
  if (unknown.length > 0) {
    return Result.err(
      problem.unknownCapability(
        `unsupported capabilities: ${unknown.join(", ")}`
      )
    );
  }
  if (request.methodCalls.length > config.limits.maxCallsInRequest) {
    return Result.err(
      problem.limit(
        "maxCallsInRequest",
        `at most ${config.limits.maxCallsInRequest} method calls per request`
      )
    );
  }
  const using = new Set(request.using);
  const createdIds = new Map(Object.entries(request.createdIds ?? {}));
  const responses: PriorResponse[] = [];
  // Serialized UTF-8 size of the responses so far; a call whose references would carry the
  // Response past the budget, or any call once it is spent, answers requestTooLarge without
  // running, and a read-only result that would pass it is replaced by that error.
  const size = jsonSizer();
  const budget = budgetOf(config);
  let used = RESPONSES_START;
  const budgets = runBudgets(config);

  for (const [name, rawArgs, callId] of request.methodCalls) {
    const emitted: [string, Args][] = [];
    const definition = config.methods.get(name);
    let result: MethodResult;
    if (definition && admitted(definition, using)) {
      const resolved =
        used > budget
          ? Result.err(overBudget())
          : resolveReferences(rawArgs, responses);
      const referenced = resolved.isOk()
        ? Object.keys(rawArgs)
            .filter((key) => key.startsWith("#"))
            .reduce((sum, key) => sum + size(resolved.value[key.slice(1)]), 0)
        : 0;
      if (resolved.isErr()) {
        result = resolved;
      } else if (used + referenced > budget) {
        result = Result.err(overBudget());
      } else {
        const finished = observe(config, name);
        try {
          // Method calls run one after another: each may read the results of the ones before.
          // oxlint-disable-next-line no-await-in-loop
          result = await run(
            name,
            definition,
            resolved.value,
            scope,
            config,
            createdIds,
            emitted,
            using,
            {
              ...budgets,
              responseBudget: {
                // Reserve the tuple envelope, leaving only the result arguments to count.
                remaining:
                  budget -
                  used -
                  (tupleSize(size, name, null, callId) - size(null)),
                size,
              },
            }
          );
        } catch (error) {
          result = Result.err(faultError(config, error, name));
        } finally {
          finished();
        }
      }
    } else {
      result = Result.err(jmapError("unknownMethod", `unknown method ${name}`));
    }
    let added = responsesOf(result, name, callId, emitted);
    let addedSize = measure(size, added);
    // A read-only result that would carry the Response past the budget is dropped for the error.
    // A write's result always stays: it may already have committed, and maxObjectsInSet bounds it.
    if (result.isOk() && used + addedSize > budget && isReadOnly(name)) {
      added = responsesOf(Result.err(overBudget()), name, callId, []);
      addedSize = measure(size, added);
    }
    used += addedSize;
    responses.push(...added);
  }

  const response: JmapResponse = {
    methodResponses: responses.map((r) => [r.name, r.args, r.callId]),
    sessionState: scope.sessionState,
  };
  if (request.createdIds !== undefined) {
    response.createdIds = Object.fromEntries(createdIds);
  }
  return Result.ok(response);
};

/** Parses and runs a Request body. A request-level problem is an Err; method errors are in the Response. */
export const handleRequest = (
  body: string,
  scope: RequestScope,
  config: ServerConfig
): Promise<Result<JmapResponse, RequestProblem>> => {
  const parsed = parseRequest(body);
  if (parsed.isErr()) {
    return Promise.resolve(Result.err(parsed.error));
  }
  return runRequest(parsed.value, scope, config);
};

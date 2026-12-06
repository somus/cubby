/* oxlint-disable no-await-in-loop -- a retried request waits for the server's Retry-After before the next attempt */
// The JMAP client `account push-*` and `account export` share: one Account, the profile's app password as a Bearer token.
import { setTimeout as wait } from "node:timers/promises";

import { Result } from "@cubby/result";
import { z } from "zod";

import { DEFAULT_TIMEOUT_MS, readJson, transportProblem } from "./client";
import type { CliProblem, Profile } from "./client";

export const CORE = "urn:ietf:params:jmap:core";
/** Cubby's own capability, with its limits beyond the RFCs'. */
export const CUBBY_EXT = "urn:cubby:ext";
export const MAIL = "urn:ietf:params:jmap:mail";
export const SUBMISSION = "urn:ietf:params:jmap:submission";
const MAX_ATTEMPTS = 6;

export interface JmapRuntime {
  fetch?: typeof fetch;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  progress?: (line: string) => void;
  /** Told the `sessionState` of every API response, to notice the Session changed. */
  onSessionState?: (state: string) => void;
}

export type MethodResponse = [string, Record<string, unknown>, string];

/** The Session properties push and export read (RFC 8620 §2). */
const sessionSchema = z.object({
  accounts: z.record(
    z.string(),
    z.object({ isReadOnly: z.boolean().optional() })
  ),
  capabilities: z.object({
    [CORE]: z.object({
      maxObjectsInGet: z.number().int().positive().optional(),
      maxObjectsInSet: z.number().int().positive().optional(),
      maxSizeRequest: z.number().int().positive().optional(),
      maxSizeUpload: z.number().int().positive(),
    }),
    // The largest message Email/import takes (ADR 0047), when the server says.
    [CUBBY_EXT]: z
      .object({ maxSizeImport: z.number().int().positive().optional() })
      .optional(),
  }),
  downloadUrl: z.string(),
});
export type Session = z.infer<typeof sessionSchema>;
export type SessionAccount = Session["accounts"][string];

const mailboxSchema = z.object({
  id: z.string(),
  name: z.string(),
  parentId: z.string().nullable().optional(),
  role: z.string().nullable().optional(),
});
export type Mailbox = z.infer<typeof mailboxSchema>;

const retryDelay = (response: Response, attempt: number): number => {
  const header = Number(response.headers.get("Retry-After"));
  return Number.isFinite(header) && header > 0
    ? Math.min(header, 120) * 1000
    : Math.min(2 ** attempt, 60) * 1000;
};

export const httpProblem = (status: number, body: unknown): CliProblem => {
  const parsed = z
    .object({
      detail: z.string().optional(),
      message: z.string().optional(),
      type: z.string().optional(),
    })
    .safeParse(body);
  const type = parsed.success ? parsed.data.type : undefined;
  return {
    code: type ?? "httpError",
    message:
      (parsed.success ? (parsed.data.detail ?? parsed.data.message) : "") ||
      `HTTP ${status}`,
    status,
  };
};

/**
 * The problem a failed call to `method` carries: its JMAP error type and description, or, when the
 * server sent no description, a sentence naming the method.
 */
export const methodError = (
  response: MethodResponse | undefined,
  method: string
): CliProblem => {
  const args = response?.[1] ?? {};
  let fallback = `The server sent no response to ${method}`;
  if (response?.[0] === "error") {
    fallback = `${method} was refused, and the server gave no description`;
  } else if (response) {
    fallback = `The server's answer to ${method} lacks what Cubby reads`;
  }
  return {
    code: typeof args.type === "string" ? args.type : "invalidResponse",
    message: typeof args.description === "string" ? args.description : fallback,
    status: 502,
  };
};

/** The arguments of the response to the `method` call `callId`, or the method error it carries as a problem. */
export const responseTo = (
  responses: MethodResponse[],
  callId: string,
  method: string
): Result<Record<string, unknown>, CliProblem> => {
  const response = responses.find((entry) => entry[2] === callId);
  return response && response[0] !== "error"
    ? Result.ok(response[1])
    : Result.err(methodError(response, method));
};

/** The `list` of the response to `callId`, each entry read with `item`; an entry it refuses is left out. */
export const listOf = <T>(
  responses: MethodResponse[],
  callId: string,
  method: string,
  item: z.ZodType<T>
): Result<T[], CliProblem> =>
  responseTo(responses, callId, method).map((value) =>
    (Array.isArray(value.list) ? value.list : []).flatMap((entry) => {
      const parsed = item.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    })
  );

const setResponseSchema = z.object({
  created: z
    .record(
      z.string(),
      z.object({ id: z.string(), undoStatus: z.string().optional() })
    )
    .nullish(),
  notCreated: z
    .record(
      z.string(),
      z.object({ description: z.string().optional(), type: z.string() })
    )
    .nullish(),
});

/** What the `method` /set answering `callId` created as `creationId`, or its SetError as a problem. */
export const createdBy = (
  responses: MethodResponse[],
  callId: string,
  method: string,
  creationId: string
): Result<{ id: string; undoStatus?: string | undefined }, CliProblem> =>
  responseTo(responses, callId, method).andThen((value) => {
    const parsed = setResponseSchema.safeParse(value);
    const created = parsed.data?.created?.[creationId];
    const refusal = parsed.data?.notCreated?.[creationId];
    return created
      ? Result.ok(created)
      : Result.err({
          code: refusal?.type ?? "invalidResponse",
          message:
            refusal?.description ??
            (refusal
              ? `${method} refused the create, and the server gave no description`
              : `${method} created nothing`),
          status: 400,
        });
  });

export interface RequestInit {
  method: string;
  body: Uint8Array | string | undefined;
  type: string;
  accept: string;
}

const RETRIED = new Set([429, 503]);
const JSON_TYPE = "application/json";

/** A JMAP client authenticated with the profile's app password as a Bearer token. */
export const jmapClient = (profile: Profile, runtime: JmapRuntime) => {
  const fetcher = runtime.fetch ?? fetch;
  const timeoutMs = runtime.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sleep = runtime.sleep ?? wait;

  /**
   * Sends one request, backing off on 429 and 503, and hands back the response unread. `signal`
   * makes each attempt's abort signal; by default the whole exchange must end within the timeout.
   */
  const fetchRetrying = async (
    url: URL,
    init: RequestInit,
    signal: () => AbortSignal = () => AbortSignal.timeout(timeoutMs)
  ): Promise<Result<Response, CliProblem>> => {
    const headers = {
      Accept: init.accept,
      Authorization: `Bearer ${profile.token}`,
      "Content-Type": init.type,
    };
    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = await fetcher(url, {
          body: init.body,
          headers,
          method: init.method,
          redirect: "error",
          signal: signal(),
        });
      } catch (error) {
        return Result.err(transportProblem(error, timeoutMs));
      }
      if (RETRIED.has(response.status) && attempt < MAX_ATTEMPTS) {
        await response.body?.cancel();
        const delay = retryDelay(response, attempt - 1);
        runtime.progress?.(
          `Server answered ${response.status}; retrying in ${delay / 1000} s`
        );
        await sleep(delay);
        continue;
      }
      return Result.ok(response);
    }
  };

  /** Sends one request and reads its JSON body, all within `limitMs` (by default the timeout). */
  const send = async (
    route: string,
    init: RequestInit,
    limitMs = timeoutMs
  ): Promise<Result<{ response: Response; body: unknown }, CliProblem>> => {
    const sent = await fetchRetrying(new URL(route, profile.url), init, () =>
      AbortSignal.timeout(limitMs)
    );
    if (sent.isErr()) {
      return sent;
    }
    let body: Result<unknown, CliProblem>;
    try {
      body = await readJson(sent.value);
    } catch (error) {
      return Result.err(transportProblem(error, limitMs));
    }
    return body.map((value) => ({ body: value, response: sent.value }));
  };

  /** One `/jmap/api` request using core and mail, within `limitMs`; its method responses. */
  const api = async (
    calls: MethodResponse[],
    limitMs = timeoutMs,
    using: readonly string[] = [CORE, MAIL]
  ): Promise<Result<MethodResponse[], CliProblem>> => {
    const sent = await send(
      "/jmap/api",
      {
        accept: JSON_TYPE,
        body: JSON.stringify({ methodCalls: calls, using }),
        method: "POST",
        type: JSON_TYPE,
      },
      limitMs
    );
    if (sent.isErr()) {
      return sent;
    }
    if (!sent.value.response.ok) {
      return Result.err(
        httpProblem(sent.value.response.status, sent.value.body)
      );
    }
    const parsed = z
      .object({
        methodResponses: z.array(
          z.tuple([z.string(), z.record(z.string(), z.unknown()), z.string()])
        ),
        sessionState: z.string().optional(),
      })
      .safeParse(sent.value.body);
    if (parsed.success && parsed.data.sessionState !== undefined) {
      runtime.onSessionState?.(parsed.data.sessionState);
    }
    return parsed.success
      ? Result.ok(parsed.data.methodResponses)
      : Result.err({
          code: "invalidResponse",
          message: "JMAP response lacks methodResponses",
          status: 502,
        });
  };

  /** The Session document as the server sent it, or its refusal as a problem. */
  const sessionDocument = async (): Promise<Result<unknown, CliProblem>> => {
    const sent = await send("/.well-known/jmap", {
      accept: JSON_TYPE,
      body: undefined,
      method: "GET",
      type: JSON_TYPE,
    });
    return sent.andThen(({ body, response }) =>
      response.ok
        ? Result.ok(body)
        : Result.err(httpProblem(response.status, body))
    );
  };

  /** The Session and `accountId`'s entry in it; `forbidden` when the credential has no Grant on it. */
  const session = async (
    accountId: string
  ): Promise<
    Result<{ session: Session; account: SessionAccount }, CliProblem>
  > => {
    const body = await sessionDocument();
    if (body.isErr()) {
      return body;
    }
    const parsed = sessionSchema.safeParse(body.value);
    if (!parsed.success) {
      return Result.err({
        code: "invalidResponse",
        message:
          "Session document lacks accounts, core maxSizeUpload or downloadUrl",
        status: 502,
      });
    }
    const account = parsed.data.accounts[accountId];
    return account
      ? Result.ok({ account, session: parsed.data })
      : Result.err({
          code: "forbidden",
          message: `This credential has no Grant on Account ${accountId}`,
          status: 403,
        });
  };

  /** Every Mailbox of the Account, with the properties push and export use. */
  const mailboxes = async (
    accountId: string
  ): Promise<Result<Mailbox[], CliProblem>> => {
    const listed = await api([
      [
        "Mailbox/get",
        {
          accountId,
          ids: null,
          properties: ["id", "name", "parentId", "role"],
        },
        "m",
      ],
    ]);
    if (listed.isErr()) {
      return listed;
    }
    const list = z
      .array(mailboxSchema)
      .safeParse(
        listed.value[0]?.[0] === "Mailbox/get" && listed.value[0][1].list
      );
    return list.success
      ? Result.ok(list.data)
      : Result.err(methodError(listed.value[0], "Mailbox/get"));
  };

  return {
    api,
    fetchRetrying,
    mailboxes,
    send,
    session,
    sessionDocument,
    sleep,
    timeoutMs,
  };
};

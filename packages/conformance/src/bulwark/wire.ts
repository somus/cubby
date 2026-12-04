// Reads back the Bulwark run's wire log (written by src/bulwark/driver.mjs): one JSON line per
// request the page sent to the JMAP origin, per response, per failed request, and per console
// error, page error, dialog and toast. The checks use it to say what Bulwark sent and what Cubby
// answered, so a pinned failure names the method error, not just a missing row on screen.

export interface WireEvent {
  at: number;
  kind:
    | "request"
    | "response"
    | "failed"
    | "console"
    | "pageerror"
    | "dialog"
    | "toast"
    | "op-error";
  url?: string;
  method?: string;
  status?: number;
  /** For a request: the Authorization scheme (`Basic`, `Bearer`), never the credentials. */
  authorization?: string;
  /** For a request: its Sec-Fetch-Mode header. */
  fetchMode?: string;
  /** An API request's body, or an API response's body. */
  body?: string;
  /** For an API response: the request's body. */
  request?: string;
  /** For a toast: `error`, `warning` or `info`. */
  type?: string;
  text?: string;
  error?: string;
}

/** The events in a wire log's text, in order; a torn last line is skipped. */
export const parseWire = (text: string): WireEvent[] =>
  text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as WireEvent];
      } catch {
        return [];
      }
    });

type Invocation = [string, Record<string, unknown>, string];

/** One method call Bulwark made and what Cubby answered to it. */
export interface WireCall {
  at: number;
  name: string;
  args: Record<string, unknown>;
  /** The response invocation's name: the method's, or `error`. */
  answer: string;
  result: Record<string, unknown>;
}

const invocations = (body: string | undefined, key: string): Invocation[] => {
  try {
    const parsed = JSON.parse(body ?? "") as Record<string, unknown>;
    const list = parsed[key];
    return Array.isArray(list) ? (list as Invocation[]) : [];
  } catch {
    return [];
  }
};

const JMAP_ERROR = "urn:ietf:params:jmap:error:";

/** The problem type of a request-level error response (RFC 8620 §3.6.1), if the body is one. */
const problemType = (body: string | undefined): string | undefined => {
  try {
    const parsed = JSON.parse(body ?? "") as { type?: unknown };
    return typeof parsed.type === "string"
      ? parsed.type.replace(JMAP_ERROR, "")
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether `event` is an API response refusing the request with a JMAP request-level error
 * (RFC 8620 §3.6.1, such as unknownCapability): an answer about what was asked, not a transport
 * failure.
 */
export const isRequestError = (event: WireEvent): boolean => {
  try {
    const parsed = JSON.parse(event.body ?? "") as { type?: unknown };
    return (
      typeof parsed.type === "string" && parsed.type.startsWith(JMAP_ERROR)
    );
  } catch {
    return false;
  }
};

/**
 * Every method call in the API responses of `events`, each paired with its response by call id.
 * A request refused as a whole (an HTTP error with a problem body) gives each of its calls the
 * answer `error` and a result `{ type, status }`.
 */
export const wireCalls = (events: WireEvent[]): WireCall[] =>
  events
    .filter((event) => event.kind === "response" && event.request)
    .flatMap((event) => {
      const calls = invocations(event.request, "methodCalls");
      const answers = invocations(event.body, "methodResponses");
      const problem = (event.status ?? 200) >= 400;
      return calls.map(([name, args, callId]) => {
        if (problem) {
          return {
            answer: "error",
            args,
            at: event.at,
            name,
            result: {
              status: event.status,
              type: problemType(event.body) ?? `HTTP ${event.status}`,
            },
          };
        }
        const [answer, result] = answers.find(
          (invocation) => invocation[2] === callId
        ) ?? ["missing", {}];
        return { answer, args, at: event.at, name, result };
      });
    });

/**
 * What went wrong in the calls Bulwark made on `accountId` since `since`: each method error and
 * each refused request, as `<method>: <error type>` (with `(HTTP <status>)` for a refused request),
 * once each, in order.
 */
export const callErrors = (
  events: WireEvent[],
  accountId: string,
  since = 0
): string[] => {
  const errors = wireCalls(events)
    .filter(
      (call) =>
        call.at >= since &&
        call.answer === "error" &&
        call.args.accountId === accountId
    )
    .map((call) => {
      const { status, type } = call.result;
      return `${call.name}: ${String(type)}${status ? ` (HTTP ${String(status)})` : ""}`;
    });
  return [...new Set(errors)];
};

/** The texts of the error toasts Bulwark showed since `since`. */
export const errorToasts = (events: WireEvent[], since = 0): string[] =>
  events
    .filter(
      (event) =>
        event.kind === "toast" && event.type === "error" && event.at >= since
    )
    .map((event) => event.text ?? "");

/** The Authorization scheme of Bulwark's first Session request (`Basic`, `Bearer`, or "" for none). */
export const sessionScheme = (events: WireEvent[]): string | undefined =>
  events.find(
    (event) =>
      event.kind === "request" && event.url?.endsWith("/.well-known/jmap")
  )?.authorization;

/** Whether Lite's login probe of Stalwart's token API (`POST /api/auth`) failed, as it must here. */
export const loginProbeFailed = (events: WireEvent[]): boolean =>
  events.some(
    (event) => event.kind === "failed" && event.url?.endsWith("/api/auth")
  );

/** The `name` calls Bulwark made since `since`, with their answers. */
export const callsSince = (
  events: WireEvent[],
  name: string,
  since: number
): WireCall[] =>
  wireCalls(events).filter((call) => call.at >= since && call.name === name);

const setErrorTypes = (result: Record<string, unknown>): string[] =>
  Object.values({
    ...(result.notCreated as Record<string, { type: string }> | null),
    ...(result.notUpdated as Record<string, { type: string }> | null),
    ...(result.notDestroyed as Record<string, { type: string }> | null),
  }).map((error) => error.type);

/**
 * How Cubby refused the `name` calls Bulwark made since `since`: each method error's type and
 * each SetError's, in order.
 */
export const refusals = (
  events: WireEvent[],
  name: string,
  since: number
): string[] =>
  callsSince(events, name, since).flatMap((call) =>
    call.answer === "error"
      ? [String(call.result.type)]
      : setErrorTypes(call.result)
  );

/** The answers to the uploads Bulwark made since `since`. */
export const uploadsSince = (events: WireEvent[], since: number): WireEvent[] =>
  events.filter(
    (event) =>
      event.at >= since &&
      event.kind === "response" &&
      event.url?.includes("/jmap/upload/") === true
  );

/** The URL of an EventSource connection Cubby accepted, if Bulwark opened one. */
export const eventSourceUrl = (events: WireEvent[]): string | undefined =>
  events.find(
    (event) =>
      event.kind === "response" &&
      event.status === 200 &&
      event.url?.includes("/jmap/eventsource?") === true
  )?.url;

/** The endpoints a browser client uses, by path prefix. */
const ENDPOINTS: [string, string][] = [
  ["/.well-known/jmap", "Session"],
  ["/jmap/api", "API"],
  ["/jmap/upload/", "upload"],
  ["/jmap/download/", "download"],
  ["/jmap/eventsource", "EventSource"],
];

const endpointOf = (url: string | undefined): string | undefined => {
  if (url === undefined) {
    return undefined;
  }
  const { pathname } = new URL(url);
  return ENDPOINTS.find(([prefix]) => pathname.startsWith(prefix))?.[1];
};

type ProblemOf = (
  event: WireEvent,
  endpoint: string,
  scheme: string
) => string | undefined;

const PROBLEMS: Partial<Record<WireEvent["kind"], ProblemOf>> = {
  // A navigation cancels requests in flight (an EventSource on reload); that is not a refusal.
  failed: (event, endpoint) =>
    event.error === "net::ERR_ABORTED"
      ? undefined
      : `${endpoint} ${event.method} failed: ${event.error}`,
  request: (event, endpoint, scheme) =>
    event.fetchMode === "cors" && event.authorization === scheme
      ? undefined
      : `${endpoint} ${event.method} sent with Sec-Fetch-Mode ${event.fetchMode} and ${event.authorization || "no"} Authorization`,
  response: (event, endpoint) =>
    (event.status ?? 0) < 400 || isRequestError(event)
      ? undefined
      : `${endpoint} ${event.method} answered ${event.status}`,
};

const problemOf = (event: WireEvent, scheme: string): string | undefined => {
  const endpoint = endpointOf(event.url);
  const problem = PROBLEMS[event.kind];
  return endpoint && problem ? problem(event, endpoint, scheme) : undefined;
};

/**
 * What went wrong in transport for the page's requests to Cubby: a request that was not a CORS
 * fetch with `scheme` Authorization, a response refusing it (other than a JMAP request-level
 * error, which answers what was asked), a request that failed, and an endpoint never used. Lite's
 * probe of Stalwart's login API (`/api/auth`) is left out: it is meant to fail.
 */
export const transportProblems = (
  events: WireEvent[],
  scheme: string
): string[] => {
  const relevant = events.filter((event) => !event.url?.endsWith("/api/auth"));
  const problems = relevant
    .map((event) => problemOf(event, scheme))
    .filter((problem): problem is string => problem !== undefined);
  const used = new Set(
    relevant
      .filter((event) => event.kind === "request")
      .map((event) => endpointOf(event.url))
  );
  const unused = ENDPOINTS.map(([, endpoint]) => endpoint).filter(
    (endpoint) => !used.has(endpoint)
  );
  if (unused.length > 0) {
    problems.push(`no ${unused.join(", ")} request was made`);
  }
  return [...new Set(problems)];
};

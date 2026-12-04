/* oxlint-disable no-nested-ternary, unicorn/prefer-structured-clone -- the tag-to-status table reads best as one chain; json() rounds a value through JSON on purpose */
// Response helpers the admin route modules share: the problem body, error-to-status mapping and the
// JSON value helpers.
import type { Json, JsonObject } from "@cubby/directory";
import type { Result } from "@cubby/result";

import { CloudflareApiError } from "./cloudflare";
import type { AdminProblem, AdminResponse } from "./types";

interface ProtocolError {
  _tag?: string;
  description?: string;
  reason?: string;
}

export const problem = (
  status: number,
  code: string,
  message: string,
  details?: unknown
): AdminResponse => ({
  body: {
    code,
    ...(details === undefined ? {} : { details }),
    message,
  } satisfies AdminProblem,
  status,
});

export const fromError = (error: unknown): AdminResponse => {
  const value = error as ProtocolError;
  const status =
    value._tag === "notFound"
      ? 404
      : value._tag === "forbidden"
        ? 403
        : value._tag === "conflict"
          ? 409
          : value._tag === "rateLimit"
            ? 429
            : 400;
  return problem(
    status,
    value.reason ?? value._tag ?? "invalidArguments",
    value.description ?? "Request failed"
  );
};

const SENDING_DISABLED =
  "Email Sending is not enabled on the Cloudflare account: enable Email Sending in the dashboard";

/** Cloudflare's 2036 (sending subdomains) and 10203 (send) both mean Email Sending is off. */
const sendingDisabled = (error: unknown): boolean =>
  error instanceof CloudflareApiError &&
  (error.code === 2036 || error.code === 10_203);

export const cloudflareMessage = (error: unknown): string => {
  if (sendingDisabled(error)) {
    return SENDING_DISABLED;
  }
  const { description } = error as { description?: unknown };
  if (typeof description === "string") {
    // A refusal of ours (a routing limit at step 3) carries its message as the description.
    return description;
  }
  return error instanceof Error ? error.message : String(error);
};

export const fromCloudflareError = (error: unknown): AdminResponse => {
  if (sendingDisabled(error)) {
    return problem(409, "emailSendingDisabled", SENDING_DISABLED);
  }
  const value = error as {
    _tag?: string;
    code?: number;
    message?: string;
  };
  if (value._tag) {
    return fromError(error);
  }
  // Cloudflare does not document Email Routing error 2008; it is surfaced as a plan conflict for
  // the Operator to resolve.
  return value.code === 2008
    ? problem(
        422,
        "domainConflicts",
        "Cloudflare refused subdomain-only Email Routing",
        [{ code: value.code, message: value.message ?? "request failed" }]
      )
    : problem(
        503,
        "cloudflareUnavailable",
        value.message ?? "Cloudflare request failed"
      );
};

export const responseOf = <T>(
  result: Result<T, unknown>,
  status = 200
): AdminResponse =>
  result.isErr() ? fromError(result.error) : { body: result.value, status };

export const object = (value: unknown): JsonObject | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;

export const json = (value: unknown): Json =>
  JSON.parse(JSON.stringify(value)) as Json;

export const unwrap = <T>(result: Result<T, unknown>): T => {
  if (result.isErr()) {
    throw result.error;
  }
  return result.value;
};

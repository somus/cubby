/**
 * A refusal a Durable Object raises before doing any work, carrying the HTTP status the edge should
 * answer: 403 (Role), 409 (hold), 410 (disabled Account), 503 (migration unavailable). An internal
 * marker mismatch is a plain Error, not a StatusError: it is a deployment fault the edge answers 503.
 * DO RPC errors cross the boundary as their message only, so the status also travels as the
 * message's `NNN ` prefix, which `errorStatus` reads when the class is lost.
 */
export class StatusError extends Error {
  readonly status: number;

  constructor(status: number, detail: string) {
    super(`${status} ${detail}`);
    this.name = "StatusError";
    this.status = status;
  }
}

const STATUS_PREFIX = /^(?<status>[45]\d{2}) /u;

/** The status of a `StatusError`, local or after a DO RPC hop; null for any other error. */
export const errorStatus = (error: unknown): number | null => {
  if (error instanceof StatusError) {
    return error.status;
  }
  if (!(error instanceof Error)) {
    return null;
  }
  const match = STATUS_PREFIX.exec(error.message);
  return match?.groups?.status ? Number(match.groups.status) : null;
};

/** The text after the status prefix, safe to return to a client. */
export const errorDetail = (error: Error): string =>
  error.message.replace(STATUS_PREFIX, "");

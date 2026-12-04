// The Request object (RFC 8620 §3.3), validated with zod.
import { Result } from "@cubby/result";
import { z } from "zod";

import { problem } from "./errors";
import type { RequestProblem } from "./errors";

const Invocation = z.tuple([
  z.string(),
  z.record(z.string(), z.unknown()),
  z.string(),
]);

const RequestSchema = z.object({
  createdIds: z.record(z.string(), z.string()).optional(),
  methodCalls: z.array(Invocation),
  using: z.array(z.string()),
});

export type JmapRequest = z.infer<typeof RequestSchema>;

export interface JmapResponse {
  methodResponses: [string, Record<string, unknown>, string][];
  sessionState: string;
  createdIds?: Record<string, string>;
}

/** Validates parsed JSON as a Request: `notRequest` when it is not one. Other members are dropped. */
export const requestFrom = (
  json: unknown
): Result<JmapRequest, RequestProblem> => {
  const parsed = RequestSchema.safeParse(json);
  if (!parsed.success) {
    return Result.err(
      problem.notRequest(
        `the body is not a JMAP Request: ${z.prettifyError(parsed.error)}`
      )
    );
  }
  return Result.ok(parsed.data);
};

/** Parses the request body: `notJSON` when it is not JSON, `notRequest` when it is not a Request. */
export const parseRequest = (
  body: string
): Result<JmapRequest, RequestProblem> => {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return Result.err(problem.notJSON("the request body is not valid JSON"));
  }
  return requestFrom(json);
};

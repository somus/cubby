/* oxlint-disable no-await-in-loop -- a trace download lists and reads captures as the reader pulls */
import { METHODS } from "@cubby/jmap";

import { hex } from "../encoding";

/**
 * Per-Account capture. Argument keys are kept at every depth; values are redacted except booleans,
 * numbers, null and strings under id keys (`id`, `ids` or a key ending in `Id` or `Ids`, such as
 * `accountId` or `emailIds`). Nested objects and arrays are walked, so a filter's text or a patch's
 * string values never enter a capture.
 *
 * Each capture is one small object, `acct/<id>/trace/<YYYY-MM-DD>/<epoch ms>-<random>.jsonl`,
 * holding one JSON line: there is no read-modify-write. A download lists the day's prefix and
 * concatenates the objects in key order.
 */
const REDACTED = "[redacted]";
const ID_KEY = /^(?:ids?|.+Ids?)$/u;
const MAX_ID_LENGTH = 256;
const MAX_DEPTH = 8;

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const redact = (value: unknown, idValue: boolean, depth: number): unknown => {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return value;
  }
  if (typeof value === "string") {
    return idValue && value.length <= MAX_ID_LENGTH ? value : REDACTED;
  }
  if (depth >= MAX_DEPTH) {
    return REDACTED;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, idValue, depth + 1));
  }
  if (object(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        redact(item, ID_KEY.test(key), depth + 1),
      ])
    );
  }
  return REDACTED;
};

const methodName = (name: unknown): string =>
  typeof name === "string" && METHODS.has(name) ? name : "unknown";

export const traceCalls = (body: unknown): unknown[] => {
  if (!object(body) || !Array.isArray(body.methodCalls)) {
    return [];
  }
  return body.methodCalls.map((call: unknown) => {
    if (!Array.isArray(call)) {
      return { method: "invalid" };
    }
    const [name, args] = call as unknown[];
    return {
      args: object(args) ? redact(args, false, 0) : {},
      method: methodName(name),
    };
  });
};

const COUNTED = [
  "list",
  "ids",
  "notFound",
  "added",
  "removed",
  "created",
  "updated",
  "destroyed",
  "notCreated",
  "notUpdated",
  "notDestroyed",
  "copied",
  "notCopied",
] as const;

const size = (value: unknown): number | null => {
  if (Array.isArray(value)) {
    return value.length;
  }
  return object(value) ? Object.keys(value).length : null;
};

/** Method response names, how many objects each returned or changed, and error types. */
export const traceResponse = (response: unknown): unknown => {
  if (!object(response)) {
    return { type: "invalid" };
  }
  if (!Array.isArray(response.methodResponses)) {
    return {
      type: typeof response.type === "string" ? response.type : "error",
    };
  }
  return response.methodResponses.map((entry: unknown) => {
    const [name, args] = Array.isArray(entry) ? (entry as unknown[]) : [];
    if (name === "error") {
      return {
        method: "error",
        type: object(args) && typeof args.type === "string" ? args.type : null,
      };
    }
    const summary: Record<string, unknown> = { method: methodName(name) };
    if (object(args)) {
      for (const key of COUNTED) {
        const count = size(args[key]);
        if (count !== null) {
          summary[key] = count;
        }
      }
      if (typeof args.total === "number") {
        summary.total = args.total;
      }
    }
    return summary;
  });
};

const randomSuffix = (): string =>
  hex(crypto.getRandomValues(new Uint8Array(6)));

const dayPrefix = (accountId: string, date: string): string =>
  `acct/${accountId}/trace/${date}/`;

const traceKey = (accountId: string, now: number): string =>
  `${dayPrefix(accountId, new Date(now).toISOString().slice(0, 10))}${String(now).padStart(13, "0")}-${randomSuffix()}.jsonl`;

/**
 * One UTC day of captures as JSON lines: the day's objects concatenated in key order, which is
 * capture time order. Listing is paged and each small object is read only when the reader pulls.
 */
export const traceDay = (
  bucket: R2Bucket,
  accountId: string,
  date: string
): ReadableStream<Uint8Array> => {
  const prefix = dayPrefix(accountId, date);
  let keys: string[] = [];
  let cursor: string | undefined;
  let listed = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (keys.length === 0) {
          if (listed) {
            controller.close();
            return;
          }
          const page = await bucket.list({
            prefix,
            ...(cursor === undefined ? {} : { cursor }),
          });
          keys = page.objects.map((entry) => entry.key);
          cursor = page.truncated ? page.cursor : undefined;
          listed = !page.truncated;
          continue;
        }
        const key = keys.shift() as string;
        const capture = await bucket.get(key);
        // A capture removed by retention since the listing is skipped.
        if (capture) {
          controller.enqueue(new Uint8Array(await capture.arrayBuffer()));
          return;
        }
      }
    },
  });
};

export const appendTrace = async (
  bucket: R2Bucket,
  accountId: string,
  line: unknown,
  now: number
): Promise<void> => {
  await bucket.put(traceKey(accountId, now), `${JSON.stringify(line)}\n`, {
    customMetadata: { accountId, kind: "trace" },
    httpMetadata: { contentType: "application/x-ndjson" },
  });
};

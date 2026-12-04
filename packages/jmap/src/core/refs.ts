// Result references (RFC 8620 §3.7): `#name` arguments with a JSON Pointer into an earlier response.
import { Result } from "@cubby/result";
import { z } from "zod";

import { jmapError } from "./errors";
import type { JmapError } from "./errors";
import { unescapePointer } from "./patch";
import type { Args } from "./types";

const ResultReference = z.object({
  name: z.string(),
  path: z.string(),
  resultOf: z.string(),
});

const invalid = (description: string) =>
  Result.err(jmapError("invalidResultReference", description));

/**
 * Evaluates a JSON Pointer with the JMAP `*` extension: `*` on an array maps the rest of the
 * path over every item, flattening items that are themselves arrays.
 */
export const evaluatePointer = (
  value: unknown,
  path: string
): Result<unknown, JmapError> => {
  if (path === "") {
    return Result.ok(value);
  }
  if (!path.startsWith("/")) {
    return invalid(`path ${path} does not start with /`);
  }
  const [head = "", ...rest] = path.slice(1).split("/");
  const tail = rest.length === 0 ? "" : `/${rest.join("/")}`;
  const token = unescapePointer(head);
  if (Array.isArray(value)) {
    if (token === "*") {
      const out: unknown[] = [];
      for (const item of value) {
        const inner = evaluatePointer(item, tail);
        if (inner.isErr()) {
          return inner;
        }
        if (Array.isArray(inner.value)) {
          out.push(...(inner.value as unknown[]));
        } else {
          out.push(inner.value);
        }
      }
      return Result.ok(out);
    }
    if (!/^(?:0|[1-9]\d*)$/u.test(token)) {
      return invalid(`${token} is not an array index`);
    }
    const index = Number(token);
    if (index >= value.length) {
      return invalid(`index ${index} is out of range`);
    }
    return evaluatePointer(value[index], tail);
  }
  if (
    typeof value === "object" &&
    value !== null &&
    Object.hasOwn(value, token)
  ) {
    return evaluatePointer((value as Record<string, unknown>)[token], tail);
  }
  return invalid(`path segment ${token} not found`);
};

export interface PriorResponse {
  name: string;
  args: Args;
  callId: string;
}

/**
 * Replaces every `#name` argument with the value it references. `Object.fromEntries` builds the
 * result, so an argument named `__proto__` stays an own key and never sets the prototype.
 */
export const resolveReferences = (
  args: Args,
  prior: readonly PriorResponse[]
): Result<Args, JmapError> => {
  const out: [string, unknown][] = [];
  for (const [key, value] of Object.entries(args)) {
    if (!key.startsWith("#")) {
      out.push([key, value]);
      continue;
    }
    const plain = key.slice(1);
    if (Object.hasOwn(args, plain)) {
      return Result.err(
        jmapError("invalidArguments", `both ${plain} and ${key} are present`)
      );
    }
    const reference = ResultReference.safeParse(value);
    if (!reference.success) {
      return invalid(`${key} is not a ResultReference`);
    }
    const { resultOf, name, path } = reference.data;
    const source = prior.find((r) => r.callId === resultOf);
    if (!source) {
      return invalid(`no earlier response has call id ${resultOf}`);
    }
    if (source.name !== name) {
      return invalid(
        `the response for ${resultOf} is ${source.name}, not ${name}`
      );
    }
    const resolved = evaluatePointer(source.args, path);
    if (resolved.isErr()) {
      return resolved;
    }
    out.push([plain, resolved.value]);
  }
  return Result.ok(Object.fromEntries(out));
};

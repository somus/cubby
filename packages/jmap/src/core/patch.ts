// A generic PatchObject (RFC 8620 §5.3) over a JSON object: each key a JSON Pointer path with the
// leading "/" left off, each value set at it, a null removing it.
import { PROTOTYPE_NAMES } from "@cubby/model";
import { Result } from "@cubby/result";

import { jmapError } from "./errors";
import type { JmapError } from "./errors";

/** A JSON object: not null and not an array. */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalidPatch = (description: string): Result<never, JmapError> =>
  Result.err(jmapError("invalidPatch", description));

/** One JSON Pointer token, `~1` read as "/" and `~0` as "~" (RFC 6901 §4). */
export const unescapePointer = (token: string): string =>
  token.replaceAll("~1", "/").replaceAll("~0", "~");

/** A JSON Pointer's tokens (RFC 6901 §4). */
const tokensOf = (path: string): string[] =>
  path.split("/").map(unescapePointer);

/** The value at `tokens`, stepping only into own keys of objects; undefined when missing. */
const parentAt = (object: unknown, tokens: readonly string[]): unknown => {
  let value = object;
  for (const token of tokens) {
    value =
      isObject(value) && Object.hasOwn(value, token) ? value[token] : undefined;
  }
  return value;
};

/** RFC 8620 §5.3: no path of a PatchObject may be a prefix of another. */
export const checkPaths = (
  paths: readonly string[]
): Result<void, JmapError> => {
  const prefix = paths.find((path) =>
    paths.some((other) => other !== path && other.startsWith(`${path}/`))
  );
  return prefix === undefined
    ? Result.ok()
    : invalidPatch(`${prefix} is a prefix of another path in the patch`);
};

/**
 * `object` with `patch` applied, or invalidPatch. Every token before the last must name an object
 * that exists; no pointer reaches into an array; no two pointers are one the other's prefix. The
 * object is copied, never changed.
 */
export const applyPatch = (
  object: Record<string, unknown>,
  patch: Record<string, unknown>
): Result<Record<string, unknown>, JmapError> => {
  const prefixed = checkPaths(Object.keys(patch));
  if (prefixed.isErr()) {
    return prefixed;
  }
  const out = structuredClone(object);
  for (const [path, value] of Object.entries(patch)) {
    const tokens = tokensOf(path);
    if (tokens.some((token) => PROTOTYPE_NAMES.has(token))) {
      return invalidPatch(`${path} names a property that cannot be patched`);
    }
    const last = tokens.pop() ?? "";
    const parent = parentAt(out, tokens);
    if (!isObject(parent)) {
      return invalidPatch(`the parent of ${path} is not an object that exists`);
    }
    if (value === null) {
      Reflect.deleteProperty(parent, last);
    } else {
      parent[last] = structuredClone(value);
    }
  }
  return Result.ok(out);
};

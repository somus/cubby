// JSCalendar's PatchObject (jscalendarbis 1.5.9), which an override applies to its base event: a
// pointer may reach into an array to replace a member, never add or remove one. No token may name
// an object's prototype, as for the JMAP PatchObject (packages/jmap/src/core/patch.ts).
import { PROTOTYPE_NAMES } from "@cubby/model";

import { isObject } from "./json-checks";

/** RFC 6901 §4: `~1` is "/", `~0` is "~". */
export const pointerTokens = (path: string): string[] =>
  path
    .split("/")
    .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"));

const INDEX = /^(?:0|[1-9]\d{0,5})$/u;

/** The member at `token` of an object or array, own members only; undefined when missing. */
const member = (parent: unknown, token: string): unknown => {
  if (Array.isArray(parent)) {
    return INDEX.test(token) ? parent[Number(token)] : undefined;
  }
  return isObject(parent) && Object.hasOwn(parent, token)
    ? parent[token]
    : undefined;
};

/** Every pointer that ends where a "/" of one of `keys` stands: the pointers with one of them below. */
const parentsOf = (keys: readonly string[]): Set<string> => {
  const parents = new Set<string>();
  for (const key of keys) {
    for (let at = key.indexOf("/"); at !== -1; at = key.indexOf("/", at + 1)) {
      parents.add(key.slice(0, at));
    }
  }
  return parents;
};

/** Why a PatchObject's pointers are invalid on their own (1.5.9 rule 3, the unsafe tokens), or null. */
const pointerProblem = (keys: readonly string[]): string | null => {
  const parents = parentsOf(keys);
  for (const key of keys) {
    if (pointerTokens(key).some((token) => PROTOTYPE_NAMES.has(token))) {
      return `${key} names a property that cannot be patched`;
    }
    if (parents.has(key)) {
      return `${key} is a prefix of another pointer`;
    }
  }
  return null;
};

/**
 * Why the PatchObject cannot apply to `object` (1.5.9), or null: every token before the last names
 * a value that exists, an array member is replaced only at an index that exists and never with
 * null, and no pointer is another's prefix. Nothing is copied, so a long list of overrides is
 * checked against its base cheaply.
 */
export const patchProblem = (
  object: Record<string, unknown>,
  patch: Record<string, unknown>
): string | null => {
  const problem = pointerProblem(Object.keys(patch));
  if (problem !== null) {
    return problem;
  }
  for (const [key, value] of Object.entries(patch)) {
    const tokens = pointerTokens(key);
    const last = tokens.pop() ?? "";
    let parent: unknown = object;
    for (const token of tokens) {
      parent = member(parent, token);
    }
    if (Array.isArray(parent)) {
      if (
        !INDEX.test(last) ||
        Number(last) >= parent.length ||
        value === null
      ) {
        return `${key} must replace an existing array member`;
      }
    } else if (!isObject(parent)) {
      return `the parent of ${key} does not exist`;
    }
  }
  return null;
};

/** `object` with the PatchObject applied, or why it cannot be (`patchProblem`); `object` is copied. */
export const applyPatchObject = (
  object: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> | string => {
  const problem = patchProblem(object, patch);
  if (problem !== null) {
    return problem;
  }
  const out = structuredClone(object);
  for (const [key, value] of Object.entries(patch)) {
    const tokens = pointerTokens(key);
    const last = tokens.pop() ?? "";
    let parent: unknown = out;
    for (const token of tokens) {
      parent = member(parent, token);
    }
    if (Array.isArray(parent)) {
      parent[Number(last)] = structuredClone(value);
    } else if (isObject(parent)) {
      if (value === null) {
        Reflect.deleteProperty(parent, last);
      } else {
        parent[last] = structuredClone(value);
      }
    }
  }
  return out;
};

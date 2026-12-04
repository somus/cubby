// The checks JSCalendar (jscalendarbis 1.7, 1.8) and JSContact (RFC 9553 §1.7, §1.8) share: they
// define one validation scheme, so a Card and an Event are typed by the same combinators. A
// property the format registers is checked as far as the server reads it; any other well-named
// property, and any member a check does not name, is kept as it came.
import { PROTOTYPE_NAMES } from "@cubby/model";

/** A value's problem, or null when it passes. */
export type Check = (value: unknown) => string | null;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON with every object's keys sorted, so two values compare by content. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) =>
    isObject(v)
      ? Object.fromEntries(
          Object.entries(v).toSorted(([a], [b]) => a.localeCompare(b))
        )
      : v
  );

export const string: Check = (value) =>
  typeof value === "string" ? null : "must be a String";
export const boolean: Check = (value) =>
  typeof value === "boolean" ? null : "must be a Boolean";
/** A String[Boolean] set: every value true. */
export const trueSet: Check = (value) =>
  isObject(value) && Object.values(value).every((v) => v === true)
    ? null
    : "must be a set with every value true";

/** An Id: 1 to 255 octets of the base64url alphabet. */
export const ID = /^[\w-]{1,255}$/u;
/** A v-extension: a domain-like prefix, a colon and a name without `/`, `~` or `"`. */
export const VENDOR =
  /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?)*:[^\p{Cc}"/~]+$/u;
/** An IANA-registered name: ASCII letters, digits and `@`. */
const IANA_NAME = /^[A-Za-z0-9@]+$/u;

/** The first typed member of `value` that fails its check, or null. */
export const memberProblem = (
  properties: Record<string, Check>,
  value: Record<string, unknown>
): string | null => {
  for (const [name, check] of Object.entries(properties)) {
    const problem = value[name] === undefined ? null : check(value[name]);
    if (problem !== null) {
      return `${name} ${problem}`;
    }
  }
  return null;
};

/**
 * An object of type `type`: `@type`, when set, names it; `required` must be present and every
 * listed property typed; at least one of `anyOf` is set. Other members are kept untouched.
 */
export const object =
  (
    type: string,
    properties: Record<string, Check>,
    required: readonly string[] = [],
    anyOf: readonly string[] = []
  ): Check =>
  (value) => {
    if (!isObject(value)) {
      return `must be a ${type} object`;
    }
    if (value["@type"] !== undefined && value["@type"] !== type) {
      return `@type must be ${type}`;
    }
    const missing = required.find((name) => value[name] === undefined);
    if (missing !== undefined) {
      return `${missing} is required`;
    }
    if (anyOf.length > 0 && !anyOf.some((name) => value[name] !== undefined)) {
      return `one of ${anyOf.join(", ")} is required`;
    }
    return memberProblem(properties, value);
  };

/** An Id[T] map: Id keys, each value checked. */
export const idMap =
  (check: Check): Check =>
  (value) => {
    if (!isObject(value)) {
      return "must be an object of Ids";
    }
    for (const [key, entry] of Object.entries(value)) {
      if (!ID.test(key)) {
        return `key ${JSON.stringify(key)} is not an Id`;
      }
      const problem = check(entry);
      if (problem !== null) {
        return `${key}: ${problem}`;
      }
    }
    return null;
  };

/**
 * Whether a key anywhere in `value` is one of `PROTOTYPE_NAMES`: a set's members, a map's keys or
 * a vendor property's own members, which a consumer may index a plain object with.
 */
export const prototypeKey = (value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.some(prototypeKey);
  }
  return (
    isObject(value) &&
    Object.entries(value).some(
      ([key, entry]) => PROTOTYPE_NAMES.has(key) || prototypeKey(entry)
    )
  );
};

/** Whether `value` nests at most `maxDepth` deep with at most `maxKeys` object keys in all. */
export const bounded = (
  value: unknown,
  maxDepth: number,
  maxKeys: number
): boolean => {
  let keys = 0;
  const walk = (node: unknown, depth: number): boolean => {
    if (depth > maxDepth) {
      return false;
    }
    if (Array.isArray(node)) {
      return node.every((entry) => walk(entry, depth + 1));
    }
    if (isObject(node)) {
      keys += Object.keys(node).length;
      return (
        keys <= maxKeys &&
        Object.values(node).every((entry) => walk(entry, depth + 1))
      );
    }
    return true;
  };
  return walk(value, 0);
};

/** How a format words its naming rules (1.7.1 to 1.8.1 in either document). */
export interface NameRules {
  /** Names refused outright, with why. */
  refused: Readonly<Record<string, string>>;
  /** The section a case-only difference breaks, and the message for a malformed name. */
  caseRule: string;
  malformed: string;
}

/** Why a property name is not one the format allows, or null. */
export const nameChecker = (
  known: Readonly<Record<string, Check>>,
  rules: NameRules
): ((name: string) => string | null) => {
  const lower = new Map(
    Object.keys(known).map((name) => [name.toLowerCase(), name])
  );
  return (name) => {
    if (Object.hasOwn(rules.refused, name)) {
      return rules.refused[name] ?? null;
    }
    if (PROTOTYPE_NAMES.has(name)) {
      return "names an object's prototype, which Cubby refuses";
    }
    const registered = lower.get(name.toLowerCase());
    if (registered !== undefined && registered !== name) {
      return `differs only in case from ${registered} (${rules.caseRule})`;
    }
    return IANA_NAME.test(name) || VENDOR.test(name) ? null : rules.malformed;
  };
};

/** Each property's own problem: its name, a prototype key inside it, or its value as its check reads it. */
export const propertyProblems = (
  value: Record<string, unknown>,
  checks: Readonly<Record<string, Check>>,
  nameProblem: (name: string) => string | null
): [string, string][] =>
  Object.entries(value).flatMap(([name, property]): [string, string][] => {
    // Own members only: an unknown property named toString or valueOf is kept, not checked.
    const check = Object.hasOwn(checks, name) ? checks[name] : undefined;
    const problem =
      nameProblem(name) ??
      (prototypeKey(property)
        ? "has a key that names an object's prototype, which Cubby refuses"
        : null) ??
      check?.(property) ??
      null;
    return problem === null ? [] : [[name, `${name} ${problem}`]];
  });

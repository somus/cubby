// Structural check of a stored compiled script, so a tampered astJson fails closed with
// invalidSieve instead of throwing inside execute.

import { COMPILED_VERSION } from "./compiled";
import type { CompiledScript } from "./compiled";
import { LIMITS } from "./limits";

type Shape = Record<string, unknown>;

const isObject = (value: unknown): value is Shape =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isString);
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isBoolean = (value: unknown): value is boolean =>
  typeof value === "boolean";
/** A Sieve number: a whole number from 0. */
const isCount = (value: unknown): boolean =>
  Number.isSafeInteger(value) && (value as number) >= 0;
/** An optional field an extension added: absent, or a Sieve number. */
const isOptionalCount = (value: unknown): boolean =>
  value === undefined || isCount(value);
const isStringOrNull = (value: unknown): boolean =>
  value === null || isString(value);
const isStringsOrNull = (value: unknown): boolean =>
  value === null || isStrings(value);
const oneOf =
  (...options: string[]) =>
  (value: unknown): boolean =>
    isString(value) && options.includes(value);

const isComparator = oneOf("i;octet", "i;ascii-casemap", "i;ascii-numeric");
const isRelation = oneOf("gt", "ge", "lt", "le", "eq", "ne");
const isAddressPart = oneOf("all", "localpart", "domain", "user", "detail");
const isModifier = oneOf(
  "lower",
  "upper",
  "lowerfirst",
  "upperfirst",
  "quotewildcard",
  "encodeurl",
  "length"
);

/** An optional `:index`: absent, or a field number from 1 and a direction. */
const isIndex = (value: unknown): boolean =>
  value === undefined ||
  (isObject(value) &&
    Number.isSafeInteger(value.fieldno) &&
    (value.fieldno as number) >= 1 &&
    isBoolean(value.last));

/** An optional `:mime` scope; on header, with its MIMEOPTS option or null. */
const isMime = (value: unknown, header: boolean): boolean => {
  if (value === undefined) {
    return true;
  }
  if (!(isObject(value) && isBoolean(value.anychild))) {
    return false;
  }
  if (!header) {
    return true;
  }
  const { option } = value;
  return (
    option === null ||
    (isObject(option) &&
      (oneOf("type", "subtype", "contenttype")(option.type) ||
        (option.type === "param" && isStrings(option.params))))
  );
};

const isPosition = (node: Shape): boolean =>
  isNumber(node.line) && isNumber(node.column);

const isMatch = (value: unknown): boolean => {
  if (!(
    isObject(value) &&
    isComparator(value.comparator) &&
    isObject(value.matchType)
  )) {
    return false;
  }
  const { type, relation } = value.matchType;
  if (type === "value" || type === "count") {
    return isRelation(relation);
  }
  return oneOf("is", "contains", "matches")(type);
};

const isZone = (value: unknown, allowOriginal: boolean): boolean => {
  if (!isObject(value)) {
    return false;
  }
  if (value.type === "fixed") {
    return isString(value.zone);
  }
  return value.type === "local" || (allowOriginal && value.type === "original");
};

const isTransform = (value: unknown): boolean =>
  isObject(value) &&
  (value.type === "text" ||
    value.type === "raw" ||
    (value.type === "content" && isStrings(value.contentTypes)));

/** Field checks for tests that compare values against keys. */
const MATCH_TESTS: Record<string, (node: Shape) => boolean> = {
  address: (n) =>
    isAddressPart(n.part) &&
    isStrings(n.headers) &&
    isStrings(n.keys) &&
    isIndex(n.index) &&
    isMime(n.mime, false),
  body: (n) => isTransform(n.transform) && isStrings(n.keys),
  currentdate: (n) =>
    isZone(n.zone, false) && isString(n.datePart) && isStrings(n.keys),
  date: (n) =>
    isZone(n.zone, true) &&
    isString(n.header) &&
    isString(n.datePart) &&
    isStrings(n.keys) &&
    isIndex(n.index),
  envelope: (n) =>
    isAddressPart(n.part) && isStrings(n.envelopeParts) && isStrings(n.keys),
  hasflag: (n) => isStringsOrNull(n.variables) && isStrings(n.flags),
  header: (n) =>
    isStrings(n.headers) &&
    isStrings(n.keys) &&
    isIndex(n.index) &&
    isMime(n.mime, true),
  notify_method_capability: (n) =>
    isString(n.uri) && isString(n.capability) && isStrings(n.keys),
  spamtest: (n) => isBoolean(n.percent) && isString(n.value),
  string: (n) => isStrings(n.sources) && isStrings(n.keys),
};

/** Field checks for tests without a match or operands. */
const PLAIN_TESTS: Record<string, (node: Shape) => boolean> = {
  duplicate: (n) =>
    isStringOrNull(n.handle) &&
    isStringOrNull(n.header) &&
    isStringOrNull(n.uniqueId) &&
    !(n.header !== null && n.uniqueId !== null) &&
    (n.seconds === null || isCount(n.seconds)) &&
    isBoolean(n.last),
  exists: (n) => isStrings(n.headers) && isMime(n.mime, false),
  mailboxexists: (n) => isStrings(n.mailboxes),
  mailboxidexists: (n) => isStrings(n.mailboxIds),
  size: (n) => isBoolean(n.over) && isNumber(n.limit),
  specialuse_exists: (n) =>
    isStringOrNull(n.mailbox) && isStrings(n.attributes),
  valid_notify_method: (n) => isStrings(n.uris),
};

const isTest = (value: unknown, depth: number): boolean => {
  if (
    !(isObject(value) && isPosition(value)) ||
    depth > LIMITS.maxNestingDepth
  ) {
    return false;
  }
  const { type } = value;
  switch (type) {
    case "true":
    case "false": {
      return true;
    }
    case "not": {
      return isTest(value.operand, depth + 1);
    }
    case "allof":
    case "anyof": {
      return (
        Array.isArray(value.operands) &&
        value.operands.length > 0 &&
        value.operands.every((operand) => isTest(operand, depth + 1))
      );
    }
    default: {
      if (isString(type) && Object.hasOwn(PLAIN_TESTS, type)) {
        return PLAIN_TESTS[type]?.(value) === true;
      }
      const check =
        isString(type) && Object.hasOwn(MATCH_TESTS, type)
          ? MATCH_TESTS[type]
          : undefined;
      return check !== undefined && isMatch(value.match) && check(value);
    }
  }
};

const isVacation = (node: Shape): boolean =>
  (node.days === null || isNumber(node.days)) &&
  isOptionalCount(node.seconds) &&
  isStringOrNull(node.subject) &&
  isStringOrNull(node.from) &&
  isStrings(node.addresses) &&
  isBoolean(node.mime) &&
  isStringOrNull(node.handle) &&
  isString(node.reason);

/** Field checks for commands without blocks. */
const COMMANDS: Record<string, (node: Shape) => boolean> = {
  addflag: (n) => isStringOrNull(n.variable) && isStrings(n.flags),
  discard: () => true,
  ereject: (n) => isString(n.reason),
  fileinto: (n) =>
    isString(n.mailbox) &&
    isBoolean(n.copy) &&
    isBoolean(n.create) &&
    isStringsOrNull(n.flags) &&
    (n.mailboxId === undefined || isString(n.mailboxId)) &&
    (n.specialUse === undefined || isString(n.specialUse)),
  keep: (n) => isStringsOrNull(n.flags),
  notify: (n) =>
    isString(n.method) &&
    isStringOrNull(n.from) &&
    isStringOrNull(n.importance) &&
    isStrings(n.options) &&
    isStringOrNull(n.message),
  redirect: (n) => isString(n.address) && isBoolean(n.copy),
  reject: (n) => isString(n.reason),
  removeflag: (n) => isStringOrNull(n.variable) && isStrings(n.flags),
  set: (n) =>
    isString(n.name) &&
    isString(n.value) &&
    Array.isArray(n.modifiers) &&
    n.modifiers.every(isModifier),
  setflag: (n) => isStringOrNull(n.variable) && isStrings(n.flags),
  stop: () => true,
  vacation: isVacation,
};

/** Blocks and commands recurse into each other, so they share a class. */
class BlockChecker {
  block(value: unknown, depth: number): boolean {
    return (
      Array.isArray(value) &&
      depth <= LIMITS.maxNestingDepth &&
      value.every((command) => this.command(command, depth))
    );
  }

  private command(value: unknown, depth: number): boolean {
    if (!(isObject(value) && isPosition(value) && isString(value.type))) {
      return false;
    }
    if (value.type === "if") {
      return this.ifCommand(value, depth);
    }
    const check = Object.hasOwn(COMMANDS, value.type)
      ? COMMANDS[value.type]
      : undefined;
    return check !== undefined && check(value);
  }

  private ifCommand(node: Shape, depth: number): boolean {
    return (
      Array.isArray(node.branches) &&
      node.branches.length > 0 &&
      node.branches.every(
        (branch) =>
          isObject(branch) &&
          isTest(branch.test, 1) &&
          this.block(branch.block, depth + 1)
      ) &&
      (node.otherwise === null || this.block(node.otherwise, depth + 1))
    );
  }
}

const checker = new BlockChecker();

/** True when `value` has exactly the structure `execute` relies on. */
export const isCompiledScript = (value: unknown): value is CompiledScript =>
  isObject(value) &&
  value.version === COMPILED_VERSION &&
  isStrings(value.extensions) &&
  checker.block(value.commands, 0);

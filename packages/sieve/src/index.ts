import { utf8Length } from "@cubby/mime";
import { Result } from "@cubby/result";

import type { ScriptNode } from "./ast";
import type { CompiledScript } from "./compiled";
import { invalidSieve } from "./errors";
import type { InvalidSieve } from "./errors";
import { IMPLICIT_EXTENSIONS, LIMITS, SUPPORTED_EXTENSIONS } from "./limits";
import { parse as parseSyntax } from "./parser";
import { isCompiledScript } from "./shape";
import { validate } from "./validate";

export type {
  ArgumentNode,
  CommandNode,
  NumberNode,
  Position,
  ScriptNode,
  StringListNode,
  StringNode,
  TagNode,
  TestNode,
} from "./ast";
export type {
  AddressPart,
  BodyTransform,
  Branch,
  Command,
  ComparatorName,
  CompiledScript,
  DateZone,
  FieldIndex,
  Match,
  MatchType,
  MimeOption,
  MimeScope,
  Relation,
  SetModifier,
  Test,
} from "./compiled";
export { examinesParts } from "./compiled";
export { InvalidSieve } from "./errors";
export type { Diagnostic } from "./abort";
export {
  type Action,
  type DuplicateKey,
  type DuplicateRecord,
  type ExecutionEnv,
  type ExecutionInput,
  type ExecutionResult,
  type PartField,
  type VacationLookup,
  execute,
} from "./interpreter";
export { IMPLICIT_EXTENSIONS, LIMITS, SUPPORTED_EXTENSIONS } from "./limits";
export { validate } from "./validate";

const START = { column: 1, line: 1 };

/** Parses Sieve source into the syntax tree. Sources over 64 KB are refused before parsing. */
export const parse = (source: string): Result<ScriptNode, InvalidSieve> => {
  if (utf8Length(source) > LIMITS.maxScriptBytes) {
    return Result.err(
      invalidSieve(START, `script exceeds ${LIMITS.maxScriptBytes} bytes`)
    );
  }
  return parseSyntax(source);
};

/** Parse plus validate: what SieveScript/set and SieveScript/validate run. */
export const compile = (
  source: string,
  enabledExtensions: readonly string[] = SUPPORTED_EXTENSIONS
): Result<CompiledScript, InvalidSieve> => {
  const tree = parse(source);
  if (tree.isErr()) {
    return Result.err(tree.error);
  }
  return validate(tree.value, enabledExtensions);
};

/** The JSON stored in sieve_scripts.astJson. */
export const serialize = (script: CompiledScript): string =>
  JSON.stringify(script);

/**
 * Reads a stored compiled script, checking its full structure so that tampered or stale JSON fails
 * closed with invalidSieve. A version mismatch, or an extension this build does not support, means
 * recompiling from the script blob.
 */
export const deserialize = (
  json: string
): Result<CompiledScript, InvalidSieve> => {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return Result.err(invalidSieve(START, "compiled script is not JSON"));
  }
  if (!isCompiledScript(value)) {
    return Result.err(
      invalidSieve(START, "compiled script has an unknown version or shape")
    );
  }
  // A form compiled by a later build carries fields this one would ignore; recompiling from the
  // source fails on the extension instead, so the implicit keep applies.
  const unknown = value.extensions.find(
    (name) =>
      !(
        SUPPORTED_EXTENSIONS.includes(name) ||
        IMPLICIT_EXTENSIONS.includes(name)
      )
  );
  if (unknown !== undefined) {
    return Result.err(
      invalidSieve(START, `compiled script requires unsupported ${unknown}`)
    );
  }
  return Result.ok(value);
};

// The response budget of one Request (docs/jmap-conformance.md item Q8): result references copy
// earlier responses by pointer, so a few small calls can name the same large value many times over.
// Every response and every resolved reference is counted at its serialized size, in UTF-8 bytes,
// before it can grow the Response further.
import { jmapError } from "./errors";
import type { JmapError } from "./errors";

/** The most bytes of serialized JSON one Request's method responses may add up to. */
export const RESPONSE_BUDGET = 16 * 1024 * 1024;

/** The method-level error for a call refused because the Response would pass `RESPONSE_BUDGET`. */
export const overBudget = (): JmapError =>
  jmapError(
    "requestTooLarge",
    `the response would exceed ${RESPONSE_BUDGET} bytes; split the request`
  );

/** Code units of the strings the sizer could not count from their length alone. */
export interface SizerMeter {
  encoded: number;
}

let meter: SizerMeter | null = null;

/**
 * Counts into `counter` the code units of every string the sizer escapes and encodes to count,
 * until called with null. A string of plain ASCII is counted from its length and costs nothing.
 */
export const meterSizer = (counter: SizerMeter | null): void => {
  meter = counter;
};

/** A string JSON.stringify writes unchanged between its quotes: printable ASCII but `"` and `\`. */
const PLAIN = /^[\u0020\u0021\u0023-\u005B\u005D-\u007E]*$/u;

const encoder = new TextEncoder();
// encodeInto writes here and only its counts are read, so one buffer serves every string.
const scratch = new Uint8Array(64 * 1024);

/** UTF-8 byte length of a string as JSON.stringify writes it, without a copy for plain ASCII. */
const stringSize = (value: string): number => {
  if (PLAIN.test(value)) {
    return value.length + 2;
  }
  if (meter) {
    meter.encoded += value.length;
  }
  // JSON.stringify escapes lone surrogates, so the text it writes encodes to UTF-8 as it is.
  let rest = JSON.stringify(value);
  let size = 0;
  while (rest.length > 0) {
    const { read, written } = encoder.encodeInto(rest, scratch);
    size += written;
    rest = rest.slice(read);
  }
  return size;
};

/** UTF-8 byte length of what JSON.stringify writes for a value that is not an object or array. */
const scalarSize = (value: unknown): number => {
  if (typeof value === "string") {
    return stringSize(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value).length : 4;
  }
  if (typeof value === "boolean") {
    return value ? 4 : 5;
  }
  // null, and the null JSON.stringify writes in an array for anything else.
  return 4;
};

type Size = (value: unknown) => number;

const arraySize = (list: unknown[], size: Size): number => {
  let total = 2;
  for (let index = 0; index < list.length; index += 1) {
    total += (index > 0 ? 1 : 0) + size(list[index]);
  }
  return total;
};

const objectSize = (object: Record<string, unknown>, size: Size): number => {
  let total = 2;
  let first = true;
  for (const key of Object.keys(object)) {
    const item = object[key];
    if (item === undefined || typeof item === "function") {
      continue;
    }
    total += (first ? 0 : 1) + stringSize(key) + 1 + size(item);
    first = false;
  }
  return total;
};

/**
 * A measure of the UTF-8 byte length of `JSON.stringify(value)` for plain JSON data. Objects and arrays are
 * remembered, so a value that many references share is walked once however often it appears.
 */
export const jsonSizer = (): Size => {
  const memo = new WeakMap<object, number>();
  const size = (value: unknown): number => {
    if (value === null || typeof value !== "object") {
      return scalarSize(value);
    }
    let total = memo.get(value);
    if (total === undefined) {
      total = Array.isArray(value)
        ? arraySize(value, size)
        : objectSize(value as Record<string, unknown>, size);
      memo.set(value, total);
    }
    return total;
  };
  return size;
};

/**
 * The bytes `methodResponses` holds before any entry is counted: its two brackets, less the comma
 * that `tupleSize` counts for the first entry, which has none. A count that starts here and adds
 * `tupleSize` for each entry equals the UTF-8 length of `JSON.stringify(methodResponses)`.
 */
export const RESPONSES_START = 1;

/**
 * The bytes one entry of `methodResponses` adds to the Response: the `[name, args, callId]` tuple
 * and the comma that separates it from its neighbour.
 */
export const tupleSize = (
  size: (value: unknown) => number,
  name: string,
  args: unknown,
  callId: string
): number => 5 + stringSize(name) + size(args) + stringSize(callId);

const READ_SUFFIXES = [
  "/get",
  "/query",
  "/changes",
  "/queryChanges",
  "/parse",
  "/validate",
  "/lookup",
];

/**
 * True for a method that changes nothing, so a result past the budget can be dropped and answered
 * with requestTooLarge instead. Any other method may have committed and keeps its result.
 */
export const isReadOnly = (name: string): boolean =>
  name === "Core/echo" || READ_SUFFIXES.some((suffix) => name.endsWith(suffix));

import type { Result } from "@cubby/result";

import { parseXml } from "../src/index";
import type { XmlElement } from "../src/index";

const encoder = new TextEncoder();

export const bytes = (text: string): Uint8Array => encoder.encode(text);

/** The root of a body that must parse. */
export const root = (text: string): XmlElement =>
  parseXml(bytes(text)).unwrap();

/** The refusal of a body that must not parse. */
export const refusal = (text: string | Uint8Array): unknown => {
  const result = parseXml(typeof text === "string" ? bytes(text) : text);
  if (result.isOk()) {
    throw new Error("the body parsed");
  }
  return result.error;
};

/** The error of a result that must have failed. */
export const failure = <T, E>(result: Result<T, E>): E => {
  if (result.isOk()) {
    throw new Error("the result is ok");
  }
  return result.error;
};

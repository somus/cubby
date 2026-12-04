import { expect } from "vitest";

import { cardOf } from "../src/index";
import type { Card } from "../src/index";
import { parseLine, unfold } from "../src/syntax";

export const card = (text: string): Card => {
  const result = cardOf(text);
  if (result.isErr()) {
    throw new Error(result.error);
  }
  return result.value;
};

/** A property as compared: upper-case name, sorted parameters with TYPE as a lower-case set, its value. */
const propKey = (line: string): { group: string | undefined; key: string } => {
  const prop = parseLine(line);
  expect(prop, line).not.toBeNull();
  const { group, name, params, value } = prop as NonNullable<typeof prop>;
  const rendered = [...params]
    // PROP-ID is the writer's (RFC 9554), and VALUE=date is a date property's default.
    .filter(
      ([key, values]) =>
        key !== "prop-id" && !(key === "value" && values.join(",") === "date")
    )
    .map(([key, values]) => {
      const list =
        key === "type" ? values.map((each) => each.toLowerCase()) : values;
      return `${key}=${[...new Set(list)].toSorted().join(",")}`;
    })
    .toSorted()
    .join(";");
  // A structured value's empty trailing fields say nothing.
  return {
    group,
    key: `${name};${rendered}:${value.replace(/(?<!\\);+$/u, "")}`,
  };
};

/**
 * A vCard's properties as a sorted list, so two vCards compare by meaning: order, folding, line
 * breaks, parameter order and case, and the names of item groups aside (a group is its members).
 */
export const semantic = (text: string): string[] => {
  const ungrouped: string[] = [];
  const groups = new Map<string, string[]>();
  for (const line of unfold(text)) {
    const { group, key } = propKey(line);
    if (group === undefined) {
      ungrouped.push(key);
    } else {
      const members = groups.get(group.toLowerCase()) ?? [];
      members.push(key);
      groups.set(group.toLowerCase(), members);
    }
  }
  return [
    ...ungrouped,
    ...[...groups.values()].map(
      (members) => `[${members.toSorted().join(" | ")}]`
    ),
  ].toSorted();
};

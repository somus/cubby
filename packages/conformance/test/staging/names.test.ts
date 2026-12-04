import { describe, expect, test } from "vitest";

import {
  isStaleRunName,
  newRunPrefix,
  runStartOf,
  STALE_AFTER_MS,
} from "../../src/staging/names";

const NOW = Date.parse("2026-10-15T12:00:00Z");
const HOUR = 3_600_000;
/** A prefix for a run that started `ago` before NOW. */
const prefixAgo = (ago: number) => newRunPrefix(NOW - ago, () => 0.5);
const OLD = prefixAgo(7 * HOUR);

describe("staging run names", () => {
  test("a new prefix is ct-<time>-<random>- and carries its start", () => {
    const prefix = newRunPrefix(NOW, () => 0);
    expect(prefix).toBe(`ct-${NOW.toString(36)}-0000-`);
    expect(prefix).toMatch(/^ct-[0-9a-z]{8}-[0-9a-z]{4}-$/u);
    expect(runStartOf(`${prefix}basic-a@staging.example`)).toBe(NOW);
    expect(newRunPrefix(NOW, () => 0.99999999)).toMatch(/-zzzz-$/u);
  });

  test("matches every kind of name a run older than six hours made", () => {
    for (const name of [
      `${OLD}basic-a@staging.example`,
      `${OLD}bearer-b@staging.example`,
      `${OLD}probe@staging.example`,
      `${OLD}basic-jt-19a2b3c4d5e-4242-7@staging.example`,
      `${OLD}bearer-shared`,
      `${OLD}operator`,
    ]) {
      expect(isStaleRunName(name, NOW)).toBe(true);
    }
    expect(
      isStaleRunName(`${prefixAgo(STALE_AFTER_MS)}probe@x.example`, NOW)
    ).toBe(true);
  });

  test("never matches a fresh run, a live one or a start in the future", () => {
    for (const ago of [0, HOUR, STALE_AFTER_MS - 1, -HOUR]) {
      expect(isStaleRunName(`${prefixAgo(ago)}basic-a@x.example`, NOW)).toBe(
        false
      );
    }
  });

  test("never matches the standing Users, the catch-all or any name not in the exact shape", () => {
    const time = (NOW - 7 * HOUR).toString(36);
    for (const name of [
      "admin@staging.example.com",
      "alice@staging.example.com",
      "bob@staging.example.com",
      "admin",
      "catch-all",
      "*@example.com",
      "",
      "ct-",
      "ct--",
      // The old run id, without a separator.
      `ct-${time}a9f3-basic-a@x.example`,
      // A prefix before the name, or a different leading word.
      `xct-${time}-a9f3-basic-a@x.example`,
      ` ct-${time}-a9f3-basic-a@x.example`,
      `ct_${time}-a9f3-basic-a@x.example`,
      `cT-${time}-a9f3-basic-a@x.example`,
      `CT-${time.toUpperCase()}-A9F3-basic-a@x.example`,
      // A bad id: too short, too long, wrong characters, missing parts or separator.
      `ct-${time.slice(1)}-a9f3-basic-a@x.example`,
      `ct-${time}0a-a9f3-basic-a@x.example`,
      `ct-${time}-a9f-basic-a@x.example`,
      `ct-${time}-a9f3x-basic-a@x.example`,
      `ct-${time}-a9f3`,
      `ct-${time}-a9_3-basic-a@x.example`,
      `ct-${time}--basic-a@x.example`,
      `ct--a9f3-basic-a@x.example`,
      // A well-formed id whose time is before the format existed (or zero).
      "ct-00000000-0000-basic-a@x.example",
      "ct-10000000-a9f3-basic-a@x.example",
      `ct-${Date.parse("2026-09-30T00:00:00Z").toString(36)}-a9f3-basic-a@x.example`,
    ]) {
      expect(isStaleRunName(name, NOW), name).toBe(false);
    }
  });
});

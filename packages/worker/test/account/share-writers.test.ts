import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { METHODS } from "@cubby/jmap";
import { describe, expect, it } from "vitest";

import { SHARE_WRITING_METHODS } from "../../src/account/share-writers";

const MAIL = path.join(import.meta.dirname, "../../../jmap/src/mail");
const WRITES = /\.(?:createShare|updateShare|destroyShare)\(/u;

/** The jmap source files that call a store Share writer. */
const writers = (): string[] =>
  readdirSync(MAIL)
    .filter((name) => name.endsWith(".ts"))
    .filter((name) => WRITES.test(readFileSync(path.join(MAIL, name), "utf-8")))
    .toSorted();

describe("Share snapshots cover every JMAP method that writes Shares", () => {
  it("lists only registered methods", () => {
    for (const name of SHARE_WRITING_METHODS) {
      expect(METHODS.has(name), name).toBe(true);
    }
  });

  it("finds Share writes only in the listed methods' files", () => {
    // A new file here means a new Share writer: add its method to SHARE_WRITING_METHODS.
    expect(writers()).toEqual([
      "share.ts",
      "submission-rewrite.ts",
      "submission-set.ts",
    ]);
  });
});

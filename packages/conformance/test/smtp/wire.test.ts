import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, test } from "vitest";

import { parseTranscript } from "../../src/smtp/wire";

const TRANSCRIPTS = path.join(import.meta.dirname, "../../smtp/transcripts");

/** Every variable the smtp suite fills, with stand-in values. */
const VARS = Object.fromEntries(
  [
    "domain",
    "host",
    "login:pass",
    "login:user",
    "long",
    "outside",
    "outsidedomain",
    "plain:authzid",
    "plain:primary",
    "plain:wrong",
    "primary",
    "run",
    "secondary",
  ].map((name) => [name, `<${name}>`])
);

describe("parseTranscript", () => {
  test("every committed transcript parses, using only the suite's variables", async () => {
    const files = await readdir(TRANSCRIPTS);
    expect(files.length).toBeGreaterThan(0);
    const texts = await Promise.all(
      files.map((file) => readFile(path.join(TRANSCRIPTS, file), "utf-8"))
    );
    for (const [index, text] of texts.entries()) {
      expect(parseTranscript(text, VARS).length, files[index]).toBeGreaterThan(
        0
      );
    }
  });

  test("sends, raw sends with escapes, repeats, expectations and the close", () => {
    const steps = parseTranscript(
      [
        "# a comment",
        "S: 220 *",
        "C: EHLO {host}",
        "C:",
        String.raw`C< a\nb\r\n.\0`,
        "C* 2 RCPT TO:<r{n}@{domain}>",
        "S* 2 250 {n}",
        "S: <closed>",
      ].join("\n"),
      VARS
    );
    expect(steps).toEqual([
      { kind: "expect", line: 2, pattern: "220 *" },
      { bytes: "EHLO <host>\r\n", kind: "send" },
      { bytes: "\r\n", kind: "send" },
      { bytes: "a\nb\r\n.\0", kind: "send" },
      { bytes: "RCPT TO:<r1@<domain>>\r\n", kind: "send" },
      { bytes: "RCPT TO:<r2@<domain>>\r\n", kind: "send" },
      { kind: "expect", line: 7, pattern: "250 1" },
      { kind: "expect", line: 7, pattern: "250 2" },
      { kind: "closed", line: 8 },
    ]);
  });

  test("an unknown variable or tag is an error naming it", () => {
    expect(() => parseTranscript("C: {nope}", VARS)).toThrow("{nope}");
    expect(() => parseTranscript("X: hello", VARS)).toThrow("line 1");
  });
});

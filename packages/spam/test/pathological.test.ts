import { describe, expect, it, vi } from "vitest";

import { extractTextLinks } from "../src/urls";

const MB = 1024 * 1024;
/** Scanning stops at 256 KiB of input; work past that would be the input's length leaking in. */
const SCAN_CAP = 256 * 1024;
const fill = (unit: string, size = 2 * MB): string =>
  unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

/**
 * Characters the scanners pass over: what each `indexOf` skips and what each regular expression
 * match consumes from where it started. A count, not a clock, so it is the same on any machine.
 * It counts characters consumed, not regex backtracking, which it cannot see: that is bounded by the
 * expressions' shape (bounded quantifiers, no nested repeats) and the 256 KiB scan cap.
 */
const scanWork = (run: () => void): number => {
  const { indexOf } = String.prototype;
  const { exec } = RegExp.prototype;
  let chars = 0;
  vi.spyOn(String.prototype, "indexOf").mockImplementation(function counted(
    this: string,
    search: string,
    from?: number
  ) {
    const at = indexOf.call(this, search, from);
    chars +=
      (at === -1 ? this.length : at) -
      Math.min(this.length, Math.max(0, from ?? 0));
    return at;
  });
  vi.spyOn(RegExp.prototype, "exec").mockImplementation(function counted(
    this: RegExp,
    input: string
  ) {
    const start = this.global || this.sticky ? this.lastIndex : 0;
    const match = exec.call(this, input);
    chars += (match ? match.index + match[0].length : input.length) - start;
    return match;
  });
  try {
    run();
  } finally {
    vi.restoreAllMocks();
  }
  return chars;
};

describe("pathological input stays linear", () => {
  for (const unit of [
    "www.",
    "http://a.example.com/ www.x",
    "www.a.com点",
    "www.a.com。",
  ]) {
    it(`scans 2 MB of ${JSON.stringify(unit)} text in bounded scan work`, () => {
      const work = scanWork(() => extractTextLinks(fill(unit)));
      expect(work).toBeLessThan(32 * SCAN_CAP);
      expect(scanWork(() => extractTextLinks(fill(unit, 4 * MB)))).toBe(work);
    });
  }
});

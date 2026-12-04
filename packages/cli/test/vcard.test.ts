import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Result } from "@cubby/result";
import { describe, expect, test } from "vitest";

import { readVCards } from "../src/vcard";

describe("readVCards", () => {
  test("joins a line across read chunks, and holds no more of a line than the vCard bound", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cubby-vcard-"));
    try {
      const file = path.join(directory, "cards.vcf");
      const note = "x".repeat(200_000);
      await writeFile(
        file,
        `BEGIN:VCARD\r\nVERSION:4.0\r\nNOTE:${note}\r\nEND:VCARD\r\nBEGIN:VCARD\r\nNOTE:${"y".repeat(64 * 1024 * 1024)}\r\nEND:VCARD\r\n`
      );
      const read: Result<string, string>[] = [];
      for await (const each of readVCards(file)) {
        read.push(each);
      }
      expect(read).toHaveLength(2);
      expect(read[0]?.isOk() && read[0].value).toContain(note);
      expect(read[1]?.isErr() && read[1].error).toBe(
        "a vCard is over 1048576 bytes"
      );
    } finally {
      await rm(directory, { recursive: true });
    }
  });
});

import { describe, expect, it } from "vitest";

import {
  decodeEncodedTail,
  encodedTailLength,
  MAX_ARCHIVES,
  zipAttachments,
} from "../src/archive";
import {
  readArchiveEntries,
  score,
  ZIP_LIMITS,
  zipEntryNames,
} from "../src/index";
import { contactsOf, part, record } from "./helpers";
import { buildZip, mimeBase64, utf8Bytes } from "./zip";

/** A message whose only attachment is `bytes`, stored at offset 100 with the given encoding. */
const withZip = (
  encoded: Uint8Array,
  overrides: { encoding?: "base64" | "7bit" | "qp"; name?: string } = {}
) => {
  const raw = new Uint8Array(100 + encoded.byteLength);
  raw.set(encoded, 100);
  const attachment = part({
    encoding: overrides.encoding ?? "base64",
    length: encoded.byteLength,
    name: overrides.name ?? "invoice.zip",
    offset: 100,
    partId: "2",
    type: "application/zip",
  });
  const message = record({
    attachmentParts: ["2"],
    bodyStructure: part({
      partId: null,
      subParts: [part(), attachment],
      type: "multipart/mixed",
    }),
    hasAttachment: true,
  });
  const reads: { offset: number; length: number }[] = [];
  const read = (offset: number, length: number) => {
    reads.push({ length, offset });
    return Promise.resolve(raw.slice(offset, offset + length));
  };
  return { message, read, reads };
};

describe("zipEntryNames", () => {
  it("lists the central directory names and skips directories", () => {
    expect(
      zipEntryNames(buildZip(["docs/", "docs/readme.txt", "setup.exe"]))
    ).toEqual(["docs/readme.txt", "setup.exe"]);
  });

  it("reads past an archive comment and decodes UTF-8 names", () => {
    expect(
      zipEntryNames(
        buildZip(["résumé.pdf", "注文.js"], {
          comment: "x".repeat(300),
          utf8: true,
        })
      )
    ).toEqual(["résumé.pdf", "注文.js"]);
  });

  it("works from the archive's tail alone", () => {
    const zip = buildZip(["a.txt", "payload.scr"]);
    expect(zipEntryNames(zip.subarray(zip.byteLength - 150))).toEqual([
      "a.txt",
      "payload.scr",
    ]);
  });

  it("returns null without an end record, or for truncated and garbage input", () => {
    expect(zipEntryNames(new Uint8Array())).toBeNull();
    expect(
      zipEntryNames(utf8Bytes("PK not really a zip file at all"))
    ).toBeNull();
    const zip = buildZip(["a.exe"]);
    expect(zipEntryNames(zip.subarray(0, zip.byteLength - 4))).toBeNull();
  });

  it("refuses ZIP64 and multi-disk archives", () => {
    const zip = buildZip(["a.exe"]);
    const end = zip.byteLength - 22;
    const zip64 = Uint8Array.from(zip);
    zip64.set([0xff, 0xff], end + 10);
    expect(zipEntryNames(zip64)).toBeNull();
    const split = Uint8Array.from(zip);
    split.set([1, 0], end + 4);
    expect(zipEntryNames(split)).toBeNull();
  });

  it("keeps the names before a corrupt entry", () => {
    const zip = buildZip(["first.txt", "second.exe"]);
    // The second central entry's signature, found after the first name.
    const second = zip.byteLength - 22 - (46 + "second.exe".length);
    const broken = Uint8Array.from(zip);
    broken[second] = 0;
    expect(zipEntryNames(broken)).toEqual(["first.txt"]);
    // A name length running past the directory ends the listing.
    const long = Uint8Array.from(zip);
    long.set([0xff, 0x7f], second + 28);
    expect(zipEntryNames(long)).toEqual(["first.txt"]);
  });

  it("applies the byte, entry and name budgets", () => {
    const names = Array.from({ length: 50 }, (_, i) => `file-${i}.txt`);
    const zip = buildZip([...names, "late.exe"]);
    expect(zipEntryNames(zip, { ...ZIP_LIMITS, maxEntries: 10 })).toHaveLength(
      10
    );
    // A central directory larger than the bytes scanned is not listed at all.
    expect(zipEntryNames(zip, { ...ZIP_LIMITS, maxBytes: 200 })).toBeNull();
    // A long name keeps its end, where the extension is.
    expect(
      zipEntryNames(buildZip([`${"a".repeat(5000)}.exe`]), {
        ...ZIP_LIMITS,
        maxNameBytes: 16,
      })
    ).toEqual(["aaaaaaaaaaaa.exe"]);
  });

  it("does not open nested archives", () => {
    expect(zipEntryNames(buildZip(["inner.zip"]))).toEqual(["inner.zip"]);
  });
});

describe("decodeEncodedTail", () => {
  it("aligns base64 from the end, whatever the cut", () => {
    const zip = buildZip(["x.txt", "y.vbs"]);
    const encoded = utf8Bytes(`${mimeBase64(zip)}\r\n`);
    for (const cut of [0, 1, 2, 3, 77, 78, 79]) {
      const tail = decodeEncodedTail(encoded.subarray(cut), "base64");
      expect(tail).not.toBeNull();
      expect(zipEntryNames(tail ?? new Uint8Array())).toEqual([
        "x.txt",
        "y.vbs",
      ]);
    }
  });

  it("passes 7bit and 8bit through and does not decode quoted-printable", () => {
    const bytes = utf8Bytes("abc");
    expect(decodeEncodedTail(bytes, "8bit")).toBe(bytes);
    expect(decodeEncodedTail(bytes, "qp")).toBeNull();
  });

  it("reads enough base64 to cover the byte budget", () => {
    expect(encodedTailLength("base64")).toBeGreaterThan(
      (ZIP_LIMITS.maxBytes * 4) / 3
    );
    expect(encodedTailLength("8bit")).toBe(ZIP_LIMITS.maxBytes);
  });
});

describe("readArchiveEntries", () => {
  it("reads only the tail of each ZIP attachment", async () => {
    const big = buildZip([
      ...Array.from({ length: 20 }, (_, i) => `f${i}.txt`),
      "run.bat",
    ]);
    const padded = new Uint8Array(200_000 + big.byteLength);
    // Leading data the listing never needs, as a large archive's file contents would be.
    padded.set(big, 200_000);
    const { message, read, reads } = withZip(utf8Bytes(mimeBase64(padded)));
    const entries = await readArchiveEntries(message, read);
    expect(entries).toContain("run.bat");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.length).toBe(encodedTailLength("base64"));
  });

  it("reads further back for base64 in short lines, and lists the last entry", async () => {
    // A central directory near the 64 KiB budget, in legal 4-character lines.
    const zip = buildZip([
      ...Array.from(
        { length: 600 },
        (_, index) => `${String(index).padStart(4, "0")}-${"a".repeat(28)}.txt`
      ),
      "payload.exe",
    ]);
    const short = `${
      mimeBase64(zip)
        .replaceAll("\r\n", "")
        .match(/.{1,4}/gu)
        ?.join("\r\n") ?? ""
    }\r\n`;
    const { message, read, reads } = withZip(utf8Bytes(short));
    const entries = await readArchiveEntries(message, read);
    // Before, one read of the 76-character estimate decoded too little and listed nothing.
    expect(entries).toHaveLength(601);
    expect(entries.at(-1)).toBe("payload.exe");
    expect(reads.length).toBeGreaterThan(1);
    expect(
      reads.reduce((sum, { length }) => sum + length, 0)
    ).toBeLessThanOrEqual(ZIP_LIMITS.maxEncodedBytes);
  });

  it("stops reading back at the encoded-input cap", async () => {
    // Mostly whitespace: the base64 characters needed lie beyond the cap.
    const spaced = `${[...mimeBase64(buildZip(["a.exe"])).replaceAll("\r\n", "")].join(" ".repeat(200))}\r\n`;
    const limits = { ...ZIP_LIMITS, maxEncodedBytes: 20_000 };
    const { message, read, reads } = withZip(utf8Bytes(spaced));
    expect(utf8Bytes(spaced).byteLength).toBeGreaterThan(20_000);
    await readArchiveEntries(message, read, limits);
    expect(reads.reduce((sum, { length }) => sum + length, 0)).toBe(20_000);
  });

  it("finds an executable inside a ZIP, which raises the score", async () => {
    const { message, read } = withZip(
      utf8Bytes(mimeBase64(buildZip(["invoice.pdf.exe"])))
    );
    const entries = await readArchiveEntries(message, read);
    expect(entries).toEqual(["invoice.pdf.exe"]);
    const context = { bayes: null, contacts: contactsOf(), ownDomains: [] };
    const without = score(message, context);
    const withEntries = score(message, { ...context, archiveEntries: entries });
    expect(withEntries.score - without.score).toBe(3);
    expect(
      withEntries.breakdown.find((entry) => entry.signal === "attachments")
    ).toMatchObject({ points: 3, reason: "archive contains invoice.pdf.exe" });
  });

  it("lists nothing for malformed or quoted-printable archives", async () => {
    const garbage = withZip(utf8Bytes("bm90IGEgemlw"));
    expect(await readArchiveEntries(garbage.message, garbage.read)).toEqual([]);
    const qp = withZip(buildZip(["a.exe"]), { encoding: "qp" });
    expect(await readArchiveEntries(qp.message, qp.read)).toEqual([]);
  });

  it("selects ZIPs by type or name, at most a few per message", () => {
    const attachments = Array.from({ length: 6 }, (_, i) =>
      part({
        name: i === 0 ? "photo.jpg" : `a${i}.ZIP`,
        partId: String(i + 2),
        type: i === 0 ? "image/jpeg" : "application/octet-stream",
      })
    );
    const message = record({
      attachmentParts: attachments.map((attachment) => attachment.partId ?? ""),
      bodyStructure: part({
        partId: null,
        subParts: [part(), ...attachments],
        type: "multipart/mixed",
      }),
    });
    const zips = zipAttachments(message);
    expect(zips).toHaveLength(MAX_ARCHIVES);
    expect(zips.map((zip) => zip.name)).not.toContain("photo.jpg");
  });
});

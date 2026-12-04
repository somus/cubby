import {
  bufferedLimits,
  CORE,
  MAIL,
  MAX_BUFFERED,
  MAX_DRAFT_ATTACHMENTS,
  MAX_SEND_ATTACHMENTS,
  MAX_STREAMED,
} from "@cubby/jmap";
import { MAX_SEND_SIZE } from "@cubby/store";
import { describe, expect, test } from "vitest";

import { advertisedCapabilities } from "../../src/http/session";
import { maxSizeUpload } from "../../src/upload-limit";

const mail = (settings: Record<string, unknown>) =>
  advertisedCapabilities(settings, "https://mail.example.com", 0)
    .accountCapabilities[MAIL];

/** Octets of n bytes in base64, 76-character lines each ending CRLF. */
const encoded = (n: number) => {
  const chars = 4 * Math.ceil(n / 3);
  return chars + 2 * Math.ceil(chars / 76);
};

describe("maxSizeUpload server setting", () => {
  test.each([
    [{ maxSizeUpload: 200_000_000 }, 200_000_000],
    [{}, 100_000_000],
    [{ maxSizeUpload: 0 }, 100_000_000],
    [{ maxSizeUpload: -1 }, 100_000_000],
    [{ maxSizeUpload: 1.5 }, 100_000_000],
    [{ maxSizeUpload: "200000000" }, 100_000_000],
  ] as [Record<string, unknown>, number][])(
    "reads %j as %d",
    (settings, expected) => {
      expect(maxSizeUpload(settings)).toBe(expected);
    }
  );

  test.each([
    [
      { maxSizeUpload: -5 },
      100_000_000,
      MAX_BUFFERED,
      MAX_DRAFT_ATTACHMENTS,
      MAX_STREAMED,
    ],
    [
      { maxSizeUpload: 200_000_000 },
      200_000_000,
      MAX_BUFFERED,
      MAX_DRAFT_ATTACHMENTS,
      MAX_STREAMED,
    ],
    [{ maxSizeUpload: 1_000_000 }, 1_000_000, 1_000_000, 1_000_000, 1_000_000],
  ] as [Record<string, unknown>, number, number, number, number][])(
    "the Session advertises for %j the upload limit and the buffered limits the Account enforces",
    (settings, upload, blobSet, draft, imported) => {
      const { accountCapabilities, capabilities } = advertisedCapabilities(
        settings,
        "https://mail.example.com",
        0
      );
      expect(capabilities[CORE]).toMatchObject({ maxSizeUpload: upload });
      expect(accountCapabilities["urn:ietf:params:jmap:blob"]).toMatchObject({
        maxDataSources: 64,
        maxSizeBlobSet: blobSet,
        supportedTypeNames: ["Email", "Mailbox", "Thread"],
      });
      expect(accountCapabilities["urn:cubby:ext"]).toEqual({
        maxSizeAttachmentsPerDraft: draft,
        maxSizeImport: imported,
      });
      // The Account runs JMAP with bufferedLimits of the same setting (account-do.ts).
      expect(bufferedLimits(upload)).toEqual({
        maxSizeAttachmentsPerDraft: draft,
        maxSizeBlobSet: blobSet,
        maxSizeImport: imported,
      });
    }
  );

  test("maxSizeAttachmentsPerEmail is the send cap, never above maxSizeUpload", () => {
    // The exact maximum: it fits beside the 64 KiB reserve, and one byte more does not.
    const budget = MAX_SEND_SIZE - 64 * 1024;
    expect(encoded(MAX_SEND_ATTACHMENTS)).toBeLessThanOrEqual(budget);
    expect(encoded(MAX_SEND_ATTACHMENTS + 1)).toBeGreaterThan(budget);
    expect(MAX_SEND_ATTACHMENTS).toBe(3_771_468);
    expect(mail({})).toMatchObject({
      maxSizeAttachmentsPerEmail: MAX_SEND_ATTACHMENTS,
    });
    expect(mail({ maxSizeUpload: 1_000_000 })).toMatchObject({
      maxSizeAttachmentsPerEmail: 1_000_000,
    });
  });
});

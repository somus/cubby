import { Result } from "@cubby/result";
import { afterEach, describe, expect, it } from "vitest";

import { account, ok } from "./harness";
import type { Account } from "./harness";

const opened: Account[] = [];

afterEach(() => {
  for (const item of opened.splice(0)) {
    item.db.close();
  }
});

const setup = () => {
  const a = account();
  opened.push(a);
  a.db.run(
    "INSERT OR REPLACE INTO meta(key,value) VALUES ('settings_json', ?)",
    JSON.stringify({
      ...a.store.settings(),
      addresses: ["me@example.org"],
      sendingDomains: ["example.org"],
    })
  );
  const identity = a.store.createIdentity({ email: "me@example.org" }).unwrap();
  a.binding.outbound = {
    release: () => Promise.resolve(),
    reserve: () => Result.ok(),
  };
  return { a, identity };
};

const submit = async (a: Account, identityId: string, emailId: string) => {
  const response = await ok(a, "EmailSubmission/set", {
    create: {
      submission: {
        emailId,
        identityId,
        "urn:cubby:ext:linkLargeAttachments": true,
      },
    },
  });
  return (
    (response.created as Record<string, { id: string }>).submission?.id ?? ""
  );
};

describe("submission MIME rewriting", () => {
  it("preserves multipart content headers and non-boundary parameters", async () => {
    const { a, identity } = setup();
    a.binding.shareBaseUrl = "https://mail.example.org";
    a.binding.blobs = {
      ...a.blobs,
      copyToShare: () => Promise.resolve(),
    };
    const raw = [
      "From: me@example.org",
      "To: to@example.net",
      "Subject: related",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; x-root="kept"; boundary="outer"',
      "",
      "--outer",
      'Content-Type: multipart/related; type="text/html"; start="<root>"; boundary="related"',
      'Content-Disposition: inline; filename="bundle"',
      "Content-ID: <bundle>",
      "",
      "--related",
      "Content-Type: text/html; charset=utf-8",
      "Content-ID: <root>",
      "",
      "<p>See attachment.</p>",
      "--related--",
      "--outer",
      "Content-Type: application/octet-stream",
      'Content-Disposition: attachment; filename="large.bin"',
      "",
      "x".repeat(6 * 1024 * 1024),
      "--outer--",
      "",
    ].join("\r\n");
    const emailId = await a.deliverRaw(raw, [a.role("drafts")], ["$draft"]);

    const submissionId = await submit(a, identity, emailId);
    const submission = a.store.getSubmission(submissionId);
    const final = await a.blobs.read(`b${submission?.mimeHash ?? ""}`);
    const text = new TextDecoder().decode(final ?? new Uint8Array());

    expect(text).toMatch(
      /Content-Type: multipart\/mixed; x-root="kept"; boundary="cubby-/u
    );
    expect(text).toMatch(
      /Content-Type: multipart\/related; type="text\/html"; start="<root>"; boundary="cubby-/u
    );
    expect(text).toContain('Content-Disposition: inline; filename="bundle"');
    expect(text).toContain("Content-ID: <bundle>");
  });
});

describe("EmailSubmission sentAt sorting", () => {
  it("sorts sentAt by sendAt, whatever the Email's Date or existence", async () => {
    const { a, identity } = setup();
    a.db.run(
      "UPDATE meta SET value = json_set(value, '$.undoWindowSeconds', 30) WHERE key = 'settings_json'"
    );
    // The first submitted Email carries the later Date header.
    const laterDate = await a.deliverRaw(
      "From: me@example.org\r\nTo: to@example.net\r\nDate: Fri, 2 Oct 2026 00:00:00 +0000\r\n\r\nlater",
      [a.role("drafts")],
      ["$draft"]
    );
    const earlierDate = await a.deliverRaw(
      "From: me@example.org\r\nTo: to@example.net\r\nDate: Thu, 1 Oct 2026 00:00:00 +0000\r\n\r\nearlier",
      [a.role("drafts")],
      ["$draft"]
    );
    const first = await submit(a, identity, laterDate);
    const second = await submit(a, identity, earlierDate);
    a.db.run(
      "UPDATE submissions SET sendAt = sendAt + 1000 WHERE id = ?",
      Number(second)
    );
    const ascending = await ok(a, "EmailSubmission/query", {
      sort: [{ property: "sentAt" }],
    });
    expect(ascending.ids).toEqual([first, second]);
    a.store.destroyEmail(earlierDate).unwrap();
    const descending = await ok(a, "EmailSubmission/query", {
      sort: [{ isAscending: false, property: "sentAt" }],
    });
    expect(descending.ids).toEqual([second, first]);
    const bySendAt = await ok(a, "EmailSubmission/query", {
      sort: [{ isAscending: false, property: "sendAt" }],
    });
    expect(bySendAt.ids).toEqual(descending.ids);
  });
});

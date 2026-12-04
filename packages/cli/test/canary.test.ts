// The header-allowlist canary: own-domain addresses only, the headers it carries, and the
// provider's refusal reported as a failure.
import { describe, expect, test, vi } from "vitest";

import { headerCanary } from "../src/canary";
import type { Profile } from "../src/client";

const profile = {
  token: "app-password",
  url: "https://mail.example.test/",
} as Profile;
const OWN = ["example.test"];

const json = (body: unknown) => Promise.resolve(Response.json(body));

/** A JMAP server that answers each method, and records the uploaded message. */
const server = (smtpReply: string, delivered: string) => {
  const uploads: string[] = [];
  const fetcher = vi.fn((url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === "/.well-known/jmap") {
      return json({
        accounts: { a1: {} },
        capabilities: { "urn:ietf:params:jmap:core": { maxSizeUpload: 1000 } },
        downloadUrl: "https://mail.example.test/d",
      });
    }
    if (path.startsWith("/jmap/upload/")) {
      uploads.push(new TextDecoder().decode(init?.body as Uint8Array));
      return json({ blobId: "B1" });
    }
    const { methodCalls } = JSON.parse(String(init?.body)) as {
      methodCalls: [string, Record<string, unknown>, string][];
    };
    return json({
      methodResponses: methodCalls.map(([name, , id]) => {
        switch (name) {
          case "Identity/get": {
            return [
              name,
              { list: [{ email: "probe@example.test", id: "I1" }] },
              id,
            ];
          }
          case "Mailbox/get": {
            return [
              name,
              { list: [{ id: "M1", name: "Drafts", role: "drafts" }] },
              id,
            ];
          }
          case "EmailSubmission/set": {
            return [name, { created: { s: { id: "S1" } } }, id];
          }
          case "EmailSubmission/get": {
            return [
              name,
              {
                list: [
                  {
                    deliveryStatus: {
                      "canary@example.test": { delivered, smtpReply },
                    },
                  },
                ],
              },
              id,
            ];
          }
          default: {
            return [name, { created: { c: { id: "E1" } } }, id];
          }
        }
      }),
    });
  });
  return { fetcher, uploads };
};

const run = (fake: ReturnType<typeof server>, to = "canary@example.test") =>
  headerCanary(
    profile,
    "a1",
    { from: "probe@example.test", ownDomains: OWN, to },
    {
      fetch: fake.fetcher as unknown as typeof fetch,
      pollMs: 0,
      polls: 2,
      sleep: () => Promise.resolve(),
    }
  );

describe("header canary", () => {
  test("refuses an address outside the deployment's Domains before sending anything", async () => {
    const fake = server("250 2.0.0 Accepted for delivery", "queued");
    expect(await run(fake, "someone@gmail.example")).toMatchObject({
      error: { code: "invalidArguments" },
    });
    expect(fake.fetcher).not.toHaveBeenCalled();
  });

  test("reports an accepted send, having sent the headers SMTP clients add", async () => {
    const fake = server("250 2.0.0 Accepted for delivery", "queued");
    const report = await run(fake);
    expect(report.unwrap()).toMatchObject({
      headerNotAllowed: false,
      outcome: "accepted",
      submissionId: "S1",
    });
    for (const header of [
      "User-Agent:",
      "Disposition-Notification-To: <probe@example.test>",
      "Autocrypt: addr=probe@example.test",
      "Openpgp:",
      "Content-Language:",
      "TLS-Required: No",
    ]) {
      expect(fake.uploads[0]).toContain(header);
    }
  });

  test("fails with its own code when the provider had not answered", async () => {
    const fake = server("451 4.7.0 Sending rate limit exceeded", "queued");
    expect(await run(fake)).toMatchObject({
      error: { code: "canaryPending", details: { outcome: "pending" } },
    });
  });

  test("fails when Email Sending refused the headers", async () => {
    const fake = server(
      "554 5.6.0 Header not allowed (E_HEADER_NOT_ALLOWED)",
      "no"
    );
    expect(await run(fake)).toMatchObject({
      error: {
        code: "headerNotAllowed",
        details: { headerNotAllowed: true, outcome: "refused" },
      },
    });
  });
});

import { describe, expect, it } from "vitest";

import { parseDelivery } from "../src/index";
import { entity, utf8 } from "./fixtures/build";
import { CLOUDFLARE_HEADERS, fixture } from "./fixtures/corpus";

const parse = (raw: Uint8Array) =>
  parseDelivery(
    raw,
    { from: null, to: "a@b.example" },
    "h",
    "2026-10-13T00:00:00.000Z"
  );

describe("Authentication-Results", () => {
  it("trusts only the topmost mx.cloudflare.net header and ignores forged ones below", () => {
    const rec = parse(fixture("cloudflare").raw);
    expect(rec.auth).toEqual({
      cfSpamScore: 2,
      dkim: "pass",
      dkimDomains: ["sender.example"],
      dmarc: "pass",
      dmarcFrom: "sender.example",
      dmarcPolicy: "quarantine",
      remoteIp: "198.51.100.7",
      spf: "pass",
    });
  });

  it("does not read ARC-Authentication-Results or another authserv-id", () => {
    const raw = utf8(
      entity(
        [
          "ARC-Authentication-Results: i=1; mx.cloudflare.net; spf=pass smtp.mailfrom=a@b",
          "Authentication-Results: other.example; spf=pass smtp.mailfrom=a@b",
          "X-CF-SpamH-Score: 1",
          "Subject: none trusted",
        ],
        "x"
      )
    );
    expect(parse(raw).auth).toBeNull();
  });

  it("is case-insensitive on the authserv-id and tolerates a version and comments", () => {
    const raw = utf8(
      entity(
        [
          "Authentication-Results: (cf) MX.Cloudflare.NET 1; spf=softfail (not permitted; really) smtp.mailfrom=x@y;",
          ' dkim=fail (bad sig) header.d=a.example; dkim=neutral header.i="@b.example"; dmarc=fail header.from=y policy.dmarc=REJECT',
        ],
        "x"
      )
    );
    expect(parse(raw).auth).toEqual({
      cfSpamScore: null,
      dkim: "fail",
      dkimDomains: [],
      dmarc: "fail",
      dmarcFrom: "y",
      dmarcPolicy: "reject",
      remoteIp: null,
      spf: "softfail",
    });
  });

  it("prefers the smtp.mailfrom SPF result over the helo one", () => {
    const raw = utf8(entity([...CLOUDFLARE_HEADERS, "Subject: x"], "x"));
    expect(parse(raw).auth?.spf).toBe("pass");
  });

  it("collects passing DKIM domains from header.d or header.i", () => {
    const raw = utf8(
      entity(
        [
          "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=A.example; dkim=pass header.i=@b.example; dkim=fail header.d=c.example",
        ],
        "x"
      )
    );
    const { auth } = parse(raw);
    expect(auth?.dkim).toBe("pass");
    expect(auth?.dkimDomains).toEqual(["a.example", "b.example"]);
  });
});

const TRUSTED =
  "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=a@b";
const score = (headers: string[]): number | null | undefined =>
  parse(utf8(entity(headers, "x"))).auth?.cfSpamScore;

describe("X-CF-SpamH-Score and trustAuth", () => {
  it("reads a single digit 0 to 5 from the Cloudflare block", () => {
    expect(score([TRUSTED, "X-CF-SpamH-Score: 3", "From: a@b"])).toBe(3);
    expect(score([TRUSTED, "Received-SPF: pass", "X-CF-SpamH-Score: 0"])).toBe(
      0
    );
  });

  it("rejects malformed scores", () => {
    expect(score([TRUSTED, "X-CF-SpamH-Score: 7"])).toBeNull();
    expect(score([TRUSTED, "X-CF-SpamH-Score: 2.5"])).toBeNull();
    expect(score([TRUSTED, "X-CF-SpamH-Score: 1e0"])).toBeNull();
  });

  it("ignores a score above the trusted header or among the sender's headers", () => {
    expect(score(["X-CF-SpamH-Score: 1", TRUSTED, "From: a@b"])).toBeNull();
    expect(score([TRUSTED, "From: a@b", "X-CF-SpamH-Score: 0"])).toBeNull();
  });

  it("stops at a Received line not stamped by cloudflare-email.net", () => {
    expect(
      score([
        TRUSTED,
        "Received: from evil.example by mail.sender.example; Tue, 13 Oct 2026",
        "X-CF-SpamH-Score: 0",
      ])
    ).toBeNull();
    expect(
      score([
        TRUSTED,
        "Received: from x by cloudflare-email.net (cloudflare) id 1",
        "X-CF-SpamH-Score: 4",
      ])
    ).toBe(4);
  });

  it("stops at a second Authentication-Results", () => {
    expect(
      score([
        TRUSTED,
        "Authentication-Results: other.example; spf=pass",
        "X-CF-SpamH-Score: 0",
      ])
    ).toBeNull();
  });

  it("never trusts authentication headers when trustAuth is false", () => {
    const rec = parseDelivery(
      fixture("cloudflare").raw,
      { from: null, to: "a@b.example" },
      "h",
      "2026-10-13T00:00:00.000Z",
      { trustAuth: false }
    );
    expect(rec.auth).toBeNull();
  });
});

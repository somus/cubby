import type { BlobAccess } from "@cubby/jmap";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  prepareSend,
  SEND_BACKOFF,
  sendRecipients,
} from "../../src/account/send";
import type { SendHooks, SendPayload } from "../../src/account/send";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const providerError = (code: string): Error & { code: string } =>
  Object.assign(new Error(code), { code });

const blobAccess = (
  messages: Readonly<Record<string, string>>
): BlobAccess => ({
  read: (blobId) =>
    Promise.resolve(
      messages[blobId] === undefined ? null : encoder.encode(messages[blobId])
    ),
  readRange: () => Promise.resolve(null),
  storeMessage: () => Promise.reject(new Error("not used")),
});

const hooks = (
  send: SendHooks["send"],
  options: {
    attempts?: string[];
    events?: string[];
    suppressed?: ReadonlySet<string>;
  } = {}
): SendHooks => {
  const events = options.events ?? [];
  return {
    accepted: (recipient, providerId) => {
      events.push(`accepted:${recipient}:${providerId}`);
    },
    attempted: (outcome, code) => {
      options.attempts?.push(`${outcome}:${code}`);
    },
    checkpoint: (payload) => {
      const sent = Object.keys(payload.providerIds ?? {}).join(",");
      events.push(`checkpoint:${sent}`);
    },
    failed: (recipient, code) => {
      events.push(`failed:${recipient}:${code}`);
    },
    send,
    suppressed: (recipient) => options.suppressed?.has(recipient) ?? false,
  };
};

describe("sendRecipients", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(0);
  });
  afterEach(() => vi.restoreAllMocks());

  it("starts a retry delay when the provider attempt finishes", async () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const payload: SendPayload = {
      mailFrom: "sender@example.org",
      recipients: ["retry@example.com"],
    };
    const send = vi.fn(() => {
      now += 5000;
      return Promise.reject(providerError("E_RATE_LIMIT_EXCEEDED"));
    });
    expect(
      await sendRecipients(payload, encoder.encode("raw"), hooks(send), now)
    ).toBe(60_000);
    expect(payload.nextAt).toEqual({ "retry@example.com": 66_000 });
  });
  it("makes progress past accepted and waiting recipients even when preparation exhausted the slice", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const send = vi.fn((_: string, recipient: string) =>
      Promise.resolve({ messageId: `provider-${recipient}` })
    );
    const payload: SendPayload = {
      mailFrom: "sender@example.org",
      nextAt: { "waiting@example.com": 60_000 },
      providerIds: { "accepted@example.com": "provider-accepted" },
      recipients: [
        "accepted@example.com",
        "waiting@example.com",
        "first@example.com",
        "last@example.com",
      ],
    };
    try {
      const sendHooks = hooks(send);
      expect(
        await sendRecipients(payload, encoder.encode("raw"), sendHooks, 0, 0)
      ).toBe(0);
      expect(send.mock.calls.map((call) => call[1])).toEqual([
        "first@example.com",
      ]);
      expect(
        await sendRecipients(payload, encoder.encode("raw"), sendHooks, 0, 0)
      ).toBe(59_000);
      expect(send.mock.calls.map((call) => call[1])).toEqual([
        "first@example.com",
        "last@example.com",
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["suppressed", "permanent", "transient"])(
    "checkpoints a %s result before yielding without spending another attempt",
    async (outcome) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
      const send = vi.fn(() =>
        Promise.reject(
          providerError(
            outcome === "permanent"
              ? "E_SENDER_NOT_VERIFIED"
              : "E_RATE_LIMIT_EXCEEDED"
          )
        )
      );
      const events: string[] = [];
      const payload: SendPayload = {
        mailFrom: "sender@example.org",
        recipients: ["first@example.com", "second@example.com"],
      };
      try {
        const sendHooks = hooks(send, {
          events,
          suppressed: new Set(
            outcome === "suppressed" ? ["first@example.com"] : []
          ),
        });
        expect(
          await sendRecipients(payload, encoder.encode("raw"), sendHooks, 0, 0)
        ).toBe(0);
        expect(events.at(-1)).toBe("checkpoint:");
        expect(Object.keys(payload.statuses ?? {})).toEqual([
          "first@example.com",
        ]);
        expect(send).toHaveBeenCalledTimes(outcome === "suppressed" ? 0 : 1);
        expect(payload.attempts?.["second@example.com"]).toBeUndefined();
      } finally {
        clock.mockRestore();
      }
    }
  );

  it("checkpoints each accepted recipient and skips it on retry", async () => {
    const events: string[] = [];
    let secondAttempts = 0;
    const send = vi.fn((_: string, recipient: string) => {
      events.push(`send:${recipient}`);
      if (recipient === "second@example.com" && secondAttempts === 0) {
        secondAttempts += 1;
        return Promise.reject(providerError("E_RATE_LIMIT_EXCEEDED"));
      }
      return Promise.resolve({ messageId: `provider-${recipient}` });
    });
    const payload: SendPayload = {
      mailFrom: "sender@example.org",
      recipients: ["first@example.com", "second@example.com"],
    };
    const attempts: string[] = [];
    const sendHooks = hooks(send, { attempts, events });

    expect(
      await sendRecipients(payload, encoder.encode("raw"), sendHooks, 0)
    ).toBe(SEND_BACKOFF[0]);
    expect(attempts).toEqual([
      "accepted:250",
      "transient:E_RATE_LIMIT_EXCEEDED",
    ]);
    expect(events.indexOf("checkpoint:first@example.com")).toBeLessThan(
      events.indexOf("send:second@example.com")
    );
    expect(payload.providerIds).toEqual({
      "first@example.com": "provider-first@example.com",
    });

    events.length = 0;
    // Before its retry time the recipient is not attempted again.
    vi.spyOn(Date, "now").mockReturnValue(30_000);
    expect(
      await sendRecipients(payload, encoder.encode("raw"), sendHooks, 30_000)
    ).toBe(SEND_BACKOFF[0] - 30_000);
    expect(send).toHaveBeenCalledTimes(2);
    vi.spyOn(Date, "now").mockReturnValue(SEND_BACKOFF[0]);
    expect(
      await sendRecipients(
        payload,
        encoder.encode("raw"),
        sendHooks,
        SEND_BACKOFF[0]
      )
    ).toBeNull();
    expect(send.mock.calls.map((call) => call[1])).toEqual([
      "first@example.com",
      "second@example.com",
      "second@example.com",
    ]);
    expect(events).not.toContain("send:first@example.com");
    expect(payload.providerIds).toEqual({
      "first@example.com": "provider-first@example.com",
      "second@example.com": "provider-second@example.com",
    });
  });

  it("never sends suppressed recipients and classifies permanent and unknown errors", async () => {
    const events: string[] = [];
    const attempts: string[] = [];
    const send = vi.fn((_: string, recipient: string) => {
      if (recipient === "permanent@example.com") {
        return Promise.reject(providerError("E_SENDER_NOT_VERIFIED"));
      }
      return Promise.reject(
        new Error("provider response may contain private data")
      );
    });
    const payload: SendPayload = {
      mailFrom: "sender@example.org",
      recipients: [
        "suppressed@example.com",
        "permanent@example.com",
        "unknown@example.com",
      ],
    };

    const retry = await sendRecipients(
      payload,
      encoder.encode("raw"),
      hooks(send, {
        attempts,
        events,
        suppressed: new Set(["suppressed@example.com"]),
      }),
      0
    );

    expect(retry).toBe(SEND_BACKOFF[0]);
    expect(send.mock.calls.map((call) => call[1])).toEqual([
      "permanent@example.com",
      "unknown@example.com",
    ]);
    expect(payload.statuses).toMatchObject({
      "permanent@example.com": {
        delivered: "no",
        smtpReply: "550 5.7.1 Sender not verified (E_SENDER_NOT_VERIFIED)",
      },
      "suppressed@example.com": {
        delivered: "no",
        smtpReply: "550 5.7.1 Recipient suppressed (E_RECIPIENT_SUPPRESSED)",
      },
      "unknown@example.com": {
        delivered: "queued",
        smtpReply: "451 4.3.0 Sending provider error (E_INTERNAL_SERVER_ERROR)",
      },
    });
    // RFC 8621 §7's synthetic form: reply code, enhanced status code, text.
    for (const status of Object.values(payload.statuses ?? {})) {
      expect(status.smtpReply).toMatch(
        /^[245]\d\d [245]\.\d{1,3}\.\d{1,3} \S/u
      );
    }
    expect(events).not.toContain(
      "failed:suppressed@example.com:E_RECIPIENT_SUPPRESSED"
    );
    expect(events).toContain(
      "failed:permanent@example.com:E_SENDER_NOT_VERIFIED"
    );
    // Only provider attempts are counted: the suppressed recipient made none.
    expect(attempts).toEqual([
      "permanent:E_SENDER_NOT_VERIFIED",
      "transient:E_INTERNAL_SERVER_ERROR",
    ]);
  });

  it("uses all five retry delays, then makes the sixth failure permanent", async () => {
    const events: string[] = [];
    const send = vi.fn(() =>
      Promise.reject(providerError("E_DAILY_LIMIT_EXCEEDED"))
    );
    const payload: SendPayload = {
      mailFrom: "sender@example.org",
      recipients: ["retry@example.com"],
    };
    const sendHooks = hooks(send, { events });

    const delays: (number | null)[] = [];
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    /* eslint-disable no-await-in-loop -- each iteration models the next durable alarm */
    for (let attempt = 0; attempt <= SEND_BACKOFF.length; attempt += 1) {
      const delay = await sendRecipients(
        payload,
        encoder.encode("raw"),
        sendHooks,
        now
      );
      delays.push(delay);
      now += delay ?? 0;
    }
    /* eslint-enable no-await-in-loop */

    expect(delays).toEqual([...SEND_BACKOFF, null]);
    expect(now).toBe(SEND_BACKOFF.reduce((sum, delay) => sum + delay, 0));
    expect(payload.attempts).toEqual({ "retry@example.com": 6 });
    expect(payload.statuses?.["retry@example.com"]).toMatchObject({
      delivered: "no",
      smtpReply:
        "554 5.4.7 Delivery time expired: daily sending limit exceeded (E_DAILY_LIMIT_EXCEEDED)",
    });
    expect(events.at(-2)).toBe(
      "failed:retry@example.com:E_DAILY_LIMIT_EXCEEDED"
    );
    expect(send).toHaveBeenCalledTimes(6);
  });

  it("keeps each recipient on its own schedule and re-arms at the earliest", async () => {
    let failFirst = true;
    const send = vi.fn((_: string, recipient: string) => {
      if (recipient === "early@example.com" && failFirst) {
        return Promise.reject(providerError("E_RATE_LIMIT_EXCEEDED"));
      }
      if (recipient === "late@example.com") {
        return Promise.reject(providerError("E_RATE_LIMIT_EXCEEDED"));
      }
      return Promise.resolve({ messageId: `provider-${recipient}` });
    });
    const payload: SendPayload = {
      attempts: { "late@example.com": 2 },
      mailFrom: "sender@example.org",
      recipients: ["early@example.com", "late@example.com"],
    };
    const sendHooks = hooks(send);
    // early fails its first attempt (1 min); late fails its third (30 min).
    expect(
      await sendRecipients(payload, encoder.encode("raw"), sendHooks, 0)
    ).toBe(SEND_BACKOFF[0]);
    expect(payload.nextAt).toEqual({
      "early@example.com": SEND_BACKOFF[0],
      "late@example.com": SEND_BACKOFF[2],
    });
    failFirst = false;
    vi.spyOn(Date, "now").mockReturnValue(SEND_BACKOFF[0]);
    expect(
      await sendRecipients(
        payload,
        encoder.encode("raw"),
        sendHooks,
        SEND_BACKOFF[0]
      )
    ).toBe(SEND_BACKOFF[2] - SEND_BACKOFF[0]);
    expect(send.mock.calls.map((call) => call[1])).toEqual([
      "early@example.com",
      "late@example.com",
      "early@example.com",
    ]);
  });
});

describe("prepareSend", () => {
  const stored = [
    "Return-Path: <bounce@example.net>",
    "Received: private hop",
    "DKIM-Signature: old",
    "ARC-Seal: old",
    "Feedback-ID: old",
    "CFBL-Trace: old",
    "From: sender@example.org",
    "To: visible@example.net",
    "Bcc: hidden@example.net",
    "Message-ID: <stored@example.org>",
    "Date: Tue, 13 Oct 2026 10:00:00 +0000",
    "Subject: kept",
    "",
    "body",
    "",
  ].join("\r\n");

  it("strips Bcc and platform-controlled headers from stored MIME", async () => {
    const raw = await prepareSend(
      {
        blobHash: "hash",
        mailFrom: "sender@example.org",
        recipients: ["visible@example.net"],
      },
      blobAccess({ bhash: stored })
    );
    const text = decoder.decode(raw);

    expect(text).not.toMatch(
      /^(?:Bcc|Return-Path|Received|DKIM-Signature|ARC-Seal|Feedback-ID|CFBL-Trace):/gmu
    );
    expect(text).toContain("Message-ID: <stored@example.org>\r\n");
    expect(text).toContain("Subject: kept\r\n");
    expect(text.endsWith("\r\n\r\nbody\r\n")).toBe(true);
  });

  it("adds the redirect loop marker while applying the same stripping", async () => {
    const raw = await prepareSend(
      {
        blobHash: "hash",
        kind: "redirect",
        mailFrom: "sender@example.org",
        recipients: ["forward@example.net"],
      },
      blobAccess({ bhash: stored })
    );
    const text = decoder.decode(raw);

    expect(text.startsWith("X-Cubby-Redirect: cubby\r\n")).toBe(true);
    expect(text).not.toContain("Bcc: hidden@example.net");
  });

  it("strips a Bcc behind a byte order mark from a redirect", async () => {
    const raw = await prepareSend(
      {
        blobHash: "hash",
        kind: "redirect",
        mailFrom: "sender@example.org",
        recipients: ["forward@example.net"],
      },
      blobAccess({ bhash: `\uFEFF${stored}` })
    );
    const text = decoder.decode(raw);

    expect(text).not.toContain("hidden@example.net");
    expect(text).not.toContain("\uFEFF");
    expect(
      text.startsWith(
        "X-Cubby-Redirect: cubby\r\nFrom: sender@example.org\r\nTo: visible@example.net\r\n"
      )
    ).toBe(true);
  });

  it("uses a vacation MIME entity's Content fields and body without accepting outer headers", async () => {
    const raw = await prepareSend(
      {
        email: {
          bcc: [{ email: "outer-hidden@example.net", name: null }],
          bodyValues: { text: { value: "placeholder" } },
          from: [{ email: "vacation@example.org", name: "Vacation" }],
          subject: "Automatic reply",
          textBody: [{ partId: "text", type: "text/plain" }],
          to: [{ email: "sender@example.net", name: null }],
        },
        kind: "vacation",
        mailFrom: "vacation@example.org",
        mimeEntity: [
          "From: injected@example.net",
          "Bcc: injected-hidden@example.net",
          "Subject: injected subject",
          "Content-Type: text/html; charset=utf-8",
          "Content-Transfer-Encoding: quoted-printable",
          "Content-Disposition: inline",
          "",
          "<p>Gone =C3=BC</p>",
          "",
        ].join("\r\n"),
        recipients: ["sender@example.net"],
      },
      blobAccess({})
    );
    const text = decoder.decode(raw);

    expect(text).toContain('From: "Vacation" <vacation@example.org>\r\n');
    expect(text).toContain("Subject: Automatic reply\r\n");
    expect(text).toContain("Content-Type: text/html; charset=utf-8\r\n");
    expect(text).toContain("Content-Transfer-Encoding: quoted-printable\r\n");
    expect(text).toContain("Content-Disposition: inline\r\n");
    expect(text).not.toContain("injected@example.net");
    expect(text).not.toContain("injected-hidden@example.net");
    expect(text).not.toContain("outer-hidden@example.net");
    expect(text).not.toContain("injected subject");
    expect(text).not.toContain("placeholder");
    expect(text.endsWith("\r\n\r\n<p>Gone =C3=BC</p>\r\n")).toBe(true);
  });

  describe("an MDN", () => {
    const mdn: NonNullable<SendPayload["mdn"]> = {
      disposition: {
        actionMode: "manual-action",
        sendingMode: "mdn-sent-manually",
        type: "displayed",
      },
      extensionFields: null,
      finalRecipient: "rfc822;me@example.org",
      from: { email: "me@example.org", name: "Me" },
      includeOriginalMessage: false,
      originalMessageId: "<orig@example.net>",
      originalRecipient: null,
      reportingUA: null,
      subject: "Read: hello",
      textBody: "Displayed.",
      to: "joe@example.net",
    };
    const original = encoder.encode(
      "From: joe@example.net\nSubject: hello\nDisposition-Notification-To: joe@example.net\n\nsecret body\n"
    );
    const ranged: BlobAccess = {
      read: () => Promise.reject(new Error("reads only a range")),
      readRange: (hash, offset, length) =>
        Promise.resolve(
          hash === "orig" ? original.subarray(offset, offset + length) : null
        ),
      storeMessage: () => Promise.reject(new Error("not used")),
    };
    const payload = (
      overrides: Partial<NonNullable<SendPayload["mdn"]>> = {}
    ): SendPayload => ({
      kind: "mdn",
      mailFrom: "me@example.org",
      mdn: { ...mdn, ...overrides },
      originalHash: "orig",
      recipients: ["joe@example.net"],
      reserved: true,
    });

    it("is a 7bit multipart/report From the Identity, with a Message-ID and Date of its own", async () => {
      const text = decoder.decode(await prepareSend(payload(), ranged));
      expect(text).toMatch(
        /^From: "Me" <me@example.org>\r\nTo: <joe@example.net>\r\n/u
      );
      expect(text).toContain("report-type=disposition-notification");
      expect(text).toContain(
        "Disposition: manual-action/MDN-sent-manually; displayed\r\n"
      );
      expect(text).toMatch(/\r\nMessage-ID: <[\w-]+@example.org>\r\n/u);
      expect(text).toMatch(/\r\nDate: /u);
      expect(text).not.toContain("Disposition-Notification-To");
      expect(text).not.toContain("text/rfc822-headers");
    });

    it("returns the original's header only, read in one range, when asked", async () => {
      const text = decoder.decode(
        await prepareSend(payload({ includeOriginalMessage: true }), ranged)
      );
      expect(text).toContain(
        "Content-Type: text/rfc822-headers\r\nContent-Transfer-Encoding: 7bit\r\n\r\nFrom: joe@example.net\r\nSubject: hello\r\nDisposition-Notification-To: joe@example.net\r\n"
      );
      expect(text).not.toContain("secret body");
      // The original is gone: the MDN goes without it.
      const gone = decoder.decode(
        await prepareSend(
          {
            ...payload({ includeOriginalMessage: true }),
            originalHash: "gone",
          },
          ranged
        )
      );
      expect(gone).not.toContain("text/rfc822-headers");
    });
  });

  it("builds an iMIP message user-initiated: no Auto-Submitted, a Message-ID and Date of its own", async () => {
    const text = decoder.decode(
      await prepareSend(
        {
          itip: {
            calendar: "BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nEND:VCALENDAR\r\n",
            from: { email: "me@example.org", name: "Me" },
            method: "REPLY",
            subject: "Accepted: Planning",
            text: "Planning\n",
            to: ["boss@example.net"],
          },
          kind: "itip",
          mailFrom: "me@example.org",
          recipients: ["boss@example.net"],
        },
        blobAccess({})
      )
    );
    expect(text).toMatch(
      /^From: "Me" <me@example.org>\r\nTo: <boss@example.net>\r\nSubject: Accepted: Planning\r\n/u
    );
    expect(text).toContain("multipart/alternative");
    expect(text).toContain(
      "Content-Type: text/calendar; method=REPLY; charset=UTF-8"
    );
    expect(text).toMatch(/\r\nMessage-ID: <[\w-]+@example.org>\r\n/u);
    expect(text).not.toContain("Auto-Submitted");
  });
});

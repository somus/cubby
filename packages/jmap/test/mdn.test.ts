// MDN/send (RFC 9007 §2.1): the store's policy answered as SetErrors, the job it queues, the
// `sent` properties and the implicit Email/set.
import { buildMdn } from "@cubby/mime";
import type { MdnMessage } from "@cubby/mime";
import { Result } from "@cubby/result";
import { verifyInvariants } from "@cubby/store";
import { afterEach, describe, expect, it } from "vitest";

import { CAPABILITIES } from "../src/index";
import { MDN } from "../src/mail/mdn";
import { account, request, USING } from "./harness";
import type { Account, Call } from "./harness";

const opened: Account[] = [];
afterEach(() => {
  for (const a of opened.splice(0)) {
    a.db.close();
  }
});

const setup = (role: "admin" | "member" | "reader" = "admin") => {
  const a = account("a1", role);
  opened.push(a);
  a.db.run(
    "INSERT OR REPLACE INTO meta(key,value) VALUES ('settings_json', ?)",
    JSON.stringify({
      ...a.store.settings(),
      addresses: ["me@example.org", "alias@example.org"],
      sendingDomains: ["example.org"],
    })
  );
  const identityId = a.store
    .createIdentity({ email: "me@example.org", name: "Me" })
    .unwrap();
  const reservations: [string, number][] = [];
  const releases: [string, number][] = [];
  a.binding.outbound = {
    release: (domain, count) => {
      releases.push([domain, count]);
    },
    reserve: (domain, count) => {
      reservations.push([domain, count]);
      return Result.ok({ day: "2026-10-01" });
    },
  };
  return { a, identityId, releases, reservations };
};

let messages = 0;
/** A received message, unique, so no two are one Email (E1). */
const received = (
  a: Account,
  headers = "Disposition-Notification-To: Joe <joe@example.net>\r\n",
  mailboxIds?: string[],
  keywords?: string[]
) => {
  messages += 1;
  return a.deliverRaw(
    `From: Joe <joe@example.net>\r\nTo: me@example.org\r\nSubject: World domination\r\nMessage-ID: <orig@example.net>\r\nX-Count: ${messages}\r\n${headers}\r\nhello\r\n`,
    mailboxIds,
    keywords
  );
};

const DISPLAYED = {
  actionMode: "manual-action",
  sendingMode: "mdn-sent-manually",
  type: "displayed",
};

const send = async (
  a: Account,
  identityId: string,
  mdn: Record<string, unknown>,
  options: {
    update?: Record<string, unknown> | null;
    using?: string[];
  } = {}
) => {
  const update =
    options.update === undefined
      ? { "#k1": { "keywords/$mdnsent": true } }
      : options.update;
  const calls: Call[] = [
    [
      "MDN/send",
      {
        accountId: a.id,
        identityId,
        send: { k1: { disposition: DISPLAYED, ...mdn } },
        ...(update === null ? {} : { onSuccessUpdateEmail: update }),
      },
      "0",
    ],
  ];
  const response = await request(a, calls, {
    using: options.using ?? [...USING, MDN],
  });
  return response.methodResponses;
};

const notSent = (responses: Awaited<ReturnType<typeof send>>) => {
  const [first] = responses;
  return (first?.[1].notSent as Record<string, { type: string }> | null)?.k1
    ?.type;
};

const sendJobs = (a: Account) =>
  a.db
    .exec<{ payloadJson: string }>(
      "SELECT payloadJson FROM jobs WHERE kind = 'send'"
    )
    .map((row) => JSON.parse(row.payloadJson) as Record<string, unknown>);

describe("MDN/send", () => {
  it("queues a reserved MDN to the one requester, answers what it set, and sets $mdnsent", async () => {
    const { a, identityId, reservations } = setup();
    const emailId = await received(a);
    const responses = await send(a, identityId, {
      forEmailId: emailId,
      reportingUA: "joes-pc.cs.example.com; Foomail 97.1",
    });
    expect(responses.map(([name]) => name)).toEqual(["MDN/send", "Email/set"]);
    expect(responses[0]?.[1]).toEqual({
      accountId: a.id,
      notSent: null,
      sent: {
        k1: {
          error: null,
          extensionFields: null,
          finalRecipient: "rfc822;me@example.org",
          includeOriginalMessage: false,
          mdnGateway: null,
          originalMessageId: "<orig@example.net>",
          originalRecipient: null,
          subject: "Read: World domination",
          textBody:
            'The message you sent to me@example.org with the subject "World domination" was displayed on the recipient\'s screen. There is no guarantee it has been read or understood.\n',
        },
      },
    });
    expect(responses[1]?.[1]).toMatchObject({
      updated: { [emailId]: null },
    });
    expect(a.store.getEmail(emailId)?.keywords).toContain("$mdnsent");
    expect(reservations).toEqual([["example.org", 1]]);
    expect(sendJobs(a)).toEqual([
      {
        kind: "mdn",
        mailFrom: "me@example.org",
        mdn: {
          disposition: DISPLAYED,
          extensionFields: null,
          finalRecipient: "rfc822;me@example.org",
          from: { email: "me@example.org", name: "Me" },
          includeOriginalMessage: false,
          originalMessageId: "<orig@example.net>",
          originalRecipient: null,
          reportingUA: "joes-pc.cs.example.com; Foomail 97.1",
          subject: "Read: World domination",
          textBody: expect.stringContaining("was displayed"),
          to: "joe@example.net",
        },
        originalHash: a.store.getEmail(emailId)?.blobHash,
        recipients: ["joe@example.net"],
        reservationDay: "2026-10-01",
        reserved: true,
      },
    ]);
    expect(verifyInvariants(a.db)).toEqual([]);
  });

  it("refuses a second MDN, junk, a report and a message that asks for none or for two", async () => {
    const { a, identityId, reservations } = setup();
    const once = await received(a);
    await send(a, identityId, { forEmailId: once });
    expect(notSent(await send(a, identityId, { forEmailId: once }))).toBe(
      "mdnAlreadySent"
    );
    const cases: [string, Promise<string>][] = [
      ["notFound", received(a, "")],
      [
        "notFound",
        received(
          a,
          "Disposition-Notification-To: a@example.net, b@example.net\r\n"
        ),
      ],
      ["forbidden", received(a, undefined, [a.role("junk")])],
      ["forbidden", received(a, undefined, undefined, ["$junk"])],
      [
        "forbidden",
        received(
          a,
          "Disposition-Notification-To: joe@example.net\r\nContent-Type: multipart/report; report-type=disposition-notification; boundary=b\r\n"
        ),
      ],
    ];
    for (const [type, pending] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one Email at a time
      const emailId = await pending;
      // oxlint-disable-next-line no-await-in-loop -- one Email at a time
      expect(notSent(await send(a, identityId, { forEmailId: emailId }))).toBe(
        type
      );
    }
    expect(notSent(await send(a, identityId, { forEmailId: "999" }))).toBe(
      "notFound"
    );
    // Nothing refused before the reservation reserved anything.
    expect(reservations).toHaveLength(1);
  });

  it("refuses a send that does not set $mdnsent, releasing what it reserved", async () => {
    const { a, identityId, releases } = setup();
    const emailId = await received(a);
    expect(
      notSent(
        await send(a, identityId, { forEmailId: emailId }, { update: null })
      )
    ).toBe("invalidProperties");
    expect(
      notSent(
        await send(
          a,
          identityId,
          { forEmailId: emailId },
          { update: { "#k1": { "keywords/$seen": true } } }
        )
      )
    ).toBe("invalidProperties");
    expect(releases).toEqual([["example.org", 1]]);
    expect(sendJobs(a)).toEqual([]);
  });

  it("refuses server-set properties and the RFC sample's extension key", async () => {
    const { a, identityId } = setup();
    const emailId = await received(a);
    for (const extra of [
      { extension: { "EXTENSION-EXAMPLE": "example.com" } },
      { mdnGateway: "dns;gw.example" },
      { originalMessageId: "<x@y>" },
      { reportingUA: "Foomail\r\nBcc: evil@example.net" },
      { extensionFields: { "Final-Recipient": "rfc822;x@y" } },
      { disposition: { ...DISPLAYED, type: "read" } },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one case at a time
      const responses = await send(a, identityId, {
        forEmailId: emailId,
        ...extra,
      });
      expect(notSent(responses), JSON.stringify(extra)).toBe(
        "invalidProperties"
      );
    }
  });

  it("takes a finalRecipient the Identity may use and refuses any other", async () => {
    const { a, identityId } = setup();
    const ok = await send(a, identityId, {
      finalRecipient: "rfc822; alias@example.org",
      forEmailId: await received(a),
    });
    const sent = ok[0]?.[1].sent as Record<string, Record<string, unknown>>;
    expect(sent.k1).not.toHaveProperty("finalRecipient");
    expect(
      notSent(
        await send(a, identityId, {
          finalRecipient: "rfc822; someone@example.com",
          forEmailId: await received(a),
        })
      )
    ).toBe("forbiddenFrom");
  });

  it("is refused to a reader, without the Mail capability, and for an unknown Identity", async () => {
    const reader = setup("reader");
    const emailId = await received(reader.a);
    const [refused] = await send(reader.a, reader.identityId, {
      forEmailId: emailId,
    });
    expect(refused?.[1]).toMatchObject({ type: "accountReadOnly" });
    const { a, identityId } = setup();
    const id = await received(a);
    const [noMail] = await send(
      a,
      identityId,
      { forEmailId: id },
      { using: ["urn:ietf:params:jmap:core", MDN] }
    );
    expect(noMail?.[1]).toMatchObject({ type: "unknownMethod" });
    const [unknown] = await send(a, "999", { forEmailId: id });
    expect(unknown?.[1]).toMatchObject({ type: "invalidArguments" });
  });

  it("is a capability of the package, so a Session advertises it", () => {
    expect(CAPABILITIES.has(MDN)).toBe(true);
  });
});

/** An MDN for `<orig@example.net>`, with a returned original padded by `pad` bytes. */
const report = (pad = 0, messageId = "orig@example.net") =>
  [
    "From: joe@example.net",
    "Subject: Read: World domination",
    "Content-Type: multipart/report; report-type=disposition-notification; boundary=b",
    "",
    "--b",
    "Content-Type: text/plain",
    "",
    "Displayed.",
    "--b",
    "Content-Type: message/disposition-notification",
    "",
    "Final-Recipient: rfc822;joe@example.net",
    `Original-Message-ID: <${messageId}>`,
    "Disposition: Manual-Action/MDN-Sent-Manually; Displayed",
    "--b",
    "Content-Type: message/rfc822",
    "",
    `Subject: original\r\n\r\n${"x".repeat(pad)}`,
    "--b--",
    "",
  ].join("\r\n");

const parseCall = async (a: Account, blobIds: string[]) => {
  const response = await request(
    a,
    [["MDN/parse", { accountId: a.id, blobIds }, "0"]],
    {
      using: [...USING, MDN],
    }
  );
  return response.methodResponses[0];
};

const parse = async (a: Account, blobIds: string[]) => {
  const response = await parseCall(a, blobIds);
  return response?.[1] as Record<string, unknown>;
};

describe("MDN/parse", () => {
  it("parses an MDN, names the Email its Original-Message-ID names, and answers null for empty lists", async () => {
    const { a } = setup();
    const emailId = await received(a);
    const blobId = a.recordUpload(report());
    expect(await parse(a, [blobId])).toEqual({
      accountId: a.id,
      notFound: null,
      notParsable: null,
      parsed: {
        [blobId]: {
          disposition: DISPLAYED,
          error: null,
          extensionFields: null,
          finalRecipient: "rfc822;joe@example.net",
          forEmailId: emailId,
          includeOriginalMessage: true,
          mdnGateway: null,
          originalMessageId: "<orig@example.net>",
          originalRecipient: null,
          reportingUA: null,
          subject: "Read: World domination",
          textBody: "Displayed.",
        },
      },
    });
  });

  it("answers notFound for unknown or malformed ids and notParsable for anything but an MDN", async () => {
    const { a } = setup();
    const text = a.recordUpload("This is not an MDN.\r\n");
    expect(await parse(a, ["nonexistent-blob-id", "u999", text])).toMatchObject(
      {
        notFound: ["nonexistent-blob-id", "u999"],
        notParsable: [text],
        parsed: null,
      }
    );
  });

  it("leaves forEmailId null when no Email or several have the Message-ID", async () => {
    const { a } = setup();
    await received(a);
    await received(a);
    const blobId = a.recordUpload(report());
    const other = a.recordUpload(report(0, "nobody@example.net"));
    const result = await parse(a, [blobId, other]);
    const parsed = result.parsed as Record<string, { forEmailId: unknown }>;
    expect(parsed[blobId]?.forEmailId).toBeNull();
    expect(parsed[other]?.forEmailId).toBeNull();
  });

  it("reads the first MiB of a large blob in one range, and refuses more than 50 ids", async () => {
    const { a } = setup();
    const blobId = a.recordUpload(report(3 * 1024 * 1024));
    // Sized as R2 sizes an object, so the blob past the first MiB is read in a range.
    Object.assign(a.blobs, {
      size: (id: string) =>
        Promise.resolve(a.blobs.uploads.get(id)?.length ?? null),
    });
    a.blobs.opened = 0;
    const result = await parse(a, [blobId]);
    expect(Object.keys(result.parsed as object)).toEqual([blobId]);
    expect(a.blobs.opened).toBe(1024 * 1024);
    expect(
      await parseCall(
        a,
        Array.from({ length: 51 }, (_, i) => `u${i}`)
      )
    ).toMatchObject(["error", { type: "requestTooLarge" }, "0"]);
  });
});

describe("an MDN's lines", () => {
  it("stay within 998 octets for a 5,000-character Subject and an over-long Message-ID", async () => {
    const { a, identityId } = setup();
    const subject = "s".repeat(5000);
    const longId = `${"m".repeat(1000)}@example.net`;
    const header = `From: Joe <joe@example.net>\r\nTo: me@example.org\r\nSubject: ${subject}\r\nMessage-ID: <${longId}>\r\nOriginal-Recipient: rfc822;${"r".repeat(1000)}@example.org\r\nDisposition-Notification-To: joe@example.net\r\n`;
    const emailId = await a.deliverRaw(`${header}\r\nhello\r\n`);
    expect(a.store.getEmail(emailId)?.messageId).toBe(longId);
    const [sent] = await send(a, identityId, { forEmailId: emailId });
    expect(sent?.[1]).toMatchObject({
      sent: { k1: { originalMessageId: null, originalRecipient: null } },
    });
    const [job] = sendJobs(a);
    const mdn = job?.mdn as MdnMessage;
    const { includeOriginalMessage: _, ...message } = mdn;
    const raw = buildMdn({
      ...message,
      boundary: "b",
      originalHeader: new TextEncoder().encode(header),
    });
    const lines = new TextDecoder().decode(raw).split("\r\n");
    expect(lines.filter((line) => line.length > 998)).toEqual([]);
    expect(
      lines.some((line) =>
        /^(?:In-Reply-To|References|Original-Message-ID):/u.test(line)
      )
    ).toBe(false);
  });
});

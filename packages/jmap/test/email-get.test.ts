import { describe, expect, it } from "vitest";

import { account, field, call, ok, T0 } from "./harness";

const MIXED = [
  "From: Ann Example <ann@example.com>",
  "Sender: list@example.com",
  "To: Bob <bob@example.org>, carol@example.org",
  "Cc: Team: dave@example.org, erin@example.org;",
  "Reply-To: replies@example.com",
  "Subject: =?UTF-8?Q?Caf=C3=A9?= plans",
  "Date: Thu, 01 Oct 2026 09:30:00 +0200",
  "Message-ID: <m1@example.com>",
  "In-Reply-To: <m0@example.com>",
  "References: <r1@example.com> <m0@example.com>",
  "List-Unsubscribe: <mailto:u@example.com>, <https://example.com/u>",
  "X-Custom: one",
  "X-Custom: two",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="outer"',
  "",
  "--outer",
  'Content-Type: multipart/alternative; boundary="inner"',
  "",
  "--inner",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: quoted-printable",
  "",
  "Caf=C3=A9 at nine, see you there.",
  "--inner",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<p>Café at <b>nine</b></p>",
  "--inner--",
  "--outer",
  'Content-Type: application/pdf; name="plan.pdf"',
  "Content-Disposition: attachment; filename=plan.pdf",
  "Content-Transfer-Encoding: base64",
  "",
  "JVBERi0xLjQK",
  "--outer--",
  "",
].join("\r\n");

describe("Email/get", () => {
  it("returns the default properties of a stored message", async () => {
    const a = account();
    const id = await a.deliverRaw(MIXED, [a.role("inbox")], ["$Flagged"]);
    const result = await ok(a, "Email/get", { ids: [id] });
    const [email] = result.list as Record<string, unknown>[];
    expect(email).toMatchObject({
      bcc: null,
      cc: [
        { email: "dave@example.org", name: null },
        { email: "erin@example.org", name: null },
      ],
      from: [{ email: "ann@example.com", name: "Ann Example" }],
      hasAttachment: true,
      id,
      inReplyTo: ["m0@example.com"],
      keywords: { $flagged: true },
      mailboxIds: { [a.role("inbox")]: true },
      messageId: ["m1@example.com"],
      receivedAt: new Date(T0).toISOString().replace(".000Z", "Z"),
      references: ["r1@example.com", "m0@example.com"],
      replyTo: [{ email: "replies@example.com", name: null }],
      sender: [{ email: "list@example.com", name: null }],
      sentAt: "2026-10-01T07:30:00Z",
      subject: "Café plans",
      to: [
        { email: "bob@example.org", name: "Bob" },
        { email: "carol@example.org", name: null },
      ],
    });
    expect(email?.blobId).toMatch(/^b[0-9a-f]{64}$/u);
    expect(email?.bodyValues).toEqual({});
    const textBody = email?.textBody as Record<string, unknown>[];
    expect(textBody).toEqual([
      {
        blobId: expect.stringMatching(/^p[0-9a-f]{64}\.\d+\.\d+\.qp$/u),
        charset: "utf-8",
        cid: null,
        disposition: null,
        language: null,
        location: null,
        name: null,
        partId: "1.1",
        size: expect.any(Number),
        type: "text/plain",
      },
    ]);
    expect(
      ((email?.htmlBody ?? []) as { type: string }[]).map((p) => p.type)
    ).toEqual(["text/html"]);
    expect(
      ((email?.attachments ?? []) as { name: string; blobId: string }[])[0]
    ).toMatchObject({
      blobId: expect.stringMatching(/\.base64$/u),
      name: "plan.pdf",
      type: "application/pdf",
    });
  });

  it("returns a part's Content-Language and Content-Location as language and location", async () => {
    const a = account();
    const id = await a.deliverRaw(
      [
        "From: ann@example.com",
        "Subject: Plan",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Language: en, fr",
        "Content-Location: https://example.com/plan.txt",
        "",
        "The plan.",
        "",
      ].join("\r\n")
    );
    const result = await ok(a, "Email/get", {
      bodyProperties: ["partId", "language", "location"],
      ids: [id],
      properties: ["bodyStructure"],
    });
    expect(
      (result.list as { bodyStructure: unknown }[])[0]?.bodyStructure
    ).toMatchObject({
      language: ["en", "fr"],
      location: "https://example.com/plan.txt",
      partId: "1",
    });
  });

  it("reads body values through the blob reader, truncating on a character boundary", async () => {
    const a = account();
    const id = await a.deliverRaw(MIXED);
    const all = await ok(a, "Email/get", {
      fetchAllBodyValues: true,
      ids: [id],
      properties: ["bodyValues"],
    });
    const values = (
      all.list as {
        bodyValues: Record<string, { value: string; isTruncated: boolean }>;
      }[]
    )[0]?.bodyValues;
    expect(values?.["1.1"]).toEqual({
      isEncodingProblem: false,
      isTruncated: false,
      value: "Café at nine, see you there.",
    });
    expect(values?.["1.2"]?.value).toBe("<p>Café at <b>nine</b></p>");

    const html = await ok(a, "Email/get", {
      fetchHTMLBodyValues: true,
      ids: [id],
      properties: ["bodyValues"],
    });
    expect(
      Object.keys((html.list as { bodyValues: object }[])[0]?.bodyValues ?? {})
    ).toEqual(["1.2"]);

    // "Caf" is 3 bytes, "é" 2: a 4-byte cap must not split it.
    const cut = await ok(a, "Email/get", {
      fetchTextBodyValues: true,
      ids: [id],
      maxBodyValueBytes: 4,
      properties: ["bodyValues"],
    });
    expect(
      (cut.list as { bodyValues: Record<string, unknown> }[])[0]?.bodyValues[
        "1.1"
      ]
    ).toEqual({
      isEncodingProblem: false,
      isTruncated: true,
      value: "Caf",
    });
  });

  it("fetches every text/* leaf with fetchAllBodyValues, attachments included", async () => {
    const a = account();
    const raw = [
      "Subject: invite",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain",
      "",
      "see attached",
      "--b",
      "Content-Type: text/calendar; method=REQUEST",
      "",
      "BEGIN:VCALENDAR",
      "--b",
      'Content-Type: text/csv; name="data.csv"',
      "Content-Disposition: attachment",
      "",
      "a,b",
      "--b",
      "Content-Type: application/pdf",
      "",
      "%PDF",
      "--b--",
      "",
    ].join("\r\n");
    const id = await a.deliverRaw(raw);
    const all = await ok(a, "Email/get", {
      fetchAllBodyValues: true,
      ids: [id],
      properties: ["bodyValues"],
    });
    const values = (
      all.list as { bodyValues: Record<string, { value: string }> }[]
    )[0]?.bodyValues;
    expect(Object.keys(values ?? {}).toSorted()).toEqual(["1", "2", "3"]);
    expect(values?.["2"]?.value).toBe("BEGIN:VCALENDAR");
    expect(values?.["3"]?.value).toBe("a,b");
    const text = await ok(a, "Email/get", {
      fetchTextBodyValues: true,
      ids: [id],
      properties: ["bodyValues"],
    });
    expect(
      Object.keys((text.list as { bodyValues: object }[])[0]?.bodyValues ?? {})
    ).not.toContain("3");
  });

  it("serves header forms, the headers list and part headers", async () => {
    const a = account();
    const id = await a.deliverRaw(MIXED);
    const result = await ok(a, "Email/get", {
      bodyProperties: [
        "partId",
        "headers",
        "header:Content-Type:asText",
        "subParts",
      ],
      ids: [id],
      properties: [
        "header:Subject",
        "header:Subject:asText",
        "header:x-custom:all",
        "header:X-Custom:asText",
        "header:Cc:asGroupedAddresses",
        "header:Message-ID:asMessageIds",
        "header:Date:asDate",
        "header:List-Unsubscribe:asURLs",
        "header:X-Missing",
        "header:X-Missing:all",
        "headers",
        "bodyStructure",
      ],
    });
    const [email] = result.list as Record<string, unknown>[];
    expect(email).toMatchObject({
      "header:Cc:asGroupedAddresses": [
        {
          addresses: [
            { email: "dave@example.org", name: null },
            { email: "erin@example.org", name: null },
          ],
          name: "Team",
        },
      ],
      // RFC 8621 §4.1.2.6: a Date in the header's own zone.
      "header:Date:asDate": "2026-10-01T09:30:00+02:00",
      "header:List-Unsubscribe:asURLs": [
        "mailto:u@example.com",
        "https://example.com/u",
      ],
      "header:Message-ID:asMessageIds": ["m1@example.com"],
      "header:Subject": " =?UTF-8?Q?Caf=C3=A9?= plans",
      "header:Subject:asText": "Café plans",
      "header:X-Custom:asText": "two",
      "header:X-Missing": null,
      "header:X-Missing:all": [],
      "header:x-custom:all": [" one", " two"],
    });
    const headers = email?.headers as { name: string; value: string }[];
    expect(headers[0]).toEqual({
      name: "From",
      value: " Ann Example <ann@example.com>",
    });
    const structure = email?.bodyStructure as {
      subParts: { subParts: Record<string, unknown>[] }[];
    };
    const plain = structure.subParts[0]?.subParts[0];
    expect(plain?.["header:Content-Type:asText"]).toBe(
      "text/plain; charset=utf-8"
    );
    expect(plain?.headers).toContainEqual({
      name: "Content-Transfer-Encoding",
      value: " quoted-printable",
    });
  });

  it("normalizes :asText to NFC and keeps each date's own zone", async () => {
    const a = account();
    const id = await a.deliverRaw(
      [
        "From: a@example.com",
        "Subject: =?UTF-8?B?4oSr?=",
        "X-Nfc: =?UTF-8?B?4oSr?=",
        "Date: Thu, 13 Feb 1969 23:32 -0330 (Newfoundland Time)",
        "Resent-Date: Thu, 13 Feb 1969 23:32 EST",
        "X-Zero: Thu, 13 Feb 1969 23:32 -0000",
        "X-Broken: not a date",
        "",
        "body",
      ].join("\r\n")
    );
    const result = await ok(a, "Email/get", {
      ids: [id],
      properties: [
        "subject",
        "header:X-Nfc:asText",
        "header:Date:asDate",
        "header:Resent-Date:asDate",
        "header:X-Zero:asDate",
        "header:X-Broken:asDate",
      ],
    });
    expect((result.list as unknown[])[0]).toMatchObject({
      "header:Date:asDate": "1969-02-13T23:32:00-03:30",
      "header:Resent-Date:asDate": "1969-02-13T23:32:00-05:00",
      "header:X-Broken:asDate": null,
      "header:X-Nfc:asText": "\u00C5",
      "header:X-Zero:asDate": "1969-02-13T23:32:00Z",
      subject: "\u00C5",
    });
  });

  it("rejects invalid header forms and unknown properties", async () => {
    const a = account();
    const properties = [
      "header:Subject:asAddresses",
      "header:From:asDate",
      "nope",
      "header:X:asBogus",
    ];
    const responses = await Promise.all(
      properties.map((property) =>
        call(a, "Email/get", { ids: [], properties: [property] })
      )
    );
    for (const [name, error] of responses) {
      expect([name, error.type]).toEqual(["error", "invalidArguments"]);
    }
    const [, part] = await call(a, "Email/get", {
      bodyProperties: ["bogus"],
      ids: [],
    });
    expect(part.type).toBe("invalidArguments");
  });

  it("returns notFound, the id when no properties are listed, and every Email for null ids", async () => {
    const a = account();
    const id = a.deliver();
    const result = await ok(a, "Email/get", {
      ids: [id, "77", "x-1"],
      properties: [],
    });
    expect(result).toMatchObject({ list: [{ id }], notFound: ["77", "x-1"] });
    expect(
      await field(a, "Email/get", { properties: ["size"] }, "list")
    ).toEqual([{ id, size: 1000 }]);
  });

  it("marks a body value as an encoding problem when the configured reader has no bytes for the message", async () => {
    const a = account();
    const id = a.deliver();
    const result = await ok(a, "Email/get", {
      fetchTextBodyValues: true,
      ids: [id],
      properties: ["bodyValues"],
    });
    expect((result.list as { bodyValues: object }[])[0]?.bodyValues).toEqual({
      1: { isEncodingProblem: true, isTruncated: false, value: "" },
    });
  });
});

describe("Email/changes and Thread", () => {
  it("tracks Email changes and Thread membership", async () => {
    const a = account();
    const first = a.deliver({ messageId: ["t1@x"], subject: "topic" });
    const { state } = await ok(a, "Email/get", { ids: [] });
    const { state: threadState } = await ok(a, "Thread/get", { ids: [] });
    const reply = a.deliver({
      inReplyTo: ["t1@x"],
      messageId: ["t2@x"],
      subject: "Re: topic",
    });
    a.store.updateEmail(first, { addKeywords: ["$seen"] }, "jmap").unwrap();
    const changes = await ok(a, "Email/changes", { sinceState: state });
    expect(changes).toMatchObject({
      created: [reply],
      destroyed: [],
      updated: [first],
    });

    const threadId = a.store.getEmail(first)?.threadId;
    expect(
      await field(a, "Thread/get", { ids: [threadId, "999"] }, "list")
    ).toEqual([{ emailIds: [first, reply], id: threadId }]);
    expect(
      await field(a, "Thread/changes", { sinceState: threadState }, "updated")
    ).toEqual([threadId]);
    expect(
      await field(a, "Thread/get", { ids: null, properties: ["id"] }, "list")
    ).toEqual([{ id: threadId }]);
    const [, bad] = await call(a, "Email/changes", {
      maxChanges: 0,
      sinceState: state,
    });
    expect(bad.type).toBe("invalidArguments");
  });

  it("answers Thread/get ids as asked, repeats and unknown ones included", async () => {
    const a = account();
    const first = a.deliver({ messageId: ["a1@x"], subject: "one" });
    const other = a.deliver({ messageId: ["b1@x"], subject: "two" });
    const reply = a.deliver({
      inReplyTo: ["a1@x"],
      messageId: ["a2@x"],
      subject: "Re: one",
    });
    const one = a.store.getEmail(first)?.threadId;
    const two = a.store.getEmail(other)?.threadId;
    const result = await ok(a, "Thread/get", {
      ids: [two, one, "999", two, "01", one],
    });
    const threadOne = { emailIds: [first, reply], id: one };
    const threadTwo = { emailIds: [other], id: two };
    expect(result.list).toEqual([threadTwo, threadOne, threadTwo, threadOne]);
    expect(result.notFound).toEqual(["999", "01"]);
  });
});

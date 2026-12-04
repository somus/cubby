import { describe, expect, it } from "vitest";

import { account, call, ok, request, USING } from "./harness";

const RAW = [
  "From: sender@example.com",
  "To: me@example.org",
  "Subject: report",
  'Content-Type: multipart/mixed; boundary="b"',
  "",
  "--b",
  "Content-Type: text/plain",
  "",
  "See the attachment.",
  "--b",
  "Content-Type: application/pdf",
  'Content-Disposition: attachment; filename="r.pdf"',
  "Content-Transfer-Encoding: base64",
  "",
  "JVBERi0xLjQK",
  "--b--",
  "",
].join("\r\n");

const ALL = ["Email", "Mailbox", "Thread"];

/** An Account with one multipart Email in the Inbox and Work, and the Email as Email/get shows it. */
const setup = async () => {
  const a = account();
  const work = a.store.createMailbox("Work").unwrap();
  const id = await a.deliverRaw(RAW, [a.role("inbox"), work]);
  const got = await ok(a, "Email/get", {
    bodyProperties: ["partId", "blobId"],
    ids: [id],
    properties: ["blobId", "threadId", "bodyStructure", "attachments"],
  });
  const [email] = got.list as {
    blobId: string;
    threadId: string;
    bodyStructure: { blobId: string | null; subParts: { blobId: string }[] };
    attachments: { blobId: string }[];
  }[];
  if (!email) {
    throw new Error("no Email");
  }
  return { a, email, id, work };
};
const lookup = (
  a: ReturnType<typeof account>,
  ids: string[],
  typeNames = ALL
) => ok(a, "Blob/lookup", { ids, typeNames });

describe("Blob/lookup (RFC 9404 §4.3)", () => {
  it("finds the Email, its Thread and its Mailboxes from the message and each part Email/get shows", async () => {
    const { a, email, id, work } = await setup();
    const parts = email.bodyStructure.subParts.map((p) => p.blobId);
    expect(email.bodyStructure.blobId).toBeNull();
    expect(parts).toContain(email.attachments[0]?.blobId);
    const result = await lookup(a, [email.blobId, ...parts]);
    const matchedIds = {
      Email: [id],
      Mailbox: [a.role("inbox"), work].toSorted(
        (x, y) => Number(x) - Number(y)
      ),
      Thread: [email.threadId],
    };
    expect(result).toEqual({
      accountId: a.id,
      list: [email.blobId, ...parts].map((blobId) => ({
        id: blobId,
        matchedIds,
      })),
      notFound: null,
    });
  });

  it("answers empty arrays for a forged part range, an Upload and an unknown message", async () => {
    const { a, email } = await setup();
    const hash = email.blobId.slice(1);
    const upload = a.recordUpload("hello");
    const ids = [`p${hash}.0.10.7bit`, upload, "b0000"];
    const result = await lookup(a, ids, ["Email", "Thread"]);
    expect(result.list).toEqual(
      ids.map((id) => ({ id, matchedIds: { Email: [], Thread: [] } }))
    );
    expect(result.notFound).toBeNull();
  });

  it("puts ids that are no blobId in notFound, and each id once", async () => {
    const { a, email, id } = await setup();
    const result = await lookup(
      a,
      ["not-a-blob", email.blobId, "pdeadbeef.1.2.rot13", email.blobId],
      ["Email"]
    );
    expect(result.list).toEqual([
      { id: email.blobId, matchedIds: { Email: [id] } },
    ]);
    expect(result.notFound).toEqual(["not-a-blob", "pdeadbeef.1.2.rot13"]);
  });

  it("lists each id with an empty matchedIds when no type is asked for", async () => {
    const { a, email } = await setup();
    const result = await lookup(a, [email.blobId], []);
    expect(result.list).toEqual([{ id: email.blobId, matchedIds: {} }]);
  });

  it("no longer matches a destroyed Email", async () => {
    const { a, email, id } = await setup();
    await ok(a, "Email/set", { destroy: [id] });
    const result = await lookup(a, [email.blobId]);
    expect(result.list).toEqual([
      {
        id: email.blobId,
        matchedIds: { Email: [], Mailbox: [], Thread: [] },
      },
    ]);
  });

  it("answers unknownDataType for an unknown type or one whose capability is not used", async () => {
    const a = account();
    const [, unknown] = await call(a, "Blob/lookup", {
      ids: [],
      typeNames: ["Email", "Calendar"],
    });
    expect(unknown.type).toBe("unknownDataType");
    const response = await request(
      a,
      [
        [
          "Blob/lookup",
          { accountId: a.id, ids: [], typeNames: ["Email"] },
          "c0",
        ],
      ],
      { using: USING.filter((c) => c !== "urn:ietf:params:jmap:mail") }
    );
    expect(response.methodResponses[0]?.[1]).toMatchObject({
      type: "unknownDataType",
    });
  });

  it("refuses more than maxObjectsInGet ids", async () => {
    const a = account();
    const [, error] = await call(a, "Blob/lookup", {
      ids: Array.from({ length: 501 }, (_, i) => `b${i}`),
      typeNames: ["Email"],
    });
    expect(error.type).toBe("requestTooLarge");
  });
});

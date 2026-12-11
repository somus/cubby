/* oxlint-disable typescript/no-non-null-assertion -- assertions inspect known fake state */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, test, vi } from "vitest";

import { mcpServer } from "../src/mcp";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const CONTACTS = "urn:ietf:params:jmap:contacts";
const CALENDARS = "urn:ietf:params:jmap:calendars";

const sessionDocument = {
  accounts: {
    A1: {
      accountCapabilities: { [MAIL]: {}, [SUBMISSION]: {} },
      isPersonal: true,
      isReadOnly: false,
      name: "agent@example.com",
    },
    S1: {
      accountCapabilities: { [MAIL]: {} },
      isPersonal: false,
      isReadOnly: true,
      name: "team@example.com",
    },
  },
  apiUrl: "http://localhost:8787/jmap/api",
  capabilities: {
    [CONTACTS]: {},
    [CORE]: { maxObjectsInGet: 500, maxSizeUpload: 50_000_000 },
    [MAIL]: {},
    [SUBMISSION]: {},
  },
  downloadUrl:
    "http://localhost:8787/jmap/download/{accountId}/{blobId}/{name}?type={type}",
  primaryAccounts: { [MAIL]: "A1", [SUBMISSION]: "A1" },
  state: "s1",
  uploadUrl: "http://localhost:8787/jmap/upload/{accountId}",
  username: "agent@example.com",
};

type Call = [string, Record<string, unknown>, string];
type Handler = (
  name: string,
  args: Record<string, unknown>
) => [string, Record<string, unknown>];

/** A fake Cubby: the Session, /jmap/api answering each call through `handle`, and blob routes through `blobs`. */
const fakeServer = (
  handle: Handler,
  blobs: (url: URL, init?: RequestInit) => Response = () =>
    new Response(null, { status: 404 }),
  session: Record<string, unknown> = sessionDocument
) => {
  const requests: { using: string[]; methodCalls: Call[] }[] = [];
  let sessionReads = 0;
  const state = { value: "s1" };
  const fetcher = vi.fn<typeof fetch>().mockImplementation((input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/.well-known/jmap") {
      sessionReads += 1;
      return Promise.resolve(Response.json(session));
    }
    if (url.pathname !== "/jmap/api") {
      return Promise.resolve(blobs(url, init));
    }
    const body = JSON.parse(String(init?.body)) as (typeof requests)[number];
    requests.push(body);
    return Promise.resolve(
      Response.json({
        methodResponses: body.methodCalls.map(([name, args, id]) => [
          ...handle(name, args),
          id,
        ]),
        sessionState: state.value,
      })
    );
  });
  return {
    fetcher,
    requests,
    sessionReads: () => sessionReads,
    setState: (value: string) => {
      state.value = value;
    },
  };
};

const connect = async (fetcher: typeof fetch) => {
  const started = await mcpServer(
    { token: "agent-app-password", url: "http://localhost:8787/" },
    { fetch: fetcher, sleep: () => Promise.resolve() }
  );
  const server = started.unwrap();
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientSide);
  return client;
};

const call = async (
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
) => (await client.callTool({ arguments: args, name })) as CallToolResult;

/** The names of the tools a server on `fetcher` offers, sorted. */
const offered = async (fetcher: typeof fetch): Promise<string[]> => {
  const client = await connect(fetcher);
  const { tools } = await client.listTools();
  return tools.map((tool) => tool.name).toSorted();
};

const text = (result: CallToolResult): string => {
  const [first] = result.content;
  return first?.type === "text" ? first.text : "";
};
const json = (result: CallToolResult): Record<string, unknown> =>
  JSON.parse(text(result));

const unauthorized = () =>
  Promise.resolve(
    Response.json(
      { detail: "Missing or invalid credential", type: "unauthorized" },
      { status: 401 }
    )
  );
const htmlError = () =>
  Promise.resolve(new Response("<html>oops</html>", { status: 500 }));
const offline = () => Promise.reject(new TypeError("fetch failed"));

const LIMIT = 40_000;
const fitsLimit = (result: CallToolResult) =>
  new TextEncoder().encode(text(result)).length <= LIMIT;

const mailHandler =
  (submission: Record<string, unknown>): Handler =>
  (name) => {
    switch (name) {
      case "Identity/get": {
        return [
          name,
          {
            list: [
              { email: "agent@example.com", id: "i1", name: "Agent" },
              { email: "help@example.com", id: "i2", name: "Help" },
            ],
          },
        ];
      }
      case "Mailbox/get": {
        return [
          name,
          {
            list: [
              { id: "mb-in", role: "inbox" },
              { id: "mb-dr", role: "drafts" },
              { id: "mb-se", role: "sent" },
            ],
          },
        ];
      }
      case "Email/get": {
        return [
          name,
          {
            list: [
              {
                messageId: ["orig@example.net"],
                references: ["root@example.net"],
              },
            ],
          },
        ];
      }
      case "Email/set": {
        return [name, { created: { draft: { id: "e9" } } }];
      }
      default: {
        return [name, submission];
      }
    }
  };

describe("mcp server", () => {
  test("lists its tools with their input schemas", async () => {
    const client = await connect(fakeServer(() => ["x", {}]).fetcher);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).toSorted()).toEqual([
      "create_contact",
      "create_event",
      "delete_contact",
      "delete_event",
      "download_blob",
      "jmap_request",
      "list_address_books",
      "list_calendars",
      "list_grants",
      "list_mailboxes",
      "read_contact",
      "read_email",
      "read_event",
      "search_contacts",
      "search_emails",
      "search_events",
      "send_email",
      "session",
      "set_grant",
      "update_contact",
      "update_emails",
      "update_event",
      "upload_blob",
    ]);
    const raw = tools.find((tool) => tool.name === "jmap_request")!;
    expect(raw.inputSchema.required).toEqual(["methodCalls"]);
    expect(
      tools.find((tool) => tool.name === "search_emails")!.annotations
        ?.readOnlyHint
    ).toBe(true);
  });

  test("offers a restricted app password only the tools its Permissions cover", async () => {
    const restricted = (allow: string[]) =>
      fakeServer(() => ["x", {}], undefined, {
        ...sessionDocument,
        accounts: {
          ...sessionDocument.accounts,
          A1: {
            ...sessionDocument.accounts.A1,
            accountCapabilities: {
              ...sessionDocument.accounts.A1.accountCapabilities,
              "urn:cubby:ext": { appPassword: { allow } },
            },
          },
        },
      }).fetcher;
    const every = await offered(fakeServer(() => ["x", {}]).fetcher);
    expect(every).toHaveLength(23);
    const reads = [
      "download_blob",
      "jmap_request",
      "list_address_books",
      "list_calendars",
      "list_grants",
      "list_mailboxes",
      "read_contact",
      "read_email",
      "read_event",
      "search_contacts",
      "search_emails",
      "search_events",
      "session",
    ];
    const eventWrites = ["create_event", "delete_event", "update_event"];
    const contactWrites = [
      "create_contact",
      "delete_contact",
      "update_contact",
    ];
    expect(await offered(restricted(["read"]))).toEqual(reads);
    expect(await offered(restricted(["read", "mail:organise"]))).toEqual(
      [...reads, "update_emails"].toSorted()
    );
    expect(
      await offered(
        restricted(["read", "mail:compose", "mail:send", "mail:organise"])
      )
    ).toEqual(
      every.filter(
        (tool) =>
          tool !== "set_grant" &&
          !eventWrites.includes(tool) &&
          !contactWrites.includes(tool)
      )
    );
    // Each kind of write opens its own tools and uploads.
    expect(await offered(restricted(["read", "calendars:write"]))).toEqual(
      [...reads, ...eventWrites, "upload_blob"].toSorted()
    );
    expect(await offered(restricted(["read", "contacts:write"]))).toEqual(
      [...reads, ...contactWrites, "upload_blob"].toSorted()
    );
    // Changing a Grant needs manage.
    expect(await offered(restricted(["read", "manage"]))).toContain(
      "set_grant"
    );
    // Without mail:organise a send could not be filed in Sent, so it is not offered.
    expect(
      await offered(restricted(["read", "mail:compose", "mail:send"]))
    ).not.toContain("send_email");
    // With no Session to read, every tool is offered and the server refuses what it must.
    expect(
      await offered(vi.fn<typeof fetch>().mockImplementation(unauthorized))
    ).toEqual(every);
  });

  test("a credential the Session refuses gets no server, and the refusal says why", async () => {
    const started = await mcpServer(
      { token: "agent-app-password", url: "http://localhost:8787/" },
      {
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          Response.json(
            {
              code: "forbidden",
              message: "This app password may only send mail",
            },
            { status: 403 }
          )
        ),
      }
    );
    expect(started.isErr() && started.error).toMatchObject({
      message: "This app password may only send mail",
      status: 403,
    });
  });

  test("session trims the Session to accounts, capabilities and limits, and reads it once", async () => {
    const fake = fakeServer(() => ["x", {}]);
    const client = await connect(fake.fetcher);
    const first = json(await call(client, "session"));
    await call(client, "session");
    expect(fake.sessionReads()).toBe(1);
    expect(first).toEqual({
      accounts: {
        A1: {
          capabilities: [MAIL, SUBMISSION],
          isPersonal: true,
          isReadOnly: false,
          name: "agent@example.com",
        },
        S1: {
          capabilities: [MAIL],
          isPersonal: false,
          isReadOnly: true,
          name: "team@example.com",
        },
      },
      capabilities: [CONTACTS, CORE, MAIL, SUBMISSION],
      coreLimits: { maxObjectsInGet: 500, maxSizeUpload: 50_000_000 },
      primaryAccounts: { [MAIL]: "A1", [SUBMISSION]: "A1" },
      username: "agent@example.com",
    });
  });

  test("the Session is read again once a response names another sessionState", async () => {
    const fake = fakeServer((name) => [name, {}]);
    const client = await connect(fake.fetcher);
    const request = { methodCalls: [["Mailbox/get", {}, "0"]] };
    await call(client, "jmap_request", request);
    await call(client, "jmap_request", request);
    expect(fake.sessionReads()).toBe(1);
    fake.setState("s2");
    await call(client, "jmap_request", request);
    await call(client, "jmap_request", request);
    expect(fake.sessionReads()).toBe(2);
  });

  test("a Session the server refuses gives the server's problem", async () => {
    const denied = await call(
      await connect(vi.fn<typeof fetch>().mockImplementation(unauthorized)),
      "session"
    );
    expect(denied.isError).toBe(true);
    expect(text(denied)).toBe("unauthorized: Missing or invalid credential");
  });

  test("jmap_request sends the calls with the Session's capabilities and returns the responses", async () => {
    const fake = fakeServer((name) => [
      name,
      { accountId: "A1", list: [{ id: "c1" }] },
    ]);
    const client = await connect(fake.fetcher);
    const result = await call(client, "jmap_request", {
      methodCalls: [["ContactCard/get", { accountId: "A1" }, "0"]],
    });
    expect(result.isError).toBeUndefined();
    expect(json(result)).toEqual({
      methodResponses: [
        ["ContactCard/get", { accountId: "A1", list: [{ id: "c1" }] }, "0"],
      ],
    });
    expect(fake.requests[0]).toEqual({
      methodCalls: [["ContactCard/get", { accountId: "A1" }, "0"]],
      using: [CONTACTS, CORE, MAIL, SUBMISSION],
    });
  });

  test("jmap_request marks a method error a tool error and cuts a large response at maxBytes", async () => {
    const errored = await call(
      await connect(
        fakeServer(() => [
          "error",
          { description: "no such method", type: "unknownMethod" },
        ]).fetcher
      ),
      "jmap_request",
      { methodCalls: [["Nope/get", {}, "0"]], using: [CORE] }
    );
    expect(errored.isError).toBe(true);
    expect(text(errored)).toContain("unknownMethod");

    const big = await call(
      await connect(
        fakeServer((name) => [
          name,
          {
            list: Array.from({ length: 500 }, (_, i) => ({
              id: `m${i}`,
              subject: "é".repeat(40),
            })),
          },
        ]).fetcher
      ),
      "jmap_request",
      {
        maxBytes: 2000,
        methodCalls: [["Email/get", {}, "0"]],
        using: [CORE, MAIL],
      }
    );
    const cut = text(big);
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(2000);
    const [head, note] = cut.split("\n[truncated: ");
    expect(note).toMatch(/limit is 2000; ask for fewer ids or properties/u);
    expect(head).not.toContain("�");
  });

  test("an HTTP or transport failure is a tool error, not a crash", async () => {
    const denied = await call(
      await connect(vi.fn<typeof fetch>().mockImplementation(unauthorized)),
      "jmap_request",
      {
        methodCalls: [["Mailbox/get", {}, "0"]],
        using: [CORE, MAIL],
      }
    );
    expect(denied).toMatchObject({ isError: true });
    expect(text(denied)).toBe("unauthorized: Missing or invalid credential");

    const broken = await call(
      await connect(vi.fn<typeof fetch>().mockImplementation(htmlError)),
      "search_emails",
      { accountId: "A1" }
    );
    expect(broken.isError).toBe(true);
    expect(text(broken)).toContain("non-JSON response (HTTP 500");

    const unreachable = await call(
      await connect(vi.fn<typeof fetch>().mockImplementation(offline)),
      "session"
    );
    expect(unreachable.isError).toBe(true);
    expect(text(unreachable)).toContain("networkError");
  });

  test("search_emails queries the primary Account, caps the page and gives the next position", async () => {
    const fake = fakeServer((name) =>
      name === "Email/query"
        ? [name, { ids: ["e1", "gone", "e2"], position: 0, total: 7 }]
        : [
            name,
            {
              list: [
                { id: "e2", subject: "Re: Hi" },
                { id: "e1", subject: "Hi" },
              ],
              notFound: ["gone"],
            },
          ]
    );
    const client = await connect(fake.fetcher);
    const result = json(
      await call(client, "search_emails", { filter: { text: "hi" }, limit: 3 })
    );
    expect(result).toEqual({
      accountId: "A1",
      emails: [
        { id: "e1", subject: "Hi" },
        { id: "e2", subject: "Re: Hi" },
      ],
      nextPosition: 3,
      position: 0,
      total: 7,
    });
    const [query, get] = fake.requests[0]!.methodCalls;
    expect(query![1]).toMatchObject({
      accountId: "A1",
      filter: { text: "hi" },
      limit: 3,
      sort: [{ isAscending: false, property: "receivedAt" }],
    });
    expect(get![1]).toMatchObject({
      "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
    });

    const tooMany = await call(client, "search_emails", { limit: 101 });
    expect(tooMany.isError).toBe(true);
    expect(fake.requests).toHaveLength(1);
  });

  test("search_emails drops whole Emails to fit and pages on from the last one returned", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `e${i}`);
    const client = await connect(
      fakeServer((name) =>
        name === "Email/query"
          ? [name, { ids, position: 200, total: 1000 }]
          : [
              name,
              {
                list: ids.map((id) => ({
                  id,
                  preview: '\u00E9"'.repeat(400),
                })),
              },
            ]
      ).fetcher
    );
    const result = await call(client, "search_emails", {
      limit: 100,
      position: 200,
    });
    expect(result.isError).toBeUndefined();
    expect(fitsLimit(result)).toBe(true);
    const page = json(result);
    const emails = page.emails as { id: string }[];
    expect(emails.length).toBeGreaterThan(0);
    expect(emails.length).toBeLessThan(100);
    expect(emails.map((email) => email.id)).toEqual(
      ids.slice(0, emails.length)
    );
    expect(page).toMatchObject({
      nextPosition: 200 + emails.length,
      position: 200,
      total: 1000,
    });
    expect(Object.keys(page).slice(0, 3)).toEqual([
      "total",
      "position",
      "nextPosition",
    ]);
  });

  test("list_mailboxes gives the total first and drops whole Mailboxes to fit", async () => {
    const list = Array.from({ length: 1000 }, (_, i) => ({
      id: `mb${i}`,
      name: `Projects / client ${i} / ${"x".repeat(60)}`,
      parentId: null,
      role: null,
      totalEmails: i,
      unreadEmails: 0,
    }));
    const result = await call(
      await connect(fakeServer((name) => [name, { list }]).fetcher),
      "list_mailboxes"
    );
    expect(fitsLimit(result)).toBe(true);
    const listed = json(result);
    expect(Object.keys(listed)[0]).toBe("total");
    expect(listed.total).toBe(1000);
    const mailboxes = listed.mailboxes as unknown[];
    expect(mailboxes.length).toBeGreaterThan(0);
    expect(mailboxes.length).toBeLessThan(1000);
    expect(listed.note).toContain("jmap_request");
  });

  test("read_email returns a 100 KB body whole and valid, cut only at maxBodyBytes", async () => {
    const value = `${'line "quoted"\n'.repeat(10_000)}`;
    const client = await connect(
      fakeServer((name) => [
        name,
        {
          list: [
            {
              bodyValues: { "1": { isTruncated: false, value } },
              id: "e1",
              textBody: [{ partId: "1" }],
            },
          ],
        },
      ]).fetcher
    );
    const result = await call(client, "read_email", {
      id: "e1",
      maxBodyBytes: 100_000,
    });
    expect(result.isError).toBeUndefined();
    const email = json(result);
    expect(new TextEncoder().encode(String(email.body)).length).toBe(100_000);
    expect(String(email.body)).not.toContain("[truncated");
    expect(email.bodyTruncated).toBe(true);
  });

  test("read_email joins the text parts, bounds the body and lists attachments", async () => {
    const fake = fakeServer((name, args) =>
      (args.ids as string[])[0] === "e1"
        ? [
            name,
            {
              list: [
                {
                  attachments: Array.from({ length: 60 }, (_, i) => ({
                    blobId: `b${i}`,
                    name: `f${i}.pdf`,
                    size: 10,
                    type: "application/pdf",
                  })),
                  bodyValues: {
                    "1": { isTruncated: false, value: "x".repeat(300) },
                    "2": { isTruncated: false, value: "tail" },
                  },
                  id: "e1",
                  subject: "Report",
                  textBody: [{ partId: "1" }, { partId: "2" }],
                },
              ],
            },
          ]
        : [name, { list: [], notFound: [(args.ids as string[])[0]] }]
    );
    const client = await connect(fake.fetcher);
    const result = json(
      await call(client, "read_email", { id: "e1", maxBodyBytes: 100 })
    );
    expect(result).toMatchObject({
      attachmentCount: 60,
      bodyTruncated: true,
      id: "e1",
      subject: "Report",
    });
    expect((result.attachments as unknown[]).length).toBe(50);
    expect(String(result.body).startsWith("x".repeat(100))).toBe(true);
    expect(fake.requests[0]!.methodCalls[0]![1]).toMatchObject({
      bodyProperties: ["partId", "blobId", "type", "charset", "name", "size"],
      fetchTextBodyValues: true,
      maxBodyValueBytes: 100,
    });

    const whole = json(await call(client, "read_email", { id: "e1" }));
    expect(whole).toMatchObject({
      body: `${"x".repeat(300)}\ntail`,
      bodyTruncated: false,
    });

    const missing = await call(client, "read_email", { id: "gone" });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain(
      "notFound: Email gone was not found in Account A1"
    );
  });

  test("send_email picks the Identity, files the draft, submits it and moves it to Sent", async () => {
    const fake = fakeServer(
      mailHandler({ created: { send: { id: "s1", undoStatus: "final" } } })
    );
    const client = await connect(fake.fetcher);
    const result = await call(client, "send_email", {
      from: "Agent@example.com",
      replyToEmailId: "e1",
      subject: "Re: Hi",
      text: "Thanks",
      to: [{ email: "person@example.org" }],
    });
    expect(json(result)).toEqual({
      accountId: "A1",
      emailId: "e9",
      from: "agent@example.com",
      identityId: "i1",
      submissionId: "s1",
      undoStatus: "final",
    });
    const [prepare, send] = fake.requests;
    expect(prepare!.using).toEqual([CORE, MAIL, SUBMISSION]);
    const [emailSet, submissionSet] = send!.methodCalls;
    expect(emailSet![1]).toMatchObject({
      create: {
        draft: {
          from: [{ email: "agent@example.com", name: "Agent" }],
          inReplyTo: ["orig@example.net"],
          keywords: { $draft: true, $seen: true },
          mailboxIds: { "mb-dr": true },
          references: ["root@example.net", "orig@example.net"],
          textBody: [{ partId: "body", type: "text/plain" }],
          to: [{ email: "person@example.org" }],
        },
      },
    });
    expect(submissionSet![1]).toEqual({
      accountId: "A1",
      create: { send: { emailId: "#draft", identityId: "i1" } },
      onSuccessUpdateEmail: {
        "#send": {
          "keywords/$draft": null,
          "mailboxIds/mb-dr": null,
          "mailboxIds/mb-se": true,
        },
      },
    });

    const tagged = json(
      await call(client, "send_email", {
        from: "help+billing@example.com",
        subject: "s",
        text: "t",
        to: [{ email: "x@example.org" }],
      })
    );
    expect(tagged).toMatchObject({
      from: "help+billing@example.com",
      identityId: "i2",
    });
    const stranger = await call(client, "send_email", {
      from: "bot@example.com",
      subject: "s",
      text: "t",
      to: [{ email: "x@example.org" }],
    });
    expect(stranger.isError).toBe(true);

    // A from that is not the named Identity's is refused, not replaced by that Identity's address.
    const sent = fake.requests.length;
    const mismatched = await call(client, "send_email", {
      from: "help@example.com",
      identityId: "i1",
      subject: "s",
      text: "t",
      to: [{ email: "x@example.org" }],
    });
    expect(mismatched.isError).toBe(true);
    expect(text(mismatched)).toBe(
      "invalidArguments: from must be Identity i1's address agent@example.com or a +tag subaddress of it"
    );
    expect(fake.requests).toHaveLength(sent + 1);
    expect(
      json(
        await call(client, "send_email", {
          from: "agent+news@example.com",
          identityId: "i1",
          subject: "s",
          text: "t",
          to: [{ email: "x@example.org" }],
        })
      )
    ).toMatchObject({ from: "agent+news@example.com", identityId: "i1" });
  });

  test("send_email reports a refused submission and an unnamed sender as tool errors", async () => {
    const refused = fakeServer(
      mailHandler({
        notCreated: {
          send: {
            description: "Not allowed to send as this Identity",
            type: "forbiddenFrom",
          },
        },
      })
    );
    const client = await connect(refused.fetcher);
    const result = await call(client, "send_email", {
      identityId: "i1",
      subject: "s",
      text: "t",
      to: [{ email: "x@example.org" }],
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(
      "forbiddenFrom: Not allowed to send as this Identity; the message stays a draft, Email e9"
    );

    const ambiguous = await call(client, "send_email", {
      subject: "s",
      text: "t",
      to: [{ email: "x@example.org" }],
    });
    expect(ambiguous.isError).toBe(true);
    expect(text(ambiguous)).toContain('"id":"i2"');

    const bare = await connect(
      fakeServer((name) => [name, { list: [] }]).fetcher
    );
    const none = await call(bare, "send_email", {
      subject: "s",
      text: "t",
      to: [{ email: "x@example.org" }],
    });
    expect(none.isError).toBe(true);
    expect(text(none)).toContain("no Identity to send as");
  });

  test("download_blob returns a text type as text, the facts and text within maxBytes", async () => {
    const urls: string[] = [];
    const fake = fakeServer(
      () => ["x", {}],
      (url) => {
        urls.push(`${url.pathname}${url.search}`);
        return new Response("é".repeat(1000), {
          headers: {
            "content-length": "2000",
            "content-type": url.searchParams.get("type")!,
          },
        });
      }
    );
    const client = await connect(fake.fetcher);
    const cut = await call(client, "download_blob", {
      blobId: "p1",
      maxBytes: 1001,
      name: "notes.txt",
      type: "text/plain; charset=utf-8",
    });
    expect(urls).toEqual([
      "/jmap/download/A1/p1/notes.txt?type=text%2Fplain%3B%20charset%3Dutf-8",
    ]);
    expect(json(cut)).toEqual({
      accountId: "A1",
      blobId: "p1",
      charset: "utf-8",
      size: 2000,
      truncated: true,
      type: "text/plain; charset=utf-8",
    });
    const [facts, body] = cut.content.map((item) =>
      item.type === "text" ? item.text : ""
    );
    expect(body).toMatch(/^é+$/u);
    expect(
      new TextEncoder().encode(`${facts}${body}`).length
    ).toBeLessThanOrEqual(1001);
    expect(new TextEncoder().encode(`${facts}${body}`).length).toBeGreaterThan(
      999
    );

    const whole = await call(client, "download_blob", {
      blobId: "p1",
      type: "application/json",
    });
    expect(json(whole).truncated).toBe(false);
    expect(whole.content[1]).toEqual({ text: "é".repeat(1000), type: "text" });
  });

  test("download_blob decodes text with the type's charset or the one asked, else UTF-8", async () => {
    // "café" in windows-1252: é is the single byte 0xE9.
    const fake = fakeServer(
      () => ["x", {}],
      (url) =>
        new Response(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), {
          headers: { "content-type": url.searchParams.get("type")! },
        })
    );
    const client = await connect(fake.fetcher);
    const labelled = await call(client, "download_blob", {
      blobId: "p1",
      type: "text/plain; charset=windows-1252",
    });
    expect(json(labelled).charset).toBe("windows-1252");
    expect(labelled.content[1]).toEqual({ text: "café", type: "text" });
    const asked = await call(client, "download_blob", {
      blobId: "p1",
      charset: "iso-8859-1",
      type: "text/plain",
    });
    expect(asked.content[1]).toEqual({ text: "café", type: "text" });
    const unknown = await call(client, "download_blob", {
      blobId: "p1",
      charset: "x-no-such-charset",
      type: "text/plain",
    });
    expect(json(unknown).charset).toBe("utf-8");
  });

  test("download_blob returns small binaries as an image or a resource and refuses larger ones with their size", async () => {
    const fake = fakeServer(
      () => ["x", {}],
      (url) => {
        const blobId = url.pathname.split("/").at(4);
        if (blobId === "gone") {
          return new Response(null, { status: 404 });
        }
        if (blobId === "denied") {
          return Response.json(
            { detail: "Forbidden", type: "forbidden" },
            { status: 403 }
          );
        }
        const size = blobId === "big" ? 144_001 : 3;
        return new Response(new Uint8Array(size).fill(7), {
          headers: {
            "content-length": String(size),
            "content-type": url.searchParams.get("type")!,
          },
        });
      }
    );
    const client = await connect(fake.fetcher);
    const image = await call(client, "download_blob", {
      blobId: "img",
      type: "image/png",
    });
    expect(json(image)).toEqual({
      accountId: "A1",
      blobId: "img",
      size: 3,
      type: "image/png",
    });
    expect(image.content[1]).toEqual({
      data: "BwcH",
      mimeType: "image/png",
      type: "image",
    });

    const pdf = await call(client, "download_blob", {
      blobId: "doc",
      name: "a.pdf",
      type: "application/pdf",
    });
    expect(pdf.content[1]).toEqual({
      resource: {
        blob: "BwcH",
        mimeType: "application/pdf",
        uri: "http://localhost:8787/jmap/download/A1/doc/a.pdf?type=application%2Fpdf",
      },
      type: "resource",
    });

    const big = await call(client, "download_blob", { blobId: "big" });
    expect(big.isError).toBe(true);
    expect(text(big)).toContain(
      "tooLarge: Blob big has 144001 bytes and download_blob returns at most 144000"
    );
    const gone = await call(client, "download_blob", { blobId: "gone" });
    expect(gone.isError).toBe(true);
    expect(text(gone)).toBe("notFound: Blob gone was not found in Account A1");
    const denied = await call(client, "download_blob", { blobId: "denied" });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toBe("forbidden: Forbidden");
  });

  test("download_blob stops reading a body at the cap and cancels the rest", async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelled = true;
      },
      pull: (controller) => {
        pulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const client = await connect(
      fakeServer(
        () => ["x", {}],
        () =>
          new Response(endless, {
            headers: { "content-type": "application/pdf" },
          })
      ).fetcher
    );
    const result = await call(client, "download_blob", {
      blobId: "big",
      type: "application/pdf",
    });
    expect(text(result)).toContain("more than 144000 bytes");
    expect(cancelled).toBe(true);
    // 144,000 bytes are three 64 KiB chunks; the stream may have pulled one ahead.
    expect(pulled).toBeLessThanOrEqual(4);
  });

  test("download_blob and upload_blob refuse an Account outside the Session, dot segments and another origin before any blob request", async () => {
    const fake = fakeServer(() => ["x", {}]);
    const client = await connect(fake.fetcher);
    const unknown = await call(client, "download_blob", {
      accountId: "X9",
      blobId: "b1",
    });
    expect(text(unknown)).toBe(
      "accountNotFound: Account X9 is not in this credential's Session"
    );
    const upload = await call(client, "upload_blob", {
      accountId: "X9",
      content: "BwcH",
      type: "application/pdf",
    });
    expect(upload.isError).toBe(true);
    const dots = await Promise.all(
      [{ blobId: ".." }, { blobId: "b1", name: "." }].map((args) =>
        call(client, "download_blob", args)
      )
    );
    expect(dots.map((result) => text(result))).toEqual([
      "invalidArguments: blobId cannot be ..",
      "invalidArguments: name cannot be .",
    ]);
    const blobRequests = fake.fetcher.mock.calls.filter(
      ([input]) => !String(input).endsWith("/.well-known/jmap")
    );
    expect(blobRequests).toEqual([]);

    const elsewhere = fakeServer(() => ["x", {}], undefined, {
      ...sessionDocument,
      downloadUrl:
        "https://elsewhere.example/jmap/download/{accountId}/{blobId}/{name}?type={type}",
      uploadUrl: "https://elsewhere.example/jmap/upload/{accountId}",
    });
    const redirected = await connect(elsewhere.fetcher);
    const down = await call(redirected, "download_blob", { blobId: "b1" });
    expect(text(down)).toBe(
      "invalidResponse: The Session's blob URL names another origin"
    );
    const up = await call(redirected, "upload_blob", {
      content: "BwcH",
      type: "application/pdf",
    });
    expect(text(up)).toBe(
      "invalidResponse: The Session's blob URL names another origin"
    );
    expect(elsewhere.fetcher).toHaveBeenCalledTimes(1);
  });

  test("upload_blob posts the decoded bytes, and send_email attaches blobs by id with their charset", async () => {
    const uploads: { path: string; type: string; bytes: number[] }[] = [];
    const fake = fakeServer(
      mailHandler({ created: { send: { id: "s1" } } }),
      (url, init) => {
        const bytes = [...(init!.body as Uint8Array)];
        uploads.push({
          bytes,
          path: url.pathname,
          type: new Headers(init?.headers).get("content-type")!,
        });
        return Response.json({
          accountId: "A1",
          blobId: "u1",
          size: bytes.length,
          type: "application/pdf",
        });
      }
    );
    const client = await connect(fake.fetcher);
    const uploaded = await call(client, "upload_blob", {
      content: "Bw\ncH\r\n",
      type: "application/pdf",
    });
    expect(json(uploaded)).toEqual({
      accountId: "A1",
      blobId: "u1",
      size: 3,
      type: "application/pdf",
    });
    expect(uploads).toEqual([
      { bytes: [7, 7, 7], path: "/jmap/upload/A1", type: "application/pdf" },
    ]);

    const tooLarge = await call(client, "upload_blob", {
      content: Buffer.alloc(144_001).toString("base64"),
      type: "application/pdf",
    });
    expect(tooLarge.isError).toBe(true);
    expect(text(tooLarge)).toContain("more than the 192000");
    const garbled = await call(client, "upload_blob", {
      content: "not base64!",
      type: "application/pdf",
    });
    expect(text(garbled)).toBe(
      "invalidArguments: content is not base64 (RFC 4648, padded)"
    );
    expect(uploads).toHaveLength(1);

    await call(client, "send_email", {
      attachments: [
        { blobId: "u1", name: "report.pdf", type: "application/pdf" },
        { blobId: "p2", charset: "windows-1252", type: "text/plain" },
      ],
      from: "agent@example.com",
      subject: "Report",
      text: "Attached",
      to: [{ email: "person@example.org" }],
    });
    const [emailSet] = fake.requests.at(-1)!.methodCalls;
    expect(emailSet![1]).toMatchObject({
      create: {
        draft: {
          attachments: [
            {
              blobId: "u1",
              disposition: "attachment",
              name: "report.pdf",
              type: "application/pdf",
            },
            {
              blobId: "p2",
              charset: "windows-1252",
              disposition: "attachment",
              type: "text/plain",
            },
          ],
          textBody: [{ partId: "body", type: "text/plain" }],
        },
      },
    });
  });

  test("a method error without a description names the method the tool called", async () => {
    const client = await connect(
      fakeServer(() => ["error", { type: "accountReadOnly" }]).fetcher
    );
    const update = await call(client, "update_emails", {
      ids: ["e1"],
      keywords: { $seen: true },
    });
    expect(update.isError).toBe(true);
    expect(text(update)).toBe(
      "accountReadOnly: Email/set was refused, and the server gave no description"
    );
    expect(text(await call(client, "list_mailboxes"))).toBe(
      "accountReadOnly: Mailbox/get was refused, and the server gave no description"
    );

    const unexplained = await connect(
      fakeServer(
        mailHandler({ notCreated: { send: { type: "forbiddenFrom" } } })
      ).fetcher
    );
    expect(
      text(
        await call(unexplained, "send_email", {
          identityId: "i1",
          subject: "s",
          text: "t",
          to: [{ email: "x@example.org" }],
        })
      )
    ).toBe(
      "forbiddenFrom: EmailSubmission/set refused the create, and the server gave no description; the message stays a draft, Email e9"
    );
  });

  test("update_emails builds one patch for every id and reports refusals as an error", async () => {
    const fake = fakeServer((name) => [
      name,
      { notUpdated: { e2: { type: "notFound" } }, updated: { e1: null } },
    ]);
    const client = await connect(fake.fetcher);
    const result = await call(client, "update_emails", {
      ids: ["e1", "e2"],
      keywords: { $flagged: false, $seen: true, "a/b~c": true },
      moveToMailboxId: "mb-ar",
    });
    expect(result.isError).toBe(true);
    expect(json(result)).toEqual({
      accountId: "A1",
      notUpdated: { e2: { type: "notFound" } },
      updated: ["e1"],
    });
    const patch = {
      "keywords/$flagged": null,
      "keywords/$seen": true,
      "keywords/a~1b~0c": true,
      mailboxIds: { "mb-ar": true },
    };
    expect(fake.requests[0]!.methodCalls[0]![1]).toEqual({
      accountId: "A1",
      update: { e1: patch, e2: patch },
    });

    const empty = await call(client, "update_emails", { ids: ["e1"] });
    expect(empty.isError).toBe(true);
    const mixed = await call(client, "update_emails", {
      addToMailboxIds: ["mb-x"],
      ids: ["e1"],
      moveToMailboxId: "mb-ar",
    });
    expect(text(mixed)).toContain("moveToMailboxId replaces every Mailbox");
    const both = await call(client, "update_emails", {
      addToMailboxIds: ["mb-x"],
      ids: ["e1"],
      removeFromMailboxIds: ["mb-x"],
    });
    expect(text(both)).toContain(
      "Mailbox mb-x is in both addToMailboxIds and removeFromMailboxIds"
    );
    expect(fake.requests).toHaveLength(1);
  });

  test("list_grants reads the Grants of an Account with the Grants capability", async () => {
    const grant = {
      email: "ada@example.com",
      id: "g1",
      isOwner: false,
      name: "Ada",
      principalId: "P1",
      role: "member",
    };
    const fake = fakeServer((name) => [name, { list: [grant] }]);
    const client = await connect(fake.fetcher);
    const result = await call(client, "list_grants", { accountId: "S1" });
    expect(json(result)).toEqual({ accountId: "S1", grants: [grant] });
    expect(fake.requests[0]).toEqual({
      methodCalls: [["Grant/get", { accountId: "S1" }, "g"]],
      using: [CORE, "urn:cubby:ext:grants"],
    });
  });

  test("set_grant creates, changes the Role of, or destroys the Principal's Grant, and reports a refusal", async () => {
    const held = {
      email: "ada@example.com",
      id: "g1",
      isOwner: false,
      name: "Ada",
      principalId: "P1",
      role: "member",
    };
    const sets: Record<string, unknown>[] = [];
    let answer: Record<string, unknown> = {};
    const fake = fakeServer((name, args) => {
      if (name === "Grant/get") {
        return [name, { list: [held] }];
      }
      sets.push(args);
      return [name, answer];
    });
    const client = await connect(fake.fetcher);

    answer = { created: { grant: { id: "g2" } } };
    expect(
      json(
        await call(client, "set_grant", { principalId: "P2", role: "reader" })
      )
    ).toEqual({
      accountId: "A1",
      change: "created",
      grantId: "g2",
      principalId: "P2",
      role: "reader",
    });
    answer = { updated: { g1: null } };
    expect(
      json(
        await call(client, "set_grant", { principalId: "P1", role: "admin" })
      )
    ).toMatchObject({ change: "updated", grantId: "g1", role: "admin" });
    answer = { destroyed: ["g1"] };
    expect(
      json(await call(client, "set_grant", { principalId: "P1", role: "none" }))
    ).toMatchObject({ change: "destroyed", grantId: null, role: null });
    expect(sets).toEqual([
      {
        accountId: "A1",
        create: { grant: { principalId: "P2", role: "reader" } },
      },
      { accountId: "A1", update: { g1: { role: "admin" } } },
      { accountId: "A1", destroy: ["g1"] },
    ]);

    // Revoking a Grant the Principal does not hold writes nothing.
    const missing = await call(client, "set_grant", {
      principalId: "P9",
      role: "none",
    });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toMatch(/^notFound: Principal P9 holds no Grant/u);
    expect(sets).toHaveLength(3);

    answer = {
      notUpdated: {
        g1: {
          description:
            "only an admin of the Account, or the Operator, changes its Grants",
          type: "forbidden",
        },
      },
    };
    const refused = await call(client, "set_grant", {
      principalId: "P1",
      role: "reader",
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toBe(
      "forbidden: only an admin of the Account, or the Operator, changes its Grants"
    );
  });

  test("search_events expands a window in the Calendars capability, earliest first", async () => {
    const fake = fakeServer((name) =>
      name === "CalendarEvent/query"
        ? [name, { ids: ["ev1_20261214T100000"], position: 0, total: 1 }]
        : [
            name,
            {
              list: [
                {
                  baseEventId: "ev1",
                  id: "ev1_20261214T100000",
                  title: "Standup",
                },
              ],
            },
          ]
    );
    const client = await connect(fake.fetcher);
    const filter = {
      after: "2026-12-14T00:00:00",
      before: "2026-12-21T00:00:00",
      inCalendar: "c1",
    };
    const result = json(
      await call(client, "search_events", {
        expandRecurrences: true,
        filter,
        timeZone: "Europe/Berlin",
      })
    );
    expect(result).toEqual({
      accountId: "A1",
      events: [
        { baseEventId: "ev1", id: "ev1_20261214T100000", title: "Standup" },
      ],
      nextPosition: null,
      position: 0,
      total: 1,
    });
    const [request] = fake.requests;
    expect(request!.using).toEqual([CORE, CALENDARS]);
    const [query, get] = request!.methodCalls;
    expect(query).toEqual([
      "CalendarEvent/query",
      {
        accountId: "A1",
        calculateTotal: true,
        expandRecurrences: true,
        filter,
        limit: 20,
        position: 0,
        sort: [{ isAscending: true, property: "start" }],
        timeZone: "Europe/Berlin",
      },
      "q",
    ]);
    expect(get![1]).toMatchObject({
      "#ids": { name: "CalendarEvent/query", path: "/ids", resultOf: "q" },
      properties: expect.arrayContaining([
        "utcStart",
        "utcEnd",
        "recurrenceId",
      ]),
    });
  });

  test("search_contacts and the list tools ask in the Contacts and Calendars capabilities", async () => {
    const fake = fakeServer((name) =>
      name === "ContactCard/query"
        ? [name, { ids: ["k1"], position: 0, total: 1 }]
        : [name, { list: [{ id: name === "ContactCard/get" ? "k1" : "b1" }] }]
    );
    const client = await connect(fake.fetcher);
    expect(
      json(await call(client, "search_contacts", { filter: { text: "ada" } }))
    ).toMatchObject({ contacts: [{ id: "k1" }], total: 1 });
    expect(
      json(await call(client, "list_address_books", { accountId: "S1" }))
    ).toEqual({ accountId: "S1", addressBooks: [{ id: "b1" }], total: 1 });
    expect(json(await call(client, "list_calendars"))).toEqual({
      accountId: "A1",
      calendars: [{ id: "b1" }],
      total: 1,
    });
    const [search, books, calendars] = fake.requests;
    expect(search!.using).toEqual([CORE, CONTACTS]);
    expect(search!.methodCalls[0]![1]).toEqual({
      accountId: "A1",
      calculateTotal: true,
      filter: { text: "ada" },
      limit: 20,
      position: 0,
      sort: null,
    });
    expect(books).toEqual({
      methodCalls: [
        [
          "AddressBook/get",
          {
            accountId: "S1",
            ids: null,
            properties: [
              "id",
              "name",
              "description",
              "isDefault",
              "isSubscribed",
              "myRights",
            ],
          },
          "l",
        ],
      ],
      using: [CORE, CONTACTS],
    });
    expect(calendars!.using).toEqual([CORE, CALENDARS]);
    expect(calendars!.methodCalls[0]![0]).toBe("Calendar/get");
  });

  test("read_event and read_contact return the object whole, notFound when missing, cut at maxBytes", async () => {
    const event = {
      calendarIds: { c1: true },
      description: "d".repeat(5000),
      id: "ev1",
      title: "Review",
    };
    const fake = fakeServer((name, args) => [
      name,
      {
        list: (args.ids as string[]).includes("ev1") ? [event] : [],
        notFound: [],
      },
    ]);
    const client = await connect(fake.fetcher);
    expect(json(await call(client, "read_event", { id: "ev1" }))).toEqual({
      accountId: "A1",
      event,
    });
    expect(fake.requests[0]).toEqual({
      methodCalls: [
        ["CalendarEvent/get", { accountId: "A1", ids: ["ev1"] }, "g"],
      ],
      using: [CORE, CALENDARS],
    });
    const missing = await call(client, "read_contact", { id: "k9" });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toBe(
      "notFound: ContactCard k9 was not found in Account A1"
    );
    expect(fake.requests[1]!.using).toEqual([CORE, CONTACTS]);
    const cut = await call(client, "read_event", { id: "ev1", maxBytes: 1000 });
    expect(new TextEncoder().encode(text(cut)).length).toBeLessThanOrEqual(
      1000
    );
    expect(text(cut)).toContain("[truncated: ");
  });

  test("create, update and delete of an event or a contact are one /set each, a refusal its SetError", async () => {
    const sets: { name: string; args: Record<string, unknown> }[] = [];
    let answer: Record<string, unknown> = {};
    const fake = fakeServer((name, args) => {
      sets.push({ args, name });
      return [name, answer];
    });
    const client = await connect(fake.fetcher);

    answer = { created: { new: { id: "ev9", uid: "u9" } } };
    expect(
      json(
        await call(client, "create_event", {
          calendarId: "c1",
          event: { calendarIds: { c2: true }, title: "Review" },
        })
      )
    ).toEqual({ accountId: "A1", eventId: "ev9" });
    answer = { updated: { ev9: null } };
    expect(
      json(
        await call(client, "update_event", {
          id: "ev9_20261214T100000",
          patch: { title: "Moved" },
        })
      )
    ).toEqual({ accountId: "A1", eventId: "ev9_20261214T100000" });
    answer = { destroyed: ["ev9"] };
    expect(json(await call(client, "delete_event", { id: "ev9" }))).toEqual({
      accountId: "A1",
      eventId: "ev9",
    });
    answer = { created: { new: { id: "k9" } } };
    expect(
      json(
        await call(client, "create_contact", {
          accountId: "S1",
          addressBookId: "b1",
          contact: { name: { full: "Ada" } },
        })
      )
    ).toEqual({ accountId: "S1", contactId: "k9" });
    answer = { updated: { k9: null } };
    await call(client, "update_contact", {
      id: "k9",
      patch: { "addressBookIds/b2": true },
    });
    answer = { destroyed: ["k9"] };
    await call(client, "delete_contact", { id: "k9" });

    expect(sets).toEqual([
      {
        args: {
          accountId: "A1",
          create: { new: { calendarIds: { c1: true }, title: "Review" } },
        },
        name: "CalendarEvent/set",
      },
      {
        args: {
          accountId: "A1",
          update: { ev9_20261214T100000: { title: "Moved" } },
        },
        name: "CalendarEvent/set",
      },
      {
        args: { accountId: "A1", destroy: ["ev9"] },
        name: "CalendarEvent/set",
      },
      {
        args: {
          accountId: "S1",
          create: {
            new: { addressBookIds: { b1: true }, name: { full: "Ada" } },
          },
        },
        name: "ContactCard/set",
      },
      {
        args: {
          accountId: "A1",
          update: { k9: { "addressBookIds/b2": true } },
        },
        name: "ContactCard/set",
      },
      { args: { accountId: "A1", destroy: ["k9"] }, name: "ContactCard/set" },
    ]);
    expect(fake.requests.map((request) => request.using)).toEqual([
      ...Array.from({ length: 3 }, () => [CORE, CALENDARS]),
      ...Array.from({ length: 3 }, () => [CORE, CONTACTS]),
    ]);

    answer = {
      notCreated: {
        new: {
          description: "an event is in exactly one known calendar",
          type: "invalidProperties",
        },
      },
    };
    const notCreated = await call(client, "create_event", {
      calendarId: "c9",
      event: {},
    });
    expect(notCreated.isError).toBe(true);
    expect(text(notCreated)).toBe(
      "invalidProperties: an event is in exactly one known calendar"
    );
    answer = { notUpdated: { k9: { type: "accountReadOnly" } } };
    const notUpdated = await call(client, "update_contact", {
      id: "k9",
      patch: { "name/full": "Ada L" },
    });
    expect(text(notUpdated)).toBe(
      "accountReadOnly: ContactCard/set refused the change, and the server gave no description"
    );
    answer = { notDestroyed: { ev1: { type: "notFound" } } };
    const notDestroyed = await call(client, "delete_event", { id: "ev1" });
    expect(notDestroyed.isError).toBe(true);
    expect(text(notDestroyed)).toMatch(/^notFound: /u);
  });
});

describe("cubby mcp", () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.close();
    }
  });

  test("serves MCP on stdio as the environment's credential and keeps stdout to the protocol", async () => {
    const seen: string[] = [];
    const http = createServer((request, response) => {
      seen.push(
        `${request.method} ${request.url} ${request.headers.authorization}`
      );
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(sessionDocument));
    });
    servers.push(http);
    // oxlint-disable-next-line promise/avoid-new -- settled by the listen callback
    await new Promise<void>((resolve) => {
      http.listen(0, "127.0.0.1", resolve);
    });
    const { port } = http.address() as AddressInfo;
    const transport = new StdioClientTransport({
      args: [path.join(import.meta.dirname, "../src/index.ts"), "mcp"],
      command: "bun",
      env: {
        CUBBY_TOKEN: "agent-app-password",
        CUBBY_URL: `http://127.0.0.1:${port}`,
        PATH: process.env.PATH ?? "",
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "1" });
    // A stdout line that is not a protocol message reaches the client as an error.
    const errors: Error[] = [];
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's one error callback
    client.onerror = (error) => {
      errors.push(error);
    };
    await client.connect(transport);
    const result = (await client.callTool({
      arguments: {},
      name: "session",
    })) as CallToolResult;
    expect(json(result)).toMatchObject({ username: "agent@example.com" });
    expect(seen).toEqual(["GET /.well-known/jmap Bearer agent-app-password"]);
    await client.close();
    expect(errors).toEqual([]);
  });

  test("stops with status 0 when its input ends", async () => {
    const child = spawn(
      "bun",
      [path.join(import.meta.dirname, "../src/index.ts"), "mcp"],
      {
        env: {
          CUBBY_TOKEN: "agent-app-password",
          CUBBY_URL: "http://127.0.0.1:9",
          PATH: process.env.PATH ?? "",
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    // oxlint-disable-next-line promise/avoid-new -- settled by the child's exit
    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", resolve);
    });
    child.stdin.end();
    expect(await exited).toBe(0);
    expect(stdout).toBe("");
  });
});

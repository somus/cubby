/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- the flow is one ordered conversation with the Worker */
// End to end through the real Worker handlers (`fetch`, `email`) and Durable Objects: seed, Session,
// inbound delivery, query and get, move, upload and download, a submission sent by the Account's
// alarm through a fake SEND binding, a Share link with maxDownloads 1, and the outbound sandbox.
import {
  createExecutionContext,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";

import type { Account } from "../../src/account/account-do";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const bindings = env as unknown as Env;
// Secrets are not Wrangler bindings; set them before any Durable Object reads its env.
bindings.INTERNAL_MARKER = "e2e-marker";
bindings.BOOTSTRAP_TOKEN = "e2e-bootstrap";

const ORIGIN = "https://localhost:8787";
const OPERATOR = "operator@example.test";
const FRIEND = "friend@example.net";
const STRANGER = "stranger@example.net";
const MAIL = "urn:ietf:params:jmap:mail";
const USING = [
  "urn:ietf:params:jmap:core",
  MAIL,
  "urn:ietf:params:jmap:submission",
  "urn:cubby:ext",
];

type Invocation = [string, Record<string, unknown>, string];

interface Flow {
  accountId: string;
  auth: Record<string, string>;
  stub: DurableObjectStub<Account>;
}

const sleep = (ms: number) => scheduler.wait(ms);

const fetchWorker = async (
  path: string,
  init: RequestInit = {}
): Promise<Response> => {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, init),
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  return response;
};

const jmap = async (
  flow: Flow,
  methodCalls: Invocation[]
): Promise<Invocation[]> => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using: USING }),
    headers: { ...flow.auth, "content-type": "application/json" },
    method: "POST",
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { methodResponses: Invocation[] };
  return body.methodResponses;
};

/** The arguments of one method response, which must not be an error. */
const args = (responses: Invocation[], index = 0) => {
  const [name, value] = responses[index] ?? [];
  expect(name).not.toBe("error");
  return value as Record<string, unknown>;
};

/** `POST /admin/dev/seed`: a ready Domain and its first Operator, with an app password. */
const seed = async (): Promise<Flow> => {
  const seeded = await fetchWorker("/admin/dev/seed", {
    body: JSON.stringify({
      setup: {
        accessAudience: "local-dev",
        accessCertsUrl:
          "https://example.cloudflareaccess.com/cdn-cgi/access/certs",
        address: OPERATOR,
        canonicalHost: "localhost:8787",
        domain: "example.test",
      },
    }),
    headers: {
      authorization: `Bearer ${bindings.BOOTSTRAP_TOKEN}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  expect(seeded.status).toBe(200);
  const { appPassword, operator } = (await seeded.json()) as {
    appPassword: string;
    operator: { account: { id: string } };
  };
  const accountId = operator.account.id;
  return {
    accountId,
    auth: { authorization: `Bearer ${appPassword}` },
    stub: bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(accountId)
    ) as DurableObjectStub<Account>,
  };
};

/** The seed's settings push reaches the Account through the Directory outbox, after the response. */
const settingsPushed = async (flow: Flow): Promise<boolean> => {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const pushed = await runInDurableObject(flow.stub, (_object, state) =>
      state.storage.sql
        .exec<{ value: string }>(
          "SELECT value FROM meta WHERE key = 'settings_json'"
        )
        .toArray()
        .some((row) => row.value.includes(OPERATOR))
    );
    if (pushed) {
      return true;
    }
    await sleep(20);
  }
  return false;
};

/** One inbound message through the exported `email()` handler; returns the SMTP rejects. */
const receive = async (
  messageId = "e2e-1",
  entity: readonly string[] = [
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Hello, this is an ordinary message.",
    "",
  ]
): Promise<string[]> => {
  const raw = new TextEncoder().encode(
    [
      "From: Sender <sender@example.net>",
      `To: Operator <${OPERATOR}>`,
      "Subject: Hello from outside",
      `Message-ID: <${messageId}@example.net>`,
      "Date: Tue, 13 Oct 2026 12:00:00 +0000",
      ...entity,
    ].join("\r\n")
  );
  const rejects: string[] = [];
  const execution = createExecutionContext();
  await worker.email(
    {
      from: "sender@example.net",
      headers: new Headers(),
      raw: new Blob([raw]).stream(),
      rawSize: raw.byteLength,
      setReject: (reason: string) => rejects.push(reason),
      to: OPERATOR,
    } as unknown as ForwardableEmailMessage,
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  return rejects;
};

const roleMailboxes = async (flow: Flow) => {
  const list = args(
    await jmap(flow, [
      ["Mailbox/get", { accountId: flow.accountId, ids: null }, "m"],
    ])
  ).list as { id: string; role: string | null }[];
  const byRole = (role: string) =>
    list.find((mailbox) => mailbox.role === role)?.id ?? "";
  return { drafts: byRole("drafts"), inbox: byRole("inbox") };
};

/** Email/query in the Inbox, then Email/get by back-reference. */
const inboxMessages = async (flow: Flow, inbox: string) => {
  const found = await jmap(flow, [
    [
      "Email/query",
      { accountId: flow.accountId, filter: { inMailbox: inbox } },
      "q",
    ],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
        accountId: flow.accountId,
        properties: ["subject", "mailboxIds"],
      },
      "g",
    ],
  ]);
  return {
    ids: args(found, 0).ids as string[],
    list: args(found, 1).list as {
      id: string;
      mailboxIds: Record<string, boolean>;
      subject: string;
    }[],
  };
};

/** Mailbox/set creates a folder, Email/set moves the message there; returns both views. */
const moveToNewMailbox = async (flow: Flow, emailId: string) => {
  const { accountId } = flow;
  const moved = await jmap(flow, [
    ["Mailbox/set", { accountId, create: { box: { name: "Projects" } } }, "c"],
    [
      "Email/set",
      { accountId, update: { [emailId]: { mailboxIds: { "#box": true } } } },
      "u",
    ],
    [
      "Email/get",
      { accountId, ids: [emailId], properties: ["mailboxIds"] },
      "g",
    ],
  ]);
  const created = args(moved, 0).created as Record<string, { id: string }>;
  const [after] = args(moved, 2).list as {
    mailboxIds: Record<string, boolean>;
  }[];
  return {
    mailboxIds: after?.mailboxIds ?? {},
    projects: created.box?.id ?? "",
    updated: Object.keys(args(moved, 1).updated as object),
  };
};

const upload = async (flow: Flow, content: string): Promise<string> => {
  const uploaded = await fetchWorker(`/jmap/upload/${flow.accountId}`, {
    body: content,
    headers: {
      ...flow.auth,
      "content-length": String(content.length),
      "content-type": "text/plain",
    },
    method: "POST",
  });
  expect(uploaded.status).toBe(200);
  return ((await uploaded.json()) as { blobId: string }).blobId;
};

const download = async (flow: Flow, blobId: string): Promise<string> => {
  const response = await fetchWorker(
    `/jmap/download/${flow.accountId}/${blobId}/notes.txt?type=text/plain`,
    { headers: flow.auth }
  );
  expect(response.status).toBe(200);
  return new TextDecoder().decode(await response.arrayBuffer());
};

/**
 * Replaces the Account DO's SEND binding with a recorder that accepts every message, and sets the
 * other bindings given.
 */
const fakeSend = async (flow: Flow, more: Partial<Env> = {}) => {
  const sent: { from: string; to: string }[] = [];
  await runInDurableObject(flow.stub, (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      ...more,
      SEND: {
        send: (message: EmailMessage) => {
          sent.push({ from: message.from, to: message.to });
          return Promise.resolve({ messageId: "provider-e2e-1" });
        },
      } as unknown as SendEmail,
    };
  });
  return sent;
};

/** Identity, draft and EmailSubmission in one request; returns the Submission id. */
const submit = async (
  flow: Flow,
  drafts: string,
  to = [FRIEND]
): Promise<string> => {
  const { accountId } = flow;
  const submitted = await jmap(flow, [
    ["Identity/set", { accountId, create: { me: { email: OPERATOR } } }, "i"],
    [
      "Email/set",
      {
        accountId,
        create: {
          draft: {
            bodyValues: { body: { value: "Hi there" } },
            from: [{ email: OPERATOR }],
            keywords: { $draft: true, $seen: true },
            mailboxIds: { [drafts]: true },
            subject: "Outbound",
            textBody: [{ partId: "body", type: "text/plain" }],
            to: to.map((email) => ({ email })),
          },
        },
      },
      "d",
    ],
    [
      "EmailSubmission/set",
      {
        accountId,
        create: { send: { emailId: "#draft", identityId: "#me" } },
      },
      "s",
    ],
  ]);
  const created = args(submitted, 2).created as Record<string, { id: string }>;
  return created.send?.id ?? "";
};

const submissionStatus = async (flow: Flow, id: string) => {
  const [submission] = args(
    await jmap(flow, [
      [
        "EmailSubmission/get",
        {
          accountId: flow.accountId,
          ids: [id],
          properties: ["undoStatus", "deliveryStatus"],
        },
        "s",
      ],
    ])
  ).list as {
    deliveryStatus: Record<string, unknown> | null;
    undoStatus: string;
  }[];
  return submission;
};

/** CalendarEvent/set create with sendSchedulingMessages: an iMIP REQUEST from OPERATOR to `to`. */
const invite = async (flow: Flow, to: string[]) => {
  const call = async (methodCalls: Invocation[]) => {
    const response = await fetchWorker("/jmap/api", {
      body: JSON.stringify({
        methodCalls,
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:calendars"],
      }),
      headers: { ...flow.auth, "content-type": "application/json" },
      method: "POST",
    });
    return ((await response.json()) as { methodResponses: Invocation[] })
      .methodResponses;
  };
  const [calendar] = args(
    await call([
      ["Calendar/get", { accountId: flow.accountId, ids: null }, "0"],
    ])
  ).list as { id: string }[];
  const attendees = Object.fromEntries(
    to.map((email, i) => [
      `a${i}`,
      {
        "@type": "Participant",
        calendarAddress: `mailto:${email}`,
        expectReply: true,
        participationStatus: "needs-action",
        roles: { attendee: true },
      },
    ])
  );
  const created = args(
    await call([
      [
        "CalendarEvent/set",
        {
          accountId: flow.accountId,
          create: {
            e: {
              calendarIds: { [calendar?.id ?? ""]: true },
              duration: "PT1H",
              organizerCalendarAddress: `mailto:${OPERATOR}`,
              participants: {
                ...attendees,
                o: {
                  "@type": "Participant",
                  calendarAddress: `mailto:${OPERATOR}`,
                  participationStatus: "accepted",
                  roles: { owner: true },
                },
              },
              start: "2026-11-02T10:00:00",
              timeZone: "Europe/Paris",
              title: "Interop",
            },
          },
          sendSchedulingMessages: true,
        },
        "0",
      ],
    ])
  ).created as Record<string, unknown>;
  expect(created).toHaveProperty("e");
};

/** Share/set create with maxDownloads 1; returns the public link's path. */
const share = async (flow: Flow, blobId: string): Promise<string> => {
  const shared = await jmap(flow, [
    [
      "Share/set",
      {
        accountId: flow.accountId,
        create: {
          link: {
            blobId,
            maxDownloads: 1,
            name: "notes.txt",
            type: "text/plain",
          },
        },
      },
      "sh",
    ],
  ]);
  const created = args(shared).created as Record<string, { url: string }>;
  const url = created.link?.url ?? "";
  expect(url).toMatch(/^https:\/\/localhost:8787\/s\//u);
  return new URL(url).pathname;
};

/** The first public download; the Account posts the token to the Directory after its commit. */
const firstShareDownload = async (path: string): Promise<Response> => {
  let response = await fetchWorker(path);
  for (
    let attempt = 0;
    attempt < 500 && response.status === 404;
    attempt += 1
  ) {
    await sleep(20);
    response = await fetchWorker(path);
  }
  return response;
};

/** The Inbox's one message: its text part's body value from Email/get, and the part blob's download. */
const renderedAndDownloaded = async (flow: Flow, inbox: string) => {
  const {
    ids: [id],
  } = await inboxMessages(flow, inbox);
  const [rendered] = args(
    await jmap(flow, [
      [
        "Email/get",
        {
          accountId: flow.accountId,
          fetchTextBodyValues: true,
          ids: [id],
          properties: ["textBody", "bodyValues"],
        },
        "g",
      ],
    ])
  ).list as {
    bodyValues: Record<string, { value: string }>;
    textBody: { blobId: string; partId: string }[];
  }[];
  const [textPart] = rendered?.textBody ?? [];
  return {
    bodyValue: rendered?.bodyValues[textPart?.partId ?? ""]?.value,
    downloaded: await download(flow, textPart?.blobId ?? ""),
  };
};

/** A card's photo downloads by its k blobId until the card changes. */
const cardPhotoDownloads = async (flow: Flow) => {
  const photo = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
  const contacts = async (methodCalls: Invocation[]) => {
    const response = await fetchWorker("/jmap/api", {
      body: JSON.stringify({
        methodCalls,
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:contacts"],
      }),
      headers: { ...flow.auth, "content-type": "application/json" },
      method: "POST",
    });
    return ((await response.json()) as { methodResponses: Invocation[] })
      .methodResponses;
  };
  const books = args(
    await contacts([
      ["AddressBook/get", { accountId: flow.accountId, ids: null }, "0"],
    ])
  ).list as { id: string }[];
  const created = args(
    await contacts([
      [
        "ContactCard/set",
        {
          accountId: flow.accountId,
          create: {
            c: {
              addressBookIds: { [books[0]?.id ?? ""]: true },
              media: {
                p: {
                  kind: "photo",
                  uri: `data:image/jpeg;base64,${btoa(String.fromCodePoint(...photo))}`,
                },
              },
            },
          },
        },
        "0",
      ],
      [
        "ContactCard/get",
        {
          accountId: flow.accountId,
          ids: ["#c"],
          properties: ["media"],
        },
        "1",
      ],
    ]),
    1
  ).list as { id: string; media: Record<string, { blobId: string }> }[];
  const cardId = created[0]?.id ?? "";
  const photoId = created[0]?.media.p?.blobId ?? "";
  const fetched = await fetchWorker(
    `/jmap/download/${flow.accountId}/${photoId}/photo.jpg?type=image/jpeg`,
    { headers: flow.auth }
  );
  expect(fetched.status).toBe(200);
  expect(fetched.headers.get("content-type")).toBe("image/jpeg");
  expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(photo);
  await contacts([
    [
      "ContactCard/set",
      {
        accountId: flow.accountId,
        update: { [cardId]: { name: { full: "Renamed" } } },
      },
      "0",
    ],
  ]);
  const stale = await fetchWorker(
    `/jmap/download/${flow.accountId}/${photoId}/photo.jpg`,
    { headers: flow.auth }
  );
  expect(stale.status).toBe(404);
  await stale.arrayBuffer();
};

describe("Cubby end to end in workerd", () => {
  test("seed, receive, read, move, upload, send and share", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const flow = await seed();
    const session = await fetchWorker("/.well-known/jmap", {
      headers: flow.auth,
    });
    expect(session.status).toBe(200);
    const { primaryAccounts } = (await session.json()) as {
      primaryAccounts: Record<string, string>;
    };
    expect(primaryAccounts[MAIL]).toBe(flow.accountId);
    expect(await settingsPushed(flow)).toBe(true);

    expect(await receive()).toEqual([]);
    const { drafts, inbox } = await roleMailboxes(flow);
    const messages = await inboxMessages(flow, inbox);
    expect(messages.ids).toHaveLength(1);
    expect(messages.list).toEqual([
      expect.objectContaining({ subject: "Hello from outside" }),
    ]);
    const emailId = messages.ids[0] ?? "";
    expect(messages.list[0]?.mailboxIds[inbox]).toBe(true);

    const moved = await moveToNewMailbox(flow, emailId);
    expect(moved.updated).toEqual([emailId]);
    expect(moved.mailboxIds[moved.projects]).toBe(true);
    expect(moved.mailboxIds).not.toHaveProperty(inbox);
    const emptied = await inboxMessages(flow, inbox);
    expect(emptied.ids).toEqual([]);

    const content = "attachment bytes for the share";
    const blobId = await upload(flow, content);
    expect(await download(flow, blobId)).toBe(content);
    // A client may expand {name} to the empty string (meli does): the path then ends in a slash.
    const unnamed = await fetchWorker(
      `/jmap/download/${flow.accountId}/${blobId}/?type=text/plain`,
      { headers: flow.auth }
    );
    expect(unnamed.status).toBe(200);
    expect(unnamed.headers.get("content-disposition")).toBe("attachment");
    expect(await unnamed.text()).toBe(content);

    const sent = await fakeSend(flow);
    const submissionId = await submit(flow, drafts);
    expect(submissionId).not.toBe("");
    expect(await runDurableObjectAlarm(flow.stub)).toBe(true);
    expect(sent).toEqual([{ from: OPERATOR, to: FRIEND }]);
    const submission = await submissionStatus(flow, submissionId);
    expect(submission?.undoStatus).toBe("final");
    expect(submission?.deliveryStatus).toHaveProperty([FRIEND]);

    const path = await share(flow, blobId);
    const first = await firstShareDownload(path);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("application/octet-stream");
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(new TextDecoder().decode(await first.arrayBuffer())).toBe(content);
    const second = await fetchWorker(path);
    expect(second.status).toBe(404);
    await second.arrayBuffer();

    // The outbound sandbox, wired from the Account's own env: FRIEND is outside example.test, so
    // the Submission is refused before any send, and the alert allowlist naming FRIEND exactly does
    // not reach a Submission.
    const sandboxed = await fakeSend(flow, {
      OUTBOUND_ALERT_RECIPIENTS: FRIEND,
      OUTBOUND_RECIPIENT_SCOPE: "own-domains",
    });
    const refusedId = await submit(flow, drafts);
    expect(refusedId).not.toBe("");
    expect(await runDurableObjectAlarm(flow.stub)).toBe(true);
    expect(sandboxed).toEqual([]);
    const refused = await submissionStatus(flow, refusedId);
    expect(refused?.deliveryStatus).toMatchObject({
      [FRIEND]: {
        delivered: "no",
        smtpReply:
          "550 5.7.1 Recipient outside the outbound sandbox (E_RECIPIENT_OUTSIDE_SANDBOX)",
      },
    });

    // The test allowlist, from the Account's own env: with the sandbox still on, a Submission and an
    // iMIP invitation reach FRIEND, listed exactly, and STRANGER, unlisted, is still refused.
    const tested = await fakeSend(flow, {
      OUTBOUND_RECIPIENT_SCOPE: "own-domains",
      OUTBOUND_TEST_RECIPIENTS: FRIEND,
    });
    const testedId = await submit(flow, drafts, [FRIEND, STRANGER]);
    expect(await runDurableObjectAlarm(flow.stub)).toBe(true);
    expect(tested).toEqual([{ from: OPERATOR, to: FRIEND }]);
    const testedStatus = await submissionStatus(flow, testedId);
    expect(testedStatus?.deliveryStatus).toMatchObject({
      [FRIEND]: { delivered: "queued" },
      [STRANGER]: {
        delivered: "no",
        smtpReply:
          "550 5.7.1 Recipient outside the outbound sandbox (E_RECIPIENT_OUTSIDE_SANDBOX)",
      },
    });
    tested.length = 0;
    await invite(flow, [FRIEND, STRANGER]);
    expect(await runDurableObjectAlarm(flow.stub)).toBe(true);
    expect(tested.map((mail) => mail.to)).toEqual([FRIEND]);

    // With the sandbox off the test allowlist changes nothing: STRANGER is sent too.
    const unsandboxed = await fakeSend(flow, {
      OUTBOUND_RECIPIENT_SCOPE: "",
      OUTBOUND_TEST_RECIPIENTS: FRIEND,
    });
    await submit(flow, drafts, [FRIEND, STRANGER]);
    expect(await runDurableObjectAlarm(flow.stub)).toBe(true);
    expect(unsandboxed.map((mail) => mail.to).toSorted()).toEqual([
      FRIEND,
      STRANGER,
    ]);

    // A part blob downloads as the bytes Email/get renders its body value from, also for
    // quoted-printable trailing white space longer than a line may be.
    expect(
      await receive("e2e-qp", [
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        `Hello${" ".repeat(2000)}`,
        "world",
        "",
      ])
    ).toEqual([]);
    const { bodyValue, downloaded } = await renderedAndDownloaded(flow, inbox);
    expect(bodyValue).toBe("Hello\nworld\n");
    // A body value's line breaks are LF.
    expect(downloaded.replaceAll("\r\n", "\n")).toBe(bodyValue);

    await cardPhotoDownloads(flow);
  });
});

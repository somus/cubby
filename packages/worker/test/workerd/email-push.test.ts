/// <reference types="@cloudflare/vitest-plugin/types" />
// JMAP Email Delivery Push (draft-ietf-jmap-emailpush-03) end to end: the capability in the
// Session, a PushSubscription in the shape Bulwark 1.17.1 creates it, and inbound mail through the
// exported `email()` handler reaching the matching subscription as an EmailPush, and no other.
import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { Env } from "../../src/env";
import worker from "../../src/index";

const bindings = env as unknown as Env;
// Secrets are not Wrangler bindings; set them before any Durable Object reads its env.
bindings.INTERNAL_MARKER = "email-push-marker";
bindings.BOOTSTRAP_TOKEN = "email-push-bootstrap";

const ORIGIN = "https://localhost:8787";
const OPERATOR = "operator@example.test";
const PUSH = "https://push.example.net/";
const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const EMAIL_PUSH = "urn:ietf:params:jmap:emailpush";

type Responses = [string, Record<string, unknown>, string][];
interface Post {
  url: string;
  urgency: string | null;
  body: Record<string, unknown>;
}

afterEach(() => vi.unstubAllGlobals());

const fetchWorker = async (path: string, init: RequestInit = {}) => {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, init),
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  return response;
};

const seed = async () => {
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
  return { accountId: operator.account.id, auth: `Bearer ${appPassword}` };
};

const jmap = async (
  auth: string,
  methodCalls: unknown[],
  using = [CORE, MAIL]
): Promise<Responses> => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using }),
    headers: { authorization: auth, "content-type": "application/json" },
    method: "POST",
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { methodResponses: Responses })
    .methodResponses;
};

const receive = async (n: number): Promise<void> => {
  const raw = new TextEncoder().encode(
    [
      "From: Sender <sender@example.net>",
      `To: Operator <${OPERATOR}>`,
      `Subject: Delivery ${n}`,
      `Message-ID: <email-push-${n}@example.net>`,
      "Date: Wed, 14 Oct 2026 12:00:00 +0000",
      "Content-Type: text/plain; charset=utf-8",
      "",
      `Message number ${n}.`,
      "",
    ].join("\r\n")
  );
  const execution = createExecutionContext();
  await worker.email(
    {
      from: "sender@example.net",
      headers: new Headers(),
      raw: new Blob([raw]).stream(),
      rawSize: raw.byteLength,
      setReject: (reason: string) => {
        throw new Error(reason);
      },
      to: OPERATOR,
    } as unknown as ForwardableEmailMessage,
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
};

/** Records every Web Push post under `PUSH` and answers 201; any other fetch goes through. */
const recordPushPosts = () => {
  const posts: Post[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (!request.url.startsWith(PUSH)) {
        return realFetch(input, init);
      }
      posts.push({
        body: (await request.json()) as Record<string, unknown>,
        urgency: request.headers.get("urgency"),
        url: request.url,
      });
      return new Response(null, { status: 201 });
    })
  );
  return posts;
};

/** Polls `check` every 20 ms, for up to 10 s. */
const waitFor = async (check: () => boolean, attempts = 500): Promise<void> => {
  if (check() || attempts === 0) {
    return;
  }
  await scheduler.wait(20);
  await waitFor(check, attempts - 1);
};

/** Creates and verifies a subscription, as RFC 8620 §7.2.2 describes, using `using`. */
const subscribe = async (
  auth: string,
  posts: Post[],
  create: Record<string, unknown>,
  using: string[]
): Promise<string> => {
  const [[, created]] = (await jmap(
    auth,
    [["PushSubscription/set", { create: { new: create } }, "c"]],
    using
  )) as Responses & [[string, Record<string, unknown>, string]];
  const { id } = (created as { created: { new: { id: string } } }).created.new;
  await waitFor(() => posts.some((post) => post.url === create.url));
  const [verification] = posts.splice(
    posts.findIndex((post) => post.url === create.url),
    1
  );
  await jmap(
    auth,
    [
      [
        "PushSubscription/set",
        {
          update: {
            [id]: { verificationCode: verification?.body.verificationCode },
          },
        },
        "v",
      ],
    ],
    [CORE]
  );
  return id;
};

describe("Email Delivery Push", () => {
  test("advertises the capability and pushes Bulwark's subscription the Email ids its filter matches", async () => {
    const posts = recordPushPosts();
    const { accountId, auth } = await seed();

    const sessionResponse = await fetchWorker("/.well-known/jmap", {
      headers: { authorization: auth },
    });
    const session = (await sessionResponse.json()) as {
      capabilities: Record<string, unknown>;
      accounts: Record<
        string,
        { accountCapabilities: Record<string, unknown> }
      >;
    };
    expect(session.capabilities[EMAIL_PUSH]).toEqual({});
    expect(
      session.accounts[accountId]?.accountCapabilities[EMAIL_PUSH]
    ).toEqual({});

    const [[, mailboxes]] = (await jmap(auth, [
      ["Mailbox/get", { accountId, properties: ["id", "role"] }, "m"],
    ])) as Responses & [[string, Record<string, unknown>, string]];
    const { list } = mailboxes as { list: { id: string; role: string }[] };
    const inbox = list.find((mailbox) => mailbox.role === "inbox")?.id;
    const junk = list.find((mailbox) => mailbox.role === "junk")?.id;

    // Bulwark 1.17.1's create, as its `createPushSubscription` and `h` build it: no keys (its relay
    // encrypts), `types` EmailDelivery, a 90-day expiry, and one config per Account.
    const bulwark = `${PUSH}bulwark`;
    await subscribe(
      auth,
      posts,
      {
        deviceClientId: "bulwark-device",
        emailPush: {
          [accountId]: {
            filter: {
              conditions: [
                { notKeyword: "$junk" },
                { inMailboxOtherThan: [junk] },
              ],
              operator: "AND",
            },
            properties: ["id", "threadId"],
            urgency: "high",
          },
        },
        expires: new Date(Date.now() + 90 * 86_400_000).toISOString(),
        types: ["EmailDelivery"],
        url: bulwark,
      },
      [CORE, EMAIL_PUSH]
    );
    // The draft's §5 example in shape: no StateChange, and a filter this mail does not match; with no
    // keys it may ask only which Email arrived.
    const flagged = `${PUSH}flagged`;
    await subscribe(
      auth,
      posts,
      {
        deviceClientId: "flagged-device",
        emailPush: {
          [accountId]: {
            filter: {
              conditions: [{ hasKeyword: "$flagged" }, { inMailbox: "999" }],
              operator: "OR",
            },
            properties: ["id", "receivedAt"],
          },
        },
        types: [],
        url: flagged,
      },
      [CORE, EMAIL_PUSH]
    );

    await receive(1);
    await waitFor(
      () => posts.filter((post) => post.url === bulwark).length >= 2
    );
    await scheduler.wait(100);

    const [[, query]] = (await jmap(auth, [
      [
        "Email/get",
        { accountId, ids: null, properties: ["threadId", "mailboxIds"] },
        "q",
      ],
    ])) as Responses & [[string, Record<string, unknown>, string]];
    const [email] = (
      query as { list: { id: string; threadId: string; mailboxIds: object }[] }
    ).list;
    expect(email?.mailboxIds).toEqual({ [inbox as string]: true });

    const pushes = posts.filter((post) => post.body["@type"] === "EmailPush");
    expect(pushes).toEqual([
      {
        body: {
          "@type": "EmailPush",
          accountId,
          emails: [{ id: email?.id, threadId: email?.threadId }],
          state: (query as { state: string }).state,
        },
        urgency: "high",
        url: bulwark,
      },
    ]);
    expect(
      posts.filter((post) => post.body["@type"] === "StateChange")
    ).toEqual([
      expect.objectContaining({
        urgency: null,
        url: bulwark,
      }),
    ]);
    expect(posts.some((post) => post.url === flagged)).toBe(false);

    // Bulwark reads its subscriptions back with `emailPush` among the properties.
    const [[, listed]] = (await jmap(
      auth,
      [
        [
          "PushSubscription/get",
          {
            ids: null,
            properties: [
              "id",
              "deviceClientId",
              "verificationCode",
              "expires",
              "types",
              "emailPush",
            ],
          },
          "g",
        ],
      ],
      [CORE, EMAIL_PUSH]
    )) as Responses & [[string, Record<string, unknown>, string]];
    const found = (listed as { list: Record<string, unknown>[] }).list.find(
      (sub) => sub.deviceClientId === "bulwark-device"
    );
    expect(found?.emailPush).toEqual({
      [accountId]: expect.objectContaining({ urgency: "high" }),
    });
  });
});

/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, promise/avoid-new -- push frames are read in order, and a WebSocket message needs a Promise adapter */
// The EmailDelivery push type (RFC 8621 §1.5) end to end: inbound mail through the exported
// `email()` handler reaches an EventSource, a WebSocket and a Web Push subscription; a Keyword change
// moves Email but not EmailDelivery.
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
bindings.INTERNAL_MARKER = "push-delivery-marker";
bindings.BOOTSTRAP_TOKEN = "push-delivery-bootstrap";

const ORIGIN = "https://localhost:8787";
const OPERATOR = "operator@example.test";
const PUSH_URL = "https://push.example.net/delivery";
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

type Changed = Record<string, Record<string, string>>;
interface StateChange {
  "@type": string;
  changed: Changed;
}

afterEach(() => vi.unstubAllGlobals());

const sleep = (ms: number) => scheduler.wait(ms);

/** A request whose response may stream: the execution context is not awaited. */
const open = (path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`${ORIGIN}${path}`, init),
    bindings,
    createExecutionContext()
  );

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
  // The Account's first use (the EventSource open) takes its settings from the Directory.
  return { accountId: operator.account.id, auth: `Bearer ${appPassword}` };
};

const jmap = async (auth: string, methodCalls: unknown[]) => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using: USING }),
    headers: { authorization: auth, "content-type": "application/json" },
    method: "POST",
  });
  expect(response.status).toBe(200);
  const { methodResponses } = (await response.json()) as {
    methodResponses: [string, Record<string, unknown>, string][];
  };
  for (const [name] of methodResponses) {
    expect(name).not.toBe("error");
  }
  return methodResponses;
};

/** The arguments of the first method response. */
const args = (responses: [string, Record<string, unknown>, string][]) =>
  responses[0]?.[1] ?? {};

/** One inbound message through the exported `email()` handler. */
const receive = async (n: number): Promise<void> => {
  const raw = new TextEncoder().encode(
    [
      "From: Sender <sender@example.net>",
      `To: Operator <${OPERATOR}>`,
      `Subject: Delivery ${n}`,
      `Message-ID: <push-delivery-${n}@example.net>`,
      "Date: Wed, 14 Oct 2026 12:00:00 +0000",
      "Content-Type: text/plain; charset=utf-8",
      "",
      `Message number ${n}.`,
      "",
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
  expect(rejects).toEqual([]);
};

/** Reads `data:` payloads of SSE `state` events. */
const events = (body: ReadableStream<Uint8Array>) => {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    cancel: () => reader.cancel(),
    async next(): Promise<StateChange> {
      while (true) {
        const end = buffer.indexOf("\n\n");
        if (end !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          if (/^event: ?state$/mu.test(frame) && data) {
            return JSON.parse(data) as StateChange;
          }
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) {
          throw new Error("EventSource closed");
        }
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
  };
};

/** Queues every message of a WebSocket for in-order reads. */
const frames = (socket: WebSocket) => {
  const queued: StateChange[] = [];
  const waiting: ((frame: StateChange) => void)[] = [];
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(event.data as string) as StateChange;
    const resolve = waiting.shift();
    if (resolve) {
      resolve(frame);
    } else {
      queued.push(frame);
    }
  });
  return {
    next: (): Promise<StateChange> => {
      const frame = queued.shift();
      return frame
        ? Promise.resolve(frame)
        : new Promise((resolve) => {
            waiting.push(resolve);
          });
    },
  };
};

/** Records every Web Push post to `PUSH_URL` and answers 201; any other fetch goes through. */
const recordPushPosts = () => {
  const posts: StateChange[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (!request.url.startsWith(PUSH_URL)) {
        return realFetch(input, init);
      }
      posts.push((await request.json()) as StateChange);
      return new Response(null, { status: 201 });
    })
  );
  return posts;
};

/** A Web Push subscription for EmailDelivery only, verified as RFC 8620 §7.2 describes. */
const subscribe = async (auth: string, posts: StateChange[]) => {
  const created = await jmap(auth, [
    [
      "PushSubscription/set",
      {
        create: {
          phone: {
            deviceClientId: "phone",
            types: ["EmailDelivery"],
            url: PUSH_URL,
          },
        },
      },
      "c",
    ],
  ]);
  const { id } = (args(created) as { created: { phone: { id: string } } })
    .created.phone;
  const [verification] = posts.splice(0);
  const { verificationCode } = verification as unknown as {
    verificationCode: string;
  };
  await jmap(auth, [
    ["PushSubscription/set", { update: { [id]: { verificationCode } } }, "v"],
  ]);
};

const openStream = async (auth: string, types: string) => {
  const response = await open(
    `/jmap/eventsource?types=${types}&closeafter=no&ping=0`,
    { headers: { authorization: auth } }
  );
  expect(response.status).toBe(200);
  return events(response.body as ReadableStream<Uint8Array>);
};

/** An RFC 8887 WebSocket with push enabled for all types. */
const openPushSocket = async (auth: string) => {
  const response = await open("/jmap/ws", {
    headers: {
      authorization: auth,
      "sec-websocket-protocol": "jmap",
      upgrade: "websocket",
    },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) {
    throw new Error("workerd did not return a WebSocket");
  }
  socket.accept();
  const pushed = frames(socket);
  socket.send(
    JSON.stringify({ "@type": "WebSocketPushEnable", dataTypes: null })
  );
  return { pushed, socket };
};

/** Sets `$seen` on the Account's only Email. */
const markSeen = async (auth: string, accountId: string) => {
  const query = await jmap(auth, [["Email/query", { accountId }, "q"]]);
  const [emailId = ""] = (args(query) as { ids: string[] }).ids;
  await jmap(auth, [
    [
      "Email/set",
      { accountId, update: { [emailId]: { "keywords/$seen": true } } },
      "s",
    ],
  ]);
};

const waitForPosts = async (posts: StateChange[], count: number) => {
  for (let attempt = 0; attempt < 500 && posts.length < count; attempt += 1) {
    await sleep(20);
  }
};

describe("EmailDelivery push", () => {
  test("moves on inbound delivery only, through EventSource, WebSocket and Web Push", async () => {
    const posts = recordPushPosts();
    const { accountId, auth } = await seed();
    const states = (frame: StateChange) => frame.changed[accountId] ?? {};
    await subscribe(auth, posts);
    const stream = await openStream(auth, "EmailDelivery");
    const { pushed, socket } = await openPushSocket(auth);

    try {
      const initial = await stream.next();
      expect(initial.changed).toEqual({
        [accountId]: { EmailDelivery: expect.any(String) },
      });
      const start = states(initial).EmailDelivery;
      expect(states(await pushed.next()).EmailDelivery).toBe(start);

      await receive(1);
      const delivered = states(await stream.next()).EmailDelivery;
      expect(delivered).not.toBe(start);
      let frame = await pushed.next();
      while (states(frame).EmailDelivery !== delivered) {
        frame = await pushed.next();
      }
      expect(states(frame).Email).toBe(delivered);

      // A Keyword change moves Email; EmailDelivery stays where it was.
      await markSeen(auth, accountId);
      const read = states(await pushed.next());
      expect(read.Email).toEqual(expect.any(String));
      expect(read.Email).not.toBe(delivered);
      expect(read).not.toHaveProperty("EmailDelivery");

      // Account posts are ordered, so the next EmailDelivery frame anywhere is the second delivery.
      await receive(2);
      const second = await stream.next();
      const deliveredAgain = states(second).EmailDelivery;
      expect(deliveredAgain).not.toBe(delivered);
      expect(second.changed).toEqual({
        [accountId]: { EmailDelivery: deliveredAgain },
      });

      await waitForPosts(posts, 2);
      expect(posts).toEqual(
        [delivered, deliveredAgain].map((state) => ({
          "@type": "StateChange",
          changed: { [accountId]: { EmailDelivery: state } },
          pushState: expect.any(String),
        }))
      );
    } finally {
      socket.close();
      await stream.cancel();
    }
  });
});

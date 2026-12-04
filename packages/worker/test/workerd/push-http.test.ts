/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- SSE frames are read in order from one stream */
// End-to-end push through the Worker: real HTTP routing, Directory, Account and PushHub objects.
import { CORE, MAIL } from "@cubby/jmap";
import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { Env } from "../../src/env";
import { app } from "../../src/http/app";

const bindings = env as unknown as Env;
// Secrets are not Wrangler bindings; set them before any Durable Object reads its env.
bindings.INTERNAL_MARKER = "push-http-marker";
bindings.BOOTSTRAP_TOKEN = "push-http-bootstrap";

afterEach(() => vi.unstubAllGlobals());

const call = (path: string, init: RequestInit = {}) =>
  app.fetch(
    new Request(`https://mail.example.com${path}`, init),
    bindings,
    createExecutionContext()
  );

const bootstrap = (() => {
  let done: Promise<{ auth: string; accountId: string }> | null = null;
  return () => {
    done ??= (async () => {
      const response = await call("/admin/setup", {
        body: JSON.stringify({
          accessAudience: "audience",
          accessCertsUrl:
            "https://team.cloudflareaccess.com/cdn-cgi/access/certs",
          address: "owner@example.com",
          canonicalHost: "mail.example.com",
          domain: "example.com",
        }),
        headers: {
          authorization: `Bearer ${bindings.BOOTSTRAP_TOKEN}`,
          "content-type": "application/json",
        },
        method: "POST",
      });
      expect(response.status).toBe(201);
      const { appPassword } = (await response.json()) as {
        appPassword: string;
      };
      const auth = `Bearer ${appPassword}`;
      const discovered = await call("/.well-known/jmap", {
        headers: { authorization: auth },
      });
      const session = (await discovered.json()) as {
        primaryAccounts: Record<string, string>;
      };
      return { accountId: session.primaryAccounts[MAIL] ?? "", auth };
    })();
    return done;
  };
})();

const api = async (auth: string, methodCalls: unknown[]) => {
  const response = await call("/jmap/api", {
    body: JSON.stringify({ methodCalls, using: [CORE, MAIL] }),
    headers: { authorization: auth, "content-type": "application/json" },
    method: "POST",
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    methodResponses: [string, Record<string, unknown>, string][];
  };
};

interface StateChange {
  "@type": string;
  changed: Record<string, Record<string, string>>;
}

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

describe("push through the Worker", () => {
  test("an EventSource receives the StateChange of a Mailbox/set made through /jmap/api", async () => {
    const { accountId, auth } = await bootstrap();
    const response = await call(
      "/jmap/eventsource?types=*&closeafter=no&ping=0",
      { headers: { authorization: auth } }
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const stream = events(response.body as ReadableStream<Uint8Array>);
    try {
      const initial = await stream.next();
      expect(initial["@type"]).toBe("StateChange");
      const before = initial.changed[accountId]?.Mailbox;
      expect(before).toEqual(expect.any(String));

      const set = await api(auth, [
        [
          "Mailbox/set",
          { accountId, create: { box: { name: "Pushed" } } },
          "s",
        ],
      ]);
      expect(set.methodResponses[0]?.[1]).toHaveProperty("created.box.id");

      let change = await stream.next();
      while (change.changed[accountId]?.Mailbox === before) {
        change = await stream.next();
      }
      expect(change.changed[accountId]?.Mailbox).not.toBe(before);
    } finally {
      await stream.cancel();
    }
  });

  test("PushSubscription/set create through /jmap/api reaches the User's hub", async () => {
    const posts: Request[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo, init?: RequestInit) => {
        posts.push(new Request(input, init));
        return Promise.resolve(new Response(null, { status: 201 }));
      })
    );
    const { accountId, auth } = await bootstrap();
    const result = await api(auth, [
      ["Mailbox/get", { accountId, ids: null }, "boxes"],
      [
        "PushSubscription/set",
        {
          create: {
            phone: {
              deviceClientId: "device-1",
              url: "https://push.example.net/endpoint",
            },
          },
        },
        "create",
      ],
      ["PushSubscription/get", { ids: ["#phone"] }, "get"],
    ]);
    expect(result.methodResponses.map(([name, , id]) => [name, id])).toEqual([
      ["Mailbox/get", "boxes"],
      ["PushSubscription/set", "create"],
      ["PushSubscription/get", "get"],
    ]);
    const created = result.methodResponses[1]?.[1] as {
      created: { phone: { id: string } };
    };
    expect(created.created.phone.id).toMatch(/^P/u);
    expect(result.methodResponses[2]?.[1]).toMatchObject({
      list: [{ deviceClientId: "device-1", id: created.created.phone.id }],
    });
    // The hub sent the PushVerification to the subscription URL.
    expect(posts.map((post) => post.url)).toEqual([
      "https://push.example.net/endpoint",
    ]);
  });
});

/// <reference types="@cloudflare/vitest-plugin/types" />
// The Push hub's side of email push (draft-ietf-jmap-emailpush-03): which deliveries it asks an
// Account about, and how it batches EmailPush objects per subscription.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";

import { internalContext } from "../../src/contracts";
import type {
  EmailPushQuery,
  InternalContext,
  PushCaller,
  PushContext,
} from "../../src/contracts";
import { base64url } from "../../src/encoding";
import type { Env } from "../../src/env";
import type { EmailPushFrame } from "../../src/push/email-push";
import type { PushHub } from "../../src/push/push-hub-do";
import { PushStore } from "../../src/push/store";
import type { Subscription } from "../../src/push/subscriptions";
import { fakeNamespace } from "../support/fake-namespace";

const bindings = env as unknown as Env;
const marker = "email-push-hub-marker";
const userId = "email-push-hub-user";
const caller: PushCaller = {
  personalAccountId: "personal",
  roles: { personal: "admin" },
  sessionState: "session-1",
};

const vapidKeys = async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  return {
    privateJwk: (await crypto.subtle.exportKey(
      "jwk",
      pair.privateKey
    )) as JsonWebKey,
    publicKey: base64url(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer
      )
    ),
  };
};

const pushContext = (): PushContext => ({
  ...internalContext(marker, "email-push-hub", userId),
  credentialId: "credential-1",
  personalAccountId: "personal",
  roles: caller.roles,
  sessionState: caller.sessionState,
});

/** An Account that matches every delivered id and reads it as `{ id, threadId }`. */
const emailPushCalls: {
  ctx: InternalContext;
  request: { emailIds: string[]; queries: EmailPushQuery[] };
}[] = [];

const instance = async (
  name: string,
  { hang = false, points = [] as AnalyticsEngineDataPoint[] } = {}
) => {
  const stub = bindings.PUSH_HUB.get(bindings.PUSH_HUB.idFromName(name));
  const vapid = await vapidKeys();
  await runInDurableObject(stub, (object: PushHub) => {
    const holder = object as unknown as {
      env: Env;
      emailPushTimeoutMs: number;
    };
    holder.env = { ...holder.env, INTERNAL_MARKER: marker };
    holder.emailPushTimeoutMs = 50;
    holder.env.METRICS = {
      writeDataPoint: (point?: AnalyticsEngineDataPoint) => {
        if (point) {
          points.push(point);
        }
      },
    } as unknown as AnalyticsEngineDataset;
    holder.env.ACCOUNT = fakeNamespace((accountId) => ({
      emailPush: (
        ctx: InternalContext,
        request: { emailIds: string[]; queries: EmailPushQuery[] }
      ) => {
        emailPushCalls.push({ ctx, request });
        if (hang) {
          // An Account that answers long after the hub stopped waiting.
          return scheduler.wait(5000).then(() => ({ ok: false }));
        }
        return Promise.resolve({
          emails: request.queries.map(() =>
            request.emailIds.map((id) => ({ id, threadId: `T${id}` }))
          ),
          ok: true,
          state: `1.${request.emailIds.at(-1) ?? "0"}`,
        });
      },
      registerHub: () => Promise.resolve({ accountId, changed: {} }),
      unregisterHub: () => Promise.resolve(),
    }));
    holder.env.DIRECTORY = fakeNamespace(() => ({
      resolvePushCaller: () => Promise.resolve(caller),
      serverSettings: () =>
        Promise.resolve({ canonicalHost: "mail.example.com" }),
      vapid: () => Promise.resolve(vapid),
    }));
  });
  await runInDurableObject(stub, (object: PushHub) =>
    object.pushMethod(pushContext(), "PushSubscription/get", {})
  );
  return stub;
};

const subscription = (
  id: string,
  emailPush: NonNullable<Subscription["emailPush"]> | null,
  types: string[] = []
): Subscription => ({
  createdAt: Date.now(),
  credentialId: "credential-1",
  deviceClientId: id,
  emailPush,
  expires: Date.now() + 60_000,
  id,
  keys: null,
  types,
  url: `https://push.example.com/${id}`,
  verificationCode: "verified",
  verified: true,
});

const bulwarkConfig = {
  personal: {
    filter: { notKeyword: "$junk" },
    properties: ["id", "threadId"],
    urgency: "high",
  },
};

/** Posts a delivery's StateChange and waits for the hub's round and its posts. */
const deliver = (stub: DurableObjectStub, ids: string[]) =>
  runInDurableObject(stub, async (object: PushHub) => {
    await object.stateChange(internalContext(marker, `d-${ids[0]}`, userId), {
      accountId: "personal",
      changed: { Email: `1.${ids.at(-1)}`, EmailDelivery: `1.${ids.at(-1)}` },
      delivered: ids,
    });
    const hub = object as unknown as {
      delivery: Promise<void> | null;
      emailPushing: Promise<void>;
      posts: Promise<void> | null;
    };
    await hub.delivery;
    await hub.emailPushing;
    await hub.posts;
  });

const recordPosts = (status: number) => {
  const posts: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      posts.push({ body: await request.json(), url: request.url });
      return new Response(null, { status });
    })
  );
  return posts;
};

afterEach(() => {
  emailPushCalls.length = 0;
  vi.unstubAllGlobals();
});

describe("Push hub email push", () => {
  test("a delivery no subscription asks email push of costs no Account call and keeps no ids", async () => {
    const posts = recordPosts(201);
    const stub = await instance("email-push-none");
    await runInDurableObject(stub, (_object, state) => {
      new PushStore(state.storage).put(
        subscription("Pstate", null, ["EmailDelivery"])
      );
    });

    await deliver(stub, ["1"]);

    expect(emailPushCalls).toEqual([]);
    expect(posts.map((post) => post.body)).toEqual([
      expect.objectContaining({ "@type": "StateChange" }),
    ]);
    await runInDurableObject(stub, (_object, state) => {
      expect(
        new PushStore(state.storage).meta("pendingEmails")
      ).toBeUndefined();
    });
  });

  test("asks the Account once per distinct config, as the User, and posts each subscription its EmailPush", async () => {
    const posts = recordPosts(201);
    const stub = await instance("email-push-two");
    await runInDurableObject(stub, (_object, state) => {
      const store = new PushStore(state.storage);
      store.put(subscription("Pa", bulwarkConfig));
      store.put(subscription("Pb", bulwarkConfig));
    });

    await deliver(stub, ["7"]);

    expect(emailPushCalls).toHaveLength(1);
    expect(emailPushCalls[0]?.ctx).toMatchObject({
      ownsAccount: true,
      role: "admin",
      userId,
    });
    expect(emailPushCalls[0]?.request).toEqual({
      emailIds: ["7"],
      queries: [
        { filter: { notKeyword: "$junk" }, properties: ["id", "threadId"] },
      ],
    });
    expect(posts.map((post) => post.url).toSorted()).toEqual([
      "https://push.example.com/Pa",
      "https://push.example.com/Pb",
    ]);
    expect(posts[0]?.body).toEqual({
      "@type": "EmailPush",
      accountId: "personal",
      emails: [{ id: "7", threadId: "T7" }],
      state: "1.7",
    });
  });

  test("a hung Account holds back no StateChange, and its round times out as a counted failure", async () => {
    const posts = recordPosts(201);
    const points: AnalyticsEngineDataPoint[] = [];
    const stub = await instance("email-push-hung", { hang: true, points });
    await runInDurableObject(stub, (_object, state) => {
      new PushStore(state.storage).put(
        subscription("Phung", bulwarkConfig, ["EmailDelivery"])
      );
    });

    await runInDurableObject(stub, async (object: PushHub) => {
      await object.stateChange(internalContext(marker, "hung", userId), {
        accountId: "personal",
        changed: { EmailDelivery: "1.9" },
        delivered: ["9"],
      });
      const hub = object as unknown as {
        delivery: Promise<void> | null;
        emailPushing: Promise<void>;
        posts: Promise<void> | null;
      };
      await hub.delivery;
      await hub.posts;
      expect(posts.map((post) => post.body)).toEqual([
        expect.objectContaining({ "@type": "StateChange" }),
      ]);
      await hub.emailPushing;
    });

    expect(emailPushCalls).toHaveLength(1);
    expect(posts).toHaveLength(1);
    expect(
      points.filter((point) =>
        point.blobs?.some((blob) => blob === "emailPush")
      )
    ).toHaveLength(1);
  });

  test("batches Emails delivered while a post waits into that post", async () => {
    const posts = recordPosts(503);
    const stub = await instance("email-push-batch");
    await runInDurableObject(stub, (_object, state) => {
      new PushStore(state.storage).put(subscription("Pbatch", bulwarkConfig));
    });

    await deliver(stub, ["1"]);
    await deliver(stub, ["2", "3"]);

    // The first post failed and waits for its retry; the next deliveries joined it.
    expect(posts).toHaveLength(1);
    await runInDurableObject(stub, (_object, state) => {
      const jobs = new PushStore(state.storage).jobsFor("Pbatch");
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.attempt).toBe(1);
      expect(JSON.parse(jobs[0]?.payload ?? "{}") as EmailPushFrame).toEqual({
        "@type": "EmailPush",
        accountId: "personal",
        emails: ["1", "2", "3"].map((id) => ({ id, threadId: `T${id}` })),
        state: "1.3",
      });
    });
  });
});

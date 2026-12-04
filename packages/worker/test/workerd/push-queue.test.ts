/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- retry attempts and due-time rewrites must remain sequential. */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";

import { internalContext } from "../../src/contracts";
import type {
  InternalContext,
  PushCaller,
  PushContext,
} from "../../src/contracts";
import { base64url, decodeBase64url } from "../../src/encoding";
import type { Env } from "../../src/env";
import type { PushHub } from "../../src/push/push-hub-do";
import type { StateFrame } from "../../src/push/state";
import { PushStore } from "../../src/push/store";
import type { PushJob } from "../../src/push/store";
import type { Subscription } from "../../src/push/subscriptions";
import type { VapidKeys } from "../../src/push/web-push";
import { fakeNamespace } from "../support/fake-namespace";
import { IO_WAIT } from "../support/io-wait";

const bindings = env as unknown as Env;
const marker = "push-queue-marker";
const userId = "push-queue-user";
const caller: PushCaller = {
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

const pushContext = (hubUserId = userId): PushContext => ({
  ...internalContext(marker, "push-queue", hubUserId),
  credentialId: "credential-1",
  roles: caller.roles,
  sessionState: caller.sessionState,
});

interface DirectoryFake {
  failing: boolean;
  /** The Directory has no VAPID key pair. */
  noVapid?: boolean;
  readVapid?: (ctx: InternalContext) => Promise<VapidKeys | null>;
}

const instance = async (
  name: string,
  fake?: DirectoryFake,
  registered: Record<string, string> = {},
  points: AnalyticsEngineDataPoint[] = [],
  hubUserId = userId
) => {
  const directoryFake = fake ?? { failing: false };
  const stub = bindings.PUSH_HUB.get(bindings.PUSH_HUB.idFromName(name));
  const vapid = await vapidKeys();
  await runInDurableObject(stub, (object: PushHub) => {
    // Every hub in the isolate shares one env object; a copy keeps each hub on its own fakes.
    const holder = object as unknown as { env: Env };
    const objectEnv = { ...holder.env };
    holder.env = objectEnv;
    objectEnv.INTERNAL_MARKER = marker;
    objectEnv.ACCOUNT = fakeNamespace((accountId) => ({
      registerHub: (_context: InternalContext) =>
        Promise.resolve({ accountId, changed: { ...registered } }),
      unregisterHub: (_context: InternalContext) => Promise.resolve(),
    }));
    objectEnv.DIRECTORY = fakeNamespace(() => ({
      resolvePushCaller: () =>
        directoryFake.failing
          ? Promise.reject(new Error("Directory unavailable"))
          : Promise.resolve(caller),
      serverSettings: () =>
        Promise.resolve({ canonicalHost: "mail.example.com" }),
      vapid: (ctx: InternalContext) =>
        directoryFake.readVapid
          ? directoryFake.readVapid(ctx)
          : Promise.resolve(directoryFake.noVapid ? null : vapid),
    }));
    objectEnv.METRICS = {
      writeDataPoint: (point?: AnalyticsEngineDataPoint) => {
        if (point) {
          points.push(point);
        }
      },
    } as unknown as AnalyticsEngineDataset;
  });
  await runInDurableObject(stub, (object: PushHub) =>
    object.pushMethod(pushContext(hubUserId), "PushSubscription/get", {})
  );
  return stub;
};

/** `stateChange` acknowledges before fan-out; this waits for the background delivery. */
const delivered = async (object: PushHub): Promise<void> => {
  await (object as unknown as { delivery: Promise<void> | null }).delivery;
};

const subscription = (id: string): Subscription => ({
  createdAt: Date.now(),
  credentialId: "credential-1",
  deviceClientId: "device-1",
  emailPush: null,
  expires: Date.now() + 60_000,
  id,
  keys: null,
  types: ["Email"],
  url: `https://push.example.com/${id}`,
  verificationCode: "verified",
  verified: true,
});

const payload = (): string =>
  JSON.stringify({
    "@type": "StateChange",
    changed: { personal: { Email: "1.1" } },
    pushState: "1",
  } satisfies StateFrame);

const job = (
  id: string,
  subscriptionId: string,
  due: number,
  attempt = 0
): PushJob => ({ attempt, due, id, payload: payload(), subscriptionId });

const seedDelivery = async (stub: DurableObjectStub, id: string) => {
  await runInDurableObject(stub, (_object, state) => {
    const store = new PushStore(state.storage);
    store.put(subscription(id));
    store.putJob(job(`job-${id}`, id, 0));
  });
};

const rowsPerSubscription = (state: DurableObjectState): number[] =>
  state.storage.sql
    .exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM push_jobs GROUP BY subscriptionId"
    )
    .toArray()
    .map(({ count }) => count);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PushHub SQL outbox", () => {
  test("reads and imports VAPID once per 16-post batch, using a rotated key on retries", async () => {
    const first = await vapidKeys();
    const rotated = await vapidKeys();
    let material = first;
    const readVapid = vi.fn(() => Promise.resolve(material));
    const stub = await instance("push-vapid-batch", {
      failing: false,
      readVapid,
    });
    const imports = vi.spyOn(crypto.subtle, "importKey");
    const authorizations: string[] = [];
    let status = 503;
    vi.stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) => {
      authorizations.push(
        new Headers(init?.headers).get("authorization") ?? ""
      );
      // Rotation during a batch must be visible to the next batch.
      material = rotated;
      return Promise.resolve(new Response(null, { status }));
    });
    await runInDurableObject(stub, (_object, state) => {
      const store = new PushStore(state.storage);
      for (let i = 0; i < 16; i += 1) {
        store.put(subscription(`batch-${i}`));
        store.putJob(job(`job-${i}`, `batch-${i}`, 0));
      }
    });

    await runInDurableObject(stub, (object: PushHub) => object.alarm());
    expect(authorizations).toHaveLength(16);
    expect.soft(readVapid).toHaveBeenCalledTimes(1);
    expect.soft(imports).toHaveBeenCalledTimes(1);
    expect(
      authorizations.every((value) => value.endsWith(`k=${first.publicKey}`))
    ).toBe(true);

    await runInDurableObject(stub, (_object, state) => {
      const store = new PushStore(state.storage);
      expect(store.jobs()).toHaveLength(16);
      for (const queued of store.jobs()) {
        expect(queued.attempt).toBe(1);
        store.putJob({ ...queued, due: 0 });
      }
    });
    status = 201;
    await runInDurableObject(stub, (object: PushHub) => object.alarm());
    expect(authorizations).toHaveLength(32);
    expect(
      authorizations
        .slice(16)
        .every((value) => value.endsWith(`k=${rotated.publicKey}`))
    ).toBe(true);
    expect(readVapid).toHaveBeenCalledTimes(2);
    expect(imports).toHaveBeenCalledTimes(2);
    await runInDurableObject(stub, (_object, state) => {
      expect(new PushStore(state.storage).jobs()).toEqual([]);
    });
    // An empty batch needs neither a lookup nor an import.
    await runInDurableObject(stub, (object: PushHub) => object.alarm());
    expect(readVapid).toHaveBeenCalledTimes(2);
    expect(imports).toHaveBeenCalledTimes(2);
    for (const { authorization, key } of [
      { authorization: authorizations[0], key: first },
      { authorization: authorizations[16], key: rotated },
    ]) {
      const token =
        authorization?.slice("vapid t=".length).split(", ")[0] ?? "";
      const [header, claims, signature] = token.split(".");
      const publicKey = await crypto.subtle.importKey(
        "raw",
        decodeBase64url(key.publicKey),
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      );
      expect(
        await crypto.subtle.verify(
          { hash: "SHA-256", name: "ECDSA" },
          publicKey,
          decodeBase64url(signature ?? ""),
          new TextEncoder().encode(`${header}.${claims}`)
        )
      ).toBe(true);
    }
  });

  test.each([
    { failure: "missing", outcome: "notPosted", reason: "vapid" },
    { failure: "directory", outcome: "notPosted", reason: "directory" },
    { failure: "import", outcome: "failed", reason: "error" },
  ])(
    "a $failure key retries normally and recovers in the next batch",
    async ({ failure, outcome, reason }) => {
      const material = await vapidKeys();
      let recovered = false;
      const readVapid = vi.fn(() => {
        if (recovered) {
          return Promise.resolve(material);
        }
        if (failure === "directory") {
          return Promise.reject(new Error("Directory unavailable"));
        }
        return Promise.resolve(
          failure === "missing"
            ? null
            : { ...material, privateJwk: { kty: "EC" } }
        );
      });
      const points: AnalyticsEngineDataPoint[] = [];
      const stub = await instance(
        `push-vapid-${failure}-recovery`,
        { failing: false, readVapid },
        {},
        points
      );
      const imports = vi.spyOn(crypto.subtle, "importKey");
      const fetchStub = vi.fn(() =>
        Promise.resolve(new Response(null, { status: 201 }))
      );
      vi.stubGlobal("fetch", fetchStub);
      for (let i = 0; i < 3; i += 1) {
        await seedDelivery(stub, `recover-${i}`);
      }

      await runInDurableObject(stub, (object: PushHub) => object.alarm());
      expect(fetchStub).not.toHaveBeenCalled();
      expect(readVapid).toHaveBeenCalledTimes(1);
      expect(imports).toHaveBeenCalledTimes(failure === "import" ? 1 : 0);
      expect(
        points
          .filter((point) => point.indexes?.[0] === "pushPosts")
          .map((point) => point.blobs?.slice(2))
      ).toEqual(Array.from({ length: 3 }, () => [outcome, reason]));
      await runInDurableObject(stub, (_object, state) => {
        const store = new PushStore(state.storage);
        expect(store.jobs()).toHaveLength(3);
        for (const queued of store.jobs()) {
          expect(queued.attempt).toBe(1);
          store.putJob({ ...queued, due: 0 });
        }
      });
      recovered = true;
      await runInDurableObject(stub, (object: PushHub) => object.alarm());
      expect(fetchStub).toHaveBeenCalledTimes(3);
      expect(readVapid).toHaveBeenCalledTimes(2);
      expect(imports).toHaveBeenCalledTimes(failure === "import" ? 2 : 1);
      await runInDurableObject(stub, (_object, state) => {
        expect(new PushStore(state.storage).jobs()).toEqual([]);
      });
    }
  );

  test("keeps VAPID batch state within its User's hub", async () => {
    const first = await vapidKeys();
    const second = await vapidKeys();
    const firstRead = vi.fn((_ctx: InternalContext) => Promise.resolve(first));
    const secondRead = vi.fn((_ctx: InternalContext) =>
      Promise.resolve(second)
    );
    const firstHub = await instance(
      "push-vapid-user-one",
      { failing: false, readVapid: firstRead },
      {},
      [],
      "user-one"
    );
    const secondHub = await instance(
      "push-vapid-user-two",
      { failing: false, readVapid: secondRead },
      {},
      [],
      "user-two"
    );
    const requests: {
      url: string;
      authorization: string | null;
      sent: string;
    }[] = [];
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push({
          authorization: request.headers.get("authorization"),
          sent: JSON.stringify([...request.headers]) + (await request.text()),
          url: request.url,
        });
        return new Response(null, { status: 201 });
      }
    );
    await seedDelivery(firstHub, "user-one");
    await seedDelivery(secondHub, "user-two");
    await Promise.all([
      runInDurableObject(firstHub, (object: PushHub) => object.alarm()),
      runInDurableObject(secondHub, (object: PushHub) => object.alarm()),
    ]);
    expect(firstRead).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: "user-one" })
    );
    expect(secondRead).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: "user-two" })
    );
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      const key = request.url.endsWith("user-one") ? first : second;
      expect(request.authorization).toContain(`k=${key.publicKey}`);
      expect(request.sent).not.toContain(first.privateJwk.d);
      expect(request.sent).not.toContain(second.privateJwk.d);
    }
  });

  test("updates a job without moving it behind newer rowids", async () => {
    const stub = bindings.PUSH_HUB.get(
      bindings.PUSH_HUB.idFromName("push-queue-order")
    );

    await runInDurableObject(stub, (_object, state) => {
      const store = new PushStore(state.storage);
      store.putJob(job("first", "subscription-a", 100));
      store.putJob(job("second", "subscription-b", 200));
      store.putJob({
        ...job("first", "subscription-a", 300, 2),
        payload: "updated",
      });

      expect(store.jobs()).toEqual([
        {
          attempt: 2,
          due: 300,
          id: "first",
          payload: "updated",
          subscriptionId: "subscription-a",
        },
        job("second", "subscription-b", 200),
      ]);
    });
  });

  test("keeps a newer due job blocked behind the delayed head for its subscription", async () => {
    const stub = bindings.PUSH_HUB.get(
      bindings.PUSH_HUB.idFromName("push-queue-heads")
    );

    await runInDurableObject(stub, (_object, state) => {
      const store = new PushStore(state.storage);
      store.putJob(job("delayed", "subscription-a", 10_000, 1));
      store.putJob(job("newer-due", "subscription-a", 0));
      store.putJob(job("other-due", "subscription-b", 0));

      expect(store.heads().map(({ id }) => id)).toEqual([
        "delayed",
        "other-due",
      ]);
      expect(store.heads().find(({ due }) => due <= 0)?.id).toBe("other-due");
    });
  });

  test("drops a failed job after the initial attempt and three retries", async () => {
    const fetchStub = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 500 }))
    );
    vi.stubGlobal("fetch", fetchStub);
    const points: AnalyticsEngineDataPoint[] = [];
    const stub = await instance(
      "push-queue-retry-limit",
      undefined,
      {},
      points
    );
    await seedDelivery(stub, "Pretry");

    for (let attempt = 0; attempt < 4; attempt += 1) {
      await runInDurableObject(stub, (object: PushHub) => object.alarm());
      if (attempt < 3) {
        await runInDurableObject(stub, (_object, state) => {
          state.storage.sql.exec("UPDATE push_jobs SET due = 0");
        });
      }
    }

    expect(fetchStub).toHaveBeenCalledTimes(4);
    // Each post is counted once, as failed with its status class.
    expect(
      points
        .filter((point) => point.indexes?.[0] === "pushPosts")
        .map((point) => point.blobs?.slice(2))
    ).toEqual(Array.from({ length: 4 }, () => ["failed", "5xx"]));
    await runInDurableObject(stub, (_object, state) => {
      const store = new PushStore(state.storage);
      expect(store.jobs()).toEqual([]);
      expect(store.get("Pretry")).toBeDefined();
    });
  });

  test("owes a dropped job's states to the subscription's next post", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchStub = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 500 }))
    );
    vi.stubGlobal("fetch", fetchStub);
    const stub = await instance("push-queue-owed");
    await runInDurableObject(stub, (_object, state) => {
      const store = new PushStore(state.storage);
      store.put({ ...subscription("Powed"), types: ["Email", "Mailbox"] });
      store.putJob(job("job-Powed", "Powed", 0));
    });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await runInDurableObject(stub, async (object: PushHub, state) => {
        state.storage.sql.exec("UPDATE push_jobs SET due = 0");
        await object.alarm();
      });
    }
    await runInDurableObject(stub, (_object, state) => {
      const store = new PushStore(state.storage);
      expect(store.jobs()).toEqual([]);
      expect(store.owed()).toEqual({ Powed: { personal: { Email: "1.1" } } });
    });

    // Only Mailbox moves; the dropped Email state rides along.
    await runInDurableObject(stub, async (object: PushHub) => {
      await object.stateChange(internalContext(marker, "owed", userId), {
        accountId: "personal",
        changed: { Mailbox: "1.2" },
      });
      await delivered(object);
    });
    await runInDurableObject(stub, (_object, state) => {
      const store = new PushStore(state.storage);
      const [next] = store.jobsFor("Powed");
      expect((JSON.parse(next?.payload ?? "{}") as StateFrame).changed).toEqual(
        { personal: { Email: "1.1", Mailbox: "1.2" } }
      );
      expect(store.owed()).toEqual({});
    });
  });

  test("sends a re-registration's newer states for the types already sent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(null, { status: 500 })))
    );
    const registered: Record<string, string> = {};
    const stub = await instance("push-queue-catch-up", undefined, registered);
    await runInDurableObject(stub, (_object, state) => {
      new PushStore(state.storage).put({
        ...subscription("Pcatch"),
        types: null,
      });
    });
    await runInDurableObject(stub, async (object: PushHub, state) => {
      await object.stateChange(internalContext(marker, "before", userId), {
        accountId: "personal",
        changed: { Email: "1.5", Mailbox: "1.5" },
      });
      await delivered(object);
      state.storage.sql.exec("DELETE FROM push_jobs");
    });

    // A restore: every state is in the next epoch, and Thread was never sent.
    Object.assign(registered, { Email: "2.0", Mailbox: "1.5", Thread: "2.0" });
    await runInDurableObject(stub, async (object: PushHub, state) => {
      // The daily re-registration, as the alarm runs it once `registeredAt` is a day old.
      new PushStore(state.storage).setMeta("registeredAt", 0);
      await (
        object as unknown as { reconcile: () => Promise<void> }
      ).reconcile();
      await delivered(object);
    });

    await runInDurableObject(stub, (_object, state) => {
      const [next] = new PushStore(state.storage).jobsFor("Pcatch");
      expect((JSON.parse(next?.payload ?? "{}") as StateFrame).changed).toEqual(
        { personal: { Email: "2.0" } }
      );
    });
  });

  test("deletes the subscription and its queued jobs on 404", async () => {
    const fetchStub = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 404 }))
    );
    vi.stubGlobal("fetch", fetchStub);
    const points: AnalyticsEngineDataPoint[] = [];
    const stub = await instance("push-queue-gone", undefined, {}, points);
    await seedDelivery(stub, "Pgone");

    await runInDurableObject(stub, (object: PushHub) => object.alarm());

    expect(fetchStub).toHaveBeenCalledOnce();
    // The end of a subscription, not a failed post.
    expect(
      points
        .filter((point) => point.indexes?.[0] === "pushPosts")
        .map((point) => point.blobs?.slice(2))
    ).toEqual([["gone", "4xx"]]);
    await runInDurableObject(stub, (_object, state) => {
      const store = new PushStore(state.storage);
      expect(store.get("Pgone")).toBeUndefined();
      expect(store.jobs()).toEqual([]);
    });
  });

  test("counts a post given up for want of a VAPID key apart from failed posts", async () => {
    const fetchStub = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 201 }))
    );
    vi.stubGlobal("fetch", fetchStub);
    const points: AnalyticsEngineDataPoint[] = [];
    const stub = await instance(
      "push-queue-no-vapid",
      { failing: false, noVapid: true },
      {},
      points
    );
    await seedDelivery(stub, "Pnovapid");

    await runInDurableObject(stub, (object: PushHub) => object.alarm());

    expect(fetchStub).not.toHaveBeenCalled();
    expect(
      points
        .filter((point) => point.indexes?.[0] === "pushPosts")
        .map((point) => point.blobs?.slice(2))
    ).toEqual([["notPosted", "vapid"]]);
  });

  test("coalesces new changes into the job waiting in backoff, newest state winning", async () => {
    const fetchStub = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 500 }))
    );
    vi.stubGlobal("fetch", fetchStub);
    const stub = await instance("push-queue-coalesce");
    await runInDurableObject(stub, (_object, state) => {
      new PushStore(state.storage).put(subscription("Pcoalesce"));
    });
    const change = (Email: string) =>
      runInDurableObject(stub, async (object: PushHub) => {
        await object.stateChange(
          internalContext(marker, `change-${Email}`, userId),
          { accountId: "personal", changed: { Email } }
        );
        await delivered(object);
      });
    const jobs = () =>
      runInDurableObject(stub, (_object, state) =>
        new PushStore(state.storage).jobsFor("Pcoalesce")
      );

    await change("1.1");
    await vi.waitFor(async () => {
      const [first] = await jobs();
      expect(first?.attempt).toBe(1);
    }, IO_WAIT);
    const [backoff] = await jobs();
    for (const state of ["1.5", "1.3", "1.4"]) {
      await change(state);
    }

    const rows = await jobs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      attempt: 1,
      due: backoff?.due,
      id: backoff?.id,
    });
    expect(
      (JSON.parse(rows[0]?.payload ?? "{}") as StateFrame).changed
    ).toEqual({ personal: { Email: "1.5" } });
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  // 200 stateChange round trips and 40 alarms; the Workers config's 30 s hang guard covers them.
  test("keeps at most two rows per subscription through hours of 500s on a busy Account", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchStub = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 500 }))
    );
    vi.stubGlobal("fetch", fetchStub);
    const stub = await instance("push-queue-pileup");
    await runInDurableObject(stub, (_object, state) => {
      const store = new PushStore(state.storage);
      store.put(subscription("Pbusy-a"));
      store.put(subscription("Pbusy-b"));
    });
    const counts: number[] = [];
    // Each round is one backoff period elapsing: a burst of changes, then the alarm retries.
    for (let round = 0; round < 40; round += 1) {
      for (let burst = 0; burst < 5; burst += 1) {
        await runInDurableObject(stub, async (object: PushHub) => {
          await object.stateChange(
            internalContext(marker, `busy-${round}-${burst}`, userId),
            {
              accountId: "personal",
              changed: { Email: `1.${round * 5 + burst + 1}` },
            }
          );
          await delivered(object);
        });
      }
      await runInDurableObject(stub, async (object: PushHub, state) => {
        state.storage.sql.exec("UPDATE push_jobs SET due = 0");
        await object.alarm();
        counts.push(...rowsPerSubscription(state));
      });
    }

    expect(fetchStub.mock.calls.length).toBeGreaterThan(40);
    expect(Math.max(...counts)).toBeLessThanOrEqual(2);
    await runInDurableObject(stub, (_object, state) => {
      const rows = new PushStore(state.storage).jobsFor("Pbusy-a");
      const latest = rows.at(-1);
      expect(
        (JSON.parse(latest?.payload ?? "{}") as StateFrame).changed
      ).toEqual({ personal: { Email: "1.200" } });
    });
  });

  test("re-arms the alarm with growing backoff when the alarm work fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(null, { status: 201 })))
    );
    const directoryFake = { failing: false };
    const stub = await instance("push-queue-alarm-failure", directoryFake);
    await runInDurableObject(stub, (_object, state) => {
      new PushStore(state.storage).put(subscription("Palarm"));
    });
    directoryFake.failing = true;

    const delays: number[] = [];
    for (let run = 0; run < 3; run += 1) {
      await runInDurableObject(stub, async (object: PushHub, state) => {
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO push_meta VALUES ('revalidatedAt', '0')"
        );
        const before = Date.now();
        await expect(object.alarm()).resolves.toBeUndefined();
        const alarm = await state.storage.getAlarm();
        expect(alarm).not.toBeNull();
        delays.push((alarm ?? 0) - before);
      });
    }
    expect(delays[0]).toBeGreaterThanOrEqual(29_000);
    expect(delays[0]).toBeLessThanOrEqual(31_000);
    expect(delays[1]).toBeGreaterThanOrEqual(59_000);
    expect(delays[2]).toBeGreaterThanOrEqual(119_000);

    directoryFake.failing = false;
    await runInDurableObject(stub, async (object: PushHub, state) => {
      await object.alarm();
      expect(
        state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM push_meta WHERE key = 'alarmFailures'"
          )
          .one().value
      ).toBe("0");
    });
  });
});

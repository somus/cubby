/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, promise/avoid-new, unicorn/no-await-expression-member -- workerd events require Promise adapters and Durable Object mutations are intentionally ordered. */
import { CORE, MAIL, RESPONSE_BUDGET } from "@cubby/jmap";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";

import { INTERNAL_HEADER, internalContext } from "../../src/contracts";
import type {
  AccountStateChange,
  InternalContext,
  PushCaller,
  PushContext,
} from "../../src/contracts";
import type { Env } from "../../src/env";
import { MAX_JSON_VALUES } from "../../src/http/jmap";
import type { PushHub } from "../../src/push/push-hub-do";
import type { Subscription } from "../../src/push/subscriptions";
import { fakeNamespace } from "../support/fake-namespace";
import { IO_WAIT } from "../support/io-wait";

const bindings = env as unknown as Env;
const marker = "push-test-internal-marker";
const userId = "push-user";

interface AccountCall {
  accountId: string;
  context: InternalContext;
}

interface Harness {
  accountCalls: {
    current: AccountCall[];
    jmap: AccountCall[];
    registered: AccountCall[];
    unregistered: AccountCall[];
  };
  /** While set, every Account `jmap` call waits on it. */
  jmapHold?: Promise<unknown>;
  caller: PushCaller | null;
  dropDuringRegister?: string;
  /** Runs once, inside the first registration of an Account. */
  duringRegister?: (accountId: string) => void;
  failAccounts?: Set<string>;
  /** While set, every Directory caller lookup waits on it, then reads `caller`. */
  hold?: Promise<unknown>;
  raceCurrentState?: AccountStateChange;
  resolveError?: Error;
  /** Lookups of these credential ids throw, as an unavailable Directory RPC would. */
  failCredentials?: Set<string>;
  settings: Record<string, unknown>;
  states: Record<string, AccountStateChange>;
  vapid: { publicKey: string; privateJwk: JsonWebKey } | null;
}

const defaultStates: Record<string, AccountStateChange> = {
  personal: {
    accountId: "personal",
    changed: { Email: "e1", Mailbox: "m1" },
  },
  shared: {
    accountId: "shared",
    changed: { Email: "e2", Thread: "t2" },
  },
};

/** Who the Directory says the User is: a WebSocket JMAP call is answered for them. */
const identity: NonNullable<PushCaller["identity"]> = {
  accounts: {
    personal: { isPersonal: true, isShared: false, name: "Ada" },
    shared: { isPersonal: false, isShared: true, name: "Team" },
  },
  displayName: "Ada",
  isOperator: false,
  kind: "sessionToken",
  personalAddresses: ["ada@example.org"],
  primaryAddress: "ada@example.org",
};

const harness = (overrides: Partial<Harness> = {}): Harness => ({
  accountCalls: { current: [], jmap: [], registered: [], unregistered: [] },
  caller: {
    identity,
    personalAccountId: "personal",
    roles: { personal: "admin", shared: "reader" },
    sessionState: "session-1",
  },
  settings: {},
  states: structuredClone(defaultStates),
  vapid: null,
  ...overrides,
});

const inject = async (stub: DurableObjectStub, testHarness: Harness) => {
  await runInDurableObject(stub, (object: PushHub) => {
    // Every hub in the isolate shares one env object; a copy keeps a late close or alarm on an
    // earlier test's hub from calling into this test's fakes.
    const holder = object as unknown as { env: Env };
    const objectEnv = { ...holder.env };
    holder.env = objectEnv;
    objectEnv.INTERNAL_MARKER = marker;
    objectEnv.ACCOUNT = fakeNamespace((accountId) => ({
      currentState: async (context: InternalContext) => {
        testHarness.accountCalls.current.push({ accountId, context });
        if (testHarness.failAccounts?.has(accountId)) {
          throw new Error("Account unavailable");
        }
        if (testHarness.raceCurrentState?.accountId === accountId) {
          const change = testHarness.raceCurrentState;
          Reflect.deleteProperty(testHarness, "raceCurrentState");
          await object.stateChange(
            internalContext(marker, "current-state-race", userId),
            change
          );
        }
        return testHarness.states[accountId] ?? { accountId, changed: {} };
      },
      /**
       * Answers each call with its own arguments. A read held past the attempt deadline gets a
       * hedge with the same `callId`, which the Account joins to it (`src/rpc-join.ts`), so it is
       * recorded once.
       */
      jmap: async (
        context: InternalContext,
        body: { methodCalls: [string, Record<string, unknown>, string][] }
      ) => {
        const hedge =
          context.callId !== undefined &&
          testHarness.accountCalls.jmap.some(
            (call) => call.context.callId === context.callId
          );
        if (!hedge) {
          testHarness.accountCalls.jmap.push({ accountId, context });
        }
        await testHarness.jmapHold;
        return { methodResponses: body.methodCalls, sessionState: "account" };
      },
      registerHub: (context: InternalContext) => {
        testHarness.accountCalls.registered.push({ accountId, context });
        if (testHarness.failAccounts?.has(accountId)) {
          return Promise.reject(new Error("Account unavailable"));
        }
        const during = testHarness.duringRegister;
        if (during) {
          Reflect.deleteProperty(testHarness, "duringRegister");
          during(accountId);
        }
        if (testHarness.dropDuringRegister === accountId) {
          Reflect.deleteProperty(testHarness, "dropDuringRegister");
          void object.dropAccount(
            internalContext(marker, "drop-during-register", userId),
            accountId
          );
        }
        return Promise.resolve(
          testHarness.states[accountId] ?? { accountId, changed: {} }
        );
      },
      unregisterHub: (context: InternalContext) => {
        testHarness.accountCalls.unregistered.push({ accountId, context });
        return Promise.resolve();
      },
    }));
    objectEnv.DIRECTORY = fakeNamespace(() => ({
      resolvePushCaller: async (_context: unknown, credentialId?: string) => {
        await testHarness.hold;
        if (credentialId && testHarness.failCredentials?.has(credentialId)) {
          throw new Error("credential lookup unavailable");
        }
        if (testHarness.resolveError) {
          throw testHarness.resolveError;
        }
        return testHarness.caller;
      },
      serverSettings: () => Promise.resolve(testHarness.settings),
      vapid: () => Promise.resolve(testHarness.vapid),
    }));
    objectEnv.METRICS = {
      writeDataPoint: () => {},
    } as unknown as AnalyticsEngineDataset;
  });
};

const instance = async (name: string, testHarness = harness()) => {
  const stub = bindings.PUSH_HUB.get(bindings.PUSH_HUB.idFromName(name));
  await inject(stub, testHarness);
  return { stub, testHarness };
};

/** `stateChange` acknowledges before fan-out; this waits for the background delivery. */
const delivered = async (object: PushHub): Promise<void> => {
  await (object as unknown as { delivery: Promise<void> | null }).delivery;
};

const pushContext = (requestId: string, withCaller = true): PushContext => ({
  ...internalContext(marker, requestId, userId),
  credentialId: "credential-1",
  ...(withCaller
    ? {
        personalAccountId: "personal",
        roles: { personal: "admin", shared: "reader" } as const,
        sessionState: "session-1",
      }
    : {}),
});

const forwarded = (path: string, context: PushContext, headers?: HeadersInit) =>
  new Request(`https://mail.example.com${path}`, {
    headers: {
      [INTERNAL_HEADER]: JSON.stringify(context),
      ...Object.fromEntries(new Headers(headers)),
    },
  });

const nextMessage = (socket: WebSocket): Promise<Record<string, unknown>> =>
  new Promise((resolve) => {
    socket.addEventListener(
      "message",
      (event) => {
        resolve(JSON.parse(event.data as string) as Record<string, unknown>);
      },
      { once: true }
    );
  });

/** The next frame's text, as sent. */
const nextText = (socket: WebSocket): Promise<string> =>
  new Promise((resolve) => {
    socket.addEventListener(
      "message",
      (event) => {
        resolve(event.data as string);
      },
      { once: true }
    );
  });

const utf8Bytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

/** A Request frame reading the Personal Account through its Account DO. */
const mailFrame = (id: string): string =>
  JSON.stringify({
    "@type": "Request",
    id,
    methodCalls: [["Email/get", { accountId: "personal", ids: [] }, "c"]],
    using: [CORE, MAIL],
  });

/** Request frames waiting in the hub for a running one to finish. */
const waitingFrames = (stub: DurableObjectStub): Promise<number> =>
  runInDurableObject(
    stub,
    (object: PushHub) =>
      (object as unknown as { waitingRequests: unknown[] }).waitingRequests
        .length
  );

/** A Request frame echoing `count` zeros: it holds 10 JSON values besides them. */
const zerosFrame = (count: number): string =>
  JSON.stringify({
    "@type": "Request",
    id: "at-limit",
    methodCalls: [
      ["Core/echo", { list: Array.from({ length: count }, () => 0) }, "c"],
    ],
    using: [CORE],
  });

/** Every frame a socket receives, read in order. */
const inbox = (socket: WebSocket) => {
  const frames: Record<string, unknown>[] = [];
  const waiters: (() => void)[] = [];
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(event.data as string) as Record<string, unknown>);
    waiters.shift()?.();
  });
  let read = 0;
  return {
    next: async (): Promise<Record<string, unknown> | undefined> => {
      if (frames.length <= read) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      read += 1;
      return frames[read - 1];
    },
  };
};

const openSocket = async (stub: DurableObjectStub, context: PushContext) => {
  const response = await stub.fetch(
    forwarded("/jmap/ws", context, {
      "sec-websocket-protocol": "jmap",
      upgrade: "websocket",
    })
  );
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) {
    throw new Error("workerd did not return a WebSocket");
  }
  socket.accept();
  return socket;
};

const enablePush = (socket: WebSocket, types: string[] | null = null) => {
  const message = nextMessage(socket);
  socket.send(
    JSON.stringify({
      "@type": "WebSocketPushEnable",
      dataTypes: types,
    })
  );
  return message;
};

const base64url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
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

const metaValue = (state: DurableObjectState, key: string): unknown =>
  JSON.parse(
    state.storage.sql
      .exec<{ value: string }>("SELECT value FROM push_meta WHERE key = ?", key)
      .toArray()[0]?.value ?? "null"
  );

/** A promise the test opens by hand. */
const gate = () => {
  let resolveGate: ((value: unknown) => void) | undefined;
  const promise = new Promise<unknown>((resolve) => {
    resolveGate = resolve;
  });
  return { open: () => resolveGate?.(null), promise };
};

/** Ages every cached caller so the next lookup goes to the Directory. */
const expireCallerCache = (object: PushHub): void => {
  const internals = object as unknown as {
    caller?: { at: number };
    credentialCallers: Map<string, { at: number }>;
  };
  for (const snapshot of internals.credentialCallers.values()) {
    snapshot.at = 0;
  }
  if (internals.caller) {
    internals.caller.at = 0;
  }
};

const verifiedSubscription = (id: string): Subscription => ({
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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PushHub in workerd", () => {
  test("guards every RPC entry point and rejects forged fetch context", async () => {
    const { stub } = await instance("push-marker");
    const bad = internalContext("forged", "bad-marker", userId);

    await runInDurableObject(stub, async (object: PushHub) => {
      const calls: (() => Promise<unknown>)[] = [
        () => object.ping(bad),
        () =>
          object.stateChange(bad, {
            accountId: "personal",
            changed: { Email: "e2" },
          }),
        () => object.dropAccount(bad, "personal"),
        () =>
          object.pushMethod(
            { ...bad, credentialId: "credential" },
            "PushSubscription/get",
            {}
          ),
      ];
      for (const call of calls) {
        await expect(Promise.resolve().then(call)).rejects.toThrow(
          "Invalid internal marker"
        );
      }
    });
    expect(
      (
        await stub.fetch(
          forwarded("/jmap/eventsource", {
            ...pushContext("bad"),
            marker: "forged",
          })
        )
      ).status
    ).toBe(403);
  });

  test("returns 503 when caller resolution faults", async () => {
    const { stub } = await instance(
      "push-caller-fault",
      harness({ resolveError: new Error("directory unavailable") })
    );

    const response = await stub.fetch(
      forwarded("/jmap/eventsource", pushContext("caller-fault", false))
    );

    expect(response.status).toBe(503);
  });

  test("streams filtered current state, then closes after the first incremental state for closeafter=state", async () => {
    const { stub, testHarness } = await instance("push-sse");

    const response = await stub.fetch(
      forwarded(
        "/jmap/eventsource?types=Email&closeafter=state&ping=0",
        pushContext("sse")
      )
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let snapshot = "";
    while (!snapshot.includes("\n\n")) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      snapshot += decoder.decode(chunk.value);
    }
    expect(snapshot).toContain("event: state");
    expect(snapshot).toContain('"personal":{"Email":"e1"}');
    expect(snapshot).toContain('"shared":{"Email":"e2"}');
    expect(snapshot).not.toContain("Mailbox");
    expect(snapshot).not.toContain("Thread");
    // Each Account is told whether it is the User's own, for their Mailbox state.
    expect(testHarness.accountCalls.current).toMatchObject([
      { accountId: "personal", context: { ownsAccount: true, role: "admin" } },
      { accountId: "shared", context: { ownsAccount: false, role: "reader" } },
    ]);

    // The connect snapshot does not count; the stream stays open for the first real change.
    await runInDurableObject(stub, (object: PushHub) =>
      object.stateChange(internalContext(marker, "sse-change", userId), {
        accountId: "personal",
        changed: { Email: "e5" },
      })
    );
    let rest = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      rest += decoder.decode(chunk.value);
    }
    expect(rest.match(/event: state/gu)).toHaveLength(1);
    expect(rest).toContain('"personal":{"Email":"e5"}');
  });

  test("coalesces a state change racing the initial close-after snapshot", async () => {
    const testHarness = harness({
      raceCurrentState: {
        accountId: "personal",
        changed: { Email: "e9" },
      },
    });
    const { stub } = await instance("push-sse-initial-race", testHarness);

    const text = await runInDurableObject(stub, async (object: PushHub) => {
      const response = await object.fetch(
        forwarded(
          "/jmap/eventsource?types=Email&closeafter=state&ping=0",
          pushContext("sse-race")
        )
      );
      return response.text();
    });
    expect(text.match(/event: state/gu)).toHaveLength(1);
    expect(text).toContain('"personal":{"Email":"e9"}');
    expect(text).toContain('"shared":{"Email":"e2"}');
    expect(text).not.toContain('"Email":"e1"');
  });

  test("upgrades JMAP WebSocket, enables push, echoes requestId, and reports malformed frames", async () => {
    const { stub } = await instance("push-websocket");
    const socket = await openSocket(stub, pushContext("ws-open"));

    expect(await enablePush(socket, ["Email"])).toMatchObject({
      "@type": "StateChange",
      changed: {
        personal: { Email: "e1" },
        shared: { Email: "e2" },
      },
    });

    const response = nextMessage(socket);
    socket.send(
      JSON.stringify({
        "@type": "Request",
        id: "request-7",
        methodCalls: [["Core/echo", { answer: 42 }, "c1"]],
        using: [CORE],
      })
    );
    expect(await response).toMatchObject({
      "@type": "Response",
      methodResponses: [["Core/echo", { answer: 42 }, "c1"]],
      requestId: "request-7",
    });

    const malformed = nextMessage(socket);
    socket.send("not-json");
    expect(await malformed).toEqual({
      "@type": "RequestError",
      detail: "the request body is not valid JSON",
      status: 400,
      type: "urn:ietf:params:jmap:error:notJSON",
    });
    socket.close(1000, "done");
  });

  test("a WebSocket JMAP call tells the Account whether it is the caller's own, from HTTP or the Directory", async () => {
    const testHarness = harness();
    const { stub } = await instance("push-owns-account", testHarness);
    // Forwarded by an older Worker, without personalAccountId: the hub asks the Directory.
    const { personalAccountId: _dropped, ...olderForward } =
      pushContext("owns-open");
    const socket = await openSocket(stub, olderForward);
    const owned = async (id: string) => {
      testHarness.accountCalls.jmap.length = 0;
      const reply = nextMessage(socket);
      socket.send(
        JSON.stringify({
          "@type": "Request",
          id,
          methodCalls: [
            ["Mailbox/get", { accountId: "personal", ids: [] }, "p"],
            ["Mailbox/get", { accountId: "shared", ids: [] }, "s"],
          ],
          using: [CORE, MAIL],
        })
      );
      await reply;
      return Object.fromEntries(
        testHarness.accountCalls.jmap.map((call) => [
          call.accountId,
          call.context.ownsAccount,
        ])
      );
    };
    expect(await owned("forwarded")).toEqual({ personal: true, shared: false });
    // Expire the forwarded caller, so the next frame resolves it from the Directory.
    await runInDurableObject(stub, (object: PushHub) => {
      const internals = object as unknown as {
        caller?: { at: number };
        credentialCallers: Map<string, { at: number }>;
      };
      internals.credentialCallers.clear();
      if (internals.caller) {
        internals.caller.at = 0;
      }
    });
    expect(await owned("resolved")).toEqual({ personal: true, shared: false });
    // A fresh caller cached by an older build has no personalAccountId: it is read again from the
    // Directory rather than taken to own nothing.
    await runInDurableObject(stub, (object: PushHub) => {
      const internals = object as unknown as {
        caller?: PushCaller & { at: number };
        credentialCallers: Map<string, PushCaller & { at: number }>;
      };
      const stale = {
        at: Date.now(),
        roles: { personal: "admin", shared: "reader" } as const,
        sessionState: "session-1",
      };
      internals.caller = stale;
      internals.credentialCallers.set("credential-1", stale);
    });
    expect(await owned("upgraded")).toEqual({ personal: true, shared: false });
    socket.close(1000, "done");
  });

  test("a stream the hub closes on revocation ends cleanly, without an error", async () => {
    const { stub } = await instance("push-drop-sse");
    const response = await stub.fetch(
      forwarded("/jmap/eventsource?ping=0", pushContext("drop-sse"))
    );
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await runInDurableObject(stub, (object: PushHub) =>
      object.dropAccount(
        internalContext(marker, "drop-sse-revoke", userId),
        "personal"
      )
    );
    // An aborted stream errors the reader, and a browser sees the connection reset.
    const end = async (): Promise<string> => {
      try {
        while (!(await reader.read()).done) {
          // Frames already queued are read through to the end.
        }
        return "ended";
      } catch {
        return "errored";
      }
    };
    await expect(end()).resolves.toBe("ended");
  });

  test("retains hibernated socket attachment and stops forwarding a dropped account", async () => {
    const { stub, testHarness } = await instance("push-hibernation");
    const socket = await openSocket(stub, pushContext("hibernate-open"));
    await enablePush(socket, ["Email"]);

    await evictDurableObject(stub);
    await inject(stub, testHarness);
    const pushed = nextMessage(socket);
    await runInDurableObject(stub, (object: PushHub) =>
      object.stateChange(internalContext(marker, "after-evict", userId), {
        accountId: "personal",
        changed: { Email: "e3", Mailbox: "m3" },
      })
    );
    expect(await pushed).toMatchObject({
      changed: { personal: { Email: "e3" } },
    });

    await runInDurableObject(stub, (object: PushHub) =>
      object.dropAccount(
        internalContext(marker, "drop-personal", userId),
        "personal"
      )
    );
    const unexpected = nextMessage(socket).then(() => true);
    await runInDurableObject(stub, async (object: PushHub) => {
      await object.stateChange(internalContext(marker, "after-drop", userId), {
        accountId: "personal",
        changed: { Email: "e4" },
      });
      await delivered(object);
    });
    expect(
      await Promise.race([
        unexpected,
        new Promise<false>((resolve) => {
          setTimeout(() => {
            resolve(false);
          }, 25);
        }),
      ])
    ).toBe(false);
    socket.close(1000, "done");
  });

  test("a StateChange carries only the types that moved", async () => {
    const { stub } = await instance("push-moved-types");
    const socket = await openSocket(stub, pushContext("moved-open"));
    await enablePush(socket);
    const post = async (changed: AccountStateChange["changed"]) => {
      const pushed = nextMessage(socket);
      await runInDurableObject(stub, async (object: PushHub) => {
        await object.stateChange(internalContext(marker, "moved", userId), {
          accountId: "personal",
          changed,
        });
        await delivered(object);
      });
      return pushed;
    };

    expect(
      (await post({ Email: "1.3", Mailbox: "1.3", Thread: "1.3" })).changed
    ).toEqual({ personal: { Email: "1.3", Mailbox: "1.3", Thread: "1.3" } });
    expect((await post({ Email: "1.4", Mailbox: "1.4" })).changed).toEqual({
      personal: { Email: "1.4", Mailbox: "1.4" },
    });
    // A state older than one already pushed moves nothing, so the next frame is the newer one.
    const next = nextMessage(socket);
    await runInDurableObject(stub, async (object: PushHub) => {
      await object.stateChange(internalContext(marker, "stale", userId), {
        accountId: "personal",
        changed: { Email: "1.2" },
      });
      await delivered(object);
    });
    expect((await post({ Thread: "1.5" })).changed).toEqual({
      personal: { Thread: "1.5" },
    });
    expect((await next).changed).toEqual({ personal: { Thread: "1.5" } });
    socket.close(1000, "done");
  });

  test("persists revocation when dropAccount races an in-flight registration", async () => {
    const testHarness = harness({
      dropDuringRegister: "personal",
    });
    const { stub } = await instance("push-register-drop-race", testHarness);

    const result = await runInDurableObject(
      stub,
      async (object: PushHub, state) => {
        const response = await object.fetch(
          forwarded("/jmap/ws", pushContext("register-race"), {
            "sec-websocket-protocol": "jmap",
            upgrade: "websocket",
          })
        );
        const meta = (key: string): string | undefined =>
          state.storage.sql
            .exec<{ value: string }>(
              "SELECT value FROM push_meta WHERE key = ?",
              key
            )
            .toArray()[0]?.value;
        // The drop's reconcile runs from the alarm, after the registration it raced.
        await vi.waitFor(
          () => {
            expect(meta("registered")).not.toContain("personal");
          },
          { interval: 10, timeout: 2000 }
        );
        const registered = JSON.parse(meta("registered") ?? "[]") as string[];
        const counterBefore = meta("counter");
        await object.stateChange(
          internalContext(marker, "post-race-change", userId),
          {
            accountId: "personal",
            changed: { Email: "e10" },
          }
        );
        await delivered(object);
        const counterAfter = meta("counter");
        response.webSocket?.accept();
        response.webSocket?.close(1000, "done");
        return {
          counterAfter,
          counterBefore,
          registered,
          status: response.status,
        };
      }
    );

    expect(result.status).toBe(101);
    expect(result.registered).not.toContain("personal");
    expect(result.registered).toContain("shared");
    expect(result.counterAfter).toBe(result.counterBefore);
    expect(testHarness.accountCalls.unregistered).toMatchObject([
      { accountId: "personal" },
    ]);
  });

  test("a refresh during a reconcile registers its Account again", async () => {
    const { stub, testHarness } = await instance("push-refresh-race");
    await runInDurableObject(stub, (object: PushHub) => {
      testHarness.duringRegister = () => {
        void object.refreshAccount(
          internalContext(marker, "refresh-during-register", userId),
          "shared"
        );
      };
    });
    const socket = await openSocket(stub, pushContext("refresh-race-open"));
    const shared = () =>
      testHarness.accountCalls.registered.filter(
        (call) => call.accountId === "shared"
      ).length;
    // Once by the reconcile the refresh raced, and once more from the alarm for the refresh.
    await vi.waitFor(
      () => {
        expect(shared()).toBe(2);
      },
      { interval: 10, timeout: 2000 }
    );
    socket.close(1000, "done");
  });

  test("a hub with no User arms no alarm after the Directory's ping", async () => {
    const { stub } = await instance("push-unbound-ping");
    const due = await runInDurableObject(
      stub,
      async (object: PushHub, state) => {
        await object.ping(internalContext(marker, "unbound-ping", userId));
        const after: (number | null)[] = [];
        for (let run = 0; run < 3; run += 1) {
          await object.alarm();
          after.push(await state.storage.getAlarm());
        }
        return after;
      }
    );
    expect(due).toEqual([null, null, null]);
  });

  test("the Directory's calls leave the reconcile to the hub's alarm", async () => {
    // The Directory calls hub after hub in one run (its outbox, the post-deploy sweep). A hub calling
    // back into it, or on to an Account, while that run waits would lend the run that call's
    // subrequest depth, deeper with every hub until Cloudflare refuses at depth 16.
    const { stub, testHarness } = await instance("push-directory-calls");
    const socket = await openSocket(stub, pushContext("directory-calls-open"));
    let lookups = 0;
    const during = await runInDurableObject(stub, async (object: PushHub) => {
      await object.alarm();
      const holder = object as unknown as { env: Env };
      holder.env = {
        ...holder.env,
        DIRECTORY: fakeNamespace(() => ({
          resolvePushCaller: () => {
            lookups += 1;
            return Promise.resolve(testHarness.caller);
          },
          serverSettings: () => Promise.resolve(testHarness.settings),
          vapid: () => Promise.resolve(testHarness.vapid),
        })),
      };
      testHarness.accountCalls.registered.length = 0;
      testHarness.accountCalls.unregistered.length = 0;
      // The Grant on "shared" is revoked; the User reaches "personal" another way now.
      testHarness.caller = {
        personalAccountId: "personal",
        roles: { personal: "admin" },
        sessionState: "session-2",
      };
      const directoryCall = internalContext(marker, "directory-call", userId);
      await object.ping(directoryCall);
      await object.refreshAccount(directoryCall, "personal");
      await object.dropAccount(directoryCall, "shared");
      const calls = {
        lookups,
        registered: testHarness.accountCalls.registered.length,
        unregistered: testHarness.accountCalls.unregistered.length,
      };
      await object.alarm();
      return calls;
    });

    expect(during).toEqual({ lookups: 0, registered: 0, unregistered: 0 });
    expect(lookups).toBeGreaterThan(0);
    expect(testHarness.accountCalls.registered).toMatchObject([
      { accountId: "personal" },
    ]);
    expect(testHarness.accountCalls.unregistered).toMatchObject([
      { accountId: "shared" },
    ]);
    socket.close(1000, "done");
  });

  test("closes the oldest connection when the configured limit is exceeded", async () => {
    const { stub } = await instance(
      "push-limit",
      harness({ settings: { "push.maxConnections": 1 } })
    );
    const first = await openSocket(stub, pushContext("first"));
    const closed = new Promise<CloseEvent>((resolve) => {
      first.addEventListener(
        "close",
        (event) => {
          resolve(event);
        },
        { once: true }
      );
    });

    const second = await openSocket(stub, pushContext("second"));

    expect((await closed).code).toBe(1008);
    expect(second.readyState).toBe(WebSocket.OPEN);
    second.close(1000, "done");
  });

  test("persists subscription verification and removes expiration through the real alarm", async () => {
    const fetchStub = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 201 }))
    );
    vi.stubGlobal("fetch", fetchStub);
    const { stub } = await instance(
      "push-subscriptions",
      harness({
        settings: { canonicalHost: "mail.example.com" },
        vapid: await vapidKeys(),
      })
    );
    const context = pushContext("subscription-create");

    const created = await runInDurableObject(stub, (object: PushHub) =>
      object.pushMethod(context, "PushSubscription/set", {
        create: {
          client: {
            deviceClientId: "device-1",
            url: "https://push.example.com/messages",
          },
        },
      })
    );
    const { client } = created.args.created as Record<string, { id: string }>;
    const { id } = client ?? {};
    expect(id).toMatch(/^P/u);
    expect(fetchStub).toHaveBeenCalledOnce();
    const before = await runInDurableObject(stub, (object: PushHub) =>
      object.pushMethod(context, "PushSubscription/get", { ids: [id] })
    );
    expect(before.args.list).toMatchObject([{ id, verificationCode: null }]);

    const subscription = await runInDurableObject(stub, (_object, state) => {
      const [result] = state.storage.sql
        .exec<{ value: string }>(
          "SELECT value FROM push_subscriptions WHERE id = ?",
          id
        )
        .toArray();
      return JSON.parse(result?.value ?? "null") as Subscription;
    });
    await runInDurableObject(stub, (object: PushHub) =>
      object.pushMethod(context, "PushSubscription/set", {
        update: {
          [id ?? ""]: { verificationCode: subscription.verificationCode },
        },
      })
    );
    const verified = await runInDurableObject(stub, (object: PushHub) =>
      object.pushMethod(context, "PushSubscription/get", { ids: [id] })
    );
    expect(verified.args.list).toMatchObject([
      { id, verificationCode: subscription.verificationCode },
    ]);

    await runInDurableObject(stub, async (object: PushHub, state) => {
      state.storage.sql.exec(
        "UPDATE push_subscriptions SET value = ? WHERE id = ?",
        JSON.stringify({
          ...subscription,
          expires: Date.now() - 1,
          verified: true,
        }),
        id
      );
      await object.alarm();
      expect(
        state.storage.sql.exec("SELECT id FROM push_subscriptions").toArray()
      ).toEqual([]);
    });
  });

  test("retries failed push jobs and deletes the subscription on 410", async () => {
    const statuses = [500, 410];
    const fetchStub = vi.fn(() =>
      Promise.resolve(new Response(null, { status: statuses.shift() ?? 500 }))
    );
    vi.stubGlobal("fetch", fetchStub);
    const { stub } = await instance(
      "push-delivery-retry",
      harness({
        settings: { canonicalHost: "mail.example.com" },
        vapid: await vapidKeys(),
      })
    );
    const context = pushContext("job-bind");
    await runInDurableObject(stub, (object: PushHub) =>
      object.pushMethod(context, "PushSubscription/get", {})
    );
    const subscription: Subscription = {
      createdAt: Date.now(),
      credentialId: "credential-1",
      deviceClientId: "device-1",
      emailPush: null,
      expires: Date.now() + 60_000,
      id: "Pdelivery",
      keys: null,
      types: ["Email"],
      url: "https://push.example.com/delivery",
      verificationCode: "verified",
      verified: true,
    };
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "INSERT INTO push_subscriptions (id, value) VALUES (?, ?)",
        subscription.id,
        JSON.stringify(subscription)
      );
    });

    await runInDurableObject(stub, (object: PushHub) =>
      object.stateChange(internalContext(marker, "job-change", userId), {
        accountId: "personal",
        changed: { Email: "e9" },
      })
    );
    await runInDurableObject(stub, (_object, state) => {
      const [job] = state.storage.sql
        .exec<{ attempt: number }>("SELECT attempt FROM push_jobs")
        .toArray();
      expect(job?.attempt).toBe(1);
      state.storage.sql.exec("UPDATE push_jobs SET due = 0");
    });
    await runInDurableObject(stub, async (object: PushHub, state) => {
      await object.alarm();
      expect(
        state.storage.sql.exec("SELECT id FROM push_subscriptions").toArray()
      ).toEqual([]);
      expect(
        state.storage.sql.exec("SELECT id FROM push_jobs").toArray()
      ).toEqual([]);
    });
  });

  test("connects despite an unavailable Account and retries its registration from the alarm", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const testHarness = harness({ failAccounts: new Set(["shared"]) });
    const { stub } = await instance("push-account-unavailable", testHarness);

    const socket = await openSocket(stub, pushContext("unavailable-ws"));
    const response = await stub.fetch(
      forwarded(
        "/jmap/eventsource?closeafter=no&ping=0",
        pushContext("unavailable-sse")
      )
    );
    expect(response.status).toBe(200);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const snapshot = new TextDecoder().decode((await reader.read()).value);
    expect(snapshot).toContain('"personal"');
    expect(snapshot).not.toContain('"shared"');

    const retryAt = await runInDurableObject(stub, async (_object, state) => {
      expect(metaValue(state, "registered")).toEqual(["personal"]);
      expect(metaValue(state, "registrationRetry")).toEqual(["shared"]);
      const at = metaValue(state, "registrationRetryAt") as number;
      expect(at).toBeGreaterThan(Date.now());
      expect(await state.storage.getAlarm()).toBeLessThanOrEqual(at);
      return at;
    });
    expect(retryAt).toBeGreaterThan(0);

    testHarness.failAccounts = new Set();
    await runInDurableObject(stub, async (object: PushHub, state) => {
      await object.alarm();
      expect(metaValue(state, "registered")).toEqual(["personal", "shared"]);
      expect(metaValue(state, "registrationRetry")).toEqual([]);
    });
    await reader.cancel();
    socket.close(1000, "done");
  });

  test("a connection whose Account has no object yet neither registers with it nor calls it", async () => {
    const objects = { shared: { unplaced: true as const } };
    const testHarness = harness();
    testHarness.caller = { ...harness().caller, objects } as PushCaller;
    const { stub } = await instance("push-unplaced", testHarness);
    const context = { ...pushContext("unplaced-ws"), objects };

    const socket = await openSocket(stub, context);
    await runInDurableObject(stub, (_object, state) => {
      expect(metaValue(state, "registered")).toEqual(["personal"]);
      // It is looked at again once the caller cache turns.
      expect(metaValue(state, "registrationRetryAt")).toBeGreaterThan(
        Date.now()
      );
    });
    expect(
      testHarness.accountCalls.registered.map(({ accountId }) => accountId)
    ).toEqual(["personal"]);

    const answer = nextMessage(socket);
    socket.send(
      JSON.stringify({
        "@type": "Request",
        id: "first-use",
        methodCalls: [["Email/get", { accountId: "shared", ids: [] }, "c"]],
        using: [CORE, MAIL],
      })
    );
    expect(await answer).toMatchObject({
      methodResponses: [["error", { type: "serverUnavailable" }, "c"]],
    });
    expect(testHarness.accountCalls.jmap).toEqual([]);

    // A method call over HTTP forwards the caller without its objects: the hub keeps those it holds.
    await runInDurableObject(stub, async (object: PushHub) => {
      await object.pushMethod(
        pushContext("unplaced-method"),
        "PushSubscription/get",
        { ids: [] }
      );
      await object.alarm();
    });
    const again = nextMessage(socket);
    socket.send(
      JSON.stringify({
        "@type": "Request",
        id: "still-unplaced",
        methodCalls: [["Email/get", { accountId: "shared", ids: [] }, "c"]],
        using: [CORE, MAIL],
      })
    );
    expect(await again).toMatchObject({
      methodResponses: [["error", { type: "serverUnavailable" }, "c"]],
    });
    expect(testHarness.accountCalls.jmap).toEqual([]);
    expect(
      testHarness.accountCalls.registered.map(({ accountId }) => accountId)
    ).toEqual(["personal"]);
    socket.close(1000, "done");
  });

  test("a WebSocket JMAP call runs as who the Directory says the caller is, read once for a caller HTTP forwarded", async () => {
    const testHarness = harness();
    testHarness.caller = {
      ...harness().caller,
      identity: { ...identity, credentialLabel: "phone", kind: "appPassword" },
    } as PushCaller;
    const { stub } = await instance("push-identity", testHarness);
    let resolved = 0;
    await runInDurableObject(stub, (object: PushHub) => {
      const hub = object as unknown as { env: Env };
      const { DIRECTORY } = hub.env;
      hub.env.DIRECTORY = fakeNamespace(() => {
        const directory = (
          DIRECTORY as unknown as { get: () => Record<string, unknown> }
        ).get();
        return {
          ...directory,
          resolvePushCaller: (...args: unknown[]) => {
            resolved += 1;
            return (
              directory.resolvePushCaller as (...all: unknown[]) => unknown
            )(...args);
          },
        };
      }) as unknown as Env["DIRECTORY"];
    });
    const socket = await openSocket(stub, pushContext("identity-open"));
    const contextOf = async (id: string) => {
      testHarness.accountCalls.jmap.length = 0;
      const reply = nextMessage(socket);
      socket.send(
        JSON.stringify({
          "@type": "Request",
          id,
          methodCalls: [["Mailbox/get", { accountId: "shared", ids: [] }, "s"]],
          using: [CORE, MAIL],
        })
      );
      await reply;
      return testHarness.accountCalls.jmap[0]?.context;
    };
    const expected = {
      callerAddresses: ["ada@example.org"],
      callerName: { email: "ada@example.org", name: "Ada" },
      credential: { kind: "appPassword", label: "phone" },
      sharedAccount: true,
    };
    expect(await contextOf("first")).toMatchObject(expected);
    expect(await contextOf("second")).toMatchObject(expected);
    expect(resolved).toBe(1);
    // The User's own caller, kept for the hub's registrations, is no credential's.
    await runInDurableObject(stub, (_object, state) => {
      expect(metaValue(state, "caller")).toMatchObject({
        identity: { kind: "sessionToken" },
      });
      expect(
        (metaValue(state, "caller") as PushCaller).identity
      ).not.toHaveProperty("credentialLabel");
    });
    socket.close(1000, "done");
  });

  test("closes sockets and streams whose credential is revoked, on the hourly alarm and before a push", async () => {
    const testHarness = harness();
    const { stub } = await instance("push-revoked", testHarness);
    const socket = await openSocket(stub, pushContext("revoked-ws"));
    const closed = new Promise<CloseEvent>((resolve) => {
      socket.addEventListener("close", resolve, { once: true });
    });
    const response = await stub.fetch(
      forwarded("/jmap/eventsource?ping=0", pushContext("revoked-sse"))
    );
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();

    testHarness.caller = null;
    await runInDurableObject(stub, async (object: PushHub, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO push_meta VALUES ('revalidatedAt', '0')"
      );
      await object.alarm();
    });
    expect((await closed).code).toBe(1008);
    // Revocation aborts the stream, so the reader ends or errors.
    const ended = async (): Promise<string> => {
      try {
        for (;;) {
          if ((await reader.read()).done) {
            return "closed";
          }
        }
      } catch {
        return "closed";
      }
    };
    await expect(ended()).resolves.toBe("closed");

    // Before a push: a socket whose cached credential has expired is resolved again first.
    testHarness.caller = {
      roles: { personal: "admin", shared: "reader" },
      sessionState: "session-1",
    };
    const second = await openSocket(stub, pushContext("revoked-ws-2"));
    await enablePush(second, ["Email"]);
    const secondClosed = new Promise<CloseEvent>((resolve) => {
      second.addEventListener("close", resolve, { once: true });
    });
    testHarness.caller = null;
    await runInDurableObject(stub, async (object: PushHub) => {
      expireCallerCache(object);
      await object.stateChange(
        internalContext(marker, "revoked-change", userId),
        {
          accountId: "personal",
          changed: { Email: "e7" },
        }
      );
    });
    expect((await secondClosed).code).toBe(1008);
  });

  test("acknowledges a state change while Directory revalidation hangs, then delivers it", async () => {
    const testHarness = harness();
    const { stub } = await instance("push-ack-hang", testHarness);
    const socket = await openSocket(stub, pushContext("ack-hang-ws"));
    await enablePush(socket, ["Email"]);
    const held = gate();
    testHarness.hold = held.promise;
    const received: Record<string, unknown>[] = [];
    socket.addEventListener("message", (event) => {
      received.push(
        JSON.parse(event.data as string) as Record<string, unknown>
      );
    });

    // Were the return waiting on the held lookup, this would never resolve and the test time out.
    const pending = await runInDurableObject(
      stub,
      async (object: PushHub, state) => {
        expireCallerCache(object);
        await object.stateChange(internalContext(marker, "ack-hang", userId), {
          accountId: "personal",
          changed: { Email: "e20" },
        });
        return metaValue(state, "pendingChanges");
      }
    );
    expect(pending).toEqual({ personal: { Email: "e20" } });
    expect(received).toEqual([]);

    const pushed = nextMessage(socket);
    held.open();
    expect(await pushed).toMatchObject({
      "@type": "StateChange",
      changed: { personal: { Email: "e20" } },
    });
    await runInDurableObject(stub, async (object: PushHub, state) => {
      await delivered(object);
      expect(metaValue(state, "pendingChanges")).toEqual({});
    });
    socket.close(1000, "done");
  });

  test("fails a round on a hung Directory after the timeout, keeps the change, and never postpones the retry alarm", async () => {
    const testHarness = harness();
    const { stub } = await instance("push-hang-timeout", testHarness);
    const socket = await openSocket(stub, pushContext("hang-timeout-ws"));
    await enablePush(socket, ["Email"]);
    // Never opened: every Directory lookup hangs.
    testHarness.hold = gate().promise;
    const change = (Email: string) =>
      runInDurableObject(stub, async (object: PushHub, state) => {
        (
          object as unknown as { revalidationTimeoutMs: number }
        ).revalidationTimeoutMs = 20;
        expireCallerCache(object);
        await object.stateChange(
          internalContext(marker, `hang-timeout-${Email}`, userId),
          { accountId: "personal", changed: { Email } }
        );
        await expect(delivered(object)).rejects.toThrow("timed out");
        return {
          alarm: await state.storage.getAlarm(),
          delivery: (object as unknown as { delivery: unknown }).delivery,
          pending: metaValue(state, "pendingChanges"),
          retryAt: metaValue(state, "changesRetryAt") as number,
        };
      });

    vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await change("e30");
    expect(first.delivery).toBeNull();
    expect(first.pending).toEqual({ personal: { Email: "e30" } });
    expect(first.retryAt).toBeGreaterThan(Date.now());
    expect(first.alarm).toBeLessThanOrEqual(first.retryAt);

    await scheduler.wait(30);
    const second = await change("e31");
    expect(second.pending).toEqual({ personal: { Email: "e31" } });
    expect(second.retryAt).toBe(first.retryAt);
    expect(second.alarm).toBe(first.alarm);
    socket.close(1000, "done");
  });

  test("fails a round whose credential revalidation fails, keeping the change for the retry", async () => {
    const testHarness = harness();
    const { stub } = await instance("push-revalidate-fails", testHarness);
    const socket = await openSocket(stub, pushContext("revalidate-fails-ws"));
    await enablePush(socket, ["Email"]);
    const received: Record<string, unknown>[] = [];
    socket.addEventListener("message", (event) => {
      received.push(
        JSON.parse(event.data as string) as Record<string, unknown>
      );
    });
    // The socket's credential cannot be resolved; the user-level lookup still succeeds. Before the
    // fix the round went on with the user-level roles and pushed to the unchecked credential.
    testHarness.failCredentials = new Set(["credential-1"]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await runInDurableObject(
      stub,
      async (object: PushHub, state) => {
        expireCallerCache(object);
        await object.stateChange(
          internalContext(marker, "revalidate-fails", userId),
          { accountId: "personal", changed: { Email: "e40" } }
        );
        await expect(delivered(object)).rejects.toThrow("revalidation failed");
        return {
          pending: metaValue(state, "pendingChanges"),
          retryAt: metaValue(state, "changesRetryAt") as number,
        };
      }
    );
    expect(failed.pending).toEqual({ personal: { Email: "e40" } });
    expect(failed.retryAt).toBeGreaterThan(Date.now());
    expect(
      received.filter((frame) => frame["@type"] === "StateChange")
    ).toEqual([]);

    // Once the credential resolves again the next round delivers the kept change.
    testHarness.failCredentials = new Set();
    const pushed = nextMessage(socket);
    await runInDurableObject(stub, async (object: PushHub, state) => {
      await object.stateChange(
        internalContext(marker, "revalidate-recovers", userId),
        { accountId: "shared", changed: { Email: "e41" } }
      );
      await delivered(object);
      expect(metaValue(state, "pendingChanges")).toEqual({});
    });
    expect(await pushed).toMatchObject({
      "@type": "StateChange",
      changed: { personal: { Email: "e40" } },
    });
    socket.close(1000, "done");
  });

  test("delivers nothing acknowledged before revalidation finds the credential revoked", async () => {
    const testHarness = harness();
    const { stub } = await instance("push-ack-revoked", testHarness);
    const socket = await openSocket(stub, pushContext("ack-revoked-ws"));
    await enablePush(socket, ["Email"]);
    const held = gate();
    testHarness.hold = held.promise;
    const received: Record<string, unknown>[] = [];
    socket.addEventListener("message", (event) => {
      received.push(
        JSON.parse(event.data as string) as Record<string, unknown>
      );
    });
    const closed = new Promise<CloseEvent>((resolve) => {
      socket.addEventListener("close", resolve, { once: true });
    });

    const counterBefore = await runInDurableObject(
      stub,
      async (object: PushHub, state) => {
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO push_subscriptions (id, value) VALUES (?, ?)",
          "Pack-revoked",
          JSON.stringify(verifiedSubscription("Pack-revoked"))
        );
        expireCallerCache(object);
        const before = metaValue(state, "counter");
        await object.stateChange(
          internalContext(marker, "ack-revoked", userId),
          { accountId: "personal", changed: { Email: "e21" } }
        );
        return before;
      }
    );

    testHarness.caller = null;
    held.open();
    expect((await closed).code).toBe(1008);
    await runInDurableObject(stub, async (object: PushHub, state) => {
      await delivered(object);
      expect(metaValue(state, "counter")).toBe(counterBefore);
      expect(metaValue(state, "pendingChanges")).toEqual({});
      expect(
        state.storage.sql.exec("SELECT id FROM push_jobs").toArray()
      ).toEqual([]);
    });
    expect(
      received.filter((frame) => frame["@type"] === "StateChange")
    ).toEqual([]);
  });

  test("re-registers on wake only after a version or schema change", async () => {
    const testHarness = harness();
    const { stub } = await instance("push-wake", testHarness);
    const socket = await openSocket(stub, pushContext("wake-ws"));
    expect(
      testHarness.accountCalls.registered.map(({ accountId, context }) => [
        accountId,
        context.ownsAccount,
      ])
    ).toEqual([
      ["personal", true],
      ["shared", false],
    ]);
    const registeredAt = await runInDurableObject(
      stub,
      (_object, state) =>
        state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM push_meta WHERE key = 'registeredAt'"
          )
          .one().value
    );

    await evictDurableObject(stub);
    await inject(stub, testHarness);
    await runInDurableObject(stub, async (object: PushHub, state) => {
      expect(
        state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM push_meta WHERE key = 'registeredAt'"
          )
          .one().value
      ).toBe(registeredAt);
      await object.alarm();
    });
    expect(testHarness.accountCalls.registered).toHaveLength(2);

    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE push_meta SET value = '\"1:previous-version\"' WHERE key = 'registrationStamp'"
      );
    });
    await evictDurableObject(stub);
    await inject(stub, testHarness);
    await runInDurableObject(stub, (object: PushHub) => object.alarm());
    expect(testHarness.accountCalls.registered).toHaveLength(4);
    socket.close(1000, "done");
  });

  test("answers a frame that fails inside the hub with an RFC 8887 RequestError, not serverFail", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const testHarness = harness();
    const { stub } = await instance("push-request-error", testHarness);
    const socket = await openSocket(stub, pushContext("request-error"));
    testHarness.resolveError = new Error("directory unavailable");
    await runInDurableObject(stub, (object: PushHub) => {
      const internals = object as unknown as {
        caller?: { at: number };
        credentialCallers: Map<string, { at: number }>;
      };
      internals.credentialCallers.clear();
      if (internals.caller) {
        internals.caller.at = 0;
      }
    });
    const reply = nextMessage(socket);
    socket.send(
      JSON.stringify({
        "@type": "Request",
        id: "failing",
        methodCalls: [["Core/echo", {}, "c1"]],
        using: [CORE],
      })
    );
    expect(await reply).toEqual({
      "@type": "RequestError",
      detail: "The request could not be processed now; retry later",
      limit: "maxConcurrentRequests",
      requestId: "failing",
      status: 503,
      type: "urn:ietf:params:jmap:error:limit",
    });
    socket.close(1000, "done");
  });

  test("answers a push-method echo amplification within the request budget, as HTTP does", async () => {
    const { stub } = await instance("push-request-budget");
    const socket = await openSocket(stub, pushContext("budget-open"));
    const credentials: (string | undefined)[] = [];
    await runInDurableObject(stub, (object: PushHub) => {
      const original = object.pushMethod.bind(object);
      object.pushMethod = (context, name, args) => {
        credentials.push(context.credentialId);
        return original(context, name, args);
      };
    });
    const methodCalls: [string, Record<string, unknown>, string][] = [
      ["PushSubscription/get", {}, "push"],
      ["Core/echo", { data: "x".repeat(2 * 1024 * 1024) }, "echo0"],
    ];
    for (let i = 1; i < 15; i += 1) {
      methodCalls.push([
        "Core/echo",
        {
          "#data": {
            name: "Core/echo",
            path: "/data",
            resultOf: `echo${i - 1}`,
          },
        },
        `echo${i}`,
      ]);
    }
    const reply = nextText(socket);
    socket.send(
      JSON.stringify({
        "@type": "Request",
        id: "amplified",
        methodCalls,
        using: [CORE],
      })
    );
    const text = await reply;
    const frame = JSON.parse(text) as {
      methodResponses: [string, Record<string, unknown>, string][];
      requestId: string;
    };
    expect(frame.requestId).toBe("amplified");
    expect(frame.methodResponses[0]?.[0]).toBe("PushSubscription/get");
    expect(
      frame.methodResponses.filter(([name]) => name === "Core/echo")
    ).toHaveLength(7);
    expect(frame.methodResponses[8]).toEqual([
      "error",
      {
        description: `the response would exceed ${RESPONSE_BUDGET} bytes; split the request`,
        type: "requestTooLarge",
      },
      "echo7",
    ]);
    expect(utf8Bytes(frame.methodResponses)).toBeLessThanOrEqual(
      RESPONSE_BUDGET
    );
    // The envelope adds only `@type`, `requestId` and `sessionState`.
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(
      RESPONSE_BUDGET + 100
    );
    // The hub ran the push method itself, scoped to this socket's credential.
    expect(credentials).toEqual(["credential-1"]);
    socket.close(1000, "done");
  });

  test("runs two Request frames across a User's sockets, queues two more, refuses the next, and never holds back push enable", async () => {
    const testHarness = harness();
    const held = gate();
    testHarness.jmapHold = held.promise;
    const { stub } = await instance("push-concurrency", testHarness);
    const [a, b, c, d] = await Promise.all(
      ["one", "two", "three", "four"].map((name) =>
        openSocket(stub, pushContext(`concurrency-${name}`))
      )
    );
    if (!(a && b && c && d)) {
      throw new Error("sockets did not open");
    }
    const inboxes = [a, b, c, d].map(inbox);
    a.send(mailFrame("one"));
    b.send(mailFrame("two"));
    await vi.waitFor(() => {
      expect(testHarness.accountCalls.jmap).toHaveLength(2);
    }, IO_WAIT);

    // Push enable is not a Request: it runs while both slots are taken.
    a.send(JSON.stringify({ "@type": "WebSocketPushEnable", dataTypes: null }));
    expect(await inboxes[0]?.next()).toMatchObject({ "@type": "StateChange" });

    c.send(mailFrame("three"));
    c.send(mailFrame("four"));
    await vi.waitFor(async () => {
      expect(await waitingFrames(stub)).toBe(2);
    }, IO_WAIT);
    d.send(mailFrame("five"));
    expect(await inboxes[3]?.next()).toEqual({
      "@type": "RequestError",
      limit: "maxConcurrentRequests",
      requestId: "five",
      status: 400,
      type: "urn:ietf:params:jmap:error:limit",
    });
    expect(testHarness.accountCalls.jmap).toHaveLength(2);
    held.open();
    expect(await inboxes[0]?.next()).toMatchObject({ requestId: "one" });
    expect(await inboxes[1]?.next()).toMatchObject({ requestId: "two" });
    // The waiting frames run in arrival order once slots free up.
    expect(await inboxes[2]?.next()).toMatchObject({ requestId: "three" });
    expect(await inboxes[2]?.next()).toMatchObject({ requestId: "four" });
    expect(testHarness.accountCalls.jmap).toHaveLength(4);
    for (const socket of [a, b, c, d]) {
      socket.close(1000, "done");
    }
  });

  test("drops the frames a closed socket left waiting", async () => {
    const testHarness = harness();
    const held = gate();
    testHarness.jmapHold = held.promise;
    const { stub } = await instance("push-concurrency-close", testHarness);
    const a = await openSocket(stub, pushContext("close-one"));
    const b = await openSocket(stub, pushContext("close-two"));
    const c = await openSocket(stub, pushContext("close-three"));
    const [first, second] = [a, b].map(inbox);
    a.send(mailFrame("one"));
    b.send(mailFrame("two"));
    await vi.waitFor(() => {
      expect(testHarness.accountCalls.jmap).toHaveLength(2);
    }, IO_WAIT);
    c.send(mailFrame("three"));
    await vi.waitFor(async () => {
      expect(await waitingFrames(stub)).toBe(1);
    }, IO_WAIT);
    c.close(1000, "gone");
    await vi.waitFor(async () => {
      expect(await waitingFrames(stub)).toBe(0);
    }, IO_WAIT);

    held.open();
    expect(await first?.next()).toMatchObject({ requestId: "one" });
    expect(await second?.next()).toMatchObject({ requestId: "two" });
    // The closed socket's frame never ran, and its slot was not lost.
    a.send(mailFrame("four"));
    expect(await first?.next()).toMatchObject({ requestId: "four" });
    expect(testHarness.accountCalls.jmap).toHaveLength(3);
    a.close(1000, "done");
    b.close(1000, "done");
  });

  test("answers a Request frame of exactly MAX_JSON_VALUES values", async () => {
    const { stub } = await instance("push-request-at-limit");
    const socket = await openSocket(stub, pushContext("limit-open"));
    const reply = nextMessage(socket);
    socket.send(zerosFrame(MAX_JSON_VALUES - 10));
    expect(await reply).toMatchObject({
      "@type": "Response",
      requestId: "at-limit",
    });
    const refused = nextMessage(socket);
    socket.send(zerosFrame(MAX_JSON_VALUES - 9));
    expect(await refused).toMatchObject({
      "@type": "RequestError",
      limit: "maxSizeRequest",
      status: 413,
    });
    socket.close(1000, "done");
  });

  test("refuses a frame whose JSON holds too many values before parsing it", async () => {
    const { stub } = await instance("push-request-shape");
    const socket = await openSocket(stub, pushContext("shape-open"));
    const reply = nextMessage(socket);
    socket.send(
      `[${Array.from({ length: MAX_JSON_VALUES + 1 }, () => "{}").join(",")}]`
    );
    expect(await reply).toEqual({
      "@type": "RequestError",
      detail: `the request holds more than ${MAX_JSON_VALUES} JSON values; split it`,
      limit: "maxSizeRequest",
      status: 413,
      type: "urn:ietf:params:jmap:error:limit",
    });
    socket.close(1000, "done");
  });
});

const openWatch = async (stub: DurableObjectStub, context: PushContext) => {
  const response = await stub.fetch(
    forwarded("/imap/watch", context, { upgrade: "websocket" })
  );
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) {
    throw new Error("workerd did not return a WebSocket");
  }
  socket.accept();
  return socket;
};

const closedBy = (socket: WebSocket): Promise<CloseEvent> =>
  new Promise((resolve) => {
    socket.addEventListener("close", resolve, { once: true });
  });

describe("IMAP watchers (ADR 0034)", () => {
  test("a watcher alone registers with every Account, again at each opening", async () => {
    const testHarness = harness();
    const { stub } = await instance("push-watch-register", testHarness);
    const first = await openWatch(stub, pushContext("watch-open-1"));
    const second = await openWatch(stub, pushContext("watch-open-2"));
    // The second opening registers again: a subscriber the Account dropped after failed posts,
    // which the hub's meta still lists, is restored.
    expect(
      testHarness.accountCalls.registered
        .map((call) => call.accountId)
        .toSorted()
    ).toEqual(["personal", "personal", "shared", "shared"]);
    first.close(1000, "done");
    second.close(1000, "done");
  });

  test("a watcher hears each Email or Mailbox move at once, while the JMAP round's revalidation fails", async () => {
    const testHarness = harness();
    const { stub } = await instance("push-watch", testHarness);
    const socket = await openSocket(stub, pushContext("watch-jmap"));
    await enablePush(socket);
    const watcher = await openWatch(stub, pushContext("watch-open"));
    const frames = inbox(watcher);
    testHarness.failCredentials = new Set(["credential-1"]);
    const post = (change: AccountStateChange) =>
      runInDurableObject(stub, async (object: PushHub) => {
        expireCallerCache(object);
        await object.stateChange(
          internalContext(marker, "watch", userId),
          change
        );
      });
    await post({
      accountId: "personal",
      changed: { Email: "1.2" },
      mailboxIds: ["1"],
    });
    expect(await frames.next()).toEqual({
      accountId: "personal",
      changed: { Email: "1.2" },
      mailboxIds: ["1"],
    });
    await post({ accountId: "personal", changed: { Mailbox: "1.3" } });
    expect(await frames.next()).toEqual({
      accountId: "personal",
      changed: { Mailbox: "1.3" },
    });
    // A type IMAP has no use for wakes no watcher: the next frame is the Email move after it.
    await post({
      accountId: "personal",
      changed: { Identity: "1.4" },
      mailboxIds: [],
    });
    await post({
      accountId: "shared",
      changed: { Email: "2.5" },
      mailboxIds: [],
    });
    expect(await frames.next()).toEqual({
      accountId: "shared",
      changed: { Email: "2.5" },
      mailboxIds: [],
    });
    watcher.close(1000, "done");
    socket.close(1000, "done");
  });

  test("a watcher whose caller predates an Account's first use registers with it at once, as the Directory has it placed", async () => {
    const testHarness = harness();
    const { stub } = await instance("push-watch-placed", testHarness);
    // The edge's cached caller can lag a first use by 60 s: an IMAP login just after it.
    const watcher = await openWatch(stub, {
      ...pushContext("watch-stale"),
      objects: { shared: { unplaced: true } },
    });
    expect(
      testHarness.accountCalls.registered
        .map(({ accountId }) => accountId)
        .toSorted()
    ).toEqual(["personal", "shared"]);
    await runInDurableObject(stub, (_object, state) => {
      expect(metaValue(state, "registrationRetryAt")).toBe(0);
    });
    watcher.close(1000, "done");
  });

  test("a watcher open before an Account's late registration hears that Account, and its own opening sends it nothing", async () => {
    const testHarness = harness({ failAccounts: new Set(["shared"]) });
    const { stub } = await instance("push-watch-late", testHarness);
    const watcher = await openWatch(stub, pushContext("watch-late"));
    const frames = inbox(watcher);
    testHarness.failAccounts = new Set();
    await runInDurableObject(stub, async (object: PushHub) => {
      await object.alarm();
    });
    // The first frame is the late Account's: the opening registered "personal" and told the
    // watcher nothing, as it resyncs once open.
    expect(await frames.next()).toEqual({
      accountId: "shared",
      changed: { Email: "e2", Thread: "t2" },
    });
    watcher.close(1000, "done");
  });

  test("a state a registration catches up on reaches watchers naming no Mailbox", async () => {
    const testHarness = harness();
    const { stub } = await instance("push-watch-catch-up", testHarness);
    const watcher = await openWatch(stub, pushContext("catch-up-1"));
    const frames = inbox(watcher);
    await runInDurableObject(stub, async (object: PushHub) => {
      await object.stateChange(internalContext(marker, "catch-up", userId), {
        accountId: "personal",
        changed: { Email: "e2" },
        mailboxIds: ["1"],
      });
      await delivered(object);
    });
    expect(await frames.next()).toMatchObject({ mailboxIds: ["1"] });
    // A state that moved while the hub was not heard: the next watcher's registration finds it.
    testHarness.states.personal = {
      accountId: "personal",
      changed: { Email: "e9" },
    };
    const second = await openWatch(stub, pushContext("catch-up-2"));
    expect(await frames.next()).toEqual({
      accountId: "personal",
      changed: { Email: "e9" },
    });
    watcher.close(1000, "done");
    second.close(1000, "done");
  });

  test("watchers have their own cap, so neither kind evicts the other, and pings are answered", async () => {
    const { stub } = await instance(
      "push-watch-limit",
      harness({
        settings: { "imap.maxConnections": 1, "push.maxConnections": 1 },
      })
    );
    const socket = await openSocket(stub, pushContext("watch-limit-ws"));
    const first = await openWatch(stub, pushContext("watch-limit-1"));
    const pong = nextText(first);
    first.send("ping");
    expect(await pong).toBe("pong");
    const evicted = closedBy(first);
    const second = await openWatch(stub, pushContext("watch-limit-2"));
    expect(await evicted).toMatchObject({
      code: 1008,
      reason: "Connection limit",
    });
    expect(second.readyState).toBe(WebSocket.OPEN);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    // A watcher's other frames are not JMAP requests: nothing answers them.
    const unanswered = nextText(second).then(() => true);
    second.send(mailFrame("not-a-request"));
    expect(
      await Promise.race([
        unanswered,
        new Promise<false>((resolve) => {
          setTimeout(() => resolve(false), 25);
        }),
      ])
    ).toBe(false);
    second.close(1000, "done");
    socket.close(1000, "done");
  });
});

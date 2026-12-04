import { DirectoryStore, newAppPassword } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
// Principal/getAvailability (JMAP Calendars §2.2) through the real Worker, Directory and Account:
// who may read whose free/busy (the Operator's default, Grants, Calendar shares), Bulwark Lite
// 1.17.1's exact call, no event details, and an Account never used left unplaced.
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { AccountRpc } from "../../src/contracts";
import type { Directory } from "../../src/directory/directory-do";
import type { Env } from "../../src/env";
import { forgetCredentials } from "../../src/http/auth";
import { forgetPrincipals } from "../../src/http/principals";
import { forgetServerSettings } from "../../src/http/server-settings";
import worker from "../../src/index";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "availability-marker";

const CORE = "urn:ietf:params:jmap:core";
const PRINCIPALS = "urn:ietf:params:jmap:principals";
const AVAILABILITY = "urn:ietf:params:jmap:principals:availability";
const CALENDARS = "urn:ietf:params:jmap:calendars";

type Invocation = [string, Record<string, unknown>, string];

interface Login {
  accountId: string;
  userId: string;
  auth: string;
}

const inDirectory = <T>(
  seed: (store: DirectoryStore) => T | Promise<T>
): Promise<T> =>
  runInDurableObject(
    bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory")),
    (object: Directory, state) => {
      (object as unknown as { env: Env }).env.INTERNAL_MARKER =
        bindings.INTERNAL_MARKER;
      return seed(new DirectoryStore(durableObjectDb(state.storage)));
    }
  );

const domains = new Set<string>();

/** A User with an app password; their Account placed unless `placed` is false. */
const user = (address: string, placed = true): Promise<Login> =>
  inDirectory(async (store) => {
    const domain = address.split("@")[1] ?? "";
    if (!domains.has(domain)) {
      domains.add(domain);
      const { id } = store.addDomain(domain, `zone-${domain}`).unwrap();
      for (const status of ["routing", "routed"] as const) {
        store.recordDomainStep(id, { name: status, status }).unwrap();
      }
    }
    const created = store.createUser({ address }).unwrap();
    if (placed) {
      store
        .recordPlacement(created.account.id, {
          at: 1,
          colo: "MRS",
          continent: "EU",
          via: "jmap",
        })
        .unwrap();
    }
    const password = await newAppPassword();
    store.createAppPassword(created.user.id, "test", password.hash).unwrap();
    return {
      accountId: created.account.id,
      auth: `Bearer ${password.secret}`,
      userId: created.user.id,
    };
  });

/** Drops what this isolate caches of the Directory, after a write the test made there. */
const forgetCaches = () => {
  forgetCredentials(bindings);
  forgetPrincipals(bindings);
  forgetServerSettings(bindings);
};

const setDefault = async (value: string | null) => {
  await inDirectory((store) =>
    store.setSetting("availability.default", value, null)
  );
  forgetCaches();
};

const jmap = async (
  login: Login,
  methodCalls: Invocation[],
  using = [CORE, PRINCIPALS, AVAILABILITY, CALENDARS]
): Promise<Invocation[]> => {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request("https://mail.example.com/jmap/api", {
      body: JSON.stringify({ methodCalls, using }),
      headers: {
        authorization: login.auth,
        "content-type": "application/json",
      },
      method: "POST",
    }),
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  expect(response.status).toBe(200);
  return ((await response.json()) as { methodResponses: Invocation[] })
    .methodResponses;
};

const one = async (login: Login, call: Invocation) => {
  const [response] = await jmap(login, [call]);
  return response ?? ["", {}, ""];
};

/** Bulwark Lite 1.17.1's `getPrincipalAvailability` (chunk 1na2dwlq21i5l.js), on the mail primary Account. */
const bulwarkAvailability = (viewer: Login, target: Login, day = "05") =>
  one(viewer, [
    "Principal/getAvailability",
    {
      accountId: viewer.accountId,
      id: target.accountId,
      showDetails: false,
      utcEnd: `2026-10-${day}T23:00:00Z`,
      utcStart: `2026-10-${day}T07:00:00Z`,
    },
    "0",
  ]);

/** Creates a Calendar in the owner's Account and an event in it, at 09:00 UTC on the day. */
const busyAt = async (
  owner: Login,
  name: string,
  day = "05",
  extra: Record<string, unknown> = {}
): Promise<string> => {
  const [[, made]] = (await jmap(owner, [
    [
      "Calendar/set",
      { accountId: owner.accountId, create: { c: { name } } },
      "c",
    ],
    [
      "CalendarEvent/set",
      {
        accountId: owner.accountId,
        create: {
          e: {
            calendarIds: { "#c": true },
            duration: "PT1H",
            privacy: "private",
            start: `2026-10-${day}T09:00:00`,
            timeZone: "Etc/UTC",
            title: `Secret plans of ${name}`,
            ...extra,
          },
        },
      },
      "e",
    ],
  ])) as [Invocation, Invocation];
  const { id } = (made.created as Record<string, { id: string }>).c ?? {
    id: "",
  };
  return id;
};

/** The arguments of Bulwark's call's response, a list or a method error. */
const answerOf = async (viewer: Login, target: Login) => {
  const [, args] = await bulwarkAvailability(viewer, target);
  return args;
};

const NINE_TO_TEN = {
  accountId: null,
  busyStatus: "unavailable",
  event: null,
  utcEnd: "2026-10-05T10:00:00Z",
  utcStart: "2026-10-05T09:00:00Z",
};

const mayGetAvailability = async (viewer: Login, target: Login) => {
  const [, got] = await one(viewer, [
    "Principal/get",
    { accountId: viewer.accountId, ids: [target.accountId] },
    "g",
  ]);
  const [principal] = got.list as {
    capabilities: Record<string, { mayGetAvailability: boolean }>;
  }[];
  return principal?.capabilities[CALENDARS]?.mayGetAvailability;
};

describe("Principal/getAvailability", () => {
  test("Bulwark's call reads a User of the same Domain's busy time, never an event", async () => {
    const ann = await user("ann@avail.example");
    const ben = await user("ben@avail.example");
    await busyAt(ben, "Work");
    expect(await mayGetAvailability(ann, ben)).toBe(true);
    expect(await bulwarkAvailability(ann, ben)).toEqual([
      "Principal/getAvailability",
      { list: [NINE_TO_TEN] },
      "0",
    ]);
    // Details are never returned, even when asked for.
    const [, detailed] = await one(ann, [
      "Principal/getAvailability",
      {
        accountId: ann.accountId,
        eventProperties: ["title"],
        id: ben.accountId,
        showDetails: true,
        utcEnd: "2026-10-06T00:00:00Z",
        utcStart: "2026-10-05T00:00:00Z",
      },
      "d",
    ]);
    expect(detailed).toEqual({ list: [NINE_TO_TEN] });
    expect(JSON.stringify(detailed)).not.toContain("Secret");
    // The User's own, as the Fastmail suite asks it: `using` without the availability capability.
    expect(
      await jmap(
        ben,
        [
          [
            "Principal/getAvailability",
            {
              accountId: ben.accountId,
              id: ben.accountId,
              utcEnd: "2026-10-06T00:00:00Z",
              utcStart: "2026-10-05T00:00:00Z",
            },
            "own",
          ],
        ],
        [CORE, PRINCIPALS, CALENDARS]
      )
    ).toEqual([["Principal/getAvailability", { list: [NINE_TO_TEN] }, "own"]]);
  });

  test("the Operator's default decides for Users without a Grant or a share", async () => {
    const cat = await user("cat@avail.example");
    const dan = await user("dan@far-avail.example");
    await busyAt(dan, "Work");
    await setDefault("all");
    try {
      // Dan is not visible to Cat under `principals.visibility` domain: no such Principal.
      expect(await bulwarkAvailability(cat, dan)).toEqual([
        "error",
        { type: "notFound" },
        "0",
      ]);
      await inDirectory((store) =>
        store.setSetting("principals.visibility", "all", null)
      );
      forgetCaches();
      expect(await answerOf(cat, dan)).toEqual({ list: [NINE_TO_TEN] });
      await setDefault("domain");
      expect(await mayGetAvailability(cat, dan)).toBe(false);
      expect(await bulwarkAvailability(cat, dan)).toEqual([
        "error",
        {
          description: "no right to this Principal's free/busy",
          type: "forbidden",
        },
        "0",
      ]);
      const eve = await user("eve@avail.example");
      await busyAt(eve, "Work");
      await setDefault("none");
      expect(await mayGetAvailability(cat, eve)).toBe(false);
      expect(await answerOf(cat, eve)).toMatchObject({ type: "forbidden" });
    } finally {
      await inDirectory((store) =>
        store.setSetting("principals.visibility", null, null)
      );
      await setDefault(null);
    }
  });

  test("a Grant reads every Calendar; a Calendar share reads only that Calendar", async () => {
    const fay = await user("fay@grant-avail.example");
    const gus = await user("gus@other-avail.example");
    const hal = await user("hal@third-avail.example");
    const shared = await busyAt(gus, "Shared");
    await busyAt(gus, "Private", "05", { start: "2026-10-05T14:00:00" });
    await inDirectory((store) => {
      store.grant(fay.userId, gus.accountId, "reader").unwrap();
      store
        .setShareEdge(gus.accountId, hal.accountId, {
          kinds: ["Calendar"],
          subscribed: true,
        })
        .unwrap();
    });
    forgetCaches();
    await runInDurableObject(
      bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(gus.accountId)),
      (_object, state) => {
        state.storage.sql.exec(
          `INSERT INTO object_shares (kind, objectId, principalId, userId, rights, createdAt, changeId)
           VALUES ('Calendar', ?, ?, ?, '0', 0, 0)`,
          Number(shared),
          hal.accountId,
          hal.userId
        );
      }
    );
    const afternoon = {
      ...NINE_TO_TEN,
      utcEnd: "2026-10-05T15:00:00Z",
      utcStart: "2026-10-05T14:00:00Z",
    };
    expect(await answerOf(fay, gus)).toEqual({
      list: [NINE_TO_TEN, afternoon],
    });
    expect(await mayGetAvailability(hal, gus)).toBe(true);
    expect(await answerOf(hal, gus)).toEqual({ list: [NINE_TO_TEN] });
  });

  test("over a WebSocket (RFC 8887) the Operator's default reads the same as over HTTP", async () => {
    const lea = await user("lea@avail.example");
    const max = await user("max@avail.example");
    await busyAt(max, "Work");
    const execution = createExecutionContext();
    const response = await worker.fetch(
      new Request("https://mail.example.com/jmap/ws", {
        headers: {
          authorization: lea.auth,
          "sec-websocket-protocol": "jmap",
          upgrade: "websocket",
        },
      }),
      bindings,
      execution
    );
    const socket = response.webSocket;
    if (!socket) {
      throw new Error(`no WebSocket: HTTP ${response.status}`);
    }
    socket.accept();
    // oxlint-disable-next-line promise/avoid-new -- a WebSocket frame arrives as an event
    const answered = new Promise<Record<string, unknown>>((resolve) => {
      socket.addEventListener("message", (event) => {
        resolve(JSON.parse(event.data as string) as Record<string, unknown>);
      });
    });
    socket.send(
      JSON.stringify({
        "@type": "Request",
        id: "ws",
        methodCalls: [
          [
            "Principal/get",
            { accountId: lea.accountId, ids: [max.accountId] },
            "g",
          ],
          [
            "Principal/getAvailability",
            {
              accountId: lea.accountId,
              id: max.accountId,
              showDetails: false,
              utcEnd: "2026-10-05T23:00:00Z",
              utcStart: "2026-10-05T07:00:00Z",
            },
            "a",
          ],
        ],
        using: [CORE, PRINCIPALS, AVAILABILITY, CALENDARS],
      })
    );
    const { methodResponses } = (await answered) as {
      methodResponses: Invocation[];
    };
    socket.close(1000, "done");
    await waitOnExecutionContext(execution);
    const [[, got], availability] = methodResponses as [Invocation, Invocation];
    expect(got.list).toEqual([
      expect.objectContaining({
        capabilities: {
          [CALENDARS]: expect.objectContaining({ mayGetAvailability: true }),
        },
      }),
    ]);
    expect(availability).toEqual([
      "Principal/getAvailability",
      { list: [NINE_TO_TEN] },
      "a",
    ]);
  });

  test("an Account answers 120 calls a minute from all callers together", async () => {
    const ned = await user("ned@avail.example");
    await busyAt(ned, "Work");
    const account = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(ned.accountId)
    ) as unknown as AccountRpc;
    const ask = (caller: string) =>
      account.availability(
        internalContext(bindings.INTERNAL_MARKER, "limit", caller, null),
        {
          implicit: true,
          utcEnd: Date.parse("2026-10-06T00:00:00Z"),
          utcStart: Date.parse("2026-10-05T00:00:00Z"),
        }
      );
    const answers = await Promise.all(
      Array.from({ length: 120 }, (_, i) => ask(`caller-${i % 3}`))
    );
    expect(answers.every((answer) => Array.isArray(answer))).toBe(true);
    expect(await ask("caller-new")).toBe("rateLimit");
  });

  test("an Account never used answers an empty list and stays unplaced", async () => {
    const ivy = await user("ivy@avail.example");
    const jon = await user("jon@avail.example", false);
    expect(await bulwarkAvailability(ivy, jon)).toEqual([
      "Principal/getAvailability",
      { list: [] },
      "0",
    ]);
    expect(
      await inDirectory((store) => store.getAccount(jon.accountId).unwrap())
    ).toMatchObject({ placement: null });
  });

  test("refuses a window past P62D, and is advertised on the Personal Account", async () => {
    const kim = await user("kim@avail.example");
    const [name, refused] = await one(kim, [
      "Principal/getAvailability",
      {
        accountId: kim.accountId,
        id: kim.accountId,
        utcEnd: "2026-12-07T00:00:00Z",
        utcStart: "2026-10-05T00:00:00Z",
      },
      "0",
    ]);
    expect([name, refused.type]).toEqual(["error", "tooLarge"]);
    const execution = createExecutionContext();
    const response = await worker.fetch(
      new Request("https://mail.example.com/.well-known/jmap", {
        headers: { authorization: kim.auth },
      }),
      bindings,
      execution
    );
    await waitOnExecutionContext(execution);
    const opened = (await response.json()) as {
      accounts: Record<
        string,
        { accountCapabilities: Record<string, unknown> }
      >;
      capabilities: Record<string, unknown>;
    };
    expect(opened.capabilities[AVAILABILITY]).toEqual({});
    expect(
      opened.accounts[kim.accountId]?.accountCapabilities[AVAILABILITY]
    ).toEqual({ maxAvailabilityDuration: "P62D" });
  });

  test("a Calendar shared through shareWith for free/busy alone reads that Calendar's busy time, until revoked", async () => {
    const lea = await user("lea@fbshare.example");
    const max = await user("max@fbshare.example");
    const shared = await busyAt(lea, "Shared");
    await busyAt(lea, "Private", "05", { start: "2026-10-05T14:00:00" });
    // Without the Operator's default only the share can give Max Lea's free/busy.
    await setDefault("none");
    const FREE_BUSY = {
      mayDelete: false,
      mayRSVP: false,
      mayReadFreeBusy: true,
      mayReadItems: false,
      mayShare: false,
      mayUpdatePrivate: false,
      mayWriteAll: false,
      mayWriteOwn: false,
    };
    const share = async (rights: Record<string, boolean> | null) => {
      const [, set] = await one(lea, [
        "Calendar/set",
        {
          accountId: lea.accountId,
          update: { [shared]: { [`shareWith/${max.accountId}`]: rights } },
        },
        "s",
      ]);
      expect(set.updated).toEqual({ [shared]: null });
      // The share edge job tells the Directory; the Directory drains what follows.
      await runInDurableObject(
        bindings.ACCOUNT.get(
          bindings.ACCOUNT.idFromName(lea.accountId)
        ) as DurableObjectStub<Account>,
        async (instance: Account) => {
          await instance.alarm?.();
        }
      );
      await runInDurableObject(
        bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory")),
        async (instance: Directory) => {
          await instance.alarm?.();
        }
      );
      forgetCaches();
    };
    try {
      expect(await answerOf(max, lea)).toMatchObject({ type: "forbidden" });
      await share(FREE_BUSY);
      // The edge stays, marked free/busy only, and lists no Account in Max's Session.
      expect(
        await inDirectory((store) => store.shareEdge(max.userId, lea.accountId))
      ).toEqual({ kinds: ["Calendar", "Calendar:0"], subscribed: false });
      expect(await mayGetAvailability(max, lea)).toBe(true);
      // The shared Calendar's busy time alone, with no details.
      expect(await answerOf(max, lea)).toEqual({ list: [NINE_TO_TEN] });
      const [, calendars] = await one(max, [
        "Calendar/get",
        { accountId: lea.accountId },
        "c",
      ]);
      expect(calendars).toMatchObject({ type: "accountNotSupportedByMethod" });
      // Shared for reading, free/busy still answers, and the Calendar shows.
      await share({ ...FREE_BUSY, mayReadItems: true });
      expect(await answerOf(max, lea)).toEqual({ list: [NINE_TO_TEN] });
      const [, readable] = await one(max, [
        "Calendar/get",
        { accountId: lea.accountId, properties: ["id"] },
        "c",
      ]);
      expect(readable.list).toEqual([{ id: shared }]);
      // Revoked, nothing is left.
      await share(null);
      expect(
        await inDirectory((store) => store.shareEdge(max.userId, lea.accountId))
      ).toBeNull();
      expect(await answerOf(max, lea)).toMatchObject({ type: "forbidden" });
    } finally {
      await setDefault(null);
    }
  });
});

import { DirectoryStore, newAppPassword } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
// Principals (RFC 9670) through the real Worker and Directory: who sees whom under each
// `principals.visibility`, across Domains and Grants, and Bulwark Lite 1.17.1's exact calls.
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, test } from "vitest";

import type { Directory } from "../../src/directory/directory-do";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "principals-marker";

const CORE = "urn:ietf:params:jmap:core";
const PRINCIPALS = "urn:ietf:params:jmap:principals";
const OWNER = "urn:ietf:params:jmap:principals:owner";
const MAIL = "urn:ietf:params:jmap:mail";

type Invocation = [string, Record<string, unknown>, string];

interface Login {
  accountId: string;
  auth: string;
  userId: string;
}

/** Runs `seed` on the live Directory's store. */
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

/** A User with an app password, their Account placed so a Session needs no first use. */
const user = (address: string, displayName?: string): Promise<Login> =>
  inDirectory(async (store) => {
    const domain = address.split("@")[1] ?? "";
    if (!domains.has(domain)) {
      domains.add(domain);
      const { id } = store.addDomain(domain, `zone-${domain}`).unwrap();
      for (const status of ["routing", "routed"] as const) {
        store.recordDomainStep(id, { name: status, status }).unwrap();
      }
    }
    const created = store
      .createUser({
        address,
        ...(displayName === undefined ? {} : { displayName }),
      })
      .unwrap();
    store
      .recordPlacement(created.account.id, {
        at: 1,
        colo: "MRS",
        continent: "EU",
        via: "jmap",
      })
      .unwrap();
    const password = await newAppPassword();
    store.createAppPassword(created.user.id, "test", password.hash).unwrap();
    return {
      accountId: created.account.id,
      auth: `Bearer ${password.secret}`,
      userId: created.user.id,
    };
  });

const fetchWorker = async (path: string, init: RequestInit = {}) => {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://mail.example.com${path}`, init),
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  expect(response.status).toBe(200);
  return response;
};

const jmap = async (
  login: Login,
  methodCalls: Invocation[],
  using = [CORE, PRINCIPALS]
): Promise<Invocation[]> => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using }),
    headers: {
      authorization: login.auth,
      "content-type": "application/json",
    },
    method: "POST",
  });
  const body = (await response.json()) as { methodResponses: Invocation[] };
  return body.methodResponses;
};

const session = async (login: Login) => {
  const response = await fetchWorker("/.well-known/jmap", {
    headers: { authorization: login.auth },
  });
  return (await response.json()) as {
    accounts: Record<string, { accountCapabilities: Record<string, unknown> }>;
    capabilities: Record<string, Record<string, unknown>>;
    primaryAccounts: Record<string, string>;
  };
};

/**
 * What Bulwark Lite 1.17.1's `getPrincipals` sends (chunk 1na2dwlq21i5l.js): Principal/query with
 * no filter or sort and `limit` = `maxObjectsInGet`, then Principal/get of its ids, on the mail
 * primary Account, paging until a short page. Its share dialog keeps those with an `email` and drops
 * the one whose id is that Account's.
 */
const bulwarkPrincipals = async (login: Login) => {
  const opened = await session(login);
  const accountId = opened.primaryAccounts[MAIL] ?? "";
  const limit = Number(opened.capabilities[CORE]?.maxObjectsInGet);
  const page = async (position: number): Promise<Record<string, unknown>[]> => {
    const [query, get] = await jmap(login, [
      ["Principal/query", { accountId, limit, position }, "0"],
      [
        "Principal/get",
        {
          "#ids": { name: "Principal/query", path: "/ids", resultOf: "0" },
          accountId,
        },
        "1",
      ],
    ]);
    expect(query?.[0]).toBe("Principal/query");
    expect(get?.[0]).toBe("Principal/get");
    const ids = query?.[1].ids as string[];
    const list = get?.[1].list as Record<string, unknown>[];
    return ids.length < limit
      ? list
      : [...list, ...(await page(position + ids.length))];
  };
  const listed = await page(0);
  return {
    accountId,
    listed,
    picker: listed
      .filter((principal) => principal.email && principal.id !== accountId)
      .map((principal) => principal.email),
  };
};

const emails = (login: Login) =>
  bulwarkPrincipals(login).then(({ listed }) =>
    listed.map((principal) => principal.email)
  );

describe("Principals", () => {
  test("Bulwark's share picker lists the Users on the caller's Domains, never the caller", async () => {
    const alice = await user("alice@example.com", "Alice");
    await user("bob@example.com", "Bob");
    await user("carol@other.org", "Carol");
    const seen = await bulwarkPrincipals(alice);
    // The mail primary Account is the caller's Personal Account, and so their Principal id.
    expect(seen.accountId).toBe(alice.accountId);
    expect(seen.picker).toEqual(["bob@example.com"]);
    expect(seen.listed).toContainEqual(
      expect.objectContaining({
        description: null,
        email: "bob@example.com",
        name: "Bob",
        type: "individual",
      })
    );
    // Bulwark's ShareNotification fetch on mount: none exist yet.
    const notices = await jmap(alice, [
      [
        "ShareNotification/query",
        {
          accountId: alice.accountId,
          sort: [{ isAscending: true, property: "created" }],
        },
        "0",
      ],
      [
        "ShareNotification/get",
        {
          "#ids": {
            name: "ShareNotification/query",
            path: "/ids",
            resultOf: "0",
          },
          accountId: alice.accountId,
        },
        "1",
      ],
    ]);
    expect(
      notices.map(([name, args]) => [name, args.ids ?? args.list])
    ).toEqual([
      ["ShareNotification/query", []],
      ["ShareNotification/get", []],
    ]);
  });

  test("a Grant on another Domain's Personal Account reaches its owner, as Principal and in the Session", async () => {
    const dave = await user("dave@example.com");
    const erin = await user("erin@far.example", "Erin");
    await inDirectory((store) => {
      const daveId = store
        .listUsers()
        .find((row) => row.personalAccountId === dave.accountId)?.id;
      store.grant(daveId ?? "", erin.accountId, "reader").unwrap();
    });
    expect(await emails(dave)).toContain("erin@far.example");
    const [[, got]] = (await jmap(dave, [
      [
        "Principal/get",
        { accountId: dave.accountId, ids: [erin.accountId] },
        "g",
      ],
    ])) as [Invocation];
    expect(got.list).toEqual([
      expect.objectContaining({
        accounts: {
          [erin.accountId]: expect.objectContaining({
            isPersonal: false,
            isReadOnly: true,
            name: "Erin",
          }),
        },
        capabilities: {
          "urn:ietf:params:jmap:calendars": expect.objectContaining({
            accountId: erin.accountId,
          }),
        },
      }),
    ]);
    // Erin does not see dave: a Grant reaches the Account's owner, not the grantee.
    expect(await emails(erin)).toEqual(["erin@far.example"]);
    const opened = await session(dave);
    expect(opened.accounts[erin.accountId]?.accountCapabilities[OWNER]).toEqual(
      {
        accountIdForPrincipal: dave.accountId,
        principalId: erin.accountId,
      }
    );
    expect(
      opened.accounts[erin.accountId]?.accountCapabilities
    ).not.toHaveProperty([PRINCIPALS]);
  });

  test("none shows only the caller and whom they reach; all shows everyone", async () => {
    await inDirectory((store) =>
      store.setSetting("principals.visibility", "none", null)
    );
    const frank = await user("frank@example.com");
    expect(await emails(frank)).toEqual(["frank@example.com"]);
    await inDirectory((store) =>
      store.setSetting("principals.visibility", "all", null)
    );
    const grace = await user("grace@other.org");
    const everyone = await emails(grace);
    expect(everyone).toEqual(everyone.toSorted());
    expect(everyone).toEqual(
      expect.arrayContaining([
        "alice@example.com",
        "carol@other.org",
        "erin@far.example",
        "grace@other.org",
      ])
    );
    await inDirectory((store) =>
      store.setSetting("principals.visibility", null, null)
    );
  });

  test("filters by text, email and calendarAddress, and pages", async () => {
    const henry = await user("henry@example.com", "Henry Hill");
    const query = async (filter: unknown, extra = {}) => {
      const [[name, args]] = (await jmap(henry, [
        [
          "Principal/query",
          { accountId: henry.accountId, filter, ...extra },
          "q",
        ],
      ])) as [Invocation];
      expect(name).toBe("Principal/query");
      return args;
    };
    const ids = async (filter: unknown) => {
      const args = await query(filter);
      return args.ids;
    };
    expect(await ids({ text: "HILL" })).toEqual([henry.accountId]);
    expect(await ids({ email: "nobody" })).toEqual([]);
    expect(await ids({ calendarAddress: "MAILTO:henry@example.com" })).toEqual([
      henry.accountId,
    ]);
    expect(
      await ids({
        conditions: [{ name: "Henry" }, { type: "individual" }],
        operator: "AND",
      })
    ).toEqual([henry.accountId]);
    const all = await emails(henry);
    expect(
      await query(null, { calculateTotal: true, limit: 1, position: 1 })
    ).toMatchObject({
      ids: [expect.any(String)],
      position: 1,
      total: all.length,
    });
    const [[, refused]] = (await jmap(henry, [
      [
        "Principal/query",
        { accountId: henry.accountId, filter: { domain: "x" } },
        "q",
      ],
    ])) as [Invocation];
    expect(refused).toMatchObject({ type: "unsupportedFilter" });
  });

  test("a Principal's timeZone is its Personal Account's setting, and a query matches it", async () => {
    const ines = await user("ines@example.com");
    const jo = await user("jo@example.com");
    await inDirectory((store) =>
      store
        .setAccountSettings(jo.accountId, { timeZone: "Asia/Tokyo" })
        .unwrap()
    );
    const [[, got], [, query]] = (await jmap(ines, [
      [
        "Principal/get",
        {
          accountId: ines.accountId,
          ids: [ines.accountId, jo.accountId],
          properties: ["timeZone"],
        },
        "g",
      ],
      [
        "Principal/query",
        { accountId: ines.accountId, filter: { timeZone: "Asia/Tokyo" } },
        "q",
      ],
    ])) as [Invocation, Invocation];
    expect(got.list).toEqual(
      expect.arrayContaining([
        { id: ines.accountId, timeZone: null },
        { id: jo.accountId, timeZone: "Asia/Tokyo" },
      ])
    );
    expect(query.ids).toEqual([jo.accountId]);
  });

  test("a User sets and clears their own timeZone with Principal/set, and nothing else", async () => {
    const kim = await user("kim@example.com");
    const lee = await user("lee@example.com");
    const zoneOf = async () => {
      const [[, got], [, query]] = (await jmap(kim, [
        [
          "Principal/get",
          { accountId: kim.accountId, ids: [kim.accountId] },
          "g",
        ],
        [
          "Principal/query",
          { accountId: kim.accountId, filter: { timeZone: "Europe/Berlin" } },
          "q",
        ],
      ])) as [Invocation, Invocation];
      const [own] = got.list as { timeZone: string | null }[];
      return { ids: query.ids, state: got.state, timeZone: own?.timeZone };
    };
    const set = async (update: Record<string, unknown>) => {
      const [[, answer]] = (await jmap(kim, [
        ["Principal/set", { accountId: kim.accountId, update }, "s"],
      ])) as [Invocation];
      return answer;
    };
    const before = await zoneOf();
    expect(before).toMatchObject({ ids: [], timeZone: null });

    const written = await set({
      [kim.accountId]: { timeZone: "Europe/Berlin" },
    });
    expect(written).toMatchObject({
      notUpdated: null,
      oldState: before.state,
      updated: { [kim.accountId]: null },
    });
    const after = await zoneOf();
    expect(after).toMatchObject({
      ids: [kim.accountId],
      state: written.newState,
      timeZone: "Europe/Berlin",
    });
    expect(after.state).not.toBe(before.state);
    // The Account takes it as it takes an admin's patch.
    expect(
      await inDirectory(
        (store) => store.getAccount(kim.accountId).unwrap().settings.timeZone
      )
    ).toBe("Europe/Berlin");

    const forbidden = expect.objectContaining({ type: "forbidden" });
    expect(
      await set({
        [kim.accountId]: { name: "Kim", timeZone: "Asia/Tokyo" },
        [lee.accountId]: { timeZone: "Asia/Tokyo" },
      })
    ).toMatchObject({
      notUpdated: { [kim.accountId]: forbidden, [lee.accountId]: forbidden },
      updated: null,
    });
    expect(
      await set({ [kim.accountId]: { timeZone: "Mars/Olympus" } })
    ).toMatchObject({
      notUpdated: {
        [kim.accountId]: {
          properties: ["timeZone"],
          type: "invalidProperties",
        },
      },
      updated: null,
    });
    expect(await zoneOf()).toMatchObject({ timeZone: "Europe/Berlin" });

    expect(await set({ [kim.accountId]: { timeZone: null } })).toMatchObject({
      updated: { [kim.accountId]: null },
    });
    expect(await zoneOf()).toMatchObject({ ids: [], timeZone: null });
  });

  test("a read-only app password may not set a timeZone", async () => {
    const mo = await user("mo@example.com");
    const password = await newAppPassword();
    await inDirectory((store) =>
      store
        .createAppPassword(mo.userId, "read", password.hash, {
          accountIds: null,
          readOnly: true,
        })
        .unwrap()
    );
    const responses = await jmap({ ...mo, auth: `Bearer ${password.secret}` }, [
      [
        "Principal/set",
        {
          accountId: mo.accountId,
          update: { [mo.accountId]: { timeZone: "Europe/Berlin" } },
        },
        "s",
      ],
    ]);
    expect(responses).toEqual([["error", { type: "accountReadOnly" }, "s"]]);
    expect(
      await inDirectory(
        (store) => store.getAccount(mo.accountId).unwrap().settings.timeZone
      )
    ).toBeUndefined();
  });
});

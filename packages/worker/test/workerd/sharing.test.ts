import { DirectoryStore, newAppPassword } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
/// <reference types="@cloudflare/vitest-plugin/types" />
// Object shares (ADR 0031) through the real Worker, Directory and Account objects: Bulwark Lite
// 1.17.1's Address book share dialog, what the sharee then sees, the notices, and the Grant and
// share lifecycle against each other.
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";

import { record } from "../../../store/test/fixtures";
import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { Directory } from "../../src/directory/directory-do";
import { pendingEffects } from "../../src/directory/outbox";
import type { Env } from "../../src/env";
import { forgetCredentials } from "../../src/http/auth";
import worker from "../../src/index";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "sharing-marker";

const CORE = "urn:ietf:params:jmap:core";
const CONTACTS = "urn:ietf:params:jmap:contacts";
const PRINCIPALS = "urn:ietf:params:jmap:principals";
const MAIL = "urn:ietf:params:jmap:mail";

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

let domainMade = false;

/** A User on example.com with an app password, their Account placed. */
const user = (local: string, displayName: string): Promise<Login> =>
  inDirectory(async (store) => {
    if (!domainMade) {
      domainMade = true;
      const { id } = store.addDomain("example.com", "zone-example").unwrap();
      for (const status of ["routing", "routed"] as const) {
        store.recordDomainStep(id, { name: status, status }).unwrap();
      }
    }
    const created = store
      .createUser({ address: `${local}@example.com`, displayName })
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
    store.createAppPassword(created.user.id, "Bulwark", password.hash).unwrap();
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
  return response;
};

/** A JMAP request; the caller cache is cleared first, so each sees the Directory as it is. */
const jmap = async (
  login: Login,
  methodCalls: Invocation[],
  using = [CORE, CONTACTS]
): Promise<Invocation[]> => {
  forgetCredentials(bindings);
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using }),
    headers: {
      authorization: login.auth,
      "content-type": "application/json",
    },
    method: "POST",
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { methodResponses: Invocation[] })
    .methodResponses;
};

const session = async (login: Login) => {
  forgetCredentials(bindings);
  const response = await fetchWorker("/.well-known/jmap", {
    headers: { authorization: login.auth },
  });
  return (await response.json()) as {
    accounts: Record<
      string,
      { accountCapabilities: Record<string, unknown>; name: string }
    >;
  };
};

/** The Accounts the Session lists for the User. */
const accountsOf = async (login: Login) => {
  const opened = await session(login);
  return opened.accounts;
};

const accountStub = (login: Login) =>
  bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(login.accountId)
  ) as DurableObjectStub<Account>;

/** Runs the Account's due jobs now: the share edge, notice, audit and alarm jobs a change queued. */
const runJobs = (login: Login) =>
  runInDurableObject(accountStub(login), async (instance: Account) => {
    await instance.alarm?.();
  });

/** Lets the Directory drain what its outbox holds. */
const drainDirectory = () =>
  runInDurableObject(
    bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory")),
    async (instance: Directory) => {
      await instance.alarm?.();
    }
  );

/** An Operator's admin request, as the admin API hands it to the Directory. */
const adminAs = (
  operatorUserId: string,
  request: {
    method: string;
    resource: string;
    id?: string;
    body?: unknown;
    query?: Record<string, string>;
  }
) =>
  runInDurableObject(
    bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory")),
    (instance: Directory) =>
      instance.admin(
        internalContext(
          bindings.INTERNAL_MARKER,
          "sharing-admin",
          operatorUserId,
          null
        ),
        request
      )
  );

/** The share-related audit rows of an Account, newest first. */
const auditOf = (accountId: string) =>
  inDirectory((store) =>
    store
      .listAudit({ resourceType: "objectShare" })
      .filter((row) => row.resourceId === accountId)
  );

const one = (responses: Invocation[]): Record<string, unknown> => {
  const [first] = responses;
  expect(first?.[0]).not.toBe("error");
  return first?.[1] ?? {};
};

/** Bulwark's share dialog: one sharee a call, with every AddressBookRights key, or null. */
const share = async (
  owner: Login,
  bookId: string,
  principalId: string,
  rights: Record<string, boolean> | null
) =>
  one(
    await jmap(owner, [
      [
        "AddressBook/set",
        {
          accountId: owner.accountId,
          update: { [bookId]: { [`shareWith/${principalId}`]: rights } },
        },
        "0",
      ],
    ])
  );

const READ_WRITE = {
  mayDelete: false,
  mayRead: true,
  mayShare: false,
  mayWrite: true,
};

const defaultBook = async (owner: Login): Promise<string> => {
  const got = one(
    await jmap(owner, [
      ["AddressBook/get", { accountId: owner.accountId, ids: null }, "0"],
    ])
  );
  return String((got.list as { id: string }[])[0]?.id);
};

describe("Address book sharing", () => {
  test("Bulwark shares a book: the sharee's Session, reads, notice; the owner's protected notice; revoke", async () => {
    const alice = await user("alice", "Alice");
    const bob = await user("bob", "Bob");
    const book = await defaultBook(alice);
    const card = one(
      await jmap(alice, [
        [
          "ContactCard/set",
          {
            accountId: alice.accountId,
            create: {
              c: { addressBookIds: { [book]: true }, name: { full: "Carol" } },
            },
          },
          "0",
        ],
      ])
    );
    const cardId = String(
      (card.created as Record<string, { id: string }>).c?.id
    );

    const set = await share(alice, book, bob.accountId, READ_WRITE);
    expect(Object.keys(set.updated as object)).toEqual([book]);
    await runJobs(alice);

    // Bob's Session lists Alice's Account with Contacts only, so Mailbox/get there is refused per call.
    const opened = await session(bob);
    expect(
      Object.keys(opened.accounts[alice.accountId]?.accountCapabilities ?? {})
    ).toEqual(expect.arrayContaining([CONTACTS]));
    expect(
      opened.accounts[alice.accountId]?.accountCapabilities
    ).not.toHaveProperty([MAIL]);
    const [mailbox] = await jmap(
      bob,
      [["Mailbox/get", { accountId: alice.accountId }, "0"]],
      [CORE, MAIL]
    );
    expect(mailbox).toEqual([
      "error",
      { type: "accountNotSupportedByMethod" },
      "0",
    ]);
    const books = one(
      await jmap(bob, [
        ["AddressBook/get", { accountId: alice.accountId }, "0"],
      ])
    );
    expect(books.list).toEqual([
      expect.objectContaining({
        id: book,
        isSubscribed: true,
        myRights: READ_WRITE,
      }),
    ]);
    const cards = one(
      await jmap(bob, [
        ["ContactCard/query", { accountId: alice.accountId }, "0"],
      ])
    );
    expect(cards.ids).toEqual([cardId]);

    // Bob's notification, as Bulwark fetches it on his mail primary Account.
    const notices = one(
      await jmap(
        bob,
        [
          [
            "ShareNotification/get",
            { accountId: bob.accountId, ids: null },
            "0",
          ],
        ],
        [CORE, PRINCIPALS]
      )
    );
    expect(notices.list).toEqual([
      expect.objectContaining({
        changedBy: {
          email: "alice@example.com",
          name: "Alice",
          principalId: alice.accountId,
        },
        newRights: READ_WRITE,
        objectAccountId: alice.accountId,
        objectId: book,
        objectType: "AddressBook",
        oldRights: null,
      }),
    ]);

    // Alice's Inbox holds the notice, which she cannot destroy for 7 days.
    const inbox = one(
      await jmap(
        alice,
        [
          [
            "Email/query",
            { accountId: alice.accountId, filter: { text: "shared" } },
            "0",
          ],
        ],
        [CORE, MAIL]
      )
    );
    expect(inbox.ids).toHaveLength(1);
    const destroyed = one(
      await jmap(
        alice,
        [
          [
            "Email/set",
            { accountId: alice.accountId, destroy: inbox.ids },
            "0",
          ],
        ],
        [CORE, MAIL]
      )
    );
    expect(destroyed.notDestroyed).toMatchObject({
      [String((inbox.ids as string[])[0])]: { type: "forbidden" },
    });

    // A revocation applies at once, with no cache window.
    await share(alice, book, bob.accountId, null);
    const gone = one(
      await jmap(bob, [
        ["AddressBook/get", { accountId: alice.accountId, ids: [book] }, "0"],
      ])
    );
    expect(gone.notFound).toEqual([book]);
    await runJobs(alice);
    await drainDirectory();
    expect(await accountsOf(bob)).not.toHaveProperty([alice.accountId]);
  });

  test("unsubscribing from the last shared book takes the Account out of the Session; Principal.accounts still finds it", async () => {
    const dana = await user("dana", "Dana");
    const evan = await user("evan", "Evan");
    const book = await defaultBook(dana);
    await share(dana, book, evan.accountId, READ_WRITE);
    await runJobs(dana);
    expect(await accountsOf(evan)).toHaveProperty([dana.accountId]);
    one(
      await jmap(evan, [
        [
          "AddressBook/set",
          {
            accountId: dana.accountId,
            update: { [book]: { isSubscribed: false } },
          },
          "0",
        ],
      ])
    );
    await runJobs(dana);
    await drainDirectory();
    expect(await accountsOf(evan)).not.toHaveProperty([dana.accountId]);
    const principal = one(
      await jmap(
        evan,
        [
          [
            "Principal/get",
            { accountId: evan.accountId, ids: [dana.accountId] },
            "0",
          ],
        ],
        [CORE, PRINCIPALS]
      )
    );
    expect(
      (principal.list as Record<string, unknown>[])[0]?.accounts
    ).toHaveProperty([dana.accountId]);
    // The share still routes: Evan subscribes again from there.
    one(
      await jmap(evan, [
        [
          "AddressBook/set",
          {
            accountId: dana.accountId,
            update: { [book]: { isSubscribed: true } },
          },
          "0",
        ],
      ])
    );
    await runJobs(dana);
    expect(await accountsOf(evan)).toHaveProperty([dana.accountId]);
  });

  test("a member who also holds a share moves a card out by the state their /get answered there", async () => {
    const ora = await user("ora", "Ora");
    const sol = await user("sol", "Sol");
    const book = await defaultBook(ora);
    const card = one(
      await jmap(ora, [
        [
          "ContactCard/set",
          {
            accountId: ora.accountId,
            create: {
              c: { addressBookIds: { [book]: true }, name: { full: "Moved" } },
            },
          },
          "0",
        ],
      ])
    );
    const cardId = String(
      (card.created as Record<string, { id: string }>).c?.id
    );
    await inDirectory((store) => {
      store.grant(sol.userId, ora.accountId, "member").unwrap();
    });
    // The share change moves only Sol's ContactCard state there (ADR 0031).
    await share(ora, book, sol.accountId, READ_WRITE);
    await runJobs(ora);
    const stateOfCards = async (login: Login) =>
      String(
        one(
          await jmap(login, [
            ["ContactCard/get", { accountId: ora.accountId, ids: [] }, "0"],
          ])
        ).state
      );
    const state = await stateOfCards(sol);
    expect(state).not.toBe(await stateOfCards(ora));
    const solBook = await defaultBook(sol);
    const moved = await jmap(sol, [
      [
        "ContactCard/copy",
        {
          accountId: sol.accountId,
          create: { a: { addressBookIds: { [solBook]: true }, id: cardId } },
          destroyFromIfInState: state,
          fromAccountId: ora.accountId,
          ifFromInState: state,
          onSuccessDestroyOriginal: true,
        },
        "0",
      ],
    ]);
    expect(moved.map(([name]) => name)).toEqual([
      "ContactCard/copy",
      "ContactCard/set",
    ]);
    expect(moved[0]?.[1].created).toMatchObject({
      a: { id: expect.any(String) },
    });
    expect(moved[1]?.[1]).toMatchObject({
      accountId: ora.accountId,
      destroyed: [cardId],
      oldState: state,
    });
  });

  test("a Grant revoked beside a share keeps the Account; the share revoked beside a Grant keeps it too", async () => {
    const fay = await user("fay", "Fay");
    const gus = await user("gus", "Gus");
    const book = await defaultBook(fay);
    const grant = (role: "reader" | null) =>
      inDirectory((store) => {
        if (role === null) {
          store.revoke(gus.userId, fay.accountId).unwrap();
        } else {
          store.grant(gus.userId, fay.accountId, role).unwrap();
        }
      });
    // Grant first, then a share: the share's rights add to the reader's.
    await grant("reader");
    await share(fay, book, gus.accountId, READ_WRITE);
    await runJobs(fay);
    const rights = one(
      await jmap(gus, [
        [
          "AddressBook/get",
          { accountId: fay.accountId, properties: ["myRights"] },
          "0",
        ],
      ])
    );
    expect(rights.list).toEqual([{ id: book, myRights: READ_WRITE }]);
    // The Grant goes: the share keeps Fay's Account in Gus's Session.
    await grant(null);
    expect(await accountsOf(gus)).toHaveProperty([fay.accountId]);
    // A Grant again, then the share goes: the Grant keeps it.
    await grant("reader");
    await share(fay, book, gus.accountId, null);
    await runJobs(fay);
    await drainDirectory();
    expect(await accountsOf(gus)).toHaveProperty([fay.accountId]);
  });

  test("two Accounts sharing with each other run their alarms at once; each notice arrives", async () => {
    const ida = await user("ida", "Ida");
    const jon = await user("jon", "Jon");
    await share(ida, await defaultBook(ida), jon.accountId, READ_WRITE);
    await share(jon, await defaultBook(jon), ida.accountId, READ_WRITE);
    // Each alarm sends its notice to the other Account: neither may wait on the other's queue.
    const settled = await Promise.race([
      Promise.all([runJobs(ida), runJobs(jon)]).then(() => "ran"),
      // oxlint-disable-next-line promise/avoid-new -- a deadline the deadlocked alarms never beat
      new Promise((resolve) => {
        setTimeout(() => resolve("deadlocked"), 10_000);
      }),
    ]);
    expect(settled).toBe("ran");
    const noticesOf = async (login: Login, from: Login) => {
      const got = one(
        await jmap(
          login,
          [
            [
              "ShareNotification/get",
              { accountId: login.accountId, ids: null },
              "0",
            ],
          ],
          [CORE, PRINCIPALS]
        )
      );
      return (got.list as { objectAccountId: string }[]).map(
        (notice) => notice.objectAccountId === from.accountId
      );
    };
    await vi.waitFor(async () => {
      expect(await noticesOf(ida, jon)).toEqual([true]);
      expect(await noticesOf(jon, ida)).toEqual([true]);
    });
    // The notice jobs are gone once the sharee confirmed; a later alarm sends nothing again.
    await runJobs(ida);
    expect(await noticesOf(jon, ida)).toEqual([true]);
    const books = one(
      await jmap(jon, [["AddressBook/get", { accountId: ida.accountId }, "0"]])
    );
    expect(books.list).toHaveLength(1);
  });

  test("a Grant revoked beside a subscribed share, or given beside one, registers the hub again", async () => {
    const oli = await user("oli", "Oli");
    const pam = await user("pam", "Pam");
    const book = await defaultBook(oli);
    // Through the admin API, so the Directory's outbox tells the Account and the hub.
    const grant = async (role: "reader" | null) => {
      const [held] = await inDirectory((store) =>
        store
          .listGrantsForUser(pam.userId)
          .filter((row) => row.accountId === oli.accountId)
      );
      const answered = await adminAs(
        oli.userId,
        role === null
          ? { id: held?.id ?? "", method: "DELETE", resource: "grants" }
          : {
              body: { accountId: oli.accountId, role, userId: pam.userId },
              method: "POST",
              resource: "grants",
            }
      );
      expect(answered.status).toBeLessThan(300);
      await drainDirectory();
    };
    const hubTypes = () =>
      runInDurableObject(accountStub(oli), (_instance: Account, state) =>
        state.storage.sql
          .exec<{ types: string | null }>(
            "SELECT types FROM do_subscribers WHERE hubId = ?",
            pam.userId
          )
          .toArray()
      );
    await grant("reader");
    await share(oli, book, pam.accountId, READ_WRITE);
    await runJobs(oli);
    // Pam's EventSource keeps her hub live, so it registers every Account she reaches.
    forgetCredentials(bindings);
    const stream = await worker.fetch(
      new Request(
        "https://mail.example.com/jmap/eventsource?types=*&closeafter=no&ping=0",
        { headers: { authorization: pam.auth } }
      ),
      bindings,
      createExecutionContext()
    );
    expect(stream.status).toBe(200);
    await vi.waitFor(async () => {
      expect(await hubTypes()).toEqual([{ types: null }]);
    });
    // The Grant goes, the subscribed share stays: Oli's Account tells her hub only of books.
    await grant(null);
    await vi.waitFor(async () => {
      expect(await hubTypes()).toEqual([
        { types: JSON.stringify(["AddressBook", "ContactCard"]) },
      ]);
    });
    // A Grant beside the share: everything again, mail included.
    await grant("reader");
    await vi.waitFor(async () => {
      expect(await hubTypes()).toEqual([{ types: null }]);
    });
    await stream.body?.cancel();
  });

  test("a deleted sharee's shares are forgotten by the owner's Account, unannounced", async () => {
    const hal = await user("hal", "Hal");
    const ivy = await user("ivy", "Ivy");
    const book = await defaultBook(hal);
    await share(hal, book, ivy.accountId, READ_WRITE);
    await runJobs(hal);
    await inDirectory((store) => {
      store.updateUser(hal.userId, { isOperator: true }).unwrap();
    });
    const deleted = await adminAs(hal.userId, {
      id: ivy.userId,
      method: "DELETE",
      resource: "users",
    });
    expect(deleted.status).toBeLessThan(300);
    await drainDirectory();
    const got = one(
      await jmap(hal, [
        [
          "AddressBook/get",
          { accountId: hal.accountId, ids: [book], properties: ["shareWith"] },
          "0",
        ],
      ])
    );
    expect(got.list).toEqual([{ id: book, shareWith: null }]);
    const listed = await adminAs(hal.userId, {
      method: "GET",
      query: { accountId: hal.accountId },
      resource: "object-shares",
    });
    expect(listed.body).toEqual({ shares: [] });
  });

  test("a notice to a sharee deleted before it was sent is dropped, not retried until erasure", async () => {
    const owen = await user("owen", "Owen");
    const pat = await user("pat", "Pat");
    const book = await defaultBook(owen);
    await share(owen, book, pat.accountId, READ_WRITE);
    await inDirectory((store) => {
      store.updateUser(owen.userId, { isOperator: true }).unwrap();
    });
    const deleted = await adminAs(owen.userId, {
      id: pat.userId,
      method: "DELETE",
      resource: "users",
    });
    expect(deleted.status).toBeLessThan(300);
    await drainDirectory();
    await runJobs(owen);
    const notices = await runInDurableObject(
      accountStub(owen),
      (_instance: Account, state) =>
        state.storage.sql
          .exec("SELECT id FROM jobs WHERE kind = 'share notice'")
          .toArray()
    );
    expect(notices).toEqual([]);
    const audit = await auditOf(owen.accountId);
    expect(audit.map((row) => row.action)).toContain("shareNoticeDropped");
  });

  test("a notice to a Personal Account never used is dropped and audited; the Operator lists and revokes a share", async () => {
    const jan = await user("jan", "Jan");
    const kim = await inDirectory((store) => {
      const created = store
        .createUser({ address: "kim@example.com", displayName: "Kim" })
        .unwrap();
      return { accountId: created.account.id, userId: created.user.id };
    });
    const book = await defaultBook(jan);
    await share(jan, book, kim.accountId, READ_WRITE);
    await runJobs(jan);
    const audit = await auditOf(jan.accountId);
    const actions = audit.map((row) => row.action);
    expect(actions).toEqual(
      expect.arrayContaining(["share", "shareNoticeDropped"])
    );
    await inDirectory((store) => {
      store.updateUser(jan.userId, { isOperator: true }).unwrap();
    });
    const listed = await adminAs(jan.userId, {
      method: "GET",
      query: { accountId: jan.accountId },
      resource: "object-shares",
    });
    expect(listed.body).toEqual({
      shares: [
        {
          kind: "AddressBook",
          objectId: book,
          principalId: kim.accountId,
          rights: "lrwite",
        },
      ],
    });
    const revoked = await adminAs(jan.userId, {
      id: jan.accountId,
      method: "DELETE",
      query: {
        kind: "AddressBook",
        objectId: book,
        principalId: kim.accountId,
      },
      resource: "object-shares",
    });
    expect(revoked).toMatchObject({ body: { revoked: true }, status: 200 });
  });

  test("after a restore or move the Directory's edges follow the store", async () => {
    const lea = await user("lea", "Lea");
    const max = await user("max", "Max");
    const ned = await user("ned", "Ned");
    const book = await defaultBook(lea);
    await share(lea, book, max.accountId, READ_WRITE);
    await runJobs(lea);
    // An edge the store no longer names, as a restore to before Ned's share leaves.
    await inDirectory((store) => {
      store
        .setShareEdge(lea.accountId, ned.accountId, {
          kinds: ["AddressBook"],
          subscribed: true,
        })
        .unwrap();
    });
    await runInDurableObject(
      accountStub(lea),
      async (instance: Account, state) => {
        state.storage.sql.exec(
          "INSERT INTO jobs (kind, dueAt, payloadJson, attempts) VALUES ('share reconcile', 0, '{}', 0)"
        );
        await instance.alarm?.();
      }
    );
    await runJobs(lea);
    const edges = await inDirectory((store) =>
      store.shareEdgesForAccount(lea.accountId)
    );
    expect(edges).toEqual([{ principalId: max.accountId, userId: max.userId }]);
  });

  test("a share edge's drop calls no other Worker from the Account's job; the alarm drains it", async () => {
    // The Account's job run waits on setShareEdge. A drain calling back into the Account, or on to
    // the User's hub, would lend the run that call's subrequest depth, deeper with every job.
    const oma = await user("oma", "Oma");
    const pia = await user("pia", "Pia");
    await inDirectory((store) => {
      store
        .setShareEdge(oma.accountId, pia.accountId, {
          kinds: ["AddressBook"],
          subscribed: true,
        })
        .unwrap();
    });
    const calls: string[] = [];
    // Calls made with this test's context. workerd also fires the Directory's alarm, armed by an
    // earlier test's share or by another Account's job, and its drain, under its own context, may
    // run while the bindings below record.
    const ours: string[] = [];
    const recording = (binding: string) =>
      ({
        get: () =>
          new Proxy(
            {},
            {
              get: (_target, method) =>
                typeof method === "string" && method !== "then"
                  ? (context: { deferPosts?: true; requestId: string }) => {
                      const call = `${binding}.${method}${context.deferPosts ? " deferPosts" : ""}`;
                      calls.push(call);
                      if (context.requestId === "edge-dropped") {
                        ours.push(call);
                      }
                      return Promise.resolve(null);
                    }
                  : undefined,
            }
          ),
        idFromName: () => ({}),
      }) as unknown as DurableObjectNamespace;
    const directory = bindings.DIRECTORY.get(
      bindings.DIRECTORY.idFromName("directory")
    );
    const internal = internalContext(
      bindings.INTERNAL_MARKER,
      "edge-dropped",
      null
    );
    // The alarm is read as setShareEdge returns: workerd fires it for real, so by the next callback it may have run.
    const { alarm, real } = await runInDurableObject(
      directory,
      async (object: Directory, state) => {
        const holder = object as unknown as { env: Env };
        const { env: before } = holder;
        holder.env = {
          ...before,
          ACCOUNT: recording("ACCOUNT"),
          PUSH_HUB: recording("PUSH_HUB"),
        };
        await object.setShareEdge(internal, oma.accountId, pia.accountId, null);
        return { alarm: await state.storage.getAlarm(), real: before };
      }
    );
    const drained = await runInDurableObject(
      directory,
      async (object: Directory, state) => {
        // waitUntil has drained by now.
        const during = [...ours];
        // The alarm's drain, which tells each Account to post from its own alarm.
        await (
          object as unknown as {
            drainOutbox: (ctx: typeof internal) => Promise<number>;
          }
        ).drainOutbox(internal);
        (object as unknown as { env: Env }).env = real;
        return {
          during,
          left: pendingEffects(durableObjectDb(state.storage)),
        };
      }
    );
    expect(drained.during).toEqual([]);
    expect(alarm ?? Infinity).toBeLessThanOrEqual(Date.now() + 1000);
    // A row an earlier test left drains too, alike.
    expect([...new Set(calls)]).toEqual([
      "PUSH_HUB.dropAccount deferPosts",
      "ACCOUNT.unregisterHub deferPosts",
      "ACCOUNT.forgetUser deferPosts",
    ]);
    expect(drained.left).toEqual([]);
  });
});

const CALENDARS = "urn:ietf:params:jmap:calendars";

/** Bulwark Lite 1.17.1's "manager" calendar preset: all eight CalendarRights, compared strictly. */
const MANAGER = {
  mayDelete: true,
  mayRSVP: true,
  mayReadFreeBusy: true,
  mayReadItems: true,
  mayShare: true,
  mayUpdatePrivate: true,
  mayWriteAll: true,
  mayWriteOwn: true,
};

/** `owner` shares their default Calendar with `sharee`, as Bulwark's dialog writes it, or ends it. */
const shareCalendar = async (
  owner: Login,
  sharee: Login,
  rights: Record<string, boolean> | null
): Promise<string> => {
  const got = one(
    await jmap(
      owner,
      [["Calendar/get", { accountId: owner.accountId }, "0"]],
      [CORE, CALENDARS]
    )
  );
  const calendar = String((got.list as { id: string }[])[0]?.id);
  const set = one(
    await jmap(
      owner,
      [
        [
          "Calendar/set",
          {
            accountId: owner.accountId,
            update: {
              [calendar]: { [`shareWith/${sharee.accountId}`]: rights },
            },
          },
          "0",
        ],
      ],
      [CORE, CALENDARS]
    )
  );
  expect(set.updated).toEqual({ [calendar]: null });
  return calendar;
};

const noticesOf = async (login: Login) =>
  one(
    await jmap(
      login,
      [
        [
          "ShareNotification/get",
          { accountId: login.accountId, ids: null },
          "0",
        ],
      ],
      [CORE, PRINCIPALS]
    )
  ).list as Record<string, unknown>[];

describe("Calendar sharing", () => {
  test("Calendars shared both ways, as the Bulwark check does: each change's notice arrives", async () => {
    const sam = await user("sam", "Sam");
    const tia = await user("tia", "Tia");
    const readWrite = {
      ...MANAGER,
      mayDelete: false,
      mayShare: false,
    };
    const read = {
      ...readWrite,
      mayRSVP: false,
      mayUpdatePrivate: false,
      mayWriteAll: false,
      mayWriteOwn: false,
    };
    await shareCalendar(tia, sam, readWrite);
    await runJobs(tia);
    await shareCalendar(sam, tia, MANAGER);
    await runJobs(sam);
    await shareCalendar(sam, tia, null);
    await shareCalendar(tia, sam, read);
    await Promise.all([runJobs(sam), runJobs(tia)]);
    await shareCalendar(tia, sam, null);
    await Promise.all([runJobs(sam), runJobs(tia)]);
    const notices = await noticesOf(sam);
    expect(
      notices.map((notice) => [
        notice.oldRights === null ? null : "rights",
        notice.newRights === null ? null : "rights",
      ])
    ).toEqual([
      [null, "rights"],
      ["rights", "rights"],
      ["rights", null],
    ]);
  });

  test("a Calendar shared for free/busy alone keeps its edge, and is no Session listing, push type or Calendars access", async () => {
    const quin = await user("quin", "Quin");
    const rosa = await user("rosa", "Rosa");
    const calendars = one(
      await jmap(
        quin,
        [["Calendar/get", { accountId: quin.accountId }, "0"]],
        [CORE, CALENDARS]
      )
    );
    const calendar = String((calendars.list as { id: string }[])[0]?.id);
    one(
      await jmap(
        quin,
        [
          [
            "Calendar/set",
            {
              accountId: quin.accountId,
              update: {
                [calendar]: {
                  [`shareWith/${rosa.accountId}`]: {
                    ...MANAGER,
                    mayDelete: false,
                    mayRSVP: false,
                    mayReadItems: false,
                    mayShare: false,
                    mayUpdatePrivate: false,
                    mayWriteAll: false,
                    mayWriteOwn: false,
                  },
                },
              },
            },
            "0",
          ],
        ],
        [CORE, CALENDARS]
      )
    );
    await runJobs(quin);
    await drainDirectory();
    const edge = await inDirectory((store) =>
      store.shareEdge(rosa.userId, quin.accountId)
    );
    expect(edge).toEqual({
      kinds: ["Calendar", "Calendar:0"],
      subscribed: false,
    });
    expect(await accountsOf(rosa)).not.toHaveProperty([quin.accountId]);
    const hubTypes = await runInDurableObject(
      accountStub(quin),
      (_instance: Account, state) =>
        state.storage.sql
          .exec<{ types: string | null }>(
            "SELECT types FROM do_subscribers WHERE hubId = ?",
            rosa.userId
          )
          .toArray()
    );
    for (const row of hubTypes) {
      expect(JSON.parse(row.types ?? "[]")).toEqual([]);
    }
    const [refused] = await jmap(
      rosa,
      [["Calendar/get", { accountId: quin.accountId }, "0"]],
      [CORE, CALENDARS]
    );
    expect(refused?.[1]).toMatchObject({
      type: "accountNotSupportedByMethod",
    });
  });

  test("Bulwark shares a Calendar: the sharee's Session, events as themselves, notices both ways; unsubscribe and revoke", async () => {
    const olga = await user("olga", "Olga");
    const pete = await user("pete", "Pete");
    const calendars = one(
      await jmap(
        olga,
        [["Calendar/get", { accountId: olga.accountId }, "0"]],
        [CORE, CALENDARS]
      )
    );
    const calendar = String((calendars.list as { id: string }[])[0]?.id);
    const shared = one(
      await jmap(
        olga,
        [
          [
            "Calendar/set",
            {
              accountId: olga.accountId,
              update: {
                [calendar]: { [`shareWith/${pete.accountId}`]: MANAGER },
              },
            },
            "0",
          ],
        ],
        [CORE, CALENDARS]
      )
    );
    expect(shared.updated).toEqual({ [calendar]: null });
    await runJobs(olga);

    // Pete's Session lists Olga's Account with Calendars only.
    const opened = await session(pete);
    expect(
      Object.keys(opened.accounts[olga.accountId]?.accountCapabilities ?? {})
    ).toEqual(expect.arrayContaining([CALENDARS]));
    expect(
      opened.accounts[olga.accountId]?.accountCapabilities
    ).not.toHaveProperty([CONTACTS]);
    const seen = one(
      await jmap(
        pete,
        [["Calendar/get", { accountId: olga.accountId }, "0"]],
        [CORE, CALENDARS]
      )
    );
    // The default Calendar cannot be destroyed, so the effective right lacks mayDelete; the share
    // as granted lists it, as Bulwark's preset compares it.
    expect(seen.list).toEqual([
      expect.objectContaining({
        id: calendar,
        isSubscribed: true,
        myRights: { ...MANAGER, mayDelete: false },
        shareWith: { [pete.accountId]: MANAGER },
      }),
    ]);

    // Pete acts as himself: his identities, his event, and Olga's notification of it.
    const identities = one(
      await jmap(
        pete,
        [["ParticipantIdentity/get", { accountId: olga.accountId }, "0"]],
        [CORE, CALENDARS]
      )
    );
    expect(
      (identities.list as { calendarAddress: string }[]).map(
        (identity) => identity.calendarAddress
      )
    ).toEqual(["mailto:pete@example.com"]);
    const event = {
      calendarIds: { [calendar]: true },
      duration: "PT1H",
      start: "2026-11-02T10:00:00",
      timeZone: "Europe/Paris",
      title: "Planning",
    };
    const refused = await jmap(
      pete,
      [
        [
          "CalendarEvent/set",
          {
            accountId: olga.accountId,
            create: { e: event },
            sendSchedulingMessages: true,
          },
          "0",
        ],
      ],
      [CORE, CALENDARS]
    );
    expect(refused[0]?.[1]).toMatchObject({ type: "forbidden" });
    const made = one(
      await jmap(
        pete,
        [
          [
            "CalendarEvent/set",
            { accountId: olga.accountId, create: { e: event } },
            "0",
          ],
        ],
        [CORE, CALENDARS]
      )
    );
    const eventId = (made.created as Record<string, { id: string }>).e?.id;
    expect(eventId).toBeDefined();
    const notified = one(
      await jmap(
        olga,
        [
          [
            "CalendarEventNotification/get",
            { accountId: olga.accountId, ids: null },
            "0",
          ],
        ],
        [CORE, CALENDARS]
      )
    );
    expect(notified.list).toEqual([
      expect.objectContaining({
        calendarEventId: eventId,
        changedBy: {
          calendarAddress: "mailto:pete@example.com",
          email: "pete@example.com",
          name: "Pete",
          principalId: pete.accountId,
        },
        type: "created",
      }),
    ]);

    // Pete's ShareNotification, with his effective rights on the default Calendar.
    const notices = one(
      await jmap(
        pete,
        [
          [
            "ShareNotification/get",
            { accountId: pete.accountId, ids: null },
            "0",
          ],
        ],
        [CORE, PRINCIPALS]
      )
    );
    expect(notices.list).toEqual([
      expect.objectContaining({
        newRights: { ...MANAGER, mayDelete: false },
        objectAccountId: olga.accountId,
        objectId: calendar,
        objectType: "Calendar",
        oldRights: null,
      }),
    ]);

    // Narrowed to Bulwark's "read" preset: another notification.
    const READ = {
      ...MANAGER,
      mayDelete: false,
      mayRSVP: false,
      mayShare: false,
      mayUpdatePrivate: false,
      mayWriteAll: false,
      mayWriteOwn: false,
    };
    one(
      await jmap(
        olga,
        [
          [
            "Calendar/set",
            {
              accountId: olga.accountId,
              update: { [calendar]: { [`shareWith/${pete.accountId}`]: READ } },
            },
            "0",
          ],
        ],
        [CORE, CALENDARS]
      )
    );
    await runJobs(olga);
    const narrowed = one(
      await jmap(
        pete,
        [
          [
            "ShareNotification/get",
            { accountId: pete.accountId, ids: null },
            "0",
          ],
        ],
        [CORE, PRINCIPALS]
      )
    );
    expect((narrowed.list as unknown[]).at(-1)).toMatchObject({
      newRights: READ,
      oldRights: { ...MANAGER, mayDelete: false },
    });

    // Unsubscribed from the only shared Calendar, the Account leaves Pete's Session.
    one(
      await jmap(
        pete,
        [
          [
            "Calendar/set",
            {
              accountId: olga.accountId,
              update: { [calendar]: { isSubscribed: false } },
            },
            "0",
          ],
        ],
        [CORE, CALENDARS]
      )
    );
    await runJobs(olga);
    await drainDirectory();
    expect(await accountsOf(pete)).not.toHaveProperty([olga.accountId]);

    // A revocation applies at once.
    one(
      await jmap(
        olga,
        [
          [
            "Calendar/set",
            {
              accountId: olga.accountId,
              update: { [calendar]: { [`shareWith/${pete.accountId}`]: null } },
            },
            "0",
          ],
        ],
        [CORE, CALENDARS]
      )
    );
    const gone = one(
      await jmap(
        pete,
        [["Calendar/get", { accountId: olga.accountId, ids: [calendar] }, "0"]],
        [CORE, CALENDARS]
      )
    );
    expect(gone.notFound).toEqual([calendar]);
  });
});

const MAIL_SHARE = "urn:ietf:params:jmap:mail:share";
/** Bulwark Lite 1.17.1's "read" preset for a folder: every MailboxRights key named. */
const MAILBOX_READ = {
  mayAddItems: false,
  mayCreateChild: false,
  mayDelete: false,
  mayReadItems: true,
  mayRemoveItems: false,
  mayRename: false,
  maySetKeywords: false,
  maySetSeen: true,
  mayShare: false,
  maySubmit: false,
};

/** A message stored in the Account's bucket and delivered into `mailboxId`; its Email id. */
const deliverStored = async (login: Login, mailboxId: string, n: number) => {
  const hash = `mailboxshare${n}${login.accountId.slice(0, 6)}`.toLowerCase();
  const raw = `Subject: Note ${n}\r\nMessage-ID: <n${n}@example.org>\r\n\r\nhello ${n}\r\n`;
  await bindings.MAIL.put(`acct/${login.accountId}/${hash}`, raw);
  const emailId = await runInDurableObject(
    accountStub(login),
    (_instance: Account, state) =>
      new AccountStore(durableObjectDb(state.storage))
        .deliver(
          {
            ...record(),
            blobHash: hash,
            messageId: [`n${n}@example.org`],
            size: raw.length,
            subject: `Note ${n}`,
          },
          { keywords: [], mailboxIds: [mailboxId] }
        )
        .unwrap().emailId
  );
  return { emailId, hash };
};

/** Bulwark's folder share dialog: one sharee a call, with every MailboxRights key, or null. */
const shareFolder = async (
  owner: Login,
  mailboxId: string,
  principalId: string,
  rights: Record<string, boolean> | null
) =>
  one(
    await jmap(
      owner,
      [
        [
          "Mailbox/set",
          {
            accountId: owner.accountId,
            update: { [mailboxId]: { [`shareWith/${principalId}`]: rights } },
          },
          "0",
        ],
      ],
      [CORE, MAIL, MAIL_SHARE]
    )
  );

describe("Mailbox sharing", () => {
  test("Bulwark shares a folder to read: the sharee's Session, what they see and download; unsubscribe and revoke", async () => {
    const mia = await user("mia", "Mia");
    const noah = await user("noah", "Noah");
    const made = one(
      await jmap(
        mia,
        [
          [
            "Mailbox/set",
            { accountId: mia.accountId, create: { f: { name: "Family" } } },
            "0",
          ],
        ],
        [CORE, MAIL]
      )
    );
    const family = String(
      (made.created as Record<string, { id: string }>).f?.id
    );
    const inboxQuery = one(
      await jmap(
        mia,
        [
          [
            "Mailbox/query",
            { accountId: mia.accountId, filter: { role: "inbox" } },
            "0",
          ],
        ],
        [CORE, MAIL]
      )
    );
    const [inbox = ""] = inboxQuery.ids as string[];
    const seen = await deliverStored(mia, family, 1);
    const hidden = await deliverStored(mia, inbox, 2);

    // Bulwark's share dialog, on `mail:share` in Mia's own Account.
    const own = await session(mia);
    expect(own.accounts[mia.accountId]?.accountCapabilities).toHaveProperty([
      MAIL_SHARE,
    ]);
    const set = await shareFolder(mia, family, noah.accountId, MAILBOX_READ);
    expect(Object.keys(set.updated as object)).toEqual([family]);
    await runJobs(mia);

    // Noah's Session lists Mia's Account with Mail alone: no mail:share, no new top-level folders.
    const theirs = await session(noah);
    // Shared only to read, the Account is read-only for him, as for a reader.
    expect(
      (theirs.accounts[mia.accountId] as { isReadOnly?: boolean } | undefined)
        ?.isReadOnly
    ).toBe(true);
    const capabilities =
      theirs.accounts[mia.accountId]?.accountCapabilities ?? {};
    expect(capabilities).toHaveProperty([MAIL]);
    expect(capabilities).not.toHaveProperty([MAIL_SHARE]);
    expect(capabilities[MAIL]).toMatchObject({
      mayCreateTopLevelMailbox: false,
    });
    const [mailboxes, query, got] = await jmap(
      noah,
      [
        ["Mailbox/get", { accountId: mia.accountId, ids: null }, "0"],
        ["Email/query", { accountId: mia.accountId }, "1"],
        [
          "Email/get",
          {
            accountId: mia.accountId,
            ids: [seen.emailId, hidden.emailId],
            properties: ["mailboxIds"],
          },
          "2",
        ],
      ],
      [CORE, MAIL]
    );
    const listed = (mailboxes?.[1].list ?? []) as {
      id: string;
      myRights: unknown;
    }[];
    expect(listed.map((m) => [m.id, m.myRights])).toEqual([
      [family, MAILBOX_READ],
    ]);
    expect(query?.[1].ids).toEqual([seen.emailId]);
    expect(got?.[1].notFound).toEqual([hidden.emailId]);

    // He downloads what he sees, and nothing else; he uploads nothing into Mia's Account.
    const download = (hash: string) => {
      forgetCredentials(bindings);
      return fetchWorker(
        `/jmap/download/${mia.accountId}/b${hash}/note.eml?type=message/rfc822`,
        { headers: { authorization: noah.auth } }
      );
    };
    const found = await download(seen.hash);
    expect(found.status).toBe(200);
    expect(await found.text()).toContain("hello 1");
    const missing = await download(hidden.hash);
    expect(missing.status).toBe(404);
    forgetCredentials(bindings);
    const upload = await fetchWorker(`/jmap/upload/${mia.accountId}`, {
      body: "x",
      headers: { authorization: noah.auth, "content-type": "text/plain" },
      method: "POST",
    });
    expect(upload.status).toBe(403);

    // Unsubscribing from the one shared folder takes the Account out of his Session.
    one(
      await jmap(
        noah,
        [
          [
            "Mailbox/set",
            {
              accountId: mia.accountId,
              update: { [family]: { isSubscribed: false } },
            },
            "0",
          ],
        ],
        [CORE, MAIL]
      )
    );
    await runJobs(mia);
    await drainDirectory();
    expect(await accountsOf(noah)).not.toHaveProperty([mia.accountId]);

    // A revocation applies at once.
    await shareFolder(mia, family, noah.accountId, null);
    const revoked = await download(seen.hash);
    expect(revoked.status).toBe(404);
  });

  test("a folder shared with maySetKeywords: the Session is writable, the sharee flags, the owner sees it", async () => {
    const vera = await user("vera", "Vera");
    const leo = await user("leo", "Leo");
    const made = one(
      await jmap(
        vera,
        [
          [
            "Mailbox/set",
            { accountId: vera.accountId, create: { f: { name: "Team" } } },
            "0",
          ],
        ],
        [CORE, MAIL]
      )
    );
    const team = String((made.created as Record<string, { id: string }>).f?.id);
    const { emailId } = await deliverStored(vera, team, 1);
    const keywords = { ...MAILBOX_READ, maySetKeywords: true };
    await shareFolder(vera, team, leo.accountId, keywords);
    await runJobs(vera);
    const theirs = await session(leo);
    expect(
      (theirs.accounts[vera.accountId] as { isReadOnly?: boolean } | undefined)
        ?.isReadOnly
    ).toBe(false);
    const [state] = await jmap(
      vera,
      [["Email/get", { accountId: vera.accountId, ids: [] }, "0"]],
      [CORE, MAIL]
    );
    const flagged = one(
      await jmap(
        leo,
        [
          [
            "Email/set",
            {
              accountId: vera.accountId,
              update: { [emailId]: { "keywords/$flagged": true } },
            },
            "0",
          ],
        ],
        [CORE, MAIL]
      )
    );
    expect(flagged.updated).toEqual({ [emailId]: null });
    const [changed] = await jmap(
      vera,
      [
        [
          "Email/changes",
          { accountId: vera.accountId, sinceState: state?.[1].state },
          "0",
        ],
      ],
      [CORE, MAIL]
    );
    expect(changed?.[1].updated).toEqual([emailId]);
    // Back to reading alone, the Account is read only for him again.
    await shareFolder(vera, team, leo.accountId, MAILBOX_READ);
    await runJobs(vera);
    const after = await session(leo);
    expect(
      (after.accounts[vera.accountId] as { isReadOnly?: boolean } | undefined)
        ?.isReadOnly
    ).toBe(true);
  });

  test("a child the sharee makes is theirs in the same Request's later calls", async () => {
    const ada = await user("ada", "Ada");
    const ben = await user("ben", "Ben");
    const made = one(
      await jmap(
        ada,
        [
          [
            "Mailbox/set",
            { accountId: ada.accountId, create: { f: { name: "Projects" } } },
            "0",
          ],
        ],
        [CORE, MAIL]
      )
    );
    const projects = String(
      (made.created as Record<string, { id: string }>).f?.id
    );
    const { emailId } = await deliverStored(ada, projects, 1);
    await shareFolder(ada, projects, ben.accountId, {
      ...MAILBOX_READ,
      mayAddItems: true,
      mayCreateChild: true,
      mayRemoveItems: true,
    });
    await runJobs(ada);
    const [created, got, moved] = await jmap(
      ben,
      [
        [
          "Mailbox/set",
          {
            accountId: ada.accountId,
            create: { c1: { name: "Q4", parentId: projects } },
          },
          "0",
        ],
        ["Mailbox/get", { accountId: ada.accountId, ids: ["#c1"] }, "1"],
        [
          "Email/set",
          {
            accountId: ada.accountId,
            update: {
              [emailId]: {
                [`mailboxIds/${projects}`]: null,
                "mailboxIds/#c1": true,
              },
            },
          },
          "2",
        ],
      ],
      [CORE, MAIL]
    );
    const child = (
      created?.[1].created as Record<string, { id: string }> | undefined
    )?.c1?.id;
    expect(got?.[1].notFound).toEqual([]);
    expect(
      (got?.[1].list as { id: string }[] | undefined)?.map((m) => m.id)
    ).toEqual([child]);
    expect(moved?.[1].updated).toEqual({ [emailId]: null });
  });
});

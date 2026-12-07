import { DirectoryStore, newAppPassword } from "@cubby/directory";
import type { MethodNeeds } from "@cubby/jmap";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
/// <reference types="@cloudflare/vitest-plugin/types" />
// Restricted app passwords (ADR 0065) through the real Worker, Directory, Account and Push hub
// objects. JMAP mail enforces their Permissions, over HTTP and WebSocket, with upload and download;
// Contacts' and Calendars' JMAP writes, IMAP and SMTP submission still write nothing for them, as
// for a read-only password (ADR 0056), and the admin API refuses them. The Session names them.
import {
  createExecutionContext,
  env,
  evictDurableObject,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vitest";

import { record } from "../../../store/test/fixtures";
import type { Account } from "../../src/account/account-do";
import type { Directory } from "../../src/directory/directory-do";
import type { Env } from "../../src/env";
import { forgetCredentials } from "../../src/http/auth";
import { METHOD_NEEDS } from "../../src/http/jmap";
import worker from "../../src/index";
import { preamble } from "../../src/mail-session/preamble";
import { ImapClient } from "../support/imap-client";
import { plain, SmtpClient } from "../support/smtp-client";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "allow-marker";
bindings.IMAP_PREAMBLE_SECRET = "allow-preamble";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const MAIL_SHARE = "urn:ietf:params:jmap:mail:share";
const EXT = "urn:cubby:ext";

const ORGANISE = ["mail:organise", "mail:send", "read"];

type Invocation = [string, Record<string, unknown>, string];

interface Login {
  accountId: string;
  userId: string;
  address: string;
  secret: string;
}

const PLACED = { at: 1, colo: "MRS", continent: "EU", via: "jmap" } as const;

const lacks = (permission: string) => ({
  description: `this app password lacks ${permission}`,
  type: "forbidden",
});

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

/** A User on example.com with an unrestricted app password, their Account placed. */
const user = (local: string): Promise<Login> =>
  inDirectory(async (store) => {
    const address = `${local}@example.com`;
    const created = store.createUser({ address, displayName: local }).unwrap();
    store.recordPlacement(created.account.id, PLACED).unwrap();
    const password = await newAppPassword();
    store.createAppPassword(created.user.id, "all", password.hash).unwrap();
    return {
      accountId: created.account.id,
      address,
      secret: password.secret,
      userId: created.user.id,
    };
  });

/** Another app password of the User, restricted to `allow` and, when given, `accountIds`. */
const restricted = (
  login: Login,
  allow: string[],
  accountIds: string[] | null = null
): Promise<Login> =>
  inDirectory(async (store) => {
    const password = await newAppPassword();
    store
      .createAppPassword(login.userId, "agent", password.hash, {
        accountIds,
        allow,
        readOnly: false,
      })
      .unwrap();
    return { ...login, secret: password.secret };
  });

const accountStub = (accountId: string) =>
  bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(accountId)
  ) as DurableObjectStub<Account>;

const inAccount = <T>(accountId: string, run: (store: AccountStore) => T) =>
  runInDurableObject(accountStub(accountId), (_instance: Account, state) =>
    run(new AccountStore(durableObjectDb(state.storage)))
  );

const fetchWorker = async (path: string, init: RequestInit = {}) => {
  forgetCredentials(bindings);
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://mail.example.com${path}`, init),
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  return response;
};

const bearer = (login: Login) => ({ authorization: `Bearer ${login.secret}` });

const jmap = async (
  login: Login,
  methodCalls: Invocation[],
  using = [CORE, MAIL, SUBMISSION]
): Promise<Invocation[]> => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using }),
    headers: { ...bearer(login), "content-type": "application/json" },
    method: "POST",
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { methodResponses: Invocation[] })
    .methodResponses;
};

interface SessionAccount {
  isReadOnly: boolean;
  accountCapabilities: Record<string, Record<string, unknown>>;
}

const session = async (login: Login) => {
  const response = await fetchWorker("/.well-known/jmap", {
    headers: bearer(login),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    accounts: Record<string, SessionAccount>;
    capabilities: Record<string, unknown>;
  };
};

/** Every capability the Session advertises, for a Request that names any method. */
const everyCapability = async (): Promise<string[]> => {
  const { capabilities } = await session(alice);
  return Object.keys(capabilities);
};

/** The login's myRights on a Mailbox. */
const myRights = async (login: Login, accountId: string, mailboxId: string) => {
  const [got] = await jmap(login, [
    [
      "Mailbox/get",
      { accountId, ids: [mailboxId], properties: ["myRights"] },
      "0",
    ],
  ]);
  const [mailbox] = (got?.[1].list ?? []) as {
    myRights: Record<string, boolean>;
  }[];
  return mailbox?.myRights;
};

/** A /set response's arguments, or the method error. */
const setOf = async (login: Login, call: Invocation, using?: string[]) => {
  const [answer] = await jmap(login, [call], using);
  return answer?.[0] === "error" ? { error: answer[1] } : (answer?.[1] ?? {});
};

/** A message delivered straight into a Mailbox of the Account (its Inbox by default). */
const deliver = async (accountId: string, n: number, role = "inbox") => {
  const mailbox = await inAccount(accountId, (store) =>
    store.mailboxIdByRole(role as "inbox")
  );
  const hash = `allow${n}${accountId.slice(0, 6)}`.toLowerCase();
  const raw = `Subject: Note ${n}\r\nMessage-ID: <a${n}@example.org>\r\n\r\nhello ${n}\r\n`;
  await bindings.MAIL.put(`acct/${accountId}/${hash}`, raw);
  return inAccount(
    accountId,
    (store) =>
      store
        .deliver(
          {
            ...record(),
            blobHash: hash,
            messageId: [`a${n}@example.org`],
            size: raw.length,
            subject: `Note ${n}`,
          },
          { keywords: [], mailboxIds: [mailbox] }
        )
        .unwrap().emailId
  );
};

const keywordsOf = (accountId: string, emailId: string) =>
  inAccount(accountId, (store) => store.getEmail(emailId)?.keywords ?? null);

/** Whether a method's needs ask for more than `read`: whether it may write. */
const writes = (needs: MethodNeeds): boolean =>
  [
    ...needs.all,
    ...(needs.any ?? []),
    ...(needs.create ?? []),
    ...(needs.update ?? []),
    ...(needs.destroy ?? []),
    ...Object.values(needs.when ?? {}).flat(),
  ].some((permission) => permission !== "read");

const binding = {
  certExpiresAt: null,
  remoteAddress: null,
  secure: true,
  source: "binding",
} as const;

const tagged = (lines: string[]) => lines.at(-1) ?? "";

let alice: Login;
let bob: Login;
let team = "";
let organiser: Login;
let reading: Login;
let composer: Login;

/** A call to Alice's Personal Account with no other argument. */
const onOwnAccount = (name: string, i: number): Invocation => [
  name,
  { accountId: alice.accountId },
  String(i),
];

beforeAll(async () => {
  await inDirectory((store) => {
    const { id } = store.addDomain("example.com", "zone-example").unwrap();
    for (const status of ["routing", "routed"] as const) {
      store.recordDomainStep(id, { name: status, status }).unwrap();
    }
    store.setSetting("imap.enabled", true, null);
    store.setSetting("smtp.enabled", true, null);
  });
  alice = await user("alice");
  bob = await user("bob");
  team = await inDirectory((store) => {
    const { id } = store.createSharedAccount({ name: "team" }).unwrap();
    store.recordPlacement(id, PLACED).unwrap();
    store.grant(alice.userId, id, "reader").unwrap();
    return id;
  });
  organiser = await restricted(alice, ORGANISE);
  reading = await restricted(alice, ["read"]);
  composer = await restricted(alice, ["mail:compose", "read"]);
});

describe("a restricted app password over JMAP", () => {
  test("the Session says what it may write and names its Permissions", async () => {
    const { accounts } = await session(organiser);
    const own = accounts[alice.accountId];
    expect(own?.isReadOnly).toBe(false);
    expect(own?.accountCapabilities[EXT]?.appPassword).toEqual({
      allow: ORGANISE,
    });
    // Without manage: no Sieve, no mail sharing, no Mailbox made; no Address book or Calendar yet.
    expect(own?.accountCapabilities).not.toHaveProperty([
      "urn:ietf:params:jmap:sieve",
    ]);
    expect(own?.accountCapabilities).not.toHaveProperty([MAIL_SHARE]);
    expect(own?.accountCapabilities[MAIL]?.mayCreateTopLevelMailbox).toBe(
      false
    );
    expect(
      own?.accountCapabilities["urn:ietf:params:jmap:contacts"]
        ?.mayCreateAddressBook
    ).toBe(false);
    // A reader Grant stays read only whatever the password holds.
    expect(accounts[team]?.isReadOnly).toBe(true);
    const readOnly = await session(reading);
    expect(readOnly.accounts[alice.accountId]?.isReadOnly).toBe(true);
    const open = await session(alice);
    const unrestricted = open.accounts[alice.accountId];
    expect(unrestricted?.isReadOnly).toBe(false);
    expect(unrestricted?.accountCapabilities[EXT]).not.toHaveProperty(
      "appPassword"
    );

    const inbox = await inAccount(alice.accountId, (store) =>
      store.mailboxIdByRole("inbox")
    );
    expect(await myRights(organiser, alice.accountId, inbox)).toEqual({
      mayAddItems: true,
      mayCreateChild: false,
      mayDelete: false,
      mayReadItems: true,
      mayRemoveItems: false,
      mayRename: false,
      maySetKeywords: true,
      maySetSeen: true,
      mayShare: false,
      maySubmit: true,
    });
  });

  test("with read alone, every method that may write answers accountReadOnly", async () => {
    const using = await everyCapability();
    const names = [...METHOD_NEEDS]
      .filter(([, needs]) => writes(needs))
      .map(([name]) => name);
    expect(names).toContain("Email/set");
    for (let at = 0; at < names.length; at += 16) {
      const calls = names.slice(at, at + 16).map(onOwnAccount);
      // oxlint-disable-next-line no-await-in-loop -- one request of at most 16 calls at a time
      const answers = await jmap(reading, calls, using);
      expect(answers.map(([name, args]) => [name, args])).toEqual(
        calls.map(() => ["error", { type: "accountReadOnly" }])
      );
    }
  });

  test("an Email/set partly succeeds: organising runs, composing and destroying are refused each", async () => {
    const flagged = await deliver(alice.accountId, 1);
    const kept = await deliver(alice.accountId, 2);
    const drafts = await inAccount(alice.accountId, (store) =>
      store.mailboxIdByRole("drafts")
    );
    const set = await setOf(organiser, [
      "Email/set",
      {
        accountId: alice.accountId,
        create: {
          d: {
            keywords: { $draft: true },
            mailboxIds: { [drafts]: true },
            subject: "draft",
          },
        },
        destroy: [kept],
        update: { [flagged]: { "keywords/$flagged": true } },
      },
      "0",
    ]);
    expect(set).toMatchObject({
      notCreated: { d: lacks("mail:compose") },
      notDestroyed: { [kept]: lacks("mail:destroy") },
      updated: { [flagged]: null },
    });
    expect(await keywordsOf(alice.accountId, flagged)).toEqual(["$flagged"]);
    expect(await keywordsOf(alice.accountId, kept)).toEqual([]);
  });

  test("organising moves an Email to Trash, and cannot destroy it there", async () => {
    const id = await deliver(alice.accountId, 3);
    const trash = await inAccount(alice.accountId, (store) =>
      store.mailboxIdByRole("trash")
    );
    const moved = await setOf(organiser, [
      "Email/set",
      {
        accountId: alice.accountId,
        update: { [id]: { mailboxIds: { [trash]: true } } },
      },
      "0",
    ]);
    expect(moved).toHaveProperty(["updated", id]);
    const destroyed = await setOf(organiser, [
      "Email/set",
      { accountId: alice.accountId, destroy: [id] },
      "0",
    ]);
    expect(destroyed).toMatchObject({
      notDestroyed: { [id]: lacks("mail:destroy") },
    });
    expect(
      await inAccount(
        alice.accountId,
        (store) => store.getEmail(id)?.mailboxIds
      )
    ).toEqual([trash]);
  });

  test("a call outside its Permissions is forbidden and names what it lacks", async () => {
    const using = await everyCapability();
    const { accountId } = alice;
    const answers = await jmap(
      organiser,
      [
        ["Identity/set", { accountId, create: { i: {} } }, "0"],
        ["Mailbox/set", { accountId, create: { m: { name: "Agent" } } }, "1"],
        ["Blob/upload", { accountId, create: {} }, "2"],
        ["SieveScript/set", { accountId, create: {} }, "3"],
        ["Principal/set", { accountId, update: {} }, "4"],
        ["Email/import", { accountId, emails: {} }, "5"],
      ],
      using
    );
    expect(answers).toEqual([
      ["error", lacks("manage"), "0"],
      [
        "Mailbox/set",
        expect.objectContaining({ notCreated: { m: lacks("manage") } }),
        "1",
      ],
      [
        "error",
        lacks("one of mail:compose, contacts:write, calendars:write"),
        "2",
      ],
      ["error", lacks("manage"), "3"],
      ["error", lacks("manage"), "4"],
      ["error", lacks("mail:compose"), "5"],
    ]);
    expect(
      await setOf(
        composer,
        ["MDN/send", { accountId, identityId: "i", send: {} }, "0"],
        [CORE, MAIL, "urn:ietf:params:jmap:mdn"]
      )
    ).toEqual({ error: lacks("mail:send") });
  });

  test("an EmailSubmission whose onSuccess edit it may not make is refused, and nothing is sent", async () => {
    const sender = await restricted(alice, ["mail:send", "read"]);
    const emailId = await deliver(alice.accountId, 4, "drafts");
    const set = await setOf(sender, [
      "EmailSubmission/set",
      {
        accountId: alice.accountId,
        create: { s: { emailId, identityId: "i" } },
        onSuccessUpdateEmail: { "#s": { "keywords/$draft": null } },
      },
      "0",
    ]);
    expect(set).toMatchObject({
      created: null,
      notCreated: { s: lacks("mail:organise") },
    });
    const [query] = await jmap(sender, [
      ["EmailSubmission/query", { accountId: alice.accountId }, "0"],
    ]);
    expect(query?.[1].ids).toEqual([]);
  });

  test("composing makes a draft and uploads, but does not organise", async () => {
    const drafts = await inAccount(alice.accountId, (store) =>
      store.mailboxIdByRole("drafts")
    );
    const created = await setOf(composer, [
      "Email/set",
      {
        accountId: alice.accountId,
        create: {
          d: {
            keywords: { $draft: true },
            mailboxIds: { [drafts]: true },
            subject: "draft",
          },
        },
      },
      "0",
    ]);
    const { id = "" } =
      (created as { created?: Record<string, { id: string }> }).created?.d ??
      {};
    expect(id).not.toBe("");
    const update = await setOf(composer, [
      "Email/set",
      {
        accountId: alice.accountId,
        update: { [id]: { "keywords/$flagged": true } },
      },
      "0",
    ]);
    expect(update).toMatchObject({
      notUpdated: { [id]: lacks("mail:organise") },
    });
    const upload = (login: Login) =>
      fetchWorker(`/jmap/upload/${alice.accountId}`, {
        body: "bytes",
        headers: {
          ...bearer(login),
          "content-length": "5",
          "content-type": "text/plain",
        },
        method: "POST",
      });
    const uploaded = await upload(composer);
    expect(uploaded.status).toBe(200);
    const refused = await upload(organiser);
    expect(refused.status).toBe(403);
  });

  test("Contacts' and Calendars' writes stay refused whatever it holds", async () => {
    const everything = await restricted(alice, [
      "calendars:write",
      "contacts:write",
      "mail:compose",
      "mail:destroy",
      "mail:organise",
      "mail:send",
      "manage",
      "read",
    ]);
    const using = await everyCapability();
    const methods = [
      "AddressBook/set",
      "ContactCard/set",
      "Calendar/set",
      "CalendarEvent/set",
    ];
    const answers = await jmap(
      everything,
      methods.map((name, i) => [
        name,
        { accountId: alice.accountId, create: {} },
        String(i),
      ]),
      using
    );
    expect(answers).toEqual(
      methods.map((name, i) => [
        "error",
        {
          description: `${name} is not open to a restricted app password yet`,
          type: "forbidden",
        },
        String(i),
      ])
    );
  });

  test("never holds more than its User: a reader Grant destroys nothing, a share writes only with organising, and an Account outside its list is not found", async () => {
    const teamEmail = await deliver(team, 5);
    const destroyer = await restricted(alice, ["mail:destroy", "read"]);
    expect(
      await setOf(destroyer, [
        "Email/set",
        { accountId: team, destroy: [teamEmail] },
        "0",
      ])
    ).toEqual({
      error: {
        description: "the reader Role cannot make changes",
        type: "accountReadOnly",
      },
    });
    expect(
      await inAccount(team, (store) => store.getEmail(teamEmail))
    ).not.toBeNull();

    // Bob shares his Inbox with Alice to set keywords.
    const inbox = await inAccount(bob.accountId, (store) =>
      store.mailboxIdByRole("inbox")
    );
    const bobEmail = await deliver(bob.accountId, 6);
    const keywords = {
      mayAddItems: false,
      mayCreateChild: false,
      mayDelete: false,
      mayReadItems: true,
      mayRemoveItems: false,
      mayRename: false,
      maySetKeywords: true,
      maySetSeen: true,
      mayShare: false,
      maySubmit: false,
    };
    const shared = await setOf(
      bob,
      [
        "Mailbox/set",
        {
          accountId: bob.accountId,
          update: { [inbox]: { [`shareWith/${alice.accountId}`]: keywords } },
        },
        "0",
      ],
      [CORE, MAIL, MAIL_SHARE]
    );
    expect(shared).toHaveProperty(["updated", inbox]);
    await runInDurableObject(accountStub(bob.accountId), (instance: Account) =>
      instance.alarm?.()
    );
    const sender = await restricted(alice, ["mail:send", "read"]);
    const rights = (login: Login) => myRights(login, bob.accountId, inbox);
    expect(await rights(sender)).toMatchObject({
      maySetKeywords: false,
      maySetSeen: false,
    });
    expect(await rights(organiser)).toMatchObject({
      maySetKeywords: true,
      maySetSeen: true,
    });
    const flag = (login: Login) =>
      setOf(login, [
        "Email/set",
        {
          accountId: bob.accountId,
          update: { [bobEmail]: { "keywords/$flagged": true } },
        },
        "0",
      ]);
    expect(await flag(sender)).toMatchObject({
      notUpdated: { [bobEmail]: lacks("mail:organise") },
    });
    expect(await keywordsOf(bob.accountId, bobEmail)).toEqual([]);
    expect(await flag(organiser)).toHaveProperty(["updated", bobEmail]);
    expect(await keywordsOf(bob.accountId, bobEmail)).toEqual(["$flagged"]);

    const ownOnly = await restricted(alice, ORGANISE, [alice.accountId]);
    expect(
      await setOf(ownOnly, ["Email/get", { accountId: team, ids: [] }, "0"])
    ).toEqual({ error: { type: "accountNotFound" } });
  });

  test("is held to its Permissions over a WebSocket, forwarded and after the hub hibernates", async () => {
    const id = await deliver(alice.accountId, 7);
    const execution = createExecutionContext();
    const connect = async () => {
      forgetCredentials(bindings);
      const response = await worker.fetch(
        new Request("https://mail.example.com/jmap/ws", {
          headers: {
            ...bearer(organiser),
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
      return socket;
    };
    const answer = (socket: WebSocket, call: Invocation) => {
      // oxlint-disable-next-line promise/avoid-new -- a WebSocket frame arrives as an event
      const answered = new Promise<Invocation[]>((resolve) => {
        socket.addEventListener(
          "message",
          (event) => {
            resolve(
              (
                JSON.parse(event.data as string) as {
                  methodResponses: Invocation[];
                }
              ).methodResponses
            );
          },
          { once: true }
        );
      });
      socket.send(
        JSON.stringify({
          "@type": "Request",
          methodCalls: [call],
          using: [CORE, MAIL],
        })
      );
      return answered;
    };
    const flag: Invocation = [
      "Email/set",
      {
        accountId: alice.accountId,
        update: { [id]: { "keywords/$flagged": true } },
      },
      "0",
    ];
    const destroy: Invocation = [
      "Email/set",
      { accountId: alice.accountId, destroy: [id] },
      "0",
    ];
    // The first call reads the caller from the Directory; a second connection's calls then run as
    // the caller HTTP forwarded with it, its scope parsed by the hub. A hub that dropped `allow`
    // would run them as the owner's, and the destroy would succeed.
    const first = await connect();
    const [flagged] = await answer(first, flag);
    expect(flagged?.[1]).toHaveProperty(["updated", id]);
    const second = await connect();
    const [refused] = await answer(second, destroy);
    expect(refused?.[1]).toMatchObject({
      notDestroyed: { [id]: lacks("mail:destroy") },
    });
    await evictDurableObject(
      bindings.PUSH_HUB.get(bindings.PUSH_HUB.idFromName(alice.userId))
    );
    const [again] = await answer(second, destroy);
    expect(again?.[1]).toMatchObject({
      notDestroyed: { [id]: lacks("mail:destroy") },
    });
    first.close(1000, "done");
    second.close(1000, "done");
    await waitOnExecutionContext(execution);
    expect(await keywordsOf(alice.accountId, id)).toEqual(["$flagged"]);
  });

  test("downloads a blob, and cannot use the admin API", async () => {
    const id = await deliver(alice.accountId, 8);
    const [got] = await jmap(organiser, [
      [
        "Email/get",
        { accountId: alice.accountId, ids: [id], properties: ["blobId"] },
        "0",
      ],
    ]);
    const [{ blobId = "" } = {}] = (got?.[1]?.list ?? []) as {
      blobId?: string;
    }[];
    const download = await fetchWorker(
      `/jmap/download/${alice.accountId}/${blobId}/m.eml`,
      { headers: bearer(organiser) }
    );
    expect(download.status).toBe(200);
    const admin = await fetchWorker("/admin/users", {
      headers: bearer(organiser),
    });
    expect(admin.status).toBe(403);
  });
});

describe("a restricted app password on the routes not open to it yet", () => {
  test("over IMAP selects as EXAMINE does and writes nothing", async () => {
    const socket = SELF.connect("imap:993");
    const client = new ImapClient(socket.readable, socket.writable);
    client.write(preamble(bindings.IMAP_PREAMBLE_SECRET ?? "", binding));
    await client.line();
    forgetCredentials(bindings);
    expect(
      tagged(
        await client.run("l", `LOGIN ${alice.address} "${organiser.secret}"`)
      )
    ).toMatch(/^l OK /u);
    expect(tagged(await client.run("s", "SELECT INBOX"))).toBe(
      "s OK [READ-ONLY] SELECT completed"
    );
    for (const [tag, command] of [
      ["f", "STORE 1 +FLAGS (\\Seen)"],
      ["m", "MOVE 1 Trash"],
      ["a", "APPEND INBOX {5+}\r\nhello"],
      ["c", "CREATE Agent"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one command after another, as a client sends them
      expect(tagged(await client.run(tag, command))).toBe(
        `${tag} NO [NOPERM] Permission denied`
      );
    }
    await client.run("o", "LOGOUT");
  });

  test("over SMTP submission authenticates but sends as no Account", async () => {
    const socket = SELF.connect("submission:465");
    const client = new SmtpClient(socket.readable, socket.writable);
    client.write(preamble(bindings.IMAP_PREAMBLE_SECRET ?? "", binding));
    await client.reply();
    await client.send("EHLO client.example");
    forgetCredentials(bindings);
    expect(
      await client.send(`AUTH PLAIN ${plain(alice.address, organiser.secret)}`)
    ).toBe("235 2.7.0 Authentication successful");
    expect(await client.send(`MAIL FROM:<${alice.address}>`)).toBe(
      "550 5.7.1 Not authorised to send as this address"
    );
  });
});

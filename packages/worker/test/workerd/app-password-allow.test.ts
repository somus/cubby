import { DirectoryStore, newAppPassword } from "@cubby/directory";
import type { MethodNeeds } from "@cubby/jmap";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
/// <reference types="@cloudflare/vitest-plugin/types" />
// Restricted app passwords (ADR 0065) through the real Worker, Directory, Account and Push hub
// objects. JMAP, over HTTP and WebSocket with upload and download, IMAP, SMTP submission, CardDAV
// and CalDAV enforce their Permissions, and the admin API refuses them. The Session names them.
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
const CONTACTS = "urn:ietf:params:jmap:contacts";
const CALENDARS = "urn:ietf:params:jmap:calendars";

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

/** How many `send` jobs the Account has queued. */
const sendJobs = (accountId: string) =>
  runInDurableObject(
    accountStub(accountId),
    (_instance: Account, state) =>
      state.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM jobs WHERE kind = 'send'"
        )
        .one().n
  );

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
    // Without manage: no Sieve, no mail sharing, no Mailbox made; no Address book or Calendar
    // without their Permissions.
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

/** The id of the first collection `get` lists in the Account: its default book or Calendar. */
const firstOf = async (login: Login, accountId: string, get: string) => {
  const [got] = await jmap(
    login,
    [[get, { accountId }, "0"]],
    [CORE, CONTACTS, CALENDARS]
  );
  return String((got?.[1].list as { id: string }[] | undefined)?.[0]?.id);
};

/** A ContactCard/set and a CalendarEvent/set creating one each in Alice's defaults. */
const writeBoth = async (login: Login, book: string, calendar: string) =>
  await jmap(
    login,
    [
      [
        "ContactCard/set",
        {
          accountId: alice.accountId,
          create: {
            c: { addressBookIds: { [book]: true }, name: { full: "Agent" } },
          },
        },
        "0",
      ],
      [
        "CalendarEvent/set",
        {
          accountId: alice.accountId,
          create: {
            e: {
              calendarIds: { [calendar]: true },
              duration: "PT1H",
              start: "2026-12-10T10:00:00",
              timeZone: "Europe/Berlin",
              title: "Planning",
            },
          },
        },
        "1",
      ],
    ],
    [CORE, CONTACTS, CALENDARS]
  );

/** A CardDAV or CalDAV request with Basic, as a client sends it. */
const dav = async (
  login: Login,
  method: string,
  path: string,
  init: { body?: string; headers?: Record<string, string> } = {}
) =>
  await fetchWorker(path, {
    method,
    ...(init.body === undefined ? {} : { body: init.body }),
    headers: {
      authorization: `Basic ${btoa(`${login.address}:${login.secret}`)}`,
      ...init.headers,
    },
  });

/** The status a CardDAV or CalDAV request answers. */
const davStatus = async (...args: Parameters<typeof dav>) => {
  const response = await dav(...args);
  return response.status;
};

const PRIVILEGES = `<?xml version="1.0" encoding="UTF-8"?>\n<A:propfind xmlns:A="DAV:"><A:prop><A:current-user-privilege-set/></A:prop></A:propfind>`;

/** The privileges a PROPFIND of `path` lists for the login. */
const privilegesAt = async (login: Login, path: string) => {
  const response = await dav(login, "PROPFIND", path, {
    body: PRIVILEGES,
    headers: { "content-type": "text/xml", depth: "0" },
  });
  return await response.text();
};

const vcard = (uid: string) =>
  `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:${uid}\r\nN:${uid};;;;\r\nUID:${uid}\r\nEND:VCARD\r\n`;

/** An event `organizer` organizes with bob@example.net invited, as a CalDAV client PUTs it. */
const invitation = (uid: string, organizer: string) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//EN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    "DTSTAMP:20261202T090000Z",
    "DTSTART:20261210T100000Z",
    "DTEND:20261210T110000Z",
    "SUMMARY:Planning",
    `ORGANIZER:mailto:${organizer}`,
    `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${organizer}`,
    "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.net",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

describe("a restricted app password on Contacts and Calendars", () => {
  let contactsOnly: Login;
  let calendarsOnly: Login;
  let book = "";
  let calendar = "";

  beforeAll(async () => {
    contactsOnly = await restricted(alice, ["contacts:write", "read"]);
    calendarsOnly = await restricted(alice, ["calendars:write", "read"]);
    book = await firstOf(alice, alice.accountId, "AddressBook/get");
    calendar = await firstOf(alice, alice.accountId, "Calendar/get");
  });

  test("the Session lets it make only the collections its Permissions write", async () => {
    const contactsSession = await session(contactsOnly);
    const contacts = contactsSession.accounts[alice.accountId];
    expect(contacts?.isReadOnly).toBe(false);
    expect(contacts?.accountCapabilities[CONTACTS]?.mayCreateAddressBook).toBe(
      true
    );
    expect(contacts?.accountCapabilities[CALENDARS]?.mayCreateCalendar).toBe(
      false
    );
    const calendarsSession = await session(calendarsOnly);
    const calendars = calendarsSession.accounts[alice.accountId];
    expect(calendars?.accountCapabilities[CONTACTS]?.mayCreateAddressBook).toBe(
      false
    );
    expect(calendars?.accountCapabilities[CALENDARS]?.mayCreateCalendar).toBe(
      true
    );
  });

  test("over JMAP, contacts:write writes cards and no events, calendars:write the reverse, and organising mail neither", async () => {
    const [card, refusedEvent] = await writeBoth(contactsOnly, book, calendar);
    expect(card?.[1]).toHaveProperty(["created", "c"]);
    expect(refusedEvent?.[1]).toEqual(lacks("calendars:write"));
    const [refusedCard, event] = await writeBoth(calendarsOnly, book, calendar);
    expect(refusedCard?.[1]).toEqual(lacks("contacts:write"));
    expect(event?.[1]).toHaveProperty(["created", "e"]);
    const neither = await writeBoth(organiser, book, calendar);
    expect(neither.map(([, args]) => args)).toEqual([
      lacks("contacts:write"),
      lacks("calendars:write"),
    ]);

    // myRights follow the ceiling: no write without the Permission, no sharing without manage.
    const [books] = await jmap(
      calendarsOnly,
      [["AddressBook/get", { accountId: alice.accountId, ids: [book] }, "0"]],
      [CORE, CONTACTS]
    );
    expect(books?.[1].list).toMatchObject([
      {
        myRights: {
          mayDelete: false,
          mayRead: true,
          mayShare: false,
          mayWrite: false,
        },
      },
    ]);
    const [calendars] = await jmap(
      calendarsOnly,
      [["Calendar/get", { accountId: alice.accountId, ids: [calendar] }, "0"]],
      [CORE, CALENDARS]
    );
    expect(calendars?.[1].list).toMatchObject([
      { myRights: { mayShare: false, mayWriteAll: true } },
    ]);
  });

  test("a shareWith change needs manage, and scheduling messages mail:send", async () => {
    const share = (login: Login) =>
      setOf(
        login,
        [
          "AddressBook/set",
          {
            accountId: alice.accountId,
            update: {
              [book]: {
                [`shareWith/${bob.accountId}`]: {
                  mayDelete: false,
                  mayRead: true,
                  mayShare: false,
                  mayWrite: false,
                },
              },
            },
          },
          "0",
        ],
        [CORE, CONTACTS]
      );
    expect(await share(contactsOnly)).toMatchObject({
      notUpdated: { [book]: lacks("manage") },
    });
    const manager = await restricted(alice, [
      "contacts:write",
      "manage",
      "read",
    ]);
    expect(await share(manager)).toHaveProperty(["updated", book]);

    const before = await sendJobs(alice.accountId);
    expect(
      await setOf(
        calendarsOnly,
        [
          "CalendarEvent/set",
          {
            accountId: alice.accountId,
            create: {
              e: {
                calendarIds: { [calendar]: true },
                participants: {
                  bob: { calendarAddress: "mailto:bob@example.net" },
                },
                start: "2026-12-11T10:00:00",
                title: "Scheduled",
              },
            },
            sendSchedulingMessages: true,
          },
          "0",
        ],
        [CORE, CALENDARS]
      )
    ).toEqual({ error: lacks("mail:send") });
    expect(await sendJobs(alice.accountId)).toBe(before);
  });

  test("over CardDAV and CalDAV, each writes only its own resources, as its privileges say", async () => {
    const books = `/dav/${alice.accountId}/addressbooks/${book}/`;
    const calendars = `/dav/${alice.accountId}/calendars/${calendar}/`;
    const outbox = `/dav/${alice.accountId}/calendars/outbox/`;
    const putCard = (login: Login, uid: string) =>
      davStatus(login, "PUT", `${books}${uid}.vcf`, {
        body: vcard(uid),
        headers: { "content-type": "text/vcard" },
      });
    const event = (uid: string) => ({
      body: invitation(uid, alice.address),
      headers: { "content-type": "text/calendar" },
    });
    const putEvent = (login: Login, uid: string) =>
      davStatus(login, "PUT", `${calendars}${uid}.ics`, event(uid));

    expect(await privilegesAt(contactsOnly, books)).toContain(
      "<D:write-content/>"
    );
    expect(await privilegesAt(contactsOnly, calendars)).not.toContain(
      "<D:write"
    );
    expect(await putCard(contactsOnly, "dav-card")).toBe(201);
    const refusedEvent = await dav(
      contactsOnly,
      "PUT",
      `${calendars}dav-refused.ics`,
      event("dav-refused")
    );
    expect(refusedEvent.status).toBe(403);
    expect(await refusedEvent.text()).toContain("<D:need-privileges>");

    expect(await privilegesAt(calendarsOnly, calendars)).toContain(
      "<D:write-content/>"
    );
    expect(await privilegesAt(calendarsOnly, books)).not.toContain("<D:write");
    // Without mail:send its Outbox asks for free/busy and sends nothing.
    const outboxPrivileges = await privilegesAt(calendarsOnly, outbox);
    expect(outboxPrivileges).toContain("<C:schedule-send-freebusy/>");
    expect(outboxPrivileges).not.toContain("<C:schedule-send/>");
    expect(await putCard(calendarsOnly, "dav-refused")).toBe(403);
    expect(
      await davStatus(calendarsOnly, "DELETE", `${books}dav-card.vcf`)
    ).toBe(403);
    expect(await putEvent(calendarsOnly, "dav-event")).toBe(201);
    expect(
      await davStatus(calendarsOnly, "DELETE", `${calendars}dav-event.ics`)
    ).toBe(204);
    expect(
      await davStatus(contactsOnly, "DELETE", `${books}dav-card.vcf`)
    ).toBe(204);

    // Organising mail writes neither.
    expect(await putCard(organiser, "dav-refused")).toBe(403);
    expect(await putEvent(organiser, "dav-refused")).toBe(403);
    const sender = await restricted(alice, [
      "calendars:write",
      "mail:send",
      "read",
    ]);
    expect(await privilegesAt(sender, outbox)).toContain("<C:schedule-send/>");
  });

  test("never more than its User: a share keeps its write only with the Permission, and a reader Grant gains nothing", async () => {
    const bobBook = await firstOf(bob, bob.accountId, "AddressBook/get");
    const shared = await setOf(
      bob,
      [
        "AddressBook/set",
        {
          accountId: bob.accountId,
          update: {
            [bobBook]: {
              [`shareWith/${alice.accountId}`]: {
                mayDelete: false,
                mayRead: true,
                mayShare: false,
                mayWrite: true,
              },
            },
          },
        },
        "0",
      ],
      [CORE, CONTACTS]
    );
    expect(shared).toHaveProperty(["updated", bobBook]);
    await runInDurableObject(accountStub(bob.accountId), (instance: Account) =>
      instance.alarm?.()
    );
    const rightsOf = async (login: Login) => {
      const [got] = await jmap(
        login,
        [
          [
            "AddressBook/get",
            { accountId: bob.accountId, ids: [bobBook] },
            "0",
          ],
        ],
        [CORE, CONTACTS]
      );
      const [listed] = (got?.[1].list ?? []) as {
        myRights: Record<string, boolean>;
      }[];
      return listed?.myRights;
    };
    expect(await rightsOf(contactsOnly)).toMatchObject({ mayWrite: true });
    expect(await rightsOf(calendarsOnly)).toMatchObject({ mayWrite: false });
    const card = (login: Login) =>
      setOf(
        login,
        [
          "ContactCard/set",
          {
            accountId: bob.accountId,
            create: {
              c: {
                addressBookIds: { [bobBook]: true },
                name: { full: "Shared" },
              },
            },
          },
          "0",
        ],
        [CORE, CONTACTS]
      );
    expect(await card(contactsOnly)).toHaveProperty(["created", "c"]);
    expect(await card(calendarsOnly)).toEqual({
      error: lacks("contacts:write"),
    });

    // Alice reads the team Account by a reader Grant: every Permission writes nothing there.
    const everything = await restricted(alice, [
      "calendars:write",
      "contacts:write",
      "manage",
      "read",
    ]);
    const teamCalendar = await firstOf(everything, team, "Calendar/get");
    const answer = await setOf(
      everything,
      [
        "CalendarEvent/set",
        {
          accountId: team,
          create: {
            e: {
              calendarIds: { [teamCalendar]: true },
              start: "2026-12-12T10:00:00",
              title: "Team",
            },
          },
        },
        "0",
      ],
      [CORE, CALENDARS]
    );
    expect(answer).not.toHaveProperty(["created", "e"]);
    const [teamRights] = await jmap(
      everything,
      [["Calendar/get", { accountId: team, ids: [teamCalendar] }, "0"]],
      [CORE, CALENDARS]
    );
    expect(teamRights?.[1].list).toMatchObject([
      { myRights: { mayShare: false, mayWriteAll: false } },
    ]);
  });
});

/** An IMAP session logged in as `login`. */
const imapLogin = async (login: Login) => {
  const socket = SELF.connect("imap:993");
  const client = new ImapClient(socket.readable, socket.writable);
  client.write(preamble(bindings.IMAP_PREAMBLE_SECRET ?? "", binding));
  await client.line();
  forgetCredentials(bindings);
  expect(
    tagged(await client.run("l", `LOGIN ${login.address} "${login.secret}"`))
  ).toMatch(/^l OK /u);
  return client;
};

const NOPERM = (tag: string) => `${tag} NO [NOPERM] Permission denied`;

/** The tagged line of each command in turn. */
const runAll = async (client: ImapClient, commands: [string, string][]) => {
  const lines: string[] = [];
  for (const [tag, command] of commands) {
    // oxlint-disable-next-line no-await-in-loop -- one command after another, as a client sends them
    lines.push(tagged(await client.run(tag, command)));
  }
  return lines;
};

/** The Mailboxes an Email is in. */
const placeOf = (accountId: string, emailId: string) =>
  inAccount(accountId, (store) => store.getEmail(emailId)?.mailboxIds ?? null);

const roleId = (accountId: string, role: string) =>
  inAccount(accountId, (store) => store.mailboxIdByRole(role as "inbox"));

describe("a restricted app password over IMAP", () => {
  let carol: Login;
  let crew = "";
  let desk = "";
  const CREW = "Shared Folders/crew@example.com";
  const DESK = "Shared Folders/desk@example.com";

  beforeAll(async () => {
    carol = await user("carol");
    const shared = (name: string, role: "member" | "reader") =>
      inDirectory((store) => {
        const { id } = store.createSharedAccount({ name }).unwrap();
        store.recordPlacement(id, PLACED).unwrap();
        store.addAddress(`${name}@example.com`, id).unwrap();
        store.grant(carol.userId, id, role).unwrap();
        return id;
      });
    crew = await shared("crew", "member");
    desk = await shared("desk", "reader");
  });

  test("organising files mail, MOVE to Trash and Archive included, but destroys, composes and manages nothing", async () => {
    const ids = [
      await deliver(carol.accountId, 20),
      await deliver(carol.accountId, 21),
      await deliver(carol.accountId, 22),
    ];
    const client = await imapLogin(
      await restricted(carol, ["mail:organise", "read"])
    );
    expect(await client.run("r", "MYRIGHTS INBOX")).toEqual([
      '* MYRIGHTS "INBOX" lrswi',
      "r OK MYRIGHTS completed",
    ]);
    const selected = await client.run("s", "SELECT INBOX");
    const permanent = selected.find((line) => line.includes("PERMANENTFLAGS"));
    expect(permanent).toMatch(/\\Flagged .*\\Seen/u);
    expect(permanent).not.toContain("\\Deleted");
    expect(tagged(selected)).toBe("s OK [READ-WRITE] SELECT completed");
    expect(
      await runAll(client, [
        ["f", "STORE 1 +FLAGS.SILENT (\\Flagged \\Seen)"],
        ["d", "STORE 1 +FLAGS (\\Deleted)"],
        ["e", "EXPUNGE"],
        ["u", "UID EXPUNGE 1:*"],
        ["a", "APPEND INBOX {5+}\r\nhello"],
        ["c", "CREATE Agent"],
        ["b", "SUBSCRIBE Archive"],
        ["p", "COPY 3 Archive"],
        ["t", "MOVE 1 Trash"],
        ["v", "MOVE 1 Archive"],
      ])
    ).toEqual([
      "f OK STORE completed",
      NOPERM("d"),
      NOPERM("e"),
      NOPERM("u"),
      NOPERM("a"),
      NOPERM("c"),
      "b OK SUBSCRIBE completed",
      expect.stringMatching(/^p OK \[COPYUID .*\] COPY completed$/u),
      "t OK MOVE completed",
      "v OK MOVE completed",
    ]);
    await client.run("o", "LOGOUT");
    expect(await keywordsOf(carol.accountId, ids[0] as string)).toEqual([
      "$flagged",
      "$seen",
    ]);
    expect(await placeOf(carol.accountId, ids[0] as string)).toEqual([
      await roleId(carol.accountId, "trash"),
    ]);
    expect(await placeOf(carol.accountId, ids[1] as string)).toEqual([
      await roleId(carol.accountId, "archive"),
    ]);
  });

  test("composing APPENDs a draft with its flags, and changes nothing else", async () => {
    const client = await imapLogin(
      await restricted(carol, ["mail:compose", "read"])
    );
    expect(await client.run("r", "MYRIGHTS Drafts")).toEqual([
      '* MYRIGHTS "Drafts" lri',
      "r OK MYRIGHTS completed",
    ]);
    expect(
      tagged(
        await client.run("a", "APPEND Drafts (\\Draft \\Seen) {5+}\r\nhello")
      )
    ).toMatch(/^a OK \[APPENDUID \d+ \d+\] APPEND completed$/u);
    await client.run("x", "EXAMINE Drafts");
    expect(await client.run("g", "FETCH 1 (FLAGS)")).toEqual([
      "* 1 FETCH (FLAGS (\\Draft \\Seen))",
      "g OK FETCH completed",
    ]);
    expect(tagged(await client.run("s", "SELECT INBOX"))).toBe(
      "s OK [READ-ONLY] SELECT completed"
    );
    expect(
      await runAll(client, [
        ["f", "STORE 1 +FLAGS (\\Flagged)"],
        ["p", "COPY 1 Archive"],
        ["m", "MOVE 1 Archive"],
        ["b", "SUBSCRIBE Archive"],
      ])
    ).toEqual([NOPERM("f"), NOPERM("p"), NOPERM("m"), NOPERM("b")]);
    await client.run("o", "LOGOUT");
  });

  test("destroying sets \\Deleted and expunges, and organises nothing", async () => {
    const id = await deliver(carol.accountId, 23, "junk");
    const client = await imapLogin(
      await restricted(carol, ["mail:destroy", "read"])
    );
    expect(tagged(await client.run("s", "SELECT Junk"))).toBe(
      "s OK [READ-WRITE] SELECT completed"
    );
    expect(
      await runAll(client, [
        ["f", "STORE 1 +FLAGS (\\Flagged)"],
        ["m", "MOVE 1 INBOX"],
        ["d", "STORE 1 +FLAGS.SILENT (\\Deleted)"],
        ["e", "EXPUNGE"],
      ])
    ).toEqual([
      NOPERM("f"),
      NOPERM("m"),
      "d OK STORE completed",
      "e OK EXPUNGE completed",
    ]);
    await client.run("o", "LOGOUT");
    expect(
      await inAccount(carol.accountId, (store) => store.getEmail(id))
    ).toBeNull();
  });

  test("managing makes, renames and deletes Mailboxes, one holding mail only with destroying too", async () => {
    const full = await imapLogin(carol);
    await deliver(carol.accountId, 24);
    expect(
      await runAll(full, [
        ["c", "CREATE Full"],
        ["s", "SELECT INBOX"],
        ["p", "COPY 1 Full"],
      ])
    ).toEqual([
      "c OK CREATE completed",
      "s OK [READ-WRITE] SELECT completed",
      expect.stringMatching(/^p OK \[COPYUID .*\] COPY completed$/u),
    ]);
    await full.run("o", "LOGOUT");
    const manager = await imapLogin(
      await restricted(carol, ["manage", "read"])
    );
    expect(
      await runAll(manager, [
        ["c", "CREATE Agent"],
        ["r", "RENAME Agent Agent2"],
        ["d", "DELETE Agent2"],
        ["f", "DELETE Full"],
        ["b", "SUBSCRIBE INBOX"],
      ])
    ).toEqual([
      "c OK CREATE completed",
      "r OK RENAME completed",
      "d OK DELETE completed",
      NOPERM("f"),
      NOPERM("b"),
    ]);
    await manager.run("o", "LOGOUT");
    const cleaner = await imapLogin(
      await restricted(carol, ["mail:destroy", "manage", "read"])
    );
    expect(tagged(await cleaner.run("f", "DELETE Full"))).toBe(
      "f OK DELETE completed"
    );
    await cleaner.run("o", "LOGOUT");
  });

  test("across Accounts, COPY needs composing in the target and MOVE destroying in the source too", async () => {
    const message = "Subject: Out\r\n\r\nhello\r\n";
    const full = await imapLogin(carol);
    expect(
      await runAll(full, [
        ["c", "CREATE Out"],
        ["a", `APPEND Out {${message.length}+}\r\n${message}`],
      ])
    ).toEqual([
      "c OK CREATE completed",
      expect.stringMatching(/^a OK \[APPENDUID .*\] APPEND completed$/u),
    ]);
    await full.run("o", "LOGOUT");
    const target = `"${CREW}/INBOX"`;
    const across = async (allow: string[], command: string) => {
      const client = await imapLogin(await restricted(carol, allow));
      await client.run("s", "SELECT Out");
      const answer = await client.run("p", `${command} 1 ${target}`);
      await client.run("o", "LOGOUT");
      return answer;
    };
    expect(await across(["mail:organise", "read"], "COPY")).toEqual([
      NOPERM("p"),
    ]);
    expect(tagged(await across(["mail:compose", "read"], "COPY"))).toMatch(
      /^p OK \[COPYUID .*\] COPY completed$/u
    );
    expect(await across(["mail:compose", "read"], "MOVE")).toEqual([
      NOPERM("p"),
    ]);
    expect(
      await across(["mail:destroy", "mail:organise", "read"], "MOVE")
    ).toEqual([NOPERM("p")]);
    const moved = await across(
      ["mail:compose", "mail:destroy", "read"],
      "MOVE"
    );
    expect(moved).toContain("* 1 EXPUNGE");
    expect(tagged(moved)).toBe("p OK MOVE completed");
    expect(
      await inAccount(crew, (store) => {
        const inbox = store.mailboxIdByRole("inbox");
        return store.mailboxStates([inbox], { kind: "owner" }).get(inbox)
          ?.messages;
      })
    ).toBe(1);
  });

  test("never holds more than its User: a reader Grant with every Permission writes as a reader does", async () => {
    await deliver(desk, 26);
    const client = await imapLogin(
      await restricted(carol, [
        "mail:compose",
        "mail:destroy",
        "mail:organise",
        "mail:send",
        "manage",
        "read",
      ])
    );
    expect(await client.run("r", `MYRIGHTS "${DESK}/INBOX"`)).toEqual([
      `* MYRIGHTS "${DESK}/INBOX" lrs`,
      "r OK MYRIGHTS completed",
    ]);
    await client.run("s", `SELECT "${DESK}/INBOX"`);
    expect(
      await runAll(client, [
        ["f", "STORE 1 +FLAGS (\\Flagged)"],
        ["d", "STORE 1 +FLAGS (\\Deleted)"],
        ["e", "EXPUNGE"],
        ["t", `MOVE 1 "${DESK}/Trash"`],
        ["a", `APPEND "${DESK}/INBOX" {5+}\r\nhello`],
        ["c", `CREATE "${DESK}/Agent"`],
      ])
    ).toEqual([
      NOPERM("f"),
      NOPERM("d"),
      NOPERM("e"),
      NOPERM("t"),
      NOPERM("a"),
      NOPERM("c"),
    ]);
    await client.run("o", "LOGOUT");
  });

  test("a shared Mailbox's letters are cut to its Permissions", async () => {
    const shelf = await setOf(
      bob,
      [
        "Mailbox/set",
        {
          accountId: bob.accountId,
          create: {
            s: {
              name: "Shelf",
              shareWith: {
                [carol.accountId]: {
                  mayAddItems: true,
                  mayCreateChild: false,
                  mayDelete: false,
                  mayReadItems: true,
                  mayRemoveItems: true,
                  mayRename: false,
                  maySetKeywords: true,
                  maySetSeen: true,
                  mayShare: false,
                  maySubmit: false,
                },
              },
            },
          },
        },
        "0",
      ],
      [CORE, MAIL, MAIL_SHARE]
    );
    expect(shelf).toHaveProperty(["created", "s"]);
    await runInDurableObject(accountStub(bob.accountId), (instance: Account) =>
      instance.alarm?.()
    );
    const name = `"Other Users/bob@example.com/Shelf"`;
    const rights = async (allow: string[]) => {
      const client = await imapLogin(await restricted(carol, allow));
      const [line] = await client.run("r", `MYRIGHTS ${name}`);
      await client.run("o", "LOGOUT");
      return line;
    };
    expect(await rights(["mail:send", "read"])).toBe(`* MYRIGHTS ${name} lr`);
    expect(await rights(["mail:organise", "read"])).toBe(
      `* MYRIGHTS ${name} lrswi`
    );
    expect(await rights(["mail:destroy", "read"])).toBe(
      `* MYRIGHTS ${name} lrted`
    );
  });
});

/** MAIL FROM `from`, Alice's address by default, in an SMTP submission session logged in as `login`. */
const mailFrom = async (login: Login, from = alice.address) => {
  const socket = SELF.connect("submission:465");
  const client = new SmtpClient(socket.readable, socket.writable);
  client.write(preamble(bindings.IMAP_PREAMBLE_SECRET ?? "", binding));
  await client.reply();
  await client.send("EHLO client.example");
  forgetCredentials(bindings);
  expect(
    await client.send(`AUTH PLAIN ${plain(alice.address, login.secret)}`)
  ).toBe("235 2.7.0 Authentication successful");
  return client.send(`MAIL FROM:<${from}>`);
};

describe("a restricted app password over SMTP submission", () => {
  test("sends with mail:send, and without it authenticates but sends as no Account", async () => {
    expect(await mailFrom(organiser)).toBe("250 2.1.0 Sender OK");
    // The same refusal for any address, so it tells nothing of which exist.
    const refusals = await Promise.all(
      [alice.address, "nobody@example.com", ""].map((from) =>
        mailFrom(composer, from)
      )
    );
    expect(refusals).toEqual(
      Array.from(
        { length: 3 },
        () => "550 5.7.1 This app password may not send mail"
      )
    );
  });
});

describe("a restricted app password's CalDAV write that schedules", () => {
  let dana: Login;
  let calendars = "";

  beforeAll(async () => {
    dana = await inDirectory(async (store) => {
      const { id } = store.addDomain("sends.example", "zone-sends").unwrap();
      for (const status of ["routing", "routed", "sending", "ready"] as const) {
        store.recordDomainStep(id, { name: status, status }).unwrap();
      }
      const address = "dana@sends.example";
      const created = store
        .createUser({ address, displayName: "Dana" })
        .unwrap();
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
    const calendar = await firstOf(dana, dana.accountId, "Calendar/get");
    calendars = `/dav/${dana.accountId}/calendars/${calendar}/`;
  });

  /** Bob's scheduleStatus on the stored event of `uid`. */
  const bobStatus = (uid: string) =>
    inAccount(dana.accountId, (store) => {
      const id = String(store.eventHolder(uid)?.id);
      const participants = (store.getEvents([id], { owner: true }).get(id)
        ?.event.participants ?? {}) as Record<
        string,
        { email?: string; scheduleStatus?: string[] }
      >;
      return Object.values(participants).find(
        (p) => p.email === "bob@example.net"
      )?.scheduleStatus;
    });

  const put = (login: Login, uid: string) =>
    davStatus(login, "PUT", `${calendars}${uid}.ics`, {
      body: invitation(uid, dana.address),
      headers: { "content-type": "text/calendar" },
    });

  test("without mail:send it is stored, each recipient marked 5.3, and nothing is sent; with it, it sends", async () => {
    const calendarsOnly = await restricted(dana, ["calendars:write", "read"]);
    const before = await sendJobs(dana.accountId);
    expect(await put(calendarsOnly, "unsent")).toBe(201);
    expect(await bobStatus("unsent")).toEqual(["5.3"]);
    expect(await sendJobs(dana.accountId)).toBe(before);
    // A DELETE that would CANCEL sends nothing either.
    expect(
      await davStatus(calendarsOnly, "DELETE", `${calendars}unsent.ics`)
    ).toBe(204);
    expect(await sendJobs(dana.accountId)).toBe(before);

    const sender = await restricted(dana, [
      "calendars:write",
      "mail:send",
      "read",
    ]);
    expect(await put(sender, "sent")).toBe(201);
    expect(await bobStatus("sent")).not.toEqual(["5.3"]);
    expect(await sendJobs(dana.accountId)).toBeGreaterThan(before);
  });
});

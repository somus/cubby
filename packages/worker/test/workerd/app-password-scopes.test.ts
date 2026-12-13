import { DirectoryStore, newAppPassword } from "@cubby/directory";
import type { AppPasswordScope } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
/// <reference types="@cloudflare/vitest-plugin/types" />
// App password scopes (ADR 0056) through the real Worker, Directory, Account and Push hub objects:
// a read-only password reads and is refused every write as a reader is, an Account-limited one
// reaches only its Accounts, over JMAP, blobs, push, IMAP and SMTP submission, and a scope only
// ever narrows a Grant or an Object share.
import {
  createExecutionContext,
  env,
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
import worker from "../../src/index";
import { preamble } from "../../src/mail-session/preamble";
import { ImapClient } from "../support/imap-client";
import { plain, SmtpClient } from "../support/smtp-client";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "scopes-marker";
bindings.IMAP_PREAMBLE_SECRET = "scopes-preamble";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const CONTACTS = "urn:ietf:params:jmap:contacts";
const CALENDARS = "urn:ietf:params:jmap:calendars";
const PRINCIPALS = "urn:ietf:params:jmap:principals";

type Invocation = [string, Record<string, unknown>, string];

interface Login {
  accountId: string;
  userId: string;
  address: string;
  secret: string;
}

const PLACED = { at: 1, colo: "MRS", continent: "EU", via: "jmap" } as const;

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

/** A User on example.com with an unscoped app password, their Account placed. */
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

/** Another app password of the User, with `scope`. */
const scoped = (login: Login, scope: Partial<AppPasswordScope>) =>
  inDirectory(async (store): Promise<Login> => {
    const password = await newAppPassword();
    store
      .createAppPassword(login.userId, "scoped", password.hash, {
        accountIds: null,
        readOnly: false,
        ...scope,
      })
      .unwrap();
    return { ...login, secret: password.secret };
  });

const sharedAccount = (name: string): Promise<string> =>
  inDirectory((store) => {
    const { id } = store.createSharedAccount({ name }).unwrap();
    store.recordPlacement(id, PLACED).unwrap();
    return id;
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
  using = [CORE, MAIL, SUBMISSION, CONTACTS]
): Promise<Invocation[]> => {
  forgetCredentials(bindings);
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using }),
    headers: { ...bearer(login), "content-type": "application/json" },
    method: "POST",
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { methodResponses: Invocation[] })
    .methodResponses;
};

const session = async (login: Login) => {
  forgetCredentials(bindings);
  const response = await fetchWorker("/.well-known/jmap", {
    headers: bearer(login),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    accounts: Record<string, { isReadOnly: boolean }>;
  };
};

/** Each Account the Session lists, with whether it is read only. */
const listed = async (login: Login) => {
  const { accounts } = await session(login);
  return Object.fromEntries(
    Object.entries(accounts).map(([id, account]) => [id, account.isReadOnly])
  );
};

/** A /get response's `list`. */
const listOf = <T>(response: Invocation | undefined): T[] =>
  (response?.[1]?.list ?? []) as T[];

const createMailbox = (login: Login, accountId: string, name: string) =>
  jmap(login, [["Mailbox/set", { accountId, create: { m: { name } } }, "0"]]);

/** What every write of a read-only app password answers, on every Account. */
const REFUSED = ["error", { type: "accountReadOnly" }, "0"];

const READ_ONLY_ERROR = [
  "error",
  {
    description: "the reader Role cannot make changes",
    type: "accountReadOnly",
  },
  "0",
];

/** A message delivered straight into the Account's Inbox. */
const deliver = async (accountId: string, n: number) => {
  const inbox = await inAccount(accountId, (store) =>
    store.mailboxIdByRole("inbox")
  );
  const hash = `scopes${n}${accountId.slice(0, 6)}`.toLowerCase();
  const raw = `Subject: Note ${n}\r\nMessage-ID: <p${n}@example.org>\r\n\r\nhello ${n}\r\n`;
  await bindings.MAIL.put(`acct/${accountId}/${hash}`, raw);
  await inAccount(accountId, (store) =>
    store
      .deliver(
        {
          ...record(),
          blobHash: hash,
          messageId: [`p${n}@example.org`],
          size: raw.length,
          subject: `Note ${n}`,
        },
        { keywords: [], mailboxIds: [inbox] }
      )
      .unwrap()
  );
};

const mailConnection = (address: string) => {
  forgetCredentials(bindings);
  const socket = SELF.connect(address);
  return socket;
};

/** An IMAP connection after its preamble and greeting. */
const imap = async (): Promise<ImapClient> => {
  const socket = mailConnection("imap:993");
  const client = new ImapClient(socket.readable, socket.writable);
  client.write(
    preamble(bindings.IMAP_PREAMBLE_SECRET ?? "", {
      certExpiresAt: null,
      remoteAddress: null,
      secure: true,
      source: "binding",
    })
  );
  await client.line();
  return client;
};

const tagged = (lines: string[]) => lines.at(-1) ?? "";

interface StateChange {
  changed: Record<string, unknown>;
}

/** An EventSource of the login's, read one `state` event at a time. */
const stream = async (login: Login) => {
  forgetCredentials(bindings);
  const response = await fetchWorker(
    "/jmap/eventsource?types=*&closeafter=no&ping=0",
    { headers: bearer(login) }
  );
  expect(response.status).toBe(200);
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const read = async (): Promise<StateChange> => {
    const end = buffer.indexOf("\n\n");
    if (end === -1) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      buffer += decoder.decode(chunk.value, { stream: true });
      return read();
    }
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5))
      .join("");
    return /^event: ?state$/mu.test(frame) && data
      ? (JSON.parse(data) as StateChange)
      : read();
  };
  /** The next event naming `accountId`; with `only`, every event before it names nothing. */
  const until = async (
    accountId: string,
    only = false
  ): Promise<StateChange> => {
    const change = await read();
    if (change.changed[accountId] !== undefined) {
      return change;
    }
    if (only) {
      expect(Object.keys(change.changed)).toEqual([]);
    }
    return until(accountId, only);
  };
  return { cancel: () => reader.cancel(), next: read, until };
};

let alice: Login;
let bob: Login;
let team = "";
let ops = "";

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
  team = await sharedAccount("team");
  ops = await sharedAccount("ops");
  await inDirectory((store) => {
    store.grant(alice.userId, team, "member").unwrap();
    store.grant(alice.userId, ops, "reader").unwrap();
  });
  await deliver(alice.accountId, 1);
});

describe("a read-only app password", () => {
  test("lists every Account read only and is refused every JMAP write", async () => {
    const readOnly = await scoped(alice, { readOnly: true });
    expect(await listed(readOnly)).toEqual({
      [alice.accountId]: true,
      [ops]: true,
      [team]: true,
    });
    const [boxes] = await jmap(readOnly, [
      ["Mailbox/get", { accountId: alice.accountId, ids: null }, "0"],
    ]);
    expect(boxes?.[0]).toBe("Mailbox/get");
    // Its myRights offer no write, the reader's own maySetSeen included.
    const { list } = (boxes ?? [])[1] as {
      list: { myRights: Record<string, boolean> }[];
    };
    expect(list.length).toBeGreaterThan(0);
    for (const { myRights } of list) {
      expect(Object.keys(myRights).filter((right) => myRights[right])).toEqual([
        "mayReadItems",
      ]);
    }
    // A reader Grant on ops refuses the write in the Account; the read-only password at the edge.
    expect(await createMailbox(alice, ops, "x")).toEqual([READ_ONLY_ERROR]);
    const refusals = await Promise.all(
      [alice.accountId, team].map((accountId) =>
        createMailbox(readOnly, accountId, "x")
      )
    );
    expect(refusals).toEqual([[REFUSED], [REFUSED]]);
    const [submission] = await jmap(readOnly, [
      [
        "EmailSubmission/set",
        {
          accountId: alice.accountId,
          create: { s: { emailId: "e1", identityId: "i1" } },
        },
        "0",
      ],
    ]);
    expect(submission).toEqual(REFUSED);
    const [copy] = await jmap(readOnly, [
      [
        "Email/copy",
        { accountId: team, create: {}, fromAccountId: alice.accountId },
        "0",
      ],
    ]);
    expect(copy).toEqual(["error", { type: "accountReadOnly" }, "0"]);

    // The User's unscoped password is unchanged.
    const [made] = await createMailbox(alice, alice.accountId, "Still mine");
    expect(made?.[1]).toHaveProperty("created.m.id");
  });

  test("is refused even the writes a reader may make: $seen, isSubscribed, own Calendar values, dismissals", async () => {
    const readOnly = await scoped(alice, { readOnly: true });
    const [query] = await jmap(alice, [
      ["Email/query", { accountId: alice.accountId }, "0"],
    ]);
    const emailId = ((query?.[1]?.ids ?? []) as string[])[0] ?? "";
    const [mailboxes] = await jmap(alice, [
      ["Mailbox/get", { accountId: alice.accountId, ids: null }, "0"],
    ]);
    const inbox = listOf<{ id: string; role: string | null }>(mailboxes).find(
      (box) => box.role === "inbox"
    )?.id;
    const [calendars] = await jmap(
      alice,
      [["Calendar/get", { accountId: alice.accountId, ids: null }, "0"]],
      [CORE, CALENDARS]
    );
    const calendar = listOf<{ id: string }>(calendars)[0]?.id ?? "";
    const writes: Invocation[] = [
      [
        "Email/set",
        {
          accountId: alice.accountId,
          update: { [emailId]: { "keywords/$seen": true } },
        },
        "0",
      ],
      [
        "Mailbox/set",
        {
          accountId: alice.accountId,
          update: { [inbox ?? ""]: { isSubscribed: false } },
        },
        "0",
      ],
      [
        "Calendar/set",
        {
          accountId: alice.accountId,
          update: { [calendar]: { includeInAvailability: "none" } },
        },
        "0",
      ],
      [
        "CalendarEventNotification/set",
        { accountId: alice.accountId, destroy: ["n1"] },
        "0",
      ],
      [
        "ShareNotification/set",
        { accountId: alice.accountId, destroy: ["n1"] },
        "0",
      ],
    ];
    const answers = await Promise.all(
      writes.map((call) =>
        jmap(readOnly, [call], [CORE, MAIL, CALENDARS, PRINCIPALS])
      )
    );
    expect(answers).toEqual(writes.map(() => [REFUSED]));
    // Nothing changed: the Email is still unseen, and its reads leave it so.
    const [got] = await jmap(readOnly, [
      [
        "Email/get",
        {
          accountId: alice.accountId,
          fetchTextBodyValues: true,
          ids: [emailId],
          properties: ["keywords", "bodyValues"],
        },
        "0",
      ],
    ]);
    expect(listOf<{ keywords: object }>(got)[0]?.keywords).toEqual({});
  });

  test("cannot upload a blob, may download one, and cannot use the admin API", async () => {
    const readOnly = await scoped(alice, { readOnly: true });
    forgetCredentials(bindings);
    const upload = await fetchWorker(`/jmap/upload/${alice.accountId}`, {
      body: "bytes",
      headers: { ...bearer(readOnly), "content-type": "text/plain" },
      method: "POST",
    });
    expect(upload.status).toBe(403);
    const [emails] = await jmap(readOnly, [
      ["Email/query", { accountId: alice.accountId }, "q"],
      [
        "Email/get",
        {
          "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
          accountId: alice.accountId,
          properties: ["blobId"],
        },
        "g",
      ],
    ]).then((responses) => responses.slice(1));
    const blobId = listOf<{ blobId: string }>(emails)[0]?.blobId;
    forgetCredentials(bindings);
    const download = await fetchWorker(
      `/jmap/download/${alice.accountId}/${blobId}/m.eml`,
      { headers: bearer(readOnly) }
    );
    expect(download.status).toBe(200);
    expect(await download.text()).toContain("hello 1");
    const logins = [readOnly, await scoped(alice, { accountIds: [team] })];
    forgetCredentials(bindings);
    const admin = await Promise.all(
      logins.map((login) =>
        fetchWorker("/admin/users", { headers: bearer(login) })
      )
    );
    expect(admin.map((response) => response.status)).toEqual([403, 403]);
  });

  test("reads an Address book shared to write, but writes nothing there", async () => {
    const [books] = await jmap(bob, [
      ["AddressBook/get", { accountId: bob.accountId, ids: null }, "0"],
    ]);
    const book = listOf<{ id: string }>(books)[0]?.id ?? "";
    const write = {
      mayDelete: false,
      mayRead: true,
      mayShare: false,
      mayWrite: true,
    };
    await jmap(bob, [
      [
        "AddressBook/set",
        {
          accountId: bob.accountId,
          update: { [book]: { [`shareWith/${alice.accountId}`]: write } },
        },
        "0",
      ],
    ]);
    await runInDurableObject(accountStub(bob.accountId), (instance: Account) =>
      instance.alarm?.()
    );
    const card = (login: Login) =>
      jmap(login, [
        [
          "ContactCard/set",
          {
            accountId: bob.accountId,
            create: {
              c: { addressBookIds: { [book]: true }, name: { full: "Carol" } },
            },
          },
          "0",
        ],
      ]);
    const rights = async (login: Login) => {
      const [got] = await jmap(login, [
        ["AddressBook/get", { accountId: bob.accountId, ids: [book] }, "0"],
      ]);
      return listOf<{ myRights: unknown }>(got)[0]?.myRights;
    };

    const readOnly = await scoped(alice, { readOnly: true });
    expect(await rights(readOnly)).toEqual({ ...write, mayWrite: false });
    const [refused] = await card(readOnly);
    expect(refused).toEqual(REFUSED);
    // Limited to Bob's Account alone, an unscoped write is still the share's.
    const bobsOnly = await scoped(alice, { accountIds: [bob.accountId] });
    expect(await rights(bobsOnly)).toEqual(write);
    const [made] = await card(bobsOnly);
    expect(made?.[1]).toHaveProperty("created.c.id");
  });
});

describe("an Account-limited app password", () => {
  test("lists and reaches only its Accounts, each within its Grant", async () => {
    const limited = await scoped(alice, { accountIds: [team, ops] });
    expect(await listed(limited)).toEqual({ [ops]: true, [team]: false });
    const [personal] = await jmap(limited, [
      ["Mailbox/get", { accountId: alice.accountId, ids: null }, "0"],
    ]);
    expect(personal).toEqual(["error", { type: "accountNotFound" }, "0"]);
    const [made] = await createMailbox(limited, team, "Limited");
    expect(made?.[1]).toHaveProperty("created.m.id");
    // The scope keeps ops's reader Grant a reader's.
    expect(await createMailbox(limited, ops, "x")).toEqual([READ_ONLY_ERROR]);
    // A Grant given after the password was made is not added to its scope.
    const later = await sharedAccount("later");
    await inDirectory((store) =>
      store.grant(alice.userId, later, "admin").unwrap()
    );
    expect(Object.keys(await listed(limited)).toSorted()).toEqual(
      [ops, team].toSorted()
    );
  });

  test("hears push only from its Accounts, beside an unscoped stream that hears them all", async () => {
    const limited = await scoped(alice, { accountIds: [team] });
    // The narrow stream opens last, so it must not narrow what the hub hears for the wide one.
    const wide = await stream(alice);
    const narrow = await stream(limited);
    try {
      const all = await wide.next();
      expect(Object.keys(all.changed)).toEqual(
        expect.arrayContaining([alice.accountId, ops, team])
      );
      const first = await narrow.next();
      expect(Object.keys(first.changed)).toEqual([team]);
      await createMailbox(alice, alice.accountId, "Pushed");
      await createMailbox(alice, team, "Pushed");
      // The wide stream hears Alice's own Account; the narrow one hears only the team's change.
      await wide.until(alice.accountId);
      const change = await narrow.until(team, true);
      expect(Object.keys(change.changed)).toEqual([team]);
    } finally {
      await narrow.cancel();
      await wide.cancel();
    }
  });
});

describe("IMAP", () => {
  test("a read-only password selects as EXAMINE does and writes nothing, its own \\Seen included", async () => {
    const readOnly = await scoped(alice, { readOnly: true });
    const client = await imap();
    expect(
      tagged(
        await client.run("l", `LOGIN ${alice.address} "${readOnly.secret}"`)
      )
    ).toMatch(/^l OK /u);
    const selected = await client.run("s", "SELECT INBOX");
    expect(selected).toContain("* OK [PERMANENTFLAGS ()] Flags permitted");
    expect(tagged(selected)).toBe("s OK [READ-ONLY] SELECT completed");
    // It shows the letters it reads by, as a password restricted to `read` does.
    expect(await client.run("mr", "MYRIGHTS INBOX")).toEqual([
      '* MYRIGHTS "INBOX" lr',
      "mr OK MYRIGHTS completed",
    ]);
    // A body FETCH reads as BODY.PEEK does: the message stays unseen.
    expect(tagged(await client.run("b", "FETCH 1 BODY[]"))).toBe(
      "b OK FETCH completed"
    );
    const flags = await client.run("fl", "FETCH 1 FLAGS");
    expect(flags[0]).toBe("* 1 FETCH (FLAGS ())");
    const refused = async (
      commands: readonly (readonly [string, string])[]
    ): Promise<void> => {
      const [first, ...rest] = commands;
      if (first === undefined) {
        return;
      }
      const [tag, command] = first;
      expect(tagged(await client.run(tag, command))).toBe(
        `${tag} NO [NOPERM] Permission denied`
      );
      await refused(rest);
    };
    await refused([
      ["seen", "STORE 1 +FLAGS (\\Seen)"],
      ["f", "STORE 1 +FLAGS (\\Flagged)"],
      ["sub", "SUBSCRIBE INBOX"],
      ["uns", "UNSUBSCRIBE INBOX"],
      ["c", "CREATE Scoped"],
      ["x", "EXPUNGE"],
      ["a", "APPEND INBOX {5+}\r\nhello"],
      ["cp", "COPY 1 Trash"],
      ["m", "MOVE 1 Trash"],
      ["d", "DELETE Trash"],
      ["r", "RENAME Trash Bin"],
    ]);
    await client.run("o", "LOGOUT");
  });

  test("an Account-limited password lists only its Accounts, and logs in without the Personal Account only to one Shared Account", async () => {
    await inDirectory((store) => {
      store.addAddress("team@example.com", team).unwrap();
    });
    const limited = await scoped(alice, {
      accountIds: [alice.accountId, team],
    });
    const client = await imap();
    await client.run("l", `LOGIN ${alice.address} "${limited.secret}"`);
    const lines = await client.run("ls", 'LIST "" "*"');
    const names = lines.join("\n");
    expect(names).toContain("team@example.com");
    expect(names).not.toContain("ops");
    await client.run("o", "LOGOUT");

    // One Shared Account alone is a login acting as it (ADR 0072, imap-shared.test.ts); two are none.
    const away = await scoped(alice, { accountIds: [team, ops] });
    const other = await imap();
    expect(
      tagged(await other.run("l", `LOGIN ${alice.address} "${away.secret}"`))
    ).toBe(
      "l NO [AUTHORIZATIONFAILED] This app password reaches neither the Personal Account nor exactly one Shared Account"
    );
  });

  test("a read-only password is refused the flag write a Mailbox share with maySetKeywords gives, over JMAP and IMAP", async () => {
    const inbox = await inAccount(bob.accountId, (store) =>
      store.mailboxIdByRole("inbox")
    );
    await deliver(bob.accountId, 7);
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
    const [shared] = await jmap(
      bob,
      [
        [
          "Mailbox/set",
          {
            accountId: bob.accountId,
            update: { [inbox]: { [`shareWith/${alice.accountId}`]: keywords } },
          },
          "0",
        ],
      ],
      [CORE, MAIL, "urn:ietf:params:jmap:mail:share"]
    );
    expect(shared?.[1]).toHaveProperty(["updated", inbox]);
    await runInDurableObject(accountStub(bob.accountId), (instance: Account) =>
      instance.alarm?.()
    );
    const [query] = await jmap(alice, [
      ["Email/query", { accountId: bob.accountId }, "0"],
    ]);
    const [emailId = ""] = (query?.[1].ids ?? []) as string[];
    const flag = (login: Login) =>
      jmap(login, [
        [
          "Email/set",
          {
            accountId: bob.accountId,
            update: { [emailId]: { "keywords/$flagged": true } },
          },
          "0",
        ],
      ]);

    const readOnly = await scoped(alice, { readOnly: true });
    expect(await flag(readOnly)).toEqual([REFUSED]);
    const [boxes] = await jmap(readOnly, [
      ["Mailbox/get", { accountId: bob.accountId, ids: [inbox] }, "0"],
    ]);
    expect(listOf<{ myRights: unknown }>(boxes)[0]?.myRights).toEqual({
      ...keywords,
      maySetKeywords: false,
      maySetSeen: false,
    });
    const client = await imap();
    await client.run("l", `LOGIN ${alice.address} "${readOnly.secret}"`);
    const name = '"Other Users/bob@example.com/INBOX"';
    expect(tagged(await client.run("s", `SELECT ${name}`))).toBe(
      "s OK [READ-ONLY] SELECT completed"
    );
    expect(tagged(await client.run("f", "STORE 1 +FLAGS (\\Flagged)"))).toBe(
      "f NO [NOPERM] Permission denied"
    );
    await client.run("o", "LOGOUT");
    expect(
      await inAccount(bob.accountId, (store) => store.getEmail(emailId))
    ).toHaveProperty("keywords", []);

    // The User's unscoped password writes the flag the share gives.
    const [flagged] = await flag(alice);
    expect(flagged?.[1]).toHaveProperty(["updated", emailId]);
  });

  test("a read-only password is refused the moves a Mailbox share with mayAddItems and mayRemoveItems gives, over JMAP and IMAP", async () => {
    const { inbox, moves } = await inAccount(bob.accountId, (store) => ({
      inbox: store.mailboxIdByRole("inbox"),
      moves: store.createMailbox("Moves").unwrap(),
    }));
    await deliver(bob.accountId, 8);
    const rights = {
      mayAddItems: true,
      mayCreateChild: false,
      mayDelete: false,
      mayReadItems: true,
      mayRemoveItems: true,
      mayRename: false,
      maySetKeywords: false,
      maySetSeen: true,
      mayShare: false,
      maySubmit: false,
    };
    const [shared] = await jmap(
      bob,
      [
        [
          "Mailbox/set",
          {
            accountId: bob.accountId,
            update: {
              [inbox]: { [`shareWith/${alice.accountId}`]: rights },
              [moves]: { [`shareWith/${alice.accountId}`]: rights },
            },
          },
          "0",
        ],
      ],
      [CORE, MAIL, "urn:ietf:params:jmap:mail:share"]
    );
    expect(shared?.[1]).toHaveProperty(["updated", moves]);
    await runInDurableObject(accountStub(bob.accountId), (instance: Account) =>
      instance.alarm?.()
    );
    const [query] = await jmap(alice, [
      [
        "Email/query",
        { accountId: bob.accountId, filter: { subject: "Note 8" } },
        "0",
      ],
    ]);
    const [emailId = ""] = (query?.[1].ids ?? []) as string[];
    const move = (login: Login) =>
      jmap(login, [
        [
          "Email/set",
          {
            accountId: bob.accountId,
            update: {
              [emailId]: {
                [`mailboxIds/${inbox}`]: null,
                [`mailboxIds/${moves}`]: true,
              },
            },
          },
          "0",
        ],
      ]);

    const readOnly = await scoped(alice, { readOnly: true });
    expect(await move(readOnly)).toEqual([REFUSED]);
    const [boxes] = await jmap(readOnly, [
      ["Mailbox/get", { accountId: bob.accountId, ids: [moves] }, "0"],
    ]);
    expect(listOf<{ myRights: unknown }>(boxes)[0]?.myRights).toEqual({
      ...rights,
      mayAddItems: false,
      mayRemoveItems: false,
      maySetSeen: false,
    });
    const client = await imap();
    await client.run("l", `LOGIN ${alice.address} "${readOnly.secret}"`);
    const name = '"Other Users/bob@example.com/INBOX"';
    expect(tagged(await client.run("s", `SELECT ${name}`))).toBe(
      "s OK [READ-ONLY] SELECT completed"
    );
    const target = '"Other Users/bob@example.com/Moves"';
    const refused = async (tag: string, command: string) =>
      expect(tagged(await client.run(tag, command))).toBe(
        `${tag} NO [NOPERM] Permission denied`
      );
    await refused("d", "STORE 1 +FLAGS (\\Deleted)");
    await refused("e", "EXPUNGE");
    await refused("c", `COPY 1 ${target}`);
    await refused("m", `MOVE 1 ${target}`);
    await client.run("o", "LOGOUT");
    expect(
      await inAccount(bob.accountId, (store) => store.getEmail(emailId))
    ).toHaveProperty("mailboxIds", [inbox]);

    // The User's unscoped password moves it as the share lets them.
    const [moved] = await move(alice);
    expect(moved?.[1]).toHaveProperty(["updated", emailId]);
    expect(
      await inAccount(bob.accountId, (store) => store.getEmail(emailId))
    ).toHaveProperty("mailboxIds", [moves]);

    // Email/set destroy, which the share's mayRemoveItems gives (ADR 0057 D3): refused read-only.
    const destroy = (login: Login) =>
      jmap(login, [
        ["Email/set", { accountId: bob.accountId, destroy: [emailId] }, "0"],
      ]);
    expect(await destroy(readOnly)).toEqual([REFUSED]);
    expect(
      await inAccount(bob.accountId, (store) => store.getEmail(emailId))
    ).toHaveProperty("mailboxIds", [moves]);
    const [destroyed] = await destroy(alice);
    expect(destroyed?.[1]).toHaveProperty("destroyed", [emailId]);
    expect(
      await inAccount(bob.accountId, (store) => store.getEmail(emailId))
    ).toBeNull();
  });
});

describe("SMTP submission", () => {
  test("a read-only password authenticates but sends as no Account", async () => {
    const readOnly = await scoped(alice, { readOnly: true });
    const socket = mailConnection("submission:465");
    const client = new SmtpClient(socket.readable, socket.writable);
    client.write(
      preamble(bindings.IMAP_PREAMBLE_SECRET ?? "", {
        certExpiresAt: null,
        remoteAddress: null,
        secure: true,
        source: "binding",
      })
    );
    await client.reply();
    await client.send("EHLO client.example");
    expect(
      await client.send(`AUTH PLAIN ${plain(alice.address, readOnly.secret)}`)
    ).toBe("235 2.7.0 Authentication successful");
    // The same refusal for any address, so it names the password and tells nothing of which exist.
    expect(await client.send(`MAIL FROM:<${alice.address}>`)).toBe(
      "550 5.7.1 This app password may not send mail"
    );
    expect(await client.send("MAIL FROM:<nobody@example.com>")).toBe(
      "550 5.7.1 This app password may not send mail"
    );
  });
});

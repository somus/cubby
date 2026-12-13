import { DirectoryStore, newAppPassword } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore, BAYES_TRAIN_JOB, FETCH_META_PAGE } from "@cubby/store";
/// <reference types="@cloudflare/vitest-plugin/types" />
// IMAP's shared namespaces (ADR 0038) through `connect()` and the real Directory and Account
// objects: Grant holders of a Shared Account, a Mailbox sharee, the labels and flattened names, the
// ACL reads and QUOTA as each sees them, and IDLE on a shared Mailbox; with a Grant holder's default
// subscription to a Shared Account's Calendars and Address books beside its Mailboxes.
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
import { internalContext } from "../../src/contracts";
import type { InternalContext } from "../../src/contracts";
import type { Directory } from "../../src/directory/directory-do";
import type { OutboxHandlers } from "../../src/directory/outbox";
import type { Env } from "../../src/env";
import { forgetCredentials } from "../../src/http/auth";
import { forgetPrincipals } from "../../src/http/principals";
import worker from "../../src/index";
import { preamble } from "../../src/mail-session/preamble";
import { ImapClient } from "../support/imap-client";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "imap-shared-marker";
bindings.IMAP_PREAMBLE_SECRET = "imap-shared-preamble";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const MAIL_SHARE = "urn:ietf:params:jmap:mail:share";
const CALENDARS = "urn:ietf:params:jmap:calendars";
const CONTACTS = "urn:ietf:params:jmap:contacts";

type Invocation = [string, Record<string, unknown>, string];

interface Login {
  accountId: string;
  userId: string;
  address: string;
  secret: string;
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

const PLACED = { at: 1, colo: "MRS", continent: "EU", via: "jmap" } as const;

/** A User on example.com with an app password, their Account placed. */
const user = (local: string): Promise<Login> =>
  inDirectory(async (store) => {
    const address = `${local}@example.com`;
    const created = store.createUser({ address, displayName: local }).unwrap();
    store.recordPlacement(created.account.id, PLACED).unwrap();
    const password = await newAppPassword();
    store.createAppPassword(created.user.id, "IMAP", password.hash).unwrap();
    return {
      accountId: created.account.id,
      address,
      secret: password.secret,
      userId: created.user.id,
    };
  });

/** A placed Shared Account, with an Address when given one. */
const sharedAccount = (name: string, address?: string): Promise<string> =>
  inDirectory((store) => {
    const { id } = store.createSharedAccount({ name }).unwrap();
    store.recordPlacement(id, PLACED).unwrap();
    if (address !== undefined) {
      store.addAddress(address, id).unwrap();
    }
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

const jmap = async (
  login: Login,
  methodCalls: Invocation[],
  using = [CORE, MAIL]
): Promise<unknown[][]> => {
  forgetCredentials(bindings);
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using }),
    headers: {
      authorization: `Bearer ${login.secret}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { methodResponses: unknown[][] })
    .methodResponses;
};

/** A Mailbox made in the login's own Account under `parentId`; its id. */
const mailbox = async (
  login: Login,
  name: string,
  parentId: string | null = null
): Promise<string> => {
  const [[, made]] = (await jmap(login, [
    [
      "Mailbox/set",
      { accountId: login.accountId, create: { m: { name, parentId } } },
      "0",
    ],
  ])) as [[string, { created: Record<string, { id: string }> }]];
  return made.created.m?.id ?? "";
};

/** Bulwark Lite's "read" preset for a folder: every MailboxRights key named. */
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

/**
 * Shares the owner's Mailbox with a User, to read unless told, and runs the jobs that tell the
 * Directory; in `accountId` when the owner shares as an admin of another Account.
 */
const shareFolder = async (
  owner: Login,
  mailboxId: string,
  sharee: Login,
  rights: Record<string, boolean> = MAILBOX_READ,
  accountId = owner.accountId
) => {
  const [response] = await jmap(
    owner,
    [
      [
        "Mailbox/set",
        {
          accountId,
          update: {
            [mailboxId]: { [`shareWith/${sharee.accountId}`]: rights },
          },
        },
        "0",
      ],
    ],
    [CORE, MAIL, MAIL_SHARE]
  );
  const { updated } = (response?.[1] ?? {}) as { updated?: object };
  expect(Object.keys(updated ?? {})).toEqual([mailboxId]);
  await runInDurableObject(accountStub(accountId), (instance: Account) =>
    instance.alarm?.()
  );
};

/** A message delivered straight into `mailboxId` of the Account; its Email id. */
const deliver = async (accountId: string, mailboxId: string, n: number) => {
  const hash = `imapshared${n}${accountId.slice(0, 6)}`.toLowerCase();
  const raw = `Subject: Note ${n}\r\nMessage-ID: <s${n}@example.org>\r\n\r\nhello ${n}\r\n`;
  await bindings.MAIL.put(`acct/${accountId}/${hash}`, raw);
  return inAccount(
    accountId,
    (store) =>
      store
        .deliver(
          {
            ...record(),
            blobHash: hash,
            messageId: [`s${n}@example.org`],
            size: raw.length,
            subject: `Note ${n}`,
          },
          { keywords: [], mailboxIds: [mailboxId] }
        )
        .unwrap().emailId
  );
};

/** A connection through `connect()`, its greeting read. */
const connected = async (): Promise<ImapClient> => {
  forgetCredentials(bindings);
  const socket = SELF.connect("imap:993");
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

/** A logged-in connection through `connect()`. */
const login = async (who: Login): Promise<ImapClient> => {
  const client = await connected();
  const lines = await client.run("l", `LOGIN ${who.address} "${who.secret}"`);
  expect(lines.at(-1)).toMatch(/^l OK \[CAPABILITY /u);
  return client;
};

const tagged = (lines: string[]) => lines.at(-1) ?? "";
const noPerm = (tag: string) => `${tag} NO [NOPERM] Permission denied`;

/** The HIGHESTMODSEQ a SELECT answered. */
const highestModseq = (selected: string[]): number =>
  Number(
    /\[HIGHESTMODSEQ (?<modseq>\d+)\]/u.exec(
      selected.find((line) => line.includes("[HIGHESTMODSEQ")) ?? ""
    )?.groups?.modseq
  );

/** The LIST lines of a pattern, without the tagged OK. */
const list = async (client: ImapClient, pattern: string) => {
  const lines = await client.run("ls", `LIST "" "${pattern}"`);
  return lines.slice(0, -1);
};

let olive: Login;
let bob: Login;
let ann: Login;
let team = "";
let family = "";
let teamInbox = "";

beforeAll(async () => {
  await inDirectory((store) => {
    const { id } = store.addDomain("example.com", "zone-example").unwrap();
    for (const status of ["routing", "routed"] as const) {
      store.recordDomainStep(id, { name: status, status }).unwrap();
    }
    store.setSetting("imap.enabled", true, null);
  });
  olive = await user("olive");
  bob = await user("bob");
  ann = await user("ann");
  team = await sharedAccount("team", "team@example.com");
  const ops1 = await sharedAccount("ops");
  const ops2 = await sharedAccount("ops");
  await inDirectory((store) => {
    store.grant(bob.userId, team, "member").unwrap();
    store.grant(ann.userId, team, "reader").unwrap();
    store.grant(olive.userId, team, "admin").unwrap();
    store.grant(bob.userId, ops1, "reader").unwrap();
    store.grant(bob.userId, ops2, "reader").unwrap();
  });
  teamInbox = await inAccount(team, (store) => store.mailboxIdByRole("inbox"));
  await deliver(team, teamInbox, 1);

  // Olive shares Family, and two folders named Alpha whose parents she keeps to herself.
  family = await mailbox(olive, "Family");
  await deliver(olive.accountId, family, 2);
  const alphas = [
    await mailbox(olive, "Alpha", await mailbox(olive, "Work")),
    await mailbox(olive, "Alpha", await mailbox(olive, "Home")),
  ];
  // A name holding `/` from before the store refused one (ADR 0038), beside one holding
  // U+2215 that renders alike.
  const slashed = await mailbox(olive, "a-b");
  await inAccount(olive.accountId, (store) =>
    store.updateMailbox(slashed, { name: "a∕b" }).unwrap()
  );
  const legacy = await mailbox(olive, "legacy");
  await runInDurableObject(
    accountStub(olive.accountId),
    (_instance: Account, state) => {
      state.storage.sql.exec(
        "UPDATE mailboxes SET name = 'a/b' WHERE id = ?",
        Number(legacy)
      );
    }
  );
  await shareFolder(olive, family, bob);
  await shareFolder(olive, alphas[0] ?? "", bob);
  await shareFolder(olive, alphas[1] ?? "", bob);
  await shareFolder(olive, legacy, bob);
});

describe("namespaces", () => {
  test("NAMESPACE and LIST: Other Users and Shared, labels, flattened shares, / and U+2215", async () => {
    const client = await login(bob);
    expect(await client.run("a", "NAMESPACE")).toEqual([
      '* NAMESPACE (("" "/")) (("Other Users/" "/")) (("Shared Folders/" "/"))',
      "a OK NAMESPACE completed",
    ]);
    const accounts = await inDirectory((store) => store.listAccounts());
    const ops = accounts
      .filter((a) => a.name === "ops")
      .map((a) => a.id.slice(0, 6))
      .toSorted();
    expect(await list(client, "Shared Folders/%")).toEqual(
      [
        '* LIST (\\Noselect \\HasChildren) "/" "Shared Folders/team@example.com"',
        ...ops.map(
          (id) =>
            `* LIST (\\Noselect \\HasChildren) "/" "Shared Folders/ops (${id})"`
        ),
      ].toSorted()
    );
    expect(await list(client, "Other Users/*")).toEqual([
      '* LIST (\\Noselect \\HasChildren) "/" "Other Users/olive@example.com"',
      '* LIST (\\HasNoChildren) "/" "Other Users/olive@example.com/Alpha"',
      '* LIST (\\HasNoChildren) "/" "Other Users/olive@example.com/Alpha (2)"',
      '* LIST (\\HasNoChildren) "/" "Other Users/olive@example.com/Family"',
      '* LIST (\\HasNoChildren) "/" "Other Users/olive@example.com/a&IhU-b"',
    ]);
    // The Shared Account's role Mailboxes are listed without special use.
    expect(await list(client, "Shared Folders/team@example.com/I%")).toEqual([
      '* LIST (\\HasNoChildren) "/" "Shared Folders/team@example.com/INBOX"',
    ]);
    expect(await list(client, "%")).toEqual([
      '* LIST (\\HasNoChildren \\Archive) "/" "Archive"',
      '* LIST (\\HasNoChildren \\Drafts) "/" "Drafts"',
      '* LIST (\\HasNoChildren) "/" "INBOX"',
      '* LIST (\\HasNoChildren \\Junk) "/" "Junk"',
      '* LIST (\\Noselect \\HasChildren) "/" "Other Users"',
      '* LIST (\\HasNoChildren \\Sent) "/" "Sent"',
      '* LIST (\\Noselect \\HasChildren) "/" "Shared Folders"',
      '* LIST (\\HasNoChildren \\Trash) "/" "Trash"',
    ]);
    expect(tagged(await client.run("b", 'SELECT "Other Users"'))).toBe(
      "b NO [NONEXISTENT] No such mailbox"
    );
    await client.close();
  });

  test("the owner sees a / name with U+2215, and the U+2215 name beside it with (2)", async () => {
    const client = await login(olive);
    expect(await list(client, "a*")).toEqual([
      '* LIST (\\HasNoChildren) "/" "a&IhU-b"',
      '* LIST (\\HasNoChildren) "/" "a&IhU-b (2)"',
    ]);
    // Each resolves through its own rendering.
    expect(
      tagged(await client.run("a", 'STATUS "a&IhU-b (2)" (MESSAGES)'))
    ).toBe("a OK STATUS completed");
    // Olive reaches the team by her admin Grant.
    expect(await client.run("b", "NAMESPACE")).toEqual([
      '* NAMESPACE (("" "/")) NIL (("Shared Folders/" "/"))',
      "b OK NAMESPACE completed",
    ]);
    await client.close();
  });

  test("a Personal Mailbox named Other Users shows as Other Users (2); the namespace stays reserved", async () => {
    await mailbox(bob, "Other Users");
    const client = await login(bob);
    expect(await list(client, "Other Users%")).toEqual([
      '* LIST (\\Noselect \\HasChildren) "/" "Other Users"',
      '* LIST (\\HasNoChildren) "/" "Other Users (2)"',
    ]);
    expect(tagged(await client.run("a", 'CREATE "Other Users/new"'))).toBe(
      "a NO [CANNOT] Not possible"
    );
    expect(tagged(await client.run("b", 'CREATE "Other Users (2)/new"'))).toBe(
      "b OK CREATE completed"
    );
    expect(tagged(await client.run("c", 'DELETE "Other Users (2)/new"'))).toBe(
      "c OK DELETE completed"
    );
    await client.close();
  });

  test("CREATE and RENAME stay in their Account, never under a namespace's own level", async () => {
    const client = await login(bob);
    expect(tagged(await client.run("a", 'CREATE "Shared Folders/x"'))).toBe(
      "a NO [CANNOT] Not possible"
    );
    expect(
      tagged(
        await client.run(
          "b",
          'CREATE "Shared Folders/team@example.com/Projects"'
        )
      )
    ).toBe("b OK CREATE completed");
    expect(
      tagged(
        await client.run(
          "c",
          'RENAME "Shared Folders/team@example.com/Projects" "Projects"'
        )
      )
    ).toBe("c NO [CANNOT] Not possible");
    const made = await inAccount(team, (store) => store.listMailboxes());
    expect(made.some((m) => m.name === "Projects")).toBe(true);
    await client.close();
  });

  test("a Grant holder is subscribed to the Shared Account's Mailboxes, later ones too, until they UNSUBSCRIBE", async () => {
    await inAccount(team, (store) => store.createMailbox("Later").unwrap());
    const client = await login(ann);
    const inbox = '"Shared Folders/team@example.com/INBOX"';
    const later = '"Shared Folders/team@example.com/Later"';
    expect(await client.run("a", `LSUB "" ${inbox}`)).toEqual([
      `* LSUB () "/" ${inbox}`,
      "a OK LSUB completed",
    ]);
    expect(await client.run("b", `LIST (SUBSCRIBED) "" ${later}`)).toEqual([
      `* LIST (\\HasNoChildren \\Subscribed) "/" ${later}`,
      "b OK LIST completed",
    ]);
    expect(tagged(await client.run("c", `UNSUBSCRIBE ${later}`))).toBe(
      "c OK UNSUBSCRIBE completed"
    );
    expect(await client.run("d", `LSUB "" ${later}`)).toEqual([
      "d OK LSUB completed",
    ]);
    expect(await client.run("e", `LIST (SUBSCRIBED) "" ${later}`)).toEqual([
      "e OK LIST completed",
    ]);
    await client.close();
  });

  test("a Grant holder on another User's Personal Account is unsubscribed until they SUBSCRIBE", async () => {
    const gina = await user("gina");
    await inDirectory((store) => {
      store.grant(gina.userId, olive.accountId, "reader").unwrap();
    });
    const client = await login(gina);
    const inbox = '"Other Users/olive@example.com/INBOX"';
    expect(await client.run("a", `LIST "" ${inbox}`)).toHaveLength(2);
    expect(await client.run("b", `LSUB "" ${inbox}`)).toEqual([
      "b OK LSUB completed",
    ]);
    expect(tagged(await client.run("c", `SUBSCRIBE ${inbox}`))).toBe(
      "c OK SUBSCRIBE completed"
    );
    expect(await client.run("d", `LSUB "" ${inbox}`)).toEqual([
      `* LSUB () "/" ${inbox}`,
      "d OK LSUB completed",
    ]);
    await client.close();
  });

  test("a Grant holder is subscribed to the Shared Account's Calendars, later ones too, until they unsubscribe; not on a Personal Account", async () => {
    const using = [CORE, CALENDARS];
    const subscribed = async (who: Login, accountId: string) => {
      const [[, got]] = (await jmap(
        who,
        [
          [
            "Calendar/get",
            { accountId, properties: ["name", "isSubscribed"] },
            "0",
          ],
        ],
        using
      )) as [[string, { list: { name: string; isSubscribed: boolean }[] }]];
      return Object.fromEntries(got.list.map((c) => [c.name, c.isSubscribed]));
    };
    const set = (who: Login, args: Record<string, unknown>) =>
      jmap(who, [["Calendar/set", { accountId: team, ...args }, "0"]], using);
    const [[, made]] = (await set(olive, {
      create: { c: { name: "Rota" } },
    })) as [[string, { created: Record<string, { id: string }> }]];
    const rota = made.created.c?.id ?? "";
    expect(await subscribed(ann, team)).toMatchObject({
      Calendar: true,
      Rota: true,
    });
    await set(ann, { update: { [rota]: { isSubscribed: false } } });
    await set(olive, { create: { c: { name: "Later" } } });
    expect(await subscribed(ann, team)).toMatchObject({
      Calendar: true,
      Later: true,
      Rota: false,
    });
    const cara = await user("cara");
    await inDirectory((store) => {
      store.grant(cara.userId, olive.accountId, "reader").unwrap();
    });
    expect(await subscribed(cara, olive.accountId)).toEqual({
      Calendar: false,
    });
  });

  test("each Grant holder keeps their own isSubscribed of the Shared Account's Address books, later ones subscribed; a new Grant starts from the default; not on a Personal Account", async () => {
    const using = [CORE, CONTACTS];
    const subscribed = async (who: Login, accountId: string) => {
      const [[, got]] = (await jmap(
        who,
        [
          [
            "AddressBook/get",
            { accountId, properties: ["name", "isSubscribed"] },
            "0",
          ],
        ],
        using
      )) as [[string, { list: { name: string; isSubscribed: boolean }[] }]];
      return Object.fromEntries(got.list.map((b) => [b.name, b.isSubscribed]));
    };
    const set = (who: Login, args: Record<string, unknown>) =>
      jmap(
        who,
        [["AddressBook/set", { accountId: team, ...args }, "0"]],
        using
      );
    const [[, made]] = (await set(olive, {
      create: { b: { name: "Clients" } },
    })) as [[string, { created: Record<string, { id: string }> }]];
    const clients = made.created.b?.id ?? "";
    const kit = await user("kit");
    await inDirectory((store) => {
      store.grant(kit.userId, team, "member").unwrap();
    });
    expect(await subscribed(kit, team)).toEqual({
      Clients: true,
      Contacts: true,
    });
    // A reader unsubscribes for themselves alone.
    await set(ann, { update: { [clients]: { isSubscribed: false } } });
    await set(olive, { create: { c: { name: "Suppliers" } } });
    expect(await subscribed(ann, team)).toEqual({
      Clients: false,
      Contacts: true,
      Suppliers: true,
    });
    expect(await subscribed(kit, team)).toEqual({
      Clients: true,
      Contacts: true,
      Suppliers: true,
    });
    // Kit's own unsubscribe goes with a Grant revoked and made again.
    await set(kit, { update: { [clients]: { isSubscribed: false } } });
    expect(await subscribed(kit, team)).toMatchObject({ Clients: false });
    await inDirectory((store) => {
      store.revoke(kit.userId, team).unwrap();
      store.grant(kit.userId, team, "member").unwrap();
    });
    await runInDurableObject(
      bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory")),
      (object: Directory) =>
        (
          object as unknown as {
            outboxHandlers: (ctx: InternalContext) => OutboxHandlers;
          }
        )
          .outboxHandlers(
            internalContext(bindings.INTERNAL_MARKER, "imap-shared", null)
          )
          .newGrant(team, kit.userId, Date.now() + 1000)
    );
    expect(await subscribed(kit, team)).toMatchObject({ Clients: true });
    expect(await subscribed(ann, team)).toMatchObject({ Clients: false });
    const erin = await user("erin");
    await inDirectory((store) => {
      store.grant(erin.userId, olive.accountId, "reader").unwrap();
    });
    expect(await subscribed(erin, olive.accountId)).toEqual({
      Contacts: false,
    });
    expect(await subscribed(olive, olive.accountId)).toEqual({
      Contacts: true,
    });
  });
});

describe("access", () => {
  test("a member of a Shared Account reads and writes by their Role's letters", async () => {
    const client = await login(bob);
    const selected = await client.run(
      "a",
      'SELECT "Shared Folders/team@example.com/INBOX"'
    );
    expect(selected).toContain("* 1 EXISTS");
    expect(tagged(selected)).toBe("a OK [READ-WRITE] SELECT completed");
    expect(await client.run("b", "STORE 1 +FLAGS (\\Flagged)")).toEqual([
      "* 1 FETCH (FLAGS (\\Flagged))",
      "b OK STORE completed",
    ]);
    expect(
      await client.run("c", 'MYRIGHTS "Shared Folders/team@example.com/INBOX"')
    ).toEqual([
      // A member's letters but `x`, which a role Mailbox never gives, with the virtual `c` and `d`.
      '* MYRIGHTS "Shared Folders/team@example.com/INBOX" lrswipktecd',
      "c OK MYRIGHTS completed",
    ]);
    // GETACL and LISTRIGHTS need `a`, which a member lacks.
    expect(
      tagged(
        await client.run("d", 'GETACL "Shared Folders/team@example.com/INBOX"')
      )
    ).toBe(noPerm("d"));
    expect(
      tagged(
        await client.run(
          "e",
          `LISTRIGHTS "Shared Folders/team@example.com/INBOX" ${ann.address}`
        )
      )
    ).toBe(noPerm("e"));
    await client.close();
  });

  test("a reader of a Shared Account writes only their own \\Seen", async () => {
    const client = await login(ann);
    const selected = await client.run(
      "a",
      'SELECT "Shared Folders/team@example.com/INBOX"'
    );
    expect(selected).toContain(
      "* OK [PERMANENTFLAGS (\\Seen)] Flags permitted"
    );
    expect(tagged(selected)).toBe("a OK [READ-WRITE] SELECT completed");
    expect(tagged(await client.run("b", "STORE 1 +FLAGS (\\Deleted)"))).toBe(
      noPerm("b")
    );
    expect(await client.run("c", "STORE 1 +FLAGS (\\Seen)")).toEqual([
      "* 1 FETCH (FLAGS (\\Flagged \\Seen))",
      "c OK STORE completed",
    ]);
    expect(
      tagged(
        await client.run("d", 'CREATE "Shared Folders/team@example.com/x"')
      )
    ).toBe(noPerm("d"));
    expect(
      await client.run("e", 'MYRIGHTS "Shared Folders/team@example.com/INBOX"')
    ).toEqual([
      '* MYRIGHTS "Shared Folders/team@example.com/INBOX" lrs',
      "e OK MYRIGHTS completed",
    ]);
    await client.close();
  });

  test("an admin of a Shared Account reads its ACL and quota", async () => {
    const client = await login(olive);
    const name = '"Shared Folders/team@example.com/INBOX"';
    // Each Grant holder with their Role's rights, as their MYRIGHTS shows them: no `x` on INBOX.
    expect(await client.run("a", `GETACL ${name}`)).toEqual([
      `* ACL ${name} "${ann.address}" lrs "${bob.address}" lrswipktecd "kit@example.com" lrswipktecd "${olive.address}" lrswipkteacd`,
      "a OK GETACL completed",
    ]);
    // A Grant is not a share: the holder's identifier still lists what a share may give.
    expect(await client.run("a2", `LISTRIGHTS ${name} ${bob.address}`)).toEqual(
      [
        `* LISTRIGHTS ${name} "${bob.address}" "" lr s w i k x te`,
        "a2 OK LISTRIGHTS completed",
      ]
    );
    expect(await client.run("b", `LISTRIGHTS ${name} ${ann.address}`)).toEqual([
      `* LISTRIGHTS ${name} "${ann.address}" "" lr s w i k x te`,
      "b OK LISTRIGHTS completed",
    ]);
    const root = await client.run("c", `GETQUOTAROOT ${name}`);
    expect(root[0]).toBe(
      `* QUOTAROOT ${name} "Shared Folders/team@example.com"`
    );
    expect(root[1]).toMatch(
      /^\* QUOTA "Shared Folders\/team@example\.com" \(STORAGE \d+ \d+\)$/u
    );
    await client.close();
  });

  test("a Mailbox sharee reads the shared Mailbox and writes only their own \\Seen", async () => {
    const client = await login(bob);
    const name = '"Other Users/olive@example.com/Family"';
    const selected = await client.run("a", `SELECT ${name}`);
    expect(selected).toContain("* 1 EXISTS");
    expect(selected).toContain(
      "* OK [PERMANENTFLAGS (\\Seen)] Flags permitted"
    );
    expect(tagged(selected)).toBe("a OK [READ-WRITE] SELECT completed");
    // The body streams from the owner's objects.
    const fetched = await client.run("b", "FETCH 1 (FLAGS BODY.PEEK[])");
    expect(fetched[0]).toMatch(/^\* 1 FETCH \(FLAGS \(\) BODY\[\] \{\d+\}/u);
    expect(fetched[0]).toContain("hello 2");
    const refused = async (tag: string, command: string) =>
      expect(tagged(await client.run(tag, command))).toBe(noPerm(tag));
    await refused("c", "STORE 1 +FLAGS (\\Flagged)");
    await refused("d", "STORE 1 +FLAGS (\\Deleted)");
    await refused("e", "EXPUNGE");
    await refused("f", `CREATE "Other Users/olive@example.com/Family/x"`);
    await refused("g", `RENAME ${name} "Other Users/olive@example.com/Kin"`);
    await refused("h", `DELETE ${name}`);
    await refused("i", `GETACL ${name}`);
    await refused("i2", `SETACL ${name} ${ann.address} lrs`);
    await refused("i3", `DELETEACL ${name} ${ann.address}`);
    client.write(`j APPEND ${name} {5}\r\n`);
    expect(await client.line()).toBe(noPerm("j"));
    expect(await client.run("k", "STORE 1 +FLAGS (\\Seen)")).toEqual([
      "* 1 FETCH (FLAGS (\\Seen))",
      "k OK STORE completed",
    ]);
    expect(await client.run("l", `MYRIGHTS ${name}`)).toEqual([
      `* MYRIGHTS ${name} lrs`,
      "l OK MYRIGHTS completed",
    ]);
    // The owner's storage is no data a share gives.
    expect(await client.run("m", `GETQUOTAROOT ${name}`)).toEqual([
      `* QUOTAROOT ${name}`,
      "m OK GETQUOTAROOT completed",
    ]);
    // Olive's other Mailboxes do not exist for Bob.
    expect(
      tagged(
        await client.run("n", 'SELECT "Other Users/olive@example.com/INBOX"')
      )
    ).toBe("n NO [NONEXISTENT] No such mailbox");
    await client.close();
    // Bob's \Seen is his own.
    const owner = await login(olive);
    expect(await owner.run("o", "STATUS Family (UNSEEN)")).toEqual([
      '* STATUS "Family" (UNSEEN 1)',
      "o OK STATUS completed",
    ]);
    await owner.close();
  });

  test("the owner's GETACL names each sharee", async () => {
    const client = await login(olive);
    expect(await client.run("a", "GETACL Family")).toEqual([
      // The owner, each Grant holder on her Account (readers, from the tests above), each sharee.
      `* ACL "Family" "${olive.address}" lrswipkxteacd "cara@example.com" lrs "erin@example.com" lrs "gina@example.com" lrs "${bob.address}" lrs`,
      "a OK GETACL completed",
    ]);
    expect(await client.run("b", `LISTRIGHTS Family ${bob.address}`)).toEqual([
      `* LISTRIGHTS "Family" "${bob.address}" "" lr s w i k x te`,
      "b OK LISTRIGHTS completed",
    ]);
    // In any case, as SETACL takes it: no share names `anyone`.
    expect(await client.run("c", "LISTRIGHTS Family ANYONE")).toEqual([
      '* LISTRIGHTS "Family" "ANYONE" ""',
      "c OK LISTRIGHTS completed",
    ]);
    await client.close();
  });
});

describe("IDLE", () => {
  test("a sharee idling in a shared Mailbox hears the owner's flag change", async () => {
    const client = await login(bob);
    await client.run("a", 'SELECT "Other Users/olive@example.com/Family"');
    client.write("b IDLE\r\n");
    expect(await client.line()).toBe("+ idling");
    const [[, found]] = (await jmap(olive, [
      [
        "Email/query",
        { accountId: olive.accountId, filter: { inMailbox: family } },
        "q",
      ],
    ])) as [[string, { ids: string[] }]];
    const [id = ""] = found.ids;
    await jmap(olive, [
      [
        "Email/set",
        {
          accountId: olive.accountId,
          update: { [id]: { "keywords/$flagged": true } },
        },
        "f",
      ],
    ]);
    // Bob's own \Seen beside the owner's \Flagged.
    expect(await client.line()).toBe(
      "* 1 FETCH (UID 1 FLAGS (\\Flagged \\Seen))"
    );
    client.write("DONE\r\n");
    expect(await client.until("b ")).toEqual(["b OK IDLE completed"]);
    await client.close();
  });
});

describe("IDLE beside unshared Mailboxes", () => {
  test("a sharee idling hears nothing of the owner's change to a Mailbox not shared", async () => {
    const inbox = await inAccount(olive.accountId, (store) =>
      store.mailboxIdByRole("inbox")
    );
    const hidden = await deliver(olive.accountId, inbox, 40);
    const client = await login(bob);
    await client.run("a", 'SELECT "Other Users/olive@example.com/Family"');
    client.write("b IDLE\r\n");
    expect(await client.line()).toBe("+ idling");
    await jmap(olive, [
      [
        "Email/set",
        {
          accountId: olive.accountId,
          update: { [hidden]: { "keywords/$flagged": true } },
        },
        "f",
      ],
    ]);
    await scheduler.wait(300);
    client.write("DONE\r\n");
    expect(await client.until("b ")).toEqual(["b OK IDLE completed"]);
    await client.close();
  });
});

/** The STORAGE usage a QUOTA line shows. */
const usedKib = (lines: string[]) =>
  Number(/STORAGE (?<used>\d+) /u.exec(lines[0] ?? "")?.groups?.used);

const EPOCH = "SELECT value AS n FROM meta WHERE key = 'epoch'";

/** One number an Account's database answers. */
const sql = (accountId: string, query: string) =>
  runInDurableObject(
    accountStub(accountId),
    (_instance: Account, state) =>
      state.storage.sql.exec<{ n: number }>(query).one().n
  );

/** A new User with a Mailbox of Olive's shared with them; its id. */
const sharee = async (local: string, folder: string) => {
  const who = await user(local);
  const id = await mailbox(olive, folder);
  await deliver(olive.accountId, id, 50 + folder.length);
  await shareFolder(olive, id, who);
  return { id, who };
};

/** Bulwark's folder dialog taking a share back, and the jobs that tell the Directory. */
const unshare = async (mailboxId: string, from: Login) => {
  await jmap(
    olive,
    [
      [
        "Mailbox/set",
        {
          accountId: olive.accountId,
          update: { [mailboxId]: { [`shareWith/${from.accountId}`]: null } },
        },
        "0",
      ],
    ],
    [CORE, MAIL, MAIL_SHARE]
  );
  await runInDurableObject(accountStub(olive.accountId), (instance: Account) =>
    instance.alarm?.()
  );
};

describe("revocation", () => {
  test("a Grant revoked while its Shared Account's Mailbox is selected ends the session", async () => {
    const carl = await user("carl");
    await inDirectory((store) =>
      store.grant(carl.userId, team, "reader").unwrap()
    );
    const client = await login(carl);
    await client.run("a", 'SELECT "Shared Folders/team@example.com/INBOX"');
    await inDirectory((store) => store.revoke(carl.userId, team).unwrap());
    forgetCredentials(bindings);
    expect(await client.run("b", "NOOP")).toEqual(["* BYE Access revoked"]);
    // A new session lists no Shared Folders, and the old name is no Mailbox.
    const again = await login(carl);
    expect(await list(again, "*")).not.toContainEqual(
      expect.stringContaining("Shared Folders")
    );
    expect(
      tagged(
        await again.run("c", 'SELECT "Shared Folders/team@example.com/INBOX"')
      )
    ).toBe("c NO [NONEXISTENT] No such mailbox");
    await again.close();
  });

  test("a share edge unsubscribed, or its last share revoked, while selected ends the session", async () => {
    const { id, who: dora } = await sharee("dora", "D-only");
    const name = '"Other Users/olive@example.com/D-only"';
    const client = await login(dora);
    await client.run("a", `SELECT ${name}`);
    await inDirectory((store) =>
      store
        .setShareEdge(olive.accountId, dora.accountId, {
          kinds: ["Mailbox"],
          subscribed: false,
        })
        .unwrap()
    );
    forgetCredentials(bindings);
    expect(await client.run("b", "NOOP")).toEqual(["* BYE Access revoked"]);
    // Unsubscribed, the Account is neither listed nor selectable.
    const unlisted = await login(dora);
    expect(await list(unlisted, "Other Users/*")).toEqual([]);
    expect(tagged(await unlisted.run("c", `SELECT ${name}`))).toBe(
      "c NO [NONEXISTENT] No such mailbox"
    );
    await unlisted.close();
    await inDirectory((store) =>
      store
        .setShareEdge(olive.accountId, dora.accountId, {
          kinds: ["Mailbox"],
          subscribed: true,
        })
        .unwrap()
    );
    const selected = await login(dora);
    await selected.run("d", `SELECT ${name}`);
    await unshare(id, dora);
    forgetCredentials(bindings);
    expect(await selected.run("e", "NOOP")).toEqual(["* BYE Access revoked"]);
  });

  test("one share revoked with others left: no data from it, and its stale name is no Mailbox", async () => {
    const { id: kept, who: eve } = await sharee("eve", "E-kept");
    const gone = await mailbox(olive, "E-gone");
    await deliver(olive.accountId, gone, 61);
    await shareFolder(olive, gone, eve);
    const client = await login(eve);
    expect(await list(client, "Other Users/*")).toHaveLength(3);
    await client.run("a", 'SELECT "Other Users/olive@example.com/E-gone"');
    await unshare(gone, eve);
    forgetCredentials(bindings);
    expect(await client.run("b", "FETCH 1 (FLAGS)")).toEqual([
      "b OK FETCH completed",
    ]);
    expect(await client.run("c", "NOOP")).toEqual(["* BYE Mailbox deleted"]);
    const again = await login(eve);
    await again.run("d", 'SELECT "Other Users/olive@example.com/E-kept"');
    // The map still holds the name until it is read again: the Account answers it as missing.
    expect(
      tagged(
        await again.run("e", 'SELECT "Other Users/olive@example.com/E-kept"')
      )
    ).toBe("e OK [READ-WRITE] SELECT completed");
    expect(await list(again, "Other Users/*")).toEqual([
      '* LIST (\\Noselect \\HasChildren) "/" "Other Users/olive@example.com"',
      '* LIST (\\HasNoChildren) "/" "Other Users/olive@example.com/E-kept"',
    ]);
    await again.close();
    expect(kept).not.toBe(gone);
  });
});

describe("the rest of the shared reads and writes", () => {
  test("a label clash with an Account named like the suffix gives three distinct levels", async () => {
    const fred = await user("fred");
    const accounts = await inDirectory((store) => store.listAccounts());
    const ops = accounts
      .filter((a) => a.name === "ops")
      .map((a) => a.id)
      .toSorted();
    const tricky = await sharedAccount(`ops (${ops[0]?.slice(0, 6)})`);
    await inDirectory((store) => {
      for (const id of [...ops, tricky]) {
        store.grant(fred.userId, id, "reader").unwrap();
      }
    });
    const client = await login(fred);
    const levels = await list(client, "Shared Folders/%");
    expect(levels).toEqual(
      [
        `* LIST (\\Noselect \\HasChildren) "/" "Shared Folders/ops (${ops[0]})"`,
        `* LIST (\\Noselect \\HasChildren) "/" "Shared Folders/ops (${ops[1]?.slice(0, 6)})"`,
        `* LIST (\\Noselect \\HasChildren) "/" "Shared Folders/ops (${ops[0]?.slice(0, 6)})"`,
      ].toSorted()
    );
    await client.close();
  });

  test("a sharee's GETQUOTA of the owner's root is NO", async () => {
    const client = await login(bob);
    await client.run("a", 'LIST "" "*"');
    expect(
      tagged(await client.run("b", 'GETQUOTA "Other Users/olive@example.com"'))
    ).toBe("b NO [NONEXISTENT] No such quota root");
    await client.close();
  });

  test("a member's APPEND lands in the Shared Account and its quota; a reader's is refused before the literal", async () => {
    const root = '"Shared Folders/team@example.com"';
    // Large enough to move the usage by whole KiB.
    const raw = `Subject: into the team\r\n\r\n${"hello team\r\n".repeat(1000)}`;
    const client = await login(bob);
    const before = await client.run("a", `GETQUOTA ${root}`);
    client.write(`b APPEND ${root.slice(0, -1)}/INBOX" {${raw.length}}\r\n`);
    expect(await client.line()).toMatch(/^\+ /u);
    client.write(`${raw}\r\n`);
    expect(tagged(await client.until("b "))).toMatch(
      /^b OK \[APPENDUID \d+ \d+\] APPEND completed$/u
    );
    const after = await client.run("c", `GETQUOTA ${root}`);
    expect(usedKib(after)).toBeGreaterThan(usedKib(before));
    expect(
      await sql(
        team,
        "SELECT count(*) AS n FROM emails WHERE subject = 'into the team'"
      )
    ).toBe(1);
    const listed = await bindings.MAIL.list({ prefix: `acct/${team}/up/` });
    expect(listed.objects).toHaveLength(0);
    await client.close();
    const reader = await login(ann);
    reader.write(`d APPEND ${root.slice(0, -1)}/INBOX" {${raw.length}}\r\n`);
    expect(await reader.line()).toBe(noPerm("d"));
    await reader.close();
  });

  test("a sharee's MOVE is NOPERM and their CLOSE expunges nothing", async () => {
    const owner = await login(olive);
    await owner.run("a", "SELECT Family");
    await owner.run("b", "STORE 1 +FLAGS.SILENT (\\Deleted)");
    // DELETED-STORAGE in KiB, rounded up, whatever the revision (RFC 9208 §5.1).
    expect(await owner.run("b2", "STATUS Family (DELETED-STORAGE)")).toEqual([
      '* STATUS "Family" (DELETED-STORAGE 1)',
      "b2 OK STATUS completed",
    ]);
    const client = await login(bob);
    await client.run("c", 'SELECT "Other Users/olive@example.com/Family"');
    expect(
      tagged(
        await client.run("d", 'MOVE 1 "Other Users/olive@example.com/Alpha"')
      )
    ).toBe(noPerm("d"));
    expect(await client.run("e", "CLOSE")).toEqual(["e OK CLOSE completed"]);
    await client.close();
    await owner.run("f", "UNSELECT");
    expect(await owner.run("g", "STATUS Family (MESSAGES)")).toEqual([
      '* STATUS "Family" (MESSAGES 1)',
      "g OK STATUS completed",
    ]);
    await owner.run("h", "SELECT Family");
    await owner.run("i", "STORE 1 -FLAGS.SILENT (\\Deleted)");
    await owner.close();
  });

  test("LIST-STATUS across Accounts: each MAILBOXID carries its own Account and Epoch", async () => {
    const personalInbox = await inAccount(bob.accountId, (store) =>
      store.mailboxIdByRole("inbox")
    );
    const client = await login(bob);
    const lines = await client.run(
      "a",
      'LIST "" (INBOX "Shared Folders/team@example.com/INBOX") RETURN (STATUS (MESSAGES MAILBOXID))'
    );
    const ids = lines.flatMap((l) => {
      const found = /MAILBOXID \((?<id>[^)]+)\)/u.exec(l)?.groups?.id;
      return found ? [found] : [];
    });
    expect(ids.toSorted()).toEqual(
      [
        `M${bob.accountId}_${await sql(bob.accountId, EPOCH)}_${personalInbox}`,
        `M${team}_${await sql(team, EPOCH)}_${teamInbox}`,
      ].toSorted()
    );
    expect(
      await client.run(
        "b",
        'STATUS "Shared Folders/team@example.com/INBOX" (MAILBOXID)'
      )
    ).toEqual([
      `* STATUS "Shared Folders/team@example.com/INBOX" (MAILBOXID (M${team}_${await sql(team, EPOCH)}_${teamInbox}))`,
      "b OK STATUS completed",
    ]);
    await client.close();
  });
});

describe("shared names under IMAP4rev2", () => {
  test("an Account's level and its Mailboxes render in UTF-8, and resolve by that rendering", async () => {
    const { who: hana } = await sharee("hana", "Größe");
    const client = await login(hana);
    expect(await list(client, "Other Users/*")).toEqual([
      '* LIST (\\Noselect \\HasChildren) "/" "Other Users/olive@example.com"',
      '* LIST (\\HasNoChildren) "/" "Other Users/olive@example.com/Gr&APYA3w-e"',
    ]);
    expect(await client.run("a", "ENABLE IMAP4rev2")).toEqual([
      "* ENABLED IMAP4rev2",
      "a OK ENABLE completed",
    ]);
    expect(await list(client, "Other Users/*")).toEqual([
      '* LIST (\\Noselect \\HasChildren) "/" "Other Users/olive@example.com"',
      '* LIST (\\HasNoChildren) "/" "Other Users/olive@example.com/Größe"',
    ]);
    const selected = await client.run(
      "b",
      'SELECT "Other Users/olive@example.com/Größe"'
    );
    expect(tagged(selected)).toBe("b OK [READ-WRITE] SELECT completed");
    // A sharee's STATUS DELETED and DELETED-STORAGE, of what they see.
    expect(
      await client.run(
        "c",
        'STATUS "Other Users/olive@example.com/Größe" (DELETED DELETED-STORAGE)'
      )
    ).toEqual([
      '* STATUS "Other Users/olive@example.com/Größe" (DELETED 0 DELETED-STORAGE 0)',
      "c OK STATUS completed",
    ]);
    await client.close();
  });
});

describe("a Mailbox share with maySetKeywords (ADR 0057)", () => {
  test("the sharee STOREs flags but \\Deleted; MYRIGHTS shows w and the owner sees the flag", async () => {
    const { id, who: kim } = await sharee("kim", "Flag notes");
    await shareFolder(olive, id, kim, {
      ...MAILBOX_READ,
      maySetKeywords: true,
    });
    const client = await login(kim);
    const name = '"Other Users/olive@example.com/Flag notes"';
    const selected = await client.run("a", `SELECT ${name}`);
    expect(selected.find((line) => line.includes("[PERMANENTFLAGS"))).toContain(
      "\\Flagged"
    );
    expect(tagged(selected)).toBe("a OK [READ-WRITE] SELECT completed");
    expect(await client.run("b", "STORE 1 +FLAGS (\\Flagged)")).toEqual([
      "* 1 FETCH (FLAGS (\\Flagged))",
      "b OK STORE completed",
    ]);
    // \Deleted needs `t`, which this share does not give.
    expect(tagged(await client.run("c", "STORE 1 +FLAGS (\\Deleted)"))).toBe(
      noPerm("c")
    );
    expect(await client.run("d", `MYRIGHTS ${name}`)).toEqual([
      `* MYRIGHTS ${name} lrsw`,
      "d OK MYRIGHTS completed",
    ]);
    await client.close();
    const owner = await login(olive);
    await owner.run("e", 'SELECT "Flag notes"');
    expect(await owner.run("f", "FETCH 1 FLAGS")).toEqual([
      "* 1 FETCH (FLAGS (\\Flagged))",
      "f OK FETCH completed",
    ]);
    await owner.close();
  });

  test("an Email also in a Mailbox shared to read alone is flagged through neither IMAP nor JMAP (D1)", async () => {
    const lia = await user("lia");
    const both = await mailbox(olive, "Keyed both");
    const readOnly = await mailbox(olive, "Read both");
    await shareFolder(olive, both, lia, {
      ...MAILBOX_READ,
      maySetKeywords: true,
    });
    await shareFolder(olive, readOnly, lia);
    // One Email in both Mailboxes, then one in the keyed Mailbox alone.
    const shared = await deliver(olive.accountId, both, 91);
    await inAccount(olive.accountId, (store) =>
      store.setMailboxes(shared, [both, readOnly], "system").unwrap()
    );
    await deliver(olive.accountId, both, 92);
    const client = await login(lia);
    const selected = await client.run(
      "a",
      'SELECT "Other Users/olive@example.com/Keyed both"'
    );
    expect(tagged(selected)).toBe("a OK [READ-WRITE] SELECT completed");
    expect(tagged(await client.run("b", "STORE 1 +FLAGS (\\Flagged)"))).toBe(
      noPerm("b")
    );
    // The page is refused whole: the message the share does let her flag is left too.
    expect(tagged(await client.run("c", "STORE 1:2 +FLAGS (\\Flagged)"))).toBe(
      noPerm("c")
    );
    expect(await client.run("d", "STORE 2 +FLAGS (\\Flagged)")).toEqual([
      "* 2 FETCH (FLAGS (\\Flagged))",
      "d OK STORE completed",
    ]);
    // Her own \Seen needs `s` on one of them, which both give.
    expect(tagged(await client.run("e", "STORE 1 +FLAGS (\\Seen)"))).toBe(
      "e OK STORE completed"
    );
    await client.close();
    const [set] = await jmap(lia, [
      [
        "Email/set",
        {
          accountId: olive.accountId,
          update: { [shared]: { "keywords/$flagged": true } },
        },
        "0",
      ],
    ]);
    expect((set as unknown[] | undefined)?.[1]).toMatchObject({
      notUpdated: { [shared]: { type: "forbidden" } },
    });
    expect(
      await inAccount(olive.accountId, (store) => store.getEmail(shared))
    ).toHaveProperty("keywords", []);
  });

  test("a share of l r w flags but never marks read: READ-WRITE, PERMANENTFLAGS without \\Seen or \\Deleted", async () => {
    const { id, who: max } = await sharee("max", "Flags without seen");
    await shareFolder(olive, id, max, {
      ...MAILBOX_READ,
      maySetKeywords: true,
      maySetSeen: false,
    });
    const client = await login(max);
    const name = '"Other Users/olive@example.com/Flags without seen"';
    const selected = await client.run("a", `SELECT ${name}`);
    expect(selected).toContain(
      "* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Draft $Forwarded $Junk $NotJunk $MDNSent \\*)] Flags permitted"
    );
    expect(tagged(selected)).toBe("a OK [READ-WRITE] SELECT completed");
    expect(tagged(await client.run("b", "STORE 1 +FLAGS (\\Seen)"))).toBe(
      noPerm("b")
    );
    expect(await client.run("c", "STORE 1 +FLAGS (\\Answered)")).toEqual([
      "* 1 FETCH (FLAGS (\\Answered))",
      "c OK STORE completed",
    ]);
    // A body read without PEEK sets no \Seen she cannot set.
    const fetched = await client.run("d", "FETCH 1 BODY[]");
    expect(tagged(fetched)).toBe("d OK FETCH completed");
    expect(await client.run("e", "FETCH 1 FLAGS")).toEqual([
      "* 1 FETCH (FLAGS (\\Answered))",
      "e OK FETCH completed",
    ]);
    expect(await client.run("f", `MYRIGHTS ${name}`)).toEqual([
      `* MYRIGHTS ${name} lrw`,
      "f OK MYRIGHTS completed",
    ]);
    await client.close();
  });

  test("an Email also in a Mailbox not shared is flagged through the keyed one, its other Membership left", async () => {
    const noa = await user("noa");
    const id = await mailbox(olive, "Keyed with private");
    const hidden = await mailbox(olive, "Private beside");
    await shareFolder(olive, id, noa, {
      ...MAILBOX_READ,
      maySetKeywords: true,
    });
    const emailId = await deliver(olive.accountId, id, 96);
    await inAccount(olive.accountId, (store) =>
      store.setMailboxes(emailId, [id, hidden], "system").unwrap()
    );
    const client = await login(noa);
    await client.run(
      "a",
      'SELECT "Other Users/olive@example.com/Keyed with private"'
    );
    expect(await client.run("b", "STORE 1 +FLAGS (\\Flagged)")).toEqual([
      "* 1 FETCH (FLAGS (\\Flagged))",
      "b OK STORE completed",
    ]);
    await client.close();
    const email = await inAccount(olive.accountId, (store) =>
      store.getEmail(emailId)
    );
    expect(email).toMatchObject({ keywords: ["$flagged"] });
    expect(email?.mailboxIds.toSorted()).toEqual([id, hidden].toSorted());
  });

  test("STORE FLAGS by a sharee needs w on every Mailbox only where it changes a shared Keyword", async () => {
    const rio = await user("rio");
    const keyed = await mailbox(olive, "Replace keyed");
    const readOnly = await mailbox(olive, "Replace read");
    await shareFolder(olive, keyed, rio, {
      ...MAILBOX_READ,
      maySetKeywords: true,
    });
    await shareFolder(olive, readOnly, rio);
    const shared = await deliver(olive.accountId, keyed, 93);
    await inAccount(olive.accountId, (store) =>
      store.setMailboxes(shared, [keyed, readOnly], "system").unwrap()
    );
    const client = await login(rio);
    await client.run(
      "a",
      'SELECT "Other Users/olive@example.com/Replace keyed"'
    );
    // No shared Keyword on it, none set: her own \Seen alone, as Email/set's whole keywords.
    expect(await client.run("b", "STORE 1 FLAGS (\\Seen)")).toEqual([
      "* 1 FETCH (FLAGS (\\Seen))",
      "b OK STORE completed",
    ]);
    expect(
      tagged(await client.run("c", "STORE 1 FLAGS (\\Seen \\Flagged)"))
    ).toBe(noPerm("c"));
    await inAccount(olive.accountId, (store) =>
      store.updateEmail(shared, { addKeywords: ["$flagged"] }, "jmap").unwrap()
    );
    // Dropping the owner's \Flagged is a shared change; keeping it is not.
    expect(tagged(await client.run("d", "STORE 1 FLAGS (\\Seen)"))).toBe(
      noPerm("d")
    );
    expect(tagged(await client.run("e", "STORE 1 FLAGS (\\Flagged)"))).toBe(
      "e OK STORE completed"
    );
    expect(await client.run("f", "FETCH 1 FLAGS")).toEqual([
      "* 1 FETCH (FLAGS (\\Flagged))",
      "f OK FETCH completed",
    ]);
    await client.close();
  });

  test("a STORE past one page is refused by the page: the pages before it stay written", async () => {
    const pia = await user("pia");
    const paged = await mailbox(olive, "Paged keyed");
    const readOnly = await mailbox(olive, "Paged read");
    await shareFolder(olive, paged, pia, {
      ...MAILBOX_READ,
      maySetKeywords: true,
    });
    await shareFolder(olive, readOnly, pia);
    const last = await inAccount(olive.accountId, (store) => {
      const ids = Array.from(
        { length: FETCH_META_PAGE + 1 },
        (_, n) =>
          store
            .deliver(
              {
                ...record(),
                blobHash: `paged${n}`,
                messageId: [`p${n}@example.org`],
              },
              { keywords: [], mailboxIds: [paged] }
            )
            .unwrap().emailId
      );
      return ids.at(-1) ?? "";
    });
    // The message on the second page is also in a Mailbox she reads alone.
    await inAccount(olive.accountId, (store) =>
      store.setMailboxes(last, [paged, readOnly], "system").unwrap()
    );
    const client = await login(pia);
    await client.run("a", 'SELECT "Other Users/olive@example.com/Paged keyed"');
    const stored = await client.run(
      "b",
      `STORE 1:${FETCH_META_PAGE + 1} +FLAGS.SILENT (\\Flagged)`
    );
    expect(stored).toEqual([noPerm("b")]);
    expect(await client.run("c", `FETCH ${FETCH_META_PAGE}:* FLAGS`)).toEqual([
      `* ${FETCH_META_PAGE} FETCH (FLAGS (\\Flagged))`,
      `* ${FETCH_META_PAGE + 1} FETCH (FLAGS ())`,
      "c OK FETCH completed",
    ]);
    await client.close();
  });

  test("a message UNCHANGEDSINCE leaves alone needs no w: it is named in [MODIFIED], the others stored", async () => {
    const uma = await user("uma");
    const keyed = await mailbox(olive, "Unchanged keyed");
    const readOnly = await mailbox(olive, "Unchanged read");
    await shareFolder(olive, keyed, uma, {
      ...MAILBOX_READ,
      maySetKeywords: true,
    });
    await shareFolder(olive, readOnly, uma);
    await deliver(olive.accountId, keyed, 94);
    const shared = await deliver(olive.accountId, keyed, 95);
    await inAccount(olive.accountId, (store) =>
      store.setMailboxes(shared, [keyed, readOnly], "system").unwrap()
    );
    const client = await login(uma);
    const selected = await client.run(
      "a",
      'SELECT "Other Users/olive@example.com/Unchanged keyed"'
    );
    const since = highestModseq(selected);
    // The owner changes the message she could not flag after the client last saw it.
    await inAccount(olive.accountId, (store) =>
      store.updateEmail(shared, { addKeywords: ["$answered"] }, "jmap").unwrap()
    );
    const stored = await client.run(
      "b",
      `STORE 1:2 (UNCHANGEDSINCE ${since}) +FLAGS (\\Flagged)`
    );
    expect(stored).toEqual([
      `* OK [HIGHESTMODSEQ ${since}] Highest`,
      expect.stringMatching(
        /^\* 1 FETCH \(FLAGS \(\\Flagged\) MODSEQ \(\d+\)\)$/u
      ),
      "b OK [MODIFIED 2] Conditional STORE failed",
    ]);
    await client.close();
  });

  test("a later page refused keeps the earlier pages' [MODIFIED] in the tagged NO, NOPERM untagged before it", async () => {
    const vic = await user("vic");
    const paged = await mailbox(olive, "Modified paged");
    const readOnly = await mailbox(olive, "Modified read");
    await shareFolder(olive, paged, vic, {
      ...MAILBOX_READ,
      maySetKeywords: true,
    });
    await shareFolder(olive, readOnly, vic);
    const ids = await inAccount(olive.accountId, (store) =>
      Array.from(
        { length: FETCH_META_PAGE + 1 },
        (_, n) =>
          store
            .deliver(
              {
                ...record(),
                blobHash: `modified${n}`,
                messageId: [`m${n}@example.org`],
              },
              { keywords: [], mailboxIds: [paged] }
            )
            .unwrap().emailId
      )
    );
    // The message on the second page is also in a Mailbox she reads alone.
    await inAccount(olive.accountId, (store) =>
      store.setMailboxes(ids.at(-1) ?? "", [paged, readOnly], "system").unwrap()
    );
    const client = await login(vic);
    const selected = await client.run(
      "a",
      'SELECT "Other Users/olive@example.com/Modified paged"'
    );
    const since = highestModseq(selected);
    await inAccount(olive.accountId, (store) =>
      store
        .updateEmail(ids[0] ?? "", { addKeywords: ["$answered"] }, "jmap")
        .unwrap()
    );
    const stored = await client.run(
      "b",
      `STORE 1:${FETCH_META_PAGE + 1} (UNCHANGEDSINCE ${since}) +FLAGS.SILENT (\\Flagged)`
    );
    // The first page's other messages are stored, each answered with its MODSEQ.
    expect(stored[0]).toBe(`* OK [HIGHESTMODSEQ ${since}] Highest`);
    expect(stored).toHaveLength(1 + FETCH_META_PAGE - 1 + 2);
    expect(stored.slice(-2)).toEqual([
      "* NO [NOPERM] Permission denied",
      "b NO [MODIFIED 1] Conditional STORE failed",
    ]);
    // Under CONDSTORE each FETCH answer carries its MODSEQ too.
    expect(
      await client.run("c", `FETCH 1:2,${FETCH_META_PAGE + 1} FLAGS`)
    ).toEqual([
      expect.stringMatching(/^\* 1 FETCH \(FLAGS \(\\Answered\) MODSEQ/u),
      expect.stringMatching(/^\* 2 FETCH \(FLAGS \(\\Flagged\) MODSEQ/u),
      expect.stringMatching(
        new RegExp(
          `^\\* ${FETCH_META_PAGE + 1} FETCH \\(FLAGS \\(\\) MODSEQ`,
          "u"
        )
      ),
      "c OK FETCH completed",
    ]);
    await client.close();
  });

  test("a message the Keyword cap leaves alone needs no w: it is named in NO [LIMIT], the others stored", async () => {
    const wes = await user("wes");
    const keyed = await mailbox(olive, "Capped keyed");
    const readOnly = await mailbox(olive, "Capped read");
    await shareFolder(olive, keyed, wes, {
      ...MAILBOX_READ,
      maySetKeywords: true,
    });
    await shareFolder(olive, readOnly, wes);
    await deliver(olive.accountId, keyed, 97);
    const full = await deliver(olive.accountId, keyed, 98);
    // The message she could not flag is also at the cap (MAX_KEYWORDS, 128 with `$seen`'s slot):
    // one Keyword more is refused.
    await inAccount(olive.accountId, (store) => {
      store.setMailboxes(full, [keyed, readOnly], "system").unwrap();
      store
        .updateEmail(
          full,
          {
            addKeywords: Array.from({ length: 127 }, (_, n) => `k${n}`),
          },
          "jmap"
        )
        .unwrap();
    });
    const client = await login(wes);
    await client.run(
      "a",
      'SELECT "Other Users/olive@example.com/Capped keyed"'
    );
    expect(await client.run("b", "STORE 1:2 +FLAGS (\\Flagged)")).toEqual([
      "* 1 FETCH (FLAGS (\\Flagged))",
      "b NO [LIMIT] Too many keywords on 2",
    ]);
    await client.close();
  });

  test("a refused page writes nothing: its keyed messages are rolled back, no MODSEQ, state or Bayes job moves", async () => {
    const xia = await user("xia");
    const keyed = await mailbox(olive, "Rollback keyed");
    const readOnly = await mailbox(olive, "Rollback read");
    await shareFolder(olive, keyed, xia, {
      ...MAILBOX_READ,
      maySetKeywords: true,
    });
    await shareFolder(olive, readOnly, xia);
    const keyedOnly = await deliver(olive.accountId, keyed, 99);
    const shared = await deliver(olive.accountId, keyed, 100);
    await inAccount(olive.accountId, (store) =>
      store.setMailboxes(shared, [keyed, readOnly], "system").unwrap()
    );
    const name = '"Other Users/olive@example.com/Rollback keyed"';
    const emailState = async () => {
      const [[, got]] = (await jmap(olive, [
        ["Email/get", { accountId: olive.accountId, ids: [] }, "0"],
      ])) as [[string, { state: string }]];
      return got.state;
    };
    const trainingJobs = () =>
      runInDurableObject(
        accountStub(olive.accountId),
        (_instance: Account, state) =>
          state.storage.sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM jobs WHERE kind = ?",
              BAYES_TRAIN_JOB
            )
            .one().n
      );
    const client = await login(xia);
    const since = highestModseq(await client.run("a", `SELECT ${name}`));
    const state = await emailState();
    const jobs = await trainingJobs();
    // Message 1 alone she may flag; message 2 refuses the page, $Junk included.
    expect(
      tagged(await client.run("b", "STORE 1:2 +FLAGS ($Junk \\Flagged)"))
    ).toBe(noPerm("b"));
    expect(highestModseq(await client.run("c", `SELECT ${name}`))).toBe(since);
    expect(await client.run("d", "FETCH 1:2 FLAGS")).toEqual([
      "* 1 FETCH (FLAGS ())",
      "* 2 FETCH (FLAGS ())",
      "d OK FETCH completed",
    ]);
    await client.close();
    expect(await emailState()).toBe(state);
    expect(await trainingJobs()).toBe(jobs);
    const emails = await inAccount(olive.accountId, (store) =>
      [keyedOnly, shared].map((id) => store.getEmail(id)?.keywords)
    );
    expect(emails).toEqual([[], []]);
  });
});

describe("a reader by Grant holding a Mailbox share with maySetKeywords (ADR 0031's union)", () => {
  test("IMAP and JMAP give the share's w where it covers every Mailbox of the Email", async () => {
    const rae = await user("rae");
    await inDirectory((store) =>
      store.grant(rae.userId, team, "reader").unwrap()
    );
    const [[, made]] = (await jmap(olive, [
      [
        "Mailbox/set",
        { accountId: team, create: { m: { name: "Desk", parentId: null } } },
        "0",
      ],
    ])) as [[string, { created: Record<string, { id: string }> }]];
    const desk = made.created.m?.id ?? "";
    await shareFolder(
      olive,
      desk,
      rae,
      { ...MAILBOX_READ, maySetKeywords: true },
      team
    );
    const alone = await deliver(team, desk, 94);
    const withInbox = await deliver(team, desk, 95);
    await inAccount(team, (store) =>
      store.setMailboxes(withInbox, [desk, teamInbox], "system").unwrap()
    );
    const client = await login(rae);
    const name = '"Shared Folders/team@example.com/Desk"';
    expect(await client.run("a", `MYRIGHTS ${name}`)).toEqual([
      `* MYRIGHTS ${name} lrsw`,
      "a OK MYRIGHTS completed",
    ]);
    expect(
      await client.run("b", 'MYRIGHTS "Shared Folders/team@example.com/INBOX"')
    ).toEqual([
      '* MYRIGHTS "Shared Folders/team@example.com/INBOX" lrs',
      "b OK MYRIGHTS completed",
    ]);
    const selected = await client.run("c", `SELECT ${name}`);
    expect(selected).toContain(
      "* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Draft \\Seen $Forwarded $Junk $NotJunk $MDNSent \\*)] Flags permitted"
    );
    expect(tagged(selected)).toBe("c OK [READ-WRITE] SELECT completed");
    expect(await client.run("d", "STORE 1 +FLAGS (\\Flagged)")).toEqual([
      "* 1 FETCH (FLAGS (\\Flagged))",
      "d OK STORE completed",
    ]);
    // The second is in INBOX too, where her Role gives no w and no share does.
    expect(tagged(await client.run("e", "STORE 2 +FLAGS (\\Flagged)"))).toBe(
      noPerm("e")
    );
    await client.close();
    // The admin's GETACL shows her once, with what her MYRIGHTS shows: the Role's and the share's.
    const admin = await login(olive);
    const [acl] = await admin.run("f", `GETACL ${name}`);
    expect(acl?.endsWith(` "${rae.address}" lrsw`)).toBe(true);
    expect(acl?.split(`"${rae.address}"`)).toHaveLength(2);
    await admin.close();
    const [rights, set] = await jmap(rae, [
      [
        "Mailbox/get",
        { accountId: team, ids: [desk], properties: ["myRights"] },
        "0",
      ],
      [
        "Email/set",
        {
          accountId: team,
          update: {
            [alone]: { "keywords/$answered": true },
            [withInbox]: { "keywords/$answered": true },
          },
        },
        "1",
      ],
    ]);
    expect(rights?.[1]).toMatchObject({
      list: [{ myRights: { maySetKeywords: true } }],
    });
    expect(set?.[1]).toMatchObject({
      notUpdated: { [withInbox]: { type: "forbidden" } },
      updated: { [alone]: null },
    });
    expect(
      await inAccount(team, (store) =>
        [alone, withInbox].map((id) => store.getEmail(id)?.keywords)
      )
    ).toEqual([["$answered", "$flagged"], []]);
  });
});

/** Bulwark's read preset with adding (`i`), and with removing too (`t e`). */
const MAILBOX_ADD = { ...MAILBOX_READ, mayAddItems: true };
const MAILBOX_MOVE = { ...MAILBOX_ADD, mayRemoveItems: true };

describe("a Mailbox share that adds and removes (ADR 0057 slice 3)", () => {
  test("STORE \\Deleted needs t, EXPUNGE e, COPY i on the target, MOVE t e on the source; the hidden Membership stays", async () => {
    const tess = await user("tess");
    const from = await mailbox(olive, "Move from");
    const to = await mailbox(olive, "Move to");
    const read = await mailbox(olive, "Move read");
    const hidden = await mailbox(olive, "Move private");
    await shareFolder(olive, from, tess, MAILBOX_MOVE);
    await shareFolder(olive, to, tess, MAILBOX_ADD);
    await shareFolder(olive, read, tess);
    const kept = await deliver(olive.accountId, from, 101);
    await inAccount(olive.accountId, (store) =>
      store.setMailboxes(kept, [from, hidden], "system").unwrap()
    );
    const moved = await deliver(olive.accountId, from, 102);
    const there = await deliver(olive.accountId, to, 103);
    const client = await login(tess);
    const source = '"Other Users/olive@example.com/Move from"';
    const target = '"Other Users/olive@example.com/Move to"';
    expect(await client.run("a", `MYRIGHTS ${source}`)).toEqual([
      `* MYRIGHTS ${source} lrsited`,
      "a OK MYRIGHTS completed",
    ]);
    expect(await client.run("a2", `MYRIGHTS ${target}`)).toEqual([
      `* MYRIGHTS ${target} lrsi`,
      "a2 OK MYRIGHTS completed",
    ]);
    const selected = await client.run("b", `SELECT ${source}`);
    expect(selected).toContain(
      "* OK [PERMANENTFLAGS (\\Deleted \\Seen)] Flags permitted"
    );
    expect(tagged(selected)).toBe("b OK [READ-WRITE] SELECT completed");
    expect(
      tagged(
        await client.run(
          "c",
          'COPY 2 "Other Users/olive@example.com/Move read"'
        )
      )
    ).toBe(noPerm("c"));
    expect(tagged(await client.run("d", `MOVE 2 ${target}`))).toMatch(/^d OK/u);
    expect(await client.run("e", "STORE 1 +FLAGS (\\Deleted)")).toEqual([
      "* 1 FETCH (FLAGS (\\Deleted))",
      "e OK STORE completed",
    ]);
    expect(await client.run("f", "EXPUNGE")).toEqual([
      "* 1 EXPUNGE",
      "f OK EXPUNGE completed",
    ]);
    // A share's `i` creates by APPEND too (slice 5); a COPY from another Account stays refused.
    client.write(`g APPEND ${source} {5}\r\n`);
    expect(await client.line()).toMatch(/^\+ /u);
    client.write("hello\r\n");
    expect(tagged(await client.until("g "))).toMatch(
      /^g OK \[APPENDUID \d+ \d+\] APPEND completed$/u
    );
    await client.run("h", `SELECT ${target}`);
    expect(tagged(await client.run("i", `MOVE 1 ${source}`))).toBe(noPerm("i"));
    expect(tagged(await client.run("j", `COPY 1 ${source}`))).toMatch(/^j OK/u);
    await client.close();
    expect(
      await inAccount(olive.accountId, (store) =>
        [kept, moved, there].map((id) =>
          store.getEmail(id)?.mailboxIds.toSorted()
        )
      )
    ).toEqual([[hidden], [to], [from, to].toSorted()]);
  });

  test("APPEND through a share (slice 5) needs i, keeps \\Seen the sharee's own and other flags to w, and counts against the owner's quota", async () => {
    const yan = await user("yan");
    const drafts = await mailbox(olive, "Yan drafts");
    const flags = await mailbox(olive, "Yan flags");
    await shareFolder(olive, drafts, yan, MAILBOX_ADD);
    await shareFolder(olive, flags, yan, {
      ...MAILBOX_ADD,
      maySetKeywords: true,
    });
    await shareFolder(olive, await mailbox(olive, "Yan reading"), yan);
    const client = await login(yan);
    const raw = "Subject: from yan\r\n\r\nhello\r\n";
    const append = async (tag: string, name: string) => {
      client.write(
        `${tag} APPEND "Other Users/olive@example.com/${name}" (\\Seen \\Flagged) {${raw.length}}\r\n`
      );
      const line = (await client.line()) ?? "";
      if (!line.startsWith("+ ")) {
        return line;
      }
      client.write(`${raw}\r\n`);
      return tagged(await client.until(`${tag} `));
    };
    expect(await append("a", "Yan drafts")).toMatch(
      /^a OK \[APPENDUID \d+ 1\] APPEND completed$/u
    );
    expect(await append("b", "Yan flags")).toMatch(
      /^b OK \[APPENDUID \d+ 1\] APPEND completed$/u
    );
    expect(await append("c", "Yan reading")).toBe(noPerm("c"));
    await client.run("d", 'SELECT "Other Users/olive@example.com/Yan drafts"');
    expect(await client.run("e", "FETCH 1 FLAGS")).toEqual([
      "* 1 FETCH (FLAGS (\\Seen))",
      "e OK FETCH completed",
    ]);
    await client.run("f", 'SELECT "Other Users/olive@example.com/Yan flags"');
    expect(await client.run("g", "FETCH 1 FLAGS")).toEqual([
      "* 1 FETCH (FLAGS (\\Flagged \\Seen))",
      "g OK FETCH completed",
    ]);
    // The owner's are unread: the sharee's \Seen is theirs; \Flagged only where w was held.
    expect(
      await inAccount(olive.accountId, (store) =>
        [drafts, flags].map(
          (id) => store.fetchMeta(id, [1], { kind: "owner" })?.page[0]?.keywords
        )
      )
    ).toEqual([[], ["$flagged"]]);
    const settings = await inAccount(olive.accountId, (store) =>
      store.settings()
    );
    await inAccount(olive.accountId, (store) =>
      store.writeSettings({ ...settings, quotaSoftBytes: 1 })
    );
    try {
      expect(await append("h", "Yan drafts")).toBe(
        "h NO [OVERQUOTA] Over quota"
      );
    } finally {
      await inAccount(olive.accountId, (store) =>
        store.writeSettings(settings)
      );
    }
    await client.close();
  });

  test("no share gives i on Trash (D2): MYRIGHTS lacks it and COPY there is refused", async () => {
    const una = await user("una");
    const id = await mailbox(olive, "Before trash");
    await shareFolder(olive, id, una, MAILBOX_MOVE);
    const trash = await inAccount(olive.accountId, (store) =>
      store.mailboxIdByRole("trash")
    );
    await shareFolder(olive, trash, una, MAILBOX_MOVE);
    await deliver(olive.accountId, id, 104);
    const client = await login(una);
    const bin = '"Other Users/olive@example.com/Trash"';
    expect(await client.run("a", `MYRIGHTS ${bin}`)).toEqual([
      `* MYRIGHTS ${bin} lrsted`,
      "a OK MYRIGHTS completed",
    ]);
    await client.run(
      "b",
      'SELECT "Other Users/olive@example.com/Before trash"'
    );
    expect(tagged(await client.run("c", `COPY 1 ${bin}`))).toBe(noPerm("c"));
    expect(tagged(await client.run("d", `MOVE 1 ${bin}`))).toBe(noPerm("d"));
    await client.close();
  });

  test("a reader by Grant moves by their Mailbox share's letters, and no further than their Role", async () => {
    const val = await user("val");
    await inDirectory((store) =>
      store.grant(val.userId, team, "reader").unwrap()
    );
    const [[, made]] = (await jmap(olive, [
      [
        "Mailbox/set",
        { accountId: team, create: { m: { name: "Tray", parentId: null } } },
        "0",
      ],
    ])) as [[string, { created: Record<string, { id: string }> }]];
    const tray = made.created.m?.id ?? "";
    await shareFolder(olive, tray, val, MAILBOX_MOVE, team);
    await deliver(team, tray, 105);
    await deliver(team, tray, 106);
    const client = await login(val);
    const name = '"Shared Folders/team@example.com/Tray"';
    await client.run("a", `SELECT ${name}`);
    // Her Role gives no `i` on INBOX, and no share does.
    expect(
      tagged(
        await client.run("b", 'MOVE 1 "Shared Folders/team@example.com/INBOX"')
      )
    ).toBe(noPerm("b"));
    expect(await client.run("c", "STORE 2 +FLAGS (\\Deleted)")).toEqual([
      "* 2 FETCH (FLAGS (\\Deleted))",
      "c OK STORE completed",
    ]);
    expect(await client.run("d", "EXPUNGE")).toEqual([
      "* 2 EXPUNGE",
      "d OK EXPUNGE completed",
    ]);
    await client.close();
  });
});

describe("a Mailbox share with mayCreateChild (ADR 0057 R8)", () => {
  test("the sharee CREATEs children, levels included, that the Account owns and shares as their parent", async () => {
    const { id, who: moe } = await sharee("moe", "Kids");
    await shareFolder(olive, id, moe, {
      ...MAILBOX_READ,
      mayCreateChild: true,
    });
    // A child Moe cannot see: it took his share when made, which Olive then took back.
    const hidden = await mailbox(olive, "Hidden", id);
    await unshare(hidden, moe);
    const client = await login(moe);
    const kids = '"Other Users/olive@example.com/Kids';
    expect(await client.run("a", `MYRIGHTS ${kids}"`)).toEqual([
      `* MYRIGHTS ${kids}" lrskc`,
      "a OK MYRIGHTS completed",
    ]);
    expect(tagged(await client.run("b", `CREATE ${kids}/School/2026"`))).toBe(
      "b OK CREATE completed"
    );
    expect(await client.run("c", `MYRIGHTS ${kids}/School/2026"`)).toEqual([
      `* MYRIGHTS ${kids}/School/2026" lrskc`,
      "c OK MYRIGHTS completed",
    ]);
    // A name a hidden sibling holds is taken, as a visible one's is.
    expect(tagged(await client.run("d", `CREATE ${kids}/Hidden"`))).toBe(
      "d NO [ALREADYEXISTS] Mailbox already exists"
    );
    expect(tagged(await client.run("e", `CREATE ${kids}/School"`))).toBe(
      "e NO [ALREADYEXISTS] Mailbox already exists"
    );
    // The top of the Account is the owner's; renaming and deleting need `x`, which this share lacks.
    expect(
      tagged(
        await client.run("f", 'CREATE "Other Users/olive@example.com/Mine"')
      )
    ).toBe(noPerm("f"));
    expect(
      tagged(await client.run("g", `RENAME ${kids}/School" ${kids}/Uni"`))
    ).toBe(noPerm("g"));
    expect(tagged(await client.run("h", `DELETE ${kids}/School/2026"`))).toBe(
      noPerm("h")
    );
    await client.close();
    // Olive owns them, shared with Moe as Kids is.
    const owner = await login(olive);
    expect(await list(owner, "Kids/*")).toEqual([
      '* LIST (\\HasNoChildren) "/" "Kids/Hidden"',
      '* LIST (\\HasChildren) "/" "Kids/School"',
      '* LIST (\\HasNoChildren) "/" "Kids/School/2026"',
    ]);
    await owner.close();
    const shares = await inAccount(olive.accountId, (store) => {
      const made = store
        .listMailboxes()
        .filter((m) => m.name === "School" || m.name === "2026");
      return made.map((m) => store.mailboxShares().get(m.id));
    });
    expect(shares).toEqual([
      new Map([[moe.accountId, "lrsk"]]),
      new Map([[moe.accountId, "lrsk"]]),
    ]);
  });

  test("each level a CREATE makes counts against the maker's share changes of the day", async () => {
    const { id, who: ike } = await sharee("ike", "Camp");
    await shareFolder(olive, id, ike, {
      ...MAILBOX_READ,
      mayCreateChild: true,
    });
    const counted = () =>
      sql(
        olive.accountId,
        `SELECT coalesce(sum(count), 0) AS n FROM share_change_counts WHERE userId = '${ike.userId}'`
      );
    const client = await login(ike);
    const camp = '"Other Users/olive@example.com/Camp';
    expect(tagged(await client.run("a", `CREATE ${camp}/A/B"`))).toBe(
      "a OK CREATE completed"
    );
    expect(await counted()).toBe(2);
    await runInDurableObject(
      accountStub(olive.accountId),
      (_instance: Account, state) => {
        state.storage.sql.exec(
          "UPDATE share_change_counts SET count = 99 WHERE userId = ?",
          ike.userId
        );
      }
    );
    // The first level takes the day's last change; the second is refused, and the first undone.
    expect(tagged(await client.run("b", `CREATE ${camp}/C/D"`))).toBe(
      "b NO [LIMIT] Too many share changes today"
    );
    expect(await list(client, `Other Users/olive@example.com/Camp/*`)).toEqual([
      `* LIST (\\HasChildren) "/" "Other Users/olive@example.com/Camp/A"`,
      `* LIST (\\HasNoChildren) "/" "Other Users/olive@example.com/Camp/A/B"`,
    ]);
    await client.close();
  });

  test("a share without mayCreateChild CREATEs nothing", async () => {
    const { who: ned } = await sharee("ned", "Plain");
    const client = await login(ned);
    expect(
      tagged(
        await client.run("a", 'CREATE "Other Users/olive@example.com/Plain/x"')
      )
    ).toBe(noPerm("a"));
    await client.close();
  });
});

/** A Mailbox's path of names from the top of its Account. */
const placed = (store: AccountStore, mailboxId: string) => {
  const all = store.listMailboxes();
  const path: string[] = [];
  let at = all.find((m) => m.id === mailboxId);
  while (at !== undefined) {
    path.unshift(at.name);
    const parent: string | null = at.parentId;
    at = all.find((m) => m.id === parent);
  }
  return path.join("/");
};

describe("a Mailbox share with mayRename and mayDelete (ADR 0057 R9)", () => {
  test("the sharee RENAMEs, moves and DELETEs; a hidden sibling or child answers as one they see, and a hidden Membership stays", async () => {
    const { id, who: ren } = await sharee("ren", "Trips");
    await shareFolder(olive, id, ren, {
      ...MAILBOX_READ,
      mayCreateChild: true,
      mayDelete: true,
      mayRemoveItems: true,
      mayRename: true,
    });
    // Old and Lone take Ren's share from Trips; Secret and Hidden took it, then lost it.
    const old = await mailbox(olive, "Old", id);
    const lone = await mailbox(olive, "Lone", id);
    await unshare(await mailbox(olive, "Secret", lone), ren);
    await unshare(await mailbox(olive, "Hidden", id), ren);
    const hidden = await mailbox(olive, "Ren private");
    const kept = await deliver(olive.accountId, old, 201);
    await inAccount(olive.accountId, (store) =>
      store.setMailboxes(kept, [old, hidden], "system").unwrap()
    );
    const gone = await deliver(olive.accountId, old, 202);
    const client = await login(ren);
    const trips = '"Other Users/olive@example.com/Trips';
    expect(await client.run("a", `MYRIGHTS ${trips}/Old"`)).toEqual([
      `* MYRIGHTS ${trips}/Old" lrskxtecd`,
      "a OK MYRIGHTS completed",
    ]);
    expect(
      tagged(await client.run("b", `RENAME ${trips}/Old" ${trips}/Older"`))
    ).toBe("b OK RENAME completed");
    // A name a hidden sibling holds is taken, as a visible one's is.
    for (const [tag, name] of [
      ["c", "Hidden"],
      ["d", "Lone"],
    ] as const) {
      expect(
        tagged(
          // oxlint-disable-next-line no-await-in-loop -- one command at a time
          await client.run(tag, `RENAME ${trips}/Older" ${trips}/${name}"`)
        )
      ).toBe(`${tag} NO [ALREADYEXISTS] Mailbox already exists`);
    }
    // The top of the Account is the owner's; under Lone, which gives k, it moves.
    expect(
      tagged(
        await client.run(
          "e",
          `RENAME ${trips}/Older" "Other Users/olive@example.com/Older"`
        )
      )
    ).toBe(noPerm("e"));
    // Trips, at the top, is renamed in place no more than moved there (ADR 0057 D14).
    expect(
      tagged(
        await client.run(
          "e2",
          `RENAME ${trips}" "Other Users/olive@example.com/Journeys"`
        )
      )
    ).toBe(noPerm("e2"));
    expect(
      tagged(
        await client.run("f", `RENAME ${trips}/Older" ${trips}/Lone/Older"`)
      )
    ).toBe("f OK RENAME completed");
    expect(
      tagged(
        await client.run("g", `RENAME ${trips}/Lone/Older" ${trips}/Older"`)
      )
    ).toBe("g OK RENAME completed");
    // Lone's only child is hidden, Trips's are seen: the same answer.
    expect(tagged(await client.run("h", `DELETE ${trips}/Lone"`))).toBe(
      "h NO [HASCHILDREN] Mailbox has children"
    );
    expect(tagged(await client.run("i", `DELETE ${trips}"`))).toBe(
      "i NO [HASCHILDREN] Mailbox has children"
    );
    expect(tagged(await client.run("j", `DELETE ${trips}/Older"`))).toBe(
      "j OK DELETE completed"
    );
    await client.close();
    // The Email also in a Mailbox Ren cannot see stays there; the other is gone.
    expect(
      await inAccount(olive.accountId, (store) => [
        store.getEmail(kept)?.mailboxIds,
        store.getEmail(gone),
        store.listMailboxes().some((m) => m.id === old),
      ])
    ).toEqual([[hidden], null, false]);
  });

  test("a share without mayRename and mayDelete RENAMEs and DELETEs nothing", async () => {
    const { id, who: sid } = await sharee("sid", "Fixed");
    await shareFolder(olive, id, sid, {
      ...MAILBOX_READ,
      mayCreateChild: true,
    });
    const kid = await mailbox(olive, "Kid", id);
    const client = await login(sid);
    const fixed = '"Other Users/olive@example.com/Fixed';
    expect(
      tagged(await client.run("a", `RENAME ${fixed}/Kid" ${fixed}/Other"`))
    ).toBe(noPerm("a"));
    // Refused before the levels above the new name are made: none is, and no share change spent.
    expect(
      tagged(await client.run("a2", `RENAME ${fixed}/Kid" ${fixed}/New/Kid"`))
    ).toBe(noPerm("a2"));
    expect(await list(client, "Other Users/olive@example.com/Fixed/*")).toEqual(
      ['* LIST (\\HasNoChildren) "/" "Other Users/olive@example.com/Fixed/Kid"']
    );
    expect(
      await sql(
        olive.accountId,
        `SELECT coalesce(sum(count), 0) AS n FROM share_change_counts WHERE userId = '${sid.userId}'`
      )
    ).toBe(0);
    expect(tagged(await client.run("b", `DELETE ${fixed}/Kid"`))).toBe(
      noPerm("b")
    );
    await client.close();
    expect(
      await inAccount(
        olive.accountId,
        (store) => store.listMailboxes().find((m) => m.id === kid)?.name
      )
    ).toBe("Kid");
  });

  test("a role Mailbox seen through a share is NO [CANNOT] to RENAME and DELETE, as the owner is answered", async () => {
    const ari = await user("ari");
    const archive = await inAccount(olive.accountId, (store) =>
      store.mailboxIdByRole("archive")
    );
    await shareFolder(olive, archive, ari, {
      ...MAILBOX_READ,
      mayCreateChild: true,
    });
    const client = await login(ari);
    const name = '"Other Users/olive@example.com/Archive"';
    expect(
      tagged(
        await client.run(
          "a",
          `RENAME ${name} "Other Users/olive@example.com/Archive 2"`
        )
      )
    ).toBe("a NO [CANNOT] Not possible");
    expect(tagged(await client.run("b", `DELETE ${name}`))).toBe(
      "b NO [CANNOT] Not possible"
    );
    // A Mailbox under it, made through the share, still wants the x the share lacks.
    expect(
      tagged(
        await client.run(
          "c",
          'CREATE "Other Users/olive@example.com/Archive/Kid"'
        )
      )
    ).toBe("c OK CREATE completed");
    expect(
      tagged(
        await client.run(
          "d",
          'DELETE "Other Users/olive@example.com/Archive/Kid"'
        )
      )
    ).toBe(noPerm("d"));
    await client.close();
  });

  test("a RENAME through shares makes the levels above its new name, for a sharee and a reader by Grant", async () => {
    const { id, who: ivo } = await sharee("ivo", "Nest");
    const both = {
      ...MAILBOX_READ,
      mayCreateChild: true,
      mayDelete: true,
      mayRename: true,
    };
    await shareFolder(olive, id, ivo, both);
    const kid = await mailbox(olive, "Kid", id);
    const client = await login(ivo);
    const nest = '"Other Users/olive@example.com/Nest';
    expect(
      tagged(await client.run("a", `RENAME ${nest}/Kid" ${nest}/A/B/Kid"`))
    ).toBe("a OK RENAME completed");
    await client.close();
    expect(
      await inAccount(olive.accountId, (store) => placed(store, kid))
    ).toBe("Nest/A/B/Kid");
    // A reader by Grant of the team Account, its Box shared with them the same way.
    const ola = await user("ola");
    await inDirectory((store) =>
      store.grant(ola.userId, team, "reader").unwrap()
    );
    const [[, made]] = (await jmap(olive, [
      [
        "Mailbox/set",
        {
          accountId: team,
          create: { m: { name: "Box", parentId: null } },
        },
        "0",
      ],
    ])) as [[string, { created: Record<string, { id: string }> }]];
    const box = made.created.m?.id ?? "";
    await shareFolder(olive, box, ola, both, team);
    const [[, child]] = (await jmap(olive, [
      [
        "Mailbox/set",
        { accountId: team, create: { m: { name: "Item", parentId: box } } },
        "0",
      ],
    ])) as [[string, { created: Record<string, { id: string }> }]];
    const item = child.created.m?.id ?? "";
    const reader = await login(ola);
    const boxName = '"Shared Folders/team@example.com/Box';
    expect(
      tagged(
        await reader.run("b", `RENAME ${boxName}/Item" ${boxName}/C/Item"`)
      )
    ).toBe("b OK RENAME completed");
    await reader.close();
    expect(await inAccount(team, (store) => placed(store, item))).toBe(
      "Box/C/Item"
    );
  });

  test("DELETE through a share removes messages only with mayRemoveItems there", async () => {
    const { id, who: zed } = await sharee("zed", "Full");
    await shareFolder(olive, id, zed, {
      ...MAILBOX_READ,
      mayCreateChild: true,
      mayDelete: true,
      mayRename: true,
    });
    const kid = await mailbox(olive, "Kid", id);
    const kept = await deliver(olive.accountId, kid, 301);
    const client = await login(zed);
    expect(
      tagged(
        await client.run("a", 'DELETE "Other Users/olive@example.com/Full/Kid"')
      )
    ).toBe(noPerm("a"));
    await client.close();
    expect(
      await inAccount(
        olive.accountId,
        (store) => store.getEmail(kept)?.mailboxIds
      )
    ).toEqual([kid]);
  });
});

/** The kinds of the share jobs an Account queued past job `after`, oldest first. */
const shareJobsSince = (accountId: string, after: number) =>
  runInDurableObject(accountStub(accountId), (_instance: Account, state) =>
    state.storage.sql
      .exec<{ kind: string }>(
        "SELECT kind FROM jobs WHERE id > ? AND kind LIKE 'share %' ORDER BY id",
        after
      )
      .toArray()
      .map((row) => row.kind)
  );

const lastJob = (accountId: string) =>
  sql(accountId, "SELECT coalesce(max(id), 0) AS n FROM jobs");

/** SETACL's refusal of letters a Mailbox share cannot hold exactly. */
const cannotHold = (tag: string) =>
  `${tag} NO [CANNOT] A share holds l and r, and t and e, together, and never p or a`;

describe("SETACL and DELETEACL (ADR 0057 slice 8)", () => {
  test("the owner's SETACL and DELETEACL write the share shareWith shows, with the jobs shareWith queues", async () => {
    const sam = await user("sam");
    const gus = await user("gus");
    // GETACL names the Principals the isolate lists, kept a minute; SETACL asks the Directory.
    forgetPrincipals(bindings);
    const desk = await mailbox(olive, "Desk");
    const twin = await mailbox(olive, "Twin");
    const client = await login(olive);
    const before = await lastJob(olive.accountId);
    expect(
      tagged(await client.run("a", `SETACL Desk ${sam.address} lrsw`))
    ).toBe("a OK SETACL completed");
    const viaImap = await shareJobsSince(olive.accountId, before);
    // The same share of another Mailbox with another User through JMAP queues the same jobs.
    const between = await lastJob(olive.accountId);
    await jmap(
      olive,
      [
        [
          "Mailbox/set",
          {
            accountId: olive.accountId,
            update: {
              [twin]: {
                [`shareWith/${gus.accountId}`]: {
                  ...MAILBOX_READ,
                  maySetKeywords: true,
                },
              },
            },
          },
          "0",
        ],
      ],
      [CORE, MAIL, MAIL_SHARE]
    );
    expect(viaImap).toContain("share notice");
    expect(viaImap).toEqual(await shareJobsSince(olive.accountId, between));
    expect(await client.run("b", "GETACL Desk")).toEqual([
      `* ACL "Desk" "${olive.address}" lrswipkxteacd "cara@example.com" lrs "erin@example.com" lrs "gina@example.com" lrs "${sam.address}" lrsw`,
      "b OK GETACL completed",
    ]);
    const [[, got]] = (await jmap(
      olive,
      [
        [
          "Mailbox/get",
          {
            accountId: olive.accountId,
            ids: [desk],
            properties: ["shareWith"],
          },
          "0",
        ],
      ],
      [CORE, MAIL, MAIL_SHARE]
    )) as [[string, { list: { shareWith: unknown }[] }]];
    expect(got.list[0]?.shareWith).toEqual({
      [sam.accountId]: { ...MAILBOX_READ, maySetKeywords: true },
    });
    // `+` adds, `c` standing for `k x` and `d` for `t e`; `-` takes away; the identifier's case
    // does not matter.
    expect(
      tagged(await client.run("c", `SETACL Desk ${sam.address} +cd`))
    ).toBe("c OK SETACL completed");
    expect(
      tagged(
        await client.run("d", `SETACL Desk ${sam.address.toUpperCase()} -xd`)
      )
    ).toBe("d OK SETACL completed");
    expect(await client.run("e", "GETACL Desk")).toEqual([
      `* ACL "Desk" "${olive.address}" lrswipkxteacd "cara@example.com" lrs "erin@example.com" lrs "gina@example.com" lrs "${sam.address}" lrswkc`,
      "e OK GETACL completed",
    ]);
    expect(tagged(await client.run("f", `DELETEACL Desk ${sam.address}`))).toBe(
      "f OK DELETEACL completed"
    );
    expect(await client.run("g", "GETACL Desk")).toEqual([
      `* ACL "Desk" "${olive.address}" lrswipkxteacd "cara@example.com" lrs "erin@example.com" lrs "gina@example.com" lrs`,
      "g OK GETACL completed",
    ]);
    // Removing a share that is not there changes nothing.
    expect(tagged(await client.run("h", `DELETEACL Desk ${sam.address}`))).toBe(
      "h OK DELETEACL completed"
    );
    expect(
      tagged(await client.run("i", `SETACL Desk ${sam.address} -lr`))
    ).toBe("i OK SETACL completed");
    expect(
      await inAccount(olive.accountId, (store) =>
        store.mailboxShares().get(desk)
      )
    ).toBeUndefined();
    await client.close();
  });

  test("letters a share cannot hold, an unknown User and the day's changes spent are refused", async () => {
    const tia = await user("tia");
    await mailbox(olive, "Shelf");
    const client = await login(olive);
    const refused = async (tag: string, rights: string) =>
      expect(
        tagged(await client.run(tag, `SETACL Shelf ${tia.address} ${rights}`))
      ).toBe(cannotHold(tag));
    await refused("a", "lrst");
    await refused("b", "w");
    await refused("c", "lrsp");
    await refused("d", "lrsa");
    expect(
      tagged(await client.run("e", "SETACL Shelf nobody@example.com lrs"))
    ).toBe("e NO [NONEXISTENT] No such user");
    expect(
      tagged(await client.run("f", `SETACL Nowhere ${tia.address} lrs`))
    ).toBe("f NO [NONEXISTENT] No such mailbox");
    const spend = (by: number) =>
      runInDurableObject(
        accountStub(olive.accountId),
        (_instance: Account, state) => {
          state.storage.sql.exec(
            "UPDATE share_change_counts SET count = count + ? WHERE userId = ?",
            by,
            olive.userId
          );
        }
      );
    await spend(1000);
    expect(
      tagged(await client.run("g", `SETACL Shelf ${tia.address} lrs`))
    ).toBe("g NO [LIMIT] Too many share changes today");
    await spend(-1000);
    expect(
      await inAccount(olive.accountId, (store) =>
        [...store.mailboxShares().values()].some((shares) =>
          shares.has(tia.accountId)
        )
      )
    ).toBe(false);
    await client.close();
  });

  test("an admin by Grant shares a Shared Account's Mailbox; a sharee and a member hold no `a`", async () => {
    const quin = await user("quin");
    forgetPrincipals(bindings);
    const inbox = '"Shared Folders/team@example.com/INBOX"';
    const admin = await login(olive);
    expect(
      tagged(await admin.run("a", `SETACL ${inbox} ${quin.address} lrs`))
    ).toBe("a OK SETACL completed");
    expect(await admin.run("b", `GETACL ${inbox}`)).toEqual([
      // The Grant holders first, then the share.
      `* ACL ${inbox} "${ann.address}" lrs "${bob.address}" lrswipktecd "kit@example.com" lrswipktecd "ola@example.com" lrs "${olive.address}" lrswipkteacd "rae@example.com" lrs "val@example.com" lrs "${quin.address}" lrs`,
      "b OK GETACL completed",
    ]);
    expect(
      tagged(await admin.run("c", `DELETEACL ${inbox} ${quin.address}`))
    ).toBe("c OK DELETEACL completed");
    await admin.close();
    const member = await login(bob);
    expect(
      tagged(await member.run("d", `SETACL ${inbox} ${quin.address} lrs`))
    ).toBe(noPerm("d"));
    // Bob shares Family with no one: he sees it and holds no `a`. Desk he cannot see at all.
    expect(
      tagged(
        await member.run(
          "e",
          `SETACL "Other Users/olive@example.com/Family" ${quin.address} lrs`
        )
      )
    ).toBe(noPerm("e"));
    expect(
      tagged(
        await member.run(
          "f",
          `DELETEACL "Other Users/olive@example.com/Desk" ${quin.address}`
        )
      )
    ).toBe("f NO [NONEXISTENT] No such mailbox");
    await member.close();
  });

  test("GETACL's rights sent back through SETACL change nothing; `c` alone stands for `k x`", async () => {
    const zoe = await user("zoe");
    forgetPrincipals(bindings);
    await mailbox(olive, "Echo");
    const client = await login(olive);
    const acl = async (tag: string) => {
      const [line = ""] = await client.run(tag, "GETACL Echo");
      return line.split(" ").at(-1) ?? "";
    };
    const echo = async (letters: string, shown: string) => {
      await client.run("a", `SETACL Echo ${zoe.address} ${letters}`);
      expect(await acl("b")).toBe(shown);
      expect(
        tagged(await client.run("c", `SETACL Echo ${zoe.address} ${shown}`))
      ).toBe("c OK SETACL completed");
      expect(await acl("d")).toBe(shown);
    };
    await echo("lrswk", "lrswkc");
    await echo("lrsx", "lrsxc");
    await echo("lrsxte", "lrsxtecd");
    await client.run("e", `SETACL Echo ${zoe.address} lrs`);
    expect(tagged(await client.run("f", `SETACL Echo ${zoe.address} +c`))).toBe(
      "f OK SETACL completed"
    );
    expect(await acl("g")).toBe("lrskxc");
    expect(
      tagged(await client.run("h", `SETACL Echo ${zoe.address} -ck`))
    ).toBe("h OK SETACL completed");
    expect(await acl("i")).toBe("lrs");
    await client.close();
  });

  test("the owner by an NFKC form, an alias, a read-only password, a reader with shares and sharing off are refused", async () => {
    const amy = await user("amy");
    await inDirectory((store) =>
      store.addAddress("amy.alias@example.com", amy.accountId).unwrap()
    );
    await mailbox(olive, "Gate");
    const client = await login(olive);
    // Quoted strings carry UTF-8 under IMAP4rev2; full-width letters fold to the owner's under NFKC.
    await client.run("a0", "ENABLE IMAP4rev2");
    expect(
      tagged(await client.run("a", 'SETACL Gate "ｏｌｉｖｅ@example.com" lrs'))
    ).toBe("a NO [CANNOT] No share for that identifier");
    // An alias names its User only at login: no SETACL confirms it as theirs.
    expect(
      tagged(await client.run("b", "SETACL Gate amy.alias@example.com lrs"))
    ).toBe("b NO [NONEXISTENT] No such user");
    const settings = await inAccount(olive.accountId, (store) =>
      store.settings()
    );
    await inAccount(olive.accountId, (store) =>
      store.writeSettings({ ...settings, sharingObjects: false })
    );
    try {
      expect(
        tagged(await client.run("c", `SETACL Gate ${amy.address} lrs`))
      ).toBe(noPerm("c"));
      // No one holds `a` while sharing is off, as JMAP's mayShare is false: once a LIST reads the
      // names again, MYRIGHTS shows none, and GETACL is refused.
      await client.run("c1", 'LIST "" Gate');
      expect(await client.run("c2", "MYRIGHTS Gate")).toEqual([
        '* MYRIGHTS "Gate" lrswipkxtecd',
        "c2 OK MYRIGHTS completed",
      ]);
      expect(tagged(await client.run("c3", "GETACL Gate"))).toBe(noPerm("c3"));
    } finally {
      await inAccount(olive.accountId, (store) =>
        store.writeSettings(settings)
      );
    }
    await client.close();
    const password = await newAppPassword();
    await inDirectory((store) =>
      store
        .createAppPassword(olive.userId, "Read only", password.hash, {
          accountIds: null,
          readOnly: true,
        })
        .unwrap()
    );
    const readOnly = await login({ ...olive, secret: password.secret });
    expect(
      tagged(await readOnly.run("d", `SETACL Gate ${amy.address} lrs`))
    ).toBe(noPerm("d"));
    await readOnly.close();
    // Ann reads the team's Account by Grant, and holds a share of its Inbox beside it: no `a`.
    const inbox = '"Shared Folders/team@example.com/INBOX"';
    const admin = await login(olive);
    await admin.run("e", `SETACL ${inbox} ${ann.address} lrsw`);
    await runInDurableObject(accountStub(team), (instance: Account) =>
      instance.alarm?.()
    );
    const reader = await login(ann);
    expect(await reader.run("f", `MYRIGHTS ${inbox}`)).toEqual([
      `* MYRIGHTS ${inbox} lrsw`,
      "f OK MYRIGHTS completed",
    ]);
    expect(
      tagged(await reader.run("g", `SETACL ${inbox} ${amy.address} lrs`))
    ).toBe(noPerm("g"));
    await reader.close();
    await admin.run("h", `DELETEACL ${inbox} ${ann.address}`);
    await admin.close();
    expect(
      await inAccount(olive.accountId, (store) =>
        [...store.mailboxShares().values()].some((shares) =>
          shares.has(amy.accountId)
        )
      )
    ).toBe(false);
  });
});

/** AUTHENTICATE PLAIN with `authzid`; the connection and the tagged answer. */
const actAs = async (who: Login, authzid: string, secret = who.secret) => {
  const client = await connected();
  const plain = btoa(`${authzid}\0${who.address}\0${secret}`);
  const answer = tagged(await client.run("l", `AUTHENTICATE PLAIN ${plain}`));
  return { answer, client };
};

const REFUSED =
  "l NO [AUTHORIZATIONFAILED] Not authorized to act as that account";

/** How many Emails with the subject the Account's Sent holds. */
const sentCount = (accountId: string, subject: string) =>
  sql(
    accountId,
    `SELECT count(*) AS n FROM emails e JOIN memberships m ON m.emailId = e.id
     JOIN mailboxes b ON b.id = m.mailboxId
     WHERE e.subject = '${subject}' AND b.role = 'sent'`
  );

describe("a login acting as a Shared Account (ADR 0071)", () => {
  test("a Grant holder's session is the Shared Account alone, its role Mailboxes with special use", async () => {
    const { answer, client } = await actAs(bob, "Team@Example.com");
    expect(answer).toMatch(/^l OK \[CAPABILITY /u);
    expect(await client.run("a", "NAMESPACE")).toEqual([
      '* NAMESPACE (("" "/")) NIL NIL',
      "a OK NAMESPACE completed",
    ]);
    const lines = await list(client, "*");
    expect(lines).toContain('* LIST (\\HasNoChildren \\Sent) "/" "Sent"');
    expect(lines).toContain('* LIST (\\HasNoChildren \\Drafts) "/" "Drafts"');
    expect(lines).toContain('* LIST (\\HasNoChildren \\Trash) "/" "Trash"');
    expect(lines.join("\n")).not.toMatch(/Shared Folders|Other Users|Family/u);
    expect(await client.run("b", 'LIST (SPECIAL-USE) "" "*"')).toContainEqual(
      '* LIST (\\HasNoChildren \\Sent) "/" "Sent"'
    );
    await client.close();
  });

  test("APPEND to its Sent lands in the Shared Account; a reader's is refused", async () => {
    const raw = "Subject: acting as the team\r\n\r\nhello\r\n";
    const { client } = await actAs(bob, "team@example.com");
    client.write(`a APPEND Sent {${raw.length}}\r\n`);
    expect(await client.line()).toMatch(/^\+ /u);
    client.write(`${raw}\r\n`);
    expect(tagged(await client.until("a "))).toMatch(
      /^a OK \[APPENDUID \d+ \d+\] APPEND completed$/u
    );
    expect(await sentCount(team, "acting as the team")).toBe(1);
    expect(await sentCount(bob.accountId, "acting as the team")).toBe(0);
    await client.close();
    const reader = await actAs(ann, "team@example.com");
    expect(reader.answer).toMatch(/^l OK /u);
    reader.client.write(`b APPEND Sent {${raw.length}}\r\n`);
    expect(await reader.client.line()).toBe(noPerm("b"));
    await reader.client.close();
  });

  test("refused alike without a Grant, for another User's Personal Account, or an unknown address", async () => {
    const zora = await user("zora");
    await inDirectory((store) =>
      store.grant(zora.userId, olive.accountId, "admin").unwrap()
    );
    const refused = await Promise.all(
      ["team@example.com", "olive@example.com", "nobody@example.com"].map(
        (authzid) => actAs(zora, authzid)
      )
    );
    expect(refused.map(({ answer }) => answer)).toEqual([
      REFUSED,
      REFUSED,
      REFUSED,
    ]);
    await Promise.all(refused.map(({ client }) => client.close()));
    // A wrong password is a failed login, whatever the authzid names.
    const wrong = await actAs(bob, "team@example.com", "wrong");
    expect(wrong.answer).toBe(
      "l NO [AUTHENTICATIONFAILED] Invalid credentials"
    );
    await wrong.client.close();
  });

  test("the Grant revoked ends the session", async () => {
    const quinn = await user("quinn");
    await inDirectory((store) =>
      store.grant(quinn.userId, team, "member").unwrap()
    );
    const { client } = await actAs(quinn, "team@example.com");
    await client.run("a", "SELECT INBOX");
    await inDirectory((store) => store.revoke(quinn.userId, team).unwrap());
    forgetCredentials(bindings);
    expect(await client.run("b", "NOOP")).toEqual(["* BYE Access revoked"]);
    const again = await actAs(quinn, "team@example.com");
    expect(again.answer).toBe(REFUSED);
    await again.client.close();
  });
});

/** The User's login with a new app password scoped to `accountIds` (ADR 0056). */
const scopedTo = (who: Login, accountIds: string[]): Promise<Login> =>
  inDirectory(async (store) => {
    const password = await newAppPassword();
    store
      .createAppPassword(who.userId, "Scoped", password.hash, {
        accountIds,
        readOnly: false,
      })
      .unwrap();
    return { ...who, secret: password.secret };
  });

const NEITHER =
  "l NO [AUTHORIZATIONFAILED] This app password reaches neither the Personal Account nor exactly one Shared Account";

describe("a password scoped to one Shared Account logs in as it (ADR 0072)", () => {
  test("LOGIN and PLAIN without an authzid hold the Shared Account alone, its Sent filed there", async () => {
    const teamOnly = await scopedTo(bob, [team]);
    const client = await login(teamOnly);
    expect(await client.run("a", "NAMESPACE")).toEqual([
      '* NAMESPACE (("" "/")) NIL NIL',
      "a OK NAMESPACE completed",
    ]);
    const lines = await list(client, "*");
    expect(lines).toContain('* LIST (\\HasNoChildren \\Sent) "/" "Sent"');
    expect(lines.join("\n")).not.toMatch(/Shared Folders|Other Users/u);
    const raw = "Subject: scoped to the team\r\n\r\nhello\r\n";
    client.write(`b APPEND Sent {${raw.length}}\r\n`);
    expect(await client.line()).toMatch(/^\+ /u);
    client.write(`${raw}\r\n`);
    expect(tagged(await client.until("b "))).toMatch(/^b OK \[APPENDUID /u);
    expect(await sentCount(team, "scoped to the team")).toBe(1);
    expect(await sentCount(bob.accountId, "scoped to the team")).toBe(0);
    await client.close();
    const viaPlain = await actAs(teamOnly, "");
    expect(viaPlain.answer).toMatch(/^l OK \[CAPABILITY /u);
    expect(await viaPlain.client.run("c", "NAMESPACE")).toContain(
      '* NAMESPACE (("" "/")) NIL NIL'
    );
    await viaPlain.client.close();
    // The authzid may name the same Account; the scope refuses any other.
    const same = await actAs(teamOnly, "team@example.com");
    expect(same.answer).toMatch(/^l OK /u);
    await same.client.close();
    const other = await actAs(teamOnly, "olive@example.com");
    expect(other.answer).toBe(REFUSED);
    await other.client.close();
  });

  test("refused for another User's Personal Account or two Accounts", async () => {
    const yara = await user("yara");
    const ops = await sharedAccount("ops-yara");
    await inDirectory((store) => {
      store.grant(yara.userId, olive.accountId, "admin").unwrap();
      store.grant(yara.userId, team, "member").unwrap();
      store.grant(yara.userId, ops, "member").unwrap();
    });
    const answers = await Promise.all(
      [[olive.accountId], [team, ops]].map(async (accountIds) => {
        const scoped = await scopedTo(yara, accountIds);
        const client = await connected();
        const lines = await client.run(
          "l",
          `LOGIN ${yara.address} "${scoped.secret}"`
        );
        await client.close();
        return tagged(lines);
      })
    );
    expect(answers).toEqual([NEITHER, NEITHER]);
  });

  test("the Grant revoked ends the session, and the password logs in no more", async () => {
    const vera = await user("vera");
    await inDirectory((store) =>
      store.grant(vera.userId, team, "member").unwrap()
    );
    const teamOnly = await scopedTo(vera, [team]);
    const client = await login(teamOnly);
    await client.run("a", "SELECT INBOX");
    await inDirectory((store) => store.revoke(vera.userId, team).unwrap());
    forgetCredentials(bindings);
    expect(await client.run("b", "NOOP")).toEqual(["* BYE Access revoked"]);
    const again = await connected();
    expect(
      tagged(await again.run("l", `LOGIN ${vera.address} "${teamOnly.secret}"`))
    ).toBe(NEITHER);
    await again.close();
  });
});

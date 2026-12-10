/// <reference types="@cloudflare/vitest-plugin/types" />
// COPY and MOVE across Accounts (ADR 0040) through `connect()` and the real Directory and Account
// objects: between a User's Personal Account and a Shared Account they are a member of, out of a
// Mailbox shared with them and not into one, the source's EMAILID and THREADID on the copy, the
// bytes and quota in the target, and a MOVE whose source removal fails leaving the message in both.
import { DirectoryStore, newAppPassword } from "@cubby/directory";
import { DEFAULT_LIMITS, MAX_STREAMED } from "@cubby/jmap";
import { parseDelivery } from "@cubby/mime";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import { blobAccess } from "../../src/account/blobs";
import { prepareCopies } from "../../src/account/import/prepare";
import { internalContext } from "../../src/contracts";
import type { AccountRpc, InternalContext } from "../../src/contracts";
import type { Directory } from "../../src/directory/directory-do";
import { sha256Base32 } from "../../src/encoding";
import type { Env } from "../../src/env";
import { forgetCredentials } from "../../src/http/auth";
import { account, directory } from "../../src/http/rpc";
import type { ImapOp, ImapResult } from "../../src/imap/ops";
import { ImapSession } from "../../src/imap/session";
import { sharedDeps } from "../../src/mail-session/deps";
import { preamble } from "../../src/mail-session/preamble";
import { StatusError } from "../../src/status-error";
import { ImapClient, memoryTransport } from "../support/imap-client";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "imap-across-marker";
bindings.IMAP_PREAMBLE_SECRET = "imap-across-preamble";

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

const accountStub = (accountId: string) =>
  bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(accountId)
  ) as DurableObjectStub<Account>;

const inAccount = <T>(accountId: string, run: (store: AccountStore) => T) =>
  runInDurableObject(accountStub(accountId), (_instance: Account, state) =>
    run(new AccountStore(durableObjectDb(state.storage)))
  );

/** A message stored as delivery stores one, under its content hash; its hash and size. */
const deliver = async (
  accountId: string,
  mailboxName: string,
  n: number,
  keywords: string[] = [],
  text = `hello ${n}\r\n`
): Promise<{ hash: string; size: number }> => {
  const raw = new TextEncoder().encode(
    `Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=a@example.net\r\nFrom: a@example.net\r\nSubject: Note ${n}\r\nMessage-ID: <across${n}@example.org>\r\n\r\n${text}`
  );
  const hash = await sha256Base32(raw);
  await bindings.MAIL.put(`acct/${accountId}/${hash}`, raw);
  const record = parseDelivery(
    raw,
    { from: null, to: null },
    hash,
    "2026-10-20T10:00:00.000Z",
    { trustAuth: false }
  );
  await inAccount(accountId, (store) => {
    const box = store
      .listMailboxes()
      .find((m) => m.name === mailboxName || m.role === mailboxName);
    store.deliver(record, { keywords, mailboxIds: [box?.id ?? ""] }).unwrap();
  });
  return { hash, size: raw.length };
};

const used = (accountId: string) =>
  inAccount(accountId, (store) => store.usedBytes());

const loginOn = async (client: ImapClient, who: Login): Promise<ImapClient> => {
  const lines = await client.run("l", `LOGIN ${who.address} "${who.secret}"`);
  expect(lines.at(-1)).toMatch(/^l OK \[CAPABILITY /u);
  return client;
};

/** A logged-in connection through `connect()`. */
const login = async (who: Login): Promise<ImapClient> => {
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
  return loginOn(client, who);
};

const tagged = (lines: string[]) => lines.at(-1) ?? "";
const noPerm = (tag: string) => `${tag} NO [NOPERM] Permission denied`;
const TEAM = "Shared Folders/team@example.com";

/** The EMAILID and THREADID a FETCH of one message answers. */
const objectIds = async (client: ImapClient, tag: string, command: string) => {
  const [line] = await client.run(tag, command);
  const found =
    /EMAILID \((?<email>[^)\s]+)\) THREADID \((?<thread>[^)\s]+)\)/u.exec(
      line ?? ""
    );
  return { emailId: found?.groups?.email, threadId: found?.groups?.thread };
};

let bob: Login;
let ann: Login;
let olive: Login;
let team = "";
/** Olive's Kin, shared with Bob to read, and Private, which is not; each holds one message. */
let kin = "";
let privateId = "";
let privateMessage = { hash: "", size: 0 };
const TEAM2 = "Shared Folders/team2@example.com";
const KIN = '"Other Users/olive@example.com/Kin"';

/** Olive shares a Mailbox with Bob to read, through JMAP, and the jobs that tell the Directory run. */
const shareWithBob = async (mailboxId: string) => {
  forgetCredentials(bindings);
  const reply = await SELF.fetch("https://mail.example.com/jmap/api", {
    body: JSON.stringify({
      methodCalls: [
        [
          "Mailbox/set",
          {
            accountId: olive.accountId,
            update: {
              [mailboxId]: {
                [`shareWith/${bob.accountId}`]: {
                  mayReadItems: true,
                  maySetSeen: true,
                },
              },
            },
          },
          "0",
        ],
      ],
      using: [
        "urn:ietf:params:jmap:core",
        "urn:ietf:params:jmap:mail",
        "urn:ietf:params:jmap:mail:share",
      ],
    }),
    headers: {
      authorization: `Bearer ${olive.secret}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  const { methodResponses } = (await reply.json()) as {
    methodResponses: [string, { updated?: object }][];
  };
  expect(Object.keys(methodResponses[0]?.[1].updated ?? {})).toHaveLength(1);
  await runInDurableObject(accountStub(olive.accountId), (instance: Account) =>
    instance.alarm?.()
  );
};

const mailboxIdOf = (accountId: string, name: string) =>
  inAccount(
    accountId,
    (store) => store.listMailboxes().find((m) => m.name === name)?.id ?? ""
  );

beforeAll(async () => {
  await inDirectory((store) => {
    const { id } = store.addDomain("example.com", "zone-example").unwrap();
    for (const status of ["routing", "routed"] as const) {
      store.recordDomainStep(id, { name: status, status }).unwrap();
    }
    store.setSetting("imap.enabled", true, null);
  });
  bob = await user("bob");
  ann = await user("ann");
  olive = await user("olive");
  team = await inDirectory((store) => {
    const made = store.createSharedAccount({ name: "team" }).unwrap();
    store.recordPlacement(made.id, PLACED).unwrap();
    store.addAddress("team@example.com", made.id).unwrap();
    store.grant(bob.userId, made.id, "member").unwrap();
    store.grant(ann.userId, made.id, "reader").unwrap();
    return made.id;
  });
  await inDirectory((store) => {
    const made = store.createSharedAccount({ name: "team2" }).unwrap();
    store.recordPlacement(made.id, PLACED).unwrap();
    store.addAddress("team2@example.com", made.id).unwrap();
    store.grant(bob.userId, made.id, "member").unwrap();
    return made.id;
  });
  const owner = await login(olive);
  expect(tagged(await owner.run("c", "CREATE Kin"))).toBe(
    "c OK CREATE completed"
  );
  expect(tagged(await owner.run("d", "CREATE Private"))).toBe(
    "d OK CREATE completed"
  );
  await owner.close();
  kin = await mailboxIdOf(olive.accountId, "Kin");
  privateId = await mailboxIdOf(olive.accountId, "Private");
  await deliver(olive.accountId, "Kin", 4);
  privateMessage = await deliver(olive.accountId, "Private", 40);
  await shareWithBob(kin);
});

/** Each Account call of a session, seen before it is sent; `undefined` sends it as it is. */
type Intercept = (
  accountId: string,
  context: InternalContext,
  op: ImapOp,
  real: Pick<AccountRpc, "imap">
) => Promise<ImapResult> | null;

/** A logged-in session wired as `connect()` wires one, its Account calls through `intercept`. */
const wrappedSession = async (who: Login, intercept: Intercept) => {
  const { client, transport } = memoryTransport();
  const ctx = internalContext(bindings.INTERNAL_MARKER, crypto.randomUUID());
  forgetCredentials(bindings);
  const session = new ImapSession(transport, {
    ...sharedDeps(bindings, ctx, transport, "imap"),
    account: (caller, accountId, attempt) => {
      const real = account(
        bindings,
        accountId,
        caller.objects?.[accountId],
        attempt
      );
      return {
        imap: (context, op) =>
          intercept(accountId, context, op, real) ?? real.imap(context, op),
      };
    },
    accountNames: (caller) =>
      directory(bindings).imapAccountNames(ctx, caller.userId),
    aclTarget: () => Promise.resolve(null),
    grantHolders: () => Promise.resolve([]),
    appendLimit: 25_000_000,
    bucket: bindings.MAIL,
    mapBudget: 32 * 1024 * 1024,
    principals: () => Promise.resolve([]),
    subrequests: 1_000_000,
  });
  const done = session.run();
  await client.line();
  await loginOn(client, who);
  return { client, done };
};

/** A target that takes one message a call, as one whose preparation's deadline passes would. */
const takingOne =
  (calls: { copyIn: number; reads: number }): Intercept =>
  (_id, context, op, real) => {
    if (op.op === "fetchMeta" && op.forCopy === true) {
      calls.reads += 1;
    }
    if (op.op !== "copyIn") {
      return null;
    }
    calls.copyIn += 1;
    return real.imap(context, { ...op, messages: op.messages.slice(0, 1) });
  };

const inboxMessages = (accountId: string) =>
  inAccount(accountId, (store) => {
    const inbox = store.mailboxIdByRole("inbox");
    return (
      store.mailboxStates([inbox], { kind: "owner" }).get(inbox)?.messages ?? 0
    );
  });

const objectCount = async (accountId: string) => {
  const listed = await bindings.MAIL.list({ prefix: `acct/${accountId}/` });
  return listed.objects.length;
};

describe("COPY and MOVE across Accounts", () => {
  test("a member copies out of a Shared Account: a new UID, the source's EMAILID, THREADID and flags, the bytes and quota in the target", async () => {
    const client = await login(bob);
    expect(tagged(await client.run("a", `CREATE "${TEAM}/C1"`))).toBe(
      "a OK CREATE completed"
    );
    const stored = await deliver(team, "C1", 1, ["$flagged"]);
    const before = { bob: await used(bob.accountId), team: await used(team) };
    await client.run("b", `SELECT "${TEAM}/C1"`);
    const source = await objectIds(client, "c", "FETCH 1 (EMAILID THREADID)");
    expect(source.emailId).toMatch(new RegExp(`^E${team}_\\d+$`, "u"));
    const copied = tagged(await client.run("d", "UID COPY 1 INBOX"));
    const uid = /COPYUID \d+ 1 (?<uid>\d+)\]/u.exec(copied)?.groups?.uid;
    expect(copied).toMatch(/^d OK \[COPYUID \d+ 1 \d+\] COPY completed$/u);
    // COPY leaves the source as it was.
    expect(await client.run("e", "FETCH 1 (FLAGS)")).toEqual([
      "* 1 FETCH (FLAGS (\\Flagged))",
      "e OK FETCH completed",
    ]);
    await client.run("f", "SELECT INBOX");
    const copy = await objectIds(
      client,
      "g",
      `UID FETCH ${uid} (EMAILID THREADID FLAGS)`
    );
    expect(copy).toEqual(source);
    expect(
      await client.run("h", `UID FETCH ${uid} (FLAGS INTERNALDATE)`)
    ).toEqual([
      `* 1 FETCH (UID ${uid} FLAGS (\\Flagged) INTERNALDATE "20-Oct-2026 10:00:00 +0000")`,
      "h OK FETCH completed",
    ]);
    // SEARCH finds the copy by the id it shows, not by the one its own JMAP id would derive.
    expect(
      await client.run("i", `UID SEARCH EMAILID ${source.emailId}`)
    ).toEqual([`* SEARCH ${uid}`, "i OK SEARCH completed"]);
    const ownId = await inAccount(bob.accountId, (store) =>
      store.listEmailIds().at(-1)
    );
    expect(
      await client.run("j", `UID SEARCH EMAILID E${bob.accountId}_${ownId}`)
    ).toEqual(["* SEARCH", "j OK SEARCH completed"]);
    // JMAP keeps its own ids; the bytes are under the target's prefix and counted there.
    expect(ownId).toMatch(/^\d+$/u);
    expect(
      await bindings.MAIL.head(`acct/${bob.accountId}/${stored.hash}`)
    ).not.toBeNull();
    expect(await used(bob.accountId)).toBe(before.bob + stored.size);
    expect(await used(team)).toBe(before.team);
    await client.close();
  });

  test("a member moves from their own INBOX into a Shared Account; a reader may not copy in", async () => {
    await deliver(bob.accountId, "inbox", 2);
    const client = await login(bob);
    const selected = await client.run("a", "SELECT INBOX");
    const exists = Number(
      /^\* (?<n>\d+) EXISTS$/u.exec(
        selected.find((l) => l.endsWith("EXISTS")) ?? ""
      )?.groups?.n
    );
    const source = await objectIds(
      client,
      "b",
      `FETCH ${exists} (EMAILID THREADID)`
    );
    expect(tagged(await client.run("c", `CREATE "${TEAM}/M1"`))).toBe(
      "c OK CREATE completed"
    );
    expect(await client.run("d", `MOVE ${exists} "${TEAM}/M1"`)).toEqual([
      expect.stringMatching(/^\* OK \[COPYUID \d+ \d+ 1\] Moved$/u),
      `* ${exists} EXPUNGE`,
      "d OK MOVE completed",
    ]);
    await client.run("e", `SELECT "${TEAM}/M1"`);
    expect(await objectIds(client, "f", "FETCH 1 (EMAILID THREADID)")).toEqual(
      source
    );
    // A MOVE of the copy back keeps the first source's ids, not the Shared Account's.
    expect(tagged(await client.run("g", "MOVE 1 INBOX"))).toBe(
      "g OK MOVE completed"
    );
    await client.run("h", "SELECT INBOX");
    expect(
      await objectIds(client, "i", `FETCH ${exists} (EMAILID THREADID)`)
    ).toEqual(source);
    await client.close();

    const reader = await login(ann);
    await deliver(ann.accountId, "inbox", 3);
    await reader.run("a", "SELECT INBOX");
    expect(tagged(await reader.run("b", `COPY 1 "${TEAM}/M1"`))).toBe(
      noPerm("b")
    );
    // A reader may copy out, which needs only `r` on the source.
    await reader.run("c", `SELECT "${TEAM}/C1"`);
    expect(tagged(await reader.run("d", "COPY 1 INBOX"))).toMatch(
      /^d OK \[COPYUID /u
    );
    expect(tagged(await reader.run("e", "MOVE 1 INBOX"))).toBe(noPerm("e"));
    await reader.close();
  });

  test("a sharee copies out of a shared Mailbox, but neither moves out of it nor copies into it", async () => {
    const client = await login(bob);
    await client.run("a", `SELECT ${KIN}`);
    const source = await objectIds(client, "b", "FETCH 1 (EMAILID THREADID)");
    expect(source.emailId).toMatch(new RegExp(`^E${olive.accountId}_`, "u"));
    expect(tagged(await client.run("c", "COPY 1 INBOX"))).toMatch(
      /^c OK \[COPYUID /u
    );
    expect(tagged(await client.run("d", "MOVE 1 INBOX"))).toBe(noPerm("d"));
    await client.run("e", "SELECT INBOX");
    expect(tagged(await client.run("f", `COPY 1 ${KIN}`))).toBe(noPerm("f"));
    await client.close();
  });

  test("the copy is charged to the target, refused past its soft limit", async () => {
    const settings = (sql: string) =>
      runInDurableObject(
        accountStub(bob.accountId),
        (_instance: Account, state) => {
          state.storage.sql.exec(sql);
        }
      );
    const client = await login(bob);
    expect(tagged(await client.run("a", `CREATE "${TEAM}/Q1"`))).toBe(
      "a OK CREATE completed"
    );
    await deliver(team, "Q1", 5);
    await client.run("b", `SELECT "${TEAM}/Q1"`);
    const status = () => client.run("s", "STATUS INBOX (MESSAGES)");
    const before = await status();
    await settings(
      "UPDATE meta SET value = json_set(value, '$.quotaSoftBytes', 1) WHERE key = 'settings_json'"
    );
    try {
      expect(tagged(await client.run("c", "COPY 1 INBOX"))).toBe(
        "c NO [OVERQUOTA] Over quota"
      );
      expect(await status()).toEqual(before);
    } finally {
      await settings(
        "UPDATE meta SET value = json_remove(value, '$.quotaSoftBytes') WHERE key = 'settings_json'"
      );
    }
    await client.close();
  });

  test("a MOVE whose source removal fails leaves the message in both Mailboxes and answers NO; a MOVE again keeps one copy", async () => {
    const client = await login(bob);
    expect(tagged(await client.run("a", `CREATE "${TEAM}/F1"`))).toBe(
      "a OK CREATE completed"
    );
    await client.close();
    await deliver(team, "F1", 6);
    const removals: ImapOp[] = [];
    const { client: failing, done } = await wrappedSession(
      bob,
      (_id, _ctx, op) => {
        if (op.op === "expunge" && op.moved === true) {
          removals.push(op);
          return Promise.reject(new Error("network connection lost"));
        }
        return null;
      }
    );
    await failing.run("b", `SELECT "${TEAM}/F1"`);
    const source = await objectIds(failing, "c", "FETCH 1 (EMAILID THREADID)");
    const before = await inboxMessages(bob.accountId);
    expect(await failing.run("d", "MOVE 1 INBOX")).toEqual([
      "d NO [UNAVAILABLE] Try again",
    ]);
    // Tried again before the NO; the message stays in the source, and the copy is in the target.
    expect(removals).toHaveLength(3);
    expect(await failing.run("e", "FETCH 1 (EMAILID)")).toEqual([
      `* 1 FETCH (EMAILID (${source.emailId}))`,
      "e OK FETCH completed",
    ]);
    expect(await inboxMessages(bob.accountId)).toBe(before + 1);
    await failing.run("z", "LOGOUT");
    await done;
    // The client moves it again: the target answers the copy it holds, and the source lets go.
    const again = await login(bob);
    await again.run("a", `SELECT "${TEAM}/F1"`);
    expect(await again.run("b", "MOVE 1 INBOX")).toEqual([
      expect.stringMatching(/^\* OK \[COPYUID \d+ 1 \d+\] Moved$/u),
      "* 1 EXPUNGE",
      "b OK MOVE completed",
    ]);
    expect(await inboxMessages(bob.accountId)).toBe(before + 1);
    await again.run("c", "SELECT INBOX");
    const found = await again.run("d", `UID SEARCH EMAILID ${source.emailId}`);
    expect(found[0]).toMatch(/^\* SEARCH \d+$/u);
    await again.close();
  });
});

describe("cross-Account COPY and MOVE: review fixes", () => {
  test("a removal tried again after one that did happen is the MOVE's success", async () => {
    const setup = await login(bob);
    await setup.run("a", `CREATE "${TEAM}/R1"`);
    await setup.close();
    await deliver(team, "R1", 10);
    let lost = 0;
    const { client, done } = await wrappedSession(
      bob,
      (_id, context, op, real) => {
        if (op.op === "expunge" && op.moved === true && lost === 0) {
          lost += 1;
          // The removal happens; its answer is lost on the way back.
          return real.imap(context, op).then(() => {
            throw new Error("network connection lost");
          });
        }
        return null;
      }
    );
    await client.run("b", `SELECT "${TEAM}/R1"`);
    const before = await inboxMessages(bob.accountId);
    expect(await client.run("c", "MOVE 1 INBOX")).toEqual([
      expect.stringMatching(/^\* OK \[COPYUID \d+ 1 \d+\] Moved$/u),
      "* 1 EXPUNGE",
      "c OK MOVE completed",
    ]);
    expect(lost).toBe(1);
    expect(await inboxMessages(bob.accountId)).toBe(before + 1);
    await client.run("z", "LOGOUT");
    await done;
  });

  test("a source removal past one call's destroy budget goes on in the next, under one COPYUID", async () => {
    const setup = await login(bob);
    await setup.run("a", `CREATE "${TEAM}/B1"`);
    await setup.close();
    for (const n of [60, 61, 62, 63]) {
      // oxlint-disable-next-line no-await-in-loop -- one delivery after another, in UID order
      await deliver(team, "B1", n);
    }
    let removals = 0;
    // A source whose budget lets each call remove two, as 500 would a page of 2,000.
    const { client, done } = await wrappedSession(
      bob,
      (_id, context, op, real) => {
        if (op.op !== "expunge" || op.moved !== true) {
          return null;
        }
        removals += 1;
        const uids = (op.uids ?? []).toSorted((x, y) => x - y);
        if (uids.length <= 2) {
          return null;
        }
        return real
          .imap(context, { ...op, uids: uids.slice(0, 2) })
          .then((answer) => ({ ...answer, next: uids[2] }));
      }
    );
    await client.run("b", `SELECT "${TEAM}/B1"`);
    expect(await client.run("c", "MOVE 1:4 INBOX")).toEqual([
      expect.stringMatching(/^\* OK \[COPYUID \d+ 1:4 \d+:\d+\] Moved$/u),
      "* 4 EXPUNGE",
      "* 3 EXPUNGE",
      "* 2 EXPUNGE",
      "* 1 EXPUNGE",
      "c OK MOVE completed",
    ]);
    expect(removals).toBe(2);
    await client.run("z", "LOGOUT");
    await done;
  });

  test("copyIn checks the target Mailbox and its right before it reads a byte", async () => {
    // A copyIn the session would never send: Bob's message into Olive's Kin, which he only reads.
    const contexts = new Map<string, InternalContext>();
    const { client, done } = await wrappedSession(
      bob,
      (accountId, context, op) => {
        contexts.set(accountId, context);
        if (op.op !== "copyIn") {
          return null;
        }
        const target = account(bindings, olive.accountId);
        return target.imap(contexts.get(olive.accountId) as InternalContext, {
          ...op,
          mailboxId: kin,
        });
      }
    );
    await deliver(bob.accountId, "inbox", 11);
    await client.run("a", `CREATE "${TEAM}/P1"`);
    await client.run("a2", `LIST "" "*"`);
    await client.run("b", "SELECT INBOX");
    const objects = await objectCount(olive.accountId);
    const kinBefore = await inAccount(olive.accountId, (store) =>
      store.mailboxStates([kin], { kind: "owner" }).get(kin)
    );
    expect(tagged(await client.run("c", `COPY 1 "${TEAM}/P1"`))).toBe(
      noPerm("c")
    );
    expect(await objectCount(olive.accountId)).toBe(objects);
    expect(
      await inAccount(olive.accountId, (store) =>
        store.mailboxStates([kin], { kind: "owner" }).get(kin)
      )
    ).toEqual(kinBefore);
    await client.run("z", "LOGOUT");
    await done;
  });

  test("copyIn copies only what the source signed for the caller: no other Account's or Mailbox's message", async () => {
    const setup = await login(bob);
    await setup.run("a", `CREATE "${TEAM}/S1"`);
    await setup.close();
    await deliver(team, "S1", 12);
    const forged = (
      op: Extract<ImapOp, { op: "copyIn" }>,
      pretend: boolean
    ) => ({
      ...op,
      messages: op.messages.map((m) => ({
        ...m,
        blobHash: privateMessage.hash,
        size: privateMessage.size,
      })),
      ...(pretend
        ? { sourceAccountId: olive.accountId, sourceMailboxId: privateId }
        : {}),
    });
    let pretend = true;
    const { client, done } = await wrappedSession(
      bob,
      (_id, context, op, real) =>
        op.op === "copyIn" ? real.imap(context, forged(op, pretend)) : null
    );
    const before = await inboxMessages(bob.accountId);
    // Signed by the team for its own message, presented as Olive's Private message.
    await client.run("a", `SELECT "${TEAM}/S1"`);
    expect(tagged(await client.run("b", "COPY 1 INBOX"))).toBe(noPerm("b"));
    // Signed by Olive for Kin, which Bob reads, with Private's message in its place.
    pretend = false;
    await client.run("c", `SELECT ${KIN}`);
    expect(tagged(await client.run("d", "COPY 1 INBOX"))).toBe(noPerm("d"));
    expect(await inboxMessages(bob.accountId)).toBe(before);
    expect(
      await bindings.MAIL.head(`acct/${bob.accountId}/${privateMessage.hash}`)
    ).toBeNull();
    await client.run("z", "LOGOUT");
    await done;
  });

  test("a COPY whose outcome was lost is not doubled when the client copies again", async () => {
    const setup = await login(bob);
    await setup.run("a", `CREATE "${TEAM}/D1"`);
    await setup.close();
    await deliver(team, "D1", 13);
    let lost = 0;
    const { client, done } = await wrappedSession(
      bob,
      (_id, context, op, real) => {
        if (op.op === "copyIn" && lost === 0) {
          lost += 1;
          return real.imap(context, op).then(() => {
            throw new Error("network connection lost");
          });
        }
        return null;
      }
    );
    await client.run("b", `SELECT "${TEAM}/D1"`);
    const source = await objectIds(client, "c", "FETCH 1 (EMAILID THREADID)");
    const before = await inboxMessages(bob.accountId);
    expect(await client.run("d", "COPY 1 INBOX")).toEqual([
      "* BYE [UNAVAILABLE] Write outcome unknown",
    ]);
    await done;
    expect(await inboxMessages(bob.accountId)).toBe(before + 1);
    const again = await login(bob);
    await again.run("a", `SELECT "${TEAM}/D1"`);
    const copied = tagged(await again.run("b", "COPY 1 INBOX"));
    const uid = /COPYUID \d+ 1 (?<uid>\d+)\]/u.exec(copied)?.groups?.uid;
    expect(await inboxMessages(bob.accountId)).toBe(before + 1);
    await again.run("c", "SELECT INBOX");
    expect(
      await again.run("d", `UID SEARCH EMAILID ${source.emailId}`)
    ).toEqual([`* SEARCH ${uid}`, "d OK SEARCH completed"]);
    await again.close();
  });

  test("a page the target takes in several calls maps each UID to its copy", async () => {
    const setup = await login(bob);
    await setup.run("a", `CREATE "${TEAM}/L1"`);
    await setup.close();
    const sources = [];
    for (const n of [14, 15, 16]) {
      // oxlint-disable-next-line no-await-in-loop -- UIDs in order
      const { hash } = await deliver(team, "L1", n);
      sources.push(hash);
    }
    const calls = { copyIn: 0, reads: 0 };
    const { client, done } = await wrappedSession(bob, takingOne(calls));
    await client.run("b", `SELECT "${TEAM}/L1"`);
    const copied = tagged(await client.run("c", "UID COPY 1:3 INBOX"));
    const found = /COPYUID \d+ (?<from>\S+) (?<to>\S+)\]/u.exec(copied)?.groups;
    expect(found?.from).toBe("1:3");
    expect(calls).toEqual({ copyIn: 3, reads: 3 });
    const [first = 0, last = 0] = (found?.to ?? "").split(":").map(Number);
    expect(last - first).toBe(2);
    // Each target UID holds its source's bytes, in order.
    const held = await inAccount(bob.accountId, (store) =>
      store
        .fetchMeta(store.mailboxIdByRole("inbox"), [first, first + 1, last], {
          kind: "owner",
        })
        ?.page.map((meta) => meta.blobHash)
    );
    expect(held).toEqual(sources);
    await client.run("z", "LOGOUT");
    await done;
  });

  test("a target call that takes none and names no reason is NO, not a loop", async () => {
    const setup = await login(bob);
    await setup.run("a", `CREATE "${TEAM}/L2"`);
    await setup.close();
    await deliver(team, "L2", 27);
    const { client, done } = await wrappedSession(
      bob,
      (_id, context, op, real) =>
        op.op === "copyIn" ? real.imap(context, { ...op, messages: [] }) : null
    );
    await client.run("b", `SELECT "${TEAM}/L2"`);
    const before = await inboxMessages(bob.accountId);
    expect(await client.run("c", "MOVE 1 INBOX")).toEqual([
      "c NO [UNAVAILABLE] Try again",
    ]);
    expect(await inboxMessages(bob.accountId)).toBe(before);
    await client.run("z", "LOGOUT");
    await done;
  });

  test("the target's preparation stops at its deadline with what it has", async () => {
    const messages = [17, 18, 19].map((n) => n);
    const stored: { hash: string; size: number }[] = [];
    for (const n of messages) {
      // oxlint-disable-next-line no-await-in-loop -- in order
      stored.push(await deliver(team, "inbox", n));
    }
    const prepared = await runInDurableObject(
      accountStub(bob.accountId),
      (_instance: Account, state) =>
        prepareCopies(
          {
            blobs: blobAccess(bindings.MAIL, bob.accountId),
            store: new AccountStore(durableObjectDb(state.storage)),
          },
          blobAccess(bindings.MAIL, team),
          stored.map((m) => ({
            hash: m.hash,
            held: false,
            receivedAt: "2026-10-20T10:00:00.000Z",
            size: m.size,
          })),
          { deadline: 0, limits: DEFAULT_LIMITS, now: Date.now }
        )
    );
    expect(prepared.prepared).toHaveLength(1);
    expect(prepared.refused).toBeNull();
  });

  test("the target refuses a message over the 25 MiB import limit tooLarge, unread, after the ones before it", async () => {
    // In the source's R2 only: no Mailbox changes.
    const raw = new TextEncoder().encode("Subject: small\r\n\r\nhello\r\n");
    const small = { hash: await sha256Base32(raw), size: raw.length };
    await bindings.MAIL.put(`acct/${team}/${small.hash}`, raw);
    const prepared = await runInDurableObject(
      accountStub(bob.accountId),
      (_instance: Account, state) =>
        prepareCopies(
          {
            blobs: blobAccess(bindings.MAIL, bob.accountId),
            store: new AccountStore(durableObjectDb(state.storage)),
          },
          blobAccess(bindings.MAIL, team),
          [small, { hash: "none", size: MAX_STREAMED + 1 }].map((m) => ({
            hash: m.hash,
            held: false,
            receivedAt: "2026-10-20T10:00:00.000Z",
            size: m.size,
          })),
          {
            limits: { ...DEFAULT_LIMITS, maxSizeUpload: 100_000_000 },
            now: Date.now,
          }
        )
    );
    // The session answers it `NO [TOOBIG]`, the messages before it copied (docs/imap-conformance.md W8).
    expect(prepared.prepared).toHaveLength(1);
    expect(prepared.refused).toMatchObject({
      maxSize: MAX_STREAMED,
      type: "tooLarge",
    });
  });

  test("a source removal refused once the right is gone leaves the message in both", async () => {
    const setup = await login(bob);
    await setup.run("a", `CREATE "${TEAM}/V1"`);
    await setup.close();
    await deliver(team, "V1", 21);
    const { client, done } = await wrappedSession(bob, (_id, _ctx, op) =>
      op.op === "expunge" && op.moved === true
        ? Promise.reject(new StatusError(403, "forbidden: no Grant"))
        : null
    );
    await client.run("b", `SELECT "${TEAM}/V1"`);
    const before = await inboxMessages(bob.accountId);
    expect(tagged(await client.run("c", "MOVE 1 INBOX"))).toMatch(/^c NO /u);
    expect(await client.run("d", "FETCH 1 (FLAGS)")).toEqual([
      "* 1 FETCH (FLAGS ())",
      "d OK FETCH completed",
    ]);
    expect(await inboxMessages(bob.accountId)).toBe(before + 1);
    await client.run("z", "LOGOUT");
    await done;
  });

  test("a page crossing the target's soft limit copies what fits and answers OVERQUOTA", async () => {
    const setup = await login(bob);
    await setup.run("a", `CREATE "${TEAM}/Q2"`);
    await setup.close();
    const first = await deliver(team, "Q2", 22);
    await deliver(team, "Q2", 23);
    const settings = (sql: string) =>
      runInDurableObject(
        accountStub(bob.accountId),
        (_instance: Account, state) => {
          state.storage.sql.exec(sql);
        }
      );
    const client = await login(bob);
    await client.run("b", `SELECT "${TEAM}/Q2"`);
    const before = await inboxMessages(bob.accountId);
    // The soft limit counts the database's size too: room for the first message, not the second.
    const counted = await runInDurableObject(
      accountStub(bob.accountId),
      (_instance: Account, state) =>
        new AccountStore(durableObjectDb(state.storage), {
          databaseSize: () => state.storage.sql.databaseSize,
        }).usedBytes()
    );
    const limit = counted + first.size + Math.floor(first.size / 2);
    await settings(
      `UPDATE meta SET value = json_set(value, '$.quotaSoftBytes', ${limit}) WHERE key = 'settings_json'`
    );
    try {
      expect(tagged(await client.run("c", "COPY 1:2 INBOX"))).toBe(
        "c NO [OVERQUOTA] Over quota"
      );
      expect(await inboxMessages(bob.accountId)).toBe(before + 1);
    } finally {
      await settings(
        "UPDATE meta SET value = json_remove(value, '$.quotaSoftBytes') WHERE key = 'settings_json'"
      );
    }
    await client.close();
  });

  test("a copy of a copy keeps the first source's ids: A to B to C", async () => {
    await deliver(bob.accountId, "inbox", 24);
    const client = await login(bob);
    await client.run("a", `CREATE "${TEAM}/H1"`);
    await client.run("b", `CREATE "${TEAM2}/H2"`);
    const selected = await client.run("c", "SELECT INBOX");
    const exists = /^\* (?<n>\d+) EXISTS$/u.exec(
      selected.find((l) => l.endsWith("EXISTS")) ?? ""
    )?.groups?.n;
    const source = await objectIds(
      client,
      "d",
      `FETCH ${exists} (EMAILID THREADID)`
    );
    expect(source.emailId).toMatch(new RegExp(`^E${bob.accountId}_`, "u"));
    expect(
      tagged(await client.run("e", `COPY ${exists} "${TEAM}/H1"`))
    ).toMatch(/^e OK /u);
    await client.run("f", `SELECT "${TEAM}/H1"`);
    expect(tagged(await client.run("g", `COPY 1 "${TEAM2}/H2"`))).toMatch(
      /^g OK /u
    );
    await client.run("h", `SELECT "${TEAM2}/H2"`);
    expect(await objectIds(client, "i", "FETCH 1 (EMAILID THREADID)")).toEqual(
      source
    );
    await client.close();
  });

  test("a target holding the same bytes makes a new Email with no new quota and no R2 put", async () => {
    const client = await login(bob);
    await client.run("a", `CREATE "${TEAM}/B1"`);
    const stored = await deliver(team, "B1", 25);
    await deliver(bob.accountId, "inbox", 25);
    const head = await bindings.MAIL.head(
      `acct/${bob.accountId}/${stored.hash}`
    );
    const before = {
      messages: await inboxMessages(bob.accountId),
      used: await used(bob.accountId),
    };
    await client.run("b", `SELECT "${TEAM}/B1"`);
    expect(tagged(await client.run("c", "COPY 1 INBOX"))).toMatch(
      /^c OK \[COPYUID /u
    );
    expect(await inboxMessages(bob.accountId)).toBe(before.messages + 1);
    expect(await used(bob.accountId)).toBe(before.used);
    const after = await bindings.MAIL.head(
      `acct/${bob.accountId}/${stored.hash}`
    );
    expect(after?.uploaded).toEqual(head?.uploaded);
    await client.close();
  });

  test("MOVE across Accounts from a Mailbox selected by EXAMINE is refused", async () => {
    const client = await login(bob);
    await client.run("a", `CREATE "${TEAM}/X1"`);
    await deliver(team, "X1", 26);
    await client.run("b", `EXAMINE "${TEAM}/X1"`);
    const before = await inboxMessages(bob.accountId);
    expect(await client.run("c", "MOVE 1 INBOX")).toEqual([
      "c NO Mailbox is read-only",
    ]);
    expect(await inboxMessages(bob.accountId)).toBe(before);
    await client.close();
  });
});

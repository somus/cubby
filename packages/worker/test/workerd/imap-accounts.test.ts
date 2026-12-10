/// <reference types="@cloudflare/vitest-plugin/types" />
// How a session reads other Accounts' Mailboxes (ADR 0038), against stand-in Accounts: an Account
// that does not answer fails LIST, one that refuses the caller lists nothing, at most six are read
// at once, and their lists are kept until the hub watch reports a Mailbox change there.
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";

import type { AccountRpc, VerifiedCaller } from "../../src/contracts";
import type { Env } from "../../src/env";
import type { ImapOp, ImapResult } from "../../src/imap/ops";
import { ImapSession } from "../../src/imap/session";
import type { SessionDeps } from "../../src/imap/session";
import { StatusError } from "../../src/status-error";
import { memoryTransport } from "../support/imap-client";

const bindings = env as unknown as Env;
const PERSONAL = "me000000";

const caller = (others: string[]): VerifiedCaller => ({
  accounts: { [PERSONAL]: { isPersonal: true, isShared: false, name: "me" } },
  displayName: "",
  isOperator: false,
  kind: "appPassword",
  primaryAddress: "me@example.org",
  principalId: PERSONAL,
  roles: Object.fromEntries([
    [PERSONAL, "admin"],
    ...others.map((id) => [id, "reader"]),
  ]),
  sessionState: "s",
  userId: "user",
});

const listOf = (name: string): ImapResult => ({
  epoch: 1,
  mailboxes: [
    {
      id: "1",
      name,
      parentId: null,
      rights: "lrs",
      role: null,
      subscribed: false,
    },
  ],
});

/** A logged-in session whose Accounts answer `imap` as given. */
const session = async (
  others: string[],
  imap: (accountId: string, op: ImapOp) => Promise<ImapResult>,
  overrides: Partial<SessionDeps> = {}
) => {
  const { client, transport } = memoryTransport();
  const who = caller(others);
  const running = new ImapSession(transport, {
    account: (_caller, accountId) =>
      ({ imap: (_ctx, op) => imap(accountId, op) }) as Pick<AccountRpc, "imap">,
    accountNames: () =>
      Promise.resolve(
        others.map((accountId) => ({
          accountId,
          address: null,
          kind: "shared" as const,
          name: accountId,
        }))
      ),
    aclTarget: () => Promise.resolve(null),
    grantHolders: () => Promise.resolve([]),
    appendLimit: 1000,
    bucket: bindings.MAIL,
    enabled: () => Promise.resolve(true),
    limitedDelayMs: 0,
    limits: { auth: { limit: () => Promise.resolve({ success: true }) } },
    log: () => null,
    mapBudget: 1024 * 1024,
    marker: "m",
    metric: () => null,
    principals: () => Promise.resolve([]),
    sessionId: "accounts",
    subrequests: 1_000_000,
    verify: () => Promise.resolve(who),
    ...overrides,
  });
  const done = running.run();
  await client.line();
  await client.run("l", "LOGIN u p");
  return { client, done };
};

const personal = (op: ImapOp): Promise<ImapResult> =>
  Promise.resolve(
    op.op === "list" ? listOf("Notes") : { epoch: 1, states: [] }
  );

describe("other Accounts in LIST", () => {
  test("one that does not answer fails LIST; one that refuses the caller lists nothing", async () => {
    const { client } = await session(["down0000", "gone0000"], (id, op) => {
      if (id === PERSONAL) {
        return personal(op);
      }
      return Promise.reject(
        id === "gone0000"
          ? new StatusError(403, "forbidden")
          : new Error("down")
      );
    });
    expect(await client.run("a", 'LIST "" "*"')).toEqual([
      "a NO [UNAVAILABLE] Try again",
    ]);
    await client.close();
    const { client: again } = await session(["gone0000"], (id, op) =>
      id === PERSONAL
        ? personal(op)
        : Promise.reject(new StatusError(403, "forbidden"))
    );
    expect(await again.run("b", 'LIST "" "*"')).toEqual([
      '* LIST (\\HasNoChildren) "/" "Notes"',
      // The namespace stays reserved for the Account the Session still names.
      '* LIST (\\Noselect \\HasNoChildren) "/" "Shared Folders"',
      "b OK LIST completed",
    ]);
    await again.close();
  });

  test("at most six at once, kept until the hub reports a Mailbox change there", async () => {
    const others = Array.from({ length: 8 }, (_, i) => `acct000${i}`);
    const lists = new Map<string, number>();
    const flight = { max: 0, now: 0 };
    const { 0: watcher, 1: hub } = new WebSocketPair();
    watcher.accept();
    hub.accept();
    const { client } = await session(
      others,
      async (id, op) => {
        if (id === PERSONAL) {
          return personal(op);
        }
        lists.set(id, (lists.get(id) ?? 0) + 1);
        flight.now += 1;
        flight.max = Math.max(flight.max, flight.now);
        await scheduler.wait(5);
        flight.now -= 1;
        return listOf("Ops");
      },
      { watch: () => Promise.resolve(watcher) }
    );
    await client.run("a", "NOOP");
    const first = await client.run("b", 'LIST "" "Shared Folders/*/Ops"');
    expect(first).toHaveLength(9);
    expect(flight.max).toBe(6);
    await client.run("c", 'LIST "" "*"');
    expect([...lists.values()]).toEqual(Array.from({ length: 8 }, () => 1));
    hub.send(
      JSON.stringify({ accountId: "acct0003", changed: { Mailbox: "m2" } })
    );
    // The message reaches the session's end of the socket in a later task.
    await scheduler.wait(10);
    await client.run("e", 'LIST "" "*"');
    expect(lists.get("acct0003")).toBe(2);
    expect(lists.get("acct0004")).toBe(1);
    await client.close();
  });

  test("a Mailbox change the hub reports during a read leaves that read whole, and keeps nothing", async () => {
    const { 0: watcher, 1: hub } = new WebSocketPair();
    watcher.accept();
    hub.accept();
    const lists = { other: 0 };
    let slow = false;
    const { client } = await session(
      ["acct0000"],
      async (id, op) => {
        if (id !== PERSONAL) {
          lists.other += 1;
          return listOf("Ops");
        }
        if (slow && op.op === "list") {
          // The other Account has answered; its change is reported before the read ends.
          hub.send(
            JSON.stringify({ accountId: "acct0000", changed: { Mailbox: "m" } })
          );
          await scheduler.wait(10);
        }
        return personal(op);
      },
      { watch: () => Promise.resolve(watcher) }
    );
    await client.run("a", "NOOP");
    slow = true;
    expect(await client.run("b", 'LIST "" "Shared Folders/*/Ops"')).toEqual([
      '* LIST (\\HasNoChildren) "/" "Shared Folders/acct0000/Ops"',
      "b OK LIST completed",
    ]);
    slow = false;
    await client.run("c", 'LIST "" "*"');
    expect(lists.other).toBe(2);
    await client.close();
  });

  test("GETACL leaves out a sharee the caller may not see", async () => {
    const { client } = await session(
      [],
      (_id, op) => {
        if (op.op === "acl") {
          return Promise.resolve({
            epoch: 1,
            shares: [
              ["p-seen", "lrs"],
              ["p-hidden", "lr"],
            ],
          });
        }
        return personal(op);
      },
      {
        principals: () =>
          Promise.resolve([{ email: "seen@example.org", id: "p-seen" }]),
      }
    );
    expect(await client.run("a", "GETACL Notes")).toEqual([
      '* ACL "Notes" "me@example.org" lrswipkxteacd "seen@example.org" lrs',
      "a OK GETACL completed",
    ]);
    await client.close();
  });
});

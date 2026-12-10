// An IMAP session for the perf suite: driven in memory against one Account's object, its `imap()`
// calls counted, its credential always valid, so a flow counts the Account's work and the RPCs.
import { imapStructure } from "@cubby/mime";
import type { Db } from "@cubby/sql";

import type { AccountRpc, VerifiedCaller } from "../../src/contracts";
import { ImapSession } from "../../src/imap/session";
import type { SessionDeps } from "../../src/imap/session";
import { memoryTransport } from "../support/imap-client";
import type { ImapClient, OutputCount } from "../support/imap-client";

/** Gives the first `count` Emails a one-part structure with the scanner's IMAP fields. */
export const plantStructures = (db: Db, count: number): void => {
  const raw = new TextEncoder().encode(
    "From: a@example.net\r\nSubject: s\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nbody\r\n"
  );
  db.run(
    "UPDATE emails SET bodyStructureJson = ? WHERE id <= ?",
    JSON.stringify(imapStructure(raw)),
    count
  );
};

/** The perf sessions' User: the owner of `accountId`, whose credential is always valid. */
export const perfCaller = (accountId: string): VerifiedCaller => ({
  accounts: { [accountId]: { isPersonal: true, isShared: false, name: "" } },
  displayName: "",
  isOperator: false,
  kind: "appPassword",
  primaryAddress: "me@example.org",
  principalId: accountId,
  roles: { [accountId]: "admin" },
  sessionState: "s",
  userId: "perf-user",
});

/** A perf session of `caller` with `deps`, its other dependencies fixed, logged in. */
const loggedIn = async (
  caller: VerifiedCaller,
  deps: Pick<SessionDeps, "account" | "accountNames" | "bucket" | "marker"> &
    Partial<SessionDeps>,
  output?: OutputCount
): Promise<{ client: ImapClient; done: Promise<void> }> => {
  const { client, transport } = memoryTransport(output ? { output } : {});
  const session = new ImapSession(transport, {
    aclTarget: () => Promise.resolve(null),
    grantHolders: () => Promise.resolve([]),
    appendLimit: 25_000_000,
    enabled: () => Promise.resolve(true),
    limitedDelayMs: 0,
    limits: {
      auth: { limit: () => Promise.resolve({ success: true }) },
    },
    log: () => null,
    mapBudget: 32 * 1024 * 1024,
    metric: () => null,
    principals: () => Promise.resolve([]),
    sessionId: "perf",
    subrequests: 1_000_000,
    verify: () => Promise.resolve(caller),
    ...deps,
  });
  const done = session.run();
  await client.line();
  await client.run("l", "LOGIN me@example.org secret");
  return { client, done };
};

/**
 * A logged-in session of the owner of `personal`, a member of the Shared Account `shared` whose
 * label is `team@example.org`, each Account's `imap()` calls through its own RPC and counted.
 */
export const openSessionAcross = (options: {
  personal: { accountId: string; rpc: AccountRpc };
  shared: { accountId: string; rpc: AccountRpc };
  bucket: R2Bucket;
  marker: string;
  calls: { count: number };
}): Promise<{ client: ImapClient; done: Promise<void> }> => {
  const { calls, personal, shared } = options;
  return loggedIn(
    {
      ...perfCaller(personal.accountId),
      accounts: {
        [personal.accountId]: { isPersonal: true, isShared: false, name: "" },
        [shared.accountId]: { isPersonal: false, isShared: true, name: "team" },
      },
      roles: { [personal.accountId]: "admin", [shared.accountId]: "member" },
    },
    {
      account: (_caller, accountId) => ({
        imap: (ctx, op) => {
          calls.count += 1;
          const { rpc } = accountId === shared.accountId ? shared : personal;
          return rpc.imap(ctx, op);
        },
      }),
      accountNames: () =>
        Promise.resolve([
          {
            accountId: shared.accountId,
            address: "team@example.org",
            kind: "shared" as const,
            name: "team",
          },
        ]),
      bucket: options.bucket,
      marker: options.marker,
    }
  );
};

/** A logged-in session on `accountId` through `rpc`, with `calls` counting its `imap()` calls. */
export const openSession = (options: {
  accountId: string;
  rpc: AccountRpc;
  bucket: R2Bucket;
  marker: string;
  calls: { count: number };
  watch?: SessionDeps["watch"];
  /** Counts the session's writes to the client. */
  output?: OutputCount;
}): Promise<{ client: ImapClient; done: Promise<void> }> => {
  const { accountId, calls, rpc } = options;
  return loggedIn(
    perfCaller(accountId),
    {
      account: () => ({
        imap: (ctx, op) => {
          calls.count += 1;
          return rpc.imap(ctx, op);
        },
      }),
      accountNames: () => Promise.resolve([]),
      bucket: options.bucket,
      marker: options.marker,
      ...(options.watch ? { watch: options.watch } : {}),
    },
    options.output
  );
};

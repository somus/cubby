import { DirectoryStore, newAppPassword } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
/// <reference types="@cloudflare/vitest-plugin/types" />
// Restricted app passwords (ADR 0065) through the real Worker, Directory, Account and Push hub
// objects. Until each route enforces its Permissions, a password with `allow` writes nothing, as a
// read-only one (ADR 0056) does: over JMAP HTTP and WebSocket, blobs, IMAP and SMTP submission,
// and it is refused the admin API. The Session names its Permissions.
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
const EXT = "urn:cubby:ext";

const ALLOW = ["mail:organise", "mail:send", "read"];

type Invocation = [string, Record<string, unknown>, string];

interface Login {
  accountId: string;
  userId: string;
  address: string;
  secret: string;
}

const PLACED = { at: 1, colo: "MRS", continent: "EU", via: "jmap" } as const;

/** What every write of a password that writes nothing answers, on every Account. */
const REFUSED = ["error", { type: "accountReadOnly" }, "0"];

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

/** A User on example.com with an app password restricted to `allow`, or an unrestricted one. */
const user = (local: string, allow: string[] | null): Promise<Login> =>
  inDirectory(async (store) => {
    const address = `${local}@example.com`;
    const created = store.createUser({ address, displayName: local }).unwrap();
    store.recordPlacement(created.account.id, PLACED).unwrap();
    const password = await newAppPassword();
    store
      .createAppPassword(created.user.id, "agent", password.hash, {
        accountIds: null,
        allow,
        readOnly: false,
      })
      .unwrap();
    return {
      accountId: created.account.id,
      address,
      secret: password.secret,
      userId: created.user.id,
    };
  });

const inAccount = <T>(accountId: string, run: (store: AccountStore) => T) =>
  runInDurableObject(
    bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(accountId)
    ) as DurableObjectStub<Account>,
    (_instance: Account, state) =>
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
  methodCalls: Invocation[]
): Promise<Invocation[]> => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using: [CORE, MAIL, SUBMISSION] }),
    headers: { ...bearer(login), "content-type": "application/json" },
    method: "POST",
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { methodResponses: Invocation[] })
    .methodResponses;
};

/** The login's Personal Account as the Session lists it. */
const sessionAccount = async (login: Login) => {
  const response = await fetchWorker("/.well-known/jmap", {
    headers: bearer(login),
  });
  expect(response.status).toBe(200);
  const { accounts } = (await response.json()) as {
    accounts: Record<
      string,
      {
        isReadOnly: boolean;
        accountCapabilities: Record<string, Record<string, unknown>>;
      }
    >;
  };
  return accounts[login.accountId];
};

/** The writes a restricted password tries on its Personal Account, each its own request. */
const writes = (accountId: string, emailId: string): Invocation[] => [
  ["Mailbox/set", { accountId, create: { m: { name: "Agent" } } }, "0"],
  [
    "Email/set",
    { accountId, update: { [emailId]: { "keywords/$seen": true } } },
    "0",
  ],
  [
    "EmailSubmission/set",
    { accountId, create: { s: { emailId, identityId: "i1" } } },
    "0",
  ],
];

const deliver = async (accountId: string) => {
  const inbox = await inAccount(accountId, (store) =>
    store.mailboxIdByRole("inbox")
  );
  const hash = `allow${accountId.slice(0, 8)}`.toLowerCase();
  const raw =
    "Subject: Note\r\nMessage-ID: <allow@example.org>\r\n\r\nhello\r\n";
  await bindings.MAIL.put(`acct/${accountId}/${hash}`, raw);
  return inAccount(
    accountId,
    (store) =>
      store
        .deliver(
          {
            ...record(),
            blobHash: hash,
            messageId: ["allow@example.org"],
            size: raw.length,
            subject: "Note",
          },
          { keywords: [], mailboxIds: [inbox] }
        )
        .unwrap().emailId
  );
};

const binding = {
  certExpiresAt: null,
  remoteAddress: null,
  secure: true,
  source: "binding",
} as const;

const tagged = (lines: string[]) => lines.at(-1) ?? "";

let agent: Login;
let open: Login;
let emailId = "";

beforeAll(async () => {
  await inDirectory((store) => {
    const { id } = store.addDomain("example.com", "zone-example").unwrap();
    for (const status of ["routing", "routed"] as const) {
      store.recordDomainStep(id, { name: status, status }).unwrap();
    }
    store.setSetting("imap.enabled", true, null);
    store.setSetting("smtp.enabled", true, null);
  });
  agent = await user("agent", ALLOW);
  open = await user("open", null);
  emailId = await deliver(agent.accountId);
});

describe("a restricted app password", () => {
  test("the Session lists its Accounts read only and names its Permissions", async () => {
    const restricted = await sessionAccount(agent);
    expect(restricted?.isReadOnly).toBe(true);
    expect(restricted?.accountCapabilities[EXT]?.appPassword).toEqual({
      allow: ALLOW,
    });
    const unrestricted = await sessionAccount(open);
    expect(unrestricted?.isReadOnly).toBe(false);
    expect(unrestricted?.accountCapabilities[EXT]).not.toHaveProperty(
      "appPassword"
    );
  });

  test("reads, and is refused every JMAP write over HTTP", async () => {
    const [got] = await jmap(agent, [
      ["Email/get", { accountId: agent.accountId, ids: [emailId] }, "0"],
    ]);
    expect(got?.[0]).toBe("Email/get");
    const calls = writes(agent.accountId, emailId);
    const answers = await Promise.all(calls.map((call) => jmap(agent, [call])));
    expect(answers).toEqual(calls.map(() => [REFUSED]));
    expect(
      await inAccount(agent.accountId, (store) => store.getEmail(emailId))
    ).toHaveProperty("keywords", []);
  });

  test("is refused every JMAP write over a WebSocket, forwarded and after the hub hibernates", async () => {
    const execution = createExecutionContext();
    const connect = async () => {
      forgetCredentials(bindings);
      const response = await worker.fetch(
        new Request("https://mail.example.com/jmap/ws", {
          headers: {
            ...bearer(agent),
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
          using: [CORE, MAIL, SUBMISSION],
        })
      );
      return answered;
    };
    const [create, update] = writes(agent.accountId, emailId) as [
      Invocation,
      Invocation,
    ];
    // The first call reads the caller from the Directory; a second connection's calls then run as
    // the caller HTTP forwarded with it, its scope parsed by the hub. The edge's refusal carries no
    // description, so a scope the hub dropped would show as the Account's refusal of a reader.
    const first = await connect();
    expect(await answer(first, update)).toEqual([REFUSED]);
    const second = await connect();
    expect(await answer(second, create)).toEqual([REFUSED]);
    await evictDurableObject(
      bindings.PUSH_HUB.get(bindings.PUSH_HUB.idFromName(agent.userId))
    );
    expect(await answer(second, create)).toEqual([REFUSED]);
    first.close(1000, "done");
    second.close(1000, "done");
    await waitOnExecutionContext(execution);
    expect(
      await inAccount(agent.accountId, (store) => store.getEmail(emailId))
    ).toHaveProperty("keywords", []);
  });

  test("cannot upload a blob, may download one, and cannot use the admin API", async () => {
    const upload = await fetchWorker(`/jmap/upload/${agent.accountId}`, {
      body: "bytes",
      headers: { ...bearer(agent), "content-type": "text/plain" },
      method: "POST",
    });
    expect(upload.status).toBe(403);
    const [got] = await jmap(agent, [
      [
        "Email/get",
        {
          accountId: agent.accountId,
          ids: [emailId],
          properties: ["blobId"],
        },
        "0",
      ],
    ]);
    const [{ blobId = "" } = {}] = (got?.[1]?.list ?? []) as {
      blobId?: string;
    }[];
    const download = await fetchWorker(
      `/jmap/download/${agent.accountId}/${blobId}/m.eml`,
      { headers: bearer(agent) }
    );
    expect(download.status).toBe(200);
    const admin = await fetchWorker("/admin/users", { headers: bearer(agent) });
    expect(admin.status).toBe(403);
  });

  test("over IMAP selects as EXAMINE does and writes nothing", async () => {
    const socket = SELF.connect("imap:993");
    const client = new ImapClient(socket.readable, socket.writable);
    client.write(preamble(bindings.IMAP_PREAMBLE_SECRET ?? "", binding));
    await client.line();
    forgetCredentials(bindings);
    expect(
      tagged(await client.run("l", `LOGIN ${agent.address} "${agent.secret}"`))
    ).toMatch(/^l OK /u);
    expect(tagged(await client.run("s", "SELECT INBOX"))).toBe(
      "s OK [READ-ONLY] SELECT completed"
    );
    for (const [tag, command] of [
      ["f", "STORE 1 +FLAGS (\\Seen)"],
      ["m", "MOVE 1 Trash"],
      ["a", "APPEND INBOX {5+}\r\nhello"],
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
      await client.send(`AUTH PLAIN ${plain(agent.address, agent.secret)}`)
    ).toBe("235 2.7.0 Authentication successful");
    expect(await client.send(`MAIL FROM:<${agent.address}>`)).toBe(
      "550 5.7.1 Not authorised to send as this address"
    );
  });
});

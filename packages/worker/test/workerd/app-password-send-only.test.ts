import { DirectoryStore, newAppPassword } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
// A send-only app password (ADR 0065), `allow` of mail:send alone, through the real Worker,
// Directory and Account objects: it sends over SMTP submission as any address its User may, and
// every other route refuses it at login.
import {
  createExecutionContext,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import type { Directory } from "../../src/directory/directory-do";
import type { Env } from "../../src/env";
import { forgetCredentials } from "../../src/http/auth";
import worker from "../../src/index";
import { preamble } from "../../src/mail-session/preamble";
import { ImapClient } from "../support/imap-client";
import { data, message, plain, SmtpClient } from "../support/smtp-client";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "send-only-marker";
bindings.IMAP_PREAMBLE_SECRET = "send-only-preamble";

const SEND_ONLY = "This app password may only send mail";
const PLACED = { at: 1, colo: "MRS", continent: "EU", via: "jmap" } as const;
const ADDRESS = "dana@sends.example";
const DESK = "desk@sends.example";
const BOB = "bob@example.net";

const binding = {
  certExpiresAt: null,
  remoteAddress: null,
  secure: true,
  source: "binding",
} as const;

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

const accountStub = (accountId: string) =>
  bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(accountId)
  ) as DurableObjectStub<Account>;

/** Replaces the Account's SEND binding with a recorder of what it sends. */
const recordSends = async (accountId: string) => {
  const sent: { from: string; to: string }[] = [];
  await runInDurableObject(accountStub(accountId), (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      SEND: {
        send: (mail: { from: string; to: string }) => {
          sent.push({ from: mail.from, to: mail.to });
          return Promise.resolve({ messageId: "provider-1" });
        },
      } as unknown as SendEmail,
    };
  });
  return sent;
};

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

let accountId = "";
let desk = "";
let full = "";
let sendOnly = "";
let deskOnly = "";

/** An app password of Dana's, restricted to `allow` and, when given, `accountIds`. */
const password = (
  userId: string,
  allow: string[] | null,
  accountIds: string[] | null = null
): Promise<string> =>
  inDirectory(async (store) => {
    const created = await newAppPassword();
    store
      .createAppPassword(userId, "relay", created.hash, {
        accountIds,
        allow,
        readOnly: false,
      })
      .unwrap();
    return created.secret;
  });

beforeAll(async () => {
  const userId = await inDirectory((store) => {
    const { id } = store.addDomain("sends.example", "zone-sends").unwrap();
    for (const status of ["routing", "routed", "sending", "ready"] as const) {
      store.recordDomainStep(id, { name: status, status }).unwrap();
    }
    store.setSetting("imap.enabled", true, null);
    store.setSetting("smtp.enabled", true, null);
    const created = store
      .createUser({ address: ADDRESS, displayName: "Dana" })
      .unwrap();
    store.recordPlacement(created.account.id, PLACED).unwrap();
    accountId = created.account.id;
    const shared = store.createSharedAccount({ name: "desk" }).unwrap();
    store.recordPlacement(shared.id, PLACED).unwrap();
    store.addAddress(DESK, shared.id).unwrap();
    store.grant(created.user.id, shared.id, "admin").unwrap();
    desk = shared.id;
    return created.user.id;
  });
  full = await password(userId, null);
  sendOnly = await password(userId, ["mail:send"]);
  deskOnly = await password(userId, ["mail:send"], [desk]);
  // The Shared Account's Identity, as its admin makes it.
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({
      methodCalls: [
        [
          "Identity/set",
          { accountId: desk, create: { d: { email: DESK } } },
          "0",
        ],
      ],
      using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:submission"],
    }),
    headers: {
      authorization: `Bearer ${full}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  expect(await response.json()).toHaveProperty([
    "methodResponses",
    0,
    1,
    "created",
    "d",
  ]);
});

/** An authenticated SMTP submission session as `secret`. */
const smtpLogin = async (secret: string) => {
  const socket = SELF.connect("submission:465");
  const client = new SmtpClient(socket.readable, socket.writable);
  client.write(preamble(bindings.IMAP_PREAMBLE_SECRET ?? "", binding));
  await client.reply();
  await client.send("EHLO client.example");
  forgetCredentials(bindings);
  expect(await client.send(`AUTH PLAIN ${plain(ADDRESS, secret)}`)).toBe(
    "235 2.7.0 Authentication successful"
  );
  return client;
};

/** One message from `from` to Bob; the reply to its end of data. */
const send = async (client: SmtpClient, from: string) => {
  expect(await client.send(`MAIL FROM:<${from}>`)).toBe("250 2.1.0 Sender OK");
  expect(await client.send(`RCPT TO:<${BOB}>`)).toBe("250 2.1.5 Recipient OK");
  return data(
    client,
    message(`From: ${from}\nTo: ${BOB}\nSubject: relayed\nMessage-ID: <r@x>`)
  );
};

describe("a send-only app password", () => {
  test("sends over SMTP submission, and the message goes out", async () => {
    const sent = await recordSends(accountId);
    const client = await smtpLogin(sendOnly);
    expect(await send(client, ADDRESS)).toMatch(
      /^250 2\.0\.0 Ok: queued as \d+$/u
    );
    expect(await client.send("QUIT")).toBe("221 2.0.0 Bye");
    expect(await runDurableObjectAlarm(accountStub(accountId))).toBe(true);
    expect(sent).toEqual([{ from: ADDRESS, to: BOB }]);
  });

  test("limited to a Shared Account, sends as its address and not as the Personal one", async () => {
    const sent = await recordSends(desk);
    const client = await smtpLogin(deskOnly);
    expect(await client.send(`MAIL FROM:<${ADDRESS}>`)).toMatch(
      /^550 5\.7\.1 /u
    );
    expect(await send(client, DESK)).toMatch(
      /^250 2\.0\.0 Ok: queued as \d+$/u
    );
    expect(await client.send("QUIT")).toBe("221 2.0.0 Bye");
    expect(await runDurableObjectAlarm(accountStub(desk))).toBe(true);
    expect(sent).toEqual([{ from: DESK, to: BOB }]);
  });

  test("is refused at IMAP login, as no failed login: the right password still logs in", async () => {
    const socket = SELF.connect("imap:993");
    const client = new ImapClient(socket.readable, socket.writable);
    client.write(preamble(bindings.IMAP_PREAMBLE_SECRET ?? "", binding));
    await client.line();
    forgetCredentials(bindings);
    const refused = `NO [AUTHORIZATIONFAILED] ${SEND_ONLY}`;
    // Three failed logins would close the session; these are no failures.
    const first = await client.run("a", `LOGIN ${ADDRESS} "${sendOnly}"`);
    expect(first.at(-1)).toBe(`a ${refused}`);
    const second = await client.run("b", `LOGIN ${ADDRESS} "${sendOnly}"`);
    expect(second.at(-1)).toBe(`b ${refused}`);
    const sasl = await client.run(
      "c",
      `AUTHENTICATE PLAIN ${plain(ADDRESS, sendOnly)}`
    );
    expect(sasl.at(-1)).toBe(`c ${refused}`);
    const lines = await client.run("d", `LOGIN ${ADDRESS} "${full}"`);
    expect(lines.at(-1)).toMatch(/^d OK /u);
    await client.run("o", "LOGOUT");
  });

  test("is refused 403 on JMAP, upload, download, push, CardDAV and CalDAV", async () => {
    const bearer = { authorization: `Bearer ${sendOnly}` };
    const basic = {
      authorization: `Basic ${btoa(`${ADDRESS}:${sendOnly}`)}`,
    };
    const json = async (path: string, init: RequestInit = {}) => {
      const response = await fetchWorker(path, {
        ...init,
        headers: { ...bearer, ...init.headers },
      });
      return { body: await response.json(), status: response.status };
    };
    const forbidden = {
      body: { code: "forbidden", message: SEND_ONLY },
      status: 403,
    };
    expect(await json("/.well-known/jmap")).toEqual(forbidden);
    expect(
      await json("/jmap/api", {
        body: JSON.stringify({
          methodCalls: [["Core/echo", {}, "0"]],
          using: ["urn:ietf:params:jmap:core"],
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    ).toEqual(forbidden);
    expect(
      await json(`/jmap/upload/${accountId}`, {
        body: "hello",
        headers: { "content-type": "text/plain" },
        method: "POST",
      })
    ).toEqual(forbidden);
    expect(await json(`/jmap/download/${accountId}/Gabc/a.txt`)).toEqual(
      forbidden
    );
    expect(await json("/jmap/eventsource?types=*&closeafter=state")).toEqual(
      forbidden
    );
    expect(
      await json("/jmap/ws", { headers: { upgrade: "websocket" } })
    ).toEqual(forbidden);
    expect(await json("/jmap/ws-ticket", { method: "POST" })).toEqual(
      forbidden
    );
    const davAnswer = async (method: string, path: string) => {
      const response = await fetchWorker(path, {
        headers: { ...basic, depth: "0" },
        method,
      });
      return { body: await response.text(), status: response.status };
    };
    const davForbidden = { body: SEND_ONLY, status: 403 };
    expect(await davAnswer("PROPFIND", "/dav/")).toEqual(davForbidden);
    expect(await davAnswer("PROPFIND", `/dav/${accountId}/calendars/`)).toEqual(
      davForbidden
    );
    expect(
      await davAnswer("OPTIONS", `/dav/${accountId}/addressbooks/`)
    ).toEqual(davForbidden);
  });

  test("keeps the admin API's refusal of a scoped password", async () => {
    const response = await fetchWorker("/admin/users", {
      headers: { authorization: `Bearer ${sendOnly}` },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      code: "forbidden",
      message: "A scoped app password cannot use the admin API",
    });
  });

  test("is refused by the Account itself on any entry but SMTP", async () => {
    const ctx = {
      allow: ["mail:send"] as const,
      marker: bindings.INTERNAL_MARKER,
      requestId: "send-only",
      role: "admin" as const,
      userId: "u",
      via: "jmap" as const,
    };
    await runInDurableObject(
      accountStub(accountId),
      async (instance: Account) => {
        expect(() => instance.currentState(ctx)).toThrow(SEND_ONLY);
        await expect(
          instance.currentState({ ...ctx, via: "smtp" })
        ).resolves.toHaveProperty("accountId", accountId);
      }
    );
  });
});

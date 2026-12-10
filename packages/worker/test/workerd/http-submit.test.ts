import {
  DirectoryStore,
  newAppPassword,
  newSessionToken,
} from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
// HTTP submission (`POST /submit`) through the real Worker, Directory and Account objects: SMTP
// submission's rules for one raw message, the one HTTP route a send-only app password (ADR 0065)
// reaches.
import {
  createExecutionContext,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import type { Directory } from "../../src/directory/directory-do";
import type { Env } from "../../src/env";
import { forgetCredentials } from "../../src/http/auth";
import worker from "../../src/index";
import { SMTP_SIZE } from "../../src/smtp/prepare";
import { message } from "../support/smtp-client";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "http-submit-marker";

const SEND_ONLY = "This app password may only send mail";
const NO_SEND = "This app password may not send mail";
const PLACED = { at: 1, colo: "MRS", continent: "EU", via: "jmap" } as const;
const ADDRESS = "erin@submits.example";
const DESK = "desk@submits.example";
const BOB = "bob@example.net";
const CAROL = "carol@example.net";
const DAVE = "dave@example.net";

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

interface Sent {
  from: string;
  to: string;
  raw: string;
}

/** Replaces the Account's SEND binding with a recorder of what it sends, the bytes included. */
const recordSends = async (accountId: string) => {
  const sent: Sent[] = [];
  await runInDurableObject(accountStub(accountId), (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      SEND: {
        send: async (mail: {
          from: string;
          to: string;
          raw: ReadableStream;
        }) => {
          sent.push({
            from: mail.from,
            raw: await new Response(mail.raw).text(),
            to: mail.to,
          });
          return { messageId: "provider-1" };
        },
      } as unknown as SendEmail,
    };
  });
  return sent;
};

/** An Account's Sent Mailbox: each Email's subject, blob and Keywords. */
const sentCopies = (id: string) =>
  runInDurableObject(accountStub(id), (_object, state) =>
    state.storage.sql
      .exec(
        `SELECT e.subject, e.blobHash, group_concat(k.keyword) AS keywords
           FROM emails e JOIN memberships m ON m.emailId = e.id
           JOIN mailboxes b ON b.id = m.mailboxId AND b.role = 'sent'
           LEFT JOIN keywords k ON k.emailId = e.id
           GROUP BY e.id ORDER BY e.id`
      )
      .toArray()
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

let accountId = "";
let desk = "";
let full = "";
let sendOnly = "";
let deskOnly = "";
let readOnly = "";
let organiser = "";
let session = "";

/** An app password of Erin's with the given scope. */
const password = (
  userId: string,
  scope: {
    allow?: string[] | null;
    accountIds?: string[] | null;
    readOnly?: boolean;
  }
): Promise<string> =>
  inDirectory(async (store) => {
    const created = await newAppPassword();
    store
      .createAppPassword(userId, "relay", created.hash, {
        accountIds: scope.accountIds ?? null,
        allow: scope.allow ?? null,
        readOnly: scope.readOnly ?? false,
      })
      .unwrap();
    return created.secret;
  });

beforeAll(async () => {
  const userId = await inDirectory((store) => {
    const { id } = store.addDomain("submits.example", "zone-submits").unwrap();
    for (const status of ["routing", "routed", "sending", "ready"] as const) {
      store.recordDomainStep(id, { name: status, status }).unwrap();
    }
    const created = store
      .createUser({ address: ADDRESS, displayName: "Erin" })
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
  full = await password(userId, {});
  sendOnly = await password(userId, { allow: ["mail:send"] });
  deskOnly = await password(userId, {
    accountIds: [desk],
    allow: ["mail:send"],
  });
  readOnly = await password(userId, { readOnly: true });
  organiser = await password(userId, { allow: ["read", "mail:organise"] });
  session = await inDirectory(async (store) => {
    const created = await newSessionToken();
    store.createSessionToken(userId, created.hash).unwrap();
    return created.secret;
  });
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

/** `POST /submit` of `body` as `secret`, with `query` and `type`; the status and JSON answer. */
const submit = async (
  secret: string,
  body: string | Uint8Array,
  query = "",
  type = "message/rfc822"
) => {
  const response = await fetchWorker(`/submit${query}`, {
    body,
    headers: { authorization: `Bearer ${secret}`, "content-type": type },
    method: "POST",
  });
  return { body: await response.json(), status: response.status };
};

const queued = { body: { id: expect.stringMatching(/^\d+$/u) }, status: 202 };

describe("POST /submit", () => {
  test("a send-only password sends, its recipients from the header, and the message goes out", async () => {
    const sent = await recordSends(accountId);
    expect(
      await submit(
        sendOnly,
        message(
          `From: ${ADDRESS}\nTo: ${BOB}\nSubject: one\nMessage-ID: <h1@x>`
        )
      )
    ).toEqual(queued);
    expect(await runDurableObjectAlarm(accountStub(accountId))).toBe(true);
    expect(sent.map(({ from, to }) => ({ from, to }))).toEqual([
      { from: ADDRESS, to: BOB },
    ]);
  });

  test("takes the envelope from the query in place of the header's", async () => {
    const sent = await recordSends(accountId);
    expect(
      await submit(
        sendOnly,
        message(
          `From: ${ADDRESS}\nTo: ${BOB}\nSubject: two\nMessage-ID: <h2@x>`
        ),
        `?from=${encodeURIComponent(ADDRESS)}&rcpt=${encodeURIComponent(CAROL)}`
      )
    ).toEqual(queued);
    expect(await runDurableObjectAlarm(accountStub(accountId))).toBe(true);
    expect(sent.map(({ to }) => to)).toEqual([CAROL]);
  });

  test("sends to To, Cc and Bcc, and strips Bcc from the message sent", async () => {
    const sent = await recordSends(accountId);
    expect(
      await submit(
        sendOnly,
        message(
          `From: ${ADDRESS}\nTo: ${BOB}\nCc: Carol <${CAROL}>, ${BOB}\nBcc: ${DAVE}\nSubject: three\nMessage-ID: <h3@x>`
        )
      )
    ).toEqual(queued);
    expect(await runDurableObjectAlarm(accountStub(accountId))).toBe(true);
    expect(sent.map(({ to }) => to).toSorted()).toEqual([BOB, CAROL, DAVE]);
    for (const { raw } of sent) {
      expect(raw).toContain("Subject: three");
      expect(raw).not.toMatch(/^Bcc:/imu);
      expect(raw).not.toContain(DAVE);
    }
  });

  test("limited to a Shared Account, sends as its address and not as the Personal one", async () => {
    const sent = await recordSends(desk);
    expect(
      await submit(
        deskOnly,
        message(
          `From: ${ADDRESS}\nTo: ${BOB}\nSubject: four\nMessage-ID: <h4@x>`
        )
      )
    ).toEqual({
      body: {
        code: "forbidden",
        message: "Not authorised to send as this address",
      },
      status: 403,
    });
    expect(
      await submit(
        deskOnly,
        message(`From: ${DESK}\nTo: ${BOB}\nSubject: four\nMessage-ID: <h4@x>`)
      )
    ).toEqual(queued);
    expect(await runDurableObjectAlarm(accountStub(desk))).toBe(true);
    expect(sent.map(({ from, to }) => ({ from, to }))).toEqual([
      { from: DESK, to: BOB },
    ]);
  });

  test("a send as the Shared Account's Identity files one read copy of the sent bytes in its Sent; its retry and a Personal send file none", async () => {
    const before = await sentCopies(desk);
    const text = message(
      `From: ${DESK}\nTo: ${BOB}\nSubject: team reply\nMessage-ID: <h-team@x>`
    );
    const first = await submit(deskOnly, text);
    expect(first).toEqual(queued);
    expect(await submit(deskOnly, text)).toEqual(first);
    const [submission] = await runInDurableObject(
      accountStub(desk),
      (_object, state) =>
        state.storage.sql
          .exec("SELECT mimeHash FROM submissions ORDER BY id DESC LIMIT 1")
          .toArray()
    );
    const after = await sentCopies(desk);
    expect(after.slice(before.length)).toEqual([
      {
        blobHash: submission?.mimeHash,
        keywords: "$seen",
        subject: "team reply",
      },
    ]);
    expect(
      await submit(
        full,
        message(
          `From: ${ADDRESS}\nTo: ${BOB}\nSubject: personal\nMessage-ID: <h-personal@x>`
        )
      )
    ).toEqual(queued);
    expect(await sentCopies(accountId)).toEqual([]);
    const team = await recordSends(desk);
    const personal = await recordSends(accountId);
    expect(await runDurableObjectAlarm(accountStub(desk))).toBe(true);
    expect(await runDurableObjectAlarm(accountStub(accountId))).toBe(true);
    expect([...team, ...personal].map(({ from }) => from)).toEqual([
      DESK,
      ADDRESS,
    ]);
  });

  test("refuses a read-only password, and a restricted one without mail:send, as SMTP does", async () => {
    const text = message(
      `From: ${ADDRESS}\nTo: ${BOB}\nSubject: five\nMessage-ID: <h5@x>`
    );
    const refused = {
      body: { code: "forbidden", message: NO_SEND },
      status: 403,
    };
    expect(await submit(readOnly, text)).toEqual(refused);
    expect(await submit(organiser, text)).toEqual(refused);
  });

  test("refuses a session token, as SMTP takes app passwords only", async () => {
    expect(
      await submit(
        session,
        message(`From: ${ADDRESS}\nTo: ${BOB}\nSubject: s\nMessage-ID: <hs@x>`)
      )
    ).toEqual({
      body: { code: "forbidden", message: "An app password is required" },
      status: 403,
    });
  });

  test("an unrestricted password sends too", async () => {
    const sent = await recordSends(accountId);
    expect(
      await submit(
        full,
        message(
          `From: ${ADDRESS}\nTo: ${BOB}\nSubject: six\nMessage-ID: <h6@x>`
        )
      )
    ).toEqual(queued);
    expect(await runDurableObjectAlarm(accountStub(accountId))).toBe(true);
    expect(sent.map(({ to }) => to)).toEqual([BOB]);
  });

  test("refuses another type, no recipients, an address it may not send as, and a message too big", async () => {
    const text = message(
      `From: ${ADDRESS}\nTo: ${BOB}\nSubject: seven\nMessage-ID: <h7@x>`
    );
    expect(await submit(sendOnly, text, "", "text/plain")).toEqual({
      body: {
        code: "unsupportedMediaType",
        message: "The request content type is not message/rfc822",
      },
      status: 415,
    });
    expect(
      await submit(
        sendOnly,
        message(`From: ${ADDRESS}\nSubject: seven\nMessage-ID: <h7@x>`)
      )
    ).toEqual({
      body: { code: "invalidArguments", message: "No valid recipients" },
      status: 400,
    });
    expect(
      await submit(
        sendOnly,
        message(
          `From: someone@elsewhere.example\nTo: ${BOB}\nSubject: seven\nMessage-ID: <h7@x>`
        )
      )
    ).toEqual({
      body: {
        code: "forbidden",
        message: "Not authorised to send as this address",
      },
      status: 403,
    });
    expect(await submit(sendOnly, text, "?rcpt=not-an-address")).toEqual({
      body: {
        code: "invalidArguments",
        message: "Bad recipient address syntax",
      },
      status: 400,
    });
    const big = new TextEncoder().encode(
      message(`From: ${ADDRESS}\nTo: ${BOB}`, "x".repeat(SMTP_SIZE))
    );
    expect(await submit(sendOnly, big)).toEqual({
      body: { code: "tooLarge", message: "Message too big" },
      status: 413,
    });
  });

  test("leaves a send-only password refused on every other route", async () => {
    const response = await fetchWorker("/jmap/api", {
      body: "{}",
      headers: {
        authorization: `Bearer ${sendOnly}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      code: "forbidden",
      message: SEND_ONLY,
    });
  });

  test("is the Account's one entry besides SMTP for a send-only context", async () => {
    const ctx = {
      allow: ["mail:send"] as const,
      marker: bindings.INTERNAL_MARKER,
      requestId: "send-only",
      role: "admin" as const,
      userId: "u",
    };
    await runInDurableObject(
      accountStub(accountId),
      async (instance: Account) => {
        for (const via of ["jmap", "upload", "imap", "dav"] as const) {
          expect(() => instance.currentState({ ...ctx, via })).toThrow(
            SEND_ONLY
          );
        }
        await expect(
          instance.currentState({ ...ctx, via: "httpSubmit" })
        ).resolves.toHaveProperty("accountId", accountId);
      }
    );
  });
});

/* oxlint-disable no-await-in-loop -- each transcript is one ordered conversation */
// The SMTP session (ADR 0036) driven in memory against a scripted Account: the Account's refusals
// and faults, the security paths (`docs/smtp-conformance.md` A1 and A2), the caps and timeouts, the DATA
// buffers' memory, and the no-relay property: no transcript reaches 354 or a submit before 235.
import * as fc from "fast-check";
import { describe, expect, test, vi } from "vitest";

import type { AccountRpc, VerifiedCaller } from "../../src/contracts";
import { heldMemory } from "../../src/mail-session/memory";
import type { SmtpOp, SmtpResult } from "../../src/smtp/ops";
import { SmtpSession } from "../../src/smtp/session";
import type { SmtpSessionDeps } from "../../src/smtp/session";
import { FakeBucket } from "../support/fake-bucket";
import { data, message, plain, SmtpClient } from "../support/smtp-client";

const CALLER = {
  accounts: { acct: { isPersonal: true, isShared: false, name: "" } },
  displayName: "",
  isOperator: false,
  kind: "appPassword",
  primaryAddress: "me@example.org",
  principalId: "acct",
  roles: { acct: "admin" },
  sessionState: "s",
  userId: "user",
} satisfies VerifiedCaller;

const PREFLIGHT = {
  identities: [{ email: "me@example.org", id: "1", ready: true }],
  remaining: 100,
  retry: null,
};

const QUEUED = { duplicate: false, submissionId: "9" } as const;

const LONG = { data: 60_000, idle: 60_000, preAuth: 60_000, session: 60_000 };

type Answer = (
  op: SmtpOp,
  accountId: string
) => SmtpResult | Promise<SmtpResult>;

/** Preflights answer `PREFLIGHT`, submits `QUEUED`, discards `discarded`. */
const accepting: Answer = (op) => {
  if (op.op === "preflight") {
    return PREFLIGHT;
  }
  return op.op === "submit" ? QUEUED : { discarded: true };
};

/** A session in memory whose Account answers `answer`, recording every op and its Account. */
const scripted = (
  answer: Answer = accepting,
  overrides: Partial<SmtpSessionDeps> = {}
) => {
  const ops: SmtpOp[] = [];
  const accounts: string[] = [];
  const bucket = new FakeBucket();
  const toServer = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const session = new SmtpSession(
    {
      // The session closes its writer itself, which ends the client's input.
      close: () => Promise.resolve(),
      readable: toServer.readable,
      remoteAddress: null,
      secure: true,
      source: "binding",
      writable: toClient.writable,
    },
    {
      account: (_caller, accountId) =>
        ({
          smtp: (_ctx, op) => {
            ops.push(op);
            accounts.push(accountId);
            return Promise.resolve().then(() => answer(op, accountId));
          },
        }) satisfies Pick<AccountRpc, "smtp">,
      bucket: bucket as unknown as R2Bucket,
      enabled: () => Promise.resolve(true),
      host: "mail.example.org",
      limitedDelayMs: 0,
      limits: { auth: { limit: () => Promise.resolve({ success: true }) } },
      log: () => null,
      marker: "m",
      memoryBudget: 24 * 1024 * 1024,
      metric: () => null,
      resolve: () => Promise.resolve("acct"),
      sandbox: () => Promise.resolve(null),
      sessionId: "s",
      times: LONG,
      verify: () => Promise.resolve(CALLER),
      ...overrides,
    }
  );
  const done = session.run();
  const client = new SmtpClient(toClient.readable, toServer.writable);
  return { accounts, bucket, client, done, ops };
};

const ready = async (client: SmtpClient) => {
  await client.reply();
  await client.send("EHLO c");
  expect(
    await client.send(`AUTH PLAIN ${plain("me@example.org", "pw")}`)
  ).toMatch(/^235 /u);
};

const send = async (client: SmtpClient, from = "me@example.org") => {
  await client.send("MAIL FROM:<me@example.org>");
  await client.send("RCPT TO:<r@example.net>");
  return data(client, message(`From: ${from}\nSubject: s`));
};

const refusal = (
  refused: string,
  reply: string,
  description: string
): SmtpResult => ({ description, refused, reply }) as SmtpResult;

/** Ends a session from the client's side and waits for it to close. */
const finish = async (opened: { client: SmtpClient; done: Promise<void> }) => {
  await opened.client.close();
  await opened.done;
};

describe("the Account's answers", () => {
  test("a suspended Account is refused at MAIL", async () => {
    const opened = scripted(() =>
      refusal("suspended", "550 5.7.1", "sending is suspended for this Account")
    );
    await ready(opened.client);
    expect(await opened.client.send("MAIL FROM:<me@example.org>")).toBe(
      "550 5.7.1 sending is suspended for this Account"
    );
    await finish(opened);
  });

  test("a Domain not ready is 451 4.3.5 before any put; a hard quota refusal is 452 4.2.2", async () => {
    const notReady = scripted(() => ({
      ...PREFLIGHT,
      identities: [{ email: "me@example.org", id: "1", ready: false }],
    }));
    await ready(notReady.client);
    expect(await send(notReady.client)).toBe(
      "451 4.3.5 The sending Domain is not ready"
    );
    expect(notReady.bucket.counts.puts).toBe(0);
    await finish(notReady);
    const full = scripted((op) =>
      op.op === "preflight"
        ? PREFLIGHT
        : refusal("overQuota", "452 4.2.2", "Account storage full")
    );
    await ready(full.client);
    expect(await send(full.client)).toBe("452 4.2.2 Account storage full");
    await finish(full);
  });

  test("repairBlob puts the bytes again before the 250", async () => {
    const opened = scripted((op) =>
      op.op === "preflight" ? PREFLIGHT : { ...QUEUED, repairBlob: true }
    );
    await ready(opened.client);
    expect(await send(opened.client)).toBe("250 2.0.0 Ok: queued as 9");
    expect(opened.bucket.counts.puts).toBe(2);
    await finish(opened);
  });

  test("a failed put, and a failed put again for repairBlob, are 451 4.3.0", async () => {
    const failing = new FakeBucket();
    const broken = {
      put: () => Promise.reject(new Error("R2 down")),
    } as unknown as R2Bucket;
    const noPut = scripted(accepting, { bucket: broken });
    await ready(noPut.client);
    expect(await send(noPut.client)).toBe("451 4.3.0 Try again later");
    expect(noPut.ops.map((op) => op.op)).toEqual(["preflight"]);
    await finish(noPut);
    let puts = 0;
    const once = {
      put: (...args: Parameters<FakeBucket["put"]>) => {
        puts += 1;
        return puts === 1
          ? failing.put(...args)
          : Promise.reject(new Error("R2 down"));
      },
    } as unknown as R2Bucket;
    const noRepair = scripted(
      (op) =>
        op.op === "preflight" ? PREFLIGHT : { ...QUEUED, repairBlob: true },
      { bucket: once }
    );
    await ready(noRepair.client);
    expect(await send(noRepair.client)).toBe("451 4.3.0 Try again later");
    await finish(noRepair);
  });

  test("a submit that fails twice discards its MIME and is 451; a stale Account ends the session", async () => {
    const opened = scripted((op) => {
      if (op.op === "submit") {
        throw new Error("network lost");
      }
      return op.op === "preflight" ? PREFLIGHT : { discarded: true };
    });
    await ready(opened.client);
    expect(await send(opened.client)).toBe("451 4.3.0 Try again later");
    expect(opened.ops.map((op) => op.op)).toEqual([
      "preflight",
      "submit",
      "submit",
      "discard",
    ]);
    const submit = opened.ops[1] as Extract<SmtpOp, { op: "submit" }>;
    expect(opened.ops[3]).toMatchObject({
      mimeHash: submit.mimeHash,
      size: submit.size,
    });
    await finish(opened);
    expect(heldMemory()).toBe(0);
    const stale = scripted((op) =>
      op.op === "preflight" ? PREFLIGHT : { stale: true }
    );
    await ready(stale.client);
    expect(await send(stale.client)).toBe(
      "451 4.3.0 Server updated, try again"
    );
    expect(await stale.client.reply()).toBe(
      "421 4.3.0 Server updated, closing connection"
    );
    await stale.done;
  });

  test("the envelope's parameters reach submit as strings, xtext decoded", async () => {
    const opened = scripted();
    await ready(opened.client);
    await opened.client.send(
      "MAIL FROM:<me@example.org> RET=HDRS ENVID=QQ+2BYY BODY=8BITMIME"
    );
    await opened.client.send(
      "RCPT TO:<a@example.net> NOTIFY=SUCCESS,DELAY ORCPT=RFC822;a+2Bb@example.net"
    );
    await opened.client.send("RCPT TO:<b@example.net> NOTIFY=NEVER");
    await data(opened.client, message("From: me@example.org"));
    expect(opened.ops.find((op) => op.op === "submit")).toMatchObject({
      mailParameters: { ENVID: "QQ+YY", RET: "HDRS" },
      rcptTo: [
        {
          email: "a@example.net",
          parameters: {
            NOTIFY: "SUCCESS,DELAY",
            ORCPT: "RFC822;a+b@example.net",
          },
        },
        { email: "b@example.net", parameters: { NOTIFY: "NEVER" } },
      ],
    });
    await finish(opened);
  });
});

describe("caps and timeouts", () => {
  test("the 51st recipient is 452 4.5.3, and the 101st transaction ends the session", async () => {
    const { client, done } = scripted();
    await ready(client);
    await client.send("MAIL FROM:<me@example.org>");
    for (let n = 0; n < 50; n += 1) {
      await client.send(`RCPT TO:<r${n}@example.net>`);
    }
    expect(await client.send("RCPT TO:<last@example.net>")).toBe(
      "452 4.5.3 Too many recipients"
    );
    await client.send("RSET");
    for (let n = 1; n < 100; n += 1) {
      expect(await client.send("MAIL FROM:<me@example.org>")).toMatch(/^250 /u);
      await client.send("RSET");
    }
    expect(await client.send("MAIL FROM:<me@example.org>")).toBe(
      "421 4.7.0 Too many transactions"
    );
    await done;
  });

  test("the 10th refused MAIL ends the session", async () => {
    const { client, done } = scripted(accepting, {
      resolve: () => Promise.resolve(null),
    });
    await ready(client);
    for (let n = 0; n < 10; n += 1) {
      expect(await client.send("MAIL FROM:<someone@else.test>")).toBe(
        "550 5.7.1 Not authorised to send as this address"
      );
    }
    expect(await client.reply()).toBe("421 4.7.0 Too many refused commands");
    await done;
  });

  test("a DATA that does not end in time is closed with 421 4.4.2, its memory given back", async () => {
    const opened = scripted(accepting, { times: { ...LONG, data: 50 } });
    await ready(opened.client);
    await opened.client.send("MAIL FROM:<me@example.org>");
    await opened.client.send("RCPT TO:<a@example.net>");
    expect(await opened.client.send("DATA")).toMatch(/^354 /u);
    opened.client.write(message("From: me@example.org", "no end"));
    expect(await opened.client.reply()).toBe(
      "421 4.4.2 Timeout, closing connection"
    );
    await opened.done;
    expect(heldMemory()).toBe(0);
  });

  test("a DATA stalled between chunks is closed after the idle time", async () => {
    const opened = scripted(accepting, { times: { ...LONG, idle: 1000 } });
    await ready(opened.client);
    await opened.client.send("MAIL FROM:<me@example.org>");
    await opened.client.send("RCPT TO:<a@example.net>");
    expect(await opened.client.send("DATA")).toMatch(/^354 /u);
    opened.client.write(message("From: me@example.org", "stalled\r\n"));
    expect(await opened.client.reply()).toBe(
      "421 4.4.2 Timeout, closing connection"
    );
    await opened.done;
    expect(heldMemory()).toBe(0);
  });

  test("a session that does not authenticate in time is closed with 421 4.4.2", async () => {
    const { client, done } = scripted(accepting, {
      times: { ...LONG, preAuth: 50 },
    });
    expect(await client.reply()).toBe("220 mail.example.org ESMTP");
    expect(await client.reply()).toBe("421 4.4.2 Timeout, closing connection");
    await done;
  });
});

/** A session with a transaction open to one recipient, ready for DATA. */
const openData = async (overrides: Partial<SmtpSessionDeps> = {}) => {
  const opened = scripted(accepting, overrides);
  await ready(opened.client);
  await opened.client.send("MAIL FROM:<me@example.org>");
  await opened.client.send("RCPT TO:<a@example.net>");
  return opened;
};

describe("the DATA buffers' memory", () => {
  test("no room in the isolate's DATA budget is 452 4.3.1", async () => {
    const opened = await openData({ memoryBudget: 0 });
    expect(await opened.client.send("DATA")).toBe(
      "452 4.3.1 Insufficient system storage"
    );
    await finish(opened);
  });

  test("an overflowed DATA gives its reservation back at once and is refused at its end", async () => {
    const opened = await openData({ memoryBudget: 2 * 1024 * 1024 });
    expect(await opened.client.send("DATA")).toMatch(/^354 /u);
    opened.client.write(
      message("From: me@example.org", `${"x".repeat(998)}\r\n`.repeat(3000))
    );
    await vi.waitFor(() => expect(heldMemory()).toBe(0));
    opened.client.write(".\r\n");
    expect(await opened.client.reply()).toBe(
      "452 4.3.1 Insufficient system storage"
    );
    await finish(opened);
    expect(heldMemory()).toBe(0);
  });

  test("one User buffers at most two messages at once", async () => {
    const first = await openData();
    const second = await openData();
    const third = await openData();
    const other = await openData({
      verify: () => Promise.resolve({ ...CALLER, userId: "other" }),
    });
    expect(await first.client.send("DATA")).toMatch(/^354 /u);
    expect(await second.client.send("DATA")).toMatch(/^354 /u);
    expect(await third.client.send("DATA")).toBe(
      "452 4.3.1 Insufficient system storage"
    );
    expect(await other.client.send("DATA")).toMatch(/^354 /u);
    for (const opened of [first, second, other]) {
      opened.client.write(`${message("From: me@example.org")}.\r\n`);
      expect(await opened.client.reply()).toBe("250 2.0.0 Ok: queued as 9");
    }
    for (const opened of [first, second, third, other]) {
      await finish(opened);
    }
    expect(heldMemory()).toBe(0);
  });

  test("DATA past the hard cap is 552 and closes, its memory given back", async () => {
    const opened = await openData();
    expect(await opened.client.send("DATA")).toMatch(/^354 /u);
    const line = new TextEncoder().encode(
      `${"x".repeat(1022)}\r\n`.repeat(1024)
    );
    for (let n = 0; n < 33; n += 1) {
      opened.client.write(line);
    }
    expect(await opened.client.reply()).toBe("552 5.3.4 Message too big");
    await opened.done;
    expect(heldMemory()).toBe(0);
  });
});

describe("security paths", () => {
  test("MAIL pipelined behind AUTH LOGIN is read as the username, never run", async () => {
    const { client, done, ops } = scripted();
    await client.reply();
    await client.send("EHLO c");
    client.write("AUTH LOGIN\r\nMAIL FROM:<me@example.org>\r\n");
    expect(await client.reply()).toBe("334 VXNlcm5hbWU6");
    expect(await client.reply()).toBe(
      "501 5.5.2 Cannot decode the response as base64"
    );
    expect(await client.send("MAIL FROM:<me@example.org>")).toBe(
      "530 5.7.0 Authentication required"
    );
    expect(ops).toEqual([]);
    await client.close();
    await done;
  });

  test("a second EHLO mid-transaction resets it and keeps the login", async () => {
    const opened = scripted();
    await ready(opened.client);
    await opened.client.send("MAIL FROM:<me@example.org>");
    await opened.client.send("RCPT TO:<a@example.net>");
    expect(await opened.client.send("EHLO c")).toMatch(/^250-/u);
    expect(await opened.client.send("RCPT TO:<b@example.net>")).toBe(
      "503 5.5.1 Need MAIL before RCPT"
    );
    expect(await opened.client.send("MAIL FROM:<me@example.org>")).toBe(
      "250 2.1.0 Sender OK"
    );
    await finish(opened);
  });

  test("a reader Grant never sends: refused at MAIL, and as From at the end of data", async () => {
    const opened = scripted(accepting, {
      resolve: (address) =>
        Promise.resolve(address.startsWith("ro@") ? "readonly" : "acct"),
      verify: () =>
        Promise.resolve({
          ...CALLER,
          roles: { ...CALLER.roles, readonly: "reader" },
        }),
    });
    await ready(opened.client);
    expect(await opened.client.send("MAIL FROM:<ro@example.org>")).toBe(
      "550 5.7.1 Not authorised to send as this address"
    );
    expect(await send(opened.client, "ro@example.org")).toBe(
      "550 5.7.1 From must be exactly one mailbox: an Identity's address or a +tag subaddress of it"
    );
    expect(opened.accounts).not.toContain("readonly");
    await finish(opened);
  });

  test("a credential revoked between transactions ends the session with 421 4.7.0", async () => {
    let checks = 0;
    const { client, done } = scripted(accepting, {
      verify: () => {
        checks += 1;
        return Promise.resolve(checks === 1 ? CALLER : null);
      },
    });
    await ready(client);
    expect(await client.send("MAIL FROM:<me@example.org>")).toBe(
      "421 4.7.0 Credential revoked"
    );
    await done;
  });

  test("smtp.enabled turned off mid-session ends it with 421 4.3.2 at the next MAIL", async () => {
    const { client, done } = scripted(accepting, {
      enabled: () => Promise.resolve(false),
    });
    await ready(client);
    expect(await client.send("MAIL FROM:<me@example.org>")).toBe(
      "421 4.3.2 Service not available"
    );
    await done;
  });

  test("MAIL FROM on one Account and From on another sends from From's", async () => {
    const opened = scripted(
      (op, accountId) => {
        if (op.op !== "preflight") {
          return QUEUED;
        }
        return accountId === "shared"
          ? {
              ...PREFLIGHT,
              identities: [{ email: "support@two.test", id: "7", ready: true }],
            }
          : PREFLIGHT;
      },
      {
        resolve: (address) =>
          Promise.resolve(address.endsWith("@two.test") ? "shared" : "acct"),
        verify: () =>
          Promise.resolve({
            ...CALLER,
            roles: { ...CALLER.roles, shared: "member" },
          }),
      }
    );
    await ready(opened.client);
    expect(await send(opened.client, "support@two.test")).toBe(
      "250 2.0.0 Ok: queued as 9"
    );
    expect(opened.accounts).toEqual(["acct", "shared", "shared"]);
    expect(opened.ops[2]).toMatchObject({
      envelopeFrom: "support@two.test",
      identityId: "7",
      mailFrom: "me@example.org",
    });
    await finish(opened);
  });
});

/** Lines a client might send, the right password among the wrong ones. */
const LINES = [
  "EHLO c",
  "HELO c",
  `AUTH PLAIN ${plain("me@example.org", "wrong")}`,
  `AUTH PLAIN ${plain("me@example.org", "right")}`,
  `AUTH PLAIN ${plain("me@example.org", "right", "other@example.org")}`,
  "AUTH PLAIN",
  "AUTH LOGIN",
  btoa("me@example.org"),
  btoa("wrong"),
  btoa("right"),
  "*",
  "MAIL FROM:<me@example.org>",
  "MAIL FROM:<>",
  "RCPT TO:<a@example.net>",
  "DATA",
  "RSET",
  "NOOP",
  "From: me@example.org",
  "",
  ".",
  "junk",
];

describe("no open relay (docs/smtp-conformance.md A1)", () => {
  test("no transcript reaches 354 or the Account before 235", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...LINES), { maxLength: 30 }),
        async (lines) => {
          // A correct password is verified just before its 235; any op before one is a relay.
          let verified = false;
          let early = 0;
          const { client, done } = scripted(
            (op, accountId) => {
              early += verified ? 0 : 1;
              return accepting(op, accountId);
            },
            {
              times: { data: 2000, idle: 50, preAuth: 2000, session: 4000 },
              verify: (_username, password) => {
                verified ||= password === "right";
                return Promise.resolve(password === "right" ? CALLER : null);
              },
            }
          );
          client.write(lines.map((line) => `${line}\r\n`).join(""));
          const replies: string[] = [];
          for (
            let answer = await client.reply();
            answer !== null;
            answer = await client.reply()
          ) {
            replies.push(answer);
          }
          await done;
          const login = replies.findIndex((r) => r.startsWith("235 "));
          const before = login === -1 ? replies : replies.slice(0, login);
          expect(before.some((r) => r.startsWith("354"))).toBe(false);
          expect(early).toBe(0);
        }
      ),
      { numRuns: 150 }
    );
  });
});

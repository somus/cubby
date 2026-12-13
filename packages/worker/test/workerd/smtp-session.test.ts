/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- each transcript is one ordered conversation */
// SMTP submission sessions (ADR 0036): transcripts through the
// Worker's `connect()` handler over a service binding (SELF) against the real Directory and
// Account. The Account's refusals and faults, against a scripted Account, are test/smtp/session.test.ts.
import {
  createExecutionContext,
  env,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vitest";

import type { Env } from "../../src/env";
import bridge from "../../src/imap/bridge";
import worker from "../../src/index";
import { preamble } from "../../src/mail-session/preamble";
import { data, message, plain, SmtpClient } from "../support/smtp-client";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "smtp-marker";
bindings.IMAP_PREAMBLE_SECRET = "smtp-preamble";
bindings.BOOTSTRAP_TOKEN = "smtp-bootstrap";

const ORIGIN = "https://localhost:8787";
const OPERATOR = "operator@example.test";

const fetchWorker = async (
  path: string,
  init: RequestInit = {}
): Promise<Response> => {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, init),
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  return response;
};

let password = "";
let accountId = "";
let userId = "";

const authorized = (body: unknown, method = "POST") => ({
  body: JSON.stringify(body),
  headers: {
    authorization: `Bearer ${password}`,
    "content-type": "application/json",
  },
  method,
});

const settings = async (patch: Record<string, unknown>) => {
  const response = await fetchWorker(
    "/admin/settings",
    authorized(patch, "PATCH")
  );
  expect(response.status).toBe(200);
};

const accountDb = <T>(sql: string, ...params: unknown[]) =>
  runInDurableObject(
    bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(accountId)),
    (_object, state) => state.storage.sql.exec(sql, ...params).toArray() as T[]
  );

/** An Account's Sent Mailbox: each Email's subject and Keywords. */
const sentCopies = (id: string) =>
  runInDurableObject(
    bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(id)),
    (_object, state) =>
      state.storage.sql
        .exec(
          `SELECT e.subject, group_concat(k.keyword) AS keywords
             FROM emails e JOIN memberships m ON m.emailId = e.id
             JOIN mailboxes b ON b.id = m.mailboxId AND b.role = 'sent'
             LEFT JOIN keywords k ON k.emailId = e.id
             GROUP BY e.id ORDER BY e.id`
        )
        .toArray()
  );

/** A connection through `connect()` on the submission address, after its preamble. */
const connect = (
  forwarded: { secure?: boolean; remoteAddress?: string | null } = {},
  secret = bindings.IMAP_PREAMBLE_SECRET ?? "",
  address = "submission:465"
): SmtpClient => {
  const socket = SELF.connect(address);
  const client = new SmtpClient(socket.readable, socket.writable);
  client.write(
    preamble(secret, {
      certExpiresAt: null,
      remoteAddress: forwarded.remoteAddress ?? null,
      secure: forwarded.secure ?? true,
      source: "binding",
    })
  );
  return client;
};

/** A greeted, authenticated connection. */
const login = async (): Promise<SmtpClient> => {
  const client = connect();
  expect(await client.reply()).toBe("220 localhost:8787 ESMTP");
  expect(await client.send("EHLO client.example")).toMatch(/^250-/u);
  expect(await client.send(`AUTH PLAIN ${plain(OPERATOR, password)}`)).toBe(
    "235 2.7.0 Authentication successful"
  );
  return client;
};

/** The Account's latest SMTP Submission. */
const lastSubmission = async () => {
  const [row] = await accountDb<{
    id: number;
    envelopeJson: string;
    mimeHash: string;
  }>(
    "SELECT id, envelopeJson, mimeHash FROM submissions WHERE origin = 'smtp' ORDER BY id DESC LIMIT 1"
  );
  return row;
};

beforeAll(async () => {
  const seeded = await fetchWorker("/admin/dev/seed", {
    body: JSON.stringify({
      setup: {
        accessAudience: "local-dev",
        accessCertsUrl:
          "https://example.cloudflareaccess.com/cdn-cgi/access/certs",
        address: OPERATOR,
        canonicalHost: "localhost:8787",
        domain: "example.test",
      },
    }),
    headers: {
      authorization: `Bearer ${bindings.BOOTSTRAP_TOKEN}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  expect(seeded.status).toBe(200);
  const body = (await seeded.json()) as {
    appPassword: string;
    operator: { account: { id: string }; user: { id: string } };
  };
  password = body.appPassword;
  accountId = body.operator.account.id;
  userId = body.operator.user.id;
  // No Identity is made here: the Operator's Personal Account starts with its owner's at its first
  // use, so the first message below is sent with the Identity setup gave.
});

describe("the connect() entry", () => {
  test("smtp.enabled off, the default, answers 421 before anything else", async () => {
    const client = connect();
    expect(await client.reply()).toBe("421 4.3.2 Service not available");
    expect(await client.reply()).toBeNull();
  });

  test("a forged preamble is closed unanswered", async () => {
    await settings({ "smtp.enabled": true });
    const client = connect({}, "not-the-secret");
    expect(await client.reply()).toBeNull();
  });

  test("an address that names no protocol is closed unanswered", async () => {
    const client = connect({}, bindings.IMAP_PREAMBLE_SECRET, "smtp:25");
    expect(await client.reply()).toBeNull();
  });

  test("without TLS EHLO offers no AUTH and AUTH is refused", async () => {
    const client = connect({ secure: false });
    expect(await client.reply()).toBe("220 localhost:8787 ESMTP");
    const ehlo = await client.send("EHLO client.example");
    expect(ehlo).not.toContain("AUTH");
    expect(await client.send(`AUTH PLAIN ${plain(OPERATOR, password)}`)).toBe(
      "538 5.7.11 Encryption required for AUTH"
    );
    expect(await client.send("MAIL FROM:<operator@example.test>")).toBe(
      "530 5.7.0 Authentication required"
    );
    await client.close();
  });

  test("the greeting and EHLO name mail.host once it is set", async () => {
    await settings({ "mail.host": "mail.example.test" });
    const named = connect();
    expect(await named.reply()).toBe("220 mail.example.test ESMTP");
    expect(await named.send("EHLO client.example")).toMatch(
      /^250-mail\.example\.test\n/u
    );
    await named.close();
    await settings({ "mail.host": null });
    const unset = connect();
    expect(await unset.reply()).toBe("220 localhost:8787 ESMTP");
    await unset.close();
  });

  // A binding dialling `<ip>:<port>` stands in for Spectrum, whose socket names the edge's address.
  test("with SPECTRUM_EDGE_TLS a connection on 465 is TLS without a preamble", async () => {
    await settings({ "smtp.enabled": true });
    bindings.SPECTRUM_EDGE_TLS = "1";
    try {
      const socket = SELF.connect("203.0.113.1:465");
      const client = new SmtpClient(socket.readable, socket.writable);
      expect(await client.reply()).toBe("220 localhost:8787 ESMTP");
      expect(await client.send("EHLO client.example")).toMatch(/AUTH PLAIN/u);
      expect(await client.send(`AUTH PLAIN ${plain(OPERATOR, password)}`)).toBe(
        "235 2.7.0 Authentication successful"
      );
      await client.close();
    } finally {
      delete bindings.SPECTRUM_EDGE_TLS;
    }
  });
});

describe("authentication", () => {
  test("EHLO's keywords, then AUTH LOGIN in two steps", async () => {
    const client = connect();
    await client.reply();
    expect(await client.send("EHLO client.example")).toBe(
      [
        "250-localhost:8787",
        "250-PIPELINING",
        "250-SIZE 5225472",
        "250-8BITMIME",
        "250-ENHANCEDSTATUSCODES",
        "250-DSN",
        "250 AUTH PLAIN LOGIN",
      ].join("\n")
    );
    expect(await client.send("AUTH LOGIN")).toBe("334 VXNlcm5hbWU6");
    expect(await client.send(btoa(OPERATOR))).toBe("334 UGFzc3dvcmQ6");
    expect(await client.send(btoa(password))).toBe(
      "235 2.7.0 Authentication successful"
    );
    expect(await client.send(`AUTH PLAIN ${plain(OPERATOR, password)}`)).toBe(
      "503 5.5.1 Bad sequence of commands"
    );
    expect(await client.send("QUIT")).toBe("221 2.0.0 Bye");
    expect(await client.reply()).toBeNull();
  });

  test("an authzid other than the username, a cancel and two wrong passwords close the session", async () => {
    const client = connect();
    await client.reply();
    await client.send("EHLO client.example");
    expect(
      await client.send(
        `AUTH PLAIN ${plain(OPERATOR, password, "someone@example.test")}`
      )
    ).toBe("535 5.7.8 Authentication credentials invalid");
    expect(await client.send("AUTH PLAIN")).toBe("334 ");
    expect(await client.send("*")).toBe("501 5.0.0 Authentication cancelled");
    expect(await client.send(`AUTH PLAIN ${plain(OPERATOR, "wrong")}`)).toBe(
      "535 5.7.8 Authentication credentials invalid"
    );
    expect(await client.send(`AUTH PLAIN ${plain(OPERATOR, "wrong")}`)).toBe(
      "535 5.7.8 Authentication credentials invalid"
    );
    expect(await client.reply()).toBe(
      "421 4.7.0 Too many failed authentications"
    );
    expect(await client.reply()).toBeNull();
  });

  test("with a client IP, failures are limited and the right password still passes", async () => {
    const remoteAddress = "203.0.113.9";
    let limited = false;
    for (let attempt = 0; attempt < 5 && !limited; attempt += 1) {
      const client = connect({ remoteAddress });
      await client.reply();
      await client.send("EHLO client.example");
      for (let n = 0; n < 3 && !limited; n += 1) {
        const answer = await client.send(
          `AUTH PLAIN ${plain(OPERATOR, "wrong")}`
        );
        limited = answer === "454 4.7.0 Too many failures, try again later";
      }
      await client.close();
    }
    expect(limited).toBe(true);
    const client = connect({ remoteAddress });
    await client.reply();
    await client.send("EHLO client.example");
    expect(await client.send(`AUTH PLAIN ${plain(OPERATOR, password)}`)).toBe(
      "235 2.7.0 Authentication successful"
    );
    await client.close();
  });
});

describe("a message", () => {
  test("is submitted: MAIL, three RCPTs, DATA and 250 with the Submission's id", async () => {
    const client = await login();
    expect(
      await client.send(
        "MAIL FROM:<operator@example.test> BODY=8BITMIME RET=HDRS ENVID=e+2B1"
      )
    ).toBe("250 2.1.0 Sender OK");
    for (const rcpt of ["a", "b", "c"]) {
      expect(
        await client.send(
          `RCPT TO:<${rcpt}@example.net> NOTIFY=SUCCESS,DELAY ORCPT=rfc822;${rcpt}+2Bx@example.net`
        )
      ).toBe("250 2.1.5 Recipient OK");
    }
    const answer = await data(
      client,
      message(
        "From: Operator <operator@example.test>\nTo: a@example.net\nBcc: b@example.net\nSubject: hi\nMessage-ID: <smtp-1@example.test>",
        "..a stuffed line\r\n"
      )
    );
    expect(answer).toMatch(/^250 2\.0\.0 Ok: queued as \d+$/u);
    const row = await lastSubmission();
    expect(answer).toBe(`250 2.0.0 Ok: queued as ${row?.id}`);
    expect(JSON.parse(row?.envelopeJson ?? "")).toMatchObject({
      mailFrom: {
        email: OPERATOR,
        parameters: { ENVID: "e+1", RET: "HDRS" },
      },
      rcptTo: ["a", "b", "c"].map((rcpt) => ({
        email: `${rcpt}@example.net`,
        parameters: {
          NOTIFY: "SUCCESS,DELAY",
          ORCPT: `rfc822;${rcpt}+x@example.net`,
        },
      })),
    });
    const stored = await bindings.MAIL.get(
      `acct/${accountId}/${row?.mimeHash}`
    );
    const text = (await stored?.text()) ?? "";
    expect(text).not.toContain("Bcc");
    expect(text).toContain("\r\n.a stuffed line\r\n");
    expect(await client.send("QUIT")).toBe("221 2.0.0 Bye");
    expect(await accountDb("SELECT email, name FROM identities")).toEqual([
      { email: OPERATOR, name: "" },
    ]);
  });

  test("pipelined commands are answered in order, and a retry with the same message gets the same id", async () => {
    const client = await login();
    const text = message(
      "From: operator@example.test\nTo: a@example.net\nSubject: twice\nMessage-ID: <smtp-twice@example.test>"
    );
    client.write(
      "MAIL FROM:<operator@example.test>\r\nRCPT TO:<a@example.net>\r\nRCPT TO:<bad>\r\nDATA\r\n"
    );
    expect(await client.reply()).toBe("250 2.1.0 Sender OK");
    expect(await client.reply()).toBe("250 2.1.5 Recipient OK");
    expect(await client.reply()).toBe("553 5.1.3 Bad recipient address syntax");
    expect(await client.reply()).toBe("354 End data with <CR><LF>.<CR><LF>");
    client.write(`${text}.\r\n`);
    const first = await client.reply();
    expect(first).toMatch(/^250 2\.0\.0 Ok: queued as \d+$/u);
    client.write(
      "MAIL FROM:<operator@example.test>\r\nRCPT TO:<a@example.net>\r\n"
    );
    expect(await client.reply()).toBe("250 2.1.0 Sender OK");
    expect(await client.reply()).toBe("250 2.1.5 Recipient OK");
    expect(await data(client, text)).toBe(first);
    await client.close();
  });

  test("DATA after a refused last RCPT is 554, and the message's lines are refused as commands", async () => {
    const client = await login();
    client.write(
      "MAIL FROM:<operator@example.test>\r\nRCPT TO:<bad>\r\nDATA\r\nSubject: x\r\n\r\nbody\r\n"
    );
    expect(await client.reply()).toBe("250 2.1.0 Sender OK");
    expect(await client.reply()).toBe("553 5.1.3 Bad recipient address syntax");
    expect(await client.reply()).toBe("554 5.5.1 No valid recipients");
    for (let n = 0; n < 3; n += 1) {
      expect(await client.reply()).toBe("500 5.5.2 Command not recognized");
    }
    client.write(`${"junk\r\n".repeat(7)}`);
    for (let n = 0; n < 7; n += 1) {
      expect(await client.reply()).toBe("500 5.5.2 Command not recognized");
    }
    expect(await client.reply()).toBe("421 4.7.0 Too many errors");
    expect(await client.reply()).toBeNull();
  });

  test("the null reverse path sends as From's Identity", async () => {
    const client = await login();
    expect(await client.send("MAIL FROM:<>")).toBe("250 2.1.0 Sender OK");
    expect(await client.send("RCPT TO:<a@example.net> NOTIFY=FAILURE")).toBe(
      "250 2.1.5 Recipient OK"
    );
    const answer = await data(
      client,
      message("From: operator+receipts@example.test\nSubject: Read: hi")
    );
    expect(answer).toMatch(/^250 2\.0\.0 /u);
    const row = await lastSubmission();
    expect(JSON.parse(row?.envelopeJson ?? "")).toEqual({
      mailFrom: { email: "operator+receipts@example.test", parameters: null },
      nullReversePath: true,
      rcptTo: [{ email: "a@example.net", parameters: null }],
    });
    await client.close();
  });

  test("MAIL before AUTH, a MAIL FROM the User may not send as, and an over-size SIZE are refused", async () => {
    const client = connect();
    await client.reply();
    await client.send("EHLO client.example");
    expect(await client.send("MAIL FROM:<operator@example.test>")).toBe(
      "530 5.7.0 Authentication required"
    );
    expect(
      await client.send(`AUTH PLAIN ${plain(OPERATOR, password)}`)
    ).toMatch(/^235 /u);
    expect(await client.send("RCPT TO:<a@example.net>")).toBe(
      "503 5.5.1 Need MAIL before RCPT"
    );
    expect(await client.send("MAIL FROM:<stranger@example.net>")).toBe(
      "550 5.7.1 Not authorised to send as this address"
    );
    expect(
      await client.send("MAIL FROM:<operator@example.test> SIZE=5225473")
    ).toBe("552 5.3.4 Message size exceeds the limit");
    expect(await client.send("MAIL FROM:<operator@example.test> X=1")).toBe(
      "555 5.5.4 Parameter not recognized"
    );
    await client.close();
  });

  test("recipients past the preflight's budget are refused before DATA", async () => {
    const client = await login();
    await client.send("MAIL FROM:<operator@example.test>");
    const answers: string[] = [];
    // The Account's burst budget is 20 recipients a minute, less what this file sent before.
    for (let n = 0; n < 21; n += 1) {
      answers.push((await client.send(`RCPT TO:<r${n}@example.net>`)) ?? "");
    }
    expect(answers.at(-1)).toBe(
      "451 4.7.0 Recipient budget reached, retry later"
    );
    await client.close();
  });

  test("a message over SIZE, a smuggled end of data and a From the User may not send as are refused at the end of data", async () => {
    const client = await login();
    const transaction = async () => {
      await client.send("MAIL FROM:<operator@example.test>");
      await client.send("RCPT TO:<a@example.net>");
    };
    await transaction();
    expect(
      await data(
        client,
        message(
          "From: operator@example.test",
          `${"x".repeat(998)}\r\n`.repeat(5300)
        )
      )
    ).toBe("552 5.3.4 Message too big");
    await transaction();
    expect(
      await data(
        client,
        message(
          "From: operator@example.test",
          "one\r\n.\nMAIL FROM:<x@y.test>\r\n"
        )
      )
    ).toBe("554 5.6.0 Message has a lone dot beside a bare LF");
    await transaction();
    expect(
      await data(client, message("From: stranger@example.net\nSubject: hi"))
    ).toBe(
      "550 5.7.1 From must be exactly one mailbox: an Identity's address or a +tag subaddress of it"
    );
    await client.close();
  });

  test("a client gone mid-DATA through the bridge frees its buffer for the User's next messages", async () => {
    // Two is the most DATA buffers one User holds at once.
    for (let gone = 0; gone < 2; gone += 1) {
      const response = await bridge.fetch(
        new Request("https://bridge.example/imap/bridge", {
          headers: { authorization: "Bearer bridge", upgrade: "websocket" },
        }),
        {
          IMAP: SELF,
          IMAP_BRIDGE_SECRET: "bridge",
          IMAP_PREAMBLE_SECRET: bindings.IMAP_PREAMBLE_SECRET ?? "",
        },
        createExecutionContext()
      );
      const ws = response.webSocket as WebSocket;
      ws.accept();
      ws.binaryType = "arraybuffer";
      let received = "";
      ws.addEventListener("message", (event) => {
        received += new TextDecoder().decode(event.data as ArrayBuffer);
      });
      // oxlint-disable-next-line promise/avoid-new -- settled when the bridge closes its side
      const closed = new Promise((resolve) => {
        ws.addEventListener("close", resolve);
      });
      ws.send(
        JSON.stringify({
          remoteAddress: null,
          secure: true,
          service: "submission",
        })
      );
      ws.send(
        [
          "EHLO client.example",
          `AUTH PLAIN ${plain(OPERATOR, password)}`,
          "MAIL FROM:<operator@example.test>",
          "RCPT TO:<friend@example.test>",
          "DATA",
          "",
        ].join("\r\n")
      );
      for (let wait = 0; wait < 500 && !received.includes("354 "); wait += 1) {
        await scheduler.wait(10);
      }
      expect(received).toContain("\r\n354 ");
      ws.close();
      await closed;
    }
    for (let next = 0; next < 2; next += 1) {
      const client = await login();
      await client.send("MAIL FROM:<operator@example.test>");
      await client.send("RCPT TO:<friend@example.test>");
      expect(await client.send("DATA")).toBe(
        "354 End data with <CR><LF>.<CR><LF>"
      );
      await client.close();
    }
  });

  test("the outbound sandbox refuses an outside recipient at RCPT", async () => {
    bindings.OUTBOUND_RECIPIENT_SCOPE = "own-domains";
    try {
      const client = await login();
      await client.send("MAIL FROM:<operator@example.test>");
      expect(await client.send("RCPT TO:<someone@example.net>")).toBe(
        "550 5.7.1 Recipient outside the outbound sandbox"
      );
      expect(await client.send("RCPT TO:<friend@example.test>")).toBe(
        "250 2.1.5 Recipient OK"
      );
      await client.close();
    } finally {
      delete bindings.OUTBOUND_RECIPIENT_SCOPE;
    }
  });
});

describe("a Shared Account's Sent copy (ADR 0068)", () => {
  test("a send as a Shared Account's Identity files one read copy in its Sent, and a Personal send none", async () => {
    await settings({ "smtp.enabled": true });
    const made = await fetchWorker(
      "/admin/accounts",
      authorized({ name: "team" })
    );
    expect(made.status).toBe(201);
    const team = ((await made.json()) as { id: string }).id;
    for (const [path, body] of [
      ["/admin/addresses", { accountId: team, address: "team@example.test" }],
      ["/admin/grants", { accountId: team, role: "member", userId }],
    ] as const) {
      const response = await fetchWorker(path, authorized(body));
      expect(response.status).toBe(201);
    }
    const client = await login();
    for (const from of ["team", "operator"]) {
      expect(await client.send(`MAIL FROM:<${from}@example.test>`)).toBe(
        "250 2.1.0 Sender OK"
      );
      expect(await client.send("RCPT TO:<a@example.net>")).toBe(
        "250 2.1.5 Recipient OK"
      );
      expect(
        await data(
          client,
          message(
            `From: ${from}@example.test\nTo: a@example.net\nSubject: from ${from}\nMessage-ID: <copy-${from}@example.test>`
          )
        )
      ).toMatch(/^250 2\.0\.0 Ok: queued as \d+$/u);
    }
    await client.close();
    expect(await sentCopies(team)).toEqual([
      { keywords: "$seen", subject: "from team" },
    ]);
    expect(await sentCopies(accountId)).toEqual([]);
  });
});

describe("a password scoped to one Shared Account (ADR 0072)", () => {
  test("logs in, sends as that Account with the copy in its Sent, and as nothing else", async () => {
    await settings({ "smtp.enabled": true });
    const made = await fetchWorker(
      "/admin/accounts",
      authorized({ name: "desk" })
    );
    expect(made.status).toBe(201);
    const desk = ((await made.json()) as { id: string }).id;
    for (const [path, body] of [
      ["/admin/addresses", { accountId: desk, address: "desk@example.test" }],
      ["/admin/grants", { accountId: desk, role: "member", userId }],
    ] as const) {
      const response = await fetchWorker(path, authorized(body));
      expect(response.status).toBe(201);
    }
    const created = await fetchWorker(
      "/admin/app-passwords",
      authorized({ accountIds: [desk], label: "desk", userId })
    );
    expect(created.status).toBe(201);
    const { secret } = (await created.json()) as { secret: string };
    const client = connect();
    expect(await client.reply()).toBe("220 localhost:8787 ESMTP");
    expect(await client.send("EHLO client.example")).toMatch(/^250-/u);
    expect(await client.send(`AUTH PLAIN ${plain(OPERATOR, secret)}`)).toBe(
      "235 2.7.0 Authentication successful"
    );
    expect(await client.send("MAIL FROM:<operator@example.test>")).toBe(
      "550 5.7.1 Not authorised to send as this address"
    );
    expect(await client.send("MAIL FROM:<desk@example.test>")).toBe(
      "250 2.1.0 Sender OK"
    );
    expect(await client.send("RCPT TO:<a@example.net>")).toBe(
      "250 2.1.5 Recipient OK"
    );
    expect(
      await data(
        client,
        message(
          "From: desk@example.test\nTo: a@example.net\nSubject: from the desk\nMessage-ID: <scoped-desk@example.test>"
        )
      )
    ).toMatch(/^250 2\.0\.0 Ok: queued as \d+$/u);
    await client.close();
    expect(await sentCopies(desk)).toEqual([
      { keywords: "$seen", subject: "from the desk" },
    ]);
  });
});

import zlib from "node:zlib";

import { MAILBOX_FLAGS } from "@cubby/imap";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- each transcript is one ordered conversation */
// IMAP sessions through the Worker's `connect()` handler over a service binding (SELF), as the
// bridge and the tests reach it: transcripts of every command, the preamble and pre-auth
// hostility, the rate limits, `imap.enabled`, the Epoch BYE, the subrequest renewal and the BYE
// after a write whose outcome is unknown.
import {
  createExecutionContext,
  env,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, test, vi } from "vitest";

import { seedUpdates } from "../../../store/test/workerd/email-update-fixture";
import { internalContext } from "../../src/contracts";
import type {
  AccountRpc,
  InternalContext,
  VerifiedCaller,
} from "../../src/contracts";
import type { Env } from "../../src/env";
import { directory as directoryRpc } from "../../src/http/rpc";
import { ZlibPump } from "../../src/imap/compress";
import { IMAP_CONTRACT } from "../../src/imap/ops";
import type { ImapOp } from "../../src/imap/ops";
import { ImapSession } from "../../src/imap/session";
import type { SessionDeps } from "../../src/imap/session";
import { openHubWatch } from "../../src/imap/transport";
import type { WatchChange } from "../../src/imap/watch";
import worker from "../../src/index";
import { parsePreamble, preamble } from "../../src/mail-session/preamble";
import { ImapClient, memoryTransport } from "../support/imap-client";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "imap-marker";
bindings.IMAP_PREAMBLE_SECRET = "imap-preamble";
bindings.BOOTSTRAP_TOKEN = "imap-bootstrap";

const ORIGIN = "https://localhost:8787";
const OPERATOR = "operator@example.test";
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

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

const jmap = async (methodCalls: unknown[]) => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using: USING }),
    headers: {
      authorization: `Bearer ${password}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { methodResponses: unknown[][] })
    .methodResponses;
};

const settings = async (patch: Record<string, unknown>) => {
  const response = await fetchWorker("/admin/settings", {
    body: JSON.stringify(patch),
    headers: {
      authorization: `Bearer ${password}`,
      "content-type": "application/json",
    },
    method: "PATCH",
  });
  expect(response.status).toBe(200);
};

const message = (n: number) =>
  [
    `From: Sender ${n} <sender@example.net>`,
    `To: Operator <${OPERATOR}>`,
    `Subject: Message ${n}`,
    `Message-ID: <imap-${n}@example.net>`,
    "Date: Wed, 14 Oct 2026 12:00:00 +0000",
    "Content-Type: text/plain; charset=utf-8",
    "",
    `Body ${n}.`,
    "",
  ].join("\r\n");

const receive = async (n: number): Promise<number> => {
  const raw = new TextEncoder().encode(message(n));
  const execution = createExecutionContext();
  await worker.email(
    {
      from: "sender@example.net",
      headers: new Headers(),
      raw: new Blob([raw]).stream(),
      rawSize: raw.byteLength,
      setReject: (reason: string) => {
        throw new Error(reason);
      },
      to: OPERATOR,
    } as unknown as ForwardableEmailMessage,
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  return raw.byteLength;
};

/** A connection through `connect()`, after its preamble; the greeting is read. */
const open = async (
  forwarded: { secure?: boolean; remoteAddress?: string | null } = {},
  secret = bindings.IMAP_PREAMBLE_SECRET ?? ""
): Promise<{ client: ImapClient; greeting: string | null }> => {
  const socket = SELF.connect("imap:993");
  const client = new ImapClient(socket.readable, socket.writable);
  client.write(
    preamble(secret, {
      certExpiresAt: null,
      remoteAddress: forwarded.remoteAddress ?? null,
      secure: forwarded.secure ?? true,
      source: "binding",
    })
  );
  return { client, greeting: await client.line() };
};

/** A logged-in connection. */
const login = async (): Promise<ImapClient> => {
  const { client } = await open();
  const lines = await client.run("l", `LOGIN ${OPERATOR} "${password}"`);
  expect(lines.at(-1)).toMatch(/^l OK \[CAPABILITY /u);
  return client;
};

const tagged = (lines: string[]) => lines.at(-1) ?? "";

/** The number a response code such as `[HIGHESTMODSEQ 7]` carries. */
const codeValue = (lines: string[], code: string): number =>
  Number(
    new RegExp(`\\[${code} (?<value>\\d+)\\]`, "u").exec(lines.join("\n"))
      ?.groups?.value
  );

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
    operator: { account: { id: string } };
  };
  password = body.appPassword;
  accountId = body.operator.account.id;
});

describe("the connect() entry", () => {
  test("imap.enabled off, the default, says BYE before anything else", async () => {
    const { client, greeting } = await open();
    expect(greeting).toBe("* BYE [UNAVAILABLE] IMAP is not enabled");
    expect(await client.line()).toBeNull();
  });

  test("a connection without the preamble secret is closed unanswered", async () => {
    await settings({ "imap.enabled": true });
    const { greeting } = await open({}, "not-the-secret");
    expect(greeting).toBeNull();
    const socket = SELF.connect("imap:993");
    const client = new ImapClient(socket.readable, socket.writable);
    client.write("a1 CAPABILITY\r\n");
    expect(await client.line()).toBeNull();
  });

  // A binding dialling `<ip>:<port>` stands in for Spectrum, whose socket names the edge's address.
  test("a Spectrum connection on 993 is TLS without a preamble, only with SPECTRUM_EDGE_TLS", async () => {
    await settings({ "imap.enabled": true });
    const closed = SELF.connect("203.0.113.1:993");
    const refused = new ImapClient(closed.readable, closed.writable);
    refused.write("a1 CAPABILITY\r\n");
    expect(await refused.line()).toBeNull();

    bindings.SPECTRUM_EDGE_TLS = "1";
    try {
      const socket = SELF.connect("203.0.113.1:993");
      const client = new ImapClient(socket.readable, socket.writable);
      expect(await client.line()).toMatch(
        /^\* OK \[CAPABILITY .*AUTH=PLAIN\]/u
      );
      expect(
        tagged(await client.run("l", `LOGIN ${OPERATOR} "${password}"`))
      ).toMatch(/^l OK /u);
      await client.close();
      const other = SELF.connect("203.0.113.1:143");
      const unserved = new ImapClient(other.readable, other.writable);
      unserved.write("a1 CAPABILITY\r\n");
      expect(await unserved.line()).toBeNull();
    } finally {
      delete bindings.SPECTRUM_EDGE_TLS;
    }
  });
});

describe("before authentication", () => {
  test("greets with its capabilities; without TLS no AUTH= and LOGIN refused", async () => {
    const secure = await open();
    expect(secure.greeting).toMatch(
      /^\* OK \[CAPABILITY IMAP4rev1 IMAP4rev2 .*SASL-IR AUTH=PLAIN\] cubby IMAP ready$/u
    );
    await secure.client.close();
    const plain = await open({ secure: false });
    expect(plain.greeting).toContain("LOGINDISABLED");
    expect(plain.greeting).not.toContain("AUTH=");
    expect(
      tagged(await plain.client.run("a", `LOGIN ${OPERATOR} "${password}"`))
    ).toBe("a NO [PRIVACYREQUIRED] TLS is required");
    expect(tagged(await plain.client.run("b", "AUTHENTICATE PLAIN"))).toBe(
      "b NO [PRIVACYREQUIRED] TLS is required"
    );
    await plain.client.close();
  });

  test("hostile input: wrong-state commands, an over-cap literal, an over-cap {n+}", async () => {
    const { client } = await open();
    expect(tagged(await client.run("a", "SELECT INBOX"))).toBe(
      "a BAD SELECT is not valid in this state"
    );
    expect(tagged(await client.run("b", "FETCH 1 FLAGS"))).toMatch(/^b BAD /u);
    expect(tagged(await client.run("c", "NOOP"))).toBe("c OK NOOP completed");
    // A synchronizing literal past the pre-authentication cap of 1 KiB, then the connection ends.
    client.write("d LOGIN {5000}\r\n");
    expect(await client.line()).toMatch(/^d BAD \[TOOBIG\]/u);
    expect(await client.line()).toBeNull();
    const second = await open();
    second.client.write(`e LOGIN {5000+}\r\n${"x".repeat(100)}`);
    expect(await second.client.line()).toMatch(/^\* BYE \[TOOBIG\]/u);
    expect(await second.client.line()).toBeNull();
    const third = await open();
    third.client.write(`f ${"A".repeat(70 * 1024)}\r\n`);
    expect(await third.client.line()).toMatch(/BAD/u);
    expect(await third.client.until("never")).toEqual([]);
  });

  test("LOGIN, AUTHENTICATE PLAIN with SASL-IR, and with the empty challenge", async () => {
    const { client } = await open();
    const plain = btoa(`\0${OPERATOR}\0${password}`);
    const lines = await client.run("a", `AUTHENTICATE PLAIN ${plain}`);
    expect(tagged(lines)).toMatch(
      /^a OK \[CAPABILITY IMAP4rev1 .*\] Logged in$/u
    );
    expect(tagged(lines)).toContain("APPENDLIMIT=");
    expect(tagged(lines)).not.toContain("AUTH=");
    await client.close();
    const second = await open();
    second.client.write("b AUTHENTICATE PLAIN\r\n");
    expect(await second.client.line()).toBe("+ ");
    second.client.write(`${plain}\r\n`);
    expect(tagged(await second.client.until("b "))).toMatch(/^b OK /u);
    expect(tagged(await second.client.run("c", "LOGOUT"))).toBe(
      "c OK LOGOUT completed"
    );
    const third = await open();
    third.client.write("d AUTHENTICATE PLAIN\r\n");
    expect(await third.client.line()).toBe("+ ");
    third.client.write("*\r\n");
    expect(await third.client.line()).toBe("d BAD Authentication cancelled");
    expect(tagged(await third.client.run("e", "AUTHENTICATE X-UNKNOWN"))).toBe(
      "e NO [CANNOT] Unsupported mechanism"
    );
    await third.client.close();
  });

  test("three failures close the connection", async () => {
    const { client } = await open();
    for (const tag of ["a", "b"]) {
      expect(tagged(await client.run(tag, `LOGIN ${OPERATOR} wrong`))).toBe(
        `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`
      );
    }
    expect(tagged(await client.run("c", `LOGIN ${OPERATOR} wrong`))).toBe(
      "c NO [AUTHENTICATIONFAILED] Invalid credentials"
    );
    expect(await client.line()).toBe("* BYE Too many failures");
    expect(await client.line()).toBeNull();
  });
});

describe("rate limits", () => {
  test("without a client IP only failures count, and the right password always passes", async () => {
    const user = "nobody-without-ip@example.test";
    let limited = false;
    for (let attempt = 0; attempt < 5 && !limited; attempt += 1) {
      const { client } = await open();
      for (const tag of ["a", "b", "c"]) {
        const answer = tagged(await client.run(tag, `LOGIN ${user} wrong`));
        limited ||= answer.includes("[UNAVAILABLE]");
        if (limited) {
          break;
        }
      }
      await client.close();
    }
    expect(limited).toBe(true);
    // Hammering the operator's address cannot lock them out.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const { client } = await open();
      for (const tag of ["a", "b", "c"]) {
        await client.run(tag, `LOGIN ${OPERATOR} wrong`);
      }
      await client.close();
    }
    const client = await login();
    await client.close();
  });

  test("with a client IP, failures are limited and the right password still passes", async () => {
    const remoteAddress = "203.0.113.7";
    let limited = false;
    for (let attempt = 0; attempt < 5 && !limited; attempt += 1) {
      const { client } = await open({ remoteAddress });
      for (const tag of ["a", "b", "c"]) {
        const answer = tagged(await client.run(tag, `LOGIN ${OPERATOR} wrong`));
        limited ||= answer === `${tag} NO [UNAVAILABLE] Too many failures`;
        if (limited) {
          break;
        }
      }
      await client.close();
    }
    expect(limited).toBe(true);
    const { client } = await open({ remoteAddress });
    expect(
      tagged(await client.run("a", `LOGIN ${OPERATOR} "${password}"`))
    ).toMatch(/^a OK /u);
    await client.close();
  });
});

describe("authenticated", () => {
  let sizes: number[] = [];

  beforeAll(async () => {
    sizes = [await receive(1), await receive(2), await receive(3)];
  });

  test("CAPABILITY, ID, NAMESPACE, ENABLE", async () => {
    const client = await login();
    const capability = await client.run("a", "CAPABILITY");
    expect(capability[0]).toMatch(/^\* CAPABILITY IMAP4rev1 /u);
    for (const extension of [
      "CONDSTORE",
      "QRESYNC",
      "LIST-STATUS",
      "OBJECTID",
      "STATUS=SIZE",
      "SORT",
      "SORT=DISPLAY",
      "ESORT",
      "THREAD=ORDEREDSUBJECT",
      "THREAD=REFERENCES",
    ]) {
      expect(capability[0]).toContain(extension);
    }
    expect(await client.run("b", 'ID ("name" "transcript")')).toEqual([
      '* ID ("name" "cubby")',
      "b OK ID completed",
    ]);
    expect(await client.run("c", "NAMESPACE")).toEqual([
      '* NAMESPACE (("" "/")) NIL NIL',
      "c OK NAMESPACE completed",
    ]);
    expect(await client.run("d", "ENABLE QRESYNC")).toEqual([
      "* ENABLED CONDSTORE QRESYNC",
      "d OK ENABLE completed",
    ]);
    expect(await client.run("e", "ENABLE CONDSTORE")).toEqual([
      "* ENABLED",
      "e OK ENABLE completed",
    ]);
    expect(tagged(await client.run("f", "LOGOUT"))).toBe(
      "f OK LOGOUT completed"
    );
  });

  test("LIST, LIST-EXTENDED, LIST-STATUS, LSUB and STATUS", async () => {
    const client = await login();
    expect(await client.run("a", 'LIST "" ""')).toEqual([
      '* LIST (\\Noselect) "/" ""',
      "a OK LIST completed",
    ]);
    const all = await client.run("b", 'LIST "" "*"');
    expect(all).toContain('* LIST (\\HasNoChildren) "/" "INBOX"');
    expect(all.some((l) => /\\Trash\) "\/" "/u.test(l))).toBe(true);
    const special = await client.run("c", 'LIST (SPECIAL-USE) "" "*"');
    expect(special.some((l) => l.includes('"INBOX"'))).toBe(false);
    expect(special.length).toBeGreaterThan(1);
    const status = await client.run(
      "d",
      'LIST "" "INBOX" RETURN (STATUS (MESSAGES UNSEEN))'
    );
    expect(status).toEqual([
      '* LIST (\\HasNoChildren) "/" "INBOX"',
      '* STATUS "INBOX" (MESSAGES 3 UNSEEN 3)',
      "d OK LIST completed",
    ]);
    const inbox = await client.run(
      "e",
      "STATUS inbox (MESSAGES RECENT UIDNEXT UIDVALIDITY UNSEEN SIZE HIGHESTMODSEQ MAILBOXID APPENDLIMIT)"
    );
    expect(inbox[0]).toMatch(
      new RegExp(
        `^\\* STATUS "INBOX" \\(MESSAGES 3 RECENT 0 UIDNEXT 4 UIDVALIDITY \\d+ UNSEEN 3 SIZE ${sizes.reduce((a, b) => a + b)} HIGHESTMODSEQ \\d+ MAILBOXID \\(M${accountId}_1_\\d+\\) APPENDLIMIT \\d+\\)$`,
        "u"
      )
    );
    expect(tagged(await client.run("f", "STATUS Nowhere (MESSAGES)"))).toBe(
      "f NO [NONEXISTENT] No such mailbox"
    );
    expect(tagged(await client.run("g", "STATUS INBOX (DELETED)"))).toBe(
      "g BAD STATUS DELETED needs IMAP4rev2"
    );
    expect(tagged(await client.run("h", 'LSUB "" "*"'))).toBe(
      "h OK LSUB completed"
    );
    await client.close();
  });

  test("SELECT, EXAMINE, UNSELECT and CLOSE", async () => {
    const client = await login();
    const selected = await client.run("a", "SELECT INBOX");
    expect(selected.slice(0, 4)).toEqual([
      expect.stringMatching(
        /^\* FLAGS \(\\Answered \\Flagged \\Draft \\Deleted \\Seen /u
      ),
      expect.stringMatching(
        /^\* OK \[PERMANENTFLAGS \(\\Answered .* \\\*\)\]/u
      ),
      "* 3 EXISTS",
      "* 0 RECENT",
    ]);
    expect(selected).toContainEqual(
      expect.stringMatching(/^\* OK \[UIDNEXT 4\]/u)
    );
    expect(selected).toContainEqual(
      expect.stringMatching(/^\* OK \[HIGHESTMODSEQ \d+\]/u)
    );
    expect(selected).toContainEqual(
      expect.stringMatching(/^\* OK \[MAILBOXID \(M/u)
    );
    expect(tagged(selected)).toBe("a OK [READ-WRITE] SELECT completed");
    expect(await client.run("b", "CLOSE")).toEqual(["b OK CLOSE completed"]);
    expect(tagged(await client.run("c", "FETCH 1 FLAGS"))).toMatch(/^c BAD /u);
    const examined = await client.run("d", "EXAMINE INBOX");
    expect(examined).toContain("* OK [PERMANENTFLAGS ()] Flags permitted");
    expect(tagged(examined)).toBe("d OK [READ-ONLY] EXAMINE completed");
    expect(await client.run("e", "UNSELECT")).toEqual([
      "e OK UNSELECT completed",
    ]);
    expect(tagged(await client.run("f", "SELECT Nowhere"))).toBe(
      "f NO [NONEXISTENT] No such mailbox"
    );
    await client.close();
  });

  test("FETCH and UID FETCH: flags, metadata, ids, sections and bodies", async () => {
    const client = await login();
    await client.run("a", "SELECT INBOX");
    const flags = await client.run("b", "FETCH 1:* (UID FLAGS)");
    expect(flags).toEqual([
      "* 1 FETCH (UID 1 FLAGS ())",
      "* 2 FETCH (UID 2 FLAGS ())",
      "* 3 FETCH (UID 3 FLAGS ())",
      "b OK FETCH completed",
    ]);
    const meta = await client.run(
      "c",
      "UID FETCH 2 (RFC822.SIZE INTERNALDATE EMAILID THREADID MODSEQ ENVELOPE)"
    );
    expect(meta.shift()).toMatch(/^\* OK \[HIGHESTMODSEQ \d+\] Highest$/u);
    expect(meta[0]).toMatch(
      new RegExp(
        `^\\* 2 FETCH \\(UID 2 RFC822.SIZE ${sizes[1]} INTERNALDATE "[^"]+ \\+0000" EMAILID \\(E${accountId}_\\d+\\) THREADID \\(T${accountId}_\\d+\\) MODSEQ \\(\\d+\\) ENVELOPE \\("Wed, 14 Oct 2026 12:00:00 \\+0000" "Message 2" \\(\\("Sender 2" NIL "sender" "example.net"\\)\\)`,
        "u"
      )
    );
    const header = await client.run(
      "d",
      "UID FETCH 1 (BODY.PEEK[HEADER.FIELDS (SUBJECT)])"
    );
    expect(header[0]).toBe(
      "* 1 FETCH (UID 1 BODY[HEADER.FIELDS (SUBJECT)] {22}\r\nSubject: Message 1\r\n\r\n)"
    );
    const whole = await client.run("e", "FETCH 3 (BODY.PEEK[] RFC822.SIZE)");
    expect(whole[0]).toBe(
      `* 3 FETCH (BODY[] {${sizes[2]}}\r\n${message(3)} RFC822.SIZE ${sizes[2]})`
    );
    const parts = await client.run(
      "f",
      "FETCH 1 (BODY.PEEK[TEXT] BODY.PEEK[]<0.4> BODY.PEEK[HEADER] BODYSTRUCTURE)"
    );
    expect(parts[0]).toContain("BODY[TEXT] {9}\r\nBody 1.\r\n");
    expect(parts[0]).toContain("BODY[]<0> {4}\r\nFrom");
    expect(parts[0]).toContain(
      `BODY[HEADER] {${message(1).indexOf("\r\n\r\n") + 4}}`
    );
    expect(parts[0]).toContain(
      'BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "utf-8")'
    );
    expect(tagged(await client.run("g", "FETCH 4 FLAGS"))).toBe(
      "g BAD Invalid message sequence number"
    );
    // MODSEQ fetched above enabled CONDSTORE, so FLAGS carry MODSEQ from then on.
    expect(await client.run("h", "UID FETCH 100:* FLAGS")).toEqual([
      expect.stringMatching(
        /^\* 3 FETCH \(UID 3 FLAGS \(\) MODSEQ \(\d+\)\)$/u
      ),
      "h OK FETCH completed",
    ]);
    expect(tagged(await client.run("i", "FETCH 1 BINARY[1]"))).toBe(
      "i BAD BINARY needs IMAP4rev2"
    );
    await client.close();
  });

  test("FETCH PREVIEW answers the stored preview, with or without LAZY, and sets no flag", async () => {
    const client = await login();
    const [capability] = await client.run("a", "CAPABILITY");
    expect(capability).toContain(" PREVIEW ");
    await client.run("b", "EXAMINE INBOX");
    expect(await client.run("c", "FETCH 1:2 (PREVIEW)")).toEqual([
      '* 1 FETCH (PREVIEW "Body 1.")',
      '* 2 FETCH (PREVIEW "Body 2.")',
      "c OK FETCH completed",
    ]);
    expect(await client.run("d", "FETCH 3 PREVIEW (LAZY)")).toEqual([
      '* 3 FETCH (PREVIEW "Body 3.")',
      "d OK FETCH completed",
    ]);
    expect(await client.run("e", "UID FETCH 1 (PREVIEW (LAZY) FLAGS)")).toEqual(
      ['* 1 FETCH (UID 1 PREVIEW "Body 1." FLAGS ())', "e OK FETCH completed"]
    );
    expect(tagged(await client.run("f", "FETCH 1 (PREVIEW (EAGER))"))).toMatch(
      /^f BAD /u
    );
    await client.run("g", "SELECT INBOX");
    expect(await client.run("h", "FETCH 2 (PREVIEW FLAGS)")).toEqual([
      '* 2 FETCH (PREVIEW "Body 2." FLAGS ())',
      "h OK FETCH completed",
    ]);
    await client.close();
  });

  test("SEARCH, UID SEARCH and ESEARCH", async () => {
    const client = await login();
    const selected = await client.run("a", "SELECT INBOX");
    expect(await client.run("b", "SEARCH UNSEEN")).toEqual([
      "* SEARCH 1 2 3",
      "b OK SEARCH completed",
    ]);
    expect(await client.run("c", 'UID SEARCH SUBJECT "message 2"')).toEqual([
      "* SEARCH 2",
      "c OK SEARCH completed",
    ]);
    expect(
      await client.run("d", "UID SEARCH RETURN (MIN MAX COUNT) ALL")
    ).toEqual([
      '* ESEARCH (TAG "d") UID MIN 1 MAX 3 COUNT 3',
      "d OK SEARCH completed",
    ]);
    expect(await client.run("e", "SEARCH RETURN () 2:*")).toEqual([
      '* ESEARCH (TAG "e") ALL 2:3',
      "e OK SEARCH completed",
    ]);
    expect(await client.run("f", "SEARCH FLAGGED")).toEqual([
      "* SEARCH",
      "f OK SEARCH completed",
    ]);
    expect(tagged(await client.run("g", "SEARCH CHARSET KOI8-R ALL"))).toBe(
      "g NO [BADCHARSET (US-ASCII UTF-8)] Unsupported charset"
    );
    // The first CONDSTORE-enabling command answers HIGHESTMODSEQ (RFC 7162 §3.1).
    const modseq = await client.run("h", "SEARCH MODSEQ 1");
    expect(modseq[0]).toBe(
      `* OK [HIGHESTMODSEQ ${codeValue(selected, "HIGHESTMODSEQ")}] Highest`
    );
    expect(modseq[1]).toMatch(/^\* SEARCH 1 2 3 \(MODSEQ \d+\)$/u);
    const fetched = await client.run("i", "FETCH 1 MODSEQ");
    expect(fetched[0]).toMatch(/^\* 1 FETCH \(MODSEQ \(\d+\)\)$/u);
    // ESEARCH's MODSEQ is MIN's or MAX's own message's when asked alone (RFC 4731 §3.2).
    const lines = await client.run("j", "FETCH 1:3 MODSEQ");
    const each = lines
      .slice(0, 3)
      .map((line) => Number(/MODSEQ \((?<m>\d+)\)/u.exec(line)?.groups?.m));
    expect(await client.run("k", "SEARCH RETURN (MIN) MODSEQ 1")).toEqual([
      `* ESEARCH (TAG "k") MIN 1 MODSEQ ${each[0]}`,
      "k OK SEARCH completed",
    ]);
    expect(await client.run("l", "SEARCH RETURN (MAX) MODSEQ 1")).toEqual([
      `* ESEARCH (TAG "l") MAX 3 MODSEQ ${each[2]}`,
      "l OK SEARCH completed",
    ]);
    const both = await client.run("m", "SEARCH RETURN (MIN COUNT) MODSEQ 1");
    expect(both[0]).toBe(
      `* ESEARCH (TAG "m") MIN 1 COUNT 3 MODSEQ ${Math.max(...each)}`
    );
    // Under IMAP4rev1 SAVE returns no message, so there is no MODSEQ to give: never `MODSEQ 0`.
    expect(await client.run("n", "SEARCH RETURN (SAVE) MODSEQ 1")).toEqual([
      '* ESEARCH (TAG "n")',
      "n OK SEARCH completed",
    ]);
    await client.close();
  });

  test("NOOP reports flag changes, new mail and expunges, intersected with the map", async () => {
    const client = await login();
    const selected = await client.run("a", "SELECT INBOX (CONDSTORE)");
    const modseq = Number(codeValue(selected, "HIGHESTMODSEQ"));
    expect(await client.run("b", "NOOP")).toEqual(["b OK NOOP completed"]);
    const [[, { ids }]] = (await jmap([
      ["Email/query", { accountId, sort: [{ property: "receivedAt" }] }, "q"],
    ])) as [[string, { ids: string[] }]];
    await jmap([
      [
        "Email/set",
        {
          accountId,
          update: { [ids[0] as string]: { "keywords/$flagged": true } },
        },
        "s",
      ],
    ]);
    await receive(4);
    const noop = await client.run("c", "NOOP");
    expect(noop).toEqual([
      "* 4 EXISTS",
      expect.stringMatching(
        /^\* 1 FETCH \(UID 1 FLAGS \(\\Flagged\) MODSEQ \(\d+\)\)$/u
      ),
      "c OK NOOP completed",
    ]);
    await jmap([["Email/set", { accountId, destroy: [ids[1]] }, "d"]]);
    expect(await client.run("d", "CHECK")).toEqual([
      "* 2 EXPUNGE",
      "d OK CHECK completed",
    ]);
    expect(await client.run("e", "NOOP")).toEqual(["e OK NOOP completed"]);
    const changed = await client.run(
      "f",
      `FETCH 1:* (FLAGS) (CHANGEDSINCE ${modseq})`
    );
    expect(changed).toEqual([
      expect.stringMatching(
        /^\* 1 FETCH \(FLAGS \(\\Flagged\) MODSEQ \(\d+\)\)$/u
      ),
      expect.stringMatching(/^\* 3 FETCH \(FLAGS \(\) MODSEQ \(\d+\)\)$/u),
      "f OK FETCH completed",
    ]);
    await client.close();
  });

  test("QRESYNC: VANISHED (EARLIER) at SELECT and UID FETCH, unsolicited VANISHED, [CLOSED]", async () => {
    const client = await login();
    await client.run("a", "ENABLE QRESYNC");
    const first = await client.run("b", "SELECT INBOX");
    const uidValidity = Number(codeValue(first, "UIDVALIDITY"));
    const modseq = codeValue(first, "HIGHESTMODSEQ");
    const [[, { ids }]] = (await jmap([
      ["Email/query", { accountId, sort: [{ property: "receivedAt" }] }, "q"],
    ])) as [[string, { ids: string[] }]];
    await jmap([
      [
        "Email/set",
        {
          accountId,
          destroy: [ids[2]],
          update: { [ids[0] as string]: { "keywords/$seen": true } },
        },
        "s",
      ],
    ]);
    expect(await client.run("c", "NOOP")).toEqual([
      "* VANISHED 4",
      expect.stringMatching(
        /^\* 1 FETCH \(UID 1 FLAGS \(\\Flagged \\Seen\) MODSEQ \(\d+\)\)$/u
      ),
      "c OK NOOP completed",
    ]);
    const vanished = await client.run(
      "d",
      `UID FETCH 1:* (FLAGS) (CHANGEDSINCE ${modseq} VANISHED)`
    );
    expect(vanished[0]).toBe("* VANISHED (EARLIER) 4");
    const again = await client.run(
      "e",
      `SELECT INBOX (QRESYNC (${uidValidity} ${modseq} 1:4))`
    );
    expect(again[0]).toBe("* OK [CLOSED] Previous mailbox closed");
    expect(again).toContain("* VANISHED (EARLIER) 4");
    expect(again).toContainEqual(
      expect.stringMatching(
        /^\* 1 FETCH \(UID 1 FLAGS \(\\Flagged \\Seen\) MODSEQ \(\d+\)\)$/u
      )
    );
    expect(tagged(again)).toBe("e OK [READ-WRITE] SELECT completed");
    // Under QRESYNC a STORE's and an implicit \Seen's FETCH carry UID and MODSEQ (RFC 7162 §3.2.4).
    expect(await client.run("f", "STORE 1 +FLAGS.SILENT (\\Answered)")).toEqual(
      [
        expect.stringMatching(/^\* 1 FETCH \(UID 1 MODSEQ \(\d+\)\)$/u),
        "f OK STORE completed",
      ]
    );
    expect(
      await client.run("g", "FETCH 2 (BODY[HEADER.FIELDS (SUBJECT)])")
    ).toEqual([
      expect.stringMatching(
        /^\* 2 FETCH \(UID 3 BODY\[HEADER\.FIELDS \(SUBJECT\)\] \{22\}\r\nSubject: Message 3\r\n\r\n FLAGS \(\\Seen\) MODSEQ \(\d+\)\)$/u
      ),
      "g OK FETCH completed",
    ]);
    expect(await client.run("h", "FETCH 1 (RFC822.SIZE)")).toEqual([
      `* 1 FETCH (UID 1 RFC822.SIZE ${sizes[0]})`,
      "h OK FETCH completed",
    ]);
    await client.close();
  });

  test("an Epoch change ends the session with BYE [UNAVAILABLE]", async () => {
    const client = await login();
    await client.run("a", "SELECT INBOX");
    const stub = bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(accountId));
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE meta SET value = value + 1 WHERE key = 'epoch'"
      );
    });
    try {
      expect(await client.run("b", "NOOP")).toEqual([
        "* BYE [UNAVAILABLE] Account restored",
      ]);
      expect(client.ended || (await client.line()) === null).toBe(true);
    } finally {
      await runInDurableObject(stub, (_object, state) => {
        state.storage.sql.exec(
          "UPDATE meta SET value = value - 1 WHERE key = 'epoch'"
        );
      });
    }
  });

  test("the subrequest meter renews the session before the cap", async () => {
    bindings.IMAP_SUBREQUEST_LIMIT = "12";
    try {
      const client = await login();
      await client.run("a", "SELECT INBOX");
      const lines: string[] = [];
      for (
        let i = 0;
        i < 10 && !lines.some((l) => l.startsWith("* BYE"));
        i += 1
      ) {
        lines.push(...(await client.run(`n${i}`, "NOOP")));
      }
      expect(lines.at(-1)).toBe("* BYE [UNAVAILABLE] Session renewal");
    } finally {
      delete bindings.IMAP_SUBREQUEST_LIMIT;
    }
  });

  test("the owner's MYRIGHTS, GETACL, LISTRIGHTS and QUOTA; SETQUOTA is refused", async () => {
    const client = await login();
    expect(await client.run("a", "MYRIGHTS INBOX")).toEqual([
      '* MYRIGHTS "INBOX" lrswipkteacd',
      "a OK MYRIGHTS completed",
    ]);
    expect(await client.run("b", "GETACL INBOX")).toEqual([
      // The owner's rights there, as MYRIGHTS shows them: no `x` on a role Mailbox.
      `* ACL "INBOX" "${OPERATOR}" lrswipkteacd`,
      "b OK GETACL completed",
    ]);
    expect(await client.run("c", `LISTRIGHTS INBOX ${OPERATOR}`)).toEqual([
      `* LISTRIGHTS "INBOX" "${OPERATOR}" "lrswipkxteacd"`,
      "c OK LISTRIGHTS completed",
    ]);
    expect(await client.run("d", "LISTRIGHTS INBOX anyone")).toEqual([
      '* LISTRIGHTS "INBOX" "anyone" ""',
      "d OK LISTRIGHTS completed",
    ]);
    const root = await client.run("e", "GETQUOTAROOT INBOX");
    expect(root.slice(0, 1)).toEqual(['* QUOTAROOT "INBOX" ""']);
    expect(root[1]).toMatch(/^\* QUOTA "" \(STORAGE \d+ 4882812\)$/u);
    expect(tagged(root)).toBe("e OK GETQUOTAROOT completed");
    const quota = await client.run("f", 'GETQUOTA ""');
    expect(quota[0]).toBe(root[1]);
    expect(tagged(await client.run("g", "GETQUOTA nothing"))).toBe(
      "g NO [NONEXISTENT] No such quota root"
    );
    expect(tagged(await client.run("h", 'SETQUOTA "" (STORAGE 1)'))).toBe(
      "h NO [NOPERM] Quotas are set by the Operator"
    );
    expect(tagged(await client.run("i", "MYRIGHTS Nothing"))).toBe(
      "i NO [NONEXISTENT] No such mailbox"
    );
    // SETACL and DELETEACL name a User the caller may see, by the identifier GETACL prints.
    expect(tagged(await client.run("j", "SETACL INBOX bob@x.org lrs"))).toBe(
      "j NO [NONEXISTENT] No such user"
    );
    expect(tagged(await client.run("k", "DELETEACL INBOX bob@x.org"))).toBe(
      "k NO [NONEXISTENT] No such user"
    );
    expect(tagged(await client.run("k1", "SETACL INBOX anyone lr"))).toBe(
      `k1 NO [CANNOT] No share for that identifier`
    );
    expect(tagged(await client.run("k2", "SETACL INBOX -bob@x.org w"))).toBe(
      `k2 NO [CANNOT] No share for that identifier`
    );
    expect(
      tagged(
        await client.run("k3", `DELETEACL INBOX ${OPERATOR.toUpperCase()}`)
      )
    ).toBe(`k3 NO [CANNOT] No share for that identifier`);
    // RFC 4314 §3.1: a right it does not name is BAD, uppercase included.
    expect(tagged(await client.run("k4", "SETACL INBOX bob@x.org lrQ"))).toBe(
      "k4 BAD The Q right is not supported"
    );
    expect(tagged(await client.run("k5", "SETACL INBOX bob@x.org +lr0"))).toBe(
      "k5 BAD The 0 right is not supported"
    );
    expect(tagged(await client.run("k6", 'DELETEACL INBOX ""'))).toBe(
      "k6 BAD Empty identifier"
    );
    expect(tagged(await client.run("k7", 'LISTRIGHTS INBOX ""'))).toBe(
      "k7 BAD Empty identifier"
    );
    expect(tagged(await client.run("m", "SETACL Nothing bob lrs"))).toBe(
      "m NO [NONEXISTENT] No such mailbox"
    );
    await client.close();
  });

  test("old mail's BODYSTRUCTURE is scanned from R2 and stored with putStructure", async () => {
    const stub = bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(accountId));
    const stored = () =>
      runInDurableObject(
        stub,
        (_object, state) =>
          state.storage.sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM emails WHERE imapStructure IS NOT NULL"
            )
            .one().n
      );
    // As delivery stored mail before the scanner recorded the IMAP fields.
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE emails SET bodyStructureJson = json_remove(bodyStructureJson, '$.imap'), imapStructure = NULL"
      );
    });
    expect(await stored()).toBe(0);
    const client = await login();
    await client.run("a", "SELECT INBOX");
    const fetched = await client.run("b", "FETCH 1 BODYSTRUCTURE");
    expect(fetched[0]).toMatch(
      /^\* 1 FETCH \(BODYSTRUCTURE \("TEXT" "PLAIN" \("CHARSET" "utf-8"\) NIL NIL "7BIT" \d+ \d+ /u
    );
    expect(await stored()).toBe(1);
    await client.close();
  });
});

const caller = (): VerifiedCaller => ({
  accounts: {
    [accountId]: { isPersonal: true, isShared: false, name: OPERATOR },
  },
  displayName: "",
  isOperator: true,
  kind: "appPassword",
  primaryAddress: OPERATOR,
  principalId: accountId,
  roles: { [accountId]: "admin" },
  sessionState: "s",
  userId: "user",
});

const accountStub = () =>
  bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(accountId)
  ) as unknown as AccountRpc;

/** The Directory's names and Principals, as the Worker reads them. */
const directoryDeps = {
  accountNames: (who: VerifiedCaller) =>
    directoryRpc(bindings).imapAccountNames(
      internalContext(bindings.INTERNAL_MARKER, "names"),
      who.userId
    ),
  aclTarget: (who: VerifiedCaller, identifier: string) =>
    directoryRpc(bindings).aclTarget(
      internalContext(bindings.INTERNAL_MARKER, "acl-target"),
      who.userId,
      identifier
    ),
  grantHolders: (id: string) =>
    directoryRpc(bindings).grantHolders(
      internalContext(bindings.INTERNAL_MARKER, "grant-holders"),
      id
    ),
  principals: (who: VerifiedCaller) =>
    directoryRpc(bindings).listPrincipals(
      internalContext(bindings.INTERNAL_MARKER, "principals"),
      who.userId
    ),
} satisfies Partial<SessionDeps>;

/** A logged-in session in memory on the seeded Account, its parts replaceable. */
const memorySession = async (overrides: Partial<SessionDeps> = {}) => {
  const { client, transport } = memoryTransport();
  const stub = accountStub();
  const metrics: string[] = [];
  const session = new ImapSession(transport, {
    ...directoryDeps,
    account: () => ({ imap: (ctx, op) => stub.imap(ctx, op) }),
    appendLimit: 1000,
    bucket: bindings.MAIL,
    enabled: () => Promise.resolve(true),
    limitedDelayMs: 0,
    limits: { auth: bindings.AUTH_LIMIT },
    log: () => null,
    mapBudget: 1024 * 1024,
    marker: bindings.INTERNAL_MARKER,
    metric: (outcome) => metrics.push(outcome),
    sessionId: "memory",
    subrequests: 1_000_000,
    verify: () => Promise.resolve(caller()),
    ...overrides,
  });
  const done = session.run();
  await client.line();
  expect(tagged(await client.run("l", "LOGIN u p"))).toMatch(/^l OK /u);
  return { client, done, metrics };
};

/** An Account whose `fetchMeta` fails while `failing.on` is set. */
const failingFetchMeta = () => {
  const failing = { on: false };
  const stub = accountStub();
  return {
    account: () => ({
      imap: (ctx: InternalContext, op: ImapOp) =>
        failing.on && op.op === "fetchMeta"
          ? Promise.reject(new Error("lost"))
          : stub.imap(ctx, op),
    }),
    failing,
  };
};

describe("the imap() contract and failures", () => {
  test("an op of another contract version is answered stale, and the session ends", async () => {
    const ctx = {
      ...internalContext(bindings.INTERNAL_MARKER, "stale", "user", "admin"),
      ownsAccount: true,
    };
    expect(await accountStub().imap(ctx, { contract: 0, op: "list" })).toEqual({
      stale: true,
    });
    const { client, done } = await memorySession({
      account: () => ({ imap: () => Promise.resolve({ stale: true }) }),
    });
    expect(await client.run("b", 'LIST "" "*"')).toEqual([
      "* BYE [UNAVAILABLE] Server updated",
    ]);
    await done;
  });

  test("a caller with neither a Grant nor a share is refused by the Account", async () => {
    const ctx: InternalContext = {
      ...internalContext(bindings.INTERNAL_MARKER, "shares", "sharee", null),
      access: "shares",
    };
    let refused: unknown = null;
    try {
      await accountStub().imap(ctx, { contract: IMAP_CONTRACT, op: "list" });
    } catch (error) {
      refused = error;
    }
    expect(String(refused)).toMatch(/forbidden/u);
  });

  test("a read that fails mid-sync ends the session after what it reported", async () => {
    await receive(20);
    await receive(21);
    const { account, failing } = failingFetchMeta();
    const { client, done } = await memorySession({ account });
    const selected = await client.run("a", "SELECT INBOX");
    const exists = Number(
      /^\* (?<n>\d+) EXISTS$/mu.exec(selected.join("\n"))?.groups?.n
    );
    const [[, { ids }]] = (await jmap([
      [
        "Email/query",
        {
          accountId,
          limit: 2,
          sort: [{ isAscending: false, property: "receivedAt" }],
        },
        "q",
      ],
    ])) as [[string, { ids: string[] }]];
    await jmap([
      [
        "Email/set",
        {
          accountId,
          destroy: [ids[1]],
          update: { [ids[0] as string]: { "keywords/$flagged": true } },
        },
        "s",
      ],
    ]);
    failing.on = true;
    // Without the fix the EXPUNGE was dropped with a tagged NO while the map had moved.
    expect(await client.run("b", "NOOP")).toEqual([
      `* ${exists - 1} EXPUNGE`,
      "* BYE [UNAVAILABLE] Mailbox unavailable",
    ]);
    await done;
  });

  test("a read that fails in SELECT's QRESYNC answer ends the session", async () => {
    const { account, failing } = failingFetchMeta();
    const { client, done } = await memorySession({ account });
    await client.run("a", "ENABLE QRESYNC");
    const status = await client.run("b", "STATUS INBOX (UIDVALIDITY)");
    const uidValidity = /UIDVALIDITY (?<v>\d+)/u.exec(status[0] ?? "")?.groups
      ?.v;
    failing.on = true;
    const lines = await client.run(
      "c",
      `SELECT INBOX (QRESYNC (${uidValidity} 1))`
    );
    expect(lines.at(-1)).toBe("* BYE [UNAVAILABLE] Mailbox unavailable");
    expect(lines).toContainEqual(expect.stringMatching(/^\* \d+ EXISTS$/u));
    await done;
  });

  test("a failed read outside a sync point fails only its command", async () => {
    const { account, failing } = failingFetchMeta();
    const { client } = await memorySession({ account });
    await client.run("a", "SELECT INBOX");
    failing.on = true;
    expect(await client.run("b", "FETCH 1 FLAGS")).toEqual([
      "b NO [UNAVAILABLE] Try again",
    ]);
    failing.on = false;
    expect(tagged(await client.run("c", "FETCH 1 FLAGS"))).toBe(
      "c OK FETCH completed"
    );
    await client.close();
  });

  test("the runtime's subrequest refusal renews the session", async () => {
    const stub = accountStub();
    const cap = { on: false };
    const { client, done } = await memorySession({
      account: () => ({
        imap: (ctx, op) =>
          cap.on
            ? Promise.reject(new Error("Too many subrequests."))
            : stub.imap(ctx, op),
      }),
    });
    cap.on = true;
    expect(await client.run("a", 'LIST "" "*"')).toEqual([
      "* BYE [UNAVAILABLE] Session renewal",
    ]);
    await done;
  });

  test("a revoked credential, a Directory error and imap.enabled off each end the session", async () => {
    let directory: "ok" | "revoked" | "down" = "ok";
    const verify = () => {
      if (directory === "down") {
        return Promise.reject(new Error("directory down"));
      }
      return Promise.resolve(directory === "ok" ? caller() : null);
    };
    const revoked = await memorySession({ verify });
    directory = "revoked";
    expect(await revoked.client.run("a", "NOOP")).toEqual([
      "* BYE Credential revoked",
    ]);
    directory = "ok";
    const broken = await memorySession({ verify });
    directory = "down";
    expect(await broken.client.run("b", "NOOP")).toEqual([
      "* BYE [UNAVAILABLE] Try again later",
    ]);
    let enabled = true;
    const off = await memorySession({
      enabled: () => Promise.resolve(enabled),
    });
    enabled = false;
    expect(await off.client.run("c", "NOOP")).toEqual([
      "* BYE [UNAVAILABLE] IMAP is not enabled",
    ]);
  });

  test("a SELECT past the isolate's map budget is NO [LIMIT]", async () => {
    const { client } = await memorySession({ mapBudget: 4 });
    expect(tagged(await client.run("a", "SELECT INBOX"))).toBe(
      "a NO [LIMIT] Server busy, try again"
    );
    await client.close();
  });

  test("FETCH 1:* of an empty Mailbox is OK with no data; a number past its end is BAD", async () => {
    const { client } = await memorySession();
    const list = await client.run("a", 'LIST "" "*"');
    const drafts = /\\Drafts\) "\/" "(?<name>[^"]+)"/u.exec(list.join("\n"))
      ?.groups?.name;
    await client.run("b", `SELECT "${drafts}"`);
    expect(await client.run("c", "FETCH 1:* (FLAGS)")).toEqual([
      "c OK FETCH completed",
    ]);
    expect(tagged(await client.run("d", "FETCH 1 (FLAGS)"))).toBe(
      "d BAD Invalid message sequence number"
    );
    await client.close();
  });

  test("each login and failure writes its Analytics Engine point", async () => {
    let ok = false;
    const { client: first, metrics } = await memorySession();
    expect(metrics).toEqual(["login"]);
    await first.close();
    const { client, transport } = memoryTransport();
    const points: string[] = [];
    const session = new ImapSession(transport, {
      ...directoryDeps,
      account: () => accountStub(),
      appendLimit: 1000,
      bucket: bindings.MAIL,
      enabled: () => Promise.resolve(true),
      limitedDelayMs: 0,
      limits: { auth: { limit: () => Promise.resolve({ success: true }) } },
      log: () => null,
      mapBudget: 1024,
      marker: bindings.INTERNAL_MARKER,
      metric: (outcome) => points.push(outcome),
      sessionId: "metrics",
      subrequests: 1000,
      verify: () => Promise.resolve(ok ? caller() : null),
    });
    const done = session.run();
    await client.line();
    await client.run("a", "LOGIN u wrong");
    ok = true;
    await client.run("b", "LOGIN u right");
    expect(points).toEqual(["failure", "login"]);
    await client.run("c", "LOGOUT");
    await done;
  });
});

/** A message for APPEND, CRLF throughout. */
const draft = (subject: string) =>
  [
    "From: Operator <operator@example.test>",
    "To: Someone <someone@example.net>",
    `Subject: ${subject}`,
    "Date: Wed, 14 Oct 2026 12:00:00 +0000",
    "",
    `Text of ${subject}.`,
    "",
  ].join("\r\n");

/** APPEND with a synchronizing literal: the continuation, then the literal, then its answer. */
const appendTo = async (
  client: ImapClient,
  tag: string,
  args: string,
  raw: string
): Promise<string[]> => {
  client.write(`${tag} APPEND ${args} {${raw.length}}\r\n`);
  const first = (await client.line()) ?? "";
  if (!first.startsWith("+")) {
    return [first];
  }
  client.write(`${raw}\r\n`);
  return client.until(`${tag} `);
};

/** A new Mailbox holding `count` appended messages, as `client` makes it. */
const filled = async (client: ImapClient, name: string, count: number) => {
  expect(tagged(await client.run("mk", `CREATE ${name}`))).toBe(
    "mk OK CREATE completed"
  );
  for (let n = 1; n <= count; n += 1) {
    expect(
      tagged(await appendTo(client, `ap${n}`, name, draft(`${name} ${n}`)))
    ).toMatch(/^ap\d+ OK \[APPENDUID \d+ \d+\] APPEND completed$/u);
  }
};

/** The Account's recorded Uploads and their objects in R2: an APPEND leaves neither behind. */
const uploads = async () => {
  const rows = await runInDurableObject(
    accountStub() as never,
    (_object, state) =>
      (state as DurableObjectState).storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM uploads")
        .one().n
  );
  const listed = await bindings.MAIL.list({ prefix: `acct/${accountId}/up/` });
  return { objects: listed.objects.length, rows };
};

const settingsSql = (sql: string) =>
  runInDurableObject(accountStub() as never, (_object, state) => {
    (state as DurableObjectState).storage.sql.exec(sql);
  });

const noPerm = (tag: string) => `${tag} NO [NOPERM] Permission denied`;

describe("writes", () => {
  test("CREATE, RENAME, DELETE, SUBSCRIBE and UNSUBSCRIBE", async () => {
    const { client } = await memorySession();
    expect(await client.run("a", "CREATE W1/a/b/")).toEqual([
      "a OK CREATE completed",
    ]);
    const listed = await client.run("b", 'LIST "" "W1*"');
    expect(listed).toEqual([
      '* LIST (\\HasChildren) "/" "W1"',
      '* LIST (\\HasChildren) "/" "W1/a"',
      '* LIST (\\HasNoChildren) "/" "W1/a/b"',
      "b OK LIST completed",
    ]);
    expect(tagged(await client.run("c", "CREATE w1"))).toBe(
      "c OK CREATE completed"
    );
    expect(tagged(await client.run("d", "CREATE W1"))).toBe(
      "d NO [ALREADYEXISTS] Mailbox already exists"
    );
    expect(tagged(await client.run("e", "CREATE X (USE (\\Archive))"))).toBe(
      "e NO [USEATTR] Special-use roles are fixed"
    );
    expect(tagged(await client.run("f", "RENAME W1/a/b W1/c/d"))).toBe(
      "f OK RENAME completed"
    );
    expect(await client.run("g", 'LIST "" "W1/*"')).toEqual([
      '* LIST (\\HasNoChildren) "/" "W1/a"',
      '* LIST (\\HasChildren) "/" "W1/c"',
      '* LIST (\\HasNoChildren) "/" "W1/c/d"',
      "g OK LIST completed",
    ]);
    expect(tagged(await client.run("h", "RENAME INBOX Old"))).toBe(
      "h NO [CANNOT] RENAME INBOX is not supported"
    );
    expect(tagged(await client.run("i", "RENAME W1/a W1/c"))).toBe(
      "i NO [ALREADYEXISTS] Mailbox already exists"
    );
    expect(tagged(await client.run("i2", "RENAME W1/a W1/a/x/y"))).toBe(
      "i2 NO [CANNOT] Cannot rename a mailbox under itself"
    );
    expect(await client.run("i3", 'LIST "" "W1/a/*"')).toEqual([
      "i3 OK LIST completed",
    ]);
    expect(tagged(await client.run("j", "DELETE W1"))).toBe(
      "j NO [HASCHILDREN] Mailbox has children"
    );
    expect(tagged(await client.run("k", "DELETE INBOX"))).toBe(
      "k NO [CANNOT] Not possible"
    );
    expect(tagged(await client.run("l", "DELETE Nowhere"))).toBe(
      "l NO [NONEXISTENT] No such mailbox"
    );
    expect(tagged(await client.run("m", "DELETE W1/c/d"))).toBe(
      "m OK DELETE completed"
    );
    expect(await client.run("n", "UNSUBSCRIBE W1/a")).toEqual([
      "n OK UNSUBSCRIBE completed",
    ]);
    expect(await client.run("o", 'LSUB "" "W1/*"')).toEqual([
      '* LSUB () "/" "W1/c"',
      "o OK LSUB completed",
    ]);
    expect(tagged(await client.run("p", "SUBSCRIBE W1/a"))).toBe(
      "p OK SUBSCRIBE completed"
    );
    expect(await client.run("q", 'LSUB "" "W1/a"')).toEqual([
      '* LSUB () "/" "W1/a"',
      "q OK LSUB completed",
    ]);
    // `%` stops at an unsubscribed parent of a subscribed name: `\Noselect` (RFC 3501 §6.3.9).
    await client.run("r", "UNSUBSCRIBE W1/c");
    await client.run("s", "CREATE W1/c/e");
    expect(await client.run("t", 'LSUB "" "W1/%"')).toEqual([
      '* LSUB () "/" "W1/a"',
      '* LSUB (\\Noselect) "/" "W1/c"',
      "t OK LSUB completed",
    ]);
    expect(await client.run("u", 'LSUB "" "W1/*"')).toEqual([
      '* LSUB () "/" "W1/a"',
      '* LSUB () "/" "W1/c/e"',
      "u OK LSUB completed",
    ]);
    await client.close();
  });

  test("APPEND: APPENDUID, flags and INTERNALDATE; TRYCREATE, TOOBIG and OVERQUOTA", async () => {
    const { client } = await memorySession();
    await client.run("a", "CREATE W2");
    const before = await uploads();
    const appended = await appendTo(
      client,
      "b",
      'W2 (\\Seen $Forwarded) "14-Oct-2026 08:30:00 +0200"',
      draft("dated")
    );
    expect(tagged(appended)).toMatch(
      /^b OK \[APPENDUID \d+ 1\] APPEND completed$/u
    );
    await client.run("c", "SELECT W2");
    expect(await client.run("d", "FETCH 1 (FLAGS INTERNALDATE)")).toEqual([
      '* 1 FETCH (FLAGS ($Forwarded \\Seen) INTERNALDATE "14-Oct-2026 06:30:00 +0000")',
      "d OK FETCH completed",
    ]);
    // An APPEND to the selected Mailbox is a sync point: its EXISTS comes before the tagged OK.
    const second = await appendTo(client, "e", "W2", draft("second"));
    expect(second).toEqual([
      "* 2 EXISTS",
      expect.stringMatching(/^e OK \[APPENDUID \d+ 2\] APPEND completed$/u),
    ]);
    // Each literal's Upload is ended with its commit: no row counts its bytes twice, no object stays.
    expect(await uploads()).toEqual(before);
    expect(await appendTo(client, "f", "Nowhere", draft("lost"))).toEqual([
      "f NO [TRYCREATE] No such mailbox",
    ]);
    expect(await appendTo(client, "g", "W2", draft("x".repeat(1000)))).toEqual([
      "g NO [TOOBIG] Message too large",
    ]);
    await settingsSql(
      "UPDATE meta SET value = json_set(value, '$.quotaSoftBytes', 1) WHERE key = 'settings_json'"
    );
    try {
      expect(await appendTo(client, "h", "W2", draft("over"))).toEqual([
        "h NO [OVERQUOTA] Over quota",
      ]);
      // Refused when recorded: its object is deleted, as the upload route does.
      expect(await uploads()).toEqual(before);
    } finally {
      await settingsSql(
        "UPDATE meta SET value = json_remove(value, '$.quotaSoftBytes') WHERE key = 'settings_json'"
      );
    }
    expect(tagged(await client.run("i", "NOOP"))).toBe("i OK NOOP completed");
    await client.close();
  });

  test("the draft save: APPEND new, UID STORE \\Deleted old, UID EXPUNGE old, same and changed bytes", async () => {
    const { client } = await memorySession();
    await client.run("a", "CREATE W3");
    await client.run("b", "SELECT W3");
    const v1 = draft("my draft");
    await appendTo(client, "c", "W3 (\\Draft)", v1);
    // The same bytes again: a message of its own, never the one already stored (docs/imap-conformance.md W4).
    expect(tagged(await appendTo(client, "d", "W3 (\\Draft)", v1))).toMatch(
      /^d OK \[APPENDUID \d+ 2\]/u
    );
    expect(
      await client.run("e", "UID STORE 1 +FLAGS.SILENT (\\Deleted)")
    ).toEqual(["e OK STORE completed"]);
    expect(await client.run("f", "UID EXPUNGE 1")).toEqual([
      "* 1 EXPUNGE",
      "f OK EXPUNGE completed",
    ]);
    expect(await client.run("g", "UID FETCH 1:* (FLAGS)")).toEqual([
      "* 1 FETCH (UID 2 FLAGS (\\Draft))",
      "g OK FETCH completed",
    ]);
    // Changed bytes.
    expect(
      tagged(
        await appendTo(client, "h", "W3 (\\Draft)", draft("my draft, edited"))
      )
    ).toMatch(/^h OK \[APPENDUID \d+ 3\]/u);
    expect(await client.run("i", "UID STORE 2 +FLAGS (\\Deleted)")).toEqual([
      "* 1 FETCH (UID 2 FLAGS (\\Draft \\Deleted))",
      "i OK STORE completed",
    ]);
    expect(await client.run("j", "UID EXPUNGE 2:3")).toEqual([
      "* 1 EXPUNGE",
      "j OK EXPUNGE completed",
    ]);
    expect(await client.run("k", "FETCH 1:* (UID FLAGS)")).toEqual([
      "* 1 FETCH (UID 3 FLAGS (\\Draft))",
      "k OK FETCH completed",
    ]);
    // The session's own expunges are never reported again.
    expect(await client.run("l", "NOOP")).toEqual(["l OK NOOP completed"]);
    await client.close();
  });

  test("STORE: FLAGS, +FLAGS, -FLAGS, .SILENT, MODSEQ, UNCHANGEDSINCE with [MODIFIED]", async () => {
    const { client } = await memorySession();
    await filled(client, "W4", 3);
    await client.run("a", "SELECT W4");
    expect(await client.run("b", "STORE 1 +FLAGS (\\Flagged)")).toEqual([
      "* 1 FETCH (FLAGS (\\Flagged))",
      "b OK STORE completed",
    ]);
    expect(await client.run("c", "STORE 1 FLAGS (\\Answered)")).toEqual([
      "* 1 FETCH (FLAGS (\\Answered))",
      "c OK STORE completed",
    ]);
    expect(await client.run("d", "STORE 1 -FLAGS (\\Answered)")).toEqual([
      "* 1 FETCH (FLAGS ())",
      "d OK STORE completed",
    ]);
    expect(await client.run("e", "STORE 2 +FLAGS.SILENT (\\Seen)")).toEqual([
      "e OK STORE completed",
    ]);
    expect(await client.run("f", "UID STORE 3 +FLAGS ($Forwarded)")).toEqual([
      "* 3 FETCH (UID 3 FLAGS ($Forwarded))",
      "f OK STORE completed",
    ]);
    // A Keyword the session's FLAGS list lacks is announced before it is shown, once (RFC 9051 §7.3.5).
    expect(await client.run("f2", "STORE 1 +FLAGS (Custom)")).toEqual([
      `* FLAGS (${[...MAILBOX_FLAGS, "custom"].join(" ")})`,
      "* 1 FETCH (FLAGS (custom))",
      "f2 OK STORE completed",
    ]);
    expect(await client.run("f3", "FETCH 1 FLAGS")).toEqual([
      "* 1 FETCH (FLAGS (custom))",
      "f3 OK FETCH completed",
    ]);
    await client.run("f4", "STORE 1 -FLAGS.SILENT (Custom)");
    // CONDSTORE: MODSEQ in every answer, with .SILENT too (RFC 7162 §3.1.3).
    await client.run("g", "SELECT W4 (CONDSTORE)");
    expect(
      await client.run("h", "UID STORE 2 +FLAGS.SILENT (\\Flagged)")
    ).toEqual([
      expect.stringMatching(/^\* 2 FETCH \(UID 2 MODSEQ \(\d+\)\)$/u),
      "h OK STORE completed",
    ]);
    await client.run("i", "STORE 3 +FLAGS (\\Draft)");
    const modseqs = await client.run("j", "FETCH 1,3 (MODSEQ)");
    const m1 = Number(
      /MODSEQ \((?<m>\d+)\)/u.exec(modseqs[0] ?? "")?.groups?.m
    );
    const conditional = await client.run(
      "k",
      `STORE 1,3 (UNCHANGEDSINCE ${m1}) +FLAGS (\\Seen)`
    );
    expect(conditional).toEqual([
      expect.stringMatching(
        /^\* 1 FETCH \(FLAGS \(\\Seen\) MODSEQ \(\d+\)\)$/u
      ),
      "k OK [MODIFIED 3] Conditional STORE failed",
    ]);
    // The session's own STOREs, .SILENT ones included, are not reported again at the next sync
    // point when no other session's change came between them.
    expect(await client.run("n", "NOOP")).toEqual(["n OK NOOP completed"]);
    await client.run("l", "EXAMINE W4");
    expect(await client.run("m", "STORE 1 +FLAGS (\\Seen)")).toEqual([
      "m NO Mailbox is read-only",
    ]);
    await client.close();
  });

  test("a STORE past the Keyword cap and UNCHANGEDSINCE answers both LIMIT and MODIFIED", async () => {
    const { client } = await memorySession();
    await filled(client, "W11", 2);
    await client.run("a", "SELECT W11 (CONDSTORE)");
    const many = Array.from({ length: 127 }, (_, i) => `k${i}`).join(" ");
    expect(
      tagged(await client.run("b", `STORE 1 +FLAGS.SILENT (${many})`))
    ).toBe("b OK STORE completed");
    const [line] = await client.run("c", "FETCH 1 (MODSEQ)");
    const m1 = /MODSEQ \((?<m>\d+)\)/u.exec(line ?? "")?.groups?.m;
    await client.run("d", "STORE 2 +FLAGS.SILENT (\\Flagged)");
    expect(
      await client.run("e", `STORE 1:2 (UNCHANGEDSINCE ${m1}) +FLAGS (x1 x2)`)
    ).toEqual([
      "* NO [LIMIT] Too many keywords on 1",
      "e OK [MODIFIED 2] Conditional STORE failed",
    ]);
    expect(tagged(await client.run("f", "STORE 1 +FLAGS (x1 x2)"))).toBe(
      "f NO [LIMIT] Too many keywords on 1"
    );
    await client.close();
  });

  test("a .SILENT STORE never hides another session's flag change from the next sync point", async () => {
    const { client: other } = await memorySession();
    await filled(other, "W9", 1);
    for (const [tag, select] of [
      ["a", "SELECT W9"],
      ["b", "SELECT W9 (CONDSTORE)"],
    ] as const) {
      const { client } = await memorySession();
      await client.run(`${tag}1`, select);
      await other.run(`${tag}2`, "SELECT W9");
      await other.run(`${tag}3`, "STORE 1 FLAGS.SILENT (\\Flagged)");
      await client.run(`${tag}4`, "UID STORE 1 +FLAGS.SILENT (\\Seen)");
      const noop = await client.run(`${tag}5`, "NOOP");
      expect(noop[0]).toMatch(
        /^\* 1 FETCH \(UID 1 FLAGS \(\\Flagged \\Seen\)(?: MODSEQ \(\d+\))?\)$/u
      );
      await other.run(`${tag}6`, "STORE 1 FLAGS.SILENT ()");
      await client.close();
    }
    await other.close();
  });

  test("EXPUNGE, CLOSE's silent expunge, none in EXAMINE, none on UNSELECT", async () => {
    const { client } = await memorySession();
    await filled(client, "W5", 4);
    const messages = async () => {
      const [line] = await client.run("s", "STATUS W5 (MESSAGES)");
      return line;
    };
    await client.run("a", "SELECT W5");
    await client.run("b", "STORE 2,4 +FLAGS.SILENT (\\Deleted)");
    expect(await client.run("c", "EXPUNGE")).toEqual([
      "* 4 EXPUNGE",
      "* 2 EXPUNGE",
      "c OK EXPUNGE completed",
    ]);
    await client.run("d", "STORE 1 +FLAGS.SILENT (\\Deleted)");
    expect(await client.run("e", "UNSELECT")).toEqual([
      "e OK UNSELECT completed",
    ]);
    expect(await messages()).toBe('* STATUS "W5" (MESSAGES 2)');
    await client.run("f", "EXAMINE W5");
    expect(await client.run("g", "EXPUNGE")).toEqual([
      "g NO Mailbox is read-only",
    ]);
    expect(await client.run("h", "CLOSE")).toEqual(["h OK CLOSE completed"]);
    expect(await messages()).toBe('* STATUS "W5" (MESSAGES 2)');
    await client.run("i", "SELECT W5");
    expect(await client.run("j", "CLOSE")).toEqual(["j OK CLOSE completed"]);
    expect(await messages()).toBe('* STATUS "W5" (MESSAGES 1)');
    await client.close();
  });

  test("EXPUNGE and UID EXPUNGE are sync points: another session's expunges come before the OK", async () => {
    const { client: one } = await memorySession();
    const { client: two } = await memorySession();
    await filled(one, "W5b", 4);
    await one.run("a", "SELECT W5b");
    await two.run("a", "SELECT W5b");
    await one.run("b", "STORE 1,3 +FLAGS.SILENT (\\Deleted)");
    expect(await one.run("c", "EXPUNGE")).toEqual([
      "* 3 EXPUNGE",
      "* 1 EXPUNGE",
      "c OK EXPUNGE completed",
    ]);
    // Session two expunges nothing of its own, and hears session one's removals and flag changes.
    expect(await two.run("d", "EXPUNGE")).toEqual([
      "* 3 EXPUNGE",
      "* 1 EXPUNGE",
      "d OK EXPUNGE completed",
    ]);
    await one.run("e", "STORE 1 +FLAGS.SILENT (\\Deleted)");
    await one.run("f", "UID EXPUNGE 2");
    expect(await two.run("g", "UID EXPUNGE 4")).toEqual([
      "* 1 EXPUNGE",
      "g OK EXPUNGE completed",
    ]);
    expect(await two.run("h", "NOOP")).toEqual(["h OK NOOP completed"]);
    await one.close();
    await two.close();
  });

  test("a STORE and EXPUNGE no other session came between leave the EXPUNGE's delta nothing to read", async () => {
    const stub = accountStub();
    const calls: { op: ImapOp; answer: Record<string, unknown> }[] = [];
    const { client: one } = await memorySession({
      account: () => ({
        imap: async (ctx, op) => {
          const answer = await stub.imap(ctx, op);
          calls.push({ answer: answer as Record<string, unknown>, op });
          return answer;
        },
      }),
    });
    const { client: two } = await memorySession();
    await filled(one, "W5c", 3);
    await one.run("a", "SELECT W5c");
    await two.run("a", "SELECT W5c");
    const deltaAfter = (write: ImapOp["op"]) => {
      const at = calls.findLastIndex((c) => c.op.op === write);
      const delta = calls[at + 1]?.op as { op: string; since: number };
      expect(delta.op).toBe("delta");
      return {
        since: delta.since,
        written: calls[at]?.answer.highestModseq,
      };
    };
    await one.run("b", "STORE 1 +FLAGS.SILENT (\\Deleted)");
    await one.run("c", "EXPUNGE");
    const quiet = deltaAfter("expunge");
    expect(quiet.since).toBe(quiet.written);
    // Another session's change between them: the delta reads from what the session knew, and reports it.
    await one.run("d", "STORE 1 +FLAGS.SILENT (\\Deleted)");
    await two.run("e", "UID STORE 3 +FLAGS.SILENT (\\Flagged)");
    expect(await one.run("f", "EXPUNGE")).toEqual([
      "* 1 EXPUNGE",
      "* 1 FETCH (UID 3 FLAGS (\\Flagged))",
      "f OK EXPUNGE completed",
    ]);
    const full = deltaAfter("expunge");
    expect(full.since).toBeLessThan(full.written as number);
    await one.close();
    await two.close();
  });

  test("COPY and MOVE with COPYUID; under QRESYNC a MOVE and UID EXPUNGE say VANISHED, once", async () => {
    const { client } = await memorySession();
    await filled(client, "W6", 3);
    await client.run("a", "CREATE W6b");
    const status = await client.run("b", "STATUS W6b (UIDVALIDITY)");
    const uidValidity = /UIDVALIDITY (?<v>\d+)/u.exec(status[0] ?? "")?.groups
      ?.v;
    await client.run("c", "SELECT W6");
    expect(await client.run("d", "COPY 1 W6b")).toEqual([
      `d OK [COPYUID ${uidValidity} 1 1] COPY completed`,
    ]);
    expect(await client.run("e", "MOVE 3 W6b")).toEqual([
      `* OK [COPYUID ${uidValidity} 3 2] Moved`,
      "* 3 EXPUNGE",
      "e OK MOVE completed",
    ]);
    expect(tagged(await client.run("f", "COPY 1 Nowhere"))).toBe(
      "f NO [TRYCREATE] No such mailbox"
    );
    // The COPY moved message 1's MODSEQ (a Membership is the Email's); MOVE's 3 is not reported again.
    expect(await client.run("g", "NOOP")).toEqual([
      "* 1 FETCH (UID 1 FLAGS ())",
      "g OK NOOP completed",
    ]);
    await client.close();

    const { client: qresync } = await memorySession();
    await qresync.run("h", "ENABLE QRESYNC");
    await qresync.run("i", "SELECT W6");
    expect(await qresync.run("j", "UID MOVE 2 W6b")).toEqual([
      `* OK [COPYUID ${uidValidity} 2 3] Moved`,
      "* VANISHED 2",
      "j OK MOVE completed",
    ]);
    expect(
      await qresync.run("k", "UID STORE 1 +FLAGS.SILENT (\\Deleted)")
    ).toEqual([
      expect.stringMatching(/^\* 1 FETCH \(UID 1 MODSEQ \(\d+\)\)$/u),
      "k OK STORE completed",
    ]);
    expect(await qresync.run("l", "UID EXPUNGE 1")).toEqual([
      "* VANISHED 1",
      "l OK EXPUNGE completed",
    ]);
    expect(await qresync.run("m", "NOOP")).toEqual(["m OK NOOP completed"]);
    expect(await qresync.run("n", "STATUS W6b (MESSAGES)")).toEqual([
      '* STATUS "W6b" (MESSAGES 3)',
      "n OK STATUS completed",
    ]);
    await qresync.close();
  });

  test("COPY from a Mailbox gone under the session is NONEXISTENT, to a missing one TRYCREATE", async () => {
    const { client } = await memorySession();
    await filled(client, "W10", 1);
    await client.run("a", "SELECT W10");
    expect(tagged(await client.run("b", "COPY 1 Nowhere"))).toBe(
      "b NO [TRYCREATE] No such mailbox"
    );
    const { client: other } = await memorySession();
    await other.run("c", "DELETE W10");
    await other.close();
    expect(tagged(await client.run("d", "COPY 1 INBOX"))).toBe(
      "d NO [NONEXISTENT] No such mailbox"
    );
    await client.close();
  });

  test("COPY into Trash leaves the source, whose EXPUNGE comes at the next NOOP", async () => {
    const { client } = await memorySession();
    await filled(client, "W13", 2);
    const list = await client.run("a", 'LIST (SPECIAL-USE) "" "*"');
    const trash = /\\Trash\) "\/" "(?<name>[^"]+)"/u.exec(list.join("\n"))
      ?.groups?.name;
    await client.run("b", "SELECT W13");
    expect(tagged(await client.run("c", `COPY 2 "${trash}"`))).toMatch(
      /^c OK \[COPYUID \d+ 2 \d+\] COPY completed$/u
    );
    expect(await client.run("d", "NOOP")).toEqual([
      "* 2 EXPUNGE",
      "d OK NOOP completed",
    ]);
    await client.close();
  });

  test("an APPEND's non-synchronizing literal over APPENDLIMIT ends the session with BYE [TOOBIG]", async () => {
    const { client, done } = await memorySession();
    client.write("a APPEND INBOX {2000+}\r\n");
    expect(await client.line()).toBe("* BYE [TOOBIG] Message too large");
    await done;
  });

  test("a non-PEEK body FETCH sets \\Seen and answers its FLAGS; PEEK and EXAMINE do not", async () => {
    const { client } = await memorySession();
    await filled(client, "W7", 2);
    await client.run("a", "EXAMINE W7");
    const examined = await client.run("b", "FETCH 1 BODY[TEXT]");
    expect(examined[0]).toMatch(/^\* 1 FETCH \(BODY\[TEXT\] \{\d+\}/u);
    expect(examined[0]).not.toContain("FLAGS");
    await client.run("c", "SELECT W7");
    expect(await client.run("d", "FETCH 1 FLAGS")).toEqual([
      "* 1 FETCH (FLAGS ())",
      "d OK FETCH completed",
    ]);
    const peeked = await client.run("e", "FETCH 1 BODY.PEEK[TEXT]");
    expect(peeked[0]).not.toContain("FLAGS");
    const read = await client.run("f", "FETCH 1 BODY[TEXT]");
    expect(read[0]).toMatch(/ FLAGS \(\\Seen\)\)$/u);
    const text = await client.run("g", "FETCH 2 (FLAGS RFC822.TEXT)");
    expect(text[0]).toMatch(/^\* 2 FETCH \(FLAGS \(\\Seen\) RFC822\.TEXT /u);
    await client.close();
  });

  test("a reader writes only their own \\Seen: every other write is NO [NOPERM], CLOSE expunges nothing", async () => {
    const { client: owner } = await memorySession();
    await filled(owner, "W8", 2);
    await owner.run("a", "SELECT W8");
    await owner.run("b", "STORE 2 +FLAGS.SILENT (\\Deleted)");
    const reader = { ...caller(), roles: { [accountId]: "reader" as const } };
    const { client } = await memorySession({
      verify: () => Promise.resolve(reader),
    });
    const selected = await client.run("c", "SELECT W8");
    expect(selected).toContain(
      "* OK [PERMANENTFLAGS (\\Seen)] Flags permitted"
    );
    expect(tagged(selected)).toBe("c OK [READ-WRITE] SELECT completed");
    expect(tagged(await client.run("d", "STORE 1 +FLAGS (\\Flagged)"))).toBe(
      noPerm("d")
    );
    expect(await client.run("e", "STORE 1 +FLAGS (\\Seen)")).toEqual([
      "* 1 FETCH (FLAGS (\\Seen))",
      "e OK STORE completed",
    ]);
    expect(tagged(await client.run("f", "EXPUNGE"))).toBe(noPerm("f"));
    expect(tagged(await client.run("g", "UID MOVE 1 INBOX"))).toBe(noPerm("g"));
    expect(tagged(await client.run("h", "COPY 1 INBOX"))).toBe(noPerm("h"));
    expect(await appendTo(client, "i", "W8", draft("no"))).toEqual([
      noPerm("i"),
    ]);
    expect(tagged(await client.run("j", "CREATE W8/r"))).toBe(noPerm("j"));
    expect(tagged(await client.run("k", "RENAME W8 W8r"))).toBe(noPerm("k"));
    expect(tagged(await client.run("l", "DELETE W8"))).toBe(noPerm("l"));
    expect(await client.run("m", "CLOSE")).toEqual(["m OK CLOSE completed"]);
    expect(await owner.run("n", "STATUS W8 (MESSAGES)")).toEqual([
      '* STATUS "W8" (MESSAGES 2)',
      "n OK STATUS completed",
    ]);
    await client.close();
    await owner.close();
  });

  test("a write that fails without an answer ends the session with BYE; a failed \\Seen does not", async () => {
    const stub = accountStub();
    const failing = new Set<string>();
    const { client, done } = await memorySession({
      account: () => ({
        imap: (ctx: InternalContext, op: ImapOp) =>
          failing.has(op.op)
            ? Promise.reject(new Error("lost"))
            : stub.imap(ctx, op),
      }),
    });
    await client.run("a", "SELECT INBOX");
    failing.add("seen");
    const read = await client.run("b", "FETCH 1 BODY[TEXT]");
    expect(tagged(read)).toBe("b OK FETCH completed");
    failing.add("store");
    expect(await client.run("c", "STORE 1 +FLAGS (\\Flagged)")).toEqual([
      "* BYE [UNAVAILABLE] Write outcome unknown",
    ]);
    await done;
  });

  test("a write the Account refused outright, disabled, is NO [UNAVAILABLE] and the session goes on", async () => {
    const { client } = await memorySession();
    await filled(client, "W12", 1);
    await client.run("a", "SELECT W12");
    await settingsSql(
      "UPDATE meta SET value = json_set(value, '$.disabled', json('true')) WHERE key = 'settings_json'"
    );
    try {
      expect(await client.run("b", "STORE 1 +FLAGS (\\Flagged)")).toEqual([
        "b NO [UNAVAILABLE] Try again",
      ]);
    } finally {
      await settingsSql(
        "UPDATE meta SET value = json_set(value, '$.disabled', json('false')) WHERE key = 'settings_json'"
      );
    }
    expect(tagged(await client.run("c", "STORE 1 +FLAGS (\\Flagged)"))).toBe(
      "c OK STORE completed"
    );
    await client.close();
  });
});

/**
 * A session on an Account of its own whose Inbox `count` messages, one per Thread, are written
 * into directly (none: the Account as it is); `ops` counts each op it sends and `fail` names ops to fail, from the nth call on.
 */
const seededSession = async (name: string, count: number) => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as unknown as AccountRpc;
  const ops: string[] = [];
  const fail = new Map<string, number>();
  const who: VerifiedCaller = {
    ...caller(),
    accounts: { [name]: { isPersonal: true, isShared: false, name } },
    roles: { [name]: "admin" },
  };
  const opened = await memorySession({
    account: () => ({
      imap: (ctx: InternalContext, op: ImapOp) => {
        ops.push(op.op);
        const nth = ops.filter((o) => o === op.op).length;
        return nth >= (fail.get(op.op) ?? Number.POSITIVE_INFINITY)
          ? Promise.reject(new Error("lost"))
          : stub.imap(ctx, op);
      },
    }),
    verify: () => Promise.resolve(who),
  });
  if (count > 0) {
    // Placed as the Directory would, with the seeded Account's settings.
    const placed = await runInDurableObject(
      accountStub() as never,
      (_object, state) =>
        new AccountStore(
          durableObjectDb((state as DurableObjectState).storage)
        ).settings()
    );
    await stub.applySettings(
      internalContext(bindings.INTERNAL_MARKER, "place"),
      placed
    );
    await runInDurableObject(stub as never, (_object, state) => {
      const db = durableObjectDb((state as DurableObjectState).storage);
      seedUpdates(db, count, 1);
      db.run(
        "UPDATE meta SET value = ? WHERE key IN ('next_email_id', 'next_thread_id')",
        count + 1
      );
    });
  }
  return { ...opened, fail, ops };
};

/** A message for SORT and THREAD: its Subject, From, Date at 12:mm and ids. */
const sortable = (
  subject: string,
  from: string,
  minute: number,
  id: string,
  parent = ""
) =>
  [
    `From: ${from}`,
    "To: Operator <operator@example.test>",
    `Subject: ${subject}`,
    `Date: Wed, 14 Oct 2026 12:${String(minute).padStart(2, "0")}:00 +0000`,
    `Message-ID: <${id}@x>`,
    ...(parent === "" ? [] : [parent]),
    "",
    "Text.",
    "",
  ].join("\r\n");

describe("SORT and THREAD", () => {
  test("SORT, UID SORT, ESORT and THREAD over the session's map, expunges pending", async () => {
    const { client: one } = await memorySession();
    const { client: two } = await memorySession();
    expect(tagged(await one.run("mk", "CREATE ST"))).toBe(
      "mk OK CREATE completed"
    );
    // INTERNALDATEs 12:10, 12:20, 12:05 and 12:30.
    for (const [n, arrival, raw] of [
      [1, 10, sortable("beta", "Zed <a@x>", 3, "m1")],
      [2, 20, sortable("Re: alpha", "b@x", 1, "m2", "References: <m3@x>")],
      [3, 5, sortable("alpha", "Amy <c@x>", 2, "m3")],
      [4, 30, sortable("Re: beta", "d@x", 0, "m4", "In-Reply-To: <m1@x>")],
    ] as const) {
      const date = `"14-Oct-2026 12:${String(arrival).padStart(2, "0")}:00 +0000"`;
      expect(tagged(await appendTo(one, `ap${n}`, `ST ${date}`, raw))).toMatch(
        /^ap\d OK /u
      );
    }
    await one.run("a", "SELECT ST");
    expect(await one.run("b", "SORT (SUBJECT) UTF-8 ALL")).toEqual([
      "* SORT 2 3 1 4",
      "b OK SORT completed",
    ]);
    expect(await one.run("c", "SORT (SUBJECT DATE) US-ASCII ALL")).toEqual([
      "* SORT 2 3 4 1",
      "c OK SORT completed",
    ]);
    expect(await one.run("d", "UID SORT (REVERSE ARRIVAL) UTF-8 ALL")).toEqual([
      "* SORT 4 2 1 3",
      "d OK SORT completed",
    ]);
    expect(await one.run("e", "SORT (DISPLAYFROM) UTF-8 ALL")).toEqual([
      "* SORT 3 2 4 1",
      "e OK SORT completed",
    ]);
    expect(await one.run("f", "SORT (FROM) UTF-8 NOT 2")).toEqual([
      "* SORT 1 3 4",
      "f OK SORT completed",
    ]);
    expect(
      await one.run("g", "SORT RETURN (MIN MAX COUNT) (DATE) UTF-8 ALL")
    ).toEqual([
      '* ESEARCH (TAG "g") MIN 4 MAX 1 COUNT 4',
      "g OK SORT completed",
    ]);
    expect(await one.run("h", "UID SORT RETURN () (DATE) UTF-8 ALL")).toEqual([
      '* ESEARCH (TAG "h") UID ALL 4,2:3,1',
      "h OK SORT completed",
    ]);
    expect(
      await one.run("i", "SORT RETURN (COUNT) (DATE) UTF-8 FLAGGED")
    ).toEqual(['* ESEARCH (TAG "i") COUNT 0', "i OK SORT completed"]);
    expect(await one.run("j", "SORT (DATE) KOI8-R ALL")).toEqual([
      "j NO [BADCHARSET (US-ASCII UTF-8)] Unsupported charset",
    ]);
    expect(await one.run("k", "THREAD REFERENCES UTF-8 ALL")).toEqual([
      "* THREAD (3 2)(1 4)",
      "k OK THREAD completed",
    ]);
    expect(await one.run("l", "THREAD ORDEREDSUBJECT UTF-8 ALL")).toEqual([
      "* THREAD (4 1)(2 3)",
      "l OK THREAD completed",
    ]);
    expect(await one.run("m", "THREAD XYZZY UTF-8 ALL")).toEqual([
      expect.stringMatching(/^m BAD /u),
    ]);
    expect(await one.run("n", "THREAD REFERENCES BIG5 ALL")).toEqual([
      "n NO [BADCHARSET (US-ASCII UTF-8)] Unsupported charset",
    ]);
    // Another session expunges UID 2 and appends UID 5: session one's map holds UID 2 and not 5 until
    // its next sync point, so neither is answered.
    await two.run("a", "SELECT ST");
    await two.run("b", "STORE 2 +FLAGS.SILENT (\\Deleted)");
    await two.run("c", "EXPUNGE");
    const fifth = sortable("alpha", "e@x", 59, "m5", "References: <m3@x>");
    expect(tagged(await appendTo(two, "d", "ST", fifth))).toMatch(/^d OK /u);
    expect(await one.run("o", "SORT (SUBJECT) UTF-8 ALL")).toEqual([
      "* SORT 3 1 4",
      "o OK SORT completed",
    ]);
    expect(await one.run("p", "THREAD REFERENCES UTF-8 ALL")).toEqual([
      "* THREAD (3)(1 4)",
      "p OK THREAD completed",
    ]);
    expect(await one.run("q", "NOOP")).toEqual([
      "* 2 EXPUNGE",
      "* 4 EXISTS",
      "q OK NOOP completed",
    ]);
    expect(await one.run("r", "SORT (SUBJECT) UTF-8 ALL")).toEqual([
      "* SORT 2 4 1 3",
      "r OK SORT completed",
    ]);
    expect(await one.run("s", "UID SORT (SUBJECT) UTF-8 ALL")).toEqual([
      "* SORT 3 5 1 4",
      "s OK SORT completed",
    ]);
    expect(await one.run("t", "THREAD REFERENCES UTF-8 ALL")).toEqual([
      "* THREAD (2 4)(1 3)",
      "t OK THREAD completed",
    ]);
    expect(await one.run("u", "UID THREAD REFERENCES UTF-8 ALL")).toEqual([
      "* THREAD (3 5)(1 4)",
      "u OK THREAD completed",
    ]);
    // The MODSEQ key enables CONDSTORE first (RFC 7162 §3.1).
    const modseq = await one.run("v", "SORT (DATE) UTF-8 MODSEQ 1");
    expect(modseq[0]).toMatch(/^\* OK \[HIGHESTMODSEQ \d+\]/u);
    expect(modseq[1]).toMatch(/^\* SORT 3 2 1 4 \(MODSEQ \d+\)$/u);
    await one.close();
    await two.close();
  });
});

describe("writes over 2,000 UIDs", () => {
  test("STORE, UID EXPUNGE and UID MOVE go to the Account a page of 2,000 at a time", async () => {
    const { client, ops } = await seededSession("imap-pages", 4600);
    await client.run("a", "SELECT INBOX");
    const count = (op: string) => ops.filter((o) => o === op).length;
    expect(
      await client.run("b", "UID STORE 1:2100 +FLAGS.SILENT (\\Deleted)")
    ).toEqual(["b OK STORE completed"]);
    expect(count("store")).toBe(2);
    const expunged = await client.run("c", "EXPUNGE");
    expect(expunged).toHaveLength(2101);
    // A call at a time, each from its highest MSN down: a page of 2,000 destroys its Emails in
    // calls of 500, the destroy budget's count.
    expect(expunged.slice(0, 2)).toEqual(["* 500 EXPUNGE", "* 499 EXPUNGE"]);
    expect(expunged.at(-2)).toBe("* 1 EXPUNGE");
    expect(count("expunge")).toBe(5);
    const moved = await client.run("d", "UID MOVE 2101:4600 Archive");
    expect(moved.filter((l) => l.startsWith("* OK [COPYUID "))).toEqual([
      expect.stringMatching(/^\* OK \[COPYUID \d+ 2101:4100 1:2000\] Moved$/u),
      expect.stringMatching(
        /^\* OK \[COPYUID \d+ 4101:4600 2001:2500\] Moved$/u
      ),
    ]);
    expect(moved.filter((l) => /^\* \d+ EXPUNGE$/u.test(l))).toHaveLength(2500);
    expect(tagged(moved)).toBe("d OK MOVE completed");
    expect(count("copyMove")).toBe(2);
    expect(await client.run("e", "STATUS Archive (MESSAGES)")).toEqual([
      '* STATUS "Archive" (MESSAGES 2500)',
      "e OK STATUS completed",
    ]);
    await client.close();
  });

  test("a non-PEEK FETCH sets \\Seen a page at a time, only on the pages it reads", async () => {
    const { client, fail } = await seededSession("imap-seen-pages", 2500);
    await client.run("a", "SELECT INBOX");
    // The first page's read fails: the second page is never read, so never marked.
    fail.set("fetchMeta", 1);
    expect(tagged(await client.run("b", "FETCH 1:2500 BODY[]"))).toBe(
      "b NO [UNAVAILABLE] Try again"
    );
    fail.clear();
    const [seen] = await client.run("c", "UID SEARCH RETURN (COUNT) SEEN");
    expect(seen).toBe('* ESEARCH (TAG "c") UID COUNT 2000');
    await client.close();
  });

  test("a STORE whose second page fails ends with BYE, its first page stored", async () => {
    const { client, done, fail } = await seededSession("imap-page-fail", 2500);
    await client.run("a", "SELECT INBOX");
    fail.set("store", 2);
    expect(
      tagged(await client.run("b", "STORE 1:2500 +FLAGS.SILENT (\\Flagged)"))
    ).toBe("* BYE [UNAVAILABLE] Write outcome unknown");
    await done;
    const { client: again } = await seededSession("imap-page-fail", 0);
    await again.run("c", "SELECT INBOX");
    const [found] = await again.run("d", "UID SEARCH FLAGGED");
    expect(found).toBe(
      `* SEARCH ${Array.from({ length: 2000 }, (_, i) => i + 1).join(" ")}`
    );
    await again.close();
  });
});

/** A preamble line, without its line break. */
const preambleLine = (secret: string, remoteAddress: unknown) =>
  preamble(secret, {
    certExpiresAt: null,
    remoteAddress: remoteAddress as string,
    secure: true,
    source: "binding",
  }).trimEnd();

/** A bridge's preamble line with the secret `s3cret` and `fields`, as an older relay may send it. */
const bridgeLine = (fields: Record<string, unknown>) =>
  `CUBBY-IMAP s3cret ${JSON.stringify({ remoteAddress: null, secure: true, source: "bridge", ...fields })}`;

describe("the preamble", () => {
  test("only its secret passes, and an address that is not an IP is no address", async () => {
    expect(
      await parsePreamble(preambleLine("s3cret", "203.0.113.9"), "s3cret")
    ).toEqual({
      certExpiresAt: null,
      remoteAddress: "203.0.113.9",
      secure: true,
      source: "binding",
    });
    expect(
      await parsePreamble(preambleLine("other", null), "s3cret")
    ).toBeNull();
    expect(await parsePreamble(preambleLine("", null), "")).toBeNull();
    for (const [given, kept] of [
      ["2001:DB8::1", "2001:db8::1"],
      ["user", null],
      ["", null],
      ["999.1.1.1", null],
      ["1.2.3.4:5", null],
    ] as const) {
      const parsed = await parsePreamble(
        preambleLine("s3cret", given),
        "s3cret"
      );
      expect(parsed?.remoteAddress).toBe(kept);
    }
  });

  test("carries the relay certificate's expiry when given, and a line without one is valid", async () => {
    const forwarded = {
      certExpiresAt: 1_796_070_308_000,
      remoteAddress: "203.0.113.9",
      secure: true,
      source: "bridge",
    } as const;
    expect(
      await parsePreamble(preamble("s3cret", forwarded).trimEnd(), "s3cret")
    ).toEqual(forwarded);
    const without = await parsePreamble(bridgeLine({}), "s3cret");
    expect(without?.certExpiresAt).toBeNull();
    const garbled = await parsePreamble(
      bridgeLine({ certExpiresAt: "soon" }),
      "s3cret"
    );
    expect(garbled?.certExpiresAt).toBeNull();
  });
});

/**
 * A memory session watching the real Push hub of its caller, `user`, who has no JMAP push: the
 * hub's messages to it are kept in `heard`, its deltas counted.
 */
const watchedSession = async (overrides: Partial<SessionDeps> = {}) => {
  const heard: WatchChange[] = [];
  const deltas = { count: 0 };
  const stub = accountStub();
  let opened: (() => void) | undefined;
  // oxlint-disable-next-line promise/avoid-new -- settled once the watch is open
  const watching = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const session = await memorySession({
    account: () => ({
      imap: (ctx, op) => {
        deltas.count += op.op === "delta" ? 1 : 0;
        return stub.imap(ctx, op);
      },
    }),
    watch: async (who) => {
      const socket = await openHubWatch(
        bindings,
        internalContext(bindings.INTERNAL_MARKER, "watch"),
        who
      );
      socket?.addEventListener("message", (event) => {
        heard.push(JSON.parse(String(event.data)) as WatchChange);
      });
      opened?.();
      return socket;
    },
    ...overrides,
  });
  await watching;
  return { ...session, deltas, heard };
};

/** The ids of the Account's newest Emails, newest first. */
const newest = async (limit: number, filter: object = {}) => {
  const [[, { ids }]] = (await jmap([
    [
      "Email/query",
      {
        accountId,
        filter,
        limit,
        sort: [{ isAscending: false, property: "receivedAt" }],
      },
      "q",
    ],
  ])) as [[string, { ids: string[] }]];
  return ids;
};

/** The id of the Mailbox with `role`. */
const roleId = async (role: string): Promise<string> => {
  const [[, { ids }]] = (await jmap([
    ["Mailbox/query", { accountId, filter: { role } }, "m"],
  ])) as [[string, { ids: string[] }]];
  return ids[0] ?? "";
};

const existsIn = (lines: string[]): number =>
  Number(/^\* (?<n>\d+) EXISTS$/mu.exec(lines.join("\n"))?.groups?.n);

/** A WebSocket pair standing in for the hub: the session gets `watcher`, the test holds `hub`. */
const fakeHub = () => {
  const { 0: watcher, 1: hub } = new WebSocketPair();
  watcher.accept();
  hub.accept();
  return { hub, watcher };
};

/** Settles once the hub's end of a stand-in watch is closed. */
const hubClosed = (hub: WebSocket): Promise<unknown> =>
  // oxlint-disable-next-line promise/avoid-new -- settled by the close
  new Promise((resolve) => {
    hub.addEventListener("close", resolve, { once: true });
  });

describe("IDLE (RFC 2177) through the Push hub", () => {
  test("for a User without JMAP push: a delivery, another client's flag change and expunge, then DONE", async () => {
    const { client, deltas } = await watchedSession();
    const exists = existsIn(await client.run("a", "SELECT INBOX"));
    client.write("b IDLE\r\n");
    expect(await client.line()).toBe("+ idling");
    await receive(40);
    expect(await client.line()).toBe(`* ${exists + 1} EXISTS`);
    const [id] = await newest(1);
    await jmap([
      [
        "Email/set",
        {
          accountId,
          update: { [id as string]: { "keywords/$flagged": true } },
        },
        "f",
      ],
    ]);
    expect(await client.line()).toMatch(
      new RegExp(
        `^\\* ${exists + 1} FETCH \\(UID \\d+ FLAGS \\(\\\\Flagged\\)\\)$`,
        "u"
      )
    );
    await jmap([["Email/set", { accountId, destroy: [id] }, "d"]]);
    expect(await client.line()).toBe(`* ${exists + 1} EXPUNGE`);
    client.write("DONE\r\n");
    expect(await client.until("b ")).toEqual(["b OK IDLE completed"]);
    expect(deltas.count).toBe(3);
    await client.close();
  });

  test("under QRESYNC an expunge is VANISHED, and a change to another Mailbox runs no delta", async () => {
    const { client, deltas, heard } = await watchedSession();
    await client.run("a", "ENABLE QRESYNC");
    const list = await client.run("b", 'LIST "" "*"');
    const drafts = /\\Drafts\) "\/" "(?<name>[^"]+)"/u.exec(list.join("\n"))
      ?.groups?.name;
    expect(
      tagged(await appendTo(client, "c", `"${drafts}"`, draft("idle other")))
    ).toMatch(/^c OK /u);
    await receive(41);
    // The hub's word of the delivery comes before SELECT, so IDLE starts with nothing to report.
    const inboxId = await roleId("inbox");
    await vi.waitFor(() =>
      expect(heard.some((h) => h.mailboxIds?.includes(inboxId))).toBe(true)
    );
    const selected = await client.run("d", "SELECT INBOX");
    const uid = codeValue(selected, "UIDNEXT") - 1;
    client.write("e IDLE\r\n");
    expect(await client.line()).toBe("+ idling");
    const draftsId = await roleId("drafts");
    const [other] = await newest(1, { inMailbox: draftsId });
    await jmap([
      [
        "Email/set",
        {
          accountId,
          update: { [other as string]: { "keywords/$flagged": true } },
        },
        "f",
      ],
    ]);
    await vi.waitFor(() =>
      expect(heard.some((h) => h.mailboxIds?.includes(draftsId))).toBe(true)
    );
    expect(deltas.count).toBe(0);
    const [inbox] = await newest(1);
    await jmap([["Email/set", { accountId, destroy: [inbox] }, "d"]]);
    expect(await client.line()).toBe(`* VANISHED ${uid}`);
    expect(deltas.count).toBe(1);
    client.write("DONE\r\n");
    expect(await client.until("e ")).toEqual(["e OK IDLE completed"]);
    await client.close();
  });

  test("over connect(), CAPABILITY lists IDLE and IDLE ends on DONE", async () => {
    await settings({ "imap.enabled": true });
    const client = await login();
    const [capability] = await client.run("a", "CAPABILITY");
    expect(capability).toMatch(/ IDLE(?: |$)/u);
    await client.run("b", "SELECT INBOX");
    client.write("c IDLE\r\n");
    expect(await client.line()).toBe("+ idling");
    client.write("DONE\r\n");
    expect(await client.until("c ")).toEqual(["c OK IDLE completed"]);
    await client.close();
  });

  test("keepalives go out, and 30 minutes without a client byte end the session", async () => {
    const { client, done } = await memorySession({
      idle: { keepalive: 30, poll: 60_000, revalidate: 60_000, timeout: 200 },
    });
    client.write("a IDLE\r\n");
    expect(await client.line()).toBe("+ idling");
    expect(await client.line()).toBe("* OK Still here");
    client.write("DONE\r\n");
    expect(tagged(await client.until("a "))).toBe("a OK IDLE completed");
    client.write("b IDLE\r\n");
    const lines = await client.until("* BYE");
    expect(lines[0]).toBe("+ idling");
    expect(lines.slice(1, -1).every((l) => l === "* OK Still here")).toBe(true);
    expect(lines.at(-1)).toBe("* BYE IDLE timeout");
    await done;
  });

  test("a credential revoked, or imap.enabled turned off, during IDLE ends it within the minute", async () => {
    let valid = true;
    let enabled = true;
    const idle = {
      keepalive: 60_000,
      poll: 60_000,
      revalidate: 20,
      timeout: 60_000,
    };
    const revoked = await memorySession({
      idle,
      verify: () => Promise.resolve(valid ? caller() : null),
    });
    revoked.client.write("a IDLE\r\n");
    expect(await revoked.client.line()).toBe("+ idling");
    valid = false;
    expect(await revoked.client.line()).toBe("* BYE Credential revoked");
    await revoked.done;
    const off = await memorySession({
      enabled: () => Promise.resolve(enabled),
      idle,
    });
    off.client.write("b IDLE\r\n");
    expect(await off.client.line()).toBe("+ idling");
    enabled = false;
    expect(await off.client.line()).toBe(
      "* BYE [UNAVAILABLE] IMAP is not enabled"
    );
    await off.done;
  });

  test("a watcher the hub closed past its cap ends the session with BYE [LIMIT], in IDLE or not", async () => {
    const idling = fakeHub();
    const first = await memorySession({
      watch: () => Promise.resolve(idling.watcher),
    });
    first.client.write("a IDLE\r\n");
    expect(await first.client.line()).toBe("+ idling");
    idling.hub.close(1008, "Connection limit");
    expect(await first.client.line()).toBe(
      "* BYE [LIMIT] Too many connections"
    );
    await first.done;
    const waiting = fakeHub();
    const second = await memorySession({
      watch: () => Promise.resolve(waiting.watcher),
    });
    waiting.hub.close(1008, "Connection limit");
    expect(await second.client.line()).toBe(
      "* BYE [LIMIT] Too many connections"
    );
    await second.done;
  });

  test("a delivery after SELECT and before the watch first opens is reported in IDLE", async () => {
    const { hub, watcher } = fakeHub();
    let release: (() => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- the test opens the watch by hand
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = await memorySession({
      watch: async () => {
        await held;
        return watcher;
      },
    });
    const exists = existsIn(await client.run("a", "SELECT INBOX"));
    await receive(43);
    release?.();
    await scheduler.wait(10);
    client.write("b IDLE\r\n");
    expect(await client.line()).toBe("+ idling");
    expect(await client.line()).toBe(`* ${exists + 1} EXISTS`);
    client.write("DONE\r\n");
    expect(await client.until("b ")).toEqual(["b OK IDLE completed"]);
    await client.close();
    hub.close(1000, "done");
  });

  test("a change reported during IDLE's own delta gets a delta of its own at once", async () => {
    const { hub, watcher } = fakeHub();
    const stub = accountStub();
    const gate: { held: boolean; open: () => void } = {
      held: false,
      open: () => null,
    };
    let entered: (() => void) | undefined;
    const { client } = await memorySession({
      account: () => ({
        imap: async (ctx, op) => {
          const answer = await stub.imap(ctx, op);
          if (op.op === "delta" && gate.held) {
            entered?.();
            // oxlint-disable-next-line promise/avoid-new -- released by the test
            await new Promise<void>((resolve) => {
              gate.open = resolve;
            });
          }
          return answer;
        },
      }),
      watch: () => Promise.resolve(watcher),
    });
    const exists = existsIn(await client.run("a", "SELECT INBOX"));
    client.write("b IDLE\r\n");
    expect(await client.line()).toBe("+ idling");
    const wake = () =>
      hub.send(JSON.stringify({ accountId, changed: { Email: "x" } }));
    gate.held = true;
    // oxlint-disable-next-line promise/avoid-new -- settled once the delta has read
    const read = new Promise<void>((resolve) => {
      entered = resolve;
    });
    await receive(44);
    wake();
    await read;
    gate.held = false;
    await receive(45);
    // oxlint-disable-next-line promise/avoid-new -- settled once the session has heard it
    const heard = new Promise((resolve) => {
      watcher.addEventListener("message", resolve, { once: true });
    });
    wake();
    await heard;
    gate.open();
    expect(await client.line()).toBe(`* ${exists + 1} EXISTS`);
    expect(await client.line()).toBe(`* ${exists + 2} EXISTS`);
    client.write("DONE\r\n");
    expect(await client.until("b ")).toEqual(["b OK IDLE completed"]);
    await client.close();
    hub.close(1000, "done");
  });

  test("a watch erroring without a close is closed, not left open beside its successor", async () => {
    const first = fakeHub();
    const second = fakeHub();
    const sockets = [first.watcher, second.watcher];
    const { client } = await memorySession({
      watch: () => Promise.resolve(sockets.shift() ?? null),
    });
    // oxlint-disable-next-line promise/avoid-new -- settled by the hub end's close
    const closed = new Promise<CloseEvent>((resolve) => {
      first.hub.addEventListener("close", resolve, { once: true });
    });
    first.watcher.dispatchEvent(new Event("error"));
    const event = await closed;
    expect(event.type).toBe("close");
    await client.close();
    second.hub.close(1000, "done");
  });

  test("a renewal the watch's opening hits ends the session", async () => {
    const { client, transport } = memoryTransport();
    const { watcher } = fakeHub();
    const session = new ImapSession(transport, {
      ...directoryDeps,
      account: () => accountStub(),
      appendLimit: 1000,
      bucket: bindings.MAIL,
      enabled: () => Promise.resolve(true),
      limitedDelayMs: 0,
      limits: { auth: { limit: () => Promise.resolve({ success: true }) } },
      log: () => null,
      mapBudget: 1024,
      marker: bindings.INTERNAL_MARKER,
      metric: () => null,
      sessionId: "renewal",
      // The login's check takes the first, the watch's opening the second, past 98% of 2.
      subrequests: 2,
      verify: () => Promise.resolve(caller()),
      watch: () => Promise.resolve(watcher),
    });
    const done = session.run();
    await client.line();
    expect(tagged(await client.run("a", "LOGIN u p"))).toMatch(/^a OK /u);
    expect(await client.line()).toBe("* BYE [UNAVAILABLE] Session renewal");
    await done;
  });

  test("a dropped watch resyncs, opens again, and resyncs once open", async () => {
    const first = fakeHub();
    const second = fakeHub();
    const stub = accountStub();
    const deltas = { count: 0 };
    let release: (() => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- the test opens the second watch by hand
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let opens = 0;
    const { client } = await memorySession({
      account: () => ({
        imap: (ctx, op) => {
          deltas.count += op.op === "delta" ? 1 : 0;
          return stub.imap(ctx, op);
        },
      }),
      watch: async () => {
        opens += 1;
        if (opens === 1) {
          return first.watcher;
        }
        await held;
        return second.watcher;
      },
    });
    const exists = existsIn(await client.run("a", "SELECT INBOX"));
    client.write("b IDLE\r\n");
    expect(await client.line()).toBe("+ idling");
    first.hub.close(1011, "gone");
    await vi.waitFor(() => expect(deltas.count).toBe(1));
    await vi.waitFor(() => expect(opens).toBe(2), { timeout: 5000 });
    await receive(46);
    release?.();
    expect(await client.line()).toBe(`* ${exists + 1} EXISTS`);
    expect(deltas.count).toBe(2);
    client.write("DONE\r\n");
    expect(await client.until("b ")).toEqual(["b OK IDLE completed"]);
    await client.close();
    second.hub.close(1000, "done");
  });

  test("the watch closes with the session, on LOGOUT and on BYE", async () => {
    const out = fakeHub();
    const loggedOut = await memorySession({
      watch: () => Promise.resolve(out.watcher),
    });
    const outClosed = hubClosed(out.hub);
    await loggedOut.client.run("a", "LOGOUT");
    await loggedOut.done;
    await outClosed;
    // The credential check failing during IDLE ends the session as unavailable, not revoked.
    const bye = fakeHub();
    const ended = await memorySession({
      idle: {
        keepalive: 60_000,
        poll: 60_000,
        revalidate: 20,
        timeout: 60_000,
      },
      verify: (() => {
        let calls = 0;
        return () => {
          calls += 1;
          // The login's and the IDLE command's checks pass; the first in IDLE fails.
          return calls <= 2
            ? Promise.resolve(caller())
            : Promise.reject(new Error("directory down"));
        };
      })(),
      watch: () => Promise.resolve(bye.watcher),
    });
    const byeClosed = hubClosed(bye.hub);
    ended.client.write("b IDLE\r\n");
    expect(await ended.client.line()).toBe("+ idling");
    expect(await ended.client.line()).toBe(
      "* BYE [UNAVAILABLE] Try again later"
    );
    await ended.done;
    await byeClosed;
  });

  test("without a hub watch, IDLE polls with a delta", async () => {
    const { client } = await memorySession({
      idle: {
        keepalive: 60_000,
        poll: 30,
        revalidate: 60_000,
        timeout: 60_000,
      },
    });
    const exists = existsIn(await client.run("a", "SELECT INBOX"));
    client.write("b IDLE\r\n");
    expect(await client.line()).toBe("+ idling");
    await receive(42);
    expect(await client.line()).toBe(`* ${exists + 1} EXISTS`);
    client.write("DONE\r\n");
    expect(await client.until("b ")).toEqual(["b OK IDLE completed"]);
    await client.close();
  });
});

/** A session that sent `ENABLE IMAP4rev2`, beside one that did not. */
const rev2Session = async () => {
  const session = await memorySession();
  expect(await session.client.run("r2", "ENABLE IMAP4rev2")).toEqual([
    "* ENABLED IMAP4rev2",
    "r2 OK ENABLE completed",
  ]);
  return session;
};

/** A multipart message with base64, quoted-printable, 8bit and x-uuencode parts. */
const ENCODED = [
  "From: Operator <operator@example.test>",
  "Subject: encoded",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="b"',
  "",
  "--b",
  "Content-Type: text/plain",
  "Content-Transfer-Encoding: base64",
  "",
  "aGVs",
  "bG8gd29y",
  "bGQ=",
  "--b",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: quoted-printable",
  "",
  "caf=C3=A9 =",
  "soft  ",
  "next=00end",
  "--b",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: 8bit",
  "",
  "plain 8bit",
  "--b",
  "Content-Type: application/octet-stream",
  "Content-Transfer-Encoding: x-uuencode",
  "",
  "begin 644 x",
  "--b",
  "Content-Type: message/rfc822",
  "",
  "Subject: inner",
  "",
  "inner body",
  "--b--",
  "",
].join("\r\n");

describe("IMAP4rev2 (RFC 9051), beside IMAP4rev1", () => {
  test("SELECT answers LIST and no RECENT, a second SELECT [CLOSED]; SEARCH answers ESEARCH", async () => {
    const { client: rev1 } = await memorySession();
    const { client: rev2 } = await rev2Session();
    await filled(rev1, "R2a", 2);
    const one = await rev1.run("a", "SELECT R2a");
    expect(one).toContain("* 0 RECENT");
    expect(one.some((l) => l.startsWith("* LIST"))).toBe(false);
    const two = await rev2.run("a", "SELECT R2a");
    expect(two).toContain('* LIST (\\HasNoChildren) "/" "R2a"');
    expect(two.some((l) => l.includes("RECENT"))).toBe(false);
    expect(tagged(two)).toBe("a OK [READ-WRITE] SELECT completed");
    expect(await rev1.run("b", "SEARCH ALL")).toEqual([
      "* SEARCH 1 2",
      "b OK SEARCH completed",
    ]);
    expect(await rev2.run("b", "SEARCH ALL")).toEqual([
      '* ESEARCH (TAG "b") ALL 1:2',
      "b OK SEARCH completed",
    ]);
    expect(await rev2.run("c", "UID SEARCH FLAGGED")).toEqual([
      '* ESEARCH (TAG "c") UID',
      "c OK SEARCH completed",
    ]);
    const modseq = await rev2.run("d", "SEARCH MODSEQ 1");
    expect(modseq.at(-2)).toMatch(
      /^\* ESEARCH \(TAG "d"\) ALL 1:2 MODSEQ \d+$/u
    );
    const [reselected] = await rev1.run("e", "SELECT INBOX");
    expect(reselected).toMatch(/^\* FLAGS /u);
    const [closed] = await rev2.run("e", "SELECT INBOX");
    expect(closed).toBe("* OK [CLOSED] Previous mailbox closed");
    // ENABLE leaves CAPABILITY as it was (RFC 9051 §6.3.1).
    const [capability] = await rev2.run("f", "CAPABILITY");
    expect(capability).toMatch(/^\* CAPABILITY IMAP4rev1 IMAP4rev2 /u);
    await rev1.close();
    await rev2.close();
  });

  test("SEARCH RETURN (SAVE) keeps the matches for $, under IMAP4rev2 only", async () => {
    const { client: rev1 } = await memorySession();
    const { client: rev2 } = await rev2Session();
    await filled(rev1, "R2b", 3);
    await rev1.run("a", "SELECT R2b");
    await rev2.run("a", "SELECT R2b");
    expect(await rev2.run("b", "SEARCH RETURN (SAVE) 2:3")).toEqual([
      "b OK SEARCH completed",
    ]);
    expect(await rev2.run("c", "FETCH $ (UID)")).toEqual([
      "* 2 FETCH (UID 2)",
      "* 3 FETCH (UID 3)",
      "c OK FETCH completed",
    ]);
    expect(await rev2.run("d", "UID SEARCH RETURN (SAVE MAX) ALL")).toEqual([
      '* ESEARCH (TAG "d") UID MAX 3',
      "d OK SEARCH completed",
    ]);
    expect(await rev2.run("e", "UID SEARCH UID $")).toEqual([
      '* ESEARCH (TAG "e") UID ALL 3',
      "e OK SEARCH completed",
    ]);
    expect(
      tagged(await rev2.run("f", "SEARCH RETURN (SAVE) CHARSET KOI8-R ALL"))
    ).toBe("f NO [BADCHARSET (US-ASCII UTF-8)] Unsupported charset");
    expect(await rev2.run("g", "FETCH $ (UID)")).toEqual([
      "g OK FETCH completed",
    ]);
    expect(await rev1.run("h", "SEARCH RETURN (SAVE) ALL")).toEqual([
      '* ESEARCH (TAG "h")',
      "h OK SEARCH completed",
    ]);
    expect(await rev1.run("i", "FETCH $ (UID)")).toEqual([
      "i OK FETCH completed",
    ]);
    await rev1.close();
    await rev2.close();
  });

  test("STATUS DELETED counts \\Deleted under IMAP4rev2 and is BAD under IMAP4rev1", async () => {
    const { client: rev1 } = await memorySession();
    const { client: rev2 } = await rev2Session();
    await filled(rev1, "R2c", 3);
    await rev1.run("a", "SELECT R2c");
    await rev1.run("b", "STORE 1,3 +FLAGS.SILENT (\\Deleted)");
    expect(await rev2.run("c", "STATUS R2c (MESSAGES DELETED SIZE)")).toEqual([
      expect.stringMatching(
        /^\* STATUS "R2c" \(MESSAGES 3 DELETED 2 SIZE \d+\)$/u
      ),
      "c OK STATUS completed",
    ]);
    expect(
      await rev2.run("d", 'LIST "" "R2c" RETURN (STATUS (DELETED))')
    ).toEqual([
      '* LIST (\\HasNoChildren) "/" "R2c"',
      '* STATUS "R2c" (DELETED 2)',
      "d OK LIST completed",
    ]);
    expect(tagged(await rev1.run("e", "STATUS R2c (DELETED)"))).toBe(
      "e BAD STATUS DELETED needs IMAP4rev2"
    );
    await rev1.close();
    await rev2.close();
  });

  test("Mailbox names are UTF-8 under IMAP4rev2 and modified UTF-7 under IMAP4rev1", async () => {
    const { client: rev1 } = await memorySession();
    const { client: rev2 } = await rev2Session();
    expect(await rev2.run("a", 'CREATE "Größe/Ünter"')).toEqual([
      "a OK CREATE completed",
    ]);
    expect(await rev2.run("b", 'LIST "" "Gr*"')).toEqual([
      '* LIST (\\HasChildren) "/" "Größe"',
      '* LIST (\\HasNoChildren) "/" "Größe/Ünter"',
      "b OK LIST completed",
    ]);
    expect(await rev1.run("b", 'LIST "" "Gr*"')).toEqual([
      '* LIST (\\HasChildren) "/" "Gr&APYA3w-e"',
      '* LIST (\\HasNoChildren) "/" "Gr&APYA3w-e/&ANw-nter"',
      "b OK LIST completed",
    ]);
    expect(await rev2.run("c", 'STATUS "Größe/Ünter" (MESSAGES)')).toEqual([
      '* STATUS "Größe/Ünter" (MESSAGES 0)',
      "c OK STATUS completed",
    ]);
    expect(tagged(await rev2.run("d", 'SELECT "Größe/Ünter"'))).toBe(
      "d OK [READ-WRITE] SELECT completed"
    );
    // `&` is itself under IMAP4rev2, and a rev1 client's modified UTF-7 reaches rev2 as UTF-8.
    await rev2.run("e", 'CREATE "A&B"');
    await rev1.run("e", "CREATE Caf&AOk-");
    expect(await rev1.run("f", 'LIST "" "A&*"')).toEqual([
      '* LIST (\\HasNoChildren) "/" "A&-B"',
      "f OK LIST completed",
    ]);
    expect(await rev2.run("f", 'LIST "" "Caf*"')).toEqual([
      '* LIST (\\HasNoChildren) "/" "Café"',
      "f OK LIST completed",
    ]);
    expect(await rev2.run("g", 'LIST "" "A&*"')).toEqual([
      '* LIST (\\HasNoChildren) "/" "A&B"',
      "g OK LIST completed",
    ]);
    await rev1.close();
    await rev2.close();
  });

  test("under IMAP4rev2 CREATE and RENAME refuse a name that is not Net-Unicode (RFC 9051 §5.1)", async () => {
    const { client: rev2 } = await rev2Session();
    const invalid = "a BAD Invalid mailbox name";
    // NFD, a C1 control, and invalid UTF-8 the parser read as U+FFFD.
    expect(await rev2.run("a", 'CREATE "Cafe\u0301"')).toEqual([invalid]);
    expect(await rev2.run("a", 'CREATE "x\u0085y"')).toEqual([invalid]);
    const encoder = new TextEncoder();
    rev2.write(
      new Uint8Array([
        ...encoder.encode('a CREATE "'),
        0xff,
        0xfe,
        ...encoder.encode('A"\r\n'),
      ])
    );
    expect(await rev2.until("a ")).toEqual([invalid]);
    await rev2.run("b", 'CREATE "N1"');
    expect(await rev2.run("c", 'RENAME "N1" "N2/Cafe\u0301"')).toEqual([
      "c BAD Invalid mailbox name",
    ]);
    expect(await rev2.run("d", 'CREATE "Café N1"')).toEqual([
      "d OK CREATE completed",
    ]);
    await rev2.close();
  });

  test("BINARY and BINARY.SIZE: base64, quoted-printable, 8bit, partial, an unknown CTE", async () => {
    const { client: rev1 } = await memorySession();
    const { client: rev2 } = await rev2Session();
    await rev2.run("a", "CREATE R2d");
    expect(tagged(await appendTo(rev2, "b", "R2d", ENCODED))).toMatch(
      /^b OK \[APPENDUID /u
    );
    await rev2.run("c", "SELECT R2d");
    expect(
      await rev2.run(
        "d",
        "FETCH 1 (BINARY.SIZE[1] BINARY.SIZE[2] BINARY.SIZE[3] BINARY.SIZE[9])"
      )
    ).toEqual([
      "* 1 FETCH (BINARY.SIZE[1] 11 BINARY.SIZE[2] 20 BINARY.SIZE[3] 10 BINARY.SIZE[9] 0)",
      "d OK FETCH completed",
    ]);
    expect(
      await rev2.run(
        "e",
        "FETCH 1 (BINARY.PEEK[1] BINARY.PEEK[2] BINARY.PEEK[3] BINARY.PEEK[9])"
      )
    ).toEqual([
      "* 1 FETCH (BINARY[1] ~{11}\r\nhello world BINARY[2] ~{20}\r\ncafé soft\r\nnext\u0000end BINARY[3] ~{10}\r\nplain 8bit BINARY[9] NIL)",
      "e OK FETCH completed",
    ]);
    expect(
      await rev2.run(
        "f",
        "FETCH 1 (BINARY.PEEK[1]<6.100> BINARY.PEEK[2]<0.5> BINARY.PEEK[]<0.5> BINARY.PEEK[1]<11.3>)"
      )
    ).toEqual([
      '* 1 FETCH (BINARY[1]<6> ~{5}\r\nworld BINARY[2]<0> ~{5}\r\ncafé BINARY[]<0> ~{5}\r\nFrom: BINARY[1]<11> "")',
      "f OK FETCH completed",
    ]);
    expect(await rev2.run("g", "FETCH 1 (BINARY.PEEK[4])")).toEqual([
      "g NO [UNKNOWN-CTE] Unknown encoding",
    ]);
    // Refused before \Seen is set: a non-PEEK BINARY that answers NO changes nothing.
    expect(await rev2.run("g2", "FETCH 1 (BINARY[4])")).toEqual([
      "g2 NO [UNKNOWN-CTE] Unknown encoding",
    ]);
    // BINARY names leaf parts only (RFC 9051 §6.4.5); part 5 is a message/rfc822.
    const notLeaf = "NO [CLIENTBUG] BINARY of a part that is not a leaf";
    expect(await rev2.run("g3", "FETCH 1 (BINARY[5])")).toEqual([
      `g3 ${notLeaf}`,
    ]);
    expect(await rev2.run("g4", "FETCH 1 (BINARY.SIZE[5])")).toEqual([
      `g4 ${notLeaf}`,
    ]);
    expect(await rev2.run("g5", "FETCH 1 (FLAGS)")).toEqual([
      "* 1 FETCH (FLAGS ())",
      "g5 OK FETCH completed",
    ]);
    expect(await rev2.run("h", "FETCH 1 (BINARY[1])")).toEqual([
      "* 1 FETCH (BINARY[1] ~{11}\r\nhello world FLAGS (\\Seen))",
      "h OK FETCH completed",
    ]);
    await rev1.run("i", "SELECT R2d");
    expect(tagged(await rev1.run("j", "FETCH 1 BINARY.PEEK[1]"))).toBe(
      "j BAD BINARY needs IMAP4rev2"
    );
    await rev1.close();
    await rev2.close();
  });
});

/** COMPRESS DEFLATE on a logged-in `client`: the OK comes uncompressed, then both ways deflate. */
const compress = async (client: ImapClient, tag: string) => {
  expect(await client.run(tag, "COMPRESS DEFLATE")).toEqual([
    `${tag} OK DEFLATE active`,
  ]);
  client.compress();
};

describe("COMPRESS=DEFLATE (RFC 4978)", () => {
  test("a session under COMPRESS: SELECT, FETCH bodies, APPEND, IDLE with a push, LOGOUT", async () => {
    const { client, done } = await watchedSession();
    const [capability] = await client.run("a", "CAPABILITY");
    expect(capability).toMatch(/ COMPRESS=DEFLATE(?: |$)/u);
    await compress(client, "b");
    const sizes = [await receive(60), await receive(61)];
    const exists = existsIn(await client.run("c", "SELECT INBOX"));
    // Bodies come from R2 through the session's pipe, a sync flush after each.
    expect(
      await client.run("d", `FETCH ${exists - 1}:${exists} (BODY.PEEK[])`)
    ).toEqual([
      `* ${exists - 1} FETCH (BODY[] {${sizes[0]}}\r\n${message(60)})`,
      `* ${exists} FETCH (BODY[] {${sizes[1]}}\r\n${message(61)})`,
      "d OK FETCH completed",
    ]);
    expect(await appendTo(client, "e", "INBOX", draft("compressed"))).toEqual([
      `* ${exists + 1} EXISTS`,
      expect.stringMatching(/^e OK \[APPENDUID \d+ \d+\] APPEND completed$/u),
    ]);
    client.write("f IDLE\r\n");
    expect(await client.line()).toBe("+ idling");
    await receive(62);
    expect(await client.line()).toBe(`* ${exists + 2} EXISTS`);
    client.write("DONE\r\n");
    expect(await client.until("f ")).toEqual(["f OK IDLE completed"]);
    expect(await client.run("g", "LOGOUT")).toEqual([
      "* BYE Logging out",
      "g OK LOGOUT completed",
    ]);
    await done;
    expect(client.wireBytes).toBeGreaterThan(0);
  });

  test("a command sent in the same packet as COMPRESS is read inflated", async () => {
    const { client, done } = await memorySession();
    const deflate = new ZlibPump(zlib.createDeflateRaw());
    deflate.write(new TextEncoder().encode("b NOOP\r\nc LOGOUT\r\n"), true);
    const parts = [new TextEncoder().encode("a COMPRESS DEFLATE\r\n")];
    for (let out = await deflate.next(); out; out = await deflate.next()) {
      parts.push(out);
    }
    client.write(new Uint8Array(parts.flatMap((part) => [...part])));
    expect(await client.line()).toBe("a OK DEFLATE active");
    client.compress(deflate);
    expect(await client.until("b ")).toEqual(["b OK NOOP completed"]);
    expect(await client.until("c ")).toEqual([
      "* BYE Logging out",
      "c OK LOGOUT completed",
    ]);
    await done;
  });

  test("a second COMPRESS is NO [COMPRESSIONACTIVE], another mechanism BAD", async () => {
    const { client, done } = await memorySession();
    expect(await client.run("a", "COMPRESS GZIP")).toEqual([
      "a BAD Unknown compression mechanism",
    ]);
    await compress(client, "b");
    expect(await client.run("c", "COMPRESS DEFLATE")).toEqual([
      "c NO [COMPRESSIONACTIVE] DEFLATE is active",
    ]);
    expect(tagged(await client.run("d", "LOGOUT"))).toBe(
      "d OK LOGOUT completed"
    );
    await done;
  });

  test("before authentication COMPRESS is not offered and is BAD", async () => {
    await settings({ "imap.enabled": true });
    const { client, greeting } = await open();
    expect(greeting).not.toContain("COMPRESS");
    expect(await client.run("a", "COMPRESS DEFLATE")).toEqual([
      "a BAD COMPRESS is not valid in this state",
    ]);
    // Still uncompressed: the next command is read as it is.
    expect(tagged(await client.run("b", "NOOP"))).toBe("b OK NOOP completed");
    await client.close();
  });

  test("a compression bomb meets the inflated line cap and closes the connection", async () => {
    const { client, done } = await memorySession();
    await compress(client, "a");
    // 16 MiB of one line inflate from about 16 KiB; the parser closes at 64 KiB of it.
    const bomb = new Uint8Array(16 * 1024 * 1024).fill(0x78);
    bomb.set(new TextEncoder().encode("z SELECT "));
    client.write(bomb);
    expect(await client.until("z ")).toEqual(["z BAD Command line too long"]);
    expect(await client.line()).toBeNull();
    await done;
  });
});

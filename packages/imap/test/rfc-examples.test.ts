// Client sides of the examples in the RFCs the v1 server implements, fed whole and byte by byte.
import { describe, expect, it } from "vitest";

import { run } from "./helpers";

/** The command names, tags and other events a client transcript parses to. */
const summary = (input: string, chunk?: number): string[] =>
  run(input, chunk === undefined ? {} : { chunk }).events.map((e) => {
    switch (e.kind) {
      case "command": {
        return `${e.command.tag} ${e.command.name}`;
      }
      case "append":
      case "appendDone":
      case "done":
      case "authenticateResponse":
      case "bad": {
        return `${e.tag} ${e.kind}`;
      }
      default: {
        return e.kind;
      }
    }
  });

const transcript = (lines: string[]): string => `${lines.join("\r\n")}\r\n`;

const appendMessage = [
  "Date: Mon, 7 Feb 1994 21:52:25 -0800 (PST)",
  "From: Fred Foobar <foobar@Blurdybloop.example>",
  "Subject: afternoon meeting",
  "To: mooch@owatagu.siam.edu.example",
  "Message-Id: <B27397-0100000@Blurdybloop.example>",
  "MIME-Version: 1.0",
  "Content-Type: TEXT/PLAIN; CHARSET=US-ASCII",
  "",
  "Hello Joe, do you think we can meet at 3:30 tomorrow?",
  "",
].join("\r\n");

const EXAMPLES: Record<string, { input: string; expected: string[] }> = {
  "RFC 7162: CONDSTORE and QRESYNC": {
    expected: [
      "A142 SELECT",
      "a103 STORE",
      "a104 STORE",
      "a102 STORE",
      "s100 FETCH",
      "a FETCH",
      "a SEARCH",
      "t SEARCH",
      "A042 STATUS",
      "a SEARCH",
      "A02 SELECT",
      "A03 SELECT",
      "s100 FETCH",
      ". EXPUNGE",
      "A150 STORE",
      "A142 SELECT",
    ],
    input: transcript([
      "A142 SELECT INBOX (CONDSTORE)",
      "a103 UID STORE 6,4,8 (UNCHANGEDSINCE 12121230045) +FLAGS.SILENT (\\Deleted)",
      "a104 STORE * (UNCHANGEDSINCE 12121230045) +FLAGS.SILENT (\\Deleted $NoJunk)",
      "a102 STORE 12 (UNCHANGEDSINCE 0) +FLAGS.SILENT ($MDNSent)",
      "s100 UID FETCH 1:* (FLAGS) (CHANGEDSINCE 12345)",
      "a FETCH 1:3 (MODSEQ)",
      'a SEARCH MODSEQ "/flags/\\\\draft" all 620162338',
      "t SEARCH OR NOT MODSEQ 720162338 LARGER 50000",
      "A042 STATUS blurdybloop (UIDNEXT MESSAGES HIGHESTMODSEQ)",
      "a SEARCH RETURN (ALL) MODSEQ 1234",
      "A02 SELECT INBOX (QRESYNC (67890007 20050715194045000 41,43:211,214:541))",
      "A03 SELECT INBOX (QRESYNC (67890007 90060115194045000 41:211,214:541))",
      "s100 UID FETCH 300:500 (FLAGS) (CHANGEDSINCE 12345 VANISHED)",
      ". UID EXPUNGE 3000:3002",
      "A150 STORE 1:2 (UNCHANGEDSINCE 96) +FLAGS.SILENT \\Seen",
      "A142 SELECT INBOX (QRESYNC (3857529045 20010715194032001 1:198))",
    ]),
  },
  "RFC 7888, RFC 2971, RFC 8474, RFC 9208, RFC 4314": {
    expected: [
      "A001 LOGIN",
      "a023 ID",
      "a ID",
      "6 FETCH",
      "27 SEARCH",
      "3 CREATE",
      "G0001 GETQUOTAROOT",
      "A003 GETQUOTA",
      "S0000 SETQUOTA",
      "A001 GETACL",
      "a LISTRIGHTS",
      "c MYRIGHTS",
    ],
    input: transcript([
      "A001 LOGIN {11+}",
      "FRED FOOBAR {7+}",
      "fat man",
      'a023 ID ("name" "sodr" "version" "19.34" "vendor" "Pink Floyd Music Limited")',
      "a ID NIL",
      "6 FETCH 1:3 (EMAILID THREADID)",
      "27 SEARCH EMAILID M6d99ac3275bb4e",
      "3 create foo",
      "G0001 GETQUOTAROOT INBOX",
      'A003 GETQUOTA ""',
      'S0000 SETQUOTA "#user/alice" (STORAGE 510)',
      "A001 GETACL INBOX",
      "a LISTRIGHTS ~/Mail/saved smith",
      "c MYRIGHTS INBOX",
    ]),
  },
  "RFC 9051 §6.1-6.2: any state and authentication": {
    expected: [
      "abcd CAPABILITY",
      "a002 NOOP",
      "A023 LOGOUT",
      "a004 AUTHENTICATE",
      "A01 AUTHENTICATE",
      "A01 authenticateResponse",
      "A01 AUTHENTICATE",
      "a001 LOGIN",
      "continue",
      "continue",
      "A001 LOGIN",
    ],
    input: transcript([
      "abcd CAPABILITY",
      "a002 NOOP",
      "A023 LOGOUT",
      "a004 AUTHENTICATE PLAIN dGVzdAB0ZXN0AHRlc3Q=",
      "A01 AUTHENTICATE PLAIN",
      "dGVzdAB0ZXN0AHRlc3Q=",
      "A01 AUTHENTICATE EXTERNAL =",
      "a001 LOGIN SMITH SESAME",
      "A001 LOGIN {11}",
      "FRED FOOBAR {7}",
      "fat man",
    ]),
  },
  "RFC 9051 §6.3: authenticated state": {
    expected: [
      "t2 ENABLE",
      "A142 SELECT",
      "A932 EXAMINE",
      "A003 CREATE",
      "A004 CREATE",
      "A682 LIST",
      "A683 DELETE",
      "A683 RENAME",
      "A002 SUBSCRIBE",
      "A002 UNSUBSCRIBE",
      "A101 LIST",
      "A202 LIST",
      "A03 LIST",
      "A05 LIST",
      "C04 LIST",
      "a1 LIST",
      "a3.1 LIST",
      "A01 LIST",
      "A001 NAMESPACE",
      "A002 CREATE",
      "A002 LIST",
      "A042 STATUS",
      "A003 append",
      "continue",
      "appendData",
      "A003 appendDone",
      "A003 append",
      "appendData",
      "A003 appendDone",
      "A002 IDLE",
      "A002 done",
    ],
    input: transcript([
      "t2 ENABLE CONDSTORE X-GOOD-IDEA",
      "A142 SELECT INBOX",
      "A932 EXAMINE blurdybloop",
      "A003 CREATE owatagusiam/",
      "A004 CREATE owatagusiam/blurdybloop",
      'A682 LIST "" *',
      "A683 DELETE blurdybloop",
      "A683 RENAME blurdybloop sarasoop",
      "A002 SUBSCRIBE #news.comp.mail.mime",
      "A002 UNSUBSCRIBE #news.comp.mail.mime",
      'A101 LIST "" ""',
      "A202 LIST ~/Mail/ %",
      'A03 LIST () "" "%" RETURN (CHILDREN)',
      'A05 LIST (REMOTE SUBSCRIBED) "" "*"',
      'C04 LIST (SUBSCRIBED RECURSIVEMATCH) "" "%" RETURN (CHILDREN)',
      'a1 LIST "" ("foo")',
      'a3.1 LIST "" (% music/rock)',
      'A01 LIST "" % RETURN (STATUS (MESSAGES UNSEEN))',
      "A001 NAMESPACE",
      'A002 CREATE "INBOX.Sent Mail"',
      'A002 LIST (SPECIAL-USE) "" "*"',
      "A042 STATUS blurdybloop (UIDNEXT MESSAGES)",
      "A003 APPEND saved-messages (\\Seen) {326}",
      appendMessage,
      "A003 APPEND saved-messages (\\Seen) {326+}",
      appendMessage,
      "A002 IDLE",
      "DONE",
    ]),
  },
  "RFC 9051 §6.4: selected state": {
    expected: [
      "A341 CLOSE",
      "A342 UNSELECT",
      "A202 EXPUNGE",
      "A282 SEARCH",
      "A283 SEARCH",
      "A284 SEARCH",
      "continue",
      "A285 SEARCH",
      "A285 SEARCH",
      "A286 SEARCH",
      "A282 SEARCH",
      "A283 FETCH",
      "A301 SEARCH",
      "P283 SEARCH",
      "F284 STORE",
      "C286 SEARCH",
      "A654 FETCH",
      "A003 STORE",
      "A003 COPY",
      "a MOVE",
      "A003 EXPUNGE",
      "A999 FETCH",
      "A442 bad",
      "h SEARCH",
      "n1 COPY",
    ],
    input: transcript([
      "A341 CLOSE",
      "A342 UNSELECT",
      "A202 EXPUNGE",
      "A282 SEARCH RETURN (MIN COUNT) FLAGGED",
      "A283 SEARCH RETURN () FLAGGED",
      'A284 SEARCH TEXT "string not in mailbox"',
      "A285 SEARCH CHARSET UTF-8 TEXT {12}",
      "отпуск",
      "A285 UID SEARCH RETURN (MIN MAX) 1:5000",
      "A286 SEARCH RETURN (COUNT) DELETED",
      "A282 SEARCH RETURN (SAVE) FLAGGED SINCE 1-Feb-1994",
      "A283 FETCH $ (UID INTERNALDATE FLAGS BODY.PEEK[HEADER])",
      "A301 UID SEARCH UID $ SMALLER 4096",
      "P283 SEARCH CHARSET UTF-8 (OR $ 1,3000:3021) TEXT {8+}",
      "мать",
      "F284 STORE $ +FLAGS.Silent (\\Deleted)",
      "C286 SEARCH RETURN (MAX SAVE MIN COUNT) SINCE 12-Feb-2006",
      "A654 FETCH 2:4 (FLAGS BODY[HEADER.FIELDS (DATE FROM)])",
      "A003 STORE 2:4 +FLAGS (\\Deleted)",
      "A003 COPY 2:4 MEETING",
      "a UID MOVE 42:69 foo",
      "A003 UID EXPUNGE 3000:3002",
      "A999 UID FETCH 4827313:4828442 FLAGS",
      "A442 XPIG-LATIN",
      "h search from maria@example.com",
      "n1 uid copy 1:* oldmail",
    ]),
  },
};

describe("RFC client transcripts", () => {
  for (const [name, { input, expected }] of Object.entries(EXAMPLES)) {
    it(name, () => {
      expect(summary(input)).toEqual(expected);
      expect(summary(input, 1)).toEqual(expected);
    });
  }
});

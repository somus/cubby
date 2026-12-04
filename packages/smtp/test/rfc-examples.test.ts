// Client sides of the examples in the RFCs the submission server implements, fed whole and byte
// by byte.
import { describe, expect, it } from "vitest";

import { decodePlain } from "../src/index";
import type { ParseEvent } from "../src/index";
import { decode, run } from "./helpers";

const summary = (event: ParseEvent): string => {
  switch (event.kind) {
    case "command": {
      const { command } = event;
      if (command.verb === "MAIL") {
        return `MAIL ${command.from} ${JSON.stringify(command.parameters)}`;
      }
      if (command.verb === "RCPT") {
        return `RCPT ${command.to} ${JSON.stringify(command.parameters)}`;
      }
      return command.verb;
    }
    case "data": {
      return `data ${JSON.stringify(decode(event.bytes))}`;
    }
    case "dataEnd": {
      return `dataEnd ${event.size} ${event.refusal}`;
    }
    case "error": {
      return `error ${event.verb} ${event.error}`;
    }
    case "authResponse": {
      return `authResponse ${event.response ? decode(event.response) : "*"}`;
    }
    default: {
      return event.kind;
    }
  }
};

const transcript = (lines: string[]): string => `${lines.join("\r\n")}\r\n`;

const NO_DSN = '{"notify":null,"orcpt":null}';
const NO_MAIL = '{"auth":null,"body":null,"envid":null,"ret":null,"size":null}';

const EXAMPLES: Record<string, { input: string[]; expected: string[] }> = {
  "RFC 1870 §7: SIZE": {
    expected: [
      "EHLO",
      'MAIL ned@thor.innosoft.com {"auth":null,"body":null,"envid":null,"ret":null,"size":500000}',
    ],
    input: [
      "EHLO ymir.claremont.edu",
      "MAIL FROM:<ned@thor.innosoft.com> SIZE=500000",
    ],
  },
  "RFC 2920 §3.2: a pipelined transaction": {
    expected: [
      "EHLO",
      `MAIL mrose@dbc.mtview.ca.us ${NO_MAIL}`,
      `RCPT ned@innosoft.com ${NO_DSN}`,
      `RCPT dan@innosoft.com ${NO_DSN}`,
      `RCPT kvc@innosoft.com ${NO_DSN}`,
      "DATA",
      'data "...\\r\\n"',
      "dataEnd 5 null",
      "QUIT",
    ],
    input: [
      "EHLO dbc.mtview.ca.us",
      "MAIL FROM:<mrose@dbc.mtview.ca.us>",
      "RCPT TO:<ned@innosoft.com>",
      "RCPT TO:<dan@innosoft.com>",
      "RCPT TO:<kvc@innosoft.com>",
      "DATA",
      "....",
      ".",
      "QUIT",
    ],
  },
  "RFC 3461 §9: DSN parameters": {
    expected: [
      'MAIL Alice@Pure-Heart.ORG {"auth":null,"body":null,"envid":"QQ314159","ret":"HDRS","size":null}',
      'RCPT Bob@Big-Bucks.COM {"notify":["SUCCESS"],"orcpt":{"address":"Bob@Big-Bucks.COM","type":"rfc822"}}',
      'RCPT Carol@Ivory.EDU {"notify":["FAILURE"],"orcpt":{"address":"Carol@Ivory.EDU","type":"rfc822"}}',
      'RCPT Dana@Ivory.EDU {"notify":["SUCCESS","FAILURE"],"orcpt":{"address":"Dana@Ivory.EDU","type":"rfc822"}}',
      'RCPT Fred@Bombs.AF.MIL {"notify":"NEVER","orcpt":null}',
      "DATA",
      'data "Subject: x\\r\\n\\r\\nbody\\r\\n"',
      "dataEnd 20 null",
    ],
    input: [
      "MAIL FROM:<Alice@Pure-Heart.ORG> RET=HDRS ENVID=QQ314159",
      "RCPT TO:<Bob@Big-Bucks.COM> NOTIFY=SUCCESS ORCPT=rfc822;Bob@Big-Bucks.COM",
      "RCPT TO:<Carol@Ivory.EDU> NOTIFY=FAILURE ORCPT=rfc822;Carol@Ivory.EDU",
      "RCPT TO:<Dana@Ivory.EDU> NOTIFY=SUCCESS,FAILURE ORCPT=rfc822;Dana@Ivory.EDU",
      "RCPT TO:<Fred@Bombs.AF.MIL> NOTIFY=NEVER",
      "DATA",
      "Subject: x",
      "",
      "body",
      ".",
    ],
  },
  "RFC 4954 §4 and §9: PLAIN with and without an initial response": {
    expected: [
      "EHLO",
      "error null notImplemented",
      "error AUTH mechanism",
      "AUTH",
      "AUTH",
      "authResponse *",
      "AUTH",
      "authResponse \u0000test\u00001234",
    ],
    input: [
      "EHLO client.example.com",
      "STARTTLS",
      "AUTH GSSAPI",
      "AUTH PLAIN dGVzdAB0ZXN0ADEyMzQ=",
      "AUTH PLAIN",
      "*",
      "AUTH PLAIN",
      "AHRlc3QAMTIzNA==",
    ],
  },
  "RFC 5321 Appendix D.1: a typical transaction": {
    expected: [
      "EHLO",
      `MAIL Smith@bar.com ${NO_MAIL}`,
      `RCPT Jones@foo.com ${NO_DSN}`,
      `RCPT Green@foo.com ${NO_DSN}`,
      `RCPT Brown@foo.com ${NO_DSN}`,
      "DATA",
      'data "Blah blah blah...\\r\\n..etc. etc. etc.\\r\\n"',
      "dataEnd 37 null",
      "QUIT",
    ],
    input: [
      "EHLO bar.com",
      "MAIL FROM:<Smith@bar.com>",
      "RCPT TO:<Jones@foo.com>",
      "RCPT TO:<Green@foo.com>",
      "RCPT TO:<Brown@foo.com>",
      "DATA",
      "Blah blah blah...",
      "...etc. etc. etc.",
      ".",
      "QUIT",
    ],
  },
  "RFC 5321 Appendix D.3: VRFY, RSET and a source route": {
    expected: [
      "EHLO",
      "VRFY",
      "error null notImplemented",
      `MAIL Smith@bar.com ${NO_MAIL}`,
      "RSET",
      `RCPT Jones@XYZ.COM ${NO_DSN}`,
      "NOOP",
      "HELP",
    ],
    input: [
      "EHLO bar.com",
      "VRFY Crispin",
      "EXPN Example-People",
      "MAIL FROM:<Smith@bar.com>",
      "RSET",
      "RCPT TO:<@HOSTX.COM:Jones@XYZ.COM>",
      "NOOP",
      "HELP",
    ],
  },
};

describe("RFC examples", () => {
  for (const [name, { input, expected }] of Object.entries(EXAMPLES)) {
    it(name, () => {
      const text = transcript(input);
      expect(run(text).events.map(summary)).toEqual(expected);
      expect(run(text, { chunk: 1 }).events.map(summary)).toEqual(expected);
    });
  }

  it("RFC 4616 §4: PLAIN's message", () => {
    expect(
      decodePlain(new TextEncoder().encode("Ursel\0Kurt\0xipj3plmq"))
    ).toEqual({ authzid: "Ursel", password: "xipj3plmq", username: "Kurt" });
  });
});

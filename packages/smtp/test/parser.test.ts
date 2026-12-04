import { describe, expect, it } from "vitest";

import { LIMITS, decodePlain, saslText } from "../src/index";
import { bytes, command, run } from "./helpers";

const NO_MAIL_PARAMS = {
  auth: null,
  body: null,
  envid: null,
  ret: null,
  size: null,
};

const errorOf = (line: string): unknown => {
  const { events } = run(`${line}\r\n`);
  expect(events).toHaveLength(1);
  return events[0];
};

describe("EHLO and HELO", () => {
  it("takes the name in any case of the verb", () => {
    expect(command("ehlo client.example")).toEqual({
      domain: "client.example",
      verb: "EHLO",
    });
    expect(command("HELO [192.0.2.1]")).toEqual({
      domain: "[192.0.2.1]",
      verb: "HELO",
    });
  });

  it("refuses a missing or spaced name", () => {
    expect(errorOf("EHLO")).toEqual({
      error: "syntax",
      kind: "error",
      verb: "EHLO",
    });
    expect(errorOf("EHLO my host")).toMatchObject({ error: "syntax" });
  });
});

describe("AUTH", () => {
  it("takes PLAIN with an initial response and LOGIN without", () => {
    expect(command("AUTH PLAIN AHVzZXIAcGFzcw==")).toEqual({
      initialResponse: bytes("\0user\0pass"),
      mechanism: "PLAIN",
      verb: "AUTH",
    });
    expect(command("auth login")).toEqual({
      initialResponse: null,
      mechanism: "LOGIN",
      verb: "AUTH",
    });
    expect(command("AUTH PLAIN =")).toMatchObject({
      initialResponse: new Uint8Array(0),
    });
  });

  it("refuses other mechanisms, bad base64 and extra arguments", () => {
    expect(errorOf("AUTH CRAM-MD5")).toMatchObject({ error: "mechanism" });
    expect(errorOf("AUTH PLAIN AHVz=ZX")).toMatchObject({
      error: "base64",
      verb: "AUTH",
    });
    expect(errorOf("AUTH PLAIN AAAA AAAA")).toMatchObject({ error: "syntax" });
    expect(errorOf("AUTH")).toMatchObject({ error: "syntax" });
  });

  it("reads SASL responses after 334, and * as a cancel", () => {
    expect(run("AUTH LOGIN\r\ndXNlcg==\r\ncGFzcw==\r\n").events).toEqual([
      {
        command: { initialResponse: null, mechanism: "LOGIN", verb: "AUTH" },
        kind: "command",
      },
      { kind: "authResponse", response: bytes("user") },
      { kind: "authResponse", response: bytes("pass") },
    ]);
    expect(run("AUTH PLAIN\r\n*\r\nNOOP\r\n").events.slice(1)).toEqual([
      { kind: "authResponse", response: null },
      { command: { verb: "NOOP" }, kind: "command" },
    ]);
    expect(run("AUTH PLAIN\r\n!!\r\n").events[1]).toEqual({
      error: "base64",
      kind: "error",
      verb: "AUTH",
    });
  });

  it("decodes PLAIN and LOGIN responses", () => {
    expect(decodePlain(bytes("\0user@example.com\0pässword"))).toEqual({
      authzid: "",
      password: "pässword",
      username: "user@example.com",
    });
    expect(decodePlain(bytes("admin\0user\0pass"))).toMatchObject({
      authzid: "admin",
    });
    for (const bad of ["user\0pass", "\0\0pass", "\0user\0", "\0u\0p\0q"]) {
      expect(decodePlain(bytes(bad)), bad).toBeNull();
    }
    expect(decodePlain(new Uint8Array([0, 0xff, 0, 0x61]))).toBeNull();
    expect(saslText(bytes("user"))).toBe("user");
    expect(saslText(new Uint8Array([0x61, 0]))).toBeNull();
    expect(saslText(new Uint8Array([0xc3]))).toBeNull();
  });
});

describe("MAIL", () => {
  it("takes a reverse path, the null path and a source route", () => {
    expect(command("MAIL FROM:<user@example.com>")).toEqual({
      from: "user@example.com",
      parameters: NO_MAIL_PARAMS,
      verb: "MAIL",
    });
    expect(command("mail from:<>")).toMatchObject({ from: null });
    expect(command("MAIL FROM:<u@123.example>")).toMatchObject({
      from: "u@123.example",
    });
    expect(
      command("MAIL FROM:<@a.example,@b.example:u@c.example>")
    ).toMatchObject({ from: "u@c.example" });
    expect(command('MAIL FROM:<"a> b"@example.com>')).toMatchObject({
      from: '"a> b"@example.com',
    });
    // A space after the colon breaks the grammar; clients send it anyway.
    expect(command("MAIL FROM: <u@example.com>")).toMatchObject({
      from: "u@example.com",
    });
  });

  it("takes SIZE, BODY, RET, ENVID and AUTH", () => {
    expect(
      command(
        "MAIL FROM:<u@example.com> size=1000 BODY=8bitmime RET=HDRS ENVID=QQ+2B314 AUTH=<>"
      )
    ).toMatchObject({
      parameters: {
        auth: "<>",
        body: "8BITMIME",
        envid: "QQ+314",
        ret: "HDRS",
        size: 1000,
      },
    });
    expect(
      command("MAIL FROM:<u@example.com> AUTH=u+2Bx@example.com")
    ).toMatchObject({ parameters: { auth: "u+x@example.com" } });
  });

  it("refuses bad parameters with 501 and unknown ones with 555", () => {
    for (const params of [
      "SIZE=abc",
      "SIZE",
      "BODY=BINARYMIME",
      "RET=ALL",
      "RET=FULL RET=HDRS",
      "ENVID=a+2b",
      "ENVID=a+0A",
      `ENVID=${"a".repeat(101)}`,
      "SIZE=1=2",
    ]) {
      expect(errorOf(`MAIL FROM:<u@example.com> ${params}`), params).toEqual({
        error: "syntax",
        kind: "error",
        verb: "MAIL",
      });
    }
    for (const params of ["SMTPUTF8", "HOLDFOR=60", "REQUIRETLS"]) {
      expect(errorOf(`MAIL FROM:<u@example.com> ${params}`), params).toEqual({
        error: "parameter",
        kind: "error",
        verb: "MAIL",
      });
    }
    expect(errorOf("MAIL FROM:<u@example.com>SIZE=1")).toMatchObject({
      error: "syntax",
    });
  });

  it("refuses bad paths by kind", () => {
    expect(errorOf("MAIL FROM:u@example.com")).toMatchObject({
      error: "syntax",
    });
    expect(errorOf("MAIL TO:<u@example.com>")).toMatchObject({
      error: "syntax",
    });
    for (const path of [
      "<u@localhost>",
      "<u@[192.0.2.1]>",
      "<u@192.0.2.1>",
      "<u@example.123>",
      "<a..b@example.com>",
      "<@example.com>",
      "<u@-x.example>",
      `<${"a".repeat(65)}@example.com>`,
      `<u@${"a".repeat(64)}.example>`,
    ]) {
      expect(errorOf(`MAIL FROM:${path}`), path).toMatchObject({
        error: "badAddress",
        verb: "MAIL",
      });
    }
    expect(run(bytes("MAIL FROM:<é@example.com>\r\n")).events[0]).toEqual({
      error: "nonAscii",
      kind: "error",
      verb: "MAIL",
    });
  });
});

describe("RCPT", () => {
  it("takes a forward path with NOTIFY and ORCPT", () => {
    expect(
      command(
        "RCPT TO:<r@example.org> NOTIFY=success,FAILURE ORCPT=rfc822;r+2Bx@example.org"
      )
    ).toEqual({
      parameters: {
        notify: ["SUCCESS", "FAILURE"],
        orcpt: { address: "r+x@example.org", type: "rfc822" },
      },
      to: "r@example.org",
      verb: "RCPT",
    });
    expect(command("rcpt to:<r@example.org> NOTIFY=NEVER")).toMatchObject({
      parameters: { notify: "NEVER", orcpt: null },
    });
  });

  it("refuses the null path, bad DSN values and unknown parameters", () => {
    expect(errorOf("RCPT TO:<>")).toMatchObject({ error: "badAddress" });
    expect(errorOf("RCPT TO:<Postmaster>")).toMatchObject({
      error: "badAddress",
      verb: "RCPT",
    });
    for (const params of [
      "NOTIFY=NEVER,SUCCESS",
      "NOTIFY=SUCCESS,SUCCESS",
      "NOTIFY=",
      "NOTIFY=SOMETIMES",
      "ORCPT=r@example.org",
      "ORCPT=;r@example.org",
      `ORCPT=rfc822;${"a".repeat(500)}`,
    ]) {
      expect(errorOf(`RCPT TO:<r@example.org> ${params}`), params).toEqual({
        error: "syntax",
        kind: "error",
        verb: "RCPT",
      });
    }
    expect(errorOf("RCPT TO:<r@example.org> RET=FULL")).toMatchObject({
      error: "parameter",
    });
  });
});

describe("the other commands", () => {
  it("takes DATA, RSET, QUIT, NOOP, HELP and VRFY, dropping their echoable arguments", () => {
    for (const verb of ["DATA", "RSET", "QUIT", "NOOP", "HELP"]) {
      expect(command(verb.toLowerCase())).toEqual({ verb });
    }
    expect(command("NOOP anything")).toEqual({ verb: "NOOP" });
    expect(command("HELP MAIL")).toEqual({ verb: "HELP" });
    expect(command("VRFY someone")).toEqual({ verb: "VRFY" });
  });

  it("refuses arguments where none are allowed, and VRFY without one", () => {
    for (const line of ["DATA x", "RSET x", "QUIT now", "VRFY"]) {
      expect(errorOf(line), line).toMatchObject({ error: "syntax" });
    }
  });

  it("tells unimplemented commands from unknown ones", () => {
    for (const line of ["EXPN list", "BDAT 10 LAST", "STARTTLS", "ETRN x"]) {
      expect(errorOf(line), line).toEqual({
        error: "notImplemented",
        kind: "error",
        verb: null,
      });
    }
    expect(errorOf("BOGUS")).toEqual({
      error: "unknown",
      kind: "error",
      verb: null,
    });
    expect(errorOf("")).toMatchObject({ error: "unknown" });
  });
});

describe("line ends and caps", () => {
  it("ends a command at CRLF or a bare LF, and ignores trailing blanks", () => {
    expect(run("NOOP\nRSET \t\r\n").events).toEqual([
      { command: { verb: "NOOP" }, kind: "command" },
      { command: { verb: "RSET" }, kind: "command" },
    ]);
  });

  it("refuses a bare CR inside a line", () => {
    expect(run("NO\rOP\r\nNOOP\r\r\n").events).toEqual([
      { error: "bareCr", kind: "error", verb: null },
      { error: "bareCr", kind: "error", verb: null },
    ]);
  });

  it("counts CRs toward the cap, leaving room for the line's own", () => {
    expect(run(`NOOP${"\r".repeat(LIMITS.line)}\nRSET\r\n`).events).toEqual([
      { error: "tooLong", kind: "error", verb: null },
      { command: { verb: "RSET" }, kind: "command" },
    ]);
    expect(
      run(`NOOP ${"x".repeat(LIMITS.line - 5)}\r\n`).events[0]
    ).toMatchObject({ kind: "command" });
  });

  it("answers a line past 2 KiB once, at the cap, and reads on after it", () => {
    const long = `NOOP ${"x".repeat(LIMITS.line)}\r\nRSET\r\n`;
    const { events, parser } = run(long);
    expect(events).toEqual([
      { error: "tooLong", kind: "error", verb: null },
      { command: { verb: "RSET" }, kind: "command" },
    ]);
    expect(parser.work).toBeLessThanOrEqual(2 * long.length);
    expect(
      run(`NOOP ${"x".repeat(LIMITS.line - 5)}\r\n`).events[0]
    ).toMatchObject({ kind: "command" });
  });

  it("lets AUTH lines and SASL responses run to 12 KiB", () => {
    const response = "A".repeat(11 * 1024);
    expect(run(`AUTH PLAIN ${response}\r\n`).events[0]).toMatchObject({
      command: { mechanism: "PLAIN" },
    });
    expect(run(`AUTH LOGIN\r\n${response}\r\n`).events[1]).toMatchObject({
      kind: "authResponse",
    });
    const over = "A".repeat(LIMITS.authLine);
    expect(run(`auth PLAIN ${over}\r\nNOOP\r\n`).events).toEqual([
      { error: "tooLong", kind: "error", verb: "AUTH" },
      { command: { verb: "NOOP" }, kind: "command" },
    ]);
    expect(run(`AUTH PLAIN\r\n${over}A\r\nNOOP\r\n`).events.slice(1)).toEqual([
      { error: "tooLong", kind: "error", verb: "AUTH" },
      { command: { verb: "NOOP" }, kind: "command" },
    ]);
  });

  it("parses nothing past the command the session has not answered", () => {
    const { events } = run(
      "MAIL FROM:<u@example.com>\r\nRCPT TO:<r@example.org>\r\nDATA\r\nhello\r\n.\r\nQUIT\r\n"
    );
    expect(events.map((e) => e.kind)).toEqual([
      "command",
      "command",
      "command",
      "data",
      "dataEnd",
      "command",
    ]);
  });
});

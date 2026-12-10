import { describe, expect, it } from "vitest";

import { CommandParser } from "../src/index";
import { bytes, command, decode, errors, run } from "./helpers";

describe("framing", () => {
  it("parses pipelined commands in order, whatever the chunking", () => {
    const input = "a NOOP\r\nb CAPABILITY\r\nc LOGOUT\r\n";
    for (const chunk of [undefined, 1, 2, 5]) {
      expect(
        run(input, { chunk }).events.map((e) =>
          e.kind === "command" ? `${e.command.tag} ${e.command.name}` : e.kind
        )
      ).toEqual(["a NOOP", "b CAPABILITY", "c LOGOUT"]);
    }
  });

  it("normalises command names and accepts any tag characters but +", () => {
    expect(command("x.1 nOoP\r\n")).toEqual({ name: "NOOP", tag: "x.1" });
    expect(command("A]1 noop\r\n").tag).toBe("A]1");
    expect(errors("+a NOOP\r\n")).toEqual([
      {
        close: false,
        code: null,
        kind: "bad",
        tag: null,
        text: "Expected tag",
      },
    ]);
  });

  it("answers BAD for an unknown command, a missing CRLF or extra arguments, then goes on", () => {
    const { events } = run("a XPIG-LATIN\r\nb NOOP extra\r\nc NOOP\r\n");
    expect(events.map((e) => e.kind)).toEqual(["bad", "bad", "command"]);
    expect(events[0]).toMatchObject({ tag: "a", text: "Unknown command" });
    expect(events[1]).toMatchObject({ tag: "b" });
  });

  it("answers an empty line with an untagged BAD", () => {
    expect(errors("\r\n")).toMatchObject([{ kind: "bad", tag: null }]);
  });

  it("refuses two spaces where the grammar has one", () => {
    expect(errors("a LOGIN  fred x\r\n")).toMatchObject([{ tag: "a" }]);
  });

  it("asks for nothing more while input is incomplete", () => {
    const { events, parser } = run("a NOO");
    expect(events).toEqual([]);
    expect(parser.queued).toBe(0);
    parser.push(bytes("P\r\n"));
    expect(parser.next()).toEqual({
      command: { name: "NOOP", tag: "a" },
      kind: "command",
    });
  });
});

describe("strings and literals", () => {
  it("reads atoms, quoted strings with escapes and literals as astrings", () => {
    expect(command('a LOGIN fred "a\\"b\\\\c"\r\n')).toMatchObject({
      password: 'a"b\\c',
      user: "fred",
    });
    expect(
      run("a LOGIN {4}\r\nfred {3}\r\nx y\r\n").events.at(-1)
    ).toMatchObject({
      command: { password: "x y", user: "fred" },
    });
  });

  it("asks for a synchronizing literal with a continuation, and not for a non-synchronizing one", () => {
    expect(
      run("a LOGIN {4}\r\nfred {3+}\r\nx y\r\n").events.map((e) => e.kind)
    ).toEqual(["continue", "command"]);
  });

  it("decodes UTF-8 in quoted strings and literals", () => {
    expect(command('a SEARCH SUBJECT "caf\u00E9"\r\n')).toMatchObject({
      key: { kind: "SUBJECT", value: "caf\u00E9" },
    });
    const text = "\u043E\u0442\u043F\u0443\u0441\u043A";
    const size = bytes(text).length;
    expect(
      command(`a SEARCH CHARSET UTF-8 TEXT {${size}+}\r\n${text}\r\n`)
    ).toMatchObject({ charset: "utf-8", key: { kind: "TEXT", value: text } });
  });

  it("refuses an unterminated quoted string, a bad escape and NUL in a literal", () => {
    expect(errors('a LOGIN "fred\r\n')).toHaveLength(1);
    expect(errors('a LOGIN "fr\\ed" x\r\n')).toHaveLength(1);
    expect(errors("a LOGIN {1+}\r\n\0 x\r\nb NOOP\r\n")).toMatchObject([
      { tag: "a", text: "NUL in literal" },
    ]);
  });

  it("reads INBOX in any case as INBOX, and other names as written", () => {
    expect(command("a SELECT inBox\r\n")).toMatchObject({ mailbox: "INBOX" });
    expect(command('a SELECT "Inbox"\r\n')).toMatchObject({ mailbox: "INBOX" });
    expect(command("a SELECT Inboxes\r\n")).toMatchObject({
      mailbox: "Inboxes",
    });
    expect(command("a SELECT &AOk-t&AOk-\r\n")).toMatchObject({
      mailbox: "&AOk-t&AOk-",
    });
  });

  it("reads a literal size with any number of leading zeros as its value", () => {
    const zeros = "0".repeat(30);
    expect(
      run(`a LOGIN {${zeros}5+}\r\nhello {${zeros}1+}\r\nx\r\n`).events
    ).toMatchObject([
      { command: { password: "x", user: "hello" }, kind: "command" },
    ]);
    const { events } = run(`a BOGUS {${zeros}5+}\r\nb NOO\r\nc NOOP\r\n`);
    expect(events.map((e) => e.kind)).toEqual(["bad", "command"]);
    expect(events[1]).toMatchObject({ command: { tag: "c" } });
    expect(
      command(`a FETCH 1 (FLAGS) (CHANGEDSINCE ${zeros}7)\r\n`)
    ).toMatchObject({ changedSince: 7 });
  });

  it("skips the literal a bad command announces with {n+} at the end of its line", () => {
    const { events } = run("a BOGUS {5+}\r\nb NOO\r\nc NOOP\r\n");
    expect(events.map((e) => e.kind)).toEqual(["bad", "command"]);
    expect(events[1]).toMatchObject({ command: { tag: "c" } });
  });
});

describe("authentication commands", () => {
  it("parses LOGIN and AUTHENTICATE with and without an initial response", () => {
    expect(command("a AUTHENTICATE plain dGVzdAB0ZXN0AHRlc3Q=\r\n")).toEqual({
      initialResponse: "dGVzdAB0ZXN0AHRlc3Q=",
      mechanism: "PLAIN",
      name: "AUTHENTICATE",
      tag: "a",
    });
    expect(command("a AUTHENTICATE EXTERNAL =\r\n")).toMatchObject({
      initialResponse: "",
    });
    expect(errors("a AUTHENTICATE PLAIN abc\r\n")).toHaveLength(1);
  });

  it("reads the line after + as the client's response, or * as a cancel", () => {
    const { events } = run(
      "a AUTHENTICATE PLAIN\r\ndGVzdAB0ZXN0AHRlc3Q=\r\nb AUTHENTICATE PLAIN\r\n*\r\n"
    );
    expect(events.slice(1)).toEqual([
      {
        kind: "authenticateResponse",
        response: "dGVzdAB0ZXN0AHRlc3Q=",
        tag: "a",
      },
      expect.objectContaining({ kind: "command" }),
      { kind: "authenticateResponse", response: null, tag: "b" },
    ]);
  });

  it("reads the next line as a command when the session refused AUTHENTICATE", () => {
    const { events } = run("a AUTHENTICATE X\r\nb NOOP\r\n", { accept: false });
    expect(events.map((e) => e.kind)).toEqual(["command", "command"]);
  });

  it("parses ENABLE and ID", () => {
    expect(command("a ENABLE condstore QRESYNC\r\n")).toMatchObject({
      capabilities: ["CONDSTORE", "QRESYNC"],
    });
    expect(
      command('a ID ("name" "Thunderbird" "version" NIL)\r\n')
    ).toMatchObject({
      params: [
        ["name", "Thunderbird"],
        ["version", null],
      ],
    });
    expect(command("a ID NIL\r\n")).toMatchObject({ params: null });
    expect(command("a ID ()\r\n")).toMatchObject({ params: [] });
  });

  it("parses COMPRESS DEFLATE, and hands back the bytes queued behind it", () => {
    expect(command("a COMPRESS deflate\r\n")).toEqual({
      name: "COMPRESS",
      tag: "a",
    });
    expect(errors("a COMPRESS GZIP\r\n")).toMatchObject([
      { tag: "a", text: "Unknown compression mechanism" },
    ]);
    const parser = new CommandParser({ appendLimit: 1000 });
    for (const chunk of ["a COMP", "RESS DEFLATE\r\n\u0001\u0002", "\u0003"]) {
      parser.push(bytes(chunk));
    }
    expect(parser.next()).toMatchObject({ command: { name: "COMPRESS" } });
    expect(parser.takeQueued().map((chunk) => [...chunk])).toEqual([
      [1, 2],
      [3],
    ]);
    expect(parser.queued).toBe(0);
    parser.push(bytes("b NOOP\r\n"));
    expect(parser.next()).toMatchObject({ command: { name: "NOOP" } });
  });
});

describe("mailbox commands", () => {
  it("parses SELECT and EXAMINE with CONDSTORE and QRESYNC", () => {
    expect(command("a SELECT INBOX (CONDSTORE)\r\n")).toMatchObject({
      condstore: true,
      qresync: null,
    });
    expect(
      command(
        "a EXAMINE x (QRESYNC (67890007 90060115194045000 41:211,214:541))\r\n"
      )
    ).toMatchObject({
      name: "EXAMINE",
      qresync: {
        knownUids: {
          kind: "set",
          ranges: [
            [41, 211],
            [214, 541],
          ],
        },
        modseq: Number.MAX_SAFE_INTEGER,
        seqMatch: null,
        uidValidity: 67_890_007,
      },
    });
    expect(command("a SELECT x (QRESYNC (1 2 (1:3 5:7)))\r\n")).toMatchObject({
      qresync: {
        knownUids: null,
        seqMatch: {
          msns: { ranges: [[1, 3]] },
          uids: { ranges: [[5, 7]] },
        },
      },
    });
    expect(errors("a SELECT x (QRESYNC (1 2 1:*))\r\n")).toHaveLength(1);
    expect(errors("a SELECT x (FOO)\r\n")).toHaveLength(1);
  });

  it("parses CREATE with USE, DELETE, RENAME and the subscription commands", () => {
    expect(command("a CREATE x (USE (\\Archive \\Sent))\r\n")).toMatchObject({
      mailbox: "x",
      use: ["\\Archive", "\\Sent"],
    });
    expect(command("a CREATE foo/bar\r\n")).toMatchObject({ use: null });
    expect(command("a RENAME this that\r\n")).toMatchObject({
      mailbox: "this",
      newName: "that",
    });
    for (const name of ["DELETE", "SUBSCRIBE", "UNSUBSCRIBE"]) {
      expect(command(`a ${name} "x y"\r\n`)).toMatchObject({
        mailbox: "x y",
        name,
      });
    }
  });

  it("parses LIST with selection and return options, LSUB and NAMESPACE", () => {
    expect(command('a LIST "" *\r\n')).toEqual({
      name: "LIST",
      patterns: ["*"],
      reference: "",
      returns: {
        children: false,
        specialUse: false,
        status: null,
        subscribed: false,
      },
      selection: [],
      tag: "a",
    });
    expect(
      command(
        'a LIST (SUBSCRIBED RECURSIVEMATCH) "" (% music/rock) RETURN (CHILDREN SPECIAL-USE STATUS (MESSAGES UNSEEN))\r\n'
      )
    ).toMatchObject({
      patterns: ["%", "music/rock"],
      returns: {
        children: true,
        specialUse: true,
        status: ["MESSAGES", "UNSEEN"],
      },
      selection: ["SUBSCRIBED", "RECURSIVEMATCH"],
    });
    expect(errors('a LIST (RECURSIVEMATCH) "" *\r\n')).toHaveLength(1);
    expect(command('a LSUB "" news.*\r\n')).toMatchObject({
      pattern: "news.*",
    });
    expect(command("a NAMESPACE\r\n")).toEqual({ name: "NAMESPACE", tag: "a" });
  });

  it("parses STATUS with every v1 item", () => {
    expect(
      command(
        "a STATUS x (MESSAGES UIDNEXT UIDVALIDITY UNSEEN DELETED SIZE RECENT HIGHESTMODSEQ MAILBOXID APPENDLIMIT)\r\n"
      )
    ).toMatchObject({
      items: [
        "MESSAGES",
        "UIDNEXT",
        "UIDVALIDITY",
        "UNSEEN",
        "DELETED",
        "SIZE",
        "RECENT",
        "HIGHESTMODSEQ",
        "MAILBOXID",
        "APPENDLIMIT",
      ],
    });
    expect(command("a STATUS x (DELETED-STORAGE)\r\n")).toMatchObject({
      items: ["DELETED-STORAGE"],
    });
    expect(errors("a STATUS x ()\r\n")).toHaveLength(1);
    expect(errors("a STATUS x (BOGUS)\r\n")).toHaveLength(1);
  });

  it("parses the QUOTA and ACL commands", () => {
    expect(command("a GETQUOTAROOT INBOX\r\n")).toMatchObject({
      mailbox: "INBOX",
    });
    expect(command('a GETQUOTA ""\r\n')).toMatchObject({ root: "" });
    // v1 always refuses SETQUOTA, so its limits are skipped unread.
    expect(command('a SETQUOTA "" (STORAGE 512 X-Y z)\r\n')).toEqual({
      name: "SETQUOTA",
      tag: "a",
    });
    expect(command("a SETQUOTA {1+}\r\nr ()\r\n")).toEqual({
      name: "SETQUOTA",
      tag: "a",
    });
    expect(command("a MYRIGHTS x\r\n")).toMatchObject({ name: "MYRIGHTS" });
    expect(command("a GETACL x\r\n")).toMatchObject({ name: "GETACL" });
    expect(command("a LISTRIGHTS x anyone\r\n")).toMatchObject({
      identifier: "anyone",
    });
    expect(command('a SETACL x "bob@x.org" +lrs\r\n')).toEqual({
      identifier: "bob@x.org",
      mailbox: "x",
      name: "SETACL",
      rights: "+lrs",
      tag: "a",
    });
    expect(command("a DELETEACL x bob\r\n")).toEqual({
      identifier: "bob",
      mailbox: "x",
      name: "DELETEACL",
      tag: "a",
    });
    expect(errors("a SETACL x bob\r\n")).toHaveLength(1);
  });
});

describe("APPEND", () => {
  const message = "Subject: hi\r\n\r\nhello\r\n";
  const size = message.length;

  it("hands over flags, date and size, then streams the message after the session takes it", () => {
    for (const chunk of [undefined, 1, 7]) {
      const { events } = run(
        `a APPEND Drafts (\\Seen \\Draft $Forwarded) "05-Oct-2026 10:00:00 +0200" {${size}}\r\n${message}\r\nb NOOP\r\n`,
        { chunk }
      );
      expect(events.map((e) => e.kind)).toEqual([
        "append",
        "continue",
        "appendData",
        "appendDone",
        "command",
      ]);
      expect(events[0]).toEqual({
        date: Date.UTC(2026, 9, 5, 8),
        flags: [
          { keyword: "$seen" },
          { keyword: "$draft" },
          { keyword: "$forwarded" },
        ],
        kind: "append",
        mailbox: "Drafts",
        size,
        synchronizing: true,
        tag: "a",
      });
      expect(decode((events[2] as { bytes: Uint8Array }).bytes)).toBe(message);
    }
  });

  it("asks for nothing when the session refuses a synchronizing literal", () => {
    const { events } = run(`a APPEND x {${size}}\r\nb NOOP\r\n`, {
      accept: false,
    });
    expect(events.map((e) => e.kind)).toEqual(["append", "command"]);
  });

  it("skips a refused non-synchronizing literal and its line, with no second answer", () => {
    const { events } = run(
      `a APPEND x {${size}+}\r\n${message} junk\r\nb NOOP\r\n`,
      {
        accept: false,
      }
    );
    expect(events.map((e) => e.kind)).toEqual(["append", "command"]);
    expect(events[1]).toMatchObject({ command: { tag: "b" } });
  });

  it("ignores \\Recent, which older migration tools send", () => {
    expect(
      run("a APPEND x (\\Recent \\Seen) {1}\r\n", { accept: false }).events
    ).toMatchObject([{ flags: [{ keyword: "$seen" }], kind: "append" }]);
    expect(command("a STORE 1 +FLAGS (\\RECENT)\r\n")).toMatchObject({
      flags: [],
    });
    expect(command("a STORE 1 FLAGS \\Recent $Junk\r\n")).toMatchObject({
      flags: [{ keyword: "$junk" }],
    });
  });

  it("refuses a malformed date-time", () => {
    expect(
      errors('a APPEND x "31-Feb-2026 10:00:00 +0000" {1}\r\n')
    ).toHaveLength(1);
    expect(
      errors('a APPEND x "1-Feb-2026 25:00:00 +0000" {1}\r\n')
    ).toHaveLength(1);
  });

  it("answers BAD after the data when the line does not end there", () => {
    const { events } = run(`a APPEND x {${size}}\r\n${message} (more)\r\n`);
    expect(events.map((e) => e.kind)).toEqual([
      "append",
      "continue",
      "appendData",
      "bad",
    ]);
  });
});

describe("IDLE", () => {
  it("reads DONE after IDLE, in any case", () => {
    expect(run("a IDLE\r\ndone\r\n").events).toEqual([
      { command: { name: "IDLE", tag: "a" }, kind: "command" },
      { kind: "done", tag: "a" },
    ]);
  });

  it("answers anything but DONE with BAD on the IDLE's tag", () => {
    expect(run("a IDLE\r\nb NOOP\r\n").events[1]).toMatchObject({
      kind: "bad",
      tag: "a",
    });
  });
});

describe("selected-state commands", () => {
  it("parses CHECK, CLOSE, UNSELECT, EXPUNGE and UID EXPUNGE", () => {
    expect(command("a CLOSE\r\n")).toEqual({ name: "CLOSE", tag: "a" });
    expect(command("a UNSELECT\r\n")).toEqual({ name: "UNSELECT", tag: "a" });
    expect(command("a CHECK\r\n")).toEqual({ name: "CHECK", tag: "a" });
    expect(command("a EXPUNGE\r\n")).toEqual({
      name: "EXPUNGE",
      tag: "a",
      uids: null,
    });
    expect(command("a UID EXPUNGE 3000:3002\r\n")).toMatchObject({
      uids: { ranges: [[3000, 3002]] },
    });
    expect(errors("a UID NOOP\r\n")).toHaveLength(1);
  });

  it("parses COPY and MOVE by sequence number and by UID", () => {
    expect(command("a COPY 2:4 meeting\r\n")).toEqual({
      mailbox: "meeting",
      name: "COPY",
      set: { kind: "set", ranges: [[2, 4]] },
      tag: "a",
      uid: false,
    });
    expect(command("a UID MOVE 42:69 foo\r\n")).toMatchObject({
      name: "MOVE",
      uid: true,
    });
    expect(command('a COPY $ "Other Messages"\r\n')).toMatchObject({
      set: { kind: "saved" },
    });
  });

  it("parses STORE in all three forms, SILENT and UNCHANGEDSINCE", () => {
    expect(command("a STORE 2:4 +FLAGS (\\Deleted)\r\n")).toEqual({
      flags: [{ deleted: true }],
      name: "STORE",
      operation: "add",
      set: { kind: "set", ranges: [[2, 4]] },
      silent: false,
      tag: "a",
      uid: false,
      unchangedSince: null,
    });
    expect(
      command(
        "a UID STORE 6,4,8 (UNCHANGEDSINCE 12121230045) -FLAGS.SILENT $Junk \\SEEN\r\n"
      )
    ).toMatchObject({
      flags: [{ keyword: "$junk" }, { keyword: "$seen" }],
      operation: "remove",
      silent: true,
      uid: true,
      unchangedSince: 12_121_230_045,
    });
    expect(command("a STORE 12 (UNCHANGEDSINCE 0) FLAGS ()\r\n")).toMatchObject(
      {
        flags: [],
        operation: "replace",
        unchangedSince: 0,
      }
    );
    expect(errors("a STORE 1 +FLAGS (\\Unknown)\r\n")).toHaveLength(1);
    expect(errors("a STORE 1 X-FLAGS (a)\r\n")).toHaveLength(1);
  });
});

describe("FETCH", () => {
  it("expands the macros", () => {
    expect(command("a FETCH 1 FAST\r\n")).toMatchObject({
      items: [
        { kind: "FLAGS" },
        { kind: "INTERNALDATE" },
        { kind: "RFC822.SIZE" },
      ],
    });
    expect(command("a FETCH 1 full\r\n")).toMatchObject({
      items: [
        { kind: "FLAGS" },
        { kind: "INTERNALDATE" },
        { kind: "RFC822.SIZE" },
        { kind: "ENVELOPE" },
        { kind: "BODY" },
      ],
    });
    expect(errors("a FETCH 1 (ALL)\r\n")).toHaveLength(1);
  });

  it("parses every simple item, sections, partials and BINARY", () => {
    expect(
      command(
        "a UID FETCH 1:* (UID FLAGS MODSEQ INTERNALDATE RFC822.SIZE ENVELOPE BODYSTRUCTURE BODY EMAILID THREADID RFC822 RFC822.HEADER RFC822.TEXT)\r\n"
      ).name
    ).toBe("FETCH");
    expect(
      command(
        "a FETCH 1 (BODY[] BODY.PEEK[1.2.MIME] BODY[3.HEADER.FIELDS.NOT (Received)]<10.20> BODY[TEXT] BINARY.PEEK[1]<0.5> BINARY.SIZE[2])\r\n"
      )
    ).toMatchObject({
      items: [
        {
          kind: "BODY[]",
          partial: null,
          peek: false,
          section: { part: [], text: null },
        },
        {
          kind: "BODY[]",
          peek: true,
          section: { part: [1, 2], text: { kind: "MIME" } },
        },
        {
          kind: "BODY[]",
          partial: { length: 20, offset: 10 },
          section: {
            part: [3],
            text: { fields: ["Received"], kind: "HEADER.FIELDS", not: true },
          },
        },
        { kind: "BODY[]", section: { part: [], text: { kind: "TEXT" } } },
        {
          kind: "BINARY",
          part: [1],
          partial: { length: 5, offset: 0 },
          peek: true,
        },
        { kind: "BINARY.SIZE", part: [2] },
      ],
    });
  });

  it("refuses malformed sections", () => {
    for (const item of [
      "BODY[MIME]",
      "BODY[0]",
      "BODY[1.]",
      "BODY[01]",
      "BODY[1..2]",
      "BODY[HEADER.FIELDS]",
      "BODY[HEADER.FIELDS ()]",
      'BODY[HEADER.FIELDS ("a:b")]',
      "BINARY[TEXT]",
      "BODY[]<5.0>",
      "BOGUS",
    ]) {
      expect(errors(`a FETCH 1 (${item})\r\n`), item).toHaveLength(1);
    }
  });

  it("parses PREVIEW and its LAZY modifier (RFC 8970), in a list and alone", () => {
    expect(
      command("a FETCH 1:4 (ENVELOPE PREVIEW (LAZY) PREVIEW UID)\r\n")
    ).toMatchObject({
      items: [
        { kind: "ENVELOPE" },
        { kind: "PREVIEW", lazy: true },
        { kind: "PREVIEW", lazy: false },
        { kind: "UID" },
      ],
    });
    expect(command("a FETCH 1 (preview (lazy))\r\n")).toMatchObject({
      items: [{ kind: "PREVIEW", lazy: true }],
    });
    expect(command("a FETCH 1 PREVIEW\r\n")).toMatchObject({
      changedSince: null,
      items: [{ kind: "PREVIEW", lazy: false }],
    });
    expect(command("a FETCH 1 PREVIEW (LAZY)\r\n")).toMatchObject({
      changedSince: null,
      items: [{ kind: "PREVIEW", lazy: true }],
    });
    expect(
      command("a UID FETCH 1 PREVIEW (LAZY) (CHANGEDSINCE 3 VANISHED)\r\n")
    ).toMatchObject({
      changedSince: 3,
      items: [{ kind: "PREVIEW", lazy: true }],
      vanished: true,
    });
    expect(command("a FETCH 1 PREVIEW (CHANGEDSINCE 3)\r\n")).toMatchObject({
      changedSince: 3,
      items: [{ kind: "PREVIEW", lazy: false }],
    });
    for (const bad of [
      "a FETCH 1 (PREVIEW ())\r\n",
      "a FETCH 1 (PREVIEW (EAGER))\r\n",
      "a FETCH 1 (UID (LAZY))\r\n",
      "a FETCH 1 (PREVIEW (LAZY) (LAZY))\r\n",
      "a FETCH 1 FLAGS (LAZY)\r\n",
      "a FETCH 1 PREVIEW (CHANGEDSINCE 3) (LAZY)\r\n",
    ]) {
      expect(errors(bad), bad).toHaveLength(1);
    }
  });

  it("parses CHANGEDSINCE and VANISHED, which needs UID FETCH and CHANGEDSINCE", () => {
    expect(
      command("a UID FETCH 300:500 (FLAGS) (CHANGEDSINCE 12345 VANISHED)\r\n")
    ).toMatchObject({ changedSince: 12_345, vanished: true });
    expect(command("a FETCH 1:3 (MODSEQ) (CHANGEDSINCE 1)\r\n")).toMatchObject({
      changedSince: 1,
      vanished: false,
    });
    expect(
      errors("a FETCH 1 (FLAGS) (CHANGEDSINCE 1 VANISHED)\r\n")
    ).toHaveLength(1);
    expect(errors("a UID FETCH 1 (FLAGS) (VANISHED)\r\n")).toHaveLength(1);
    expect(errors("a UID FETCH 1 (FLAGS) (CHANGEDSINCE 0)\r\n")).toHaveLength(
      1
    );
  });

  it("holds a 63-bit mod-sequence at 2^53 - 1 and refuses one past 2^63 - 1", () => {
    expect(
      command("a FETCH 1 (FLAGS) (CHANGEDSINCE 9223372036854775807)\r\n")
    ).toMatchObject({ changedSince: Number.MAX_SAFE_INTEGER });
    expect(
      errors("a FETCH 1 (FLAGS) (CHANGEDSINCE 9223372036854775808)\r\n")
    ).toHaveLength(1);
  });
});

describe("SEARCH", () => {
  it("parses every v1 key", () => {
    const keys =
      'ALL ANSWERED BCC a BEFORE 1-Feb-1994 BODY b CC c DELETED DRAFT FLAGGED FROM d HEADER X-Foo e KEYWORD $Junk LARGER 10 NEW NOT SEEN OLD ON "02-Mar-2001" OR SEEN UNSEEN RECENT SEEN SENTBEFORE 1-Jan-2000 SENTON 1-Jan-2000 SENTSINCE 1-Jan-2000 SINCE 1-Jan-2000 SMALLER 5 SUBJECT f TEXT g TO h UID 1:* UNANSWERED UNDELETED UNDRAFT UNFLAGGED UNKEYWORD Work UNSEEN 1,3:5 MODSEQ 5 EMAILID M6d99ac3275bb4e THREADID T64b478a75b7ea9';
    const parsed = command(`a SEARCH ${keys}\r\n`);
    expect(parsed).toMatchObject({ charset: null, returns: null, uid: false });
    const { key } = parsed as { key: { keys: { kind: string }[] } };
    expect(key.keys.map((k) => k.kind)).toEqual([
      "ALL",
      "ANSWERED",
      "BCC",
      "BEFORE",
      "BODY",
      "CC",
      "DELETED",
      "DRAFT",
      "FLAGGED",
      "FROM",
      "HEADER",
      "KEYWORD",
      "LARGER",
      "NEW",
      "NOT",
      "OLD",
      "ON",
      "OR",
      "RECENT",
      "SEEN",
      "SENTBEFORE",
      "SENTON",
      "SENTSINCE",
      "SINCE",
      "SMALLER",
      "SUBJECT",
      "TEXT",
      "TO",
      "UID",
      "UNANSWERED",
      "UNDELETED",
      "UNDRAFT",
      "UNFLAGGED",
      "UNKEYWORD",
      "UNSEEN",
      "SEQUENCE",
      "MODSEQ",
      "EMAILID",
      "THREADID",
    ]);
    expect(key.keys[3]).toEqual({ date: Date.UTC(1994, 1, 1), kind: "BEFORE" });
    expect(key.keys[11]).toEqual({ keyword: "$junk", kind: "KEYWORD" });
    expect(key.keys[16]).toEqual({ date: Date.UTC(2001, 2, 2), kind: "ON" });
  });

  it("parses RETURN options, CHARSET and nesting", () => {
    expect(command("a SEARCH RETURN () FLAGGED\r\n")).toMatchObject({
      key: { kind: "FLAGGED" },
      returns: [],
    });
    expect(
      command(
        "a UID SEARCH RETURN (MIN MAX COUNT ALL SAVE) CHARSET UTF-8 (OR $ 1,3000:3021) TEXT x\r\n"
      )
    ).toMatchObject({
      charset: "utf-8",
      key: {
        keys: [
          {
            keys: [
              {
                kind: "OR",
                left: { kind: "SEQUENCE", set: { kind: "saved" } },
                right: { kind: "SEQUENCE" },
              },
            ],
            kind: "AND",
          },
          { kind: "TEXT", value: "x" },
        ],
        kind: "AND",
      },
      returns: ["MIN", "MAX", "COUNT", "ALL", "SAVE"],
      uid: true,
    });
    expect(
      command('a SEARCH MODSEQ "/flags/\\\\draft" all 620162338\r\n')
    ).toMatchObject({
      key: { kind: "MODSEQ", modseq: 620_162_338 },
    });
  });

  it("refuses unknown keys, bad dates, invalid object ids and keywords", () => {
    for (const keys of [
      "BOGUS",
      "BEFORE 30-Feb-2000",
      "BEFORE 1-Foo-2000",
      "EMAILID a.b",
      "KEYWORD \\Seen",
      "SEEN)",
      "OR SEEN",
      "RETURN (FOO) ALL",
      "MODSEQ x",
    ]) {
      expect(errors(`a SEARCH ${keys}\r\n`), keys).toHaveLength(1);
    }
  });
});

describe("SORT and THREAD", () => {
  it("parses SORT's criteria, REVERSE, the charset and the search keys", () => {
    expect(
      command(
        "a SORT (SUBJECT REVERSE date displayFrom) UTF-8 SINCE 1-Feb-1994 UNSEEN\r\n"
      )
    ).toEqual({
      charset: "utf-8",
      criteria: [
        { key: "SUBJECT", reverse: false },
        { key: "DATE", reverse: true },
        { key: "DISPLAYFROM", reverse: false },
      ],
      key: {
        keys: [
          { date: Date.UTC(1994, 1, 1), kind: "SINCE" },
          { kind: "UNSEEN" },
        ],
        kind: "AND",
      },
      name: "SORT",
      returns: null,
      tag: "a",
      uid: false,
    });
    expect(
      command('a UID SORT RETURN () (ARRIVAL) "us-ascii" 1:*\r\n')
    ).toMatchObject({ charset: "us-ascii", returns: [], uid: true });
    expect(
      command(
        "a SORT RETURN (MIN MAX COUNT ALL) (SIZE CC TO FROM DISPLAYTO) KOI8-R ALL\r\n"
      )
    ).toMatchObject({
      charset: "koi8-r",
      returns: ["MIN", "MAX", "COUNT", "ALL"],
    });
  });

  it("parses THREAD's algorithm, charset and keys", () => {
    expect(command("a THREAD references US-ASCII ALL\r\n")).toEqual({
      algorithm: "REFERENCES",
      charset: "us-ascii",
      key: { kind: "ALL" },
      name: "THREAD",
      tag: "a",
      uid: false,
    });
    expect(
      command("a UID THREAD ORDEREDSUBJECT UTF-8 SUBJECT x\r\n")
    ).toMatchObject({ algorithm: "ORDEREDSUBJECT", uid: true });
  });

  it("refuses what the grammar does not allow", () => {
    for (const line of [
      "a SORT () UTF-8 ALL",
      "a SORT (SUBJECT) ALL",
      "a SORT (SUBJECT) UTF-8",
      "a SORT (REVERSE) UTF-8 ALL",
      "a SORT (REVERSE REVERSE DATE) UTF-8 ALL",
      "a SORT (THREAD) UTF-8 ALL",
      "a SORT RETURN (SAVE) (DATE) UTF-8 ALL",
      "a SORT RETURN (PARTIAL 1:5) (DATE) UTF-8 ALL",
      "a SORT DATE UTF-8 ALL",
      "a THREAD XYZZY UTF-8 ALL",
      "a THREAD REFERENCES ALL",
      "a THREAD (REFERENCES) UTF-8 ALL",
    ]) {
      expect(errors(`${line}\r\n`), line).toHaveLength(1);
    }
  });
});

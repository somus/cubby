import { describe, expect, it } from "vitest";

import {
  ResponseWriter,
  continuation,
  esearchResponse,
  fetchItemName,
  formatDateTime,
  orderedRanges,
  statusResponse,
  threadResponse,
  vanishedResponse,
} from "../src/index";
import type { ThreadNode } from "../src/index";
import { command, decode } from "./helpers";

const text = (writer: ResponseWriter): string => decode(writer.take());

describe("buffered bytes", () => {
  it("bounds multibyte text and raw bytes, then resets for reuse", () => {
    const w = new ResponseWriter(true);
    w.untagged()
      .string("é💌")
      .literal(new Uint8Array([0xff, 0]))
      .end();

    const bound = w.bufferedBytesUpperBound;
    expect(w.take().length).toBeLessThanOrEqual(bound);
    expect(w.bufferedBytesUpperBound).toBe(0);

    w.untagged().atom("OK").end();
    expect(w.bufferedBytesUpperBound).toBeGreaterThan(0);
    expect(text(w)).toBe("* OK\r\n");
    expect(w.bufferedBytesUpperBound).toBe(0);
  });
});

describe("the literal rule", () => {
  it("quotes plain strings and sends the rest as literals", () => {
    const w = new ResponseWriter();
    w.untagged()
      .atom("X")
      .string("plain text")
      .string('a"b')
      .string("a\\b")
      .string("line\r\nbreak")
      .string("café")
      .end();
    expect(text(w)).toBe(
      '* X "plain text" {3}\r\na"b {3}\r\na\\b {11}\r\nline\r\nbreak {5}\r\ncafé\r\n'
    );
  });

  it("quotes UTF-8 once it is enabled, but never raw 8-bit bytes", () => {
    const w = new ResponseWriter(true);
    w.untagged()
      .string("café")
      .string(new Uint8Array([0xe9]))
      .end();
    expect(w.take()).toEqual(
      new Uint8Array([
        ...new TextEncoder().encode('* "café" {1}\r\n'),
        0xe9,
        0x0d,
        0x0a,
      ])
    );
  });

  it("sends a value holding NUL as its RFC 2047 encoded form", () => {
    const w = new ResponseWriter();
    w.untagged().string("a\0b").end();
    expect(text(w)).toBe('* "=?utf-8?b?YQBi?="\r\n');
  });

  it("writes NIL for a null nstring and literals for body bytes", () => {
    const w = new ResponseWriter();
    w.untagged();
    w.nstring(null);
    w.literal(new Uint8Array([0x41, 0x0d, 0x0a])).end();
    expect(text(w)).toBe("* NIL {3}\r\nA\r\n\r\n");
  });
});

describe("status responses and codes", () => {
  it("writes tagged and untagged status lines with response codes", () => {
    const w = new ResponseWriter();
    statusResponse(w, "a1", "OK", { code: "READ-WRITE" }, "SELECT completed");
    statusResponse(
      w,
      null,
      "OK",
      { code: "UIDVALIDITY", value: 3_857_529_045 },
      "UIDs valid"
    );
    statusResponse(
      w,
      null,
      "OK",
      { code: "PERMANENTFLAGS", flags: ["\\Deleted", "\\Seen", "\\*"] },
      "Limited"
    );
    statusResponse(w, "a2", "NO", { code: "TRYCREATE" }, "No such mailbox");
    statusResponse(w, null, "BYE", { code: "UNAVAILABLE" }, "Server updated");
    expect(text(w)).toBe(
      [
        "a1 OK [READ-WRITE] SELECT completed",
        "* OK [UIDVALIDITY 3857529045] UIDs valid",
        "* OK [PERMANENTFLAGS (\\Deleted \\Seen \\*)] Limited",
        "a2 NO [TRYCREATE] No such mailbox",
        "* BYE [UNAVAILABLE] Server updated",
        "",
      ].join("\r\n")
    );
  });

  it("writes APPENDUID, COPYUID in order, MODIFIED, CAPABILITY and MAILBOXID", () => {
    const w = new ResponseWriter();
    statusResponse(
      w,
      "a",
      "OK",
      { code: "APPENDUID", uidValidity: 38_505, uids: [[38_505, 38_505]] },
      "done"
    );
    statusResponse(
      w,
      "b",
      "OK",
      {
        code: "COPYUID",
        destination: [3956, 3957, 3955],
        source: [304, 305, 319],
        uidValidity: 38_505,
      },
      "done"
    );
    statusResponse(
      w,
      "c",
      "OK",
      {
        code: "MODIFIED",
        set: [
          [7, 7],
          [9, 9],
        ],
      },
      "Conditional STORE failed"
    );
    statusResponse(
      w,
      null,
      "OK",
      { capabilities: ["IMAP4rev1", "IDLE"], code: "CAPABILITY" },
      "ready"
    );
    statusResponse(
      w,
      "d",
      "OK",
      { code: "MAILBOXID", id: "F2212ea87-6097" },
      "Completed"
    );
    expect(text(w)).toBe(
      [
        "a OK [APPENDUID 38505 38505] done",
        "b OK [COPYUID 38505 304:305,319 3956:3957,3955] done",
        "c OK [MODIFIED 7,9] Conditional STORE failed",
        "* OK [CAPABILITY IMAP4rev1 IDLE] ready",
        "d OK [MAILBOXID (F2212ea87-6097)] Completed",
        "",
      ].join("\r\n")
    );
  });

  it("keeps response text to printable ASCII on one line", () => {
    const w = new ResponseWriter();
    statusResponse(w, "a", "NO", null, "bad\r\n* BYE x");
    continuation(w, "Ready\r\n");
    expect(text(w)).toBe("a NO bad??* BYE x\r\n+ Ready??\r\n");
  });

  it("never ends response text like a literal's size", () => {
    const w = new ResponseWriter();
    statusResponse(w, null, "NO", null, "No such mailbox {5}");
    statusResponse(w, "a", "OK", null, "{5} done");
    continuation(w, "{0}");
    expect(text(w)).toBe(
      "* NO No such mailbox {5?\r\na OK {5} done\r\n+ {0?\r\n"
    );
  });

  it("writes an empty challenge as a bare `+ `, as AUTHENTICATE PLAIN needs", () => {
    const w = new ResponseWriter();
    continuation(w, "");
    expect(text(w)).toBe("+ \r\n");
  });
});

describe("FETCH primitives", () => {
  it("names section items as a response does", () => {
    const fetched = command(
      'a FETCH 1 (BODY.PEEK[HEADER.FIELDS (date From "x(y)")]<0.100> BODY[1.2.MIME] BINARY.PEEK[1]<5.6> BINARY.SIZE[2] RFC822.SIZE BODY[])\r\n'
    );
    if (fetched.name !== "FETCH") {
      throw new Error("not FETCH");
    }
    expect(fetched.items.map(fetchItemName)).toEqual([
      'BODY[HEADER.FIELDS (DATE FROM "X(Y)")]<0>',
      "BODY[1.2.MIME]",
      "BINARY[1]<5>",
      "BINARY.SIZE[2]",
      "RFC822.SIZE",
      "BODY[]",
    ]);
  });

  it("renders INTERNALDATE in UTC", () => {
    expect(formatDateTime(Date.UTC(1996, 6, 17, 2, 44, 25))).toBe(
      "17-Jul-1996 02:44:25 +0000"
    );
  });

  it("pads a year below 1000 to four digits", () => {
    const year2 = new Date(0);
    year2.setUTCFullYear(2);
    expect(formatDateTime(year2.getTime())).toBe("01-Jan-0002 00:00:00 +0000");
  });

  it("composes a FETCH response", () => {
    const w = new ResponseWriter();
    w.untagged()
      .number(12)
      .atom("FETCH")
      .open()
      .atom("UID")
      .number(4827)
      .atom("FLAGS")
      .atoms(["\\Seen", "$Forwarded"])
      .atom("MODSEQ")
      .open()
      .number(65_402)
      .close()
      .atom("INTERNALDATE")
      .string(formatDateTime(0))
      .atom("BODY[TEXT]")
      .literalHeader(5)
      .end();
    expect(text(w)).toBe(
      '* 12 FETCH (UID 4827 FLAGS (\\Seen $Forwarded) MODSEQ (65402) INTERNALDATE "01-Jan-1970 00:00:00 +0000" BODY[TEXT] {5}\r\n\r\n'
    );
  });

  it("a literal8 header for BINARY, and UTF-8 quoted once enabled", () => {
    const w = new ResponseWriter();
    w.untagged().atom("BINARY[1]").literalHeader(3, true).end();
    w.untagged().string("é").end();
    w.utf8 = true;
    w.untagged().string("é").end();
    expect(text(w)).toBe('* BINARY[1] ~{3}\r\n\r\n* {2}\r\né\r\n* "é"\r\n');
  });
});

describe("empty sets", () => {
  it("refuse to render, since no set in the grammar may be empty", () => {
    const w = new ResponseWriter();
    expect(() => vanishedResponse(w, [], true)).toThrow("empty set");
    expect(() =>
      statusResponse(w, "a", "OK", { code: "MODIFIED", set: [] }, "x")
    ).toThrow("empty set");
    expect(() =>
      statusResponse(
        w,
        "a",
        "OK",
        { code: "APPENDUID", uidValidity: 5, uids: [] },
        "x"
      )
    ).toThrow("empty set");
    expect(() =>
      statusResponse(
        w,
        "a",
        "OK",
        { code: "COPYUID", destination: [], source: [], uidValidity: 5 },
        "x"
      )
    ).toThrow("empty set");
  });
});

describe("ESEARCH and VANISHED", () => {
  it("writes ESEARCH with only the items asked for (RFC 4731 examples)", () => {
    const w = new ResponseWriter();
    esearchResponse(w, { count: 3, min: 2, tag: "A282", uid: false });
    esearchResponse(w, {
      all: [
        [2, 2],
        [10, 15],
        [21, 21],
      ],
      tag: "A283",
      uid: false,
    });
    esearchResponse(w, { max: 3800, min: 7, tag: "A285", uid: true });
    esearchResponse(w, { all: [], tag: "A284", uid: false });
    esearchResponse(w, {
      all: [[1, 3]],
      modseq: 917_162_500,
      tag: "a",
      uid: false,
    });
    expect(text(w)).toBe(
      [
        '* ESEARCH (TAG "A282") MIN 2 COUNT 3',
        '* ESEARCH (TAG "A283") ALL 2,10:15,21',
        '* ESEARCH (TAG "A285") UID MIN 7 MAX 3800',
        '* ESEARCH (TAG "A284")',
        '* ESEARCH (TAG "a") ALL 1:3 MODSEQ 917162500',
        "",
      ].join("\r\n")
    );
  });

  it("writes VANISHED with and without EARLIER (RFC 7162 §3.2.10)", () => {
    const w = new ResponseWriter();
    vanishedResponse(
      w,
      [
        [300, 310],
        [405, 405],
        [411, 411],
      ],
      true
    );
    vanishedResponse(
      w,
      [
        [405, 407],
        [410, 410],
      ],
      false
    );
    expect(text(w)).toBe(
      "* VANISHED (EARLIER) 300:310,405,411\r\n* VANISHED 405:407,410\r\n"
    );
  });
});

/**
 * A THREAD response's threads as trees, read by the RFC 5256 §5 grammar: `thread-members` are a
 * chain of numbers that may end in `thread-nested`, and a list that opens with `(` is a dummy.
 */
const readThreads = (source: string): ThreadNode[] => {
  let i = 0;
  /** One list: its chain of numbers, the last holding the nested lists; a dummy without numbers. */
  const list = (): ThreadNode => {
    i += 1;
    const head = { children: [] as ThreadNode[], n: null as number | null };
    let tail = head;
    while (/\d/u.test(source[i] ?? "")) {
      const digits = /^\d+/u.exec(source.slice(i))?.[0] ?? "";
      i += digits.length;
      const node = { children: [] as ThreadNode[], n: Number(digits) };
      tail.children.push(node);
      tail = node;
      if (source[i] === " ") {
        i += 1;
      }
    }
    while (source[i] === "(") {
      tail.children.push(list());
    }
    expect(source[i]).toBe(")");
    i += 1;
    return tail === head ? head : (head.children[0] as ThreadNode);
  };
  const threads: ThreadNode[] = [];
  while (source[i] === "(") {
    threads.push(list());
  }
  expect(i).toBe(source.length);
  return threads;
};

describe("SORT and THREAD", () => {
  it("writes THREAD's nesting as the RFC 5256 examples, reading back to the same trees", () => {
    for (const threads of [
      "(2)(3 6 (4 23)(44 7 96))",
      "((3)(5))",
      "(166)(167)(168)(169)(172)((170)(179))(171)(173)((174)(175)(176)(178)(181)(180))((177)(183)(182)(188 (184)(189))(185 186)(187))(190)(191)(192)(193)((194)(195 196))(197 198)(199)(200 202)(201)(203)(204)(205 206 207)(208)",
      "(1)(2 (7)(12)(13))(3 (5)(11))(4)(6)(8)(9 10)(14)(15)",
    ]) {
      const w = new ResponseWriter();
      threadResponse(w, readThreads(threads));
      expect(text(w)).toBe(`* THREAD ${threads}\r\n`);
    }
    const w = new ResponseWriter();
    threadResponse(w, []);
    expect(text(w)).toBe("* THREAD\r\n");
  });

  it("keeps an extended SORT's order in its set, as ascending runs (RFC 5267 §3.2)", () => {
    const w = new ResponseWriter();
    esearchResponse(w, {
      all: orderedRanges([23_765, 23_764, 23_763, 23_761, 1, 2, 3, 7]),
      tag: "E01",
      uid: true,
    });
    expect(text(w)).toBe(
      '* ESEARCH (TAG "E01") UID ALL 23765,23764,23763,23761,1:3,7\r\n'
    );
  });
});

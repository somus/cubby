import { describe, expect, it } from "vitest";

import type { CommandNode, StringListNode } from "../src/index";
import { parse } from "../src/index";

const parseOk = (source: string) => {
  const result = parse(source);
  if (result.isErr()) {
    throw new Error(result.error.description);
  }
  return result.value;
};

const parseErr = (source: string) => {
  const result = parse(source);
  if (result.isOk()) {
    throw new Error("expected a parse error");
  }
  return result.error;
};

const firstArg = (command: CommandNode | undefined) => command?.arguments[0];

describe("lexer and parser", () => {
  it("builds commands, tests, blocks and positions", () => {
    const script = parseOk(
      'require "fileinto";\nif anyof (true, header :is "a" "b") {\n  fileinto "x";\n} else { keep; }'
    );
    expect(script.commands.map((c) => c.name)).toEqual([
      "require",
      "if",
      "else",
    ]);
    const [, ifNode] = script.commands;
    expect(ifNode).toMatchObject({ column: 1, line: 2, testList: false });
    const anyof = ifNode?.tests[0];
    expect(anyof).toMatchObject({
      column: 4,
      line: 2,
      name: "anyof",
      testList: true,
    });
    expect(anyof?.tests[1]).toMatchObject({ column: 17, name: "header" });
    expect(anyof?.tests[1]?.arguments[0]).toMatchObject({
      column: 24,
      kind: "tag",
      name: "is",
    });
    expect(ifNode?.block?.[0]).toMatchObject({
      column: 3,
      line: 3,
      name: "fileinto",
    });
  });

  it("reads numbers with K, M and G quantifiers", () => {
    const script = parseOk(
      "size :over 10K; size :over 2m; size :over 1G; size :over 7;"
    );
    expect(
      script.commands.map((c) => firstArg(c) && c.arguments[1])
    ).toMatchObject([
      { value: 10_240 },
      { value: 2_097_152 },
      { value: 1_073_741_824 },
      { value: 7 },
    ]);
  });

  it("handles quoted-string escapes and keeps line breaks as CRLF", () => {
    const script = parseOk('x "a\\"b\\\\c\\d" "line1\nline2";');
    const [first, second] = (script.commands[0]?.arguments ??
      []) as StringListNode[];
    expect(first?.items[0]?.value).toBe('a"b\\cd');
    expect(second?.items[0]?.value).toBe("line1\r\nline2");
  });

  it("reads multi-line strings with dot-stuffing and a trailing comment", () => {
    const script = parseOk("x text: # note\r\nHello\r\n..dot\r\n.\r\n;");
    const arg = firstArg(script.commands[0]) as StringListNode;
    expect(arg.items[0]?.value).toBe("Hello\r\n.dot\r\n");
  });

  it("skips hash and bracket comments", () => {
    const script = parseOk("# one\n/* two\nlines */ keep; /**/ stop; # end");
    expect(script.commands.map((c) => c.name)).toEqual(["keep", "stop"]);
  });

  it("reads string lists and case-folds identifiers and tags", () => {
    const script = parseOk('IF HEADER :CONTAINS ["A", "B"] "c" { KEEP; }');
    const test = script.commands[0]?.tests[0];
    expect(script.commands[0]?.name).toBe("if");
    expect(test?.name).toBe("header");
    expect(test?.arguments[0]).toMatchObject({ name: "contains" });
    expect(
      (test?.arguments[1] as StringListNode | undefined)?.items.map(
        (i) => i.value
      )
    ).toEqual(["A", "B"]);
  });

  it.each([
    ["keep", 1, 5, '";" or "{"'],
    ['keep;\nfileinto "x"', 2, 13, '";" or "{"'],
    ["if true { keep;", 1, 16, '"}"'],
    ['x "abc', 1, 3, "unterminated string"],
    ["/* open", 1, 1, "unterminated bracket comment"],
    ["x text:\nno end", 1, 3, "unterminated multi-line string"],
    ["x @;", 1, 3, "unexpected character"],
    ['x ["a" "b"];', 1, 8, '"," or "]"'],
    ["x 12abc;", 1, 5, "invalid number"],
    ["x : ;", 1, 3, "tag name"],
    ["anyof (true;", 1, 12, '"," or ")"'],
    ["}", 1, 1, "unexpected"],
    ["x 99999999999999999999;", 1, 3, "too large"],
  ])("reports %j at %i:%i", (source, line, column, message) => {
    const error = parseErr(source);
    expect(error._tag).toBe("invalidSieve");
    expect({ column: error.column, line: error.line }).toEqual({
      column,
      line,
    });
    expect(error.description).toContain(message);
  });

  it("refuses deeply nested tests without exhausting the stack", () => {
    const deep = `if ${"not ".repeat(5000)} true {}`;
    expect(parseErr(deep).description).toContain("nested deeper");
  });

  it("refuses scripts over 64 KB before parsing", () => {
    const error = parseErr(`# ${"x".repeat(65_536)}`);
    expect(error).toMatchObject({ column: 1, line: 1 });
    expect(error.description).toContain("65536");
  });
});

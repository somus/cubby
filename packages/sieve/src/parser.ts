import { Result } from "@cubby/result";

import type {
  ArgumentNode,
  CommandNode,
  ScriptNode,
  StringNode,
  TestNode,
} from "./ast";
import { InvalidSieve, invalidSieve } from "./errors";
import { tokenize } from "./lexer";
import type { Token } from "./lexer";
import { LIMITS } from "./limits";

const describe = (token: Token): string => {
  switch (token.type) {
    case "eof": {
      return "end of script";
    }
    case "identifier": {
      return `identifier "${token.value}"`;
    }
    case "tag": {
      return `tag ":${token.value}"`;
    }
    case "number": {
      return `number ${token.value}`;
    }
    case "string": {
      return "string";
    }
    default: {
      return `"${token.type}"`;
    }
  }
};

/** Thrown inside the recursive descent and returned from `parse` as a Result. */
const fail = (at: Token, message: string): never => {
  throw invalidSieve(at, message);
};

const stringNode = (token: Token & { type: "string" }): StringNode => ({
  column: token.column,
  kind: "string",
  line: token.line,
  value: token.value,
});

/** Recursive descent over the RFC 5228 §8.2 grammar. */
class Parser {
  private readonly tokens: Token[];
  private index = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  script(): ScriptNode {
    const commands = this.commands(0);
    const token = this.peek();
    if (token.type !== "eof") {
      fail(token, `unexpected ${describe(token)}`);
    }
    return { commands, kind: "script" };
  }

  private peek(): Token {
    const token = this.tokens[this.index];
    if (!token) {
      throw new Error("sieve parser ran past the end-of-script token");
    }
    return token;
  }

  private take(): Token {
    const token = this.peek();
    if (token.type !== "eof") {
      this.index += 1;
    }
    return token;
  }

  private commands(depth: number): CommandNode[] {
    const out: CommandNode[] = [];
    while (this.peek().type === "identifier") {
      out.push(this.command(depth));
    }
    return out;
  }

  private command(depth: number): CommandNode {
    const name = this.take();
    if (name.type !== "identifier") {
      return fail(name, `expected a command, found ${describe(name)}`);
    }
    const { arguments: args, tests, testList } = this.arguments(0);
    const end = this.take();
    let block: CommandNode[] | null = null;
    if (end.type === "{") {
      if (depth + 1 > LIMITS.maxNestingDepth) {
        fail(end, `blocks nested deeper than ${LIMITS.maxNestingDepth} levels`);
      }
      block = this.commands(depth + 1);
      const close = this.take();
      if (close.type !== "}") {
        fail(close, `expected "}", found ${describe(close)}`);
      }
    } else if (end.type !== ";") {
      fail(end, `expected ";" or "{", found ${describe(end)}`);
    }
    return {
      arguments: args,
      block,
      column: name.column,
      kind: "command",
      line: name.line,
      name: name.value.toLowerCase(),
      testList,
      tests,
    };
  }

  private arguments(testDepth: number): {
    arguments: ArgumentNode[];
    tests: TestNode[];
    testList: boolean;
  } {
    const args: ArgumentNode[] = [];
    for (;;) {
      const token = this.peek();
      if (token.type === "string") {
        this.take();
        args.push({
          bracketed: false,
          column: token.column,
          items: [stringNode(token)],
          kind: "stringList",
          line: token.line,
        });
      } else if (token.type === "[") {
        args.push(this.stringList());
      } else if (token.type === "number") {
        this.take();
        args.push({
          column: token.column,
          kind: "number",
          line: token.line,
          value: token.value,
        });
      } else if (token.type === "tag") {
        this.take();
        args.push({
          column: token.column,
          kind: "tag",
          line: token.line,
          name: token.value.toLowerCase(),
        });
      } else {
        break;
      }
    }
    const next = this.peek();
    if (next.type === "identifier") {
      return {
        arguments: args,
        testList: false,
        tests: [this.test(testDepth + 1)],
      };
    }
    if (next.type === "(") {
      return {
        arguments: args,
        testList: true,
        tests: this.testList(testDepth + 1),
      };
    }
    return { arguments: args, testList: false, tests: [] };
  }

  private stringList(): ArgumentNode {
    const open = this.take();
    const items: StringNode[] = [];
    for (;;) {
      const token = this.take();
      if (token.type !== "string") {
        return fail(token, `expected a string, found ${describe(token)}`);
      }
      items.push(stringNode(token));
      const separator = this.take();
      if (separator.type === "]") {
        break;
      }
      if (separator.type !== ",") {
        fail(separator, `expected "," or "]", found ${describe(separator)}`);
      }
    }
    return {
      bracketed: true,
      column: open.column,
      items,
      kind: "stringList",
      line: open.line,
    };
  }

  private testList(depth: number): TestNode[] {
    const open = this.take();
    if (depth > LIMITS.maxNestingDepth) {
      fail(open, `tests nested deeper than ${LIMITS.maxNestingDepth} levels`);
    }
    const tests: TestNode[] = [];
    for (;;) {
      tests.push(this.test(depth));
      const separator = this.take();
      if (separator.type === ")") {
        return tests;
      }
      if (separator.type !== ",") {
        fail(separator, `expected "," or ")", found ${describe(separator)}`);
      }
    }
  }

  private test(depth: number): TestNode {
    const name = this.take();
    if (name.type !== "identifier") {
      return fail(name, `expected a test, found ${describe(name)}`);
    }
    if (depth > LIMITS.maxNestingDepth) {
      fail(name, `tests nested deeper than ${LIMITS.maxNestingDepth} levels`);
    }
    const { arguments: args, tests, testList } = this.arguments(depth);
    return {
      arguments: args,
      column: name.column,
      kind: "test",
      line: name.line,
      name: name.value.toLowerCase(),
      testList,
      tests,
    };
  }
}

/**
 * Parses Sieve source into the generic syntax tree. Only syntax is checked here; commands,
 * tests, arguments and `require` are checked by `validate`. Nesting beyond the depth limit is a
 * parse error so that hostile input cannot exhaust the stack.
 */
export const parse = (source: string): Result<ScriptNode, InvalidSieve> => {
  const tokens = tokenize(source);
  if (tokens.isErr()) {
    return Result.err(tokens.error);
  }
  try {
    return Result.ok(new Parser(tokens.value).script());
  } catch (error) {
    if (error instanceof InvalidSieve) {
      return Result.err(error);
    }
    throw error;
  }
};

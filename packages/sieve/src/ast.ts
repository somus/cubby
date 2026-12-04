// The generic RFC 5228 syntax tree. Every node carries its 1-based line and column.

export interface Position {
  line: number;
  column: number;
}

export interface StringNode extends Position {
  kind: "string";
  value: string;
}

export interface StringListNode extends Position {
  kind: "stringList";
  /** A single string written without brackets is a list of one, with `bracketed` false. */
  items: StringNode[];
  bracketed: boolean;
}

export interface NumberNode extends Position {
  kind: "number";
  value: number;
}

export interface TagNode extends Position {
  kind: "tag";
  /** Lower-cased, without the colon. */
  name: string;
}

export type ArgumentNode = StringListNode | NumberNode | TagNode;

export interface TestNode extends Position {
  kind: "test";
  /** Lower-cased identifier. */
  name: string;
  arguments: ArgumentNode[];
  tests: TestNode[];
  /** True when the tests were written as a parenthesised test list. */
  testList: boolean;
}

export interface CommandNode extends Position {
  kind: "command";
  /** Lower-cased identifier. */
  name: string;
  arguments: ArgumentNode[];
  tests: TestNode[];
  testList: boolean;
  /** Null when the command ended with a semicolon. */
  block: CommandNode[] | null;
}

export interface ScriptNode {
  kind: "script";
  commands: CommandNode[];
}

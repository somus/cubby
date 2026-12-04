// The parser's caps (docs/imap-conformance.md X4). Each bounds the memory or work one
// connection can make the server spend before a command runs.

const KIB = 1024;

export const LIMITS = {
  /** All literals of one command but APPEND's message, after authentication. */
  commandLiterals: 256 * KIB,
  /** Parenthesised lists and SEARCH `NOT` and `OR` nested inside one another. */
  depth: 16,
  /** Bytes of one command outside its literals; past it the command is BAD and the connection closes. */
  line: 64 * KIB,
  /** One literal of any command but APPEND's message, after authentication. */
  literal: 64 * KIB,
  /** All literals of one command before authentication: LOGIN's two at most. */
  preAuthCommandLiterals: 2 * KIB,
  /** One literal before authentication; past it the command is BAD and the connection closes. */
  preAuthLiteral: KIB,
} as const;

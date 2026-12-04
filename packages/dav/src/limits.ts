// The caps on a DAV request body (ADR 0061). Each bounds the memory or work one request can make
// the Worker spend before the Account sees it.

const KIB = 1024;

export const LIMITS = {
  /** Bytes of a request body; past it the parser reads nothing. */
  body: 1024 * KIB,
  /** Elements nested inside one another, the root counted as 1. */
  depth: 32,
  /** Elements in one body. */
  elements: 10_000,
  /** Hrefs one calendar-multiget or addressbook-multiget names. */
  hrefs: 1000,
} as const;

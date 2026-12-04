// The SMTP submission caps (docs/smtp-conformance.md P8). The parser enforces the
// byte caps; the session enforces the counts and times, which live here so every cap has one home.

const KIB = 1024;
const MIB = 1024 * KIB;

export const LIMITS = {
  /** Bytes of an AUTH command line or a SASL response line before its line end (RFC 4954 §4: 12,288). */
  authLine: 12 * KIB,
  /** DATA bytes received, as sent, after which the session answers 552 and closes without reading on. */
  dataHard: 32 * MIB,
  /** Bytes of one DATA line before its line end; a longer line refuses the message. */
  dataLine: 64 * KIB,
  /** Seconds one DATA may take. */
  dataSeconds: 600,
  /** Failed AUTH attempts in one session before it closes. */
  failedAuths: 3,
  /** Seconds a session may wait between commands. */
  idleSeconds: 300,
  /** Lines answered 500 after a refused DATA before the session closes (RFC 2920 §3.1's hazard). */
  junkLines: 10,
  /** Bytes of any other command line before its line end. */
  line: 2 * KIB,
  /** Seconds a session may stay unauthenticated. */
  preAuthSeconds: 60,
  /** Bytes a connection is counted as holding unparsed when the Worker admits it. */
  queued: 16 * KIB,
  /** Recipients accepted in one transaction; the next is answered 452 4.5.3. */
  recipients: 50,
  /** Seconds one session may last. */
  sessionSeconds: 1800,
  /** Transactions in one session. */
  transactions: 100,
} as const;

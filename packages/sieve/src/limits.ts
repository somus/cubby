/**
 * The extensions `sieveExtensions` advertises.
 * RFC 5260 defines the single capability "date", which enables both the date and the currentdate
 * tests. "spamtestplus" (RFC 5235) is the capability that allows `spamtest :percent`.
 */
export const SUPPORTED_EXTENSIONS: readonly string[] = [
  "fileinto",
  "envelope",
  "encoded-character",
  "comparator-i;ascii-numeric",
  "relational",
  "imap4flags",
  "reject",
  "ereject",
  "vacation",
  "spamtest",
  "spamtestplus",
  "copy",
  "mailbox",
  "body",
  "variables",
  "date",
  "subaddress",
  "index",
  "mailboxid",
  "special-use",
  "mime",
  "duplicate",
  "enotify",
  "vacation-seconds",
];

/**
 * The two base comparators are always available (RFC 5228 §2.7.3) and may be named in `require`
 * without being advertised.
 */
export const IMPLICIT_EXTENSIONS: readonly string[] = [
  "comparator-i;octet",
  "comparator-i;ascii-casemap",
];

/** Resource bounds, with RFC 9661 capability values where one exists. */
export const LIMITS = {
  /** The duplicate test's :seconds default and the most it is clamped to (RFC 7352 §3). */
  duplicateSecondsDefault: 604_800,
  duplicateSecondsMax: 2_592_000,
  /** Actions per run, after duplicate suppression. */
  maxActions: 64,
  /** At most this many bytes of a raw body are scanned by `body :raw`. */
  maxBodyScanBytes: 1_048_576,
  /**
   * Duplicate tests a run evaluates against the store, each one indexed lookup; later ones are
   * false and record nothing, so a run writes at most this many duplicate rows.
   */
  maxDuplicateTests: 8,
  /**
   * MIME entities `:anychild` examines, the message itself first; the rest are opaque, so a message
   * of thousands of empty parts cannot spend the step budget and abort the run.
   */
  maxMimeEntities: 256,
  /** Header fields one `:anychild` test examines across entities; it stops before the entity past it. */
  maxMimeFieldsPerTest: 1024,
  /** Nesting depth of blocks and tests. */
  maxNestingDepth: 16,
  /** notify actions per run (RFC 5435 §8: "SHOULD be set to 1"); a later one is dropped. */
  maxNotifications: 1,
  /** Distinct recipients of a mailto URI; one with more is invalid. */
  maxNotifyRecipients: 2,
  /** Redirects per message (RFC 9661 maxNumberRedirects). */
  maxRedirects: 4,
  /** Script source size in UTF-8 bytes (RFC 9661 maxSizeScript). */
  maxScriptBytes: 65_536,
  /** Evaluation steps per message: every test, every match attempt, every wildcard backtrack. */
  maxSteps: 10_000,
  /** A variable value is truncated to this many characters (RFC 5229 §5 allows a limit). */
  maxVariableLength: 32_768,
  /** Vacation :days bounds and default. */
  vacationDaysDefault: 7,
  vacationDaysMax: 30,
  vacationDaysMin: 1,
  /** RFC 6131 :seconds bounds: an hour, the site minimum it allows, to the :days maximum. */
  vacationSecondsMax: 2_592_000,
  vacationSecondsMin: 3600,
} as const;

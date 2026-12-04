// Starting weights and thresholds. Every value is an Operator setting; callers pass overrides
// as a partial object.

export interface SpamWeights {
  /** DMARC fail, or SPF and DKIM both fail. */
  authFail: number;
  /** DKIM pass with a From domain aligned to a signing domain. */
  dkimAligned: number;
  /** From address or domain is in `contacts`. */
  contact: number;
  /** From domain is confusable with a contact domain or one of the server's Domains. */
  lookalike: number;
  /** Points for each distinct URL finding. */
  urlPerFinding: number;
  /** Cap on the URL signal. */
  urlMax: number;
  /** More than this many distinct link domains is a finding. */
  urlMaxDomains: number;
  /** Executable or script attachment, directly or listed in an archive. */
  executableAttachment: number;
  /** Points for each header anomaly. */
  headerAnomaly: number;
  /** Cap on the header anomaly signal. */
  headerMax: number;
  /** The Bayes signal spans -bayesRange..+bayesRange. */
  bayesRange: number;
  /** The Bayes signal is 0 until both document totals reach this. */
  bayesMinDocs: number;
  /** Spamhaus DBL or ZRD hit on the sender domain or a URL domain. */
  dqsHit: number;
  /**
   * Points per X-CF-SpamH-Score point above `cfSpamAbove`. 0 (off) until the header's
   * behaviour has been observed on real traffic; 1 is the suggested value.
   */
  cfSpamPerPoint: number;
  cfSpamAbove: number;
}

export const DEFAULT_WEIGHTS: Readonly<SpamWeights> = Object.freeze({
  authFail: 4,
  bayesMinDocs: 20,
  bayesRange: 3,
  cfSpamAbove: 2,
  cfSpamPerPoint: 0,
  contact: -4,
  dkimAligned: -1,
  dqsHit: 3,
  executableAttachment: 3,
  headerAnomaly: 0.5,
  headerMax: 2,
  lookalike: 4,
  urlMax: 3,
  urlMaxDomains: 20,
  urlPerFinding: 1,
});

export interface Thresholds {
  /** Score at or above which the verdict is spam. */
  spam: number;
  /** Score at or above which (and below `spam`) the message is suspicious. */
  suspicious: number;
}

export const DEFAULT_THRESHOLDS: Readonly<Thresholds> = Object.freeze({
  spam: 6,
  suspicious: 3.5,
});

/** The bounds of the final score. */
export const SCORE_MIN = 0;
export const SCORE_MAX = 10;

/** One signal's contribution; `reason` is null when it contributes nothing. */
export interface SignalResult {
  points: number;
  reason: string | null;
}

export const NO_SIGNAL: SignalResult = Object.freeze({
  points: 0,
  reason: null,
});

/** Rounds to two decimals so sums of halves and Bayes fractions stay stable. */
export const round2 = (value: number): number => Math.round(value * 100) / 100;

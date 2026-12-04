import type { DeliveryRecord, Keyword } from "@cubby/model";

import type { TokenReader } from "./bayes";
import { addressDomain } from "./domains";
import { attachmentsOf, fromAddressOf, linksOf } from "./message";
import { attachmentsSignal } from "./signals/attachments";
import { authenticationSignal } from "./signals/authentication";
import { bayesSignal } from "./signals/bayes";
import { cfSpamScoreSignal } from "./signals/cf-spam-score";
import { dqsSignal } from "./signals/dqs";
import type { DqsAnswer } from "./signals/dqs";
import { headersSignal } from "./signals/headers";
import { lookalikeSignal } from "./signals/lookalike";
import { relationshipSignal } from "./signals/relationship";
import type { ContactsReader } from "./signals/relationship";
import { urlsSignal } from "./signals/urls";
import {
  DEFAULT_THRESHOLDS,
  DEFAULT_WEIGHTS,
  round2,
  SCORE_MAX,
  SCORE_MIN,
} from "./weights";
import type { SignalResult, SpamWeights, Thresholds } from "./weights";

export type SignalName =
  | "authentication"
  | "relationship"
  | "lookalike"
  | "urls"
  | "attachments"
  | "headers"
  | "bayes"
  | "dqs"
  | "cfSpamScore";

export type Band = "spam" | "suspicious" | "clean";

/** Injected state and settings. Everything is read synchronously; nothing does I/O. */
export interface ScoreContext {
  /** The Account's `contacts` table. */
  contacts: ContactsReader;
  /** The server's own Domains, for the look-alike check. */
  ownDomains: readonly string[];
  /** The Account's Bayes token store; null scores the Bayes signal 0. */
  bayes: TokenReader | null;
  /** Spamhaus answers for `dqsTargets(record)`, looked up by the caller; omit when DQS is off. */
  dqs?: readonly DqsAnswer[] | undefined;
  /** File names listed inside archive attachments, when the caller has read them. */
  archiveEntries?: readonly string[] | undefined;
  /** Operator or Account thresholds; missing values use the defaults. */
  thresholds?: Partial<Thresholds> | undefined;
  /** Operator weights; missing values use the defaults. */
  weights?: Partial<SpamWeights> | undefined;
}

export interface SignalBreakdown extends SignalResult {
  signal: SignalName;
}

export interface ScoreResult {
  /** The clamped score, 0 to 10, rounded to two decimals. */
  score: number;
  band: Band;
  /** The boolean spam verdict the implicit keep uses. */
  isSpam: boolean;
  /** Keywords to set at delivery: `$junk` for spam, `$suspicious` for suspicious. */
  keywords: Keyword[];
  /** Every signal in a fixed order, including those that contributed 0. */
  breakdown: SignalBreakdown[];
}

export const JUNK_KEYWORD = "$junk";
export const SUSPICIOUS_KEYWORD = "$suspicious";

/** The band of a score under the given thresholds. */
export const bandOf = (
  score: number,
  thresholds: Readonly<Thresholds> = DEFAULT_THRESHOLDS
): Band => {
  if (score >= thresholds.spam) {
    return "spam";
  }
  return score >= thresholds.suspicious ? "suspicious" : "clean";
};

const KEYWORDS: Readonly<Record<Band, readonly Keyword[]>> = {
  clean: [],
  spam: [JUNK_KEYWORD],
  suspicious: [SUSPICIOUS_KEYWORD],
};

/** Scores one delivery record. Pure: all Account state comes through `ctx`. */
export const score = (
  record: DeliveryRecord,
  ctx: ScoreContext
): ScoreResult => {
  const weights: SpamWeights = { ...DEFAULT_WEIGHTS, ...ctx.weights };
  const thresholds: Thresholds = { ...DEFAULT_THRESHOLDS, ...ctx.thresholds };
  const fromAddress = fromAddressOf(record);
  const fromDomain = fromAddress === null ? null : addressDomain(fromAddress);

  const breakdown: SignalBreakdown[] = [
    {
      signal: "authentication",
      ...authenticationSignal(record.auth, fromDomain, weights),
    },
    {
      signal: "relationship",
      ...relationshipSignal(fromAddress, ctx.contacts, weights),
    },
    {
      signal: "lookalike",
      ...lookalikeSignal(
        fromDomain,
        [...ctx.contacts.domains(fromDomain), ...ctx.ownDomains],
        weights
      ),
    },
    { signal: "urls", ...urlsSignal(linksOf(record), weights) },
    {
      signal: "attachments",
      ...attachmentsSignal(attachmentsOf(record), ctx.archiveEntries, weights),
    },
    { signal: "headers", ...headersSignal(record, weights) },
    { signal: "bayes", ...bayesSignal(record, ctx.bayes, weights) },
    { signal: "dqs", ...dqsSignal(ctx.dqs ?? [], weights) },
    { signal: "cfSpamScore", ...cfSpamScoreSignal(record.auth, weights) },
  ];

  const sum = breakdown.reduce((total, entry) => total + entry.points, 0);
  const value = round2(Math.min(SCORE_MAX, Math.max(SCORE_MIN, sum)));
  const band = bandOf(value, thresholds);
  return {
    band,
    breakdown,
    isSpam: band === "spam",
    keywords: [...KEYWORDS[band]],
    score: value,
  };
};

// Per-Account naive Bayes over document frequencies.
// The model is the `bayes_tokens` table (token, spamCount, hamCount) plus the
// `bayes_spam_docs` and `bayes_ham_docs` totals in `meta`. Tokens are counted once
// per document, so a count is the number of trained documents containing the token.
import type { DeliveryRecord, MailAddress } from "@cubby/model";

import { addressDomain, addressLocal } from "./domains";

export type BayesLabel = "spam" | "ham";

export interface TokenCounts {
  spam: number;
  ham: number;
}

export interface BayesTotals {
  spamDocs: number;
  hamDocs: number;
}

/** Read side of the token store; all the scorer needs. */
export interface TokenReader {
  /** Counts for the tokens that exist; absent tokens are treated as 0 and 0. */
  counts: (tokens: readonly string[]) => ReadonlyMap<string, TokenCounts>;
  totals: () => BayesTotals;
}

/**
 * The token store the Account DO implements over `bayes_tokens` and `meta`. `increment`
 * adds `delta` (1 to train, -1 to untrain) to the `label` count of every token and to
 * the label's document total, clamping at 0, and marks the tokens as updated. Keeping
 * at most `BAYES_TOKEN_CAP` rows, evicting the least recently updated, is the store's job.
 */
export interface TokenStore extends TokenReader {
  increment: (
    tokens: readonly string[],
    label: BayesLabel,
    delta: 1 | -1
  ) => void;
}

/** What tokenization reads from a message. A DeliveryRecord satisfies it. */
export type BayesInput = Pick<
  DeliveryRecord,
  "subject" | "ftsText" | "from" | "replyTo"
>;

/** At most this many tokens rows per Account. */
export const BAYES_TOKEN_CAP = 200_000;
/** Only the first 64 KB (UTF-8) of the body text is tokenized. */
export const BODY_TOKEN_BYTES = 64 * 1024;
/** Distinct tokens kept per document, first seen first, to bound training writes. */
export const MAX_TOKENS_PER_DOCUMENT = 2000;
/** Classification uses only the most telling tokens of a message. */
const MAX_CLASSIFY_TOKENS = 150;

// Marks (\p{M}) belong to words: Indic vowel signs and viramas are marks.
const WORD = /[\p{L}\p{N}\p{M}]+(?:['’_-][\p{L}\p{N}\p{M}]+)*/gu;
// Scripts written without spaces between words; their runs become bigrams.
const UNSEGMENTED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\u30FC]+/gu;
const ANY_UNSEGMENTED = new RegExp(UNSEGMENTED.source, "u");
const JOINERS = /^['’_-]+|['’_-]+$/gu;
const MIN_WORD = 2;
const MAX_WORD = 32;

/**
 * Tokenization's work: `tokenize` calls, and `scriptScans`, the words searched for runs of the
 * unsegmented scripts (none in a text that holds no character of them).
 */
export interface BayesMeter {
  scriptScans: number;
  tokenizeCalls: number;
}

let meter: BayesMeter | null = null;

/**
 * Counts tokenization's work into `counter` until called with null, so tests can pin when a
 * message is tokenized. Unset, counting costs one null check.
 */
export const meterBayes = (counter: BayesMeter | null): void => {
  meter = counter;
};

const utf8Length = (code: number): number => {
  if (code < 0x80) {
    return 1;
  }
  if (code < 0x8_00) {
    return 2;
  }
  return code < 0x1_00_00 ? 3 : 4;
};

/** The longest prefix of `text` whose UTF-8 encoding fits in `bytes`, whole characters only. */
const firstBytes = (text: string, bytes: number): string => {
  if (text.length * 3 <= bytes) {
    return text;
  }
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += utf8Length(char.codePointAt(0) ?? 0);
    if (used > bytes) {
      break;
    }
    end += char.length;
  }
  return text.slice(0, end);
};

/** Overlapping pairs of code points; a single code point stands alone. */
const bigrams = (run: string): string[] => {
  const points = [...run];
  if (points.length < 2) {
    return points;
  }
  return points.slice(1).map((point, i) => `${points[i] ?? ""}${point}`);
};

const plainWord = (piece: string): string[] => {
  const word = piece.replaceAll(JOINERS, "");
  return word.length >= MIN_WORD && word.length <= MAX_WORD ? [word] : [];
};

/**
 * Lowercased words split at the runs of Han, Hiragana, Katakana, Hangul and Thai, each run
 * becoming bigrams, since those scripts do not separate words with spaces (Hangul often does, but
 * bigrams also catch its particles). Bigrams are deterministic on every runtime, unlike
 * dictionary segmenters.
 */
export const segmentedWords = (lower: string): string[] => {
  const out: string[] = [];
  for (const [word] of lower.matchAll(WORD)) {
    if (meter) {
      meter.scriptScans += 1;
    }
    let last = 0;
    for (const run of word.matchAll(UNSEGMENTED)) {
      out.push(...plainWord(word.slice(last, run.index)), ...bigrams(run[0]));
      last = run.index + run[0].length;
    }
    out.push(...plainWord(word.slice(last)));
  }
  return out;
};

/**
 * Lowercased words, `segmentedWords` of the text. Without any unsegmented-script character every
 * word is whole, and since `WORD` starts and ends a word with a letter, number or mark there are no
 * joiners to strip: the words are the `WORD` matches of a kept length, found in one pass.
 */
export const words = (text: string): string[] => {
  const lower = text.toLowerCase();
  if (ANY_UNSEGMENTED.test(lower)) {
    return segmentedWords(lower);
  }
  const out: string[] = [];
  for (const [word] of lower.matchAll(WORD)) {
    if (word.length >= MIN_WORD && word.length <= MAX_WORD) {
      out.push(word);
    }
  }
  return out;
};

const addressTokens = (
  field: string,
  addresses: readonly MailAddress[]
): string[] =>
  addresses.flatMap((address) => {
    const local = addressLocal(address.email);
    const domain = addressDomain(address.email);
    return [
      ...(local === null ? [] : [`${field}:${local}`]),
      ...(domain === null ? [] : [`${field}@${domain}`]),
    ];
  });

/**
 * Distinct tokens of a message: `from:<local>`, `from@<domain>`, the same for
 * `replyto`, then `subject:<word>` and `body:<word>` from the first 64 KB of text.
 */
export const tokenize = (input: BayesInput): string[] => {
  if (meter) {
    meter.tokenizeCalls += 1;
  }
  const all = [
    ...addressTokens("from", input.from),
    ...addressTokens("replyto", input.replyTo),
    ...words(input.subject ?? "").map((word) => `subject:${word}`),
    ...words(firstBytes(input.ftsText, BODY_TOKEN_BYTES)).map(
      (word) => `body:${word}`
    ),
  ];
  return [...new Set(all)].slice(0, MAX_TOKENS_PER_DOCUMENT);
};

/** Whether the model has seen enough of both classes to speak. */
export const bayesReady = (totals: BayesTotals, minDocs: number): boolean =>
  totals.spamDocs >= minDocs && totals.hamDocs >= minDocs;

/**
 * Probability that the tokens are spam, with Laplace smoothing on document
 * frequencies and priors from the document totals. Tokens never trained are skipped;
 * of the rest only the `MAX_CLASSIFY_TOKENS` with the largest log-likelihood ratio count.
 */
export const spamProbability = (
  tokens: readonly string[],
  reader: TokenReader
): number => {
  const { spamDocs, hamDocs } = reader.totals();
  const counts = reader.counts(tokens);
  const ratios: number[] = [];
  for (const token of tokens) {
    const count = counts.get(token);
    if (count === undefined || count.spam + count.ham === 0) {
      continue;
    }
    const pSpam = (count.spam + 1) / (spamDocs + 2);
    const pHam = (count.ham + 1) / (hamDocs + 2);
    ratios.push(Math.log(pSpam) - Math.log(pHam));
  }
  const evidence = ratios
    .toSorted((a, b) => Math.abs(b) - Math.abs(a))
    .slice(0, MAX_CLASSIFY_TOKENS)
    .reduce((sum, ratio) => sum + ratio, 0);
  const prior = Math.log((spamDocs + 1) / (hamDocs + 1));
  return 1 / (1 + Math.exp(-(prior + evidence)));
};

/** Maps a spam probability to -range..+range (0.5 maps to 0). */
export const probabilityToPoints = (
  probability: number,
  range: number
): number => range * (2 * probability - 1);

/** Trains one message in one direction; returns the tokens it touched. */
export const train = (
  store: TokenStore,
  label: BayesLabel,
  input: BayesInput
): { touched: string[] } => {
  const touched = tokenize(input);
  store.increment(touched, label, 1);
  return { touched };
};

/** Reverses an earlier `train` of the same message and label. */
export const untrain = (
  store: TokenStore,
  label: BayesLabel,
  input: BayesInput
): { touched: string[] } => {
  const touched = tokenize(input);
  store.increment(touched, label, -1);
  return { touched };
};

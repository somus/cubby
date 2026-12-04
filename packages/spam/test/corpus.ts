// A small synthetic corpus built in code. No public spam corpora are used.
import type { DeliveryRecord } from "@cubby/model";

import { addr, record } from "./helpers";

const SPAM_WORDS = [
  "lottery",
  "winner",
  "claim",
  "prize",
  "urgent",
  "bitcoin",
  "casino",
  "jackpot",
  "unclaimed",
  "transfer",
  "beneficiary",
  "guaranteed",
];
const HAM_WORDS = [
  "meeting",
  "agenda",
  "project",
  "review",
  "lunch",
  "report",
  "schedule",
  "team",
  "notes",
  "draft",
  "invoice",
  "deadline",
];

/** Deterministic pick of `n` words starting at an offset. */
const pick = (words: readonly string[], seed: number, n: number): string[] =>
  Array.from(
    { length: n },
    (_, i) => words[(seed * 7 + i * 5) % words.length] ?? ""
  );

export const spamMessage = (i: number): DeliveryRecord =>
  record({
    from: [addr(`promo${i}@bulk${i % 4}.example.net`)],
    ftsText: `Dear friend, ${pick(SPAM_WORDS, i, 8).join(" ")} today only.`,
    subject: `${pick(SPAM_WORDS, i + 1, 3).join(" ")}!!!`,
  });

export const hamMessage = (i: number): DeliveryRecord =>
  record({
    from: [addr(`colleague${i % 5}@work.example.com`)],
    ftsText: `Hi, ${pick(HAM_WORDS, i, 8).join(" ")} for Thursday. Thanks.`,
    subject: pick(HAM_WORDS, i + 2, 3).join(" "),
  });

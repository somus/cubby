/* oxlint-disable no-bitwise -- the PRNG is 32-bit integer arithmetic */
// A deterministic corpus of realistic messages for the Email/import measurement: small plain text,
// HTML with a text alternative, multipart with attachments of a few hundred KB, a few large
// attachments, long threads with References chains, non-ASCII (RFC 2047) headers, and a few exact
// duplicates. The `large` profile shifts the mix to attachments, about 1.2 MB a message on average,
// as measured on a real Purelymail mailbox. The same seed always gives the same bytes.

/** One generated message and what the server is expected to do with it. */
export interface CorpusMessage {
  raw: Uint8Array;
  kind: "plain" | "html" | "attachment" | "large" | "duplicate";
  /** The generated thread it belongs to; every message without one is its own thread. */
  thread: string;
  /** Index of the message in the same batch whose bytes this one repeats. */
  duplicateOf: number | null;
  /** ISO receivedAt for Email/import, from the Date header. */
  receivedAt: string;
}

/**
 * The mix outside long threads, and the attachment sizes before base64:
 * - `default`, median 3.6 KB: 66% plain, 25% HTML, 8% attachments of 100 to 400 KB, 1% of 1 to 3 MB;
 *   10% of long-thread messages carry an attachment.
 * - `large`, about 1.2 MB on average: 30% HTML, 60% attachments of 400 KB to 1.6 MB, 10% of 1.5 to
 *   3 MB; 60% of long-thread messages carry an attachment.
 */
export type CorpusProfile = "default" | "large";

/** Cumulative shares of HTML, attachment and large messages outside long threads, then sizes. */
const MIX: Record<
  CorpusProfile,
  {
    html: number;
    attachment: number;
    large: number;
    attachmentBytes: [number, number];
    largeBytes: [number, number];
    /** Share of long-thread messages with an attachment. */
    threadAttachment: number;
  }
> = {
  default: {
    attachment: 0.33,
    attachmentBytes: [100_000, 400_000],
    html: 0.25,
    large: 0.34,
    largeBytes: [1_000_000, 3_000_000],
    threadAttachment: 0.1,
  },
  large: {
    attachment: 0.9,
    attachmentBytes: [400_000, 1_600_000],
    html: 0.3,
    large: 1,
    largeBytes: [1_500_000, 3_000_000],
    threadAttachment: 0.6,
  },
};

/** mulberry32: a small seeded PRNG, good enough for test data. */
const prng = (seed: number) => {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const WORDS =
  "the quarterly report meeting agenda please review attached draft budget invoice schedule project update shipping order confirmation travel itinerary lunch tomorrow follow up question thanks regards notes minutes deadline proposal contract signature".split(
    " "
  );

const NON_ASCII_NAMES = [
  "Jürgen Müller",
  "José Peña",
  "Анна Петрова",
  "山田 太郎",
];
const NON_ASCII_SUBJECTS = [
  "Grüße aus München",
  "Réunion de l'équipe",
  "Отчёт за квартал",
  "会議の議事録",
];

const encodedWord = (text: string): string =>
  // oxlint-disable-next-line no-control-regex -- detects any byte outside printable ASCII
  /[^ -~]/u.test(text)
    ? `=?UTF-8?B?${Buffer.from(text, "utf-8").toString("base64")}?=`
    : text;

const wrap76 = (text: string): string => text.replaceAll(/.{1,76}/gu, "$&\r\n");

const crlf = (lines: string[]): string => `${lines.join("\r\n")}\r\n`;

interface Draft {
  kind: CorpusMessage["kind"];
  thread: string;
  subject: string;
  references: string[];
  nonAscii: boolean;
}

type Mix = (typeof MIX)[CorpusProfile];

/** The seeded draws one batch makes, in order. */
interface Draws {
  random: () => number;
  pick: <T>(items: readonly T[]) => T;
  words: (n: number) => string;
  between: (low: number, high: number) => number;
}

const draws = (seed: number): Draws => {
  const random = prng(seed);
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(random() * items.length)] as T;
  return {
    between: (low, high) => low + Math.floor(random() * (high - low + 1)),
    pick,
    random,
    words: (n) => Array.from({ length: n }, () => pick(WORDS)).join(" "),
  };
};

const subjectOf = (
  d: Draws,
  nonAscii: boolean,
  words: number,
  thread: string
) =>
  `${nonAscii ? `${d.pick(NON_ASCII_SUBJECTS)} ` : ""}${d.words(words)} ${thread}`;

/** A long thread of 10 to 40 messages, each referencing the ones before it. */
const threadDrafts = (
  d: Draws,
  mix: Mix,
  thread: string,
  room: number
): Draft[] => {
  const length = Math.min(d.between(10, 40), room);
  const nonAscii = d.random() < 0.15;
  const subject = subjectOf(d, nonAscii, 4, thread);
  return Array.from({ length }, (_, i) => ({
    kind: d.random() < mix.threadAttachment ? "attachment" : "plain",
    nonAscii,
    references: Array.from({ length: i }, (__, j) => `${thread}-m${j}`),
    subject: i === 0 ? subject : `Re: ${subject}`,
    thread,
  }));
};

const kindOf = (roll: number, mix: Mix): Draft["kind"] => {
  if (roll < mix.html) {
    return "html";
  }
  if (roll < mix.attachment) {
    return "attachment";
  }
  return roll < mix.large ? "large" : "plain";
};

/** A message outside long threads, its kind drawn from the profile's mix. */
const singleDraft = (d: Draws, mix: Mix, thread: string): Draft => {
  const kind = kindOf(d.random(), mix);
  const nonAscii = d.random() < 0.15;
  return {
    kind,
    nonAscii,
    references: [],
    subject: subjectOf(d, nonAscii, 5, thread),
    thread,
  };
};

/**
 * About 30% of a batch belongs to long threads of 10 to 40 messages (a thread starts at 1.7% of
 * draws, and averages 25 messages); the rest follows the profile's mix.
 */
const drawDrafts = (
  d: Draws,
  mix: Mix,
  count: number,
  tag: string
): Draft[] => {
  const drafts: Draft[] = [];
  let threadIndex = 0;
  while (drafts.length < count) {
    if (d.random() < 0.017 && count - drafts.length >= 10) {
      drafts.push(
        ...threadDrafts(d, mix, `${tag}-t${threadIndex}`, count - drafts.length)
      );
      threadIndex += 1;
    } else {
      drafts.push(singleDraft(d, mix, `${tag}-s${drafts.length}`));
    }
  }
  return drafts;
};

const START = Date.UTC(2024, 0, 1);

const headersOf = (
  d: Draws,
  draft: Draft,
  index: number,
  ownId: string,
  date: Date
): string[] => {
  const fromName = draft.nonAscii ? d.pick(NON_ASCII_NAMES) : "Alice Sender";
  return [
    `From: ${encodedWord(fromName)} <alice${index % 7}@example.net>`,
    "To: Primary <primary@conformance.test>",
    ...(index % 5 === 0 ? ["Cc: Bob <bob@example.org>"] : []),
    `Subject: ${encodedWord(draft.subject)}`,
    `Message-ID: <${ownId}@example.net>`,
    ...(draft.references.length > 0
      ? [
          `In-Reply-To: <${draft.references.at(-1)}@example.net>`,
          `References: ${draft.references.map((id) => `<${id}@example.net>`).join("\r\n ")}`,
        ]
      : []),
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    "MIME-Version: 1.0",
  ];
};

const TEXT_PART = [
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: 8bit",
  "",
];

const htmlBody = (d: Draws, ownId: string, text: string): string[] => {
  const boundary = `alt-${ownId}`;
  return [
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    ...TEXT_PART,
    text,
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    `<html><body><table>${Array.from({ length: d.between(20, 200) }, () => `<tr><td><p style="color:#333">${d.words(12)}</p><a href="https://example.com/${d.words(1)}">${d.words(2)}</a></td></tr>`).join("")}</table><p>${ownId}</p></body></html>`,
    `--${boundary}--`,
  ];
};

const attachmentBody = (
  d: Draws,
  mix: Mix,
  draft: Draft,
  ownId: string,
  text: string
): string[] => {
  const boundary = `mix-${ownId}`;
  const size = d.between(
    ...(draft.kind === "large" ? mix.largeBytes : mix.attachmentBytes)
  );
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) {
    bytes[i] = Math.floor(d.random() * 256);
  }
  return [
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    ...TEXT_PART,
    text,
    `--${boundary}`,
    `Content-Type: application/pdf; name="${draft.nonAscii ? encodedWord("Bericht-Übersicht.pdf") : "report.pdf"}"`,
    'Content-Disposition: attachment; filename="report.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(Buffer.from(bytes).toString("base64")).trimEnd(),
    `--${boundary}--`,
  ];
};

const bodyOf = (
  d: Draws,
  mix: Mix,
  draft: Draft,
  ownId: string,
  text: string
): string[] => {
  if (draft.kind === "html") {
    return htmlBody(d, ownId, text);
  }
  if (draft.kind === "attachment" || draft.kind === "large") {
    return attachmentBody(d, mix, draft, ownId, text);
  }
  return [...TEXT_PART, text];
};

const encoder = new TextEncoder();

/** The message of one draft, sent an hour after the one before it. */
const messageOf = (
  d: Draws,
  mix: Mix,
  draft: Draft,
  index: number
): CorpusMessage => {
  const date = new Date(START + index * 3_600_000);
  const ownId = draft.thread.includes("-t")
    ? `${draft.thread}-m${draft.references.length}`
    : `${draft.thread}-m0`;
  const headers = headersOf(d, draft, index, ownId, date);
  const text = `${draft.nonAscii ? "Grüße, ça va? Привет. " : ""}${d.words(d.between(40, 600))} ${ownId}`;
  return {
    duplicateOf: null,
    kind: draft.kind,
    raw: encoder.encode(
      crlf([...headers, ...bodyOf(d, mix, draft, ownId, text)])
    ),
    receivedAt: date.toISOString().replace(/\.\d{3}Z$/u, "Z"),
    thread: draft.thread,
  };
};

/** At 2% of draws after the first, the index of an earlier message to repeat. */
const repeatIndex = (d: Draws, count: number, index: number): number | null =>
  index === 0 || d.random() >= 0.02 ? null : Math.floor(d.random() * count);

/** An exact repeat of an earlier, original message: the server must answer alreadyExists. */
const repeatOf = (
  d: Draws,
  messages: CorpusMessage[],
  index: number
): CorpusMessage | null => {
  const original = repeatIndex(d, messages.length, index);
  const source = original === null ? undefined : messages[original];
  return source?.duplicateOf === null
    ? { ...source, duplicateOf: original, kind: "duplicate" }
    : null;
};

/** A migration does not deliver a thread in order: shuffle so replies can precede their parents. */
const shuffle = (d: Draws, messages: CorpusMessage[]): void => {
  for (let i = messages.length - 1; i > 0; i -= 1) {
    const j = Math.floor(d.random() * (i + 1));
    const swapped = messages[i] as CorpusMessage;
    messages[i] = messages[j] as CorpusMessage;
    messages[j] = swapped;
  }
};

/**
 * After the shuffle the first copy of a repeated message is the one stored; later copies are the
 * duplicates, and point at it.
 */
const markDuplicates = (messages: CorpusMessage[]): CorpusMessage[] => {
  const first = new Map<Uint8Array, number>();
  const kinds = new Map<Uint8Array, CorpusMessage["kind"]>();
  for (const message of messages) {
    if (message.duplicateOf === null) {
      kinds.set(message.raw, message.kind);
    }
  }
  return messages.map((message, i) => {
    const seen = first.get(message.raw);
    if (seen === undefined) {
      first.set(message.raw, i);
      return {
        ...message,
        duplicateOf: null,
        kind: kinds.get(message.raw) ?? message.kind,
      };
    }
    return { ...message, duplicateOf: seen, kind: "duplicate" };
  });
};

/**
 * Generates `count` messages for one batch. `tag` makes every Message-ID, subject and body unique
 * to the batch, so batches never dedup against each other. 2% of messages repeat an earlier one.
 */
export const generateBatch = (
  seed: number,
  count: number,
  tag: string,
  profile: CorpusProfile = "default"
): CorpusMessage[] => {
  const mix = MIX[profile];
  const d = draws(seed);
  const drafts = drawDrafts(d, mix, count, tag);
  const messages: CorpusMessage[] = [];
  for (const [index, draft] of drafts.entries()) {
    messages.push(
      repeatOf(d, messages, index) ?? messageOf(d, mix, draft, index)
    );
  }
  shuffle(d, messages);
  return markDuplicates(messages);
};

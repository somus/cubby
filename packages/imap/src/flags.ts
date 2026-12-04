// IMAP flags and the store's Keywords (docs/imap-conformance.md F1 to F3). The store keeps Keywords
// lowercased (RFC 9051 makes flags case-insensitive); `\Deleted` is never a Keyword but a
// Membership's own bit; `\Recent` is never set.
import { isValidKeyword } from "@cubby/model";

/** The system flags that are Keywords, by their lowercased IMAP name (RFC 8621 §4.1.1). */
const SYSTEM_KEYWORDS: Readonly<Record<string, string>> = {
  "\\answered": "$answered",
  "\\draft": "$draft",
  "\\flagged": "$flagged",
  "\\seen": "$seen",
};

/** How each system Keyword is shown. */
const SYSTEM_DISPLAY: Readonly<Record<string, string>> = {
  $answered: "\\Answered",
  $draft: "\\Draft",
  $flagged: "\\Flagged",
  $seen: "\\Seen",
};

/**
 * Registered and common keywords shown in their usual case; Apple Mail matches `$MailFlagBit*`
 * case-sensitively. Every other Keyword is shown as stored.
 */
const DISPLAY_CASE: readonly string[] = [
  "$Forwarded",
  "$Junk",
  "$NotJunk",
  "$MDNSent",
  "$Phishing",
  "$Important",
  "$MailFlagBit0",
  "$MailFlagBit1",
  "$MailFlagBit2",
  "Junk",
  "NonJunk",
  "$label1",
  "$label2",
  "$label3",
  "$label4",
  "$label5",
  "$SubmitPending",
];

const DISPLAY: ReadonlyMap<string, string> = new Map([
  ...Object.entries(SYSTEM_DISPLAY),
  ...DISPLAY_CASE.map((name): [string, string] => [name.toLowerCase(), name]),
]);

/** The FLAGS a SELECT lists: the system flags and the display table, not computed per Mailbox. */
export const MAILBOX_FLAGS: readonly string[] = [
  "\\Answered",
  "\\Flagged",
  "\\Draft",
  "\\Deleted",
  "\\Seen",
  ...DISPLAY_CASE,
];

/** PERMANENTFLAGS for a caller who may write every flag. */
export const WRITER_PERMANENT_FLAGS: readonly string[] = [
  "\\Answered",
  "\\Flagged",
  "\\Draft",
  "\\Deleted",
  "\\Seen",
  "$Forwarded",
  "$Junk",
  "$NotJunk",
  "$MDNSent",
  "\\*",
];

/** A flag as the store holds it: a lowercased Keyword, or the Membership's `\Deleted` bit. */
export type StoreFlag = { keyword: string } | { deleted: true };

/**
 * A client's flag as the store holds it; null for `\Recent`, another `\` flag, or a keyword the
 * store refuses.
 */
export const storeFlag = (flag: string): StoreFlag | null => {
  const lower = flag.toLowerCase();
  if (lower === "\\deleted") {
    return { deleted: true };
  }
  if (lower.startsWith("\\")) {
    const keyword = SYSTEM_KEYWORDS[lower];
    return keyword ? { keyword } : null;
  }
  return isValidKeyword(flag) ? { keyword: lower } : null;
};

/** A `flag-keyword` (SEARCH KEYWORD) as the store's lowercased Keyword; null when refused. */
export const storeKeyword = (keyword: string): string | null =>
  isValidKeyword(keyword) ? keyword.toLowerCase() : null;

/**
 * The FLAGS of a message: its Keywords in display case, then `\Deleted` when set. A Keyword that
 * is not an atom cannot reach the store, and is left out rather than break the response.
 */
export const displayFlags = (
  keywords: readonly string[],
  deleted: boolean
): string[] => {
  const out: string[] = [];
  for (const keyword of keywords) {
    const shown =
      DISPLAY.get(keyword) ?? (isValidKeyword(keyword) ? keyword : null);
    if (shown !== null) {
      out.push(shown);
    }
  }
  if (deleted) {
    out.push("\\Deleted");
  }
  return out;
};

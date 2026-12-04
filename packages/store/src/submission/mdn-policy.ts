// What limits the MDNs an Account sends (RFC 8098, RFC 9007; ADR 0023,
// docs/adr/0023-mdns-are-a-client-request-the-store-limits.md), whichever protocol asks for one.
/* oxlint-disable unicorn/throw-new-error -- the tagged refusal of a second MDN; TaggedError(tag) is a class factory, not a thrown error */
import { TaggedError } from "@cubby/result";

/** The keyword an Email carries once its MDN went out (RFC 3503's `$MDNSent`, lowercased). */
export const MDN_SENT_KEYWORD = "$mdnsent";

/** The most MDNs an Account sends in an hour, on top of the shared send budget (M-D7). */
export const MDN_HOURLY_CAP = 50;

/** How long `mdn_sent` remembers an MDN, past which only `$mdnsent` stops a second one. */
export const MDN_RECORD_MS = 30 * 86_400_000;

/**
 * An MDN was already sent for the Email: it carries `$mdnsent`, or the store recorded one even
 * though the keyword was cleared since (RFC 8098 §2.1: one MDN per recipient). RFC 9007's
 * `mdnAlreadySent` SetError.
 */
export class MdnAlreadySent extends TaggedError("mdnAlreadySent")<{
  description?: string;
}> {}

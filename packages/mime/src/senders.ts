// The sender fields of a message to submit, read from its raw header for EmailSubmission/set and
// SMTP DATA alike. Which Identity they must name is the store's rule (`checkHeaderSenders`,
// `identityForFrom`); the fields stripped before sending are `assembleOutgoing`'s.
/* oxlint-disable unicorn/throw-new-error, max-classes-per-file -- the tagged refusals of a header; TaggedError(tag) is a class factory, not a thrown error */
import type { SenderFields } from "@cubby/model";
import { Result, TaggedError } from "@cubby/result";

import { ADDRESS_LIST_CAP } from "./address";
import type { HeaderField } from "./headers";
import { parseMailbox } from "./mailbox";
import { scanMessage } from "./scan";

/** The header holds more fields or bytes than the parser reads: the fields after the cut were never checked. */
export class HeaderTruncated extends TaggedError("headerTruncated") {}

/**
 * To, Cc or Bcc (`field`, lowercased) is longer than the `ADDRESS_LIST_CAP` characters the parser
 * reads: recipients taken from it would be its first addresses only.
 */
export class OverlongRecipients extends TaggedError("overlongRecipients")<{
  field: string;
}> {}

/** The header has no From field, or more than one. */
export class FromFieldCount extends TaggedError("fromFieldCount") {}

const overlongRecipientField = (
  fields: readonly HeaderField[]
): string | null => {
  for (const name of ["to", "cc", "bcc"]) {
    const value = fields.findLast((f) => f.name === name)?.value ?? "";
    if (value.length > ADDRESS_LIST_CAP) {
      return name;
    }
  }
  return null;
};

/** The top-level fields of a scanned message and whether the scan cut them (`scanMessage`). */
type ScannedHeader = Pick<
  ReturnType<typeof scanMessage>,
  "fields" | "headerTruncated"
>;

/**
 * Reads From, Sender, Resent-From and Resent-Sender from a message's raw bytes, or from the scan a
 * caller that reads other fields too already made. Only the top-level header decides them, so the
 * header block through its blank line (`messageBounds`) reads the same as the whole message.
 * Refuses a header past the parser's budget and one without exactly one From field; with
 * `recipientsFromHeader` (no envelope given, so the recipients come from To, Cc and Bcc), also one
 * whose recipient field the parser would cut.
 */
export const readSenderFields = (
  source: Uint8Array | ScannedHeader,
  options: { recipientsFromHeader: boolean }
): Result<
  SenderFields,
  HeaderTruncated | OverlongRecipients | FromFieldCount
> => {
  const { fields, headerTruncated } =
    source instanceof Uint8Array ? scanMessage(source) : source;
  if (headerTruncated) {
    return Result.err(new HeaderTruncated());
  }
  const overlong = options.recipientsFromHeader
    ? overlongRecipientField(fields)
    : null;
  if (overlong !== null) {
    return Result.err(new OverlongRecipients({ field: overlong }));
  }
  const mailboxes = (name: string) =>
    fields.filter((f) => f.name === name).map((f) => parseMailbox(f.value));
  const [from, ...extraFrom] = mailboxes("from");
  if (from === undefined || extraFrom.length > 0) {
    return Result.err(new FromFieldCount());
  }
  return Result.ok({
    from,
    resentFrom: mailboxes("resent-from"),
    resentSender: mailboxes("resent-sender"),
    sender: mailboxes("sender"),
  });
};

// Mailbox tree rules shared by the store and the invariant checks.
import type { MailboxRole } from "@cubby/model";

/** The role Mailboxes created with the Account, in creation (and so id) order. */
export const ROLE_MAILBOXES: readonly MailboxRole[] = [
  "inbox",
  "drafts",
  "sent",
  "trash",
  "junk",
  "archive",
];

/** Canonical names of the role Mailboxes created with the Account. */
export const ROLE_NAMES: Record<MailboxRole, string> = {
  archive: "Archive",
  drafts: "Drafts",
  inbox: "Inbox",
  junk: "Junk",
  sent: "Sent",
  trash: "Trash",
};

/** Matches the Session's maxSizeMailboxName. */
export const MAX_MAILBOX_NAME_OCTETS = 200;
export const MAX_MAILBOX_DEPTH = 10;

/**
 * The Account job that removes a destroyed Mailbox's remaining Memberships, one slice a run, after
 * Mailbox/set destroy or IMAP DELETE removed the Mailbox row. Its payload names the Mailbox
 * (`{ mailboxId }`); until it finishes, those Memberships name a Mailbox that is gone.
 */
export const MAILBOX_DESTROY_JOB = "mailbox destroy";

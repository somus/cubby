// What JMAP Sharing (RFC 9670, draft-ietf-jmap-mail-sharing) adds to Mailboxes and their Emails,
// as views of the store's rights (ADR 0031, ADR 0033): `myRights` and `shareWith` rendered from
// letters, `shareWith` writes parsed into letters, and what a sharee sees of mail. The visibility
// predicate itself is the store's; no rights rule lives here.
import { decodePartBlobId } from "@cubby/mime";
import {
  heldOn,
  intersect,
  MAILBOX_RIGHTS,
  mailboxLetters,
  mailboxRights,
  readableMailboxes as readableOf,
  writesThroughShares,
} from "@cubby/store";
import type { MailboxRights, MailboxView, ShareAccess } from "@cubby/store";

import { mailboxCeiling } from "../core/permissions";
import type { SharedType } from "../core/share-with";
import type { MethodContext } from "../core/types";
import { subscriberOf } from "./common";
import type { ChangesReader } from "./common";

/** draft-ietf-jmap-mail-sharing §2: Mailbox `shareWith` and MailboxRights `mayShare`. */
export const MAIL_SHARE = "urn:ietf:params:jmap:mail:share";

type Ctx = Pick<
  MethodContext,
  "role" | "shares" | "sharesOnly" | "sharing" | "store"
>;

const readableCache = new WeakMap<ShareAccess, number[]>();

/**
 * The Mailboxes a sharee reads, read once per call; null for a caller whose Role reads every
 * Mailbox, whom the visibility predicate never touches (the owner's and a Grant holder's flows
 * read no shares table, ADR 0031).
 */
export const readableMailboxes = (
  ctx: Pick<MethodContext, "shares" | "sharesOnly">
): number[] | null => {
  const { shares } = ctx;
  if (shares === undefined || ctx.sharesOnly !== true) {
    return null;
  }
  let readable = readableCache.get(shares);
  if (readable === undefined) {
    readable = readableOf(shares);
    readableCache.set(shares, readable);
  }
  return readable;
};

/**
 * Whether the caller is a sharee who may not read `blobId`: any but a visible Email's message or
 * its parts, an Upload of the Account's included (ADR 0033). False for every other caller.
 */
export const shareeHidesBlob = (
  ctx: Pick<MethodContext, "shares" | "sharesOnly" | "store">,
  blobId: string
): boolean => {
  const { shares } = ctx;
  if (shares === undefined || ctx.sharesOnly !== true) {
    return false;
  }
  const hash = blobId.startsWith("b")
    ? blobId.slice(1)
    : decodePartBlobId(blobId)?.hash;
  return hash === undefined || !ctx.store.shareeBlobVisible(shares, hash);
};

/**
 * The caller's MailboxRights on a Mailbox: their Role's (none with shares alone) and their share's,
 * within a restricted app password's ceiling (`mailboxCeiling`, ADR 0065), a read-only one's that
 * of `read` alone (ADR 0056). `mayShare` holds only
 * while the Operator lets Users share (`sharing.objects`); a Mailbox with a role loses `x` (M3).
 */
export const mailboxRightsOf = (
  ctx: Pick<
    MethodContext,
    "allow" | "readOnly" | "role" | "shares" | "sharesOnly" | "sharing"
  >,
  mailboxId: string,
  hasRole: boolean
): MailboxRights => {
  const held = heldOn(
    ctx.sharesOnly === true ? null : ctx.role,
    ctx.shares ?? null,
    "Mailbox",
    mailboxId
  );
  const allow = ctx.readOnly === true ? (["read"] as const) : ctx.allow;
  const rights = mailboxRights(
    allow === undefined ? held : intersect(held, mailboxCeiling(allow)),
    hasRole
  );
  return ctx.sharing?.enabled === true
    ? rights
    : { ...rights, mayShare: false };
};

/**
 * Whether the caller writes through Mailbox shares: a sharee, or a reader by Grant beside their
 * Mailbox shares (ADR 0031's union). Their labels are not the owner's and train no Bayes model,
 * and they destroy and make Mailboxes by their letters (ADR 0057). A sharee always does, every
 * Email or Mailbox they cannot see `notFound`; a reader by Grant whose shares are of other types
 * alone stays read-only.
 */
export const throughShares = (
  ctx: Pick<MethodContext, "role" | "shares" | "sharesOnly">
): boolean =>
  ctx.role === "reader" &&
  writesThroughShares(ctx.shares, ctx.sharesOnly === true);

/**
 * Mailboxes as `shareWith` shares them: RFC 8621 §2's MailboxRights with `mayShare`, each sharee's
 * as granted, every key named (Bulwark compares all).
 */
export const MAILBOXES_SHARED: SharedType = {
  isDefault: () => false,
  letters: mailboxLetters,
  mayShareNew: (ctx) => mailboxRightsOf(ctx, "", false).mayShare,
  render: (letters) => mailboxRights(letters, false),
  rights: MAILBOX_RIGHTS,
  shares: (ctx) => ctx.store.mailboxShares(),
  write: (ctx, id, requests, context) =>
    ctx.store.setMailboxShares(id, requests, context),
};

/**
 * The Mailboxes the caller sees: a sharee's readable ones (`shareeMailboxes`), else every one, which
 * a Grant holder on a Shared Account has subscribed by default (M8).
 */
export const visibleMailboxes = (
  ctx: Ctx & Pick<MethodContext, "sharedAccount" | "subscriber">
): MailboxView[] =>
  ctx.shares !== undefined && ctx.sharesOnly === true
    ? ctx.store.shareeMailboxes(ctx.shares)
    : ctx.store.listMailboxes(subscriberOf(ctx), ctx.sharedAccount === true);

/**
 * Whose Mailbox, Email or Thread changes a call takes, and how they are read: a sharee is told only
 * of what they see (`shareeMailChangesSince`); every other caller of the type's Changes as their
 * Subscriber sees them.
 */
export const mailChangesReader =
  (type: "Mailbox" | "Email" | "Thread") =>
  (ctx: MethodContext): ChangesReader => {
    const { shares } = ctx;
    if (shares === undefined || ctx.sharesOnly !== true) {
      return { view: subscriberOf(ctx) };
    }
    return {
      pageOf: (since, size) =>
        ctx.store.shareeMailChangesSince(type, since, size, shares),
      // A sharee's Thread state is their Email state: what they see of a Thread moves with its Emails.
      view: subscriberOf(ctx),
    };
  };

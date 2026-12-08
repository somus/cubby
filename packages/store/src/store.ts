// The Account store: every mutation is one synchronous transaction over a Db.
import type { JSCalendarEvent } from "@cubby/calendar";
import type { DeliveryRecord, MailboxRole, Role } from "@cubby/model";
import type {
  AlreadyExists,
  CannotCalculateChanges,
  CannotUnsend,
  Forbidden,
  InvalidArguments,
  InvalidProperties,
  Limit,
  NotFound,
  OverQuota,
  RateLimit,
  Result,
  SieveIsActive,
  TooLarge,
} from "@cubby/result";
import type { Db } from "@cubby/sql";

import { secretEventIds } from "./calendars/calendar-events";
import type {
  CalendarDestroyError,
  EventCreated,
  EventInput,
  EventRecord,
  EventSet,
  EventViewer,
  EventWriteError,
} from "./calendars/calendar-events";
import type { ItipInput, ItipOutcome } from "./calendars/calendar-itip";
import type {
  CalendarNotificationView,
  NotificationHead,
  NotificationReader,
} from "./calendars/calendar-notifications";
import {
  calendarChanges,
  calendarChangesSince,
  calendarMembers,
  calendarObjects,
  calendarObjectsOfRows,
  eventHolder,
} from "./calendars/calendar-resources";
import type {
  CalendarChanges,
  CalendarPosition,
  EventCursor,
  EventRef,
  EventResource,
  FoundEvents,
} from "./calendars/calendar-resources";
import {
  createCalendar,
  destroyCalendar,
  forgetCalendarState,
  getCalendar,
  listCalendars,
  setDefaultCalendar,
  updateCalendar,
} from "./calendars/calendar-store";
import type {
  CalendarInput,
  CalendarPatch,
  CalendarView,
} from "./calendars/calendars";
import {
  applyItip,
  itipCapped,
  setScheduleStatus,
  writeEventResource,
} from "./calendars/event-dav-store";
import {
  createEvent,
  createEvents,
  destroyEvent,
  getEvents,
  getEventsWithin,
  listEventIds,
  replaceEvent,
} from "./calendars/event-store";
import {
  calendarNotificationHeads,
  calendarNotifications,
  dismissCalendarNotification,
  notificationChangesSince,
} from "./calendars/notification-store";
import { listParticipantIdentities } from "./calendars/participant-identities";
import type { ParticipantIdentityView } from "./calendars/participant-identities";
import { setDefaultParticipantIdentity } from "./calendars/participant-store";
import { calendarUserAddresses } from "./calendars/scheduling";
import type { ScheduleError, ScheduleMode } from "./calendars/scheduling";
import {
  createAddressBook,
  destroyAddressBook,
  getAddressBook,
  listAddressBooks,
  setDefaultAddressBook,
  updateAddressBook,
} from "./contacts/address-book-store";
import type {
  AddressBookInput,
  AddressBookPatch,
  AddressBookView,
} from "./contacts/address-books";
import { cardSyncMark, meCard, setMeCard } from "./contacts/card-dav-store";
import {
  bookCards,
  bookChangesSince,
  bookMembers,
  cardHome,
} from "./contacts/card-resources";
import type {
  BookChanges,
  BookPosition,
  CardRef,
  CardResource,
  FoundCard,
} from "./contacts/card-resources";
import {
  createCard,
  createCards,
  destroyCard,
  getCards,
  getCardsWithin,
  listCardIds,
  replaceCard,
} from "./contacts/card-store";
import { cardMedia, renderCards } from "./contacts/cards";
import type {
  BookDestroyError,
  CardCreated,
  CardInput,
  CardRecord,
  CardSet,
  CardWriteError,
} from "./contacts/cards";
import {
  contentQuota,
  expireUpload,
  expireUploads,
  initialize,
  quotaBudget,
  quotaLimitsChangedSince,
  readSettings,
  recordUpload,
  upload,
  usage,
  usedBytes,
  writeSettings,
} from "./core/account-store";
import type { AccountSettings, QuotaBudget, Usage } from "./core/account-store";
import {
  blobStatus,
  canDeleteBlob,
  confirmBlobDeleted,
  purgeContentBlobs,
  purgeHeld,
  retainUnreferencedBlob,
  storedParts,
} from "./core/blob-store";
import {
  DEFAULT_MAX_CHANGES,
  EVERY_USER,
  changeMark,
  changePosition,
  changePositions,
  changePositionsSince,
  changesSince,
  checkQueryFloor,
  mailboxesStampedSince,
  movesSoFar,
  ownStatesMovedSince,
  pruneHistory,
  stampsSoFar,
} from "./core/change-tracking";
import type { StateView } from "./core/change-tracking";
import type { ChangeMark, ChangePage, ChangePosition } from "./core/changes";
import type { BlobDeletionCursor } from "./core/content-roots";
import { DAY_MS, DESTROY_SLICE, StoreContext } from "./core/context";
import type { OwnStateType, StoreOptions, Subscriber } from "./core/context";
import type { ChangeType } from "./core/migrations";
import { parseId } from "./core/object-ids";
import type { QuotaCheck } from "./core/tx";
import {
  fetchMeta,
  imapMailboxes,
  mailboxDelta,
  mailboxSearch,
  mailboxStates,
  mailboxUids,
  putStructure,
} from "./imap/imap-read-store";
import {
  appendCopies,
  appendIn,
  copiesHeld,
  copyByUids,
  expunge,
  moveByUids,
  updateByUids,
} from "./imap/imap-write-store";
import type { CopyArgs, CopyError } from "./imap/imap-write-store";
import type {
  Appended,
  Copied,
  CopiedIn,
  CopiedObjectIds,
  CopyIn,
  Expunged,
  FetchExtras,
  FlagPatch,
  FlagsStored,
  ImapViewer,
  MailboxDelta,
  MailboxImapState,
  MailboxUids,
  MessageMeta,
} from "./imap/mailbox-imap";
import type {
  MailboxSearchKey,
  MailboxSearchOptions,
  MailboxSearchResult,
} from "./imap/mailbox-search";
import {
  addBayesCounts,
  bayesCounts,
  bayesDocument,
  bayesTotals,
  markTrained,
} from "./mail/bayes-store";
import type { BayesDocument } from "./mail/bayes-store";
import { destroyBudget } from "./mail/destroy-budget";
import type { DestroyBudget } from "./mail/destroy-budget";
import {
  autoEmptyCandidates,
  deliver,
  destroyEmail,
  destroyEmailBatch,
  destroyEmailBatchAs,
  destroyEmails,
  duplicateOf,
  setKeywords,
  setMailboxes,
  updateEmail,
  updateEmails,
} from "./mail/email-store";
import type {
  BayesLabel,
  ChangeOrigin,
  DeliverOutcome,
  DeliveryPlacement,
  DuplicateEmail,
  EmailPatch,
  EmailUpdate,
  EmailUpdateError,
} from "./mail/email-store";
import type {
  IdentityInput,
  IdentityPatch,
  IdentityView,
} from "./mail/identities";
import {
  createIdentity,
  destroyIdentity,
  getIdentity,
  listIdentities,
  updateIdentity,
} from "./mail/identity-store";
import {
  commitImported,
  createImport,
  destroyImport,
  expireImportCredentials,
  getImport,
  heldImports,
  importCredential,
  listImports,
  updateImport,
} from "./mail/import-store";
import type {
  HeldMessage,
  ImportCommit,
  ImportInput,
  ImportPatch,
  ImportView,
  ImportedMessage,
} from "./mail/imports";
import {
  createShare,
  destroyShare,
  getShare,
  listShares,
  recordShareDownload,
  updateShare,
} from "./mail/link-share-store";
import type {
  ShareInput,
  SharePatch,
  ShareView,
} from "./mail/link-share-store";
import { asideMailboxIds, renameRefusalOf } from "./mail/lookups";
import type { ShareCreator } from "./mail/lookups";
import {
  NO_ACTOR,
  createMailbox,
  destroyMailbox,
  removeDestroyedMailbox,
  undoMailboxCreate,
  updateMailbox,
} from "./mail/mailbox-store";
import type {
  DestroyMailboxError,
  MailboxOptions,
  MailboxPatch,
  NameError,
} from "./mail/mailbox-store";
import { protectEmail, replaceProtectedEmail } from "./mail/protection-store";
import {
  getEmail,
  getThreads,
  listEmailIds,
  listMailboxes,
  mailboxIdByRole,
} from "./mail/read-store";
import type { EmailView, MailboxView, ThreadView } from "./mail/read-store";
import { SEEN_GC_SLICE } from "./mail/seen";
import { collectSeen, forgetSeen, forgetSubscriber } from "./mail/seen-store";
import {
  abandonSieveBlob,
  activateSieveScript,
  activeScript,
  cacheSieveAst,
  claimNotification,
  createSieveScript,
  destroySieveScript,
  duplicateSeen,
  getSieveScript,
  listSieveScripts,
  pruneSieveState,
  recordDuplicates,
  updateSieveScript,
} from "./mail/sieve-store";
import type {
  SieveScriptInput,
  SieveScriptPatch,
  SieveScriptView,
} from "./mail/sieve-store";
import {
  countVacationRepliesSince,
  getVacation,
  lastVacationReply,
  pruneVacationReplies,
  recordVacationReply,
  setVacation,
} from "./mail/vacation-store";
import type { VacationPatch, VacationView } from "./mail/vacation-store";
import { purgeStaleFts } from "./mail/write-steps";
import {
  calendarAccess,
  calendarShares,
  setCalendarShares,
  shareeCalendarChangesSince,
} from "./sharing/calendar-share-store";
import type { CalendarAccess } from "./sharing/calendar-sharing";
import {
  listShareeMailboxes,
  mailboxShareOf,
  mailboxShares,
  setMailboxShares,
  shareeBlobVisible,
  shareeEmailIds,
  shareeEmailMailboxes,
  shareeMailChangesSince,
  shareeThreadIds,
  shareeThreads,
} from "./sharing/mailbox-share-store";
import {
  addShareNotification,
  addressBookShares,
  destroyShareNotification,
  floorUser,
  forgetSharee,
  listObjectShares,
  listShareNotifications,
  revokeObjectShare,
  setAddressBookShares,
  shareAccess,
  shareEdge,
  shareeAddressBooks,
  shareeCardIds,
  shareeChangesSince,
  subscribeAddressBook,
} from "./sharing/object-share-store";
import { sharedPrincipals } from "./sharing/object-shares";
import type {
  ShareAccess,
  ShareActor,
  ShareRequest,
  ShareTarget,
  ShareWriteError,
  shareEdgeOf,
} from "./sharing/object-shares";
import type { Letters, ShareKind } from "./sharing/rights";
import type { ShareNotificationView } from "./sharing/share-notifications";
import type { DsnReport } from "./submission/dsn-reports";
import { checkMdn, queueMdn, recordSmtpMdn } from "./submission/mdn-store";
import type {
  MdnInput,
  MdnQueueError,
  MdnRefusal,
} from "./submission/mdn-store";
import {
  addOutboundRisk,
  countContactsSince,
  countRecentRecipients,
  getSuppressedRecipient,
  hasContact,
  hasContactDomain,
  knowsAddress,
  readOutboundRisk,
  recordContact,
  recordSend,
  suppressRecipient,
} from "./submission/outbound-store";
import type { SuppressedRecipient } from "./submission/outbound-store";
import {
  applySubmissionEmailEffects,
  cancelSubmission,
  checkSendBudget,
  createSubmission,
  destroySubmission,
  emailForMessageId,
  finalizeSubmission,
  forceCancelSubmission,
  getSubmission,
  heldSubmissionsBy,
  listSubmissions,
  markSubmissionReservationReleased,
  markSubmissionStarted,
  pruneSmtpSubmissions,
  recordDsnReported,
  recordSentThreadRef,
  reserveHeldSubmission,
  submissionByKey,
  updateSubmission,
} from "./submission/submission-store";
import type {
  CreateSubmissionError,
  SubmissionCreated,
  SubmissionEmailEffects,
  SubmissionEmailOutcome,
  SubmissionFailureEffects,
  SubmissionInput,
  SubmissionPatch,
  SubmissionRevert,
  SubmissionView,
} from "./submission/submission-store";

/**
 * The Account store callers hold. Each method delegates to its domain module, named in the banner
 * above it, passing the StoreContext; a method's contract is its JSDoc here.
 */
export class AccountStore {
  private readonly ctx: StoreContext;

  constructor(db: Db, options: StoreOptions = {}) {
    this.ctx = new StoreContext(db, options);
  }

  // ---------------------------------------------------------------- mail/lookups.ts

  /**
   * Why `mailboxId` may not be renamed or moved (`renameRefusal`), or not found: read before a
   * RENAME makes the levels above its new name, so a refused one makes and spends nothing.
   */
  renameRefusalOf(
    mailboxId: string,
    mover?: ShareCreator
  ): NotFound | Forbidden | null {
    return renameRefusalOf(this.ctx, mailboxId, mover);
  }

  /** The Trash and Junk ids in that one statement, null for a role no Mailbox has. */
  asideMailboxIds(): { trash: string | null; junk: string | null } {
    return asideMailboxIds(this.ctx);
  }

  // ---------------------------------------------------------------- mail/write-steps.ts

  /**
   * One run of FTS_PURGE_JOB: deletes the full-text rows of destroyed Emails (`stale_fts`), lowest
   * id first, at most PURGE_ROWS of them holding at most PURGE_TEXT bytes of indexed text, read
   * before any is deleted; the first goes whatever its size. True while rows remain.
   */
  purgeStaleFts(): boolean {
    return purgeStaleFts(this.ctx);
  }

  // ---------------------------------------------------------------- core/account-store.ts

  /** Creates the six role Mailboxes. A no-op when the Account is already initialized. */
  initialize(accountId: string): void {
    return initialize(this.ctx, accountId);
  }

  settings(): AccountSettings {
    return readSettings(this.ctx);
  }

  /**
   * Replaces the Directory-owned settings cache. Only a change of the quota limits is a JMAP Change:
   * it updates the `storage` Quota and is remembered so Quota/changes can report every property.
   */
  writeSettings(settings: AccountSettings): void {
    return writeSettings(this.ctx, settings);
  }

  /**
   * Whether a quota limit changed after change id `since`. Only the latest limit change is
   * remembered, so the answer may be true for a page that ends before it; reporting every property
   * as changed is always allowed.
   */
  quotaLimitsChangedSince(since: number): boolean {
    return quotaLimitsChangedSince(this.ctx, since);
  }

  usage(): Usage {
    return usage(this.ctx);
  }

  /**
   * Quota `used`: the maintained `used_bytes` counter plus the SQLite size. One meta row is read, so
   * the cost does not grow with the Account.
   */
  usedBytes(): number {
    return usedBytes(this.ctx);
  }

  /**
   * The soft-limit check of one /set or /copy call's card and event writes (ADR 0028). Cards and
   * events count through the SQLite size, so the room is the soft limit less `usedBytes()`, read in
   * one statement at the first write that adds octets; each write that fits takes its octets from
   * it in memory. Past it a write is OverQuota, as an Email creation is.
   */
  contentQuota(): QuotaCheck {
    return contentQuota(this.ctx);
  }

  /**
   * A soft-limit check for a batch: `used_bytes` is read once and the batch's own additions are
   * counted in memory, while the SQLite size is read live, so the rows the batch writes count too.
   * A batch therefore stops where the same creations made one call at a time would, and never
   * passes the hard limit by more than one creation could.
   */
  quotaBudget(): QuotaBudget {
    return quotaBudget(this.ctx);
  }

  recordUpload(input: {
    blobId: string;
    size: number;
    sha256: string;
    expiresAt?: number;
  }): Result<void, InvalidProperties | OverQuota> {
    return recordUpload(this.ctx, input);
  }

  /** A live Upload's recorded size and content hash, or null. */
  upload(
    blobId: string,
    now: number = this.ctx.now()
  ): { size: number; sha256: string } | null {
    return upload(this.ctx, blobId, now);
  }

  /**
   * Ends an Upload now, as a temporary one the pull import streamed from is ended once its message
   * is stored: the upload expiry job deletes its object, then its row (`expireUploads`).
   */
  expireUpload(blobId: string): void {
    return expireUpload(this.ctx, blobId);
  }

  /** Confirms a batch only after its primary and replica objects were deleted. */
  expireUploads(
    ids: readonly string[],
    now: number = this.ctx.now()
  ): string[] {
    return expireUploads(this.ctx, ids, now);
  }

  // ---------------------------------------------------------------- mail/email-store.ts

  /**
   * Stores one delivered Email in one transaction: dedup by blob hash, threading, Memberships,
   * Keywords, counters, full-text rows, blob refcount, Changes and usage.
   */
  deliver(
    record: DeliveryRecord,
    placement: DeliveryPlacement
  ): Result<DeliverOutcome, InvalidProperties | NotFound> {
    return deliver(this.ctx, record, placement);
  }

  /**
   * The Email a delivery of `blobHash` would repeat, the oldest holding it; with `readable`, only
   * one in a Mailbox of those.
   */
  duplicateOf(
    blobHash: string,
    readable?: readonly number[] | null
  ): DuplicateEmail | null {
    return duplicateOf(this.ctx, blobHash, readable);
  }

  /**
   * Changes an Email's Keywords and, optionally, its Mailboxes in one transaction, with the label rules
   * of setMailboxes. Everything is validated before anything is written; a no-op writes nothing. A
   * viewer other than the owner changes their own `$seen` (`updateEmailIn`).
   */
  updateEmail(
    emailId: string,
    patch: EmailPatch,
    origin: ChangeOrigin,
    viewer: Subscriber = null
  ): Result<EmailUpdate, EmailUpdateError> {
    return updateEmail(this.ctx, emailId, patch, origin, viewer);
  }

  /**
   * Applies updates in order in one transaction. Named failures precede writes and affect only that
   * object; a storage exception rolls back the batch. A lazy iterable may plan against prior updates;
   * it runs inside the write transaction, so it must not await or call `mutate`. `ids`, the Emails
   * the updates may name, are noted for their counts in one statement before the first write
   * (ADR 0029); an Email they leave out is noted when its update comes.
   */
  updateEmails(
    updates: Iterable<readonly [string, EmailPatch]>,
    origin: ChangeOrigin,
    viewer: Subscriber = null,
    ids: readonly string[] = []
  ): Result<EmailUpdate, EmailUpdateError>[] {
    return updateEmails(this.ctx, updates, origin, viewer, ids);
  }

  /** Adds and removes Keywords. Keywords are lowercased; adding and removing the same one is invalid. */
  setKeywords(
    emailId: string,
    add: readonly string[],
    remove: readonly string[],
    origin: ChangeOrigin,
    viewer: Subscriber = null
  ): Result<EmailUpdate, EmailUpdateError> {
    return setKeywords(this.ctx, emailId, add, remove, origin, viewer);
  }

  /**
   * Sets the Email's Mailboxes, applying the label rules: trash or junk replaces every other Membership,
   * any other set is used as given, unchanged Memberships keep their uid, new ones get a fresh uid.
   */
  setMailboxes(
    emailId: string,
    mailboxIds: readonly string[],
    origin: ChangeOrigin
  ): Result<EmailUpdate, EmailUpdateError> {
    return setMailboxes(this.ctx, emailId, mailboxIds, origin);
  }

  /**
   * Destroys an Email: every Membership with a Tombstone, its rows, its blob reference and its
   * Thread link; `rateLimit` once `budget`, the request's, is spent. Without one, it is the only
   * destroy.
   */
  destroyEmail(
    emailId: string,
    budget: DestroyBudget = destroyBudget(1)
  ): Result<void, NotFound | Forbidden | RateLimit> {
    return destroyEmail(this.ctx, emailId, budget);
  }

  /**
   * Ordered per-object results for Email/set destroy; storage exceptions roll back the batch. How
   * the Emails count is read for all of them in one statement. Once `budget` is spent, each id left
   * is `rateLimit`, to be destroyed by a later request.
   */
  destroyEmailBatch(
    ids: readonly string[],
    budget: DestroyBudget = destroyBudget()
  ): Result<void, NotFound | Forbidden | RateLimit>[] {
    return destroyEmailBatch(this.ctx, ids, budget);
  }

  /**
   * Email/set destroy through Mailbox shares (ADR 0057 D3), with `destroyEmailBatch`'s ordered
   * results: each Email leaves the Mailboxes the caller `sees`, each Membership with its Tombstone,
   * which needs `removes` on every one of them, and is destroyed only when no Membership is left.
   * An Email in none they see is NotFound, as one that does not exist. A removal spends the budget
   * as a destroy does, so neither the answer nor a later `rateLimit` tells them hidden Memberships
   * stayed.
   */
  destroyEmailBatchAs(
    ids: readonly string[],
    rights: {
      sees: (mailboxId: number) => boolean;
      removes: (mailboxId: number) => boolean;
    },
    budget: DestroyBudget = destroyBudget()
  ): Result<void, NotFound | Forbidden | RateLimit>[] {
    return destroyEmailBatchAs(this.ctx, ids, rights, budget);
  }

  /**
   * Up to `limit` Emails, oldest id first, that entered the `role` Mailbox before `before`: the
   * auto-empty job's next batch. Age counts from the first retained Change at or after the
   * Membership's addedChange, which is never earlier than the move; when that Change has been
   * pruned the move predates the retained history and receivedAt is used.
   */
  autoEmptyCandidates(
    role: "trash" | "junk",
    before: number,
    limit: number
  ): string[] {
    return autoEmptyCandidates(this.ctx, role, before, limit);
  }

  /**
   * Retention batch: destroys up to 100 existing Emails in one change transaction, in order while
   * `budget`, the alarm's, lasts. How many it destroyed.
   */
  destroyEmails(
    ids: readonly string[],
    budget: DestroyBudget
  ): Result<number, InvalidArguments> {
    return destroyEmails(this.ctx, ids, budget);
  }

  // ---------------------------------------------------------------- mail/mailbox-store.ts

  /**
   * Creates a Mailbox with no role. Returns its id. Under a shared parent it is shared as the parent
   * is, by `actor` (`inheritSharesIn`); `shares`, a create's own `shareWith`, are written in the same
   * transaction, so a refused share makes no Mailbox. A `creator` makes it through their Mailbox
   * shares (`creatorRefusal`, ADR 0057 R8).
   */
  createMailbox(
    name: string,
    parentId: string | null = null,
    options: MailboxOptions = {},
    subscriber: Subscriber = null,
    actor: ShareActor = NO_ACTOR,
    shares?: {
      requests: readonly ShareRequest[];
      targets: ReadonlyMap<string, ShareTarget>;
    },
    creator?: ShareCreator
  ): Result<string, NameError | ShareWriteError> {
    return createMailbox(
      this.ctx,
      name,
      parentId,
      options,
      subscriber,
      actor,
      shares,
      creator
    );
  }

  /**
   * Updates a Mailbox's name, parent, sortOrder or subscription in one transaction. A subscription
   * is the `subscriber`'s. A change to it alone records an `updated` Change only they see; with
   * anything else, the one Change every User sees (ADR 0015). `sharee` is the Principal id of a
   * sharee changing their own subscription. Without a row a User is unsubscribed, but a Grant
   * holder, no sharee, on a `sharedAccount` is subscribed. A `mover` renames and moves through
   * Mailbox shares (`planMailboxUpdate`), one they do not read not found.
   */
  updateMailbox(
    mailboxId: string,
    patch: MailboxPatch,
    subscriber: Subscriber = null,
    sharee: string | null = null,
    mover?: ShareCreator,
    sharedAccount = false
  ): Result<void, NotFound | NameError | Forbidden> {
    return updateMailbox(
      this.ctx,
      mailboxId,
      patch,
      subscriber,
      sharee,
      mover,
      sharedAccount
    );
  }

  /**
   * Destroys a Mailbox without a role or children (RFC 8621 Mailbox/set destroy) in one transaction.
   * Without `onDestroyRemoveEmails` a non-empty Mailbox is refused with mailboxHasEmail. With it, one
   * slice of its Emails leaves it at once, and an Email left with no Membership is destroyed; the
   * Mailbox row goes now, and while Memberships remain a MAILBOX_DESTROY_JOB removes them a slice a
   * run (`removeDestroyedMailbox`). The slice here is within `budget`, the request's; without one no
   * slice is removed here and the job takes them all, so one call destroying many Mailboxes removes
   * at most one slice. True when a slice was removed here.
   *
   * A `destroyer` through Mailbox shares (ADR 0057 R9) needs `x` on it, one they do not read not
   * found, and is answered as the owner is for its children and Emails, seen or not. Their removals
   * keep D3: an Email goes only with its last Membership, hidden ones kept, and each removal spends
   * the budget as a destroy does, so no later `rateLimit` tells how many Emails kept one. The owner
   * is told by a `share child alarm` (`dropSharesIn`).
   */
  destroyMailbox(
    mailboxId: string,
    onDestroyRemoveEmails: boolean,
    actor: ShareActor = NO_ACTOR,
    budget: DestroyBudget | null = destroyBudget(),
    destroyer?: ShareCreator
  ): Result<boolean, DestroyMailboxError> {
    return destroyMailbox(
      this.ctx,
      mailboxId,
      onDestroyRemoveEmails,
      actor,
      budget,
      destroyer
    );
  }

  /**
   * Undoes a Mailbox an IMAP CREATE or RENAME made before a later level was refused: destroyed, and
   * the owner's pending notice of it as a child made through a share dropped, since the undo is
   * the server's, not the maker's (ADR 0057 D4). Its other sharees keep the notices of the share
   * given and taken back. Only one made `throughShares` has a notice to drop.
   */
  undoMailboxCreate(
    mailboxId: string,
    actor: ShareActor,
    throughShares: boolean
  ): void {
    return undoMailboxCreate(this.ctx, mailboxId, actor, throughShares);
  }

  /**
   * One run of MAILBOX_DESTROY_JOB: removes the next slice of a destroyed Mailbox's Memberships in
   * one transaction, within `budget`, the alarm's. True while Memberships remain.
   */
  removeDestroyedMailbox(mailboxId: number, budget: DestroyBudget): boolean {
    return removeDestroyedMailbox(this.ctx, mailboxId, budget);
  }

  // ---------------------------------------------------------------- mail/seen-store.ts

  /**
   * Deletes a User's Mailbox subscriptions written before `before` (epoch ms), when their Grant is
   * revoked or created, so a new Grant holder starts from the defaults. Each Mailbox whose row goes
   * gets an `updated` Change only that User sees; no other User's state moves. Rows written at or
   * after `before` belong to a newer Grant and stay. Returns the number of rows deleted.
   */
  forgetSubscriber(userId: string, before: number): number {
    return forgetSubscriber(this.ctx, userId, before);
  }

  /**
   * Forgets a User's own `$seen` written before `before` (epoch ms), when their Grant is revoked or
   * created, so a new Grant starts from the shared values (ADR 0024). Their viewer id is retired in
   * one statement, and `SEEN_GC_JOB` deletes its rows later; rows written at or after the first
   * Change from `before` on belong to the newer Grant and move to a new viewer id, found through
   * those recent Changes. Their Email state gets a floor at this change, so their earlier states
   * are not answered, and each Mailbox whose counts moved for them records a Change only they see.
   * Writes nothing when no row would go, and says whether one went.
   */
  forgetSeen(userId: string, before: number): boolean {
    return forgetSeen(this.ctx, userId, before);
  }

  /**
   * One run of `SEEN_GC_JOB`: deletes up to `limit` rows of the oldest retired viewer id, its
   * `seen_thread_counts` first and then its own `$seen`, and the viewer id once it has none. Writes
   * no Change: nothing reads a retired viewer id's rows. True while rows remain.
   */
  collectSeen(limit: number = SEEN_GC_SLICE): boolean {
    return collectSeen(this.ctx, limit);
  }

  // ---------------------------------------------------------------- core/change-tracking.ts

  /**
   * Trims `changes` older than the age limit or beyond their row cap, and `tombstones` older than the
   * age limit or beyond their own row cap, whole change ids at a time, and records `oldest_change`
   * and `tombstone_floor`. Other Changes never cut Tombstones short (ADR 0020). A Tombstone's age is
   * its change id's, known only while a retained Change is older than the limit, so Tombstones may
   * outlive the age limit until one is. Also forgets the MDNs sent more than 30 days ago. Writes no
   * Change, so the counter does not move. Returns the last pruned change id.
   */
  pruneHistory(now: number = this.ctx.now()): number {
    return pruneHistory(this.ctx, now);
  }

  /**
   * Every push type's position in one metadata read, plus one Mailbox lookup for a Subscriber view.
   * Operation snapshots use this instead of reading the same Epoch once for every type. The
   * push-only EmailDelivery mark is the last inbound delivery's change id, or zero when absent.
   */
  changePositions(
    view: StateView = EVERY_USER
  ): Record<string, ChangePosition> {
    return changePositions(this.ctx, view);
  }

  /** Where the Changes stand: the Epoch and the change counter, in one statement. */
  changeMark(): ChangeMark {
    return changeMark(this.ctx);
  }

  /**
   * Every push type's position as `changePositions()` reads it, once the Epoch or the change counter
   * moved from `since`, else null; with the mark they stand at. Each commit with a Change moves the
   * counter, so a type's position cannot move alone. One statement, which reads the mark's two rows
   * alone when nothing moved.
   */
  changePositionsSince(since: ChangeMark): {
    mark: ChangeMark;
    positions: Record<string, ChangePosition> | null;
  } {
    return changePositionsSince(this.ctx, since);
  }

  /**
   * The Epoch and the last change that wrote a Change of `type` that `view` takes in (ADR 0015).
   */
  changePosition(
    type: string,
    view: StateView = EVERY_USER
  ): Result<ChangePosition, InvalidArguments> {
    return changePosition(this.ctx, type, view);
  }

  /** A position in the record of moved own states, for `ownStatesMovedSince`. */
  movesSoFar(): number {
    return movesSoFar(this.ctx);
  }

  /** A position in the record of stamped Mailboxes, for `mailboxesStampedSince`. */
  stampsSoFar(): number {
    return stampsSoFar(this.ctx);
  }

  /**
   * The Mailboxes whose HIGHESTMODSEQ moved after `stampsSoFar()` gave `since`: those whose
   * Memberships, Tombstones or member Emails every User sees changed (ADR 0035). One User's own
   * `$seen` moves none of them.
   */
  mailboxesStampedSince(since: number): string[] {
    return mailboxesStampedSince(this.ctx, since);
  }

  /** Each Subscriber with the types of their own states that moved after `movesSoFar()` gave `since`. */
  ownStatesMovedSince(since: number): Map<Subscriber, OwnStateType[]> {
    return ownStatesMovedSince(this.ctx, since);
  }

  /**
   * Refuses query results as of change id `since` from before the type's query floor,
   * `meta.query_floor_<type>`: a migration that changes how the type's queries sort or match sets
   * it, because no Change records the moved results. The Change log itself stays valid for /changes.
   */
  checkQueryFloor(
    type: ChangeType,
    since: number
  ): Result<void, CannotCalculateChanges> {
    return checkQueryFloor(this.ctx, type, since);
  }

  /**
   * The changes of `type` after `since`, collapsed per object. Pages end on a whole change id; a
   * single change id larger than `maxChanges` is paged with a position that has an offset. Only the
   * Changes `view` takes in are read and counted (`changePosition`).
   */
  changesSince(
    type: string,
    since: ChangePosition,
    maxChanges: number = DEFAULT_MAX_CHANGES,
    view: StateView = EVERY_USER
  ): Result<ChangePage, CannotCalculateChanges | InvalidArguments> {
    return changesSince(this.ctx, type, since, maxChanges, view);
  }

  // ---------------------------------------------------------------- mail/identity-store.ts

  listIdentities(): IdentityView[] {
    return listIdentities(this.ctx);
  }

  getIdentity(identityId: string): IdentityView | null {
    return getIdentity(this.ctx, identityId);
  }

  /** Creates an Identity and returns its id. The caller has checked the address against the Directory. */
  createIdentity(input: IdentityInput): Result<string, InvalidProperties> {
    return createIdentity(this.ctx, input);
  }

  /** Changes an Identity's mutable properties; an unchanged patch writes nothing. */
  updateIdentity(
    identityId: string,
    patch: IdentityPatch
  ): Result<void, NotFound> {
    return updateIdentity(this.ctx, identityId, patch);
  }

  /** Destroys an Identity; one with mayDelete false is refused with Forbidden. */
  destroyIdentity(identityId: string): Result<void, NotFound | Forbidden> {
    return destroyIdentity(this.ctx, identityId);
  }

  // ---------------------------------------------------------------- contacts/address-book-store.ts

  /**
   * The Address books as `subscriber` has them: the owner's `isSubscribed`, or the User's own.
   * Without one of their own a User is unsubscribed, but subscribed with `subscribedByDefault`, a
   * Grant holder on a Shared Account (K2).
   */
  listAddressBooks(
    subscriber: Subscriber = null,
    subscribedByDefault = false
  ): AddressBookView[] {
    return listAddressBooks(this.ctx, subscriber, subscribedByDefault);
  }

  getAddressBook(
    bookId: string,
    subscriber: Subscriber = null,
    subscribedByDefault = false
  ): AddressBookView | null {
    return getAddressBook(this.ctx, bookId, subscriber, subscribedByDefault);
  }

  /**
   * Creates an Address book, with its first shares in the same transaction: a refused share makes
   * none. A `subscriber` other than the owner is subscribed to it, unless the input says otherwise.
   */
  createAddressBook(
    input: AddressBookInput,
    shares?: {
      requests: readonly ShareRequest[];
      actor: ShareActor;
      targets: ReadonlyMap<string, ShareTarget>;
    },
    subscriber: Subscriber = null
  ): Result<string, InvalidProperties | ShareWriteError> {
    return createAddressBook(this.ctx, input, shares, subscriber);
  }

  /**
   * Changes an Address book's client-set properties; an unchanged patch writes nothing. The
   * `isSubscribed` of a `subscriber` other than the owner is their own, with a Change only they see;
   * `subscribedByDefault` is `listAddressBooks`'s, so setting their default writes nothing.
   */
  updateAddressBook(
    bookId: string,
    patch: AddressBookPatch,
    subscriber: Subscriber = null,
    subscribedByDefault = false
  ): Result<void, NotFound | InvalidProperties> {
    return updateAddressBook(
      this.ctx,
      bookId,
      patch,
      subscriber,
      subscribedByDefault
    );
  }

  /**
   * Destroys an Address book. The default book is Forbidden (ADR 0025 D8); one that holds cards is
   * AddressBookHasContents unless `removeContents` (RFC 9610 §2.3).
   */
  destroyAddressBook(
    bookId: string,
    removeContents: boolean,
    actor: ShareActor = NO_ACTOR
  ): Result<void, BookDestroyError> {
    return destroyAddressBook(this.ctx, bookId, removeContents, actor);
  }

  /**
   * Makes `bookId` the default book, and returns the ids of the books whose `isDefault` changed:
   * none when it is the default already (RFC 9610 §2.3 `onSuccessSetIsDefault`).
   */
  setDefaultAddressBook(bookId: string): Result<string[], NotFound> {
    return setDefaultAddressBook(this.ctx, bookId);
  }

  // ---------------------------------------------------------------- sharing/object-share-store.ts

  /** Every Address book's shares, by book id then Principal id, for `shareWith`. */
  addressBookShares(): Map<string, Map<string, Letters>> {
    return addressBookShares(this.ctx);
  }

  /** A Principal's shares here, read once per call, so a revocation applies at once. */
  shareAccess(principalId: string, userId: string): ShareAccess {
    return shareAccess(this.ctx, principalId, userId);
  }

  /**
   * Applies a `shareWith` write to an Address book (`setSharesIn`): the ceiling, the caps, and the
   * jobs that tell the Directory, the sharees, the audit log and the owner.
   */
  setAddressBookShares(
    bookId: string,
    requests: readonly ShareRequest[],
    context: {
      actor: ShareActor;
      targets: ReadonlyMap<string, ShareTarget>;
    }
  ): Result<void, NotFound | ShareWriteError> {
    return setAddressBookShares(this.ctx, bookId, requests, context);
  }

  /**
   * A sharee's own `isSubscribed` of an Address book shared with them: a Change only they see, and a
   * `share edge` job, since the Session lists the Account only while they are subscribed to one.
   */
  subscribeAddressBook(
    bookId: string,
    sharee: { userId: string; principalId: string },
    isSubscribed: boolean
  ): Result<void, NotFound> {
    return subscribeAddressBook(this.ctx, bookId, sharee, isSubscribed);
  }

  /** The Address books a sharee may read, with their own `isSubscribed`. */
  shareeAddressBooks(access: ShareAccess): AddressBookView[] {
    return shareeAddressBooks(this.ctx, access);
  }

  /**
   * The cards of `ids` a sharee may read, those in a book shared with them; with `ids` null, every
   * such card, in id order.
   */
  shareeCardIds(access: ShareAccess, ids: readonly string[] | null): string[] {
    return shareeCardIds(this.ctx, access, ids);
  }

  /**
   * A sharee's AddressBook or ContactCard changes after `since`, kept to what they may read
   * (`shareeBookChanges`, `shareeCardChanges`). Card removal records older than their floor cannot
   * say what left a book, so such a state is not answered.
   */
  shareeChangesSince(
    type: "AddressBook" | "ContactCard",
    since: ChangePosition,
    maxChanges: number,
    access: ShareAccess
  ): Result<ChangePage, CannotCalculateChanges | InvalidArguments> {
    return shareeChangesSince(this.ctx, type, since, maxChanges, access);
  }

  /**
   * Removes every share of a Principal whose User is gone, with their own state here; returns how
   * many there were. The Directory's edge follows through the `share edge` job.
   */
  forgetSharee(principalId: string): number {
    return forgetSharee(this.ctx, principalId);
  }

  /**
   * Sets a floor on a User's own states of the shared types (AddressBook, ContactCard, Calendar,
   * CalendarEvent, CalendarEventNotification, Mailbox, Email): a Grant made or revoked beside their Object shares
   * changed what they see, which no Change records (ADR 0031).
   */
  floorUser(userId: string): void {
    return floorUser(this.ctx, userId);
  }

  /** Every Object share, in key order, for the Operator. */
  listObjectShares(): {
    kind: ShareKind;
    objectId: string;
    principalId: string;
    rights: Letters;
  }[] {
    return listObjectShares(this.ctx);
  }

  /**
   * The Operator revokes one Object share: the sharee is told and the Directory's edge follows, as
   * for any share change, with no ceiling or count. False when there was none.
   */
  revokeObjectShare(share: {
    kind: ShareKind;
    objectId: string;
    principalId: string;
  }): boolean {
    return revokeObjectShare(this.ctx, share);
  }

  /** A Principal's reach of this Account, as the `share edge` job tells the Directory. */
  shareEdge(principalId: string): ReturnType<typeof shareEdgeOf> {
    return shareEdge(this.ctx, principalId);
  }

  /** Every Principal with a share here. */
  sharedPrincipals(): string[] {
    return sharedPrincipals(this.ctx.db);
  }

  /** The ShareNotifications this Account's Principal received, oldest first. */
  listShareNotifications(): ShareNotificationView[] {
    return listShareNotifications(this.ctx);
  }

  /** Records a ShareNotification once (`addNotificationIn`); says whether it was new. */
  addShareNotification(notice: ShareNotificationView): boolean {
    return addShareNotification(this.ctx, notice);
  }

  destroyShareNotification(id: string): Result<void, NotFound> {
    return destroyShareNotification(this.ctx, id);
  }

  // ---------------------------------------------------------------- mail/protection-store.ts

  /**
   * Keeps an Email from destroy and from any change of its Mailboxes until `until` (epoch ms): the
   * owner's notice of a new or widened share (ADR 0031). Writes no Change.
   */
  protectEmail(emailId: string, until: number): void {
    return protectEmail(this.ctx, emailId, until);
  }

  /**
   * Protects `emailId` until `until` and destroys `replaced`, protected or not, in one transaction:
   * the owner's share digest a newer one replaces (ADR 0031).
   */
  replaceProtectedEmail(
    replaced: string | null,
    emailId: string,
    until: number
  ): void {
    return replaceProtectedEmail(this.ctx, replaced, emailId, until);
  }

  // ---------------------------------------------------------------- contacts/card-store.ts

  /** The cards of `ids` that exist, by id; malformed ids are left out. */
  getCards(ids: readonly string[]): Map<string, CardRecord> {
    return getCards(this.ctx, ids);
  }

  /** The cards of `ids` whose JSON is at most `budget` octets in all (`readCardsWithin`). */
  getCardsWithin(
    ids: readonly string[],
    budget: number
  ): Result<Map<string, CardRecord>, TooLarge> {
    return getCardsWithin(this.ctx, ids, budget);
  }

  /** The cards of `ids` as ContactCard/get answers them, within `budget` (`renderCards`). */
  renderCards(
    ids: readonly string[],
    limits: { budget: number; inline: number }
  ): Result<Map<string, CardRecord>, TooLarge> {
    return renderCards(this.ctx.db, ids, limits);
  }

  /** The photo a `k` blobId names, or null (`cardMedia`). */
  cardMedia(blobId: string): Uint8Array | null {
    return cardMedia(this.ctx.db, blobId);
  }

  listCardIds(): string[] {
    return listCardIds(this.ctx);
  }

  /**
   * Creates a Contact card (`createCardIn`); returns its id and the properties the store set. A
   * /set or /copy call passes its one `contentQuota`; a lone write gets its own.
   */
  createCard(
    input: CardInput,
    quota: QuotaCheck = contentQuota(this.ctx)
  ): Result<{ id: string; set: CardSet }, CardWriteError> {
    return createCard(this.ctx, input, quota);
  }

  /**
   * Creates cards in one transaction (`createCardsIn`), each answered as `createCard` would answer
   * it alone: a /copy call's copies, which share its `contentQuota`.
   */
  createCards(
    inputs: readonly CardInput[],
    quota: QuotaCheck = contentQuota(this.ctx)
  ): CardCreated[] {
    return createCards(this.ctx, inputs, quota);
  }

  /** Replaces a card's Card and books (`replaceCardIn`); returns the properties the store set. */
  replaceCard(
    cardId: string,
    input: CardInput,
    quota: QuotaCheck = contentQuota(this.ctx)
  ): Result<CardSet, NotFound | CardWriteError> {
    return replaceCard(this.ctx, cardId, input, quota);
  }

  destroyCard(cardId: string): Result<void, NotFound> {
    return destroyCard(this.ctx, cardId);
  }

  // ---------------------------------------------------------------- contacts/card-dav-store.ts

  /** The members of the book `refs` name (`bookCards`); none for a malformed book id. */
  bookCards(bookId: string, refs: readonly CardRef[]): FoundCard[] {
    const id = parseId(bookId);
    return id === null ? [] : bookCards(this.ctx.db, id, refs);
  }

  /** A card with the book CardDAV names it in (`cardHome`), or null. */
  cardHome(cardId: number): (CardResource & { bookId: number }) | null {
    return cardHome(this.ctx.db, cardId);
  }

  /** A page of the book's members in id order (`bookMembers`). */
  bookMembers(bookId: string, after: number, limit: number): CardResource[] {
    const id = parseId(bookId);
    return id === null ? [] : bookMembers(this.ctx.db, id, after, limit);
  }

  /** A page of the book's changes after `since` (`bookChangesSince`). */
  bookChangesSince(
    bookId: string,
    since: BookPosition,
    limit: number
  ): Result<BookChanges, CannotCalculateChanges> {
    return bookChangesSince(this.ctx.db, parseId(bookId) ?? 0, since, limit);
  }

  /**
   * Where the contacts stand for CardDAV (ADR 0061), in one statement: the Epoch, the change
   * counter, and the ContactCard and AddressBook states, which every book's ctag is made of, as
   * `cards` keeps no book.
   */
  cardSyncMark(): {
    epoch: number;
    counter: number;
    cards: number;
    books: number;
  } {
    return cardSyncMark(this.ctx);
  }

  /**
   * The card CardDAV's `CS:me-card` names (ADR 0061), by id, while it exists: a meta key of the
   * Account, so it travels with a backup and a move.
   */
  meCard(): number | null {
    return meCard(this.ctx);
  }

  /** Sets or, with null, clears the card `meCard` names. */
  setMeCard(cardId: number | null): void {
    return setMeCard(this.ctx, cardId);
  }

  // ---------------------------------------------------------------- calendars/calendar-store.ts

  /**
   * The Calendars as `subscriber` has them: the owner's values, or the User's own (JMAP Calendars
   * 4.3). Without a value of their own a User is unsubscribed, but subscribed with
   * `subscribedByDefault`, a Grant holder on a Shared Account (CAL2).
   */
  listCalendars(
    subscriber: Subscriber = null,
    subscribedByDefault = false
  ): CalendarView[] {
    return listCalendars(this.ctx, subscriber, subscribedByDefault);
  }

  getCalendar(
    calendarId: string,
    subscriber: Subscriber = null,
    subscribedByDefault = false
  ): CalendarView | null {
    return getCalendar(this.ctx, calendarId, subscriber, subscribedByDefault);
  }

  /**
   * Creates a Calendar and returns its id; an Account holds at most `MAX_CALENDARS`. A User other
   * than the owner gives the row only its name, description, color and time zone, which others
   * inherit, and keeps the rest as their own values, subscribed (JMAP Calendars 4).
   */
  createCalendar(
    input: CalendarInput,
    subscriber: Subscriber = null,
    shares?: {
      requests: readonly ShareRequest[];
      actor: ShareActor;
      targets: ReadonlyMap<string, ShareTarget>;
    }
  ): Result<string, InvalidProperties | OverQuota | ShareWriteError> {
    return createCalendar(this.ctx, input, subscriber, shares);
  }

  /**
   * Changes a Calendar's client-set properties as `subscriber` has them; an unchanged patch writes
   * nothing. A User other than the owner changes only their own values, with a Change only they
   * see, but for the description, which every User shares (JMAP Calendars 4.3). With `writesShared`
   * (an admin of a Shared Account, which has no owner) their name, color and time zone are the
   * Calendar's, which every User without their own inherits, unless they hold their own already.
   * `subscribedByDefault` is `listCalendars`'s: setting the subscription a User has by default
   * writes nothing.
   */
  updateCalendar(
    calendarId: string,
    patch: CalendarPatch,
    subscriber: Subscriber = null,
    writesShared = false,
    subscribedByDefault = false
  ): Result<void, NotFound | InvalidProperties> {
    return updateCalendar(
      this.ctx,
      calendarId,
      patch,
      subscriber,
      writesShared,
      subscribedByDefault
    );
  }

  /**
   * Forgets a User's own values of Calendars and events written before `before` (epoch ms), when
   * their Grant is revoked or created, so a new Grant starts from the defaults (JMAP Calendars 4.3,
   * 5.4). Each Calendar whose row goes gets a Change only they see. Event rows may be an Account's
   * worth, so their CalendarEvent state gets a floor at this change instead, as `forgetSeen` gives
   * the Email state. Rows written at or after `before` belong to the newer Grant and stay.
   */
  forgetCalendarState(userId: string, before: number): void {
    return forgetCalendarState(this.ctx, userId, before);
  }

  /**
   * Destroys a Calendar. The default Calendar is Forbidden (ADR 0027); one that holds events is
   * CalendarHasEvent unless `removeEvents` (JMAP Calendars 4.3), which destroys them.
   */
  destroyCalendar(
    calendarId: string,
    removeEvents: boolean,
    viewer: EventViewer,
    actor: ShareActor = NO_ACTOR
  ): Result<void, CalendarDestroyError> {
    return destroyCalendar(this.ctx, calendarId, removeEvents, viewer, actor);
  }

  /**
   * Makes `calendarId` the default Calendar, and returns the ids of the Calendars whose
   * `isDefault` changed: none when it is the default already (`onSuccessSetIsDefault`).
   */
  setDefaultCalendar(calendarId: string): Result<string[], NotFound> {
    return setDefaultCalendar(this.ctx, calendarId);
  }

  // ---------------------------------------------------------------- sharing/calendar-share-store.ts

  /** Every Calendar's shares, by Calendar id then Principal id, for `shareWith`. */
  calendarShares(): Map<string, Map<string, Letters>> {
    return calendarShares(this.ctx);
  }

  /**
   * Applies a `shareWith` write to a Calendar (`setSharesIn`): the ceiling, the caps, and the jobs
   * that tell the Directory, the sharees, the audit log and the owner.
   */
  setCalendarShares(
    calendarId: string,
    requests: readonly ShareRequest[],
    context: {
      actor: ShareActor;
      targets: ReadonlyMap<string, ShareTarget>;
    }
  ): Result<void, NotFound | ShareWriteError> {
    return setCalendarShares(this.ctx, calendarId, requests, context);
  }

  /**
   * What a caller whose rights are decided Calendar by Calendar holds (`calendarAccessOf`): their
   * Role's letters, none with shares alone, and their shares', and their own calendar addresses.
   */
  // fallow-ignore-next-line unused-class-member -- public JMAP store API
  calendarAccess(
    role: Role | null,
    shares: ShareAccess,
    addresses: Iterable<string>
  ): CalendarAccess {
    return calendarAccess(this.ctx, role, shares, addresses);
  }

  /**
   * A caller's Calendar or CalendarEvent changes after `since`, kept to the Calendars they read
   * (`shareeCalendarChanges`, `shareeEventChanges`). Event removal records older than their floor
   * cannot say what left a Calendar, so such a state is not answered.
   */
  shareeCalendarChangesSince(
    type: "Calendar" | "CalendarEvent",
    since: ChangePosition,
    maxChanges: number,
    userId: string,
    access: CalendarAccess
  ): Result<ChangePage, CannotCalculateChanges | InvalidArguments> {
    return shareeCalendarChangesSince(
      this.ctx,
      type,
      since,
      maxChanges,
      userId,
      access
    );
  }

  // ---------------------------------------------------------------- sharing/mailbox-share-store.ts

  /** Every Mailbox's shares, by Mailbox id then Principal id, for `shareWith`. */
  mailboxShares(): Map<string, Map<string, Letters>> {
    return mailboxShares(this.ctx);
  }

  /** A Principal's letters on a Mailbox, "" for no share: what IMAP SETACL's `+` and `-` change. */
  mailboxShareOf(mailboxId: string, principalId: string): Letters {
    return mailboxShareOf(this.ctx, mailboxId, principalId);
  }

  /**
   * Applies a `shareWith` write to a Mailbox (`setSharesIn`): the letters a Mailbox share gives for
   * now, the ceiling, the caps, and the jobs that tell the Directory, the sharees, the audit log
   * and the owner.
   */
  setMailboxShares(
    mailboxId: string,
    requests: readonly ShareRequest[],
    context: {
      actor: ShareActor;
      targets: ReadonlyMap<string, ShareTarget>;
    }
  ): Result<void, NotFound | ShareWriteError> {
    return setMailboxShares(this.ctx, mailboxId, requests, context);
  }

  /** The Mailboxes a sharee reads, with their own subscription and counts; hidden parents as null. */
  // fallow-ignore-next-line unused-class-member -- public store API, called only inside the store
  shareeMailboxes(access: ShareAccess): MailboxView[] {
    return listShareeMailboxes(this.ctx, access);
  }

  /** The readable Mailboxes of each of `emailIds` a sharee sees; an Email missing is not visible. */
  shareeEmailMailboxes(
    access: ShareAccess,
    emailIds: readonly number[]
  ): Map<number, string[]> {
    return shareeEmailMailboxes(this.ctx, access, emailIds);
  }

  /** The first `limit` Emails a sharee sees, in id order: an Email/get with `ids` null. */
  shareeEmailIds(access: ShareAccess, limit: number): string[] {
    return shareeEmailIds(this.ctx, access, limit);
  }

  /** The Threads of `threadIds` a sharee sees, each with their visible Emails only. */
  shareeThreads(
    access: ShareAccess,
    threadIds: Iterable<string>
  ): Map<string, ThreadView> {
    return shareeThreads(this.ctx, access, threadIds);
  }

  /** The first `limit` Threads a sharee sees, in id order: a Thread/get with `ids` null. */
  shareeThreadIds(access: ShareAccess, limit: number): string[] {
    return shareeThreadIds(this.ctx, access, limit);
  }

  /** Whether a sharee may download the message `hash` or one of its parts: a visible Email is it. */
  shareeBlobVisible(access: ShareAccess, hash: string): boolean {
    return shareeBlobVisible(this.ctx, access, hash);
  }

  /**
   * A sharee's Mailbox, Email or Thread changes after `since`, kept to what they see
   * (`shareeMailboxChanges`, `shareeEmailChanges`, `shareeThreadChanges`). Their Thread state is their
   * Email state, so a Thread page is read from the Email Changes. Tombstones older than
   * `tombstone_floor` cannot say what left a Mailbox, so such an Email or Thread state is not
   * answered (docs/jmap-conformance.md item M11).
   */
  shareeMailChangesSince(
    type: "Mailbox" | "Email" | "Thread",
    since: ChangePosition,
    maxChanges: number,
    access: ShareAccess
  ): Result<ChangePage, CannotCalculateChanges | InvalidArguments> {
    return shareeMailChangesSince(this.ctx, type, since, maxChanges, access);
  }

  // ---------------------------------------------------------------- calendars/notification-store.ts

  /** The notifications a reader sees, as their query filters and sorts them, oldest first. */
  calendarNotificationHeads(reader: NotificationReader): NotificationHead[] {
    return calendarNotificationHeads(this.ctx, reader);
  }

  /** The notifications of `ids` a reader sees, by id. */
  calendarNotifications(
    reader: NotificationReader,
    ids: readonly string[]
  ): Map<string, CalendarNotificationView> {
    return calendarNotifications(this.ctx, reader, ids);
  }

  /** Dismisses a notification for one reader (7.3); NotFound when they do not see it. */
  dismissCalendarNotification(
    reader: NotificationReader,
    id: string
  ): Result<void, NotFound> {
    return dismissCalendarNotification(this.ctx, reader, id);
  }

  /**
   * A User other than the owner's CalendarEventNotification changes after `since`: created and
   * updated only of those they see now, destroyed only of those they dismissed or could have seen
   * before the cap removed them (`goneFor`), so no id they never saw reaches them. Below the floor
   * an event made private or secret sets, the state is not answered.
   */
  notificationChangesSince(
    since: ChangePosition,
    maxChanges: number,
    reader: NotificationReader
  ): Result<ChangePage, CannotCalculateChanges | InvalidArguments> {
    return notificationChangesSince(this.ctx, since, maxChanges, reader);
  }

  // ---------------------------------------------------------------- calendars/event-store.ts

  /** The events of `ids` the viewer may see, by id; malformed ids are left out (`readEvents`). */
  getEvents(
    ids: readonly string[],
    viewer: EventViewer
  ): Map<string, EventRecord> {
    return getEvents(this.ctx, ids, viewer);
  }

  /** `getEvents` within `budget` octets of event JSON, checked before any is read. */
  getEventsWithin(
    ids: readonly string[],
    viewer: EventViewer,
    budget: number
  ): Result<Map<string, EventRecord>, TooLarge> {
    return getEventsWithin(this.ctx, ids, viewer, budget);
  }

  /** Which of `ids` are secret events (`secretEventIds`). */
  secretEventIds(ids: readonly string[]): Set<string> {
    return secretEventIds(this.ctx.db, ids);
  }

  /** Every event id the viewer may see, in id order. */
  listEventIds(viewer: EventViewer): string[] {
    return listEventIds(this.ctx, viewer);
  }

  /**
   * Creates an event (`createEventIn`); returns its id and the properties the store set. A /set or
   * /copy call passes its one `contentQuota`; a lone write gets its own.
   */
  createEvent(
    input: EventInput,
    viewer: EventViewer,
    quota: QuotaCheck = contentQuota(this.ctx),
    schedule = false
  ): Result<{ id: string; set: EventSet }, EventWriteError | ScheduleError> {
    return createEvent(this.ctx, input, viewer, quota, schedule);
  }

  /**
   * Creates events in one transaction (`createEventsIn`), each answered as `createEvent` would
   * answer it alone: a /copy call's copies, which share its `contentQuota`.
   */
  createEvents(
    inputs: readonly EventInput[],
    viewer: EventViewer,
    quota: QuotaCheck = contentQuota(this.ctx)
  ): EventCreated[] {
    return createEvents(this.ctx, inputs, viewer, quota);
  }

  /** Replaces an event's JSON and Calendar (`replaceEventIn`); returns the properties the store set. */
  replaceEvent(
    eventId: string,
    input: EventInput,
    viewer: EventViewer,
    quota: QuotaCheck = contentQuota(this.ctx),
    schedule = false
  ): Result<EventSet, NotFound | Forbidden | EventWriteError | ScheduleError> {
    return replaceEvent(this.ctx, eventId, input, viewer, quota, schedule);
  }

  destroyEvent(
    eventId: string,
    viewer: EventViewer,
    schedule = false
  ): Result<void, NotFound | Forbidden | ScheduleError> {
    return destroyEvent(this.ctx, eventId, viewer, schedule);
  }

  // ---------------------------------------------------------------- calendars/event-dav-store.ts

  /** The resources of the Calendar `refs` name (`calendarObjects`); none for a malformed id. */
  calendarObjects(
    calendarId: string,
    refs: readonly EventRef[]
  ): FoundEvents[] {
    const id = parseId(calendarId);
    return id === null ? [] : calendarObjects(this.ctx.db, id, refs);
  }

  /** The resources of the Calendar's rows `ids` (`calendarObjectsOfRows`). */
  calendarObjectsOfRows(
    calendarId: string,
    ids: readonly number[]
  ): FoundEvents[] {
    const id = parseId(calendarId);
    return id === null ? [] : calendarObjectsOfRows(this.ctx.db, id, ids);
  }

  /** The Calendar and resource holding `uid` (`eventHolder`), or null. */
  eventHolder(
    uid: string
  ): { calendarId: number; id: number; href: string | null } | null {
    return eventHolder(this.ctx.db, uid);
  }

  /** A page of the Calendar's resources in (change, row) order (`calendarMembers`). */
  calendarMembers(
    calendarId: string,
    after: EventCursor,
    limit: number
  ): EventResource[] {
    const id = parseId(calendarId);
    return id === null ? [] : calendarMembers(this.ctx.db, id, after, limit);
  }

  /** A page of the Calendar's changes after `since` (`calendarChangesSince`). */
  calendarChangesSince(
    calendarId: string,
    since: CalendarPosition,
    limit: number
  ): Result<CalendarChanges, CannotCalculateChanges> {
    return calendarChangesSince(
      this.ctx.db,
      parseId(calendarId) ?? 0,
      since,
      limit
    );
  }

  /** Each Calendar's last change, by id (`calendarChanges`). */
  calendarChanges(): Map<number, number> {
    return calendarChanges(this.ctx.db);
  }

  /**
   * Writes one CalDAV resource of the Calendar in one transaction, as its owner: `destroy` its rows
   * that go, then each of `writes` replaces the row of its `id` (stored as `before`), from any
   * Calendar, or, without one, creates a row; every row written is named `href` when it is given.
   * Nothing is written when any step is refused. With `schedule`, each row with participants
   * before or after schedules as ADR 0063 says (`scheduleRows`); a MOVE passes none.
   */
  writeEventResource(
    calendarId: string,
    resource: {
      href?: string;
      writes: readonly {
        id: string | null;
        event: JSCalendarEvent;
        before?: JSCalendarEvent;
      }[];
      destroy: readonly string[];
    },
    schedule?: Omit<ScheduleMode, "lenient">
  ): Result<void, NotFound | Forbidden | EventWriteError | ScheduleError> {
    return writeEventResource(this.ctx, calendarId, resource, schedule);
  }

  /** The Account's calendar user addresses, oldest Identity first (`calendarUserAddresses`). */
  calendarUserAddresses(): string[] {
    return calendarUserAddresses(this.ctx.db, readSettings(this.ctx));
  }

  /** Whether today's caps stop a received scheduling message from `sender` (`itipCappedIn`). */
  itipCapped(sender: string): boolean {
    return itipCapped(this.ctx, sender);
  }

  /** Applies a received scheduling message (`applyItipIn`) in one transaction. */
  applyItip(input: ItipInput): Result<ItipOutcome, EventWriteError> {
    return applyItip(this.ctx, input);
  }

  /** Records a scheduling message's outcome on its recipients (`setScheduleStatusIn`). */
  setScheduleStatus(
    eventId: string,
    addresses: readonly string[],
    status: readonly string[]
  ): Result<void, EventWriteError> {
    return setScheduleStatus(this.ctx, eventId, addresses, status);
  }

  // ---------------------------------------------------------------- calendars/participant-store.ts

  /** The Account's participant identities as `subscriber` sees them (JMAP Calendars §3). */
  listParticipantIdentities(subscriber: Subscriber): ParticipantIdentityView[] {
    return listParticipantIdentities(this.ctx.db, subscriber);
  }

  /** Makes an identity `subscriber`'s default; returns the ids whose `isDefault` changed. */
  setDefaultParticipantIdentity(
    subscriber: Subscriber,
    identityId: string
  ): Result<string[], NotFound> {
    return setDefaultParticipantIdentity(this.ctx, subscriber, identityId);
  }

  // ---------------------------------------------------------------- submission/submission-store.ts

  listSubmissions(): SubmissionView[] {
    return listSubmissions(this.ctx);
  }

  getSubmission(id: string): SubmissionView | null {
    return getSubmission(this.ctx, id);
  }

  /**
   * The one Email a Message-ID (without angle brackets) names: the Email with that Message-ID, or,
   * failing that, the sent Email whose Submission the provider accepted under that id, since
   * recipients see the provider's Message-ID, not ours (ADR 0009). Null when none or several do.
   */
  emailForMessageId(messageId: string): string | null {
    return emailForMessageId(this.ctx, messageId);
  }

  /**
   * Threads replies to a sent message: records the Message-ID the provider gave it under the
   * Submission's Thread, while that Thread exists. An SMTP Submission has no Thread: its provider id
   * goes under the Thread `thread_refs` holds for the client's Message-ID, the Sent copy's when the
   * client stored it first; otherwise the copy links it when it arrives (`linkSmtpSentCopy`). A
   * Message-ID already recorded keeps its Thread.
   */
  recordSentThreadRef(
    messageId: string,
    submission: Pick<SubmissionView, "threadId" | "messageId">
  ): void {
    return recordSentThreadRef(this.ctx, messageId, submission);
  }

  /**
   * Records a Submission and enqueues its send. Its onSuccess effects apply to the Email in the
   * same transaction (RFC 8621 §7.5); what undo needs to take them back is kept with it.
   */
  createSubmission(
    input: SubmissionInput
  ): Result<SubmissionCreated, CreateSubmissionError> {
    return createSubmission(this.ctx, input);
  }

  /**
   * The SMTP Submission that holds `submitKey`, made within `SUBMIT_KEY_WINDOW_MS` of `now`, or
   * null: a read, so the caller skips a reservation on the common retry. `createSubmission` checks
   * again in its transaction.
   */
  submissionByKey(
    submitKey: string,
    now: number = this.ctx.now()
  ): string | null {
    return submissionByKey(this.ctx, submitKey, now);
  }

  /**
   * Refuses `count` more recipients when the rolling day budget or the per-minute burst would
   * be exceeded. The description names the limit and when enough `send_log` rows in its window
   * will have aged out for the submission to fit. With `rolling` false (a held Submission, which
   * uses its budgets at release) only a count above a limit, which can never fit, is refused.
   */
  checkSendBudget(
    count: number,
    now: number = this.ctx.now(),
    rolling = true
  ): Result<void, RateLimit> {
    return checkSendBudget(this.ctx, count, now, rolling);
  }

  /**
   * The held Submissions `createdBy` made before `before` that have not gone out yet (still
   * `pending`): a revoked Grant cancels them.
   */
  heldSubmissionsBy(createdBy: string, before: number): string[] {
    return heldSubmissionsBy(this.ctx, createdBy, before);
  }

  /**
   * Takes a held Submission's budgets at its release, after the Directory reserved `day`: its
   * `send_log` rows and the reservation's day. Refused when it is gone or no longer pending, so the
   * caller releases the reservation it took.
   */
  reserveHeldSubmission(
    id: string,
    day: string | null
  ): Result<void, CannotUnsend> {
    return reserveHeldSubmission(this.ctx, id, day);
  }

  /**
   * Applies onSuccess effects to an Email in their own transaction, as when a cancel's own
   * onSuccessUpdateEmail follows its draft to the Email an undo stored again.
   */
  applySubmissionEmailEffects(
    emailId: string,
    effects: SubmissionEmailEffects
  ): SubmissionEmailOutcome {
    return applySubmissionEmailEffects(this.ctx, emailId, effects);
  }

  updateSubmission(
    id: string,
    patch: SubmissionPatch
  ): Result<void, NotFound | InvalidProperties> {
    return updateSubmission(this.ctx, id, patch);
  }

  markSubmissionStarted(id: string): Result<void, NotFound | CannotUnsend> {
    return markSubmissionStarted(this.ctx, id);
  }

  /**
   * User undo. The create's onSuccess effects are taken back first (`revert`), then `effects`, an
   * EmailSubmission/set update's onSuccess requests for this Submission (RFC 8621 §7.5), apply to
   * its Email, all in one transaction.
   */
  cancelSubmission(
    id: string,
    effects: SubmissionEmailEffects = {}
  ): Result<
    SubmissionEmailOutcome & { revert: SubmissionRevert },
    NotFound | CannotUnsend
  > {
    return cancelSubmission(this.ctx, id, effects);
  }

  /**
   * Suspension and revoked-Grant path: stops queued/retry work while retaining reservations for
   * accepted recipients. A Submission no recipient took ends `canceled` and the create's onSuccess
   * effects are taken back; one a recipient took ends `final` with them kept. An SMTP Submission's
   * recipients not yet accepted or failed fail with `unsentReply`, which its DSN reports.
   */
  forceCancelSubmission(
    id: string,
    unsentReply?: string
  ): Result<SubmissionFailureEffects, NotFound> {
    return forceCancelSubmission(this.ctx, id, unsentReply);
  }

  /** Marks the Directory reservation released after its external release hook succeeds. */
  markSubmissionReservationReleased(id: string): Result<void, NotFound> {
    return markSubmissionReservationReleased(this.ctx, id);
  }

  /**
   * Ends a send. A no-op when already finalized, including after a forced cancel. `accepted`
   * means at least one recipient was accepted; otherwise the Submission becomes `failed`, the
   * Email may be submitted again and the create's onSuccess effects are taken back. A Submission
   * created before onSuccess applied at create still applies its deferred effects here.
   */
  finalizeSubmission(
    id: string,
    accepted: boolean
  ): Result<SubmissionFailureEffects, NotFound | InvalidProperties> {
    return finalizeSubmission(this.ctx, id, accepted);
  }

  /**
   * Records the DSN actions a filed (or dropped) DSN reported, each in its recipient's `reported`,
   * so none is reported again. Not a reportable event: `settledAt` stays.
   */
  recordDsnReported(
    id: string,
    reports: readonly { recipient: string; action: DsnReport }[]
  ): void {
    return recordDsnReported(this.ctx, id, reports);
  }

  /** Destroys an inactive record; `effects` apply to its Email in the same transaction. */
  destroySubmission(
    id: string,
    effects: SubmissionEmailEffects = {}
  ): Result<SubmissionEmailOutcome, NotFound | Forbidden> {
    return destroySubmission(this.ctx, id, effects);
  }

  /**
   * The SMTP retention prune (ADR 0037): destroys up to `limit` finalized SMTP Submissions whose
   * last reportable event is older than `SMTP_SUBMISSION_RETENTION_MS`, releasing their MIME, and
   * clears the `submitKey` of every Submission past `SUBMIT_KEY_WINDOW_MS`. The number destroyed.
   */
  pruneSmtpSubmissions(now: number = this.ctx.now(), limit = 500): number {
    return pruneSmtpSubmissions(this.ctx, now, limit);
  }

  // ---------------------------------------------------------------- core/blob-store.ts

  /**
   * The body parts stored for each message of `hashes` an Email holds, read from its structure's
   * JSON without parsing it (every part carries one `"subParts":`), and whether it has a
   * message/rfc822 part, whose encapsulated parts the stored structure may not show. A message no
   * Email holds is missing.
   */
  storedParts(
    hashes: readonly string[]
  ): Map<string, { parts: number; messages: boolean }> {
    return storedParts(this.ctx, hashes);
  }

  /**
   * What the store knows of the object `hash`: null when no content root has a row for it, else
   * `referenced` when a root holds a reference, or `unreferenced` when every root is at zero refs (in
   * grace, or due to the blob delete job). A row means the object is in R2: the delete job removes
   * the rows only after the object.
   */
  blobStatus(hash: string): "referenced" | "unreferenced" | null {
    return blobStatus(this.ctx, hash);
  }

  canDeleteBlob(hash: string, now: number = this.ctx.now()): boolean {
    return canDeleteBlob(this.ctx, hash, now);
  }

  /**
   * Examines at most 100 due root rows through the deletion indexes. Eligibility is checked only
   * for that page, so an alternate live root cannot make one call scan the entire backlog.
   * The caller saves the cursor after processing the page, even if no hashes were eligible.
   * A null cursor ends the pass; the next pass starts at the beginning to revisit skipped roots.
   * Due rows that stay protected (held, or another root still live) are walked again every pass,
   * and so is a row that became due behind the cursor. A pass's first page also removes the
   * sharees' shadow blobs due by `now` (`purgeShareBlobs`).
   */
  purgeContentBlobs(
    now: number = this.ctx.now(),
    after?: BlobDeletionCursor
  ): { hashes: string[]; cursor: BlobDeletionCursor | null } {
    return purgeContentBlobs(this.ctx, now, after);
  }

  /**
   * Releases the blob references of Emails destroyed while `hold` was set, at most `limit` a call,
   * oldest first: each hash enters its grace period and the blob GC owns it from there. `more` says
   * rows remain for another call. A no-op while the hold is set, as when it is set again between
   * calls.
   */
  purgeHeld(limit: number = DESTROY_SLICE): {
    more: boolean;
    released: number;
  } {
    return purgeHeld(this.ctx, limit);
  }

  /**
   * Makes an object nothing references eligible for the blob delete job: when the hash has no
   * `blobs` row, inserts one with refcount 0 and `deleteAfter`, counting its size once per hash.
   * An existing row is left as it is. Inbound uses this for a message that a Sieve discard, reject
   * or redirect left unstored, so the object is removed later only if still unreferenced.
   * Returns whether a row was inserted.
   */
  retainUnreferencedBlob(
    hash: string,
    size: number,
    deleteAfter: number
  ): boolean {
    return retainUnreferencedBlob(this.ctx, hash, size, deleteAfter);
  }

  /**
   * Drops blob accounting once the caller has deleted the due object from R2 (the replica's copy is
   * left to expire, ADR 0041). Until then the rows and their bytes stay, and the next
   * `purgeContentBlobs` pass finds the hash again.
   */
  confirmBlobDeleted(hash: string, now: number = this.ctx.now()): boolean {
    return confirmBlobDeleted(this.ctx, hash, now);
  }

  // ---------------------------------------------------------------- mail/sieve-store.ts

  listSieveScripts(): SieveScriptView[] {
    return listSieveScripts(this.ctx);
  }

  getSieveScript(id: string): SieveScriptView | null {
    return getSieveScript(this.ctx, id);
  }

  /**
   * The active script, read alone through `sieve_one_active`, which allows one: every delivery asks,
   * and a listing returns each script's text.
   */
  activeScript(): SieveScriptView | null {
    return activeScript(this.ctx);
  }

  createSieveScript(
    input: SieveScriptInput
  ): Result<string, InvalidProperties> {
    return createSieveScript(this.ctx, input);
  }

  updateSieveScript(
    id: string,
    patch: SieveScriptPatch
  ): Result<void, NotFound | InvalidProperties> {
    return updateSieveScript(this.ctx, id, patch);
  }

  /**
   * Replaces a script's compiled form, a cache of its source that no JMAP property exposes, so no
   * Change is recorded. Delivery writes back a recompile with it.
   */
  cacheSieveAst(id: string, astJson: string): void {
    return cacheSieveAst(this.ctx, id, astJson);
  }

  /**
   * Hands a stored Sieve source whose script commit failed to the blob GC: a refcount-0 root in
   * its grace period, counted in usage until the GC deletes it. A hash that already has a Sieve
   * root is left alone.
   */
  abandonSieveBlob(hash: string, size: number): void {
    return abandonSieveBlob(this.ctx, hash, size);
  }

  destroySieveScript(id: string): Result<void, NotFound | SieveIsActive> {
    return destroySieveScript(this.ctx, id);
  }

  activateSieveScript(id: string | null): Result<void, NotFound> {
    return activateSieveScript(this.ctx, id);
  }

  /**
   * Whether a Sieve duplicate test saw `idHash` before and it has not expired (RFC 7352 §3). The
   * hash covers the handle and the id; the id itself is never stored.
   */
  duplicateSeen(idHash: string, now: number = this.ctx.now()): boolean {
    return duplicateSeen(this.ctx, idHash, now);
  }

  /**
   * Records what a Sieve run's duplicate tests saw, each until its `expiresAt`, a later one
   * replacing an earlier: called only for a run that finished (RFC 7352 §3), in the transaction
   * that commits the delivery.
   */
  recordDuplicates(
    entries: readonly { idHash: string; expiresAt: number }[]
  ): void {
    return recordDuplicates(this.ctx, entries);
  }

  /**
   * Takes one of the Account's `NOTIFY_HOURLY_CAP` Sieve notifications of the last hour, in the
   * caller's transaction: false, taking nothing, when they are spent.
   */
  claimNotification(now: number = this.ctx.now()): boolean {
    return claimNotification(this.ctx, now);
  }

  /**
   * Forgets the duplicate ids expired by `now` and the notifications older than the hourly cap's
   * window (the `vacation prune` job).
   */
  pruneSieveState(now: number = this.ctx.now()): void {
    return pruneSieveState(this.ctx, now);
  }

  // ---------------------------------------------------------------- mail/vacation-store.ts

  getVacation(): VacationView {
    return getVacation(this.ctx);
  }

  setVacation(patch: VacationPatch): Result<void, InvalidProperties> {
    return setVacation(this.ctx, patch);
  }

  /** Records a vacation reply to `address` under `handle`, stored with a ":" prefix. */
  recordVacationReply(
    address: string,
    handle: string,
    repliedAt: number = this.ctx.now()
  ): void {
    return recordVacationReply(this.ctx, address, handle, repliedAt);
  }

  /** When `address` last got a vacation reply under `handle`, or null. */
  lastVacationReply(address: string, handle: string): number | null {
    return lastVacationReply(this.ctx, address, handle);
  }

  /** How many vacation replies went out after `since`, for the hourly reply cap. */
  countVacationRepliesSince(since: number): number {
    return countVacationRepliesSince(this.ctx, since);
  }

  /** Forgets the vacation replies sent before `before` (the `vacation prune` job). */
  pruneVacationReplies(before: number): void {
    return pruneVacationReplies(this.ctx, before);
  }

  // ---------------------------------------------------------------- submission/mdn-store.ts

  /**
   * The Email an MDN may be sent for now, or why not (ADR 0023): it is gone (`notFound`), already
   * had one (`mdnAlreadySent`, by `$mdnsent` or the `mdn_sent` record), is in Junk or marked
   * `$junk` (`forbidden`), sending is suspended (`forbiddenToSend`), or the hourly MDN cap or the
   * shared recipient budget is spent (`rateLimit`). MDN/send asks before it reserves, and `queueMdn`
   * asks again in its transaction.
   */
  checkMdn(
    emailId: string,
    now: number = this.ctx.now()
  ): Result<EmailView, MdnRefusal> {
    return checkMdn(this.ctx, emailId, now);
  }

  /**
   * Counts an MDN an SMTP Submission carries against ADR 0023's hourly cap, shared with MDN/send,
   * and records it once per Submission, so a send job run again counts it once. Past the cap it is
   * refused and nothing is recorded.
   */
  recordSmtpMdn(submissionId: string): Result<void, RateLimit> {
    return recordSmtpMdn(this.ctx, submissionId);
  }

  /**
   * Queues an MDN in one transaction after `checkMdn` passes again: applies `updateEmail`, which
   * must leave the Email with `$mdnsent` (RFC 9007 §2.1), as a JMAP write; counts the recipient in
   * `send_log`; records the Email in `mdn_sent`; and inserts the `send` job `sendJob`, already
   * reserved. What the update did, for the implicit Email/set.
   */
  queueMdn(input: MdnInput): Result<SubmissionEmailOutcome, MdnQueueError> {
    return queueMdn(this.ctx, input);
  }

  // ---------------------------------------------------------------- submission/outbound-store.ts

  recordSend(recipient: string, at: number = this.ctx.now()): void {
    return recordSend(this.ctx, recipient, at);
  }

  countRecentRecipients(
    windowMs: number,
    now: number = this.ctx.now()
  ): number {
    return countRecentRecipients(this.ctx, windowMs, now);
  }

  getSuppressedRecipient(address: string): SuppressedRecipient | null {
    return getSuppressedRecipient(this.ctx, address);
  }

  /**
   * Records a suppression and never downgrades one: a permanent row (`until` NULL) stays
   * permanent with its reason; otherwise the later `until` wins, with its reason.
   */
  suppressRecipient(
    address: string,
    reason: string,
    until: number | null
  ): void {
    return suppressRecipient(this.ctx, address, reason, until);
  }

  addOutboundRisk(points: number, at: number = this.ctx.now()): number {
    return addOutboundRisk(this.ctx, points, at);
  }

  /**
   * Risk points in the window. Points are kept in hourly buckets, so the bucket straddling the
   * window's start counts in full: the sum may cover up to one hour more than `windowMs`.
   */
  readOutboundRisk(
    windowMs: number = DAY_MS,
    now: number = this.ctx.now()
  ): number {
    return readOutboundRisk(this.ctx, windowMs, now);
  }

  /**
   * Records a correspondent (`contacts`) the first time it is seen; `lastSeen` stays at that time, as
   * nothing reads it.
   * Warning: this does not maintain domain skeleton keys. Worker writes must go through
   * `recordAcceptance`, which updates both in the same transaction.
   */
  recordContact(address: string, at: number = this.ctx.now()): void {
    return recordContact(this.ctx, address, at);
  }

  hasContact(address: string): boolean {
    return hasContact(this.ctx, address);
  }

  /**
   * Whether `address` is a Correspondent's or any Contact card's (ADR 0025 D9): two primary-key
   * lookups in one statement. The spam relationship signal reads it; the send-risk check reads
   * Correspondents alone (`hasContact`).
   */
  knowsAddress(address: string): boolean {
    return knowsAddress(this.ctx, address);
  }

  /** Whether any correspondent has an address at `domain` (lowercase). */
  hasContactDomain(domain: string): boolean {
    return hasContactDomain(this.ctx, domain);
  }

  /** How many correspondents were first seen at or after `since`. */
  countContactsSince(since: number): number {
    return countContactsSince(this.ctx, since);
  }

  // ---------------------------------------------------------------- mail/bayes-store.ts

  /** The spam and ham counts of each of `tokens` that has any, by token. */
  bayesCounts(
    tokens: readonly string[]
  ): Map<string, { ham: number; spam: number }> {
    return bayesCounts(this.ctx, tokens);
  }

  /**
   * Adds `delta` to the `label` count of each distinct token and to the label's document total.
   * A positive delta creates missing tokens; a negative one only updates the tokens that exist and
   * deletes those it leaves at 0 and 0. `meta.bayes_token_rows` counts the rows; past `cap`, the
   * least recently updated go. The work is a lookup and a write per token, whatever the model's size.
   */
  addBayesCounts(
    tokens: readonly string[],
    label: "spam" | "ham",
    delta: number,
    at: number,
    cap: number
  ): void {
    return addBayesCounts(this.ctx, tokens, label, delta, at, cap);
  }

  /**
   * What Bayes training reads of an Email, the same fields delivery scored, and the label it was
   * last trained as; null once the Email is gone.
   */
  bayesDocument(emailId: number): BayesDocument | null {
    return bayesDocument(this.ctx, emailId);
  }

  /** Records the label an Email's tokens are now counted under. */
  markTrained(emailId: number, label: BayesLabel): void {
    return markTrained(this.ctx, emailId, label);
  }

  /** How many messages trained each label. */
  bayesTotals(): { hamDocs: number; spamDocs: number } {
    return bayesTotals(this.ctx);
  }

  // ---------------------------------------------------------------- mail/link-share-store.ts

  listShares(): ShareView[] {
    return listShares(this.ctx);
  }

  getShare(id: string): ShareView | null {
    return getShare(this.ctx, id);
  }

  /**
   * `input.id` and `input.token` are caller-generated, because the R2 copy is written under its final
   * id and token before this synchronous commit.
   */
  createShare(input: ShareInput): Result<void, InvalidProperties | OverQuota> {
    return createShare(this.ctx, input);
  }

  updateShare(
    id: string,
    patch: SharePatch
  ): Result<void, NotFound | InvalidProperties> {
    return updateShare(this.ctx, id, patch);
  }

  destroyShare(id: string): Result<void, NotFound> {
    return destroyShare(this.ctx, id);
  }

  recordShareDownload(id: string): Result<void, NotFound | Forbidden> {
    return recordShareDownload(this.ctx, id);
  }

  // ---------------------------------------------------------------- mail/import-store.ts

  listImports(): ImportView[] {
    return listImports(this.ctx);
  }

  getImport(id: string): ImportView | null {
    return getImport(this.ctx, id);
  }

  /** The sealed password of an Import that still holds one; it never leaves the Account. */
  importCredential(id: string): string | null {
    return importCredential(this.ctx, id);
  }

  /** Creates an Import; the Account runs one at a time, so another active one is `alreadyExists`. */
  createImport(
    input: ImportInput
  ): Result<void, AlreadyExists | InvalidProperties> {
    return createImport(this.ctx, input);
  }

  /** Changes an Import's status, progress or error; a final status deletes its credential. */
  updateImport(id: string, patch: ImportPatch): Result<ImportView, NotFound> {
    return updateImport(this.ctx, id, patch);
  }

  destroyImport(id: string): Result<void, NotFound> {
    return destroyImport(this.ctx, id);
  }

  /**
   * Deletes every credential past its `credentialExpiresAt` (7 days after the Import was created);
   * an Import that had not finished fails. Returns the ids it changed.
   */
  expireImportCredentials(now: number = this.ctx.now()): string[] {
    return expireImportCredentials(this.ctx, now);
  }

  /**
   * Commits one batch of a folder's messages, in UID order, in one transaction: each new message
   * through the delivery path with the folder's Mailbox and its Keywords; each duplicate (the same
   * content, the same Message-ID as an Email this Import created, or a message matched by
   * `heldImports` before its fetch) by adding that Mailbox to the Email already stored, unless the
   * folder is a view, Trash or Junk. The folder's progress moves to the last message handled. At
   * the soft limit the commit stops before the first message that does not fit, and the Import
   * pauses as `paused:quota`; it also stops before a message matched before its fetch that no
   * single Email matches any more.
   */
  commitImported(
    importId: string,
    folderIndex: number,
    messages: readonly ImportedMessage[]
  ): Result<ImportCommit, NotFound | InvalidProperties> {
    return commitImported(this.ctx, importId, folderIndex, messages);
  }

  /**
   * For each message of a pull-import batch, before its body is fetched, the one Email with its
   * Message-ID, Subject and Date (the discriminators of `importedMessageId`), its exact size and
   * its exact received date (the source's INTERNALDATE), or null when none or several have them.
   * The commit matches each again (`placeHeld`).
   */
  heldImports(messages: readonly HeldMessage[]): (number | null)[] {
    return heldImports(this.ctx, messages);
  }

  // ---------------------------------------------------------------- imap/imap-read-store.ts

  /**
   * The Mailboxes LIST shows `viewer`, each with the letters MYRIGHTS prints (ADR 0038): a sharee's
   * readable ones, one under a parent they do not read at the top, with no more than their share
   * gives; everyone else's every Mailbox with `letters`. A role Mailbox lacks `x` (M3), and a Grant
   * holder on a `sharedAccount` is subscribed without a row (`listMailboxes`).
   */
  imapMailboxes(
    viewer: ImapViewer,
    letters: Letters,
    sharedAccount = false
  ): (MailboxView & { rights: Letters })[] {
    return imapMailboxes(this.ctx, viewer, letters, sharedAccount);
  }

  /** SELECT and EXAMINE: the Mailbox's UIDs and state for `viewer`; null when not readable. */
  mailboxUids(mailboxId: string, viewer: ImapViewer): MailboxUids | null {
    return mailboxUids(this.ctx, mailboxId, viewer);
  }

  /** What changed for `viewer` after MODSEQ `since` below `uidNext` (`mailboxDeltaIn`). */
  mailboxDelta(
    mailboxId: string,
    viewer: ImapViewer,
    since: number,
    uidNext: number
  ): MailboxDelta | null {
    return mailboxDelta(this.ctx, mailboxId, viewer, since, uidNext);
  }

  /** FETCH metadata of up to `FETCH_META_PAGE` UIDs as `viewer` has them, with `extras` asked. */
  fetchMeta(
    mailboxId: string,
    uids: readonly number[],
    viewer: ImapViewer,
    extras: FetchExtras = {}
  ): (MailboxImapState & { page: MessageMeta[]; more: boolean }) | null {
    return fetchMeta(this.ctx, mailboxId, uids, viewer, extras);
  }

  /** Stores the IMAP structures the Worker backfilled, by Email id (`putStructureIn`). */
  putStructure(fills: readonly { emailId: string; json: string }[]): void {
    return putStructure(this.ctx, fills);
  }

  /** STATUS and LIST-STATUS: each listed Mailbox's state that `viewer` reads, by id; `deleted` for STATUS DELETED. */
  mailboxStates(
    mailboxIds: readonly string[],
    viewer: ImapViewer,
    deleted = false,
    deletedStorage = false
  ): Map<string, MailboxImapState> {
    return mailboxStates(this.ctx, mailboxIds, viewer, deleted, deletedStorage);
  }

  /**
   * SEARCH: the UIDs of the Mailbox's messages matching `key` as `viewer` has them, ascending, with
   * the state; NotFound when the viewer does not read it, Limit past the substring scan's cap
   * (`mailboxSearchIn`).
   */
  mailboxSearch(
    mailboxId: string,
    viewer: ImapViewer,
    key: MailboxSearchKey,
    options: MailboxSearchOptions
  ): Result<MailboxSearchResult, NotFound | Limit> {
    return mailboxSearch(this.ctx, mailboxId, viewer, key, options);
  }

  // ---------------------------------------------------------------- imap/imap-write-store.ts

  /**
   * STORE: applies `patch` to the listed UIDs present in the Mailbox, as `viewer` holding `letters`
   * on it, in one transaction through the Email update path with origin `imap`: a User's own `$seen`
   * (ADR 0024), the shared Keywords, and `\Deleted` as the Membership's `deleted`, never a Keyword,
   * with an Email Change so its MODSEQ moves. Flags the letters do not write are dropped (RFC 4314
   * §4); a STORE left with none of those it asked is Forbidden. Each message is decided alone: one
   * whose MODSEQ passed `unchangedSince`, or that the change would put past the Keyword cap, is left
   * as it was and named, and the others are stored (RFC 7162 §3.1.3). A STORE through a share that
   * changes shared Keywords needs `w` on every Mailbox the viewer sees of each message it changes
   * them on, as Email/set does (ADR 0057 D1): a sharee's readable ones, every one for a reader by
   * Grant (`keywordReach`), counting only the messages stored, not those left alone above. Otherwise
   * this call is Forbidden whole; a session pages a large STORE (`FETCH_META_PAGE` UIDs a call), so
   * pages before the refused one stay written. The owner and other Grant holders read nothing more.
   */
  updateByUids(
    mailboxId: string,
    uids: readonly number[],
    patch: FlagPatch,
    viewer: ImapViewer,
    letters: Letters,
    unchangedSince?: number
  ): Result<FlagsStored, NotFound | Forbidden | InvalidProperties> {
    return updateByUids(
      this.ctx,
      mailboxId,
      uids,
      patch,
      viewer,
      letters,
      unchangedSince
    );
  }

  /**
   * EXPUNGE, or UID EXPUNGE of `uids`: removes the Mailbox's `\Deleted` Memberships, each with its
   * Tombstone, as `viewer` holding `letters` (`e`). An Email left in no Mailbox is destroyed, as
   * Email/set destroy would (docs/imap-conformance.md W5); a protected notice stays (`protectEmail`). With
   * `moved`, the source side of a cross-Account MOVE (ADR 0040): the listed UIDs leave whether
   * `\Deleted` or not, which needs `t` as well, and those already gone are answered in `gone`, so
   * a removal tried again after one that did happen is told so. The removals stop where the call's
   * DestroyBudget is spent, and `next` names the first UID left for another call.
   */
  expunge(
    mailboxId: string,
    uids: readonly number[] | null,
    viewer: ImapViewer,
    letters: Letters,
    moved = false,
    budget: DestroyBudget = destroyBudget()
  ): Result<Expunged, NotFound | Forbidden> {
    return expunge(this.ctx, mailboxId, uids, viewer, letters, moved, budget);
  }

  /**
   * COPY: adds a Membership in `target` to the Email of each listed UID present in the Mailbox, as
   * `viewer` holding `letters` (`i` on the target). The copy is the same Email, so the same EMAILID
   * and Keywords. One the target already holds keeps its UID; a copy into Trash or Junk leaves that
   * one Mailbox and a copy out of them leaves them (M5). A target in another Account is `Cannot`.
   */
  copyByUids(...args: CopyArgs): Result<Copied, CopyError> {
    return copyByUids(this.ctx, ...args);
  }

  /**
   * MOVE: as `copyByUids`, and the source Membership leaves with its Tombstone (RFC 6851), which
   * needs `t` and `e` on the source.
   */
  moveByUids(...args: CopyArgs): Result<Copied, CopyError> {
    return moveByUids(this.ctx, ...args);
  }

  /**
   * APPEND: a new Email of a record the caller has already stored and parsed (its blob in R2 first,
   * ADR 0005), with a fresh Membership and UID in the Mailbox and exactly the flags asked that
   * `letters` write, never Sieve. It needs `i` there, from a Role or a Mailbox share (ADR 0057
   * R11); through a share `\Seen` is the caller's own. Bytes another Email holds make a second
   * Email on the same blob, its refcount one more, where delivery and Email/import answer the
   * existing one (ADR 0035, docs/imap-conformance.md W4): an APPEND never changes another message.
   */
  appendIn(
    record: DeliveryRecord,
    mailboxId: string,
    flags: { keywords: readonly string[]; deleted: boolean },
    viewer: ImapViewer,
    letters: Letters
  ): Result<Appended, NotFound | Forbidden | InvalidProperties> {
    return appendIn(this.ctx, record, mailboxId, flags, viewer, letters);
  }

  /**
   * A cross-Account COPY's check in the target before any byte is read (ADR 0040): the Mailbox
   * and `i`, then each source message's UID in it when a live copy is there already, else 0.
   */
  copiesHeld(
    mailboxId: string,
    viewer: ImapViewer,
    letters: Letters,
    copies: readonly { objectIds: CopiedObjectIds; blobHash: string }[]
  ): Result<number[], NotFound | Forbidden> {
    return copiesHeld(this.ctx, mailboxId, viewer, letters, copies);
  }

  /**
   * The target side of a cross-Account COPY or MOVE (ADR 0040), in order and in one transaction:
   * a source message whose live copy the Mailbox holds (the same kept EMAILID and bytes) answers
   * that copy's UID, its `\Deleted` cleared, as W3; any other is a new Email of its record, whose
   * blob the caller has already stored in this Account and parsed, with a fresh Membership and UID,
   * the source's Keywords that `letters` write (`i` needed), never `\Deleted`, and the source's
   * EMAILID and THREADID for IMAP. As `appendIn`, never another message's Email: the Q14 rule. A
   * copy without a record, which the caller found held, stops the run when it is held no longer:
   * `uids` then covers the copies before it.
   */
  appendCopies(
    copies: readonly CopyIn<DeliveryRecord | null>[],
    mailboxId: string,
    viewer: ImapViewer,
    letters: Letters
  ): Result<CopiedIn, NotFound | Forbidden | InvalidProperties> {
    return appendCopies(this.ctx, copies, mailboxId, viewer, letters);
  }

  // ---------------------------------------------------------------- mail/read-store.ts

  mailboxIdByRole(role: MailboxRole): string {
    return mailboxIdByRole(this.ctx, role);
  }

  /**
   * Every Mailbox in id order, with `isSubscribed` and the unread counters as the `subscriber` has
   * them: their subscription, and the Mailbox's counters plus their own `$seen`'s difference.
   * Without a row of their own a User is unsubscribed, but a Grant holder on a `sharedAccount` is
   * subscribed (ADR 0015); a sharee reads through `shareeMailboxes`.
   */
  listMailboxes(
    subscriber: Subscriber = null,
    sharedAccount = false
  ): MailboxView[] {
    return listMailboxes(this.ctx, subscriber, sharedAccount);
  }

  listEmailIds(): string[] {
    return listEmailIds(this.ctx);
  }

  /**
   * An Email as the viewer has it: their own `$seen` in place of the shared one, and their MODSEQ,
   * the largest of its `updatedChange`, their row's change and their floor (RFC 7162 §3.1).
   */
  getEmail(emailId: string, viewer: Subscriber = null): EmailView | null {
    return getEmail(this.ctx, emailId, viewer);
  }

  /**
   * The Threads among `threadIds` that exist, each id once, with their Emails in receivedAt order:
   * one statement for any number, the ids bound as one JSON array. A Mailbox page's Thread/get of 50
   * ids ran 100 statements one Thread at a time.
   */
  getThreads(threadIds: Iterable<string>): Map<string, ThreadView> {
    return getThreads(this.ctx, threadIds);
  }
}

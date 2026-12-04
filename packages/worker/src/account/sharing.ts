// The Account's side of Object shares (ADR 0031) that leaves the store: the jobs a share change
// queues in its transaction, each read and sent when it runs, and the change types a sharee's hub
// may hear of.
import type { BlobAccess } from "@cubby/jmap";
import {
  addressBookRights,
  calendarRights,
  dataKinds,
  mailboxRights,
  roleLetters,
  union,
} from "@cubby/store";
import type {
  AccountStore,
  Db,
  ShareAuditPayload,
  ShareNoticePayload,
} from "@cubby/store";

import type {
  AccountObject,
  AccountRpc,
  AccountSettings,
  DirectoryRpc,
  InternalContext,
} from "../contracts";

/** The change types each shared collection type shows a sharee's hub. */
const KIND_TYPES: Readonly<Record<string, readonly string[]>> = {
  AddressBook: ["AddressBook", "ContactCard"],
  Calendar: ["Calendar", "CalendarEvent", "CalendarEventNotification"],
  Mailbox: ["Mailbox", "Email", "Thread", "EmailDelivery"],
};

/**
 * The change types a sharee's shares show, as `do_subscribers.types` holds them: none of a
 * Calendar shared for free/busy alone, which is no data access (JMAP Calendars 2.1).
 */
export const typesOfKinds = (kinds: readonly string[]): string[] => [
  ...new Set(dataKinds(kinds).flatMap((kind) => KIND_TYPES[kind] ?? [])),
];

/**
 * A StateChange as a hub with `types` (a sharee's) may hear it: only those types, and no delivered
 * Emails, whose ids are not all theirs to learn (ADR 0033); their Thread state is their Email
 * state. Null `types`: the whole change.
 */
export const changeForHub = <
  T extends {
    changed: Record<string, string | undefined>;
    delivered?: string[];
  },
>(
  change: T,
  types: string | null
): T => {
  if (types === null) {
    return change;
  }
  const allowed = new Set(JSON.parse(types) as string[]);
  const { delivered: _delivered, ...rest } = change;
  const changed = Object.fromEntries(
    Object.entries(change.changed).filter(([type]) => allowed.has(type))
  );
  if (allowed.has("Thread") && changed.Email !== undefined) {
    changed.Thread = changed.Email;
  }
  return { ...rest, changed } as T;
};

/** What the sharing jobs need of the Account. */
export interface SharingJobContext {
  db: Db;
  store: AccountStore;
  settings: AccountSettings;
  accountId: string;
  blobs: BlobAccess;
  internal: InternalContext;
  directory: DirectoryRpc;
  now: number;
  /** A stub to another Account, as the Directory says to reach it. */
  reachAccount: (accountId: string, object: AccountObject) => AccountRpc;
  waitUntil: (promise: Promise<unknown>) => void;
}

/** How long a sent notice's job waits before it sends again, unless the send confirmed it. */
const NOTICE_RETRY_MS = 60_000;

/**
 * `share edge`: the Principal's reach of the Account as the store says now, to the Directory; one
 * pending job per Principal, so an older one cannot undo a newer state.
 * Their hub's types follow the kinds now shared.
 */
export const shareEdgeJob = async (
  context: SharingJobContext,
  payloadJson: string
): Promise<null> => {
  const { principalId } = JSON.parse(payloadJson) as { principalId: string };
  const edge = context.store.shareEdge(principalId);
  await context.directory.setShareEdge(
    context.internal,
    context.accountId,
    principalId,
    edge === null ? null : { kinds: edge.kinds, subscribed: edge.subscribed }
  );
  if (edge !== null) {
    context.db.run(
      "UPDATE do_subscribers SET types = ? WHERE hubId = ? AND types IS NOT NULL",
      JSON.stringify(typesOfKinds(edge.kinds)),
      edge.userId
    );
  }
  return null;
};

/** The JMAP rights each shared collection type reports, for letters. */
const RIGHTS_OF: Readonly<
  Record<
    string,
    (letters: string, isDefault: boolean) => Record<string, boolean>
  >
> = {
  AddressBook: addressBookRights,
  Calendar: calendarRights,
  Mailbox: (letters) => mailboxRights(letters, false),
};

/** The JMAP rights a notice reports of a collection type, for letters; null for none at all. */
const noticeRights = (
  kind: string,
  letters: string,
  isDefault: boolean
): Record<string, boolean> | null => {
  const rights = RIGHTS_OF[kind];
  return letters === "" || rights === undefined
    ? null
    : rights(letters, isDefault);
};

/**
 * `share notice`: a ShareNotification to the sharee's Personal Account, with their effective
 * rights, any Grant's included (`docs/jmap-conformance.md` item SH11), and none when the share
 * changed nothing of them. An Account never used gets none (ADR 0031); the Directory records the drop.
 */
export const shareNoticeJob = async (
  context: SharingJobContext,
  job: { id: number; payloadJson: string }
): Promise<number | null> => {
  const notice = JSON.parse(job.payloadJson) as ShareNoticePayload;
  const route = await context.directory.routeShareNotice(context.internal, {
    accountId: context.accountId,
    by: notice.changedBy,
    to: notice.to,
  });
  if (route === null) {
    return null;
  }
  const grant = roleLetters(route.role);
  const oldRights = noticeRights(
    notice.objectType,
    union(grant, notice.before),
    notice.isDefault
  );
  const newRights = noticeRights(
    notice.objectType,
    union(grant, notice.after),
    notice.isDefault
  );
  if (JSON.stringify(oldRights) === JSON.stringify(newRights)) {
    return null;
  }
  // Sent outside this Account's operation queue: the sharee's Account runs it in its own queue,
  // and awaiting that here would deadlock two Accounts whose jobs notify each other. The job stays
  // until the sharee confirms; a retry sends the same notice id, which the sharee keeps once.
  const send = async (): Promise<void> => {
    try {
      await context
        .reachAccount(notice.to, route.object)
        .addShareNotification(context.internal, {
          changedBy: route.changedBy,
          created: notice.created,
          id: notice.id,
          name: notice.name,
          newRights,
          objectAccountId: context.accountId,
          objectId: notice.objectId,
          objectType: notice.objectType,
          oldRights,
        });
      context.db.run("DELETE FROM jobs WHERE id = ?", job.id);
    } catch {
      // The job stays and sends again after NOTICE_RETRY_MS.
    }
  };
  context.waitUntil(send());
  return NOTICE_RETRY_MS;
};

/** `share audit`: the change, as it was made, into the Directory's audit log. */
export const shareAuditJob = async (
  context: SharingJobContext,
  payloadJson: string
): Promise<null> => {
  await context.directory.recordShareAudit(
    context.internal,
    context.accountId,
    JSON.parse(payloadJson) as ShareAuditPayload
  );
  return null;
};

/**
 * `share reconcile`, after a restore or a move: the Directory's edges to this Account are rebuilt
 * from the store, a `share edge` job for each Principal it names and the others dropped.
 */
export const shareReconcileJob = async (
  context: SharingJobContext
): Promise<null> => {
  const principals = context.store.sharedPrincipals();
  await context.directory.keepShareEdges(
    context.internal,
    context.accountId,
    principals
  );
  for (const principalId of principals) {
    const payload = JSON.stringify({ principalId });
    context.db.run(
      `INSERT INTO jobs (kind, dueAt, payloadJson, attempts)
       SELECT 'share edge', ?, ?, 0 WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = 'share edge' AND payloadJson = ?)`,
      context.now,
      payload,
      payload
    );
  }
  return null;
};

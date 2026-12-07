// The one RPC an IMAP session makes into the Account (ADR 0034): `Account.imap(ctx, op)`. Every op
// carries the contract version; an Account built for another answers `{ stale: true }`. Every
// answer carries the Account's Epoch, and those about one Mailbox its UIDVALIDITY, so a session
// ends rather than mix UIDs from before and after a Restore.
import type { Permission } from "@cubby/model";
import type {
  Appended,
  Copied,
  CopiedIn,
  CopiedObjectIds,
  Expunged,
  FetchExtras,
  FlagPatch,
  FlagsStored,
  MailboxDelta,
  MailboxImapState,
  MailboxSearchKey,
  MailboxSearchResult,
  MailboxUids,
  MessageField,
  MessageMeta,
} from "@cubby/store";

import type { CopyCapability } from "./copy-capability";

/**
 * The version of `ImapOp` and `ImapResult`. Raise it with any change to either, so a session of
 * the previous deploy, which may run for 20 minutes after it, ends instead of misreading.
 */
export const IMAP_CONTRACT = 10;

/** One Mailbox as LIST shows it: the session renders its name from the parent chain. */
export interface ImapMailbox {
  id: string;
  parentId: string | null;
  name: string;
  role: string | null;
  subscribed: boolean;
  /** The caller's RFC 4314 letters on it, as MYRIGHTS prints them (ADR 0038). */
  rights: string;
}

export type ImapOp = { contract: number } & (
  | { op: "list" }
  /** STATUS and LIST-STATUS; `deleted` counts `\Deleted` for STATUS DELETED (RFC 9051 §6.3.11). */
  | {
      op: "status";
      mailboxIds: string[];
      deleted?: boolean;
      /** STATUS DELETED-STORAGE (RFC 9208 §4.1.4). */
      deletedStorage?: boolean;
    }
  /** SELECT and EXAMINE; with `since`, QRESYNC's delta from the same snapshot (RFC 7162 §3.2.5). */
  | { op: "select"; mailboxId: string; since: number | null }
  | { op: "delta"; mailboxId: string; since: number; uidNext: number }
  | {
      op: "fetchMeta";
      mailboxId: string;
      uids: number[];
      extras: FetchExtras;
      /** A cross-Account COPY's read: the answer carries the capability `copyIn` checks. */
      forCopy?: boolean;
    }
  /** SEARCH; SORT and THREAD also read `fields` of each match. */
  | {
      op: "search";
      mailboxId: string;
      key: MailboxSearchKey;
      fields?: MessageField[];
    }
  /** The Worker's backfill of structures stored before the scanner recorded them; a write. */
  | { op: "putStructure"; fills: { emailId: string; json: string }[] }
  /** STORE (RFC 9051 §6.4.6) with CONDSTORE's UNCHANGEDSINCE (RFC 7162 §3.1.3). */
  | {
      op: "store";
      mailboxId: string;
      uids: number[];
      patch: FlagPatch;
      unchangedSince: number | null;
    }
  /** The `\Seen` a non-PEEK body FETCH sets (RFC 9051 §6.4.5). */
  | { op: "seen"; mailboxId: string; uids: number[] }
  /**
   * EXPUNGE, CLOSE's silent one (`uids` null), and UID EXPUNGE (RFC 4315); with `moved`, the
   * source side of a cross-Account MOVE, which removes the listed UIDs `\Deleted` or not.
   */
  | {
      op: "expunge";
      mailboxId: string;
      uids: number[] | null;
      moved?: boolean;
    }
  | {
      op: "copyMove";
      mailboxId: string;
      uids: number[];
      /** Within this Account; another Account's goes through `copyIn` (ADR 0040). */
      target: { accountId: string; mailboxId: string };
      move: boolean;
    }
  /**
   * The target side of a cross-Account COPY or MOVE (ADR 0040): new Emails of the source
   * Account's stored messages, read from its R2 prefix, in order. `receivedAt` is INTERNALDATE.
   */
  | {
      op: "copyIn";
      mailboxId: string;
      sourceAccountId: string;
      sourceMailboxId: string;
      messages: CopyInMessage[];
      /** The source's signature over the messages the caller read there (`fetchMeta` `forCopy`). */
      capability: CopyCapability;
    }
  /** APPEND of the Upload the session streamed its literal into; `receivedAt` is INTERNALDATE. */
  | {
      op: "append";
      mailboxId: string;
      upload: { blobId: string; sha256: string; size: number };
      flags: { keywords: string[]; deleted: boolean };
      receivedAt: string;
    }
  /** CREATE, RENAME and DELETE; `names` are the levels made under `parentId`, the last the Mailbox's. */
  | {
      op: "mailboxSet";
      set:
        | { action: "create"; parentId: string | null; names: string[] }
        | {
            action: "rename";
            mailboxId: string;
            parentId: string | null;
            names: string[];
          }
        | { action: "destroy"; mailboxId: string };
    }
  | { op: "subscribe"; mailboxId: string; subscribed: boolean }
  /** GETQUOTA and GETQUOTAROOT (RFC 9208): the Account's storage. */
  | { op: "quota" }
  /** GETACL (RFC 4314 §3.3): the Mailbox's Object shares, for a caller holding `a` on it. */
  | { op: "acl"; mailboxId: string }
  /**
   * SETACL and DELETEACL (RFC 4314 §3.1, §3.2): one Principal's letters on the Mailbox, replaced or
   * added to or taken from (`mode`), as a `shareWith` write gives them; `userId` is their User, as
   * the Directory resolved them (`aclTarget`).
   */
  | {
      op: "setAcl";
      mailboxId: string;
      principalId: string;
      userId: string;
      mode: "replace" | "add" | "remove";
      letters: string;
    }
);

/** One message a cross-Account COPY or MOVE sends to the target. */
export interface CopyInMessage {
  blobHash: string;
  size: number;
  /** The parts its parse opens, from the source's stored structure (ADR 0047). */
  parts?: number | undefined;
  receivedAt: string;
  keywords: string[];
  objectIds: CopiedObjectIds;
}

/** The ops that write: sent once with no `callId`, never joined or replayed (ADR 0034). */
const WRITES: ReadonlySet<string> = new Set([
  "putStructure",
  "store",
  "seen",
  "expunge",
  "copyMove",
  "copyIn",
  "append",
  "mailboxSet",
  "subscribe",
  "setAcl",
]);

export const imapWrites = (op: unknown): boolean =>
  WRITES.has((op as { op?: string } | null)?.op ?? "");

/**
 * What each op needs of a restricted app password (ADR 0065), beside the letters its Permissions
 * leave it on each Mailbox (`mailboxCeiling`): the splits letters cannot express, adding an
 * existing Email against making one (both `i`) and a subscription, which no letter guards. STORE
 * writes the flags its letters allow; a backfill is the server's own. The session and the Account
 * both refuse by it.
 */
const OP_NEEDS: Readonly<Record<ImapOp["op"], readonly Permission[]>> = {
  acl: ["read"],
  append: ["mail:compose"],
  copyIn: ["mail:compose"],
  copyMove: ["mail:organise"],
  delta: ["read"],
  expunge: ["mail:destroy"],
  fetchMeta: ["read"],
  list: ["read"],
  mailboxSet: ["manage"],
  putStructure: [],
  quota: ["read"],
  search: ["read"],
  seen: ["mail:organise"],
  select: ["read"],
  setAcl: ["manage"],
  status: ["read"],
  store: [],
  subscribe: ["mail:organise"],
};

/** Whether a restricted app password's `allow` lacks what an op needs; never for any other. */
export const opLacks = (
  allow: readonly Permission[] | null | undefined,
  op: ImapOp["op"]
): boolean =>
  allow !== null &&
  allow !== undefined &&
  OP_NEEDS[op].some((permission) => !allow.includes(permission));

/** What a Mailbox op answers when the Mailbox is gone or not readable. */
interface Missing {
  missing: true;
  epoch: number;
}

/** Why a write was refused, for the session's NO and its response code. */
export type Refusal =
  | "nonexistent"
  /** COPY's or MOVE's target is gone, `[TRYCREATE]`; `nonexistent` is its source. */
  | "noTarget"
  | "noPerm"
  | "cannot"
  | "alreadyExists"
  | "hasChildren"
  | "invalid"
  | "tooLarge"
  | "overQuota"
  /** A User's share changes of the day are spent (RFC 5530 `[LIMIT]`). */
  | "limit"
  /** A share past a Mailbox's 50 sharees or the Account's 500 shares (RFC 5530 `[LIMIT]`). */
  | "shareCap"
  /** SETACL's letters are no set a Mailbox share stores exactly (RFC 4314 §2's tied rights). */
  | "rights"
  | "retry";

interface Refused {
  epoch: number;
  refused: Refusal;
}

/** Each op's answer. */
interface Answers {
  list: { epoch: number; mailboxes: ImapMailbox[] };
  status: { epoch: number; states: [string, MailboxImapState][] };
  select: (MailboxUids & { delta: MailboxDelta | null }) | Missing;
  delta: MailboxDelta | Missing;
  fetchMeta:
    | (MailboxImapState & {
        page: MessageMeta[];
        more: boolean;
        capability?: CopyCapability;
      })
    | Missing;
  /** `limit`: the substring scan passed its caps, `NO [LIMIT]`. */
  search: MailboxSearchResult | Missing | { epoch: number; limit: true };
  putStructure: { epoch: number };
  store: FlagsStored | Refused;
  seen: { epoch: number } | Refused;
  expunge: Expunged | Refused;
  copyMove: Copied | Refused;
  /**
   * The UIDs made, in order: the first `uids.length` messages were copied, the rest not yet (the
   * preparation's deadline or budget); `refused` says why the next one cannot be.
   */
  copyIn: (CopiedIn & { refused?: Refusal }) | Refused;
  append: Appended | Refused;
  mailboxSet: { epoch: number } | Refused;
  subscribe: { epoch: number } | Refused;
  /** Octets used and the soft limit past which writes are refused; null for a sharee. */
  quota: { epoch: number; quota: { used: number; limit: number } | null };
  /** Each sharee's Principal id and letters. */
  acl: { epoch: number; shares: [string, string][] } | Missing | Refused;
  setAcl: { epoch: number } | Refused;
}

export type ImapAnswer<O extends ImapOp["op"]> = Answers[O];

export type ImapResult = { stale: true } | ImapAnswer<ImapOp["op"]>;

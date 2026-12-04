// JMAP ids and the IMAP object ids (RFC 8474 OBJECTID) derived from them; the format is ADR 0020's.
// Sieve scripts store MAILBOXIDs (RFC 9042 `:mailboxid`), so the format never changes.
import { Panic } from "@cubby/result";

import { MAX_ID } from "./tx";

/** The objects that have an IMAP object id. */
export type ObjectKind = "Mailbox" | "Email" | "Thread";

/** The Account an object id is qualified by: its Directory id and its Epoch. */
export interface ObjectAccount {
  id: string;
  epoch: number;
}

/** A parsed object id. `epoch` is null for an Email or Thread, whose ids no restore can reuse. */
export interface ParsedObjectId {
  kind: ObjectKind;
  accountId: string;
  epoch: number | null;
  id: string;
}

const PREFIX: Record<ObjectKind, string> = {
  Email: "E",
  Mailbox: "M",
  Thread: "T",
};

const KIND_OF: Record<string, ObjectKind> = {
  E: "Email",
  M: "Mailbox",
  T: "Thread",
};

/**
 * Directory ids are 26 lowercase base32 characters; this admits them and test ids, never `_`, `/`
 * or `.`, so an id is also an R2 key prefix of its own.
 */
export const ACCOUNT_ID = /^[A-Za-z0-9-]{1,200}$/u;

/** A JMAP id of the store's objects as a number: canonical decimal (no sign, no leading zero) below 2^53. */
export const parseId = (id: string): number | null => {
  if (!/^[1-9]\d{0,15}$/u.test(id)) {
    return null;
  }
  const n = Number(id);
  return n > 0 && n < MAX_ID ? n : null;
};

/**
 * The IMAP object id of a Mailbox, Email or Thread: a kind letter, the Account id, then `_` and the
 * JMAP id, with the Epoch before the id for a Mailbox, so a restore (which changes UIDVALIDITY)
 * changes the MAILBOXID too (RFC 8474 §4). At most 1 + 200 + 1 + 16 + 1 + 16 characters.
 */
export const objectId = (
  account: ObjectAccount,
  kind: ObjectKind,
  id: string
): string => {
  if (
    !ACCOUNT_ID.test(account.id) ||
    parseId(id) === null ||
    parseId(String(account.epoch)) === null
  ) {
    throw new Panic({
      message: `no object id for ${kind} ${id} of Account ${account.id} at Epoch ${account.epoch}`,
    });
  }
  const epoch = kind === "Mailbox" ? `_${account.epoch}` : "";
  return `${PREFIX[kind]}${account.id}${epoch}_${id}`;
};

/** The parts of an object id `objectId` wrote; null for any other string. */
export const parseObjectId = (value: string): ParsedObjectId | null => {
  const kind = KIND_OF[value.slice(0, 1)];
  const parts = value.slice(1).split("_");
  const accountId = parts[0] ?? "";
  if (!kind || !ACCOUNT_ID.test(accountId)) {
    return null;
  }
  const expected = kind === "Mailbox" ? 3 : 2;
  const id = parts.at(-1) ?? "";
  const epoch = kind === "Mailbox" ? parseId(parts[1] ?? "") : null;
  if (
    parts.length !== expected ||
    parseId(id) === null ||
    (kind === "Mailbox" && epoch === null)
  ) {
    return null;
  }
  return { accountId, epoch, id, kind };
};

/**
 * The JMAP Mailbox id a Sieve `:mailboxid` names in Account `accountId`: a bare JMAP id, or a
 * MAILBOXID of that Account at any Epoch, since a script restored with its Account keeps the ids
 * it was written with. Null for anything else; whether the Mailbox exists is the caller's lookup.
 */
export const mailboxIdIn = (
  accountId: string,
  value: string
): string | null => {
  if (parseId(value) !== null) {
    return value;
  }
  const parsed = parseObjectId(value);
  return parsed?.kind === "Mailbox" && parsed.accountId === accountId
    ? parsed.id
    : null;
};

/**
 * The ids of `ids` that are store ids, once each, as one JSON parameter: `json_each(?) j JOIN cards
 * c ON c.id = j.value` reads one row per id, where `IN (SELECT value FROM json_each(?))` reads two
 * (measured in workerd, 2026-10-22).
 */
export const idList = (ids: readonly string[]): string =>
  JSON.stringify([
    ...new Set(ids.map(parseId).filter((id): id is number => id !== null)),
  ]);

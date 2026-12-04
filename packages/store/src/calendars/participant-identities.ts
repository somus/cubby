// Participant identities (JMAP Calendars §3, ADR 0027): one per Identity of the Account, as the
// `mailto:` URI of its address, so they follow the Identities (S7). Only which one is the default
// is set, per User: `participant_defaults` keeps each User's choice ('' for the owner), and a User
// without one, or whose choice is gone, has the lowest id as the default.
import { NotFound, Result } from "@cubby/result";
import type { Db } from "@cubby/sql";

import { parseId } from "../core/object-ids";
import type { Tx } from "../core/tx";
import { listIdentityRows } from "../mail/identities";

export interface ParticipantIdentityView {
  id: string;
  name: string;
  calendarAddress: string;
  isDefault: boolean;
}

/** The key a User's default is kept under: their User id, or '' for the owner. */
const keyOf = (subscriber: string | null): string => subscriber ?? "";

const chosen = (db: Db, subscriber: string | null): number | null => {
  const [row] = db.exec<{ identityId: number }>(
    "SELECT identityId FROM participant_defaults WHERE subscriber = ?",
    keyOf(subscriber)
  );
  return row?.identityId ?? null;
};

/** The Account's participant identities as `subscriber` sees them, in id order. */
export const listParticipantIdentities = (
  db: Db,
  subscriber: string | null
): ParticipantIdentityView[] => {
  const identities = listIdentityRows(db);
  const choice = chosen(db, subscriber);
  const defaultId = identities.some(
    (identity) => Number(identity.id) === choice
  )
    ? String(choice)
    : identities[0]?.id;
  return identities.map((identity) => ({
    calendarAddress: `mailto:${identity.email}`,
    id: identity.id,
    isDefault: identity.id === defaultId,
    name: identity.name,
  }));
};

/**
 * Makes `identityId` the default for `subscriber` and returns the ids whose `isDefault` changed:
 * none when it is the default already. Each changed identity gets an `updated` Change every User
 * sees, which costs another User only a refetch.
 */
export const setDefaultParticipantIn = (
  db: Db,
  tx: Tx,
  subscriber: string | null,
  identityId: string
): Result<string[], NotFound> => {
  const identities = listParticipantIdentities(db, subscriber);
  const target = identities.find((identity) => identity.id === identityId);
  const id = parseId(identityId);
  if (!target || id === null) {
    return Result.err(
      new NotFound({
        description: `ParticipantIdentity ${identityId} not found`,
      })
    );
  }
  if (target.isDefault) {
    return Result.ok([]);
  }
  db.run(
    `INSERT INTO participant_defaults (subscriber, identityId) VALUES (?, ?)
     ON CONFLICT (subscriber) DO UPDATE SET identityId = excluded.identityId`,
    keyOf(subscriber),
    id
  );
  const changed = [
    ...identities
      .filter((identity) => identity.isDefault)
      .map((identity) => identity.id),
    target.id,
  ];
  for (const changedId of changed) {
    tx.record("ParticipantIdentity", changedId, "updated");
  }
  return Result.ok(changed);
};

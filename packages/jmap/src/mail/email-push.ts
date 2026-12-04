// JMAP Email Delivery Push (draft-ietf-jmap-emailpush-03): what one EmailPushConfig asks of the
// Account, decided with Email/query's filter and Email/get's properties.
import { emailsMatching } from "@cubby/store";
import type { Db, SearchBudget, Subscriber } from "@cubby/store";

import { numericId } from "./common";
import { matchHeader, parseFilter, toSearchFilter } from "./email-filter";
import { checkProperties } from "./email-render";

export const EMAIL_PUSH = "urn:ietf:params:jmap:emailpush";

/** A filter Email/query would take (§4 `filter`). */
export const validEmailPushFilter = (filter: unknown): boolean =>
  parseFilter(filter).isOk();

/** Properties Email/get would take (§4 `properties`). */
export const validEmailPushProperties = (
  properties: readonly string[]
): boolean => checkProperties(properties, "email").isOk();

/**
 * The Emails of `ids` that `filter` matches, all of them for a null filter, as `subscriber` sees
 * them (their own `$seen`, ADR 0024), in id order. Null for a filter that cannot be decided: one
 * invalid now (stored before a limit it passes, such as SEARCH_TEXT_TOKENS), binding too many
 * values to test any Email against, or probing more of the index, or scanning more header blocks,
 * than `budget` has left: one budget (SEARCH_PAGES) for all the filters of one delivery's request.
 */
export const emailPushMatches = (
  db: Db,
  subscriber: Subscriber,
  ids: readonly string[],
  filter: unknown,
  budget: SearchBudget
): string[] | null => {
  const numeric = ids
    .map((id) => numericId(id))
    .filter((id): id is number => id !== null);
  if (filter === null) {
    return numeric.toSorted((a, b) => a - b).map(String);
  }
  const parsed = parseFilter(filter);
  if (parsed.isErr()) {
    return null;
  }
  const matched = emailsMatching(
    db,
    numeric,
    toSearchFilter({ createdIds: new Map() }, parsed.value),
    subscriber,
    matchHeader,
    budget
  );
  return matched.isOk() ? matched.value.map(String) : null;
};

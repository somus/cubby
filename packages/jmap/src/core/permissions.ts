// What a restricted app password (ADR 0065) may do: the refusal of a whole call by its method's
// needs, the refusal of one object by what its create, update or destroy adds, and the letters a
// set of Permissions leaves of a Mailbox's rights. Every check runs on data the call already holds.
import type { Permission } from "@cubby/model";
import type { Letters, ShareKind } from "@cubby/store";

import { jmapError } from "./errors";
import type { JmapError } from "./errors";
import type { MethodNeeds } from "./types";

/** Whether a set of Permissions allows no write at all: `read` alone, or nothing it can read. */
export const allowsNoWrite = (allow: readonly Permission[]): boolean =>
  allow.every((permission) => permission === "read");

/** Whether a method's needs ask for more than `read` anywhere: whether it may write. */
const writes = (needs: MethodNeeds): boolean =>
  [
    ...needs.all,
    ...(needs.any ?? []),
    ...(needs.create ?? []),
    ...(needs.update ?? []),
    ...(needs.destroy ?? []),
    ...Object.values(needs.when ?? {}).flat(),
  ].some((permission) => permission !== "read");

const lacks = (named: string): JmapError =>
  jmapError("forbidden", `this app password lacks ${named}`);

/**
 * The refusal of one object or effect by a restricted app password: `forbidden`, naming the first
 * of `needs` that `allow` lacks; null when it holds them all or is unrestricted (`allow` absent).
 */
export const lacking = (
  allow: readonly Permission[] | undefined,
  needs: readonly Permission[] | undefined
): JmapError | null => {
  if (allow === undefined) {
    return null;
  }
  const missing = needs?.find((permission) => !allow.includes(permission));
  return missing === undefined ? null : lacks(missing);
};

/**
 * The refusal of a whole call to `name` by a restricted app password, or null when it may run and
 * each object is judged on its own. `accountReadOnly` when the set allows no write and the method
 * may write, as for a read-only password (ADR 0056); else `forbidden` for a method the table does
 * not classify, or one whose `all` or `any` the set lacks.
 */
export const restrictedRefusal = (
  allow: readonly Permission[],
  name: string,
  needs: MethodNeeds | undefined
): JmapError | null => {
  if (needs === undefined) {
    return jmapError(
      "forbidden",
      `${name} is not open to a restricted app password`
    );
  }
  if (writes(needs) && allowsNoWrite(allow)) {
    return jmapError("accountReadOnly");
  }
  const refused = lacking(allow, needs.all);
  if (refused !== null) {
    return refused;
  }
  return needs.any === undefined ||
    needs.any.some((permission) => allow.includes(permission))
    ? null
    : lacks(`one of ${needs.any.join(", ")}`);
};

/**
 * The RFC 4314 letters each Permission leaves of a collection's rights (ADR 0065). An Address book
 * or a Calendar is written and destroyed with its type's write Permission (`w i t e x`, and a
 * Calendar's own-write, private and RSVP digits) and shared (`a`) with `manage`.
 */
const LETTERS: Readonly<
  Record<ShareKind, Readonly<Record<Permission, Letters>>>
> = {
  AddressBook: {
    "calendars:write": "",
    "contacts:write": "witex",
    "mail:compose": "",
    "mail:destroy": "",
    "mail:organise": "",
    "mail:send": "",
    manage: "a",
    read: "lr",
  },
  Calendar: {
    "calendars:write": "witex123",
    "contacts:write": "",
    "mail:compose": "",
    "mail:destroy": "",
    "mail:organise": "",
    "mail:send": "",
    manage: "a",
    read: "lr0",
  },
  Mailbox: {
    "calendars:write": "",
    "contacts:write": "",
    "mail:compose": "i",
    "mail:destroy": "te",
    "mail:organise": "swi",
    "mail:send": "p",
    manage: "kxa",
    read: "lr0",
  },
};

/** The ceiling a set of Permissions puts on a collection's letters, its Role's and its shares' alike. */
export const ceilingOf = (
  kind: ShareKind,
  allow: readonly Permission[]
): Letters => allow.map((permission) => LETTERS[kind][permission]).join("");

/** The ceiling a set of Permissions puts on a Mailbox's letters, its Role's and its shares' alike. */
export const mailboxCeiling = (allow: readonly Permission[]): Letters =>
  ceilingOf("Mailbox", allow);

// What the session prints for RFC 4314's ACL reads and RFC 9208's QUOTA (ADR 0038): rights are the
// letters of `rights.ts` (ADR 0031), with RFC 4314 §2.1.1's virtual `c` and `d` for older clients.
import type { Role } from "@cubby/model";
import {
  intersect,
  MAILBOX_SHARE_LETTERS,
  minus,
  roleLetters,
  union,
} from "@cubby/store";

/** Rights as MYRIGHTS and ACL print them: with `c` beside `k` or `x`, and `d` beside `t` or `e`. */
export const aclRights = (letters: string): string =>
  `${letters}${/[kx]/u.test(letters) ? "c" : ""}${/[te]/u.test(letters) ? "d" : ""}`;

/** The rights an Account's owner holds on a Mailbox: an admin Grant's, but `x` on a role Mailbox (M3). */
export const ownerRights = (hasRole: boolean): string => {
  const letters = roleLetters("admin");
  return hasRole ? letters.replace("x", "") : letters;
};

/**
 * A Grant holder's rights on a Mailbox as their MYRIGHTS shows them (ADR 0069): their Role's letters
 * with those of any Mailbox share they hold there (ADR 0031), but `x` on a role Mailbox (M3).
 */
export const grantRights = (
  role: Role,
  shared: string,
  hasRole: boolean
): string => {
  const held = union(
    roleLetters(role),
    intersect(shared, MAILBOX_SHARE_LETTERS)
  );
  return hasRole ? minus(held, "x") : held;
};

/** Whether no share names an identifier: `anyone`, a negative right, or the Account's owner. */
export const shareless = (identifier: string, owner: string | null): boolean =>
  identifier === "anyone" || identifier.startsWith("-") || identifier === owner;

/**
 * LISTRIGHTS's required rights, then each set that may be given (RFC 4314 §3.7): the owner always
 * holds every right; any other User may be given what a Mailbox share gives, `l` and `r` together,
 * `s`, `w`, `i`, `k`, `x`, and `t` and `e` together (ADR 0057). `anyone` and a negative identifier are
 * given nothing (ADR 0031).
 */
export const listRights = (
  identifier: string,
  owner: string | null
): string[] => {
  const folded = identifier.normalize("NFKC").toLowerCase();
  if (folded === owner) {
    return [aclRights(ownerRights(false))];
  }
  return shareless(folded, owner)
    ? [""]
    : ["", "lr", "s", "w", "i", "k", "x", "te"];
};

/** Every right RFC 4314 names, with §2.1.1's virtual `c` and `d`. */
const RIGHTS = "lrswipkxteacd";

/** SETACL's modifiers (RFC 4314 §3.1). */
const MODES: Readonly<Record<string, "add" | "remove">> = {
  "+": "add",
  "-": "remove",
};

/**
 * A virtual right (RFC 4314 §2.1.1) as its members, or as nothing beside a member named: an RFC 2086
 * client sends `c` alone, while GETACL prints `c` beside `k` or `x`, so a string sent back stores
 * what it showed rather than the members it did not hold (ADR 0057 D11). A removal takes every
 * member, since taking more than was held can grant nothing.
 */
const expand = (
  letters: string,
  virtual: string,
  members: string,
  remove: boolean
): string =>
  letters.replaceAll(
    virtual,
    !remove && [...members].some((member) => letters.includes(member))
      ? ""
      : members
  );

/**
 * SETACL's identifier, as NFKC lowercased, and access right modification (RFC 4314 §3.1): a `+` adds
 * to the identifier's rights, a `-` takes from them, and with neither they replace them; DELETEACL's
 * are no rights. `c` stands for `k x` and `d` for `t e` when none of those is named (`expand`). A
 * right RFC 4314 does not name, an uppercase one or a digit included, and an empty identifier are
 * `bad` (§3, §3.1).
 */
export const aclChange = (
  identifier: string,
  rights: string
):
  | { identifier: string; mode: "replace" | "add" | "remove"; letters: string }
  | { bad: string } => {
  const mode = MODES[rights.slice(0, 1)] ?? "replace";
  const letters = mode === "replace" ? rights : rights.slice(1);
  const unknown = [...letters].find((letter) => !RIGHTS.includes(letter));
  if (unknown !== undefined) {
    return { bad: `The ${unknown} right is not supported` };
  }
  return identifier === ""
    ? { bad: "Empty identifier" }
    : {
        identifier: identifier.normalize("NFKC").toLowerCase(),
        letters: expand(
          expand(letters, "c", "kx", mode === "remove"),
          "d",
          "te",
          mode === "remove"
        ),
        mode,
      };
};

/** STORAGE in units of 1024 octets (RFC 9208 §5.1): the usage rounded up, the limit down. */
export const storage = (quota: {
  used: number;
  limit: number;
}): [number, number] => [
  Math.ceil(quota.used / 1024),
  Math.floor(quota.limit / 1024),
];

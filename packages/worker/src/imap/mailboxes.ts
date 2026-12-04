// The namespace map (ADR 0038): each Mailbox's rendered name from its
// Account's prefix and its parent chain, `INBOX` for the inbox role, and LIST's pattern matching.
// The Personal namespace is the login's Personal Account; another User's Personal Account sits under
// `Other Users/<owner>/` and a Shared Account under `Shared Folders/<label>/` (ADR 0031). Commands
// resolve names only through this map, never by mapping a name back, so a Mailbox whose name already
// holds U+2215 is found by its own rendering.
import { encodeMailboxName } from "@cubby/imap";
import type { ListSelection } from "@cubby/imap";
import { specialUseOf } from "@cubby/model";
import type { MailboxRole } from "@cubby/model";

import type { ImapMailbox } from "./ops";

export const DELIMITER = "/";
/** What a `/` inside a JMAP name renders as, since `/` is the hierarchy delimiter (ADR 0031). */
const DIVISION_SLASH = "∕";
/** Control characters, which a UTF-8 rendered name shows as U+FFFD so none reaches a display. */
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/gu;

/**
 * Whether a UTF-8 name level is Net-Unicode (RFC 9051 §5.1): no control character, no U+FFFD (the
 * parser's reading of invalid UTF-8), and in NFC.
 */
export const netUnicode = (level: string): boolean =>
  !level.replaceAll(CONTROL, "�").includes("�") &&
  level === level.normalize("NFC");

/** A path as the wire shows it: UTF-8 under IMAP4rev2, control characters as U+FFFD, else modified UTF-7. */
const render = (path: string, utf8: boolean): string =>
  utf8 ? path.replaceAll(CONTROL, "\uFFFD") : encodeMailboxName(path);

/** The prefixes of the Other Users and Shared namespaces (RFC 2342), fixed English strings. */
export const OTHER_USERS = "Other Users";
export const SHARED_FOLDERS = "Shared Folders";

/** One Mailbox as LIST shows it, or a level above an Account's Mailboxes that holds no messages. */
export interface Listed {
  /** The Account it is in; "" for a namespace's own level. */
  accountId: string;
  /** The Mailbox id; "" for a level that is no Mailbox (`noselect`). */
  id: string;
  /** The rendered name on the wire: modified UTF-7 for IMAP4rev1, UTF-8 once IMAP4rev2 is on. */
  name: string;
  /** A namespace's level or an Account's: `\Noselect`, never SELECTed. */
  noselect: boolean;
  /** The caller's RFC 4314 letters on it, as MYRIGHTS prints them. */
  rights: string;
  /** A role Mailbox (Inbox, Sent, ...), which no one may rename or delete: no `x` (M3). */
  hasRole: boolean;
  subscribed: boolean;
  children: boolean;
  /** Whether a descendant is subscribed, for LIST's CHILDINFO (RFC 5258 §3.5). */
  subscribedChild: boolean;
  specialUse: string | null;
}

/** One Account's Mailboxes and where they go: "" for the Personal Account, else its level's path. */
export interface Subtree {
  accountId: string;
  prefix: string;
  mailboxes: readonly ImapMailbox[];
}

/** What names an Account in the shared namespaces (the Directory's `imapAccountNames`). */
export interface AccountName {
  accountId: string;
  kind: "personal" | "shared";
  name: string;
  address: string | null;
}

/** INBOX matches in any case, alone or as the first level (RFC 9051 §5.1). */
export const canonicalName = (name: string): string =>
  /^inbox(?:\/|$)/iu.test(name) ? `INBOX${name.slice(5)}` : name;

/**
 * Each reachable Account's level (ADR 0038): another User's Personal Account by its
 * owner's identifier under `Other Users`, a Shared Account by its oldest Address, else its name,
 * under `Shared Folders`. Two that would render alike both get the first six characters of their
 * Account id, as ` (abcdef)`; one whose suffixed path is still taken, by an Account named so, gets
 * its whole id. A `/` in a label renders as U+2215, as in a Mailbox name. Paths compare without
 * case, as clients' folder names do.
 */
export const accountPrefixes = (
  names: readonly AccountName[]
): Map<string, string> => {
  const labelled = names
    .map((n) => {
      const label = (n.address ?? n.name).replaceAll("/", DIVISION_SLASH);
      const namespace = n.kind === "personal" ? OTHER_USERS : SHARED_FOLDERS;
      return { id: n.accountId, path: `${namespace}/${label}` };
    })
    .toSorted((a, b) => (a.id < b.id ? -1 : 1));
  const counts = new Map<string, number>();
  for (const { path } of labelled) {
    counts.set(path.toLowerCase(), (counts.get(path.toLowerCase()) ?? 0) + 1);
  }
  const unique = (path: string) => counts.get(path.toLowerCase()) === 1;
  const taken = new Set(
    labelled.flatMap(({ path }) => (unique(path) ? [path.toLowerCase()] : []))
  );
  const prefixes = new Map<string, string>();
  for (const { id, path } of labelled) {
    let chosen = path;
    if (!unique(path)) {
      chosen =
        [`${path} (${id.slice(0, 6)})`, `${path} (${id})`].find(
          (c) => !taken.has(c.toLowerCase())
        ) ?? `${path} (${id})`;
      // Ids are unique, so a whole id taken is an Account named with another's id: count past it.
      for (let n = 2; taken.has(chosen.toLowerCase()); n += 1) {
        chosen = `${path} (${id}) (${n})`;
      }
      taken.add(chosen.toLowerCase());
    }
    prefixes.set(id, chosen);
  }
  return prefixes;
};

/**
 * One Account's Mailboxes in parent-chain order with their rendered names under its prefix, in
 * UTF-8 with `utf8` (IMAP4rev2), else modified UTF-7; a
 * Personal top-level name in `reserved` gets ` (2)`. Two that render alike are told apart by
 * ` (2)`, ` (3)` on the later id, as a sharee's flattened Mailboxes are (`docs/imap-conformance.md` N2).
 * Special use is shown in the Personal namespace only, so no client takes another Account's Sent
 * for its own.
 */
const listSubtree = (
  { accountId, mailboxes, prefix }: Subtree,
  reserved: ReadonlySet<string>,
  utf8: boolean
): Listed[] => {
  const byId = new Map(mailboxes.map((m) => [m.id, m]));
  const paths = new Map<string, string>();
  const pathOf = (m: ImapMailbox, depth = 0): string => {
    const known = paths.get(m.id);
    if (known !== undefined) {
      return known;
    }
    const own =
      m.role === "inbox" ? "INBOX" : m.name.replaceAll("/", DIVISION_SLASH);
    const parent = m.parentId === null ? undefined : byId.get(m.parentId);
    // A chain is at most MAX_MAILBOX_DEPTH long; the bound only guards a corrupt cycle.
    let path = own;
    if (parent && depth < 64) {
      path = `${pathOf(parent, depth + 1)}/${own}`;
    } else if (prefix !== "") {
      path = `${prefix}/${own}`;
    } else if (reserved.has(own)) {
      path = `${own} (2)`;
    }
    paths.set(m.id, path);
    return path;
  };
  const parents = new Set(mailboxes.map((m) => m.parentId));
  const subscribedAbove = new Set<string>();
  for (const m of mailboxes) {
    if (m.subscribed) {
      for (
        let depth = 0, p = m.parentId;
        p !== null && depth < 64;
        depth += 1, p = byId.get(p)?.parentId ?? null
      ) {
        subscribedAbove.add(p);
      }
    }
  }
  const taken = new Set<string>();
  const ordered = mailboxes.toSorted((a, b) => Number(a.id) - Number(b.id));
  return ordered.map((m): Listed => {
    const base = render(pathOf(m), utf8);
    let name = base;
    for (let n = 2; taken.has(canonicalName(name)); n += 1) {
      name = `${base} (${n})`;
    }
    taken.add(canonicalName(name));
    return {
      accountId,
      children: parents.has(m.id),
      hasRole: m.role !== null,
      id: m.id,
      name,
      noselect: false,
      rights: m.rights,
      specialUse:
        prefix === "" && m.role ? specialUseOf(m.role as MailboxRole) : null,
      subscribed: m.subscribed,
      subscribedChild: subscribedAbove.has(m.id),
    };
  });
};

/** A level that holds no messages: a namespace's (`accountId` "") or an Account's. */
const level = (
  path: string,
  accountId: string,
  under: Listed[],
  utf8: boolean
): Listed => {
  const name = render(path, utf8);
  const below = under.filter((m) => m.name.startsWith(`${name}${DELIMITER}`));
  return {
    accountId,
    children: below.length > 0,
    hasRole: false,
    id: "",
    name,
    noselect: true,
    rights: "",
    specialUse: null,
    subscribed: false,
    subscribedChild: below.some((m) => m.subscribed),
  };
};

/**
 * The namespace map of every subtree, sorted by name: the Personal one, then each other Account's
 * under its level, with the namespaces' and the Accounts' levels as `\Noselect`. Each namespace of
 * `prefixes`, every reachable Account's level, is shown and reserved, whether or not its Accounts
 * list a Mailbox, so a Personal name never takes its place.
 */
export const listMailboxes = (
  subtrees: readonly Subtree[],
  prefixes: readonly string[],
  utf8 = false
): Listed[] => {
  const others = subtrees.filter((t) => t.prefix !== "");
  const namespaces = new Set(
    prefixes.map((p) => p.slice(0, p.indexOf(DELIMITER)))
  );
  const listed = subtrees.flatMap((t) => listSubtree(t, namespaces, utf8));
  const levels = [
    ...[...namespaces].map((path) => level(path, "", listed, utf8)),
    ...others.map((t) => level(t.prefix, t.accountId, listed, utf8)),
  ];
  return [...levels, ...listed].toSorted((a, b) => (a.name < b.name ? -1 : 1));
};

/**
 * The Account a name is in, or would be in once made, with its level's name: the Personal Account
 * and "" outside every level; null under a namespace's own level, which is no Account's.
 */
export const accountOf = (
  names: readonly Listed[],
  name: string,
  personal: string
): { accountId: string; root: string } | null => {
  const [deepest] = names
    .filter(
      (m) =>
        m.noselect &&
        (name === m.name || name.startsWith(`${m.name}${DELIMITER}`))
    )
    .toSorted((a, b) => b.name.length - a.name.length);
  if (deepest === undefined) {
    return { accountId: personal, root: "" };
  }
  return deepest.accountId === ""
    ? null
    : { accountId: deepest.accountId, root: deepest.name };
};

/** Counts the steps of `globMatch`, so a test can bound its work without timing it. */
export const globMeter = { steps: 0 };

/** The positions reachable after a `*` (any run) or `%` (a run without the delimiter). */
const wildcard = (
  reach: readonly boolean[],
  name: string,
  crossesDelimiter: boolean
): boolean[] => {
  const next: boolean[] = [];
  let open = false;
  for (let j = 0; j <= name.length; j += 1) {
    open ||= reach[j] === true;
    next.push(open);
    if (!crossesDelimiter && name[j] === DELIMITER) {
      open = false;
    }
  }
  return next;
};

/** The positions reachable after one literal character `c`. */
const literal = (
  reach: readonly boolean[],
  name: string,
  c: string
): boolean[] =>
  reach.map((_, j) => j > 0 && reach[j - 1] === true && name[j - 1] === c);

/**
 * Whether `name` matches a LIST pattern, `*` any run of characters and `%` any run without the
 * delimiter: one pass per pattern character over the name's positions, O(pattern × name) whatever
 * the pattern, where a backtracking regex took minutes for `*a*a…!`.
 */
export const globMatch = (pattern: string, name: string): boolean => {
  let reach = Array.from({ length: name.length + 1 }, (_, j) => j === 0);
  for (const c of pattern.split("")) {
    globMeter.steps += name.length + 1;
    reach =
      c === "*" || c === "%"
        ? wildcard(reach, name, c === "*")
        : literal(reach, name, c);
  }
  return reach[name.length] === true;
};

/** A LIST pattern as a test: `*` matches anything, `%` anything but the delimiter. */
export const patternTest = (
  reference: string,
  pattern: string
): ((name: string) => boolean) => {
  const full = canonicalName(reference + pattern);
  return (name) => globMatch(full, name);
};

/** The LIST selection options as a filter, with whether a match is listed for a subscribed child only. */
const selected = (
  selection: readonly ListSelection[],
  m: Listed
): "yes" | "childinfo" | "no" => {
  if (selection.includes("SPECIAL-USE") && m.specialUse === null) {
    return "no";
  }
  if (!selection.includes("SUBSCRIBED") || m.subscribed) {
    return "yes";
  }
  return selection.includes("RECURSIVEMATCH") && m.subscribedChild
    ? "childinfo"
    : "no";
};

/** A LIST match, `childinfo` when listed only for a subscribed descendant (RECURSIVEMATCH). */
export interface ListMatch {
  m: Listed;
  how: "yes" | "childinfo";
}

/** A LIST line's attributes: `\Noselect` for a level, children, `\Subscribed` when asked, special use. */
export const listAttributes = (m: Listed, subscribed: boolean): string[] => [
  ...(m.noselect ? ["\\Noselect"] : []),
  m.children ? "\\HasChildren" : "\\HasNoChildren",
  ...(subscribed && m.subscribed ? ["\\Subscribed"] : []),
  ...(m.specialUse === null ? [] : [m.specialUse]),
];

/** The listed Mailboxes a LIST names: matching a pattern and passing the selection options. */
export const listMatches = (
  names: readonly Listed[],
  selection: readonly ListSelection[],
  reference: string,
  patterns: readonly string[]
): ListMatch[] => {
  const tests = patterns.map((p) => patternTest(reference, p));
  return names.flatMap((m) => {
    const how = selected(selection, m);
    return how !== "no" && tests.some((test) => test(m.name))
      ? [{ how, m }]
      : [];
  });
};

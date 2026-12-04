// THREAD's two algorithms (RFC 5256 §3): ORDEREDSUBJECT and REFERENCES, step by step as the RFC
// gives them, over the fields the store reads of each match. The trees are walked with explicit
// stacks, never recursion: a References chain may be as deep as the Mailbox is large.
import type { ThreadAlgorithm, ThreadNode } from "@cubby/imap";
import type { MessageField, MessageFields } from "@cubby/store";

import { baseSubject, compareText, sentDate } from "./sort";
import type { BaseSubject } from "./sort";

/** The fields each algorithm reads of each match. */
export const THREAD_FIELDS: Readonly<
  Record<ThreadAlgorithm, readonly MessageField[]>
> = {
  ORDEREDSUBJECT: ["subject", "sentAt", "receivedAt"],
  REFERENCES: [
    "subject",
    "sentAt",
    "receivedAt",
    "messageId",
    "inReplyTo",
    "references",
  ],
};

/** What both algorithms read of a message: its base subject and sent date. */
interface Message extends BaseSubject {
  date: number;
}

const messagesOf = (fields: readonly MessageFields[]): Message[] =>
  fields.map((f) => ({ ...baseSubject(f.subject ?? ""), date: sentDate(f) }));

/** Two messages by sent date, then by sequence number (RFC 5256 §2.2), which is their index. */
const byDate =
  (messages: readonly Message[]) =>
  (a: number, b: number): number =>
    (messages[a]?.date ?? 0) - (messages[b]?.date ?? 0) || a - b;

/**
 * ORDEREDSUBJECT: the matches sorted by base subject then sent date, a thread of each base subject,
 * the threads by their first message's sent date; the first message is the root and every other
 * one its child.
 */
const orderedSubject = (
  numbers: readonly number[],
  messages: readonly Message[]
): ThreadNode[] => {
  const dated = byDate(messages);
  const order = messages
    .map((_, i) => i)
    .toSorted(
      (a, b) =>
        compareText(messages[a]?.key ?? "", messages[b]?.key ?? "") ||
        dated(a, b)
    );
  const threads: number[][] = [];
  for (const i of order) {
    const thread = threads.at(-1);
    const first = thread?.[0];
    if (
      thread &&
      first !== undefined &&
      messages[first]?.key === messages[i]?.key
    ) {
      thread.push(i);
    } else {
      threads.push([i]);
    }
  }
  return threads
    .toSorted((a, b) => dated(a[0] ?? 0, b[0] ?? 0))
    .map(([root = 0, ...rest]) => ({
      children: rest.map((i) => ({ children: [], n: numbers[i] ?? 0 })),
      n: numbers[root] ?? 0,
    }));
};

/** A message of the REFERENCES tree, or a dummy (`index` null) of an id no match carries. */
interface Container {
  index: number | null;
  parent: Container | null;
  children: Container[];
}

const container = (index: number | null): Container => ({
  children: [],
  index,
  parent: null,
});

/**
 * A msg-id without the quoting of its local part, so `"a"@b` and `a@b` are one Message ID (RFC
 * 5256 §3: implementations "MUST normalize any msg-id"). The store keeps ids without `<>`.
 */
export const normalizeMessageId = (id: string): string => {
  const quoted = /^"(?<local>(?:[^"\\]|\\.)*)"(?<rest>@.*)?$/su.exec(id);
  if (!quoted?.groups) {
    return id;
  }
  const local = (quoted.groups.local ?? "").replaceAll(
    /\\(?<char>.)/gsu,
    "$<char>"
  );
  return `${local}${quoted.groups.rest ?? ""}`;
};

/** Whether making `parent` the parent of `child` would make a loop: `parent` is `child` or under it. */
const wouldLoop = (parent: Container, child: Container): boolean => {
  for (let c: Container | null = parent; c !== null; c = c.parent) {
    if (c === child) {
      return true;
    }
  }
  return false;
};

const link = (parent: Container, child: Container): void => {
  child.parent = parent;
  parent.children.push(child);
};

const unlink = (child: Container): void => {
  const { parent } = child;
  if (parent) {
    parent.children.splice(parent.children.indexOf(child), 1);
    child.parent = null;
  }
};

/**
 * A message's references (RFC 5256 §3): the References header's Message IDs, else the first of
 * In-Reply-To's, else none.
 */
const referencesOf = (fields: MessageFields): string[] => {
  const references = fields.references ?? [];
  if (references.length > 0) {
    return references.map(normalizeMessageId);
  }
  const [parent] = fields.inReplyTo ?? [];
  return parent === undefined ? [] : [normalizeMessageId(parent)];
};

/**
 * Step 1's Message ID table: each id's container, a dummy until a match with that id comes, and
 * every container made, dummies included.
 */
class IdTable {
  readonly all: Container[] = [];
  private readonly byId = new Map<string, Container>();

  /** The container a reference names, a new dummy if no match or reference named it yet. */
  referenced(id: string): Container {
    let c = this.byId.get(id);
    if (c === undefined) {
      c = container(null);
      this.byId.set(id, c);
      this.all.push(c);
    }
    return c;
  }

  /**
   * Match `index`'s own container: the dummy its Message ID stood for until now, or a new one. One
   * without a Message ID, or with one a lower match already has, gets a unique id: a container no
   * reference can name.
   */
  own(index: number, messageId: string | null | undefined): Container {
    const id =
      messageId === null || messageId === undefined
        ? null
        : normalizeMessageId(messageId);
    const found = id === null ? undefined : this.byId.get(id);
    if (found?.index === null) {
      found.index = index;
      return found;
    }
    const c = container(index);
    this.all.push(c);
    if (id !== null && found === undefined) {
      this.byId.set(id, c);
    }
    return c;
  }
}

/** Step 1 (A): each reference the parent of the next, unless the next has a parent or it loops. */
const linkChain = (references: readonly Container[]): void => {
  for (let k = 0; k + 1 < references.length; k += 1) {
    const parent = references[k] as Container;
    const child = references[k + 1] as Container;
    if (child.parent === null && !wouldLoop(parent, child)) {
      link(parent, child);
    }
  }
};

/** Step 1 (B): the last reference is the message's parent, replacing any it had, unless it loops. */
const linkParent = (own: Container, last: Container | undefined): void => {
  unlink(own);
  if (last && !wouldLoop(last, own)) {
    link(last, own);
  }
};

/** Step 1: every match's container, linked by its references. */
const linkReferences = (fields: readonly MessageFields[]): Container[] => {
  const table = new IdTable();
  for (const [i, f] of fields.entries()) {
    const own = table.own(i, f.messageId);
    const references = referencesOf(f).map((id) => table.referenced(id));
    linkChain(references);
    linkParent(own, references.at(-1));
  }
  return table.all;
};

/**
 * Children with every dummy among them deleted and its children spliced in their place, as deep as
 * dummies go; one without children is gone.
 */
const withoutDummies = (children: readonly Container[]): Container[] => {
  const out: Container[] = [];
  const stack = children.toReversed();
  for (let c = stack.pop(); c !== undefined; c = stack.pop()) {
    if (c.index === null) {
      stack.push(...c.children.toReversed());
    } else {
      out.push(c);
    }
  }
  return out;
};

/**
 * Steps 2 and 3: the containers without a parent under the root, dummies pruned. Below the root a
 * dummy's children take its place; at the root, only when it has one child.
 */
const prune = (all: readonly Container[]): Container[] => {
  // A dummy below the root is spliced from its raw children, so only messages and the root's
  // dummies are rewritten.
  for (const c of all) {
    if (c.index !== null || c.parent === null) {
      c.children = withoutDummies(c.children);
    }
  }
  const root: Container[] = [];
  for (const c of all) {
    if (c.parent !== null) {
      continue;
    }
    if (c.index !== null || c.children.length > 1) {
      root.push(c);
    } else if (c.children[0]) {
      root.push(c.children[0]);
    }
  }
  return root;
};

/** The message a container sorts and is named by: its own, or a dummy's first child's. */
const lead = (c: Container): number => c.index ?? c.children[0]?.index ?? 0;

/** Sibling sets by sent date, a dummy by its first child: its children are sorted first. */
const sortSiblings = (
  siblings: Container[],
  dated: (a: number, b: number) => number
): void => {
  for (const c of siblings) {
    if (c.index === null) {
      c.children.sort((a, b) => dated(lead(a), lead(b)));
    }
  }
  siblings.sort((a, b) => dated(lead(a), lead(b)));
};

/** What step 5 reads of a root container: its thread subject, and whether it is a reply or forward. */
interface Subjects {
  of: (c: Container) => string;
  replies: (c: Container) => boolean;
}

/**
 * Step 5 (B)(iv): whether `c` takes `held`'s place in the subject table: a dummy over a message,
 * a message over a reply or forward.
 */
const takesPlace = (held: Container, c: Container, s: Subjects): boolean =>
  held.index !== null &&
  (c.index === null || (s.replies(held) && !s.replies(c)));

/** Step 5 (B): one root container for each non-empty thread subject. */
const subjectTable = (
  root: readonly Container[],
  s: Subjects
): Map<string, Container> => {
  const table = new Map<string, Container>();
  for (const c of root) {
    const subject = s.of(c);
    const held = table.get(subject);
    if (subject !== "" && (held === undefined || takesPlace(held, c, s))) {
      table.set(subject, c);
    }
  }
  return table;
};

/**
 * Step 5 (C)'s rules, merging root container `c` into the table's `held`: into a dummy, a dummy's
 * children or the message itself; a reply or forward under a message that is neither; else both
 * under a new dummy, which is returned.
 */
const mergeInto = (
  held: Container,
  c: Container,
  s: Subjects
): Container | null => {
  if (held.index === null) {
    held.children.push(...(c.index === null ? c.children : [c]));
    return null;
  }
  if (s.replies(c) && !s.replies(held)) {
    held.children.push(c);
    return null;
  }
  const dummy = container(null);
  dummy.children.push(held, c);
  return dummy;
};

/** Step 5: the root's threads of one base subject merged. */
const mergeSubjects = (
  root: Container[],
  messages: readonly Message[]
): Container[] => {
  const s: Subjects = {
    of: (c) => messages[lead(c)]?.key ?? "",
    replies: (c) =>
      c.index !== null && messages[c.index]?.replyOrForward === true,
  };
  const table = subjectTable(root, s);
  // (C) Every other thread of the subject merged into the table's; a message the merge put under a
  // new dummy has left the root and is not visited again.
  const merged = new Set(root);
  const replaced = new Map<Container, Container>();
  for (const c of root) {
    const held = table.get(s.of(c));
    if (!merged.has(c) || held === undefined || held === c) {
      continue;
    }
    merged.delete(c);
    const dummy = mergeInto(held, c, s);
    if (dummy) {
      merged.delete(held);
      replaced.set(held, dummy);
      table.set(s.of(c), dummy);
    }
  }
  // The new dummies take their first message's place; step 6 sorts the root again anyway.
  return root.flatMap((c) => {
    const dummy = replaced.get(c);
    if (dummy) {
      return [dummy];
    }
    return merged.has(c) ? [c] : [];
  });
};

/**
 * REFERENCES (RFC 5256 §3): threads by Message-ID, References and In-Reply-To, dummies where a
 * referenced message is not among the matches, then the root's threads of one base subject merged,
 * and every sibling set by sent date.
 */
const references = (
  numbers: readonly number[],
  fields: readonly MessageFields[],
  messages: readonly Message[]
): ThreadNode[] => {
  const dated = byDate(messages);
  const root = prune(linkReferences(fields));
  // Step 4.
  sortSiblings(root, dated);
  const merged = mergeSubjects(root, messages);
  // Step 6: every set of siblings; below the root none is a dummy.
  const stack = [...merged];
  for (let c = stack.pop(); c !== undefined; c = stack.pop()) {
    if (c.index !== null) {
      c.children.sort((a, b) => dated(lead(a), lead(b)));
    }
    stack.push(...c.children);
  }
  sortSiblings(merged, dated);
  // As the response's trees.
  const toNode = (c: Container): ThreadNode & { children: ThreadNode[] } => ({
    children: [],
    n: c.index === null ? null : (numbers[c.index] ?? 0),
  });
  const trees = merged.map(toNode);
  const pending = merged.map((c, i) => [c, trees[i]] as const);
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [c, node] = next;
    for (const child of c.children) {
      const childNode = toNode(child);
      node?.children.push(childNode);
      pending.push([child, childNode]);
    }
  }
  return trees;
};

/**
 * THREAD's threads of the matches, `numbers` (MSNs or UIDs) and `fields` both in sequence order.
 */
export const threadsOf = (
  algorithm: ThreadAlgorithm,
  numbers: readonly number[],
  fields: readonly MessageFields[]
): ThreadNode[] => {
  const messages = messagesOf(fields);
  return algorithm === "ORDEREDSUBJECT"
    ? orderedSubject(numbers, messages)
    : references(numbers, fields, messages);
};

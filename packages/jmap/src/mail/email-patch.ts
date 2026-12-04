// Email/set update: turns a PatchObject into Keyword changes and a Mailbox set (RFC 8620 §5.3, RFC 8621 §4.6).
import { Result } from "@cubby/result";
import type { DeferredEmailPatch } from "@cubby/store";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import { unescapePointer } from "../core/patch";
import type { MethodContext } from "../core/types";
import { resolveId } from "./common";
import { Flags, resolveMailboxIds } from "./email-store";

export interface EmailPatchPlan {
  addKeywords: string[];
  removeKeywords: string[];
  mailboxIds?: string[];
}

/** One set-valued property (keywords or mailboxIds): replaced whole, or edited member by member. */
interface SetEdit {
  replace: Set<string> | null;
  members: Map<string, boolean>;
}

const invalidProperties = (property: string, description: string) =>
  Result.err(
    jmapError("invalidProperties", description, { properties: [property] })
  );

const unknownCreation = () =>
  invalidProperties("mailboxIds", "unknown creation id");

/** Normalizes one member key: keywords are case-insensitive, Mailbox ids may be creation ids. */
const memberKey = (
  ctx: MethodContext,
  head: string,
  key: string
): string | null =>
  head === "keywords" ? key.toLowerCase() : resolveId(ctx, key);

const replaceWhole = (
  ctx: MethodContext,
  head: string,
  value: unknown
): Result<Set<string>, JmapError> => {
  // A null sets a property to its default (RFC 8620 §5.3): keywords has one, {}; mailboxIds has none.
  if (head === "keywords" && value === null) {
    return Result.ok(new Set());
  }
  const flags = Flags.safeParse(value);
  if (!flags.success) {
    return invalidProperties(head, `${head} must map strings to true`);
  }
  const keys = Object.keys(flags.data);
  if (head === "keywords") {
    return Result.ok(new Set(keys.map((k) => k.toLowerCase())));
  }
  const ids = resolveMailboxIds(ctx, keys);
  return ids === null ? unknownCreation() : Result.ok(new Set(ids));
};

/** Applies one patch entry to the edit of its property. */
const collect = (
  ctx: MethodContext,
  edits: Record<string, SetEdit>,
  path: string,
  value: unknown
): Result<void, JmapError> => {
  const [head = "", ...rest] = path.split("/");
  const edit = edits[head];
  if (!edit) {
    return invalidProperties(head, `${head} cannot be changed`);
  }
  if (rest.length === 0) {
    const whole = replaceWhole(ctx, head, value);
    if (whole.isErr()) {
      return whole;
    }
    edit.replace = whole.value;
    return Result.ok();
  }
  if (rest.length !== 1 || (value !== true && value !== null)) {
    return Result.err(jmapError("invalidPatch", `cannot patch ${path}`));
  }
  const key = memberKey(ctx, head, unescapePointer(rest[0] ?? ""));
  if (key === null) {
    return unknownCreation();
  }
  edit.members.set(key, value === true);
  return Result.ok();
};

const target = (current: readonly string[], edit: SetEdit): Set<string> => {
  const next = edit.replace ?? new Set(current);
  for (const [key, on] of edit.members) {
    if (on) {
      next.add(key);
    } else {
      next.delete(key);
    }
  }
  return next;
};

type Edits = Record<"keywords" | "mailboxIds", SetEdit>;

const collectEdits = (
  ctx: MethodContext,
  patch: Record<string, unknown>
): Result<Edits, JmapError> => {
  const edits: Edits = {
    keywords: { members: new Map(), replace: null },
    mailboxIds: { members: new Map(), replace: null },
  };
  for (const [path, value] of Object.entries(patch)) {
    const step = collect(ctx, edits, path, value);
    if (step.isErr()) {
      return step;
    }
  }
  if (
    Object.values(edits).some((e) => e.replace !== null && e.members.size > 0)
  ) {
    return Result.err(
      jmapError("invalidPatch", "a property and its members are both patched")
    );
  }
  return Result.ok(edits);
};

/** Keyword additions and removals and, when touched, the full Mailbox set. */
export const planEmailPatch = (
  ctx: MethodContext,
  current: { keywords: readonly string[]; mailboxIds: readonly string[] },
  patch: Record<string, unknown>
): Result<EmailPatchPlan, JmapError> =>
  collectEdits(ctx, patch).map(({ keywords, mailboxIds }) => {
    const nextKeywords = target(current.keywords, keywords);
    const plan: EmailPatchPlan = {
      addKeywords: [...nextKeywords].filter(
        (k) => !current.keywords.includes(k)
      ),
      removeKeywords: current.keywords.filter((k) => !nextKeywords.has(k)),
    };
    if (mailboxIds.replace !== null || mailboxIds.members.size > 0) {
      plan.mailboxIds = [...target(current.mailboxIds, mailboxIds)];
    }
    return plan;
  });

/**
 * The patch as member-level edits, to be applied later against the Email as it is then
 * (onSuccessUpdateEmail). A property sent whole is kept as a replacement.
 */
export const planEmailEdits = (
  ctx: MethodContext,
  patch: Record<string, unknown>
): Result<DeferredEmailPatch, JmapError> =>
  collectEdits(ctx, patch).map((edits) => {
    const out: DeferredEmailPatch = {};
    for (const name of ["keywords", "mailboxIds"] as const) {
      const edit = edits[name];
      if (edit.replace !== null) {
        out[name] = { replace: [...edit.replace] };
      } else if (edit.members.size > 0) {
        const members = [...edit.members];
        out[name] = {
          add: members.filter(([, on]) => on).map(([key]) => key),
          remove: members.filter(([, on]) => !on).map(([key]) => key),
        };
      }
    }
    return out;
  });

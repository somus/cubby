// /query paging and the touched-ids /queryChanges algorithm (RFC 8620 §5.5, §5.6).
import { Result } from "@cubby/result";
import type { ChangeType, StateView } from "@cubby/store";
import { z } from "zod";

import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Limits, MethodContext, MethodResult } from "../core/types";
import { Id, stateOf, subscriberOf, touchedSince, UnsignedInt } from "./common";
import type { ChangePager, TouchedIds } from "./common";
import { checkQueryState } from "./state";

export const PagingArgs = {
  anchor: Id.nullable().optional(),
  anchorOffset: z.number().int().optional(),
  calculateTotal: z.boolean().optional(),
  limit: UnsignedInt.nullable().optional(),
  position: z.number().int().optional(),
};

export interface Paging {
  anchor?: string | null | undefined;
  anchorOffset?: number | undefined;
  calculateTotal?: boolean | undefined;
  limit?: number | null | undefined;
  position?: number | undefined;
}

export interface Page {
  ids: string[];
  position: number;
  total?: number;
  limit?: number;
}

/**
 * The effective limit, and whether the server chose it (then it is echoed in the response, as
 * RFC 8620 §5.5 asks: "the new limit is returned"). A larger limit is clamped to the maximum. A
 * null or omitted one becomes `queryDefaultLimit`, 50, not the maximum the RFC's clamp implies;
 * see `Limits.queryDefaultLimit` for the client that needs it.
 */
export const effectiveLimit = (
  requested: number | null | undefined,
  limits: Limits
): { limit: number; echo: boolean } => {
  if (requested === null || requested === undefined) {
    return { echo: true, limit: limits.queryDefaultLimit };
  }
  if (requested > limits.queryMaxLimit) {
    return { echo: true, limit: limits.queryMaxLimit };
  }
  return { echo: false, limit: requested };
};

/** The ids of a page, its first index, and the result's length when the pass reached its end. */
interface Window {
  ids: string[];
  start: number;
  total: number | null;
}

/** Keeps the last `size` ids pushed, oldest first. */
class Ring {
  private readonly items: string[] = [];
  private readonly size: number;
  private next = 0;

  constructor(size: number) {
    this.size = size;
  }

  push(id: string): void {
    if (this.size === 0) {
      return;
    }
    if (this.items.length < this.size) {
      this.items.push(id);
    } else {
      this.items[this.next] = id;
    }
    this.next = (this.next + 1) % this.size;
  }

  list(): string[] {
    return this.items.length < this.size
      ? [...this.items]
      : [...this.items.slice(this.next), ...this.items.slice(0, this.next)];
  }
}

/** The ids at [from, from + limit); the pass stops once they are read unless `toEnd` asks for the total. */
const collect = (
  ids: Iterable<string>,
  from: number,
  limit: number,
  toEnd: boolean
): Window => {
  const out: string[] = [];
  let index = 0;
  for (const id of ids) {
    if (index >= from && out.length < limit) {
      out.push(id);
    }
    index += 1;
    if (!toEnd && out.length === limit && index >= from) {
      return { ids: out, start: from, total: null };
    }
  }
  return { ids: out, start: from, total: index };
};

const count = (ids: Iterable<string>): number => {
  let n = 0;
  for (const _ of ids) {
    n += 1;
  }
  return n;
};

const positioned = (
  source: () => Iterable<string>,
  position: number,
  limit: number,
  toEnd: boolean,
  onePass: boolean
): Window => {
  if (position >= 0) {
    return collect(source(), position, limit, toEnd);
  }
  if (-position <= limit || onePass) {
    // The last -position ids, whose first `limit` are the page: one pass.
    const ring = new Ring(-position);
    let total = 0;
    for (const id of source()) {
      ring.push(id);
      total += 1;
    }
    return {
      ids: ring.list().slice(0, limit),
      start: Math.max(0, total + position),
      total,
    };
  }
  const total = count(source());
  const start = Math.max(0, total + position);
  return { ...collect(source(), start, limit, false), total };
};

/** A page that ends before its anchor: one pass finds the anchor, a second reads the page. */
const anchoredBehind = (
  source: () => Iterable<string>,
  anchor: string,
  offset: number,
  limit: number,
  toEnd: boolean
): Window | null => {
  let index = -1;
  let n = 0;
  for (const id of source()) {
    if (id === anchor) {
      index = n;
      if (!toEnd) {
        break;
      }
    }
    n += 1;
  }
  if (index === -1) {
    return null;
  }
  const start = Math.max(0, index + offset);
  return {
    ...collect(source(), start, limit, false),
    total: toEnd ? n : null,
  };
};

/** `first`, then the rest of `rest`: a pass resumed at the id it stopped on. */
const resume = (first: string, rest: Iterator<string>): Iterable<string> => {
  let pending = true;
  return {
    [Symbol.iterator]: () => ({
      next: () => {
        if (pending) {
          pending = false;
          return { done: false, value: first };
        }
        return rest.next();
      },
      return: () => rest.return?.() ?? { done: true, value: undefined },
    }),
  };
};

const anchored = (
  source: () => Iterable<string>,
  anchor: string,
  offset: number,
  limit: number,
  toEnd: boolean,
  onePass: boolean
): Window | null => {
  if (-offset > limit && !onePass) {
    return anchoredBehind(source, anchor, offset, limit, toEnd);
  }
  // The ids before the anchor that the page may need are kept as they pass: at most `limit` of
  // them, unless `onePass` keeps a page that ends before the anchor.
  const before = new Ring(Math.max(0, -offset));
  const ids = source()[Symbol.iterator]();
  let index = 0;
  let next = ids.next();
  while (next.done !== true && next.value !== anchor) {
    before.push(next.value);
    index += 1;
    next = ids.next();
  }
  if (next.done === true) {
    return null;
  }
  const start = Math.max(0, index + offset);
  const head = before.list().slice(0, limit);
  const rest = collect(
    resume(anchor, ids),
    Math.max(0, start - index),
    limit - head.length,
    toEnd
  );
  return {
    ids: [...head, ...rest.ids],
    start,
    total: rest.total === null ? null : index + rest.total,
  };
};

/**
 * Pages an ordered id sequence without holding it: `source` starts a fresh pass over the result
 * each time it is called. A pass stops as soon as the page is known unless the total is asked for.
 * Memory is the page plus at most `limit` ids before an anchor or the end; a page that ends more
 * than `limit` ids before its anchor, or a negative position further back than `limit`, costs a
 * second pass instead, unless `onePass` keeps those ids. `known` is the result's size when the
 * caller already has it: then no pass runs to the end for the total.
 */
export const pageStream = (
  source: () => Iterable<string>,
  paging: Paging,
  limits: Limits,
  known: number | null = null,
  onePass = false
): Result<Page, JmapError> => {
  const { limit, echo } = effectiveLimit(paging.limit, limits);
  const toEnd = paging.calculateTotal === true && known === null;
  let window: Window;
  if (paging.anchor !== undefined && paging.anchor !== null) {
    const found = anchored(
      source,
      paging.anchor,
      paging.anchorOffset ?? 0,
      limit,
      toEnd,
      onePass
    );
    if (found === null) {
      return Result.err(jmapError("anchorNotFound"));
    }
    window = found;
  } else {
    window = positioned(source, paging.position ?? 0, limit, toEnd, onePass);
  }
  // RFC 8620: past the end, position is the total. A pass that stopped early stopped inside the result.
  const total = window.total ?? known;
  const page: Page = {
    ids: window.ids,
    position: total === null ? window.start : Math.min(window.start, total),
  };
  // A pass asked for the total always reaches the end, so the total is known.
  if (paging.calculateTotal === true && total !== null) {
    page.total = total;
  }
  if (echo) {
    page.limit = limit;
  }
  return Result.ok(page);
};

/** Pages a fully sorted id list in memory. */
export const pageList = (
  all: readonly string[],
  paging: Paging,
  limits: Limits
): Result<Page, JmapError> => pageStream(() => all, paging, limits);

export const QueryChangesArgs = {
  calculateTotal: z.boolean().optional(),
  maxChanges: UnsignedInt.nullable().optional(),
  sinceQueryState: z.string(),
  upToId: Id.nullable().optional(),
};

interface QueryChangesInput {
  ctx: MethodContext;
  type: ChangeType;
  sinceQueryState: string;
  maxChanges: number | null | undefined;
  calculateTotal: boolean | undefined;
  /** The current result in order, stepped lazily where the caller supports it. */
  current: () => Iterable<string>;
  widen?:
    | ((touched: TouchedIds) => Result<Iterable<string>, JmapError>)
    | undefined;
}

/**
 * The touched-ids algorithm: every touched id that was not newly created is removed, and every
 * touched id in the current results is added with its index. `widen` adds ids whose position may
 * have changed without a Change of their own (siblings in a Thread, children in a tree).
 * `upToId` is accepted and ignored, which RFC 8620 allows. A state from before the type's query
 * floor (a migration changed its sort) cannot be calculated. The current query is re-run at the
 * current state, so the cost is not bounded by the number of changes. Tombstones are never read.
 *
 * `queryChanges` as `view` takes the state and the changes, through `pageOf` when the caller sees
 * only some of them (a sharee, ADR 0031).
 */
export const queryChangesAs = (
  input: QueryChangesInput,
  subscriber: StateView,
  pageOf?: ChangePager
): MethodResult => {
  const { ctx } = input;
  const newQueryState = stateOf(ctx.store, input.type, subscriber);
  const valid = checkQueryState(ctx.store, input.type, input.sinceQueryState);
  if (valid.isErr()) {
    return Result.err(fromTagged(valid.error));
  }
  const since = touchedSince(
    ctx.store,
    input.type,
    input.sinceQueryState,
    ctx.limits.maxMaxChanges,
    subscriber,
    pageOf
  );
  if (since.isErr()) {
    return since;
  }
  const { created, touched } = since.value;
  const widened = input.widen?.(since.value) ?? Result.ok([]);
  if (widened.isErr()) {
    return widened;
  }
  for (const id of widened.value) {
    touched.add(id);
  }
  if (touched.size > (input.maxChanges ?? Number.POSITIVE_INFINITY)) {
    return Result.err(jmapError("tooManyChanges"));
  }
  // Widening can find siblings even when the type's own changes collapse to an empty set.
  // Only skip the result after that work and its history/limit checks, unless a total is needed.
  const stopAfter = input.calculateTotal
    ? Number.POSITIVE_INFINITY
    : touched.size;
  const current = stopAfter > 0 ? input.current() : [];
  const added: { id: string; index: number }[] = [];
  let index = 0;
  for (const id of current) {
    if (touched.has(id)) {
      added.push({ id, index });
    }
    index += 1;
    // Absent ids require reaching the end; a total does too. Otherwise every position is known.
    if (added.length === stopAfter) {
      break;
    }
  }
  const out: Record<string, unknown> = {
    accountId: ctx.accountId,
    added,
    newQueryState,
    oldQueryState: input.sinceQueryState,
    removed: [...touched].filter((id) => !created.has(id)),
  };
  if (input.calculateTotal) {
    out.total = index;
  }
  return Result.ok(out);
};

/** `queryChangesAs` as the caller's Subscriber sees the type. */
export const queryChanges = (input: QueryChangesInput): MethodResult =>
  queryChangesAs(input, subscriberOf(input.ctx));

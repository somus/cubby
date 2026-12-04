// ContactCard/get, /changes and /set (RFC 9610 §3) over the store's cards (ADR 0025). The store
// checks the Card and keeps its rules; this layer maps `id` and `addressBookIds` and applies
// PatchObjects to the Card.
import { Result } from "@cubby/result";
import {
  cardChangeRefusal,
  parseCardBlobId,
  readableBooks,
} from "@cubby/store";
import type { CardRecord, QuotaCheck, ShareAccess } from "@cubby/store";
import { z } from "zod";

import { overBudget } from "../core/budget";
import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import { applyPatch, checkPaths, isObject } from "../core/patch";
import { rightsPerObject } from "../core/share-with";
import type { Args, MethodContext, MethodResult } from "../core/types";
import {
  createEach,
  destroyEach,
  GetArgs,
  listFound,
  parseArgs,
  resolveId,
  SET_ARGS,
  setResponse,
  startWriteSet,
  stateOf,
  parseGet,
  updateEach,
  wire,
} from "../mail/common";
import {
  inlinePhotos,
  photoBlobIds,
  readPhotos,
  reportedMedia,
} from "./card-media";
import type { Photo } from "./card-media";
import { contactsChanges, contactsView } from "./sharing";

/** A caller who sees only the books shared with them (ADR 0031); null for everyone else. */
const shareeOf = (ctx: MethodContext): ShareAccess | null =>
  ctx.shares !== undefined && ctx.sharesOnly === true ? ctx.shares : null;

/**
 * A caller whose card writes are decided book by book: a sharee, or a reader who also has shares;
 * null for one whose Role decides.
 */
const perBookOf = (ctx: MethodContext): ShareAccess | null =>
  rightsPerObject(ctx) ? (ctx.shares ?? null) : null;

/** A card as a sharee sees it: only its readable books (docs/jmap-conformance.md item K1). */
const forSharee = (
  record: CardRecord,
  readable: ReadonlySet<string>
): CardRecord => ({
  ...record,
  addressBookIds: record.addressBookIds.filter((id) => readable.has(id)),
});

/**
 * The octets of `data:` Media one ContactCard/get answers inline, in card id order; past it a
 * card's photos carry their blobId alone (docs/jmap-conformance.md item K6).
 */
const INLINE_MEDIA_BYTES = 4 * 1024 * 1024;

/** A card as ContactCard/get answers it: its Card, `id` and `addressBookIds`. */
const render = (record: CardRecord): Record<string, unknown> => ({
  ...record.card,
  addressBookIds: Object.fromEntries(
    record.addressBookIds.map((id) => [id, true])
  ),
  id: record.id,
});

/** The requested properties that the card has; `id` always (RFC 8620 §5.1). */
const project = (
  card: Record<string, unknown>,
  properties: readonly string[] | null | undefined
): Record<string, unknown> =>
  properties
    ? Object.fromEntries(
        ["id", ...properties]
          .filter((name) => card[name] !== undefined)
          .map((name) => [name, card[name]])
      )
    : card;

const contactCardGet = (args: Args, ctx: MethodContext): MethodResult => {
  const sharee = shareeOf(ctx);
  const parsed = parseGet(
    GetArgs,
    args,
    ctx,
    () =>
      sharee === null
        ? ctx.store.listCardIds()
        : ctx.store.shareeCardIds(sharee, null),
    "cards"
  );
  if (parsed.isErr()) {
    return parsed;
  }
  const { asked, input } = parsed.value;
  const ids = asked.flatMap((raw) => resolveId(ctx, raw) ?? []);
  // A sharee's invisible cards are left out before any is read, so none takes the inline budget.
  const resolved = sharee === null ? ids : ctx.store.shareeCardIds(sharee, ids);
  const readable =
    sharee === null
      ? null
      : new Set([...readableBooks(sharee).keys()].map(String));
  // The cards' stored sizes come before any JSON is read, so a call past the Response budget
  // (docs/jmap-conformance.md item Q8) is refused without loading them, as Email/get refuses one.
  const rendered = ctx.store.renderCards(resolved, {
    budget: ctx.responseBudget?.remaining ?? Number.MAX_SAFE_INTEGER,
    inline: INLINE_MEDIA_BYTES,
  });
  if (rendered.isErr()) {
    return Result.err(overBudget());
  }
  const state = stateOf(ctx.store, "ContactCard", contactsView(ctx));
  const cards = rendered.value;
  const found = listFound(
    ctx,
    asked,
    (id) => cards.get(id),
    (record) =>
      project(
        render(readable === null ? record : forSharee(record, readable)),
        input.properties
      )
  );
  return Result.ok({ accountId: ctx.accountId, ...found, state });
};

const SetArgs = z.object(SET_ARGS);

const BOOKS = "addressBookIds";

const invalid = (property: string, description: string) =>
  Result.err(
    jmapError("invalidProperties", description, { properties: [property] })
  );

/** An `addressBookIds` set: every key a book id or creation reference, every value true. */
export const booksOf = (
  ctx: MethodContext,
  value: unknown
): Result<string[], JmapError> => {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !Object.values(value).every((v) => v === true)
  ) {
    return invalid(BOOKS, "addressBookIds must be a set of ids, each true");
  }
  const ids = Object.keys(value).map((raw) => resolveId(ctx, raw));
  return ids.every((id): id is string => id !== null)
    ? Result.ok(ids)
    : invalid(BOOKS, "an address book creation id is unknown");
};

/**
 * A per-book caller's refusal of a card change (`cardChangeRefusal`): a book they cannot read is
 * one that does not exist for them, so naming it is `invalidProperties` as for an unknown book.
 */
const refusalOf = (
  ctx: MethodContext,
  change: {
    before: readonly string[];
    after: readonly string[];
    content: boolean;
  }
): JmapError | null => {
  const access = perBookOf(ctx);
  if (access === null) {
    return null;
  }
  const sharee = shareeOf(ctx);
  if (sharee !== null) {
    const readable = readableBooks(sharee);
    const named = [
      ...change.after.filter((book) => !change.before.includes(book)),
      ...change.before.filter((book) => !change.after.includes(book)),
    ];
    if (named.some((book) => !readable.has(Number(book)))) {
      return jmapError("invalidProperties", "an address book does not exist", {
        properties: [BOOKS],
      });
    }
  }
  const refused = cardChangeRefusal(access, change);
  return refused === null ? null : jmapError("forbidden", refused);
};

/**
 * A sharee's whole `addressBookIds` names only books they see: the card stays in the others
 * (docs/jmap-conformance.md item K1).
 */
const keepHidden = (
  ctx: MethodContext,
  current: readonly string[],
  asked: readonly string[]
): string[] => {
  const sharee = shareeOf(ctx);
  if (sharee === null) {
    return [...asked];
  }
  const readable = readableBooks(sharee);
  return [
    ...new Set([
      ...asked,
      ...current.filter((book) => !readable.has(Number(book))),
    ]),
  ];
};

/**
 * The store's refusal of a create, as the caller may see it: a uid held by a card a sharee cannot
 * see is told taken, never with the card's id (SH6).
 */
const createRefusal = (
  ctx: MethodContext,
  error: Parameters<typeof fromTagged>[0] & { existingId?: string }
): Result<never, JmapError> => {
  const sharee = shareeOf(ctx);
  return error._tag === "alreadyExists" &&
    sharee !== null &&
    ctx.store.shareeCardIds(sharee, [String(error.existingId)]).length === 0
    ? invalid("uid", "this uid is taken")
    : Result.err(fromTagged(error));
};

const createOne = (
  ctx: MethodContext,
  raw: Record<string, unknown>,
  photos: ReadonlyMap<string, Photo>,
  quota: QuotaCheck
): Result<Args, JmapError> => {
  if (raw.id !== undefined) {
    return invalid("id", "id is set by the server");
  }
  const { [BOOKS]: books, ...card } = raw;
  if (books === undefined) {
    return invalid(BOOKS, "a card must be in at least one address book");
  }
  const bookIds = booksOf(ctx, books);
  if (bookIds.isErr()) {
    return bookIds;
  }
  const refused = refusalOf(ctx, {
    after: bookIds.value,
    before: [],
    content: false,
  });
  if (refused) {
    return Result.err(refused);
  }
  const inlined = inlinePhotos(card, photos);
  if (inlined.isErr()) {
    return inlined;
  }
  const created = ctx.store.createCard(
    { addressBookIds: bookIds.value, card: inlined.value.card },
    quota
  );
  if (created.isErr()) {
    return createRefusal(ctx, created.error);
  }
  // The store's `media`, when it typed the photos, is the one stored.
  return Result.ok({
    id: created.value.id,
    ...reportedMedia(inlined.value),
    ...created.value.set,
  });
};

/**
 * The card's books after a patch: a whole `addressBookIds`, or `addressBookIds/<id>` paths that
 * add (true) or remove (null) one book, as Email/set treats `mailboxIds`.
 */
const patchedBooks = (
  ctx: MethodContext,
  current: readonly string[],
  patch: Record<string, unknown>
): Result<string[], JmapError> => {
  if (patch[BOOKS] !== undefined) {
    return booksOf(ctx, patch[BOOKS]);
  }
  const books = new Set(current);
  for (const [path, value] of Object.entries(patch)) {
    if (!path.startsWith(`${BOOKS}/`)) {
      continue;
    }
    const id = resolveId(ctx, path.slice(BOOKS.length + 1));
    if (id === null || (value !== true && value !== null)) {
      return invalid(BOOKS, `${path} must be true or null, on a known id`);
    }
    if (value === true) {
      books.add(id);
    } else {
      books.delete(id);
    }
  }
  return Result.ok([...books]);
};

/** A card the caller may see: any for a Grant holder, one in a book shared with a sharee. */
const cardFor = (ctx: MethodContext, id: string): CardRecord | undefined => {
  const sharee = shareeOf(ctx);
  const visible =
    sharee === null || ctx.store.shareeCardIds(sharee, [id]).length > 0;
  return visible ? ctx.store.getCards([id]).get(id) : undefined;
};

/**
 * A patch's books and its change to the Card, once the caller's rights allow both (K1): a
 * sharee's whole `addressBookIds` keeps the card in the books they cannot see.
 */
const planPatch = (
  ctx: MethodContext,
  current: CardRecord,
  patch: Record<string, unknown>
): Result<
  { books: string[]; cardPatch: Record<string, unknown> },
  JmapError
> => {
  // addressBookIds and addressBookIds/<id> together are one path a prefix of another.
  const paths = checkPaths(Object.keys(patch));
  if (paths.isErr()) {
    return paths;
  }
  const patched = patchedBooks(ctx, current.addressBookIds, patch);
  if (patched.isErr()) {
    return patched;
  }
  const books =
    patch[BOOKS] === undefined
      ? patched.value
      : keepHidden(ctx, current.addressBookIds, patched.value);
  const cardPatch = Object.fromEntries(
    Object.entries(patch).filter(
      ([path]) =>
        path !== "id" && path !== BOOKS && !path.startsWith(`${BOOKS}/`)
    )
  );
  const refused = refusalOf(ctx, {
    after: books,
    before: current.addressBookIds,
    content: Object.keys(cardPatch).length > 0,
  });
  return refused ? Result.err(refused) : Result.ok({ books, cardPatch });
};

const updateOne = (
  ctx: MethodContext,
  id: string,
  patch: Record<string, unknown>,
  photos: ReadonlyMap<string, Photo>,
  quota: QuotaCheck
): Result<Args, JmapError> => {
  const current = cardFor(ctx, id);
  if (!current) {
    return Result.err(jmapError("notFound"));
  }
  if (patch.id !== undefined && patch.id !== id) {
    return invalid("id", "id cannot be changed");
  }
  const planned = planPatch(ctx, current, patch);
  if (planned.isErr()) {
    return planned;
  }
  const { books, cardPatch } = planned.value;
  const card = applyPatch(current.card, cardPatch);
  if (card.isErr()) {
    return card;
  }
  const inlined = inlinePhotos(card.value, photos);
  if (inlined.isErr()) {
    return inlined;
  }
  const replaced = ctx.store.replaceCard(
    id,
    { addressBookIds: books, card: inlined.value.card },
    quota
  );
  return replaced.isErr()
    ? Result.err(fromTagged(replaced.error))
    : Result.ok({ ...reportedMedia(inlined.value), ...replaced.value });
};

/** A destroy: a per-book caller needs mayWrite on every book of the card, unseen ones too (K1). */
const destroyOne = (
  ctx: MethodContext,
  id: string
): Result<void, JmapError> => {
  if (perBookOf(ctx) !== null) {
    const current = cardFor(ctx, id);
    if (!current) {
      return Result.err(jmapError("notFound"));
    }
    const refused = refusalOf(ctx, {
      after: [],
      before: current.addressBookIds,
      content: true,
    });
    if (refused) {
      return Result.err(refused);
    }
  }
  return wire(ctx.store.destroyCard(id));
};

const contactCardSet = async (
  args: Args,
  ctx: MethodContext
): Promise<MethodResult> => {
  const parsed = parseArgs(SetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { create, update, destroy } = parsed.value;
  const view = contactsView(ctx);
  const oldState = startWriteSet(
    ctx,
    "ContactCard",
    parsed.value,
    perBookOf(ctx) !== null,
    view
  );
  if (oldState.isErr()) {
    return oldState;
  }
  // Photos named by blobId are read before the store's writes, which are synchronous. A sharee
  // may name only the photos of cards they see: no Upload of theirs is in this Account (SH12).
  const sharee = shareeOf(ctx);
  const photos = await readPhotos(
    ctx,
    [
      ...Object.values(create ?? {}).flatMap((raw) =>
        isObject(raw) ? photoBlobIds(raw) : []
      ),
      ...Object.values(update ?? {}).flatMap((patch) =>
        isObject(patch) ? photoBlobIds(patch) : []
      ),
    ],
    sharee === null
      ? undefined
      : (blobId) => {
          const card = parseCardBlobId(blobId);
          return (
            card !== null &&
            ctx.store.shareeCardIds(sharee, [String(card.cardId)]).length > 0
          );
        }
  );
  // One soft-limit check for the call's writes (ADR 0028).
  const quota = ctx.store.contentQuota();
  const { created, notCreated } = createEach(ctx, create, (raw) =>
    createOne(ctx, raw, photos, quota)
  );
  const updates = updateEach(ctx, update, (id, patch) =>
    updateOne(ctx, id, patch, photos, quota)
  );
  const destroys = destroyEach(ctx, destroy, (id) => destroyOne(ctx, id));
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created,
      newState: stateOf(ctx.store, "ContactCard", view),
      notCreated,
      oldState: oldState.value,
      ...updates,
      ...destroys,
    })
  );
};

export const contactCardMethods = {
  changes: contactsChanges("ContactCard"),
  get: contactCardGet,
  set: contactCardSet,
};

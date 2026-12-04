// ContactCard/copy (RFC 9610 §3.6, RFC 8620 §5.4) between two Accounts of the caller, modelled on
// Email/copy: the source's Cards are read in one go, bounded by their stored sizes, then each copy
// is a create in this Account; onSuccessDestroyOriginal has the source destroy the originals.
import { Result } from "@cubby/result";
import type { AccountStore, Card, CardInput, QuotaCheck } from "@cubby/store";

import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { AccountBinding, Args, MethodContext } from "../core/types";
import { stateOf } from "../mail/common";
import {
  batchCopies,
  copyMethod,
  copySourceOf,
  destroyOriginalsOf,
} from "../mail/copy";
import type { CopyItem, CopyType } from "../mail/copy";
import {
  inlinePhotos,
  photoBlobIds,
  readPhotos,
  reportedMedia,
} from "./card-media";
import type { Photo } from "./card-media";
import { booksOf } from "./contact-card";
import { contactsView } from "./sharing";

/**
 * The most JSON octets of source cards one ContactCard/copy reads, photos included: a call past it
 * is `requestTooLarge` before any is read (docs/jmap-conformance.md item K8).
 */
const COPY_CARD_BYTES = 8 * 1024 * 1024;

/** The source's state and Cards, by id, as one read of either kind of source gives them. */
interface CardSource {
  state: string;
  cards: Readonly<Record<string, Card | null>>;
}

/** The ContactCard state the caller sees in the source Account, as its /get answers there. */
interface CardStateSource extends Pick<
  AccountBinding,
  "shares" | "subscriber"
> {
  store: AccountStore;
}

/** The source cards of a local source Account, by their stored sizes first. */
export const readSourceCards = (
  source: CardStateSource,
  ids: readonly string[]
): CardSource | "tooLarge" => {
  const read = source.store.getCardsWithin(ids, COPY_CARD_BYTES);
  if (read.isErr()) {
    return "tooLarge";
  }
  return {
    cards: Object.fromEntries(
      ids.map((id) => [id, read.value.get(id)?.card ?? null])
    ),
    state: stateOf(source.store, "ContactCard", contactsView(source)),
  };
};

/** What a ContactCard/copy call's copies share: the photos it names and its soft-limit check. */
interface CardCopyCall {
  photos: ReadonlyMap<string, Photo>;
  quota: QuotaCheck;
}

/** One copy's card and books, and the `media` its answer reports when inlining photos changed it. */
interface CardCopy {
  input: CardInput;
  reported: Args;
}

/**
 * One copy (RFC 8620 §5.4): the item's properties over the original's, `id` naming the original.
 * A copy left without `addressBookIds` goes in `defaults`, this Account's default book; the store
 * answers a `uid` this Account holds already `alreadyExists`, as on a create.
 */
const copyOf = (
  ctx: MethodContext,
  source: CardSource,
  item: Record<string, unknown>,
  photos: ReadonlyMap<string, Photo>,
  defaults: () => string[]
): Result<CardCopy, JmapError> => {
  const { addressBookIds, id, ...overrides } = item;
  if (typeof id !== "string") {
    return Result.err(
      jmapError("invalidProperties", "id names the card to copy", {
        properties: ["id"],
      })
    );
  }
  const original = Object.hasOwn(source.cards, id) ? source.cards[id] : null;
  if (!original) {
    return Result.err(jmapError("notFound", `ContactCard ${id} not found`));
  }
  const books =
    addressBookIds === undefined
      ? Result.ok(defaults())
      : booksOf(ctx, addressBookIds);
  if (books.isErr()) {
    return books;
  }
  const inlined = inlinePhotos({ ...original, ...overrides }, photos);
  if (inlined.isErr()) {
    return inlined;
  }
  return Result.ok({
    input: { addressBookIds: books.value, card: inlined.value.card },
    reported: reportedMedia(inlined.value),
  });
};

/** The copies, created in one batch (`createCards`). */
const copyAll = (
  ctx: MethodContext,
  source: CardSource,
  items: readonly CopyItem[],
  { photos, quota }: CardCopyCall
): [CopyItem, Result<Args, JmapError>][] => {
  let defaults: string[] | null = null;
  const defaultBooks = () => {
    defaults ??= ctx.store
      .listAddressBooks()
      .filter((book) => book.isDefault)
      .map((book) => String(book.id));
    return defaults;
  };
  return batchCopies(
    items.map((entry) => [
      entry,
      copyOf(ctx, source, entry[1], photos, defaultBooks),
    ]),
    (copies) =>
      ctx.store.createCards(
        copies.map((copy) => copy.input),
        quota
      ),
    (copy, created) =>
      created.isErr()
        ? Result.err(fromTagged(created.error))
        : Result.ok({
            id: created.value.id,
            ...copy.reported,
            ...created.value.set,
          })
  );
};

const CARDS: CopyType = {
  destroy: (source, id) => source.store.destroyCard(id),
  state: (source: CardStateSource) =>
    stateOf(source.store, "ContactCard", contactsView(source)),
  type: "ContactCard",
};

/**
 * The implicit ContactCard/set of onSuccessDestroyOriginal (`destroyOriginalsOf`); the source
 * Account object calls it too, for a copy another Account object made.
 */
export const destroyCardOriginals = (
  source: CardStateSource & Pick<AccountBinding, "accountId">,
  ids: readonly string[],
  ifInState: string | null | undefined
): [string, Args] => destroyOriginalsOf(CARDS, source, ids, ifInState);

export const contactCardCopyMethods = {
  copy: copyMethod<CardSource, CardCopyCall>({
    copy: (ctx, source, items, call) =>
      copyAll(
        ctx,
        source,
        items,
        call ?? { photos: new Map(), quota: ctx.store.contentQuota() }
      ),
    kind: CARDS,
    // Photos named by blobId are read before the store's writes, which are synchronous; the call's
    // writes share one soft-limit check (ADR 0028).
    prepare: async (ctx, input) => ({
      photos: await readPhotos(
        ctx,
        Object.values(input.create).flatMap((item) => photoBlobIds(item))
      ),
      quota: ctx.store.contentQuota(),
    }),
    sourceOf: (ctx: MethodContext, input) =>
      copySourceOf(
        ctx,
        input,
        {
          destroy: destroyCardOriginals,
          read: readSourceCards,
        },
        (remote, ids) => ({
          destroy: (copied, ifInState) =>
            remote.destroyCards(copied, ifInState),
          read: () => remote.readCards(ids),
          role: remote.role,
        })
      ),
    tooLarge: `the cards to copy pass ${COPY_CARD_BYTES} octets; copy fewer at a time`,
    view: contactsView,
  }),
};

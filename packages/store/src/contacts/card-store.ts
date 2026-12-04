// The AccountStore's ContactCards.
import { Result } from "@cubby/result";
import type { NotFound, TooLarge } from "@cubby/result";

import { contentQuota } from "../core/account-store";
import type { StoreContext } from "../core/context";
import { mutate } from "../core/transaction";
import type { QuotaCheck } from "../core/tx";
import {
  createCardIn,
  createCardsIn,
  destroyCardIn,
  readCards,
  readCardsWithin,
  replaceCardIn,
} from "./cards";
import type {
  CardCreated,
  CardInput,
  CardRecord,
  CardSet,
  CardWriteError,
} from "./cards";

export const getCards = (
  ctx: StoreContext,
  ids: readonly string[]
): Map<string, CardRecord> => readCards(ctx.db, ids);

export const getCardsWithin = (
  ctx: StoreContext,
  ids: readonly string[],
  budget: number
): Result<Map<string, CardRecord>, TooLarge> =>
  readCardsWithin(ctx.db, ids, budget);

export const listCardIds = (ctx: StoreContext): string[] =>
  ctx.db
    .exec<{ id: number }>("SELECT id FROM cards ORDER BY id")
    .map((row) => String(row.id));

export const createCard = (
  ctx: StoreContext,
  input: CardInput,
  quota: QuotaCheck = contentQuota(ctx)
): Result<{ id: string; set: CardSet }, CardWriteError> =>
  mutate(ctx, (tx) => createCardIn(ctx.db, tx, input, quota));

export const createCards = (
  ctx: StoreContext,
  inputs: readonly CardInput[],
  quota: QuotaCheck = contentQuota(ctx)
): CardCreated[] =>
  mutate(ctx, (tx) =>
    Result.ok(createCardsIn(ctx.db, tx, inputs, quota))
  ).unwrap();

export const replaceCard = (
  ctx: StoreContext,
  cardId: string,
  input: CardInput,
  quota: QuotaCheck = contentQuota(ctx)
): Result<CardSet, NotFound | CardWriteError> =>
  mutate(ctx, (tx) => replaceCardIn(ctx.db, tx, cardId, input, quota));

export const destroyCard = (
  ctx: StoreContext,
  cardId: string
): Result<void, NotFound> =>
  mutate(ctx, (tx) => destroyCardIn(ctx.db, tx, cardId));

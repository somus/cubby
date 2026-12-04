// The AccountStore's CardDAV state beyond the cards: sync marks and the me card.
import { missingMeta } from "../core/change-tracking";
import type { StoreContext } from "../core/context";
import { writeMeta } from "../core/tx";

/** A numeric meta value that later migrations seed; 0 when absent. */
/** The meta key of CardDAV's me-card (`meCard`). */
const ME_CARD = "dav_me_card";

export const cardSyncMark = (
  ctx: StoreContext
): {
  epoch: number;
  counter: number;
  cards: number;
  books: number;
} => {
  const rows = ctx.db.exec<{ key: string; value: number }>(
    `SELECT key, value FROM meta
       WHERE key IN ('epoch', 'change_counter', 'state_ContactCard', 'state_AddressBook')`
  );
  const value = (key: string): number => {
    const row = rows.find((each) => each.key === key);
    if (!row) {
      throw missingMeta(key);
    }
    return Number(row.value);
  };
  return {
    books: value("state_AddressBook"),
    cards: value("state_ContactCard"),
    counter: value("change_counter"),
    epoch: value("epoch"),
  };
};

export const meCard = (ctx: StoreContext): number | null => {
  const [row] = ctx.db.exec<{ id: number }>(
    `SELECT c.id FROM meta m JOIN cards c ON c.id = m.value WHERE m.key = '${ME_CARD}'`
  );
  return row?.id ?? null;
};

export const setMeCard = (ctx: StoreContext, cardId: number | null): void => {
  ctx.db.transaction(() => {
    if (cardId === null) {
      ctx.db.run(`DELETE FROM meta WHERE key = '${ME_CARD}'`);
    } else {
      writeMeta(ctx.db, ME_CARD, cardId);
    }
  });
};

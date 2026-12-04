import type { DeliveryRecord, MailboxRole } from "@cubby/model";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { expect } from "vitest";

import type { ChangePosition } from "../src/core/changes";
import type { StoreOptions } from "../src/core/context";
import { migrate } from "../src/core/migrations";
import { InvariantTracker } from "../src/invariants/invariants";
import { AccountStore } from "../src/store";
import { record } from "./fixtures";

export const DAY = 86_400_000;

/** A change position in the Epoch every test store starts in. */
export const position = (
  changeId: number,
  offset: number | null = null
): ChangePosition => ({ changeId, epoch: 1, offset });

export interface Setup {
  db: NodeDb;
  store: AccountStore;
  clock: { now: number };
  role: (role: MailboxRole) => string;
  /** Delivers to the given Mailboxes (Inbox by default) and returns the Email id. */
  deliver: (
    overrides?: Partial<DeliveryRecord>,
    mailboxIds?: string[],
    keywords?: string[]
  ) => string;
  /** Asserts every invariant, including the step checks against the previous call. */
  sound: () => void;
  counter: () => number;
  meta: (key: string) => number;
}

let hashes = 0;

export const setup = (options: Omit<StoreOptions, "now"> = {}): Setup => {
  const db = openNodeDb();
  migrate(db);
  const clock = { now: Date.parse("2026-10-01T00:00:00.000Z") };
  const store = new AccountStore(db, { ...options, now: () => clock.now });
  const tracker = new InvariantTracker(db);
  store.initialize("account-1");
  const role = (r: MailboxRole) => store.mailboxIdByRole(r);
  const meta = (key: string) =>
    Number(
      db.exec<{ value: number }>("SELECT value FROM meta WHERE key = ?", key)[0]
        ?.value
    );
  const sound = () => expect(tracker.check()).toEqual([]);
  sound();
  return {
    clock,
    counter: () => meta("change_counter"),
    db,
    deliver: (overrides = {}, mailboxIds = [role("inbox")], keywords = []) => {
      hashes += 1;
      const result = store.deliver(
        record({ blobHash: `unique-${hashes}`, ...overrides }),
        {
          keywords,
          mailboxIds,
        }
      );
      if (result.isErr()) {
        throw result.error;
      }
      sound();
      return result.value.emailId;
    },
    meta,
    role,
    sound,
    store,
  };
};

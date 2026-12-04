// Email destroys at 250k Emails, each as one request into the Account: one IMAP UID EXPUNGE call
// given a page of 2,000 `\Deleted` UIDs, which destroys 500 and leaves the rest to the next call,
// and one Email/set destroy of 500; then one run of the job that deletes their full-text rows. The
// Emails are in the Mailbox alone, so each removal destroys its Email, or in the Inbox too, so each
// removes a Membership only. The large-text cases give the first Emails 256 KiB - 1 of indexed
// text, the most the purge job takes two of: random words in the body, or as addresses and file
// names in the other columns, the dearest text for the index to delete.
// Opt-in: bunx vitest run --config packages/store/vitest.bench.config.ts email-destroy
import { env, runInDurableObject } from "cloudflare:test";
import { test } from "vitest";

import { AccountStore } from "../../src/store";
import { benchNote, benchResult } from "./bench-report";
import { NOW, seed, TOTAL } from "./destroy-fixture";
import { observe } from "./email-update-fixture";
import type { AccountDO } from "./worker";

/** Emails at the start of the Mailbox with 256 KiB - 1 of random text in the large-text cases. */
const LARGE = 128;
const PAGE = 2000;
const SET = 500;

const CASES = [
  { elsewhere: false, large: 0, name: "" },
  { elsewhere: true, large: 0, name: ", Emails also in the Inbox" },
  { elsewhere: false, large: LARGE, name: ", 256 KiB bodies", text: "words" },
  {
    elsewhere: false,
    large: LARGE,
    name: ", 256 KiB of addresses and file names",
    text: "addresses",
  },
] as const;

test.each(CASES)("Email destroys at 250k$name", async (kase) => {
  await runInDurableObject(
    env.ACCOUNT.get(env.ACCOUNT.idFromName(`email-destroy${kase.name}`)),
    (instance: AccountDO, state) => {
      instance.store.initialize("email-destroy-bench");
      const label = instance.store.createMailbox("Bulk").unwrap();
      seed(instance.db, Number(label), kase);
      instance.db.run(
        "UPDATE memberships SET deleted = 1 WHERE mailboxId = ? AND uid <= ?",
        Number(label),
        PAGE
      );
      // A session SELECTs first, which stores the Mailbox's state the expunge then keeps.
      instance.store.mailboxStates([label], { kind: "owner" });
      const step = (name: string, run: (store: AccountStore) => number) => {
        const measured = observe(state.storage);
        const store = new AccountStore(measured.db, { now: () => NOW });
        const start = performance.now();
        const done = run(store);
        const ms = performance.now() - start;
        const { rowsRead, statements } = measured.counts();
        benchResult(`${name}${kase.name}, ${TOTAL} Emails`, {
          ms: Math.round(ms),
          rowsRead,
          statements,
        });
        return done;
      };
      const expunged = step(
        `IMAP UID EXPUNGE call given ${PAGE} UIDs`,
        (store) =>
          store
            .expunge(
              label,
              Array.from({ length: PAGE }, (_, i) => i + 1),
              { kind: "owner" },
              "lrswipkxte"
            )
            .unwrap().expunged.length
      );
      const ids = instance.db
        .exec<{ id: number }>(
          "SELECT emailId AS id FROM memberships WHERE mailboxId = ? ORDER BY uid LIMIT ?",
          Number(label),
          SET
        )
        .map(({ id }) => String(id));
      const destroyed = step(
        `Email/set destroy of ${SET}`,
        (store) =>
          store.destroyEmailBatch(ids).filter((result) => result.isOk()).length
      );
      const stale = () =>
        instance.db.exec<{ n: number }>(
          "SELECT count(*) AS n FROM stale_fts"
        )[0]?.n ?? 0;
      const before = stale();
      // The lowest ids first: the large-text rows, when the case has them.
      step("fts purge job slice", (store) => Number(store.purgeStaleFts()));
      benchNote("EMAIL_DESTROY", {
        case: kase.name,
        destroyed,
        expunged,
        purged: before - stale(),
      });
    }
  );
});

// Mailbox/set destroy with onDestroyRemoveEmails (and IMAP DELETE) of a 250k-Email Mailbox: the
// request, which removes one slice and hides the Mailbox, and one run of the job that removes each
// next slice. Every Email has a 24-word body in the full-text index, as delivery writes it; the
// large-body case gives the first Emails 256 KiB of text, the index's cap, so the slice ends at its
// text budget. Opt-in: bunx vitest run --config packages/store/vitest.bench.config.ts mailbox-destroy
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { destroyBudget } from "../../src/mail/destroy-budget";
import { AccountStore } from "../../src/store";
import { benchNote, benchResult } from "./bench-report";
import { NOW, seed, TOTAL } from "./destroy-fixture";
import { observe } from "./email-update-fixture";
import type { AccountDO } from "./worker";

/** Emails at the start of the Mailbox whose body is 256 KiB of text in the large-body case. */
const LARGE = 64;

const CASES = [
  { elsewhere: false, large: 0, name: "" },
  { elsewhere: true, large: 0, name: ", Emails also in the Inbox" },
  { elsewhere: false, large: LARGE, name: ", 256 KiB bodies" },
] as const;

test.each(CASES)("Mailbox destroy at 250k$name", async (kase) => {
  await runInDurableObject(
    env.ACCOUNT.get(env.ACCOUNT.idFromName(`mailbox-destroy${kase.name}`)),
    (instance: AccountDO, state) => {
      instance.store.initialize("mailbox-destroy-bench");
      const label = instance.store.createMailbox("Bulk").unwrap();
      seed(instance.db, Number(label), kase);
      const left = () =>
        instance.db.exec<{ n: number }>(
          "SELECT count(*) AS n FROM memberships WHERE mailboxId = ?",
          Number(label)
        )[0]?.n;
      const step = (name: string, run: (store: AccountStore) => void) => {
        const measured = observe(state.storage);
        const store = new AccountStore(measured.db, { now: () => NOW });
        const before = left() ?? 0;
        const start = performance.now();
        run(store);
        const ms = performance.now() - start;
        const { rowsRead, statements } = measured.counts();
        benchResult(`${name}${kase.name}, ${TOTAL} Emails`, {
          ms: Math.round(ms),
          rowsRead,
          statements,
        });
        return before - (left() ?? 0);
      };
      const inRequest = step("Mailbox destroy request", (store) =>
        store.destroyMailbox(label, true).unwrap()
      );
      const inSlice = step("Mailbox destroy job slice", (store) => {
        expect(
          store.removeDestroyedMailbox(Number(label), destroyBudget())
        ).toBe(true);
      });
      benchNote("MAILBOX_DESTROY", {
        case: kase.name,
        inRequest,
        inSlice,
      });
    }
  );
});

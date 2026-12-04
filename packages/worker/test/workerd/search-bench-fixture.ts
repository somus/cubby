/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- sequential local measurements; the output is the report */
// What the search benches share: an Account of `total` bare Emails in the Inbox (the update
// fixture, three to a Thread), and IMAP SEARCH and Email/query run three times each against one
// budget, reporting the time, the outcome and the pages spent.
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore, SEARCH_PAGES } from "@cubby/store";
import type { MailboxSearchKey, SearchBudget } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";

import {
  resetUpdates,
  seedUpdates,
} from "../../../store/test/workerd/email-update-fixture";
import type { Env } from "../../src/env";
import { searchHeaderValues } from "../../src/imap/search";
import { benchResult } from "./bench-report";
import { queryMailbox } from "./mailbox-query-fixture";

type BenchDb = ReturnType<typeof durableObjectDb>;

export const searchBench = async (name: string, total: number) => {
  const bindings = env as unknown as Env;
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(`${name}-${total}`)
  );
  const inDb = <T>(use: (db: BenchDb) => T) =>
    runInDurableObject(stub, (_object, state) =>
      use(durableObjectDb(state.storage))
    );
  const inbox = await inDb((db) => {
    new AccountStore(db).initialize(name);
    seedUpdates(db, total, 3);
    resetUpdates(db);
    return new AccountStore(db).mailboxIdByRole("inbox");
  });
  const imap = async (
    search: string,
    key: MailboxSearchKey,
    pages = SEARCH_PAGES
  ) => {
    for (let run = 0; run < 3; run += 1) {
      const budget: SearchBudget = { pages };
      let ms = 0;
      let outcome = "";
      await inDb((db) => {
        const start = performance.now();
        const found = new AccountStore(db).mailboxSearch(
          inbox,
          { kind: "owner" },
          key,
          { budget, headerValues: searchHeaderValues }
        );
        ms = performance.now() - start;
        outcome = found.isOk()
          ? `${found.value.uids.length} matches`
          : found.error._tag;
      });
      benchResult(`IMAP SEARCH ${search}, ${total} Emails`, { ms });
      console.log(`  ${outcome}, ${Math.round(pages - budget.pages)} pages`);
    }
  };
  const jmap = async (
    query: string,
    filter: unknown,
    pages = SEARCH_PAGES,
    sort: object[] = [{ isAscending: false, property: "receivedAt" }]
  ) => {
    for (let run = 0; run < 3; run += 1) {
      const budget: SearchBudget = { pages };
      let ms = 0;
      let outcome = "";
      await inDb(async (db) => {
        const start = performance.now();
        try {
          const result = await queryMailbox(
            db,
            {
              calculateTotal: true,
              filter,
              limit: 50,
              sort,
            },
            budget
          );
          outcome = `total ${(result as { total: number }).total}`;
        } catch {
          outcome = "unsupportedFilter";
        }
        ms = performance.now() - start;
      });
      benchResult(`Email/query ${query}, ${total} Emails`, { ms });
      console.log(`  ${outcome}, ${Math.round(pages - budget.pages)} pages`);
    }
  };
  return { imap, inDb, inbox, jmap };
};

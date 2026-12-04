import type { Db } from "@cubby/store";

import { rekeyContactDomains } from "../../src/account/contacts";

/** Runs the `contact domains` job until it is done, as its alarms would; returns its runs. */
export const rekeyAll = (db: Db): number => {
  let payload = "{}";
  for (let runs = 1; ; runs += 1) {
    const next = rekeyContactDomains(db, payload);
    if (next === null) {
      return runs;
    }
    payload = JSON.stringify(next);
  }
};

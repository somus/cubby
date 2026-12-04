import type { Db } from "@cubby/store";
import { runInDurableObject } from "cloudflare:test";

import type { Account } from "../../src/account/account-do";
import type { Env } from "../../src/env";

/**
 * Points the Account of `stub` at a Directory that only takes usage reports, with no job queued and
 * no alarm, so a measured request does its own work alone.
 */
export const quietAccount = (
  stub: DurableObjectStub<Account>,
  marker: string
): Promise<void> =>
  runInDurableObject(stub, async (object: Account, state) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      DIRECTORY: {
        get: () => ({ updateUsage: () => Promise.resolve() }),
        idFromName: () => ({}),
      } as unknown as DurableObjectNamespace,
      INTERNAL_MARKER: marker,
    };
    state.storage.sql.exec("DELETE FROM jobs");
    await state.storage.deleteAlarm();
  });

/** Collections unrelated to a request must not add work to its preparation or snapshots. */
export const seedRequestCollections = (db: Db): void => {
  db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
     INSERT INTO mailboxes(name, uidValidity, createdChange, updatedChange)
     SELECT 'Folder ' || i, 1, 1, 1 FROM n`
  );
  db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
     INSERT INTO shares(id, blobHash, token, name, type, size, expiresAt, createdAt,
       createdChange, updatedChange)
     SELECT 'share-' || i, 'hash', 'token-' || i, 'file', 'text/plain', 1, ?, 0, 1, 1 FROM n`,
    Date.now() + 86_400_000
  );
};

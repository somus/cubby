import { DEFAULT_LIMITS, METHODS, stateOf } from "@cubby/jmap";
import type { MethodContext } from "@cubby/jmap";
import { AccountStore } from "@cubby/store";
import type { Db, SearchBudget } from "@cubby/store";

/** Exercise Email/queryChanges with an instrumentable workerd Db; with `searchBudget`, its budget. */
export const queryChanges = async (
  db: Db,
  args: Record<string, unknown>,
  searchBudget?: SearchBudget
) => {
  const method = METHODS.get("Email/queryChanges");
  if (method?.kind !== "account") {
    throw new Error("Email/queryChanges must be an Account method");
  }
  const ctx: MethodContext = {
    account: () => null,
    accountId: "query-changes",
    createdIds: new Map(),
    db,
    emit: () => {
      throw new Error("Email/queryChanges must not emit an implicit response");
    },
    limits: DEFAULT_LIMITS,
    now: Date.now,
    role: "admin",
    ...(searchBudget === undefined ? {} : { searchBudget }),
    store: new AccountStore(db),
  };
  const result = await method.handler(
    { accountId: ctx.accountId, ...args },
    ctx
  );
  return result.unwrap();
};

/** The bulk fixture bypasses delivery; record keyword updates without unrelated write costs. */
export const recordChanges = (db: Db, ids: number[]): string => {
  const store = new AccountStore(db);
  const since = stateOf(store, "Email");
  if (ids.length === 0) {
    return since;
  }
  db.transaction(() => {
    db.run("UPDATE meta SET value = value + 1 WHERE key = 'change_counter'");
    db.run(
      "UPDATE meta SET value = (SELECT value FROM meta WHERE key = 'change_counter') WHERE key = 'state_Email'"
    );
    for (const id of ids) {
      db.run(
        "INSERT OR IGNORE INTO keywords (emailId, keyword) VALUES (?, '$seen')",
        id
      );
      db.run(
        "INSERT INTO changes (changeId, type, objectId, op, at) SELECT value, 'Email', ?, 'updated', ? FROM meta WHERE key = 'change_counter'",
        String(id),
        Date.now()
      );
    }
  });
  return since;
};

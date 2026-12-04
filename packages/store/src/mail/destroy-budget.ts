/**
 * Emails one request into the Account, or one alarm, may destroy: maxObjectsInSet, so one
 * Email/set destroy is never cut short. Their full-text rows are deleted later (`purgeStaleFts`),
 * so each costs its Tombstones, counts and Changes alone (ADR 0046).
 */
const DESTROY_EMAILS = 500;

/** What one request into the Account, or one alarm, may still destroy. */
export interface DestroyBudget {
  emails: number;
}

export const destroyBudget = (emails = DESTROY_EMAILS): DestroyBudget => ({
  emails,
});

/** Whether the budget is spent: an Email destroyed past it is refused, or left for the next call. */
export const destroySpent = (budget: DestroyBudget): boolean =>
  budget.emails <= 0;

/**
 * The Account job that deletes the full-text rows of destroyed Emails listed in `stale_fts`, one
 * slice a run (`purgeStaleFts`); the commit that destroys an Email queues it unless it is queued.
 */
export const FTS_PURGE_JOB = "fts purge";

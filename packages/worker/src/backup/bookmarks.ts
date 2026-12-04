// Durable Object point-in-time recovery: the storage bookmarks a
// recovery of an Account takes and restores. Local workerd does not
// implement recovery (`getBookmarkForTime` and `onNextSessionRestoreBookmark` throw), so the dev
// environment's tests may set `PITR_FAKE` to stand a fake in: its bookmarks name a time, and a
// "recovery" on the next session only takes back the marker the recovery wrote after the
// bookmark (`settleFakeRecovery`), so the steps around a real recovery can be exercised; the data
// itself is not rolled back. Staging proves a real one.
//
// Observed on staging, 2026-10-16 and 2026-10-17: on an object minutes old, `getBookmarkForTime`
// refused with "This database has no history." while a recorded bookmark worked; once the object
// had a recovery behind it, a time worked too. A time a few seconds after an earlier recovery
// resolves to storage from inside that recovery, so recover to a time clear of the object's
// creation and of earlier recoveries, or to a recorded bookmark. Objects in R2 are not rolled back,
// which is why a recovery's live facts are kept there. The platform keeps 30 days of history, so an
// erased Account's data stays recoverable for 30 days after erasure.

/** The bookmark operations a recovery uses. */
export interface Bookmarks {
  /** A bookmark of the storage now. */
  current: () => Promise<string>;
  /** A bookmark of the storage at about `at` (epoch ms), within the last 30 days. */
  forTime: (at: number) => Promise<string>;
  /**
   * Arranges for the next session to start from `bookmark`'s storage; answers a bookmark of the
   * point just before the recovery, to undo it with. The caller then restarts the object.
   */
  restoreOnNextSession: (bookmark: string) => Promise<string>;
}

interface Env {
  ENVIRONMENT: string;
  PITR_FAKE?: string;
}

/** Where the fake keeps the bookmark its next session "recovers" to. */
const FAKE_KEY = "pitr.fake";

const faked = (env: Env): boolean =>
  env.ENVIRONMENT === "dev" && env.PITR_FAKE === "1";

/** A bookmark's shape (`0000007b-0000b26e-00001538-<32 hex>`), or the fake's in a dev test. */
export const wellFormedBookmark = (bookmark: string, env: Env): boolean =>
  /^[\da-f]{8}-[\da-f]{8}-[\da-f]{8}-[\da-f]{32}$/u.test(bookmark) ||
  (faked(env) && bookmark.startsWith("fake:"));

/** The storage's bookmarks, or in a dev test with `PITR_FAKE`, the fake's. */
export const bookmarks = (
  storage: DurableObjectStorage,
  env: Env
): Bookmarks => {
  if (!faked(env)) {
    return {
      current: () => storage.getCurrentBookmark(),
      forTime: (at) => storage.getBookmarkForTime(at),
      restoreOnNextSession: (bookmark) =>
        storage.onNextSessionRestoreBookmark(bookmark),
    };
  }
  return {
    current: () => Promise.resolve(`fake:${Date.now()}`),
    forTime: (at) => Promise.resolve(`fake:${at}`),
    restoreOnNextSession: async (bookmark) => {
      if (!bookmark.startsWith("fake:")) {
        throw new Error(`not a bookmark: ${bookmark}`);
      }
      await storage.put(FAKE_KEY, bookmark);
      // The restart that follows must find it.
      await storage.sync();
      return `fake:${Date.now()}`;
    },
  };
};

/**
 * In a dev test with `PITR_FAKE`, at the start of a session after a fake recovery: drops what the
 * recovery's mark wrote (`drop`), as a real recovery to a bookmark before the mark would. True when
 * a recovery was settled.
 */
export const settleFakeRecovery = async (
  storage: DurableObjectStorage,
  env: Env,
  drop: () => void | Promise<void>
): Promise<boolean> => {
  if (!faked(env) || (await storage.get(FAKE_KEY)) === undefined) {
    return false;
  }
  await drop();
  await storage.delete(FAKE_KEY);
  return true;
};

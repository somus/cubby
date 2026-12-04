// Runs a Result-returning callback in one transaction; an Err rolls the transaction back.
import { Result } from "@cubby/result";

import type { Db } from "./db";

const carried = new WeakMap<Error, unknown>();

/** Runs `fn` in one transaction of `db`. A returned Err rolls back and is returned; throws propagate. */
export const inTransaction = <T, E>(
  db: Db,
  fn: () => Result<T, E>
): Result<T, E> => {
  try {
    return db.transaction(() => {
      const result = fn();
      if (result.isErr()) {
        const carrier = new Error("transaction rolled back");
        carried.set(carrier, result.error);
        throw carrier;
      }
      return result;
    });
  } catch (error) {
    if (error instanceof Error && carried.has(error)) {
      return Result.err(carried.get(error) as E);
    }
    throw error;
  }
};

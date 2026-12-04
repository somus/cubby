import type { Result } from "@cubby/result";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { expect } from "vitest";

import { DirectoryStore } from "../src/directory";
import type { DomainStatus } from "../src/directory";
import { verifyInvariants } from "../src/invariants";
import { migrate } from "../src/migrations";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
const T0 = Date.parse("2026-10-01T00:00:00.000Z");

export interface Setup {
  db: NodeDb;
  dir: DirectoryStore;
  clock: { now: number };
  /** Adds a Domain and walks it to `status` (routed by default); returns its id. */
  domain: (name?: string, status?: DomainStatus) => string;
  /** Creates a User on example.com and returns its ids. */
  user: (local: string) => { userId: string; accountId: string };
  sound: () => void;
}

const PATH: DomainStatus[] = ["routing", "routed", "sending", "ready"];

/** Unwraps an Ok value or fails the test with the error. */
export const ok = <T, E>(result: Result<T, E>): T => {
  if (result.isErr()) {
    throw new Error(`expected Ok, got ${JSON.stringify(result.error)}`);
  }
  return result.value;
};

/** The tag of an Err (with its reason for a Conflict), or "ok". */
export const tag = <T, E>(result: Result<T, E>): string => {
  if (result.isOk()) {
    return "ok";
  }
  const error = result.error as { _tag: string; reason?: string };
  return error.reason === undefined
    ? error._tag
    : `${error._tag}:${error.reason}`;
};

export const setup = (): Setup => {
  const db = openNodeDb();
  migrate(db);
  const clock = { now: T0 };
  const dir = new DirectoryStore(db, { now: () => clock.now });
  const domains = new Map<string, string>();
  const domain = (name = "example.com", status: DomainStatus = "routed") => {
    const existing = domains.get(name);
    if (existing) {
      return existing;
    }
    const { id } = ok(dir.addDomain(name, `zone-${name}`));
    if (status !== "planned") {
      for (const step of PATH.slice(0, PATH.indexOf(status) + 1)) {
        ok(dir.recordDomainStep(id, { name: step, status: step }));
      }
    }
    domains.set(name, id);
    return id;
  };
  return {
    clock,
    db,
    dir,
    domain,
    sound: () => expect(verifyInvariants(db)).toEqual([]),
    user: (local) => {
      domain();
      const { account, user } = ok(
        dir.createUser({ address: `${local}@example.com` })
      );
      return { accountId: account.id, userId: user.id };
    },
  };
};

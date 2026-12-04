// Random sequences of User, Account, Address and Grant operations, checked against the invariants
// after every step. Shared by the node:sqlite property test and the Workers tier.
import type { Role } from "@cubby/model";
import type { Db } from "@cubby/sql";
import * as fc from "fast-check";
import { expect } from "vitest";

import { DirectoryStore } from "../src/directory";
import { verifyInvariants } from "../src/invariants";

const DAY = 86_400_000;
const LOCALS = ["ann", "bob", "cat", "dan", "eve", "fay"];
/** Routed, ready and planned: Addresses are only accepted on the first two. */
const DOMAINS = ["a.test", "b.test", "c.test"];
const ROLES: Role[] = ["reader", "member", "admin"];

const index = fc.nat({ max: 7 });
const local = fc.constantFrom(...LOCALS);
const domain = fc.constantFrom(...DOMAINS);

export type Op =
  | { op: "createUser"; local: string; domain: string }
  | { op: "createShared" }
  | { op: "addAddress"; local: string; domain: string; account: number }
  | { op: "moveAddress"; address: number; account: number }
  | { op: "removeAddress"; address: number }
  | { op: "grant"; user: number; account: number; role: Role }
  | { op: "revoke"; user: number; account: number }
  | { op: "deleteUser"; user: number }
  | { op: "deleteShared"; account: number }
  | { op: "undelete"; account: number }
  | { op: "erase"; account: number }
  | { op: "beginErasure"; account: number }
  | { op: "hold"; account: number; on: boolean }
  | { op: "appPassword"; user: number }
  | { op: "catchAll"; account: number }
  | { op: "advance"; days: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ domain, local, op: fc.constant("createUser" as const) }),
  fc.record({ op: fc.constant("createShared" as const) }),
  fc.record({
    account: index,
    domain,
    local,
    op: fc.constant("addAddress" as const),
  }),
  fc.record({
    account: index,
    address: index,
    op: fc.constant("moveAddress" as const),
  }),
  fc.record({ address: index, op: fc.constant("removeAddress" as const) }),
  fc.record({
    account: index,
    op: fc.constant("grant" as const),
    role: fc.constantFrom(...ROLES),
    user: index,
  }),
  fc.record({
    account: index,
    op: fc.constant("revoke" as const),
    user: index,
  }),
  fc.record({ op: fc.constant("deleteUser" as const), user: index }),
  fc.record({ account: index, op: fc.constant("deleteShared" as const) }),
  fc.record({ account: index, op: fc.constant("undelete" as const) }),
  fc.record({ account: index, op: fc.constant("erase" as const) }),
  fc.record({ account: index, op: fc.constant("beginErasure" as const) }),
  fc.record({
    account: index,
    on: fc.boolean(),
    op: fc.constant("hold" as const),
  }),
  fc.record({ op: fc.constant("appPassword" as const), user: index }),
  fc.record({ account: index, op: fc.constant("catchAll" as const) }),
  fc.record({
    days: fc.integer({ max: 40, min: 0 }),
    op: fc.constant("advance" as const),
  })
);

export const sequenceArb = (max: number): fc.Arbitrary<Op[]> =>
  fc.array(opArb, { maxLength: max, minLength: 1 });

const pick = <T>(items: readonly T[], i: number): T | undefined =>
  items.length === 0 ? undefined : items[i % items.length];

interface World {
  dir: DirectoryStore;
  clock: { now: number };
  domainIds: string[];
  passwords: number;
  step: number;
}

type Handlers = {
  [K in Op["op"]]: (world: World, op: Extract<Op, { op: K }>) => void;
};

const users = (w: World) => w.dir.listUsers().map((u) => u.id);
const accounts = (w: World) => w.dir.listAccounts().map((a) => a.id);
const addresses = (w: World) => w.dir.listAddresses().map((a) => a.address);

/** Runs `fn` with the picked item when the list is not empty. */
const withPick = <T>(
  items: readonly T[],
  i: number,
  fn: (item: T) => void
): void => {
  const item = pick(items, i);
  if (item !== undefined) {
    fn(item);
  }
};

// Each handler ignores the Result: failures are legitimate outcomes; the invariants must hold either way.
const HANDLERS: Handlers = {
  addAddress: (w, op) =>
    withPick(accounts(w), op.account, (account) => {
      w.dir.addAddress(`${op.local}@${op.domain.toUpperCase()}`, account);
    }),
  advance: (w, op) => {
    w.clock.now += op.days * DAY;
  },
  appPassword: (w, op) =>
    withPick(users(w), op.user, (user) => {
      w.passwords += 1;
      w.dir.createAppPassword(
        user,
        "p",
        w.passwords.toString(16).padStart(64, "0")
      );
    }),
  beginErasure: (w, op) =>
    withPick(w.dir.dueErasures(), op.account, (account) => {
      w.dir.beginErasure(account).unwrap();
    }),
  catchAll: (w, op) =>
    withPick(accounts(w), op.account, (account) => {
      w.dir.setCatchAll(w.domainIds[op.account % 2] as string, account);
    }),
  createShared: (w) => {
    w.dir.createSharedAccount({ name: `team-${w.step}` });
  },
  createUser: (w, op) => {
    w.dir.createUser({ address: `${op.local}@${op.domain}` });
  },
  deleteShared: (w, op) =>
    withPick(accounts(w), op.account, (account) => {
      w.dir.markAccountDisabled(account, { eraseAfterMs: 10 * DAY });
    }),
  deleteUser: (w, op) =>
    withPick(users(w), op.user, (user) => {
      w.dir.deleteUser(user, { eraseAfterMs: 10 * DAY });
    }),
  erase: (w, op) =>
    withPick(w.dir.dueErasures(), op.account, (account) => {
      w.dir.beginErasure(account).unwrap();
      w.dir.eraseAccount(account).unwrap();
    }),
  grant: (w, op) =>
    withPick(users(w), op.user, (user) =>
      withPick(accounts(w), op.account, (account) => {
        w.dir.grant(user, account, op.role);
      })
    ),
  hold: (w, op) =>
    withPick(accounts(w), op.account, (account) => {
      w.dir.setHold(account, op.on);
    }),
  moveAddress: (w, op) =>
    withPick(addresses(w), op.address, (address) =>
      withPick(accounts(w), op.account, (account) => {
        w.dir.moveAddress(address, account);
      })
    ),
  removeAddress: (w, op) =>
    withPick(addresses(w), op.address, (address) => {
      w.dir.removeAddress(address);
    }),
  revoke: (w, op) =>
    withPick(users(w), op.user, (user) =>
      withPick(accounts(w), op.account, (account) => {
        w.dir.revoke(user, account);
      })
    ),
  undelete: (w, op) =>
    withPick(accounts(w), op.account, (account) => {
      w.dir.undeleteAccount(account);
    }),
};

const apply = <K extends Op["op"]>(
  world: World,
  op: Extract<Op, { op: K }>
): void =>
  (HANDLERS[op.op as K] as (w: World, o: Extract<Op, { op: K }>) => void)(
    world,
    op
  );

/** Runs `ops` against a migrated, empty Directory and asserts the invariants after each step. */
export const runSequence = (db: Db, ops: readonly Op[]): void => {
  const clock = { now: Date.parse("2026-10-01T00:00:00.000Z") };
  const dir = new DirectoryStore(db, { now: () => clock.now });
  const domainIds = DOMAINS.map((name, i) => {
    const { id } = dir.addDomain(name, `zone-${i}`).unwrap();
    if (i < 2) {
      for (const status of ["routing", "routed"] as const) {
        dir.recordDomainStep(id, { name: status, status }).unwrap();
      }
    }
    return id;
  });
  const world: World = { clock, dir, domainIds, passwords: 0, step: 0 };
  for (const [step, op] of ops.entries()) {
    world.step = step;
    apply(world, op);
    expect(
      verifyInvariants(db),
      `after step ${step}: ${JSON.stringify(op)}`
    ).toEqual([]);
    // An enabled User always sees at least the implicit Grant on their Personal Account.
    for (const user of dir.listUsers()) {
      expect(dir.listGrantsForUser(user.id).length > 0).toBe(!user.disabled);
    }
  }
};

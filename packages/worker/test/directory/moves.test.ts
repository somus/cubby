// The Directory's move job (src/directory/moves.ts) against fake source and target objects: how each
// phase reads the objects' answers, and what a cancel during a step does.
import { DirectoryStore, migrate } from "@cubby/directory";
import { openNodeDb } from "@cubby/sql/node";
import { afterEach, describe, expect, test } from "vitest";

import { internalContext } from "../../src/contracts";
import type {
  InternalContext,
  MoveCommand,
  MoveState,
} from "../../src/contracts";
import {
  advanceMoves,
  cancelMove,
  moveRow,
  recordMove,
} from "../../src/directory/moves";
import type { Env } from "../../src/env";

const databases: ReturnType<typeof openNodeDb>[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

const ctx = internalContext("m", "r");

type Answer = (command: MoveCommand) => MoveState | Promise<MoveState>;

/**
 * A Directory with one placed Account and a move of it recorded, and fake objects by name: each
 * answers a move step through `answers[name]`, and every step is logged.
 */
const setup = (answers: Record<string, Answer>) => {
  const db = openNodeDb();
  databases.push(db);
  migrate(db);
  const store = new DirectoryStore(db);
  const domain = store.addDomain("example.test", "zone").unwrap();
  for (const status of ["routing", "routed"] as const) {
    store.recordDomainStep(domain.id, { name: status, status }).unwrap();
  }
  const { account } = store
    .createUser({ address: "mover@example.test" })
    .unwrap();
  store
    .recordPlacement(account.id, {
      at: 1,
      colo: "MRS",
      continent: "EU",
      via: "login",
    })
    .unwrap();
  const steps: string[] = [];
  const object = (name: string) => ({
    applySettings: () => Promise.resolve(),
    move: (_ctx: InternalContext, command: MoveCommand) => {
      const alias = name.replace(account.id, "id");
      steps.push(`${alias}:${command.step}`);
      const answer = answers[alias];
      return Promise.resolve(
        answer ? answer(command) : { state: "released" as const }
      );
    },
  });
  const env = {
    ACCOUNT: {
      get: (name: string) => object(name),
      idFromName: (name: string) => name,
    },
  } as unknown as Env;
  recordMove(db, {
    accountId: account.id,
    generation: 0,
    now: 1000,
    region: "weur",
    requestedBy: null,
  });
  const run = (now: number) => advanceMoves(db, store, env, ctx, now);
  return {
    accountId: account.id,
    db,
    phase: () => moveRow(db, account.id)?.phase ?? null,
    row: () => moveRow(db, account.id),
    run,
    steps,
    store,
  };
};

describe("the move job", () => {
  test("a cancel that lands while a step runs is not overwritten by the step's answer", async () => {
    const move = setup({
      id: () => ({ state: "released" }),
      "id-g1": (command) => {
        if (command.step === "import") {
          // The Operator's DELETE arrives while the Directory awaits the target.
          expect(cancelMove(move.db, move.accountId, 1500)?.phase).toBe(
            "aborting"
          );
          return { state: "copied" };
        }
        return { state: "discarded" };
      },
    });
    move.db.run("UPDATE do_moves SET phase = 'copying'");
    await move.run(2000);
    expect(move.row()).toMatchObject({ error: "canceled", phase: "aborting" });
    await move.run(3000);
    expect(move.row()).toMatchObject({ error: "canceled", phase: "failed" });
    expect(move.steps).toEqual(["id-g1:import", "id:release", "id-g1:discard"]);
    // The move never reached its commit.
    expect(move.steps).not.toContain("id:commit");
    expect(move.store.getAccount(move.accountId).unwrap().generation).toBe(0);
  });

  test("a step that fails after a cancel keeps the cancel's phase and error", async () => {
    const move = setup({
      "id-g1": () => {
        cancelMove(move.db, move.accountId, 1500);
        throw new Error("network");
      },
    });
    move.db.run("UPDATE do_moves SET phase = 'copying'");
    await move.run(2000);
    expect(move.row()).toMatchObject({ error: "canceled", phase: "aborting" });
  });
  test("a target already active, after a Directory restored from before the commit, finishes the move", async () => {
    const move = setup({
      id: () => ({ state: "committed" }),
      "id-g1": () => ({ state: "active" }),
    });
    await move.run(2000);
    expect(move.phase()).toBe("grace");
    expect(move.steps).toEqual([
      "id:hold",
      "id-g1:import",
      "id:commit",
      "id-g1:activate",
    ]);
    expect(move.store.getAccount(move.accountId).unwrap().generation).toBe(1);
  });

  test("a give-up that finds the source committed finishes the move instead", async () => {
    const move = setup({
      id: () => ({ state: "committed" }),
      "id-g1": () => ({ state: "active" }),
    });
    move.db.run("UPDATE do_moves SET phase = 'aborting', error = 'canceled'");
    await move.run(2000);
    expect(move.row()).toMatchObject({
      error: "committedBeforeAbort",
      phase: "grace",
    });
    expect(move.steps).toEqual(["id:release", "id:commit", "id-g1:activate"]);
    expect(move.store.getAccount(move.accountId).unwrap().generation).toBe(1);
  });
});

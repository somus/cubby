// The Directory inside a real SQLite-backed Durable Object, through the DO Db adapter.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import * as fc from "fast-check";
import { describe, expect, test } from "vitest";

import { verifyInvariants } from "../../src/invariants";
import { LATEST_SCHEMA_VERSION } from "../../src/migrations";
import { runSequence, sequenceArb } from "../sequence";
import type { DirectoryDO } from "./worker";

const SEED = 20_261_013;
const RUNS = 6;

describe("Directory DO", () => {
  test(`invariants hold over random sequences inside a Durable Object (seed ${SEED})`, async () => {
    const sequences = fc.sample(sequenceArb(30), { numRuns: RUNS, seed: SEED });
    await Promise.all(
      sequences.map((ops, i) =>
        runInDurableObject(
          env.DIRECTORY.get(env.DIRECTORY.idFromName(`seq-${i}`)),
          (instance: DirectoryDO) => {
            expect(instance.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
            runSequence(instance.db, ops);
          }
        )
      )
    );
  });

  test("a short admin sequence, credentials across the hashing boundary, and eviction", async () => {
    const stub = env.DIRECTORY.get(env.DIRECTORY.idFromName("admin"));
    const secret = await runInDurableObject(
      stub,
      async (instance: DirectoryDO) => {
        const dir = instance.directory;
        const domain = dir.addDomain("example.com", "zone").unwrap();
        expect(dir.createUser({ address: "x@example.com" }).isErr()).toBe(true);
        for (const status of ["routing", "routed"] as const) {
          dir.recordDomainStep(domain.id, { name: status, status }).unwrap();
        }
        const { user, account } = dir
          .createUser({ address: "Op@Example.com", isOperator: true })
          .unwrap();
        const team = dir.createSharedAccount({ name: "support" }).unwrap();
        dir.addAddress("support@example.com", team.id).unwrap();
        dir.grant(user.id, team.id, "admin").unwrap();
        // A failed write rolls back inside transactionSync.
        expect(dir.removeAddress("op@example.com").isErr()).toBe(true);
        expect(
          dir.resolveRecipient("support+x@example.com").unwrap().accountId
        ).toBe(team.id);
        expect(verifyInvariants(instance.db)).toEqual([]);
        const issued = await instance.issueAppPassword(user.id, "cli");
        const verified = await instance.verify(issued.toUpperCase());
        expect(verified?.roles).toEqual({
          [account.id]: "admin",
          [team.id]: "admin",
        });
        return issued;
      }
    );
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance: DirectoryDO) => {
      expect(instance.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      const again = await instance.verify(secret);
      expect(again?.kind).toBe("appPassword");
      expect(await instance.verify("wrong")).toBeNull();
      expect(verifyInvariants(instance.db)).toEqual([]);
    });
  });

  test("foreign keys throw and roll back inside transactionSync", async () => {
    const stub = env.DIRECTORY.get(env.DIRECTORY.idFromName("fk"));
    await runInDurableObject(stub, (instance: DirectoryDO) => {
      expect(() =>
        instance.db.transaction(() => {
          instance.db.run(
            "INSERT INTO settings (key, value, updatedAt) VALUES ('k', '1', 0)"
          );
          instance.db.run(
            "INSERT INTO users (id, kind, externalIdentity, personalAccountId, primaryAddress, createdAt) VALUES ('u', 'human', 'u@x.y', 'nope', 'u@x.y', 0)"
          );
        })
      ).toThrow(/FOREIGN KEY/u);
      expect(instance.db.exec("SELECT * FROM settings")).toEqual([]);
    });
  });
});

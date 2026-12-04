/* oxlint-disable max-classes-per-file -- wrangler.jsonc binds both Durable Object classes from this entry */
// A minimal Worker whose Account DO owns an AccountStore over Durable Object SQLite.

import type { Db } from "@cubby/sql";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { DurableObject } from "cloudflare:workers";

import { migrate } from "../../src/core/migrations";
import { AccountStore } from "../../src/store";

export class AccountDO extends DurableObject {
  readonly db: Db;
  readonly store: AccountStore;
  /** Schema version reached by the constructor's migration. */
  schemaVersion = 0;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.db = durableObjectDb(ctx.storage);
    this.store = new AccountStore(this.db);
    // Migrations run before any request is served.
    ctx.blockConcurrencyWhile(() => {
      this.schemaVersion = migrate(this.db);
      return Promise.resolve();
    });
  }
}

/**
 * The opt-in migration benchmark's Account (vitest.bench.config.ts): its constructor migrates, under
 * blockConcurrencyWhile as the Account DO does, only up to the version in `bench_target` (7 until
 * the benchmark has seeded it), so the next wake runs the pending migration.
 */
export class BenchDO extends DurableObject {
  readonly db: Db;
  schemaVersion = 0;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.db = durableObjectDb(ctx.storage);
    ctx.blockConcurrencyWhile(() => {
      this.db.run(
        "CREATE TABLE IF NOT EXISTS bench_target (version INTEGER NOT NULL)"
      );
      const [row] = this.db.exec<{ version: number }>(
        "SELECT version FROM bench_target"
      );
      this.schemaVersion = migrate(this.db, row?.version ?? 7);
      return Promise.resolve();
    });
  }
}

// fallow-ignore-next-line unused-export -- the Worker entry named by wrangler.jsonc
export default {
  fetch: () => new Response("store test worker"),
} satisfies ExportedHandler<Cloudflare.Env>;

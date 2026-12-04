// A minimal Worker whose Directory DO owns a DirectoryStore over Durable Object SQLite.

import type { Db } from "@cubby/sql";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { DurableObject } from "cloudflare:workers";

import { hashSecret, newAppPassword } from "../../src/crypto";
import { DirectoryStore } from "../../src/directory";
import type { VerifiedCredential } from "../../src/directory";
import { migrate } from "../../src/migrations";

export class DirectoryDO extends DurableObject {
  readonly db: Db;
  readonly directory: DirectoryStore;
  schemaVersion = 0;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.db = durableObjectDb(ctx.storage);
    this.directory = new DirectoryStore(this.db);
    ctx.blockConcurrencyWhile(() => {
      this.schemaVersion = migrate(this.db);
      return Promise.resolve();
    });
  }

  /** The hashing boundary: generate and hash first (async), then one synchronous transaction. */
  async issueAppPassword(userId: string, label: string): Promise<string> {
    const issued = await newAppPassword();
    this.directory.createAppPassword(userId, label, issued.hash).unwrap();
    return issued.secret;
  }

  async verify(secret: string): Promise<VerifiedCredential | null> {
    const hash = await hashSecret(secret);
    const result = this.directory.verifyCredential(hash);
    return result.isOk() ? result.value : null;
  }
}

// fallow-ignore-next-line unused-export -- the Worker entry named by wrangler.jsonc
export default {
  fetch: () => new Response("directory test worker"),
} satisfies ExportedHandler<Cloudflare.Env>;

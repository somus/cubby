/// <reference types="@cloudflare/vitest-plugin/types" />
// Release and local-development admin routes through the real Worker and Durable Objects.
import {
  createExecutionContext,
  env,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, test } from "vitest";

import type { Env } from "../../src/env";
import { app } from "../../src/http/app";
import { SCHEMA_VERSIONS } from "../../src/schema-versions";

const bindings = env as unknown as Env;
// Secrets are not Wrangler bindings; set them before any Durable Object reads its env.
bindings.INTERNAL_MARKER = "admin-routes-marker";
bindings.BOOTSTRAP_TOKEN = "admin-routes-bootstrap";

const call = (path: string, init: RequestInit = {}) =>
  app.fetch(
    new Request(`https://mail.example.com${path}`, init),
    bindings,
    createExecutionContext()
  );

const unresolved = (): never => {
  throw new Error("Deferred promise resolved before initialization");
};

const deferred = () => {
  let release: () => void = unresolved;
  // oxlint-disable-next-line promise/avoid-new -- the test holds an alarm run in flight explicitly
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release: () => release() };
};

describe("admin routes in workerd", () => {
  test("the compiled schema versions match what each class migrates to", async () => {
    const hub = bindings.PUSH_HUB.get(bindings.PUSH_HUB.idFromName("schema"));
    const pushVersion = await runInDurableObject(hub, (_object, state) => {
      const [row] = state.storage.sql
        .exec<{ value: string }>(
          "SELECT value FROM push_meta WHERE key = 'schemaVersion'"
        )
        .toArray();
      return Number(JSON.parse(row?.value ?? "0"));
    });
    expect(SCHEMA_VERSIONS.PushHub).toBe(pushVersion);
    const directory = bindings.DIRECTORY.get(
      bindings.DIRECTORY.idFromName("schema")
    );
    const directoryVersion = await runInDurableObject(
      directory,
      (_object, state) => {
        const read = (table: string) =>
          Number(
            state.storage.sql
              .exec<{ value: number }>(
                `SELECT value FROM ${table} WHERE key = 'schema_version'`
              )
              .toArray()[0]?.value ?? 0
          );
        return read("meta") + read("do_meta");
      }
    );
    expect(SCHEMA_VERSIONS.Directory).toBe(directoryVersion);
  });

  test("seeds a dev Directory, then records and lists this build's version", async () => {
    const seeded = await call("/admin/dev/seed", {
      body: JSON.stringify({
        account: { displayName: "Support", name: "support" },
        setup: {
          accessAudience: "local-dev",
          accessCertsUrl:
            "https://example.cloudflareaccess.com/cdn-cgi/access/certs",
          address: "operator@example.test",
          canonicalHost: "localhost:8787",
          domain: "example.test",
        },
        users: [
          { address: "ada@example.test" },
          { address: "lin@example.test" },
        ],
      }),
      headers: {
        authorization: `Bearer ${bindings.BOOTSTRAP_TOKEN}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(seeded.status).toBe(200);
    const { appPassword, domain } = (await seeded.json()) as {
      appPassword: string;
      domain: { status: string };
    };
    expect(domain.status).toBe("ready");
    const auth = { authorization: `Bearer ${appPassword}` };

    const running = bindings.CF_VERSION_METADATA?.id;
    expect(running).toEqual(expect.any(String));
    const recorded = await call("/admin/worker-versions", {
      body: JSON.stringify({ version: running }),
      headers: { ...auth, "content-type": "application/json" },
      method: "POST",
    });
    expect(recorded.status).toBe(200);
    const record = await recorded.json();
    expect(record).toMatchObject({
      schemaVersions: SCHEMA_VERSIONS,
      version: running,
    });
    const listed = await call("/admin/worker-versions", { headers: auth });
    expect(await listed.json()).toEqual({
      currentVersion: running,
      versions: [record],
    });
    const settings = await call("/admin/settings", { headers: auth });
    expect(await settings.json()).toMatchObject({
      "deployment.environment": "dev",
    });
    const accounts = await call("/admin/accounts", { headers: auth });
    const [first] = (await accounts.json()) as { id: string }[];
    const accountId = first?.id ?? "";
    await Promise.all(
      [
        ["0001760349600001-bbbbbbbbbbbb", '{"n":2}\n'],
        ["0001760349600000-aaaaaaaaaaaa", '{"n":1}\n'],
      ].map(([key, line]) =>
        bindings.MAIL.put(
          `acct/${accountId}/trace/2026-10-13/${key}.jsonl`,
          line ?? ""
        )
      )
    );
    const trace = await call(
      `/admin/accounts/${accountId}/trace?date=2026-10-13`,
      { headers: auth }
    );
    expect(trace.status).toBe(200);
    expect(trace.headers.get("content-type")).toBe("application/x-ndjson");
    expect(new TextDecoder().decode(await trace.arrayBuffer())).toBe(
      '{"n":1}\n{"n":2}\n'
    );
    const restore = await call("/admin/directory/restore", {
      body: JSON.stringify({ from: "2026-10-01", into: "rehearsal" }),
      headers: { ...auth, "content-type": "application/json" },
      method: "POST",
    });
    expect(restore.status).toBe(404);
    // An admin problem omits details it does not have, as every admin route does.
    expect(await restore.json()).toStrictEqual({
      code: "backupNotFound",
      message: "No Directory backup for 2026-10-01",
    });

    // A delete due for erasure now wakes the Directory within a second, not at the next tick.
    const usersResponse = await call("/admin/users", { headers: auth });
    const users = (await usersResponse.json()) as {
      id: string;
      primaryAddress: string;
    }[];
    const ada = users.find(
      (user) => user.primaryAddress === "ada@example.test"
    );
    const directory = bindings.DIRECTORY.get(
      bindings.DIRECTORY.idFromName("directory")
    );
    await runInDurableObject(directory, async (_object, state) => {
      await state.storage.setAlarm(Date.now() + 300_000);
    });
    const deleted = await call(`/admin/users/${ada?.id}`, {
      body: JSON.stringify({ eraseAfterMs: 0 }),
      headers: { ...auth, "content-type": "application/json" },
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    const alarm = await runInDurableObject(directory, (_object, state) =>
      state.storage.getAlarm()
    );
    expect(alarm).toBeLessThanOrEqual(Date.now() + 1000);

    // So does one landing while an alarm run drains its outbox: the run's end keeps the sooner alarm.
    const lin = users.find(
      (user) => user.primaryAddress === "lin@example.test"
    );
    const held = await runInDurableObject(directory, async (object) => {
      const self = object as unknown as {
        drainOutbox: (ctx: unknown) => Promise<number>;
      };
      const drain = self.drainOutbox.bind(self);
      const gate = deferred();
      const draining = deferred();
      self.drainOutbox = async (ctx) => {
        draining.release();
        await gate.promise;
        return drain(ctx);
      };
      const run = object.alarm?.();
      await draining.promise;
      return { release: gate.release, run };
    });
    const deletedDuringRun = await call(`/admin/users/${lin?.id}`, {
      body: JSON.stringify({ eraseAfterMs: 0 }),
      headers: { ...auth, "content-type": "application/json" },
      method: "DELETE",
    });
    expect(deletedDuringRun.status).toBe(200);
    const afterRun = await runInDurableObject(
      directory,
      async (_object, state) => {
        held.release();
        await held.run;
        return state.storage.getAlarm();
      }
    );
    expect(afterRun).toBeLessThanOrEqual(Date.now() + 1000);
  });
});

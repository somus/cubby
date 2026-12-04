/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-console -- sequential local measurements; times are output, never assertions */
// ContactCard/get at the card limit (ADR 0025): 500 cards of nearly 256 KiB each, almost all of it
// a photo, so SQLite parses and patches every card's JSON to leave all but 4 MiB of photos out.
// Run: bunx vitest run --config packages/worker/vitest.bench.config.ts contacts
import { DEFAULT_LIMITS, METHODS } from "@cubby/jmap";
import type { MethodContext } from "@cubby/jmap";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import type { Db, SqlValue } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Env } from "../../src/env";
import { benchResult } from "./bench-report";

const bindings = env as unknown as Env;
const CARDS = 500;
/** Octets of JPEG a card carries: its data: URI and the rest stay just under 256 KiB of JSON. */
const PHOTO_BYTES = 190_000;
const RESPONSE_BUDGET = 16 * 1024 * 1024;

/** A Db that counts the statements it runs and the rows SQLite read for them. */
const counted = (db: Db, storage: DurableObjectStorage) => {
  const work = { rowsRead: 0, statements: 0 };
  const exec = <T>(sql: string, ...params: SqlValue[]): T[] => {
    const cursor = storage.sql.exec(sql, ...params);
    const rows = cursor.toArray();
    work.rowsRead += cursor.rowsRead;
    work.statements += 1;
    return rows as T[];
  };
  return { observed: { ...db, exec } as Db, work };
};

const photo = (index: number): string => {
  const bytes = Uint8Array.from({ length: PHOTO_BYTES }, (_, i) =>
    i < 3 ? ([0xff, 0xd8, 0xff][i] ?? 0) : (i * 31 + index) % 256
  );
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x80_00) {
    binary += String.fromCodePoint(...bytes.subarray(at, at + 0x80_00));
  }
  return `data:image/jpeg;base64,${btoa(binary)}`;
};

test("ContactCard/get of 500 cards near 256 KiB each", async () => {
  const stub = bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName("bench-cards"));
  await runInDurableObject(stub, async (_object, state) => {
    const db = durableObjectDb(state.storage);
    const store = new AccountStore(db);
    const book = String(store.listAddressBooks()[0]?.id);
    const ids: string[] = [];
    for (let i = 0; i < CARDS; i += 1) {
      ids.push(
        store
          .createCard({
            addressBookIds: [book],
            card: {
              media: { p: { kind: "photo", uri: photo(i) } },
              name: { full: `Person ${i}` },
              uid: `bench-${i}`,
            },
          })
          .unwrap().id
      );
    }
    const method = METHODS.get("ContactCard/get");
    if (method?.kind !== "account") {
      throw new Error("ContactCard/get must be an Account method");
    }
    const { observed, work } = counted(db, state.storage);
    const ctx: MethodContext = {
      account: () => null,
      accountId: "bench-cards",
      createdIds: new Map(),
      db: observed,
      emit: () => {
        throw new Error("ContactCard/get must not emit");
      },
      limits: DEFAULT_LIMITS,
      now: Date.now,
      responseBudget: {
        remaining: RESPONSE_BUDGET,
        size: (value) => JSON.stringify(value).length,
      },
      role: "member",
      store: new AccountStore(observed),
    };
    const start = performance.now();
    const result = await method.handler({ accountId: "bench-cards", ids }, ctx);
    const ms = performance.now() - start;
    const returned = JSON.stringify(result.unwrap()).length;
    expect((result.unwrap().list as unknown[]).length).toBe(CARDS);
    console.log(
      `ContactCard/get ${CARDS} cards of ~${PHOTO_BYTES} B photos: ${ms.toFixed(1)} ms, ${returned} B returned`
    );
    benchResult(`ContactCard/get of ${CARDS} cards near 256 KiB`, {
      ms,
      ...work,
    });
  });
});

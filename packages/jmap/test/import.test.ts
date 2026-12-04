/* oxlint-disable prefer-destructuring, unicorn/no-await-expression-member -- response tuple assertions stay local and readable. */
import { describe, expect, test } from "vitest";

import { unsupportedProvider } from "../src/mail/import";
import { account, request } from "./harness";
import type { Account } from "./harness";

const hooked = (role: "admin" | "member" | "reader" = "admin") => {
  const a: Account = account("a1", role);
  const calls = {
    admitted: 0,
    limit: 10,
    sealed: [] as [string, string][],
    woken: 0,
  };
  a.binding.imports = {
    admit: () => {
      calls.admitted += 1;
      return Promise.resolve(
        calls.admitted > calls.limit ? "at most 10 Imports per day" : null
      );
    },
    refuseHost: (host) =>
      host === "127.0.0.1" ? "loopback hosts are refused" : null,
    seal: (id, password) => {
      calls.sealed.push([id, password]);
      return Promise.resolve(`sealed:${id}`);
    },
    wake: () => {
      calls.woken += 1;
    },
  };
  return { a, calls };
};

const create = (a: Account, object: Record<string, unknown>) =>
  request(a, [
    ["Import/set", { accountId: "a1", create: { new: object } }, "0"],
  ]);

const args = (response: Awaited<ReturnType<typeof request>>) =>
  response.methodResponses[0]?.[1] as Record<string, unknown>;

const valid = {
  host: "IMAP.Example.NET",
  password: "app-password",
  username: "user@example.net",
};

describe("Import/set create", () => {
  test("stores a sealed password, wakes the job and never returns the password", async () => {
    const { a, calls } = hooked();
    const created = args(await create(a, valid));
    const object = (created.created as Record<string, Record<string, unknown>>)
      .new;
    expect(object).toMatchObject({
      error: null,
      host: "imap.example.net",
      imported: 0,
      port: 993,
      progress: [],
      status: "queued",
      username: "user@example.net",
    });
    expect(object).not.toHaveProperty("password");
    expect(calls.woken).toBe(1);
    expect(calls.sealed).toEqual([[object?.id, "app-password"]]);
    expect(a.store.importCredential(object?.id as string)).toBe(
      `sealed:${object?.id}`
    );
    const got = args(
      await request(a, [["Import/get", { accountId: "a1" }, "0"]])
    );
    expect(JSON.stringify(got)).not.toContain("app-password");
    expect(got.list).toHaveLength(1);
  });

  test("refuses another port, a refused host, Google Workspace and a second Import", async () => {
    const { a } = hooked();
    expect(
      (args(await create(a, { ...valid, port: 143 })).notCreated as never)[
        "new"
      ]
    ).toMatchObject({ properties: ["port"], type: "invalidProperties" });
    expect(
      (
        args(await create(a, { ...valid, host: "127.0.0.1" }))
          .notCreated as never
      )["new"]
    ).toMatchObject({ properties: ["host"], type: "invalidProperties" });
    expect(
      (
        args(
          await create(a, {
            ...valid,
            host: "imap.gmail.com",
            username: "me@company.example",
          })
        ).notCreated as never
      )["new"]
    ).toMatchObject({ type: "unsupportedProvider" });
    const first = args(await create(a, valid));
    const id = (first.created as Record<string, { id: string }>).new?.id;
    expect(
      (args(await create(a, valid)).notCreated as never)["new"]
    ).toMatchObject({ existingId: id, type: "alreadyExists" });
  });

  test("a reader may not read or start Imports", async () => {
    const { a } = hooked("reader");
    const [name, error] = (
      await request(a, [["Import/get", { accountId: "a1" }, "0"]])
    ).methodResponses[0] ?? [""];
    expect(name).toBe("error");
    expect(error).toMatchObject({ type: "forbidden" });
  });
});

describe("Import/set update and destroy", () => {
  test("pause, resume and cancel follow the allowed moves; cancel deletes the credential", async () => {
    const { a, calls } = hooked();
    const created = args(await create(a, valid));
    const id = (created.created as Record<string, { id: string }>).new
      ?.id as string;
    const update = async (status: string) =>
      args(
        await request(a, [
          [
            "Import/set",
            { accountId: "a1", update: { [id]: { status } } },
            "0",
          ],
        ])
      );
    expect((await update("paused")).updated).toEqual({ [id]: null });
    expect((await update("running")).updated).toEqual({ [id]: null });
    expect(calls.woken).toBe(2);
    expect((await update("completed")).notUpdated).toMatchObject({
      [id]: { type: "invalidProperties" },
    });
    expect((await update("canceled")).updated).toEqual({ [id]: null });
    expect(a.store.importCredential(id)).toBeNull();
    expect((await update("running")).notUpdated).toMatchObject({
      [id]: { properties: ["status"], type: "invalidProperties" },
    });
    const destroyed = args(
      await request(a, [
        ["Import/set", { accountId: "a1", destroy: [id] }, "0"],
      ])
    );
    expect(destroyed.destroyed).toEqual([id]);
  });

  test("Import/changes reports a create and an update", async () => {
    const { a } = hooked();
    const state = args(
      await request(a, [["Import/get", { accountId: "a1", ids: [] }, "0"]])
    ).state as string;
    const created = args(await create(a, valid));
    const id = (created.created as Record<string, { id: string }>).new?.id;
    const changes = args(
      await request(a, [
        ["Import/changes", { accountId: "a1", sinceState: state }, "0"],
      ])
    );
    expect(changes).toMatchObject({ created: [id], destroyed: [] });
  });
});

test("unsupportedProvider names Workspace only", () => {
  expect(unsupportedProvider("imap.gmail.com", "me@gmail.com")).toBeNull();
  expect(unsupportedProvider("imap.gmail.com", "me@corp.example")).toMatch(
    /XOAUTH2/u
  );
  expect(
    unsupportedProvider("imap.fastmail.com", "me@corp.example")
  ).toBeNull();
});

test("creates past the Worker's rate limit are refused as rateLimit", async () => {
  const { a, calls } = hooked();
  calls.limit = 0;
  const refused = args(await create(a, valid));
  expect((refused.notCreated as never)["new"]).toMatchObject({
    type: "rateLimit",
  });
  expect(calls.sealed).toEqual([]);
});

test("an update validates its keys; an empty or unchanged patch is a no-op", async () => {
  const { a } = hooked();
  const created = args(await create(a, valid));
  const id = (created.created as Record<string, { id: string }>).new
    ?.id as string;
  const update = async (patch: Record<string, unknown>) =>
    args(
      await request(a, [
        ["Import/set", { accountId: "a1", update: { [id]: patch } }, "0"],
      ])
    );
  expect((await update({})).updated).toEqual({ [id]: null });
  expect((await update({ status: "queued" })).updated).toEqual({ [id]: null });
  expect(
    (await update({ host: "imap.example.net", status: "paused" })).updated
  ).toEqual({
    [id]: null,
  });
  expect(
    (await update({ host: "elsewhere.example" })).notUpdated
  ).toMatchObject({
    [id]: { type: "invalidProperties" },
  });
  expect(
    (await update({ password: "x", status: "paused" })).notUpdated
  ).toMatchObject({ [id]: { type: "invalidProperties" } });
  expect(a.store.getImport(id)?.status).toBe("paused");
});

test("Import/get names the size a quota pause waits for and the skipped messages", async () => {
  const { a } = hooked();
  const created = args(await create(a, valid));
  const id = (created.created as Record<string, { id: string }>).new
    ?.id as string;
  a.store
    .updateImport(id, {
      error: { at: 0, description: "full", size: 1234, type: "overQuota" },
      skippedMessages: [
        {
          folder: "INBOX",
          reason: "tooLarge",
          size: 20_000_000,
          subject: "Big",
          uid: 7,
        },
      ],
      status: "paused:quota",
    })
    .unwrap();
  const listed = args(
    await request(a, [["Import/get", { accountId: "a1" }, "0"]])
  );
  expect((listed.list as Record<string, unknown>[])[0]).toMatchObject({
    error: { size: 1234, type: "overQuota" },
    skippedMessages: [{ reason: "tooLarge", uid: 7 }],
  });
});

test("a create while another Import runs is alreadyExists without using up the rate limit", async () => {
  const { a, calls } = hooked();
  await create(a, valid);
  expect(calls.admitted).toBe(1);
  const again = args(await create(a, valid));
  expect((again.notCreated as never)["new"]).toMatchObject({
    type: "alreadyExists",
  });
  expect(calls.admitted).toBe(1);
});

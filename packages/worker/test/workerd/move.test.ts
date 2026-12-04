/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, unicorn/no-await-expression-member -- the move is one ordered conversation with the Worker */
// Moving an Account through the real Worker and Durable Objects (docs/ops/account-move.md): the
// hold refuses writes and queues deliveries, the copy is checked and resumes after every crash,
// exactly one object serves the Account, and the former object is wiped after grace.
import {
  SELF,
  createExecutionContext,
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";

import { internalContext } from "../../src/contracts";
import type {
  AccountRpc,
  DeliveryRetryMessage,
  DirectoryRpc,
  PushDirectoryRpc,
} from "../../src/contracts";
import { MOVE_DEADLINE_MS, MOVE_GRACE_MS } from "../../src/directory/moves";
import type { Env } from "../../src/env";
import { account, accountObjectName } from "../../src/http/rpc";
import { consumeDeliveryRetries } from "../../src/inbound/retry";
import worker from "../../src/index";
import { runDirectoryAlarm, runTargetAlarm } from "./alarms";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "move-marker";
bindings.BOOTSTRAP_TOKEN = "move-bootstrap";
// Small pages and slices, so the copy takes several alarms (dev only).
bindings.MOVE_PAGE_ROWS = "3";
bindings.MOVE_SLICE_PAGES = "4";

const ORIGIN = "https://localhost:8787";
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];
const ctx = internalContext("move-marker", "move-test");

const fetchWorker = async (
  path: string,
  init: RequestInit = {},
  workerEnv: Env = bindings
): Promise<Response> => {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, init) as Parameters<typeof worker.fetch>[0],
    workerEnv,
    execution
  );
  await waitOnExecutionContext(execution);
  return response;
};

let operator = "";

const admin = async (method: string, path: string, body?: unknown) => {
  const response = await fetchWorker(path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: {
      authorization: `Bearer ${operator}`,
      "content-type": "application/json",
    },
    method,
  });
  return {
    body: (await response.json()) as Record<string, unknown>,
    status: response.status,
  };
};

interface Owner {
  accountId: string;
  address: string;
  auth: string;
}

const seed = async () => {
  const seeded = await fetchWorker("/admin/dev/seed", {
    body: JSON.stringify({
      setup: {
        accessAudience: "local-dev",
        accessCertsUrl:
          "https://example.cloudflareaccess.com/cdn-cgi/access/certs",
        address: "operator@example.test",
        canonicalHost: "localhost:8787",
        domain: "example.test",
      },
    }),
    headers: {
      authorization: `Bearer ${bindings.BOOTSTRAP_TOKEN}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  expect(seeded.status).toBe(200);
  operator = ((await seeded.json()) as { appPassword: string }).appPassword;
};

const newOwner = async (local: string): Promise<Owner> => {
  if (operator === "") {
    await seed();
  }
  const created = await admin("POST", "/admin/users", {
    address: `${local}@example.test`,
  });
  expect(created.status).toBe(201);
  const { account: row, user } = created.body as {
    account: { id: string };
    user: { id: string };
  };
  const password = await admin("POST", "/admin/app-passwords", {
    label: "move",
    userId: user.id,
  });
  return {
    accountId: row.id,
    address: `${local}@example.test`,
    auth: `Bearer ${(password.body as { secret: string }).secret}`,
  };
};

type Invocation = [string, Record<string, unknown>, string];

const jmap = async (owner: Owner, methodCalls: Invocation[]) => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using: USING }),
    headers: { authorization: owner.auth, "content-type": "application/json" },
    method: "POST",
  });
  return {
    body: (await response.json()) as { methodResponses: Invocation[] },
    retryAfter: response.headers.get("retry-after"),
    status: response.status,
  };
};

/** One inbound message; `workerEnv` may capture the retry queue. */
const receive = async (
  owner: Owner,
  subject: string,
  workerEnv: Env = bindings
): Promise<string[]> => {
  const raw = new TextEncoder().encode(
    [
      "From: Sender <sender@example.net>",
      `To: ${owner.address}`,
      `Subject: ${subject}`,
      `Message-ID: <${subject.replaceAll(" ", "-")}@example.net>`,
      "",
      `Body of ${subject}.`,
      "",
    ].join("\r\n")
  );
  const rejects: string[] = [];
  const execution = createExecutionContext();
  await worker.email(
    {
      from: "sender@example.net",
      headers: new Headers(),
      raw: new Blob([raw]).stream(),
      rawSize: raw.byteLength,
      setReject: (reason: string) => rejects.push(reason),
      to: owner.address,
    } as unknown as ForwardableEmailMessage,
    workerEnv,
    execution
  );
  await waitOnExecutionContext(execution);
  return rejects;
};

/** What the owner sees: every Email's subject and keywords, the Mailboxes, and the states. */
const snapshot = async (owner: Owner) => {
  const { accountId } = owner;
  const { body } = await jmap(owner, [
    ["Email/query", { accountId, sort: [{ property: "subject" }] }, "q"],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
        accountId,
        properties: ["subject", "keywords", "mailboxIds"],
      },
      "g",
    ],
    [
      "Mailbox/get",
      { accountId, properties: ["name", "role", "parentId"] },
      "m",
    ],
    [
      "Email/query",
      { accountId, filter: { text: "Body" }, sort: [{ property: "subject" }] },
      "s",
    ],
  ]);
  return body.methodResponses.map(([name, args]) => [name, args]);
};

const directoryStub = () =>
  bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory"));
const objectStub = (owner: Owner, generation: number) =>
  bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(accountObjectName(owner.accountId, generation))
  );

const moveOf = async (owner: Owner) =>
  (await admin("GET", `/admin/accounts/${owner.accountId}/move`)).body as {
    account: { generation: number; locationHint: string | null };
    move: { phase: string; toGeneration: number; error: string | null } | null;
  };

/** An hour: past the end of any test, so the Directory's own alarm does not run the job. */
const OUT_OF_REACH_MS = 3_600_000;

/**
 * Sets when the Directory's job next runs the owner's move. workerd fires the Directory's alarm
 * itself, a second or two after each run, and that run would step a move the test is stepping by
 * hand: putting it an hour out keeps the job off it, and `drive` makes it due again.
 */
const pollMoveAt = (owner: Owner, at: number) =>
  runInDurableObject(directoryStub(), (_o, state) => {
    state.storage.sql.exec(
      "UPDATE do_moves SET nextAttemptAt = ? WHERE accountId = ?",
      at,
      owner.accountId
    );
  });

/**
 * An eviction of an object that is not running: a round its calls did not wake (the job's run it
 * joined was one workerd started, whose earlier clock found nothing due) has nothing to lose.
 */
const notRunning = (error: unknown) => {
  if (!String(error).includes("not currently running")) {
    throw error;
  }
};

/**
 * Runs the Directory's job and the target's alarm until the move reaches `phase` (or ends),
 * evicting every object involved after each run when `crash` is set. While the target copies, each
 * round waits for one whole slice of it (`runTargetAlarm`), so the rounds a copy takes are its
 * slices, however loaded the machine. The move is made due first, wherever `pollMoveAt` put it.
 */
const drive = async (owner: Owner, until: string, crash = false) => {
  const rpc = directoryStub() as unknown as PushDirectoryRpc;
  const start = Date.now();
  await pollMoveAt(owner, start);
  for (let round = 0; round < 60; round += 1) {
    const { move } = await moveOf(owner);
    if (move === null || move.phase === until) {
      return move;
    }
    // The job's clock moves past each poll's wait; the grace is far longer than this loop.
    await rpc.runScheduled(ctx, start + (round + 1) * 5000);
    await runTargetAlarm(objectStub(owner, move.toGeneration));
    if (crash) {
      for (const stub of [
        directoryStub(),
        objectStub(owner, move.toGeneration - 1),
        objectStub(owner, move.toGeneration),
      ]) {
        await evictDurableObject(stub).catch(notRunning);
      }
    }
  }
  throw new Error(`the move did not reach ${until}`);
};

/** Rows left in an object's tables, `meta` and the SQLite and FTS internals aside. */
const rowsLeft = (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_o, state) => {
    const { sql } = state.storage;
    return sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'meta' AND (name = 'fts_docs' OR name NOT LIKE 'fts%')"
      )
      .toArray()
      .reduce(
        (sum, { name }) =>
          sum +
          sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${name}"`).one()
            .n,
        0
      );
  });

/** The AUTOINCREMENT high-water marks of an object's store. */
const sequencesOf = (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_o, state) =>
    Object.fromEntries(
      state.storage.sql
        .exec<{ name: string; seq: number }>(
          "SELECT name, seq FROM sqlite_sequence"
        )
        .toArray()
        .map((row) => [row.name, row.seq])
    )
  );

/** What a former object answers a read: its referral, as an error message. */
const refusal = async (former: AccountRpc): Promise<string> => {
  try {
    await former.currentState(ctx);
    return "answered";
  } catch (error) {
    return String(error);
  }
};

/** The ids of the Mailboxes one Mailbox/set created, by creation id. */
const createMailboxes = async (
  owner: Owner,
  create: Record<string, { name: string; parentId?: string }>
): Promise<Record<string, string>> => {
  const { body } = await jmap(owner, [
    ["Mailbox/set", { accountId: owner.accountId, create }, "c"],
  ]);
  const created = body.methodResponses[0]?.[1].created as Record<
    string,
    { id: string }
  >;
  return Object.fromEntries(
    Object.entries(created).map(([key, { id }]) => [key, id])
  );
};

/**
 * The owner's mailbox before a move: three messages, one flagged, and a folder nested under a
 * newer one. "Kept" (id 7) is moved under "Old" (id 10): its parent comes one INSERT statement
 * later, and with three-row pages one page later.
 */
const populate = async (owner: Owner) => {
  for (const subject of ["Alpha one", "Beta two", "Gamma three"]) {
    expect(await receive(owner, subject)).toEqual([]);
  }
  const { body } = await jmap(owner, [
    ["Email/query", { accountId: owner.accountId }, "q"],
  ]);
  const [first] = (body.methodResponses[0]?.[1].ids ?? []) as string[];
  const { kept } = await createMailboxes(owner, { kept: { name: "Kept" } });
  const { old } = await createMailboxes(owner, {
    a: { name: "A" },
    b: { name: "B" },
    old: { name: "Old" },
  });
  expect(Number(kept)).toBeLessThan(Number(old));
  const nested = await jmap(owner, [
    [
      "Mailbox/set",
      {
        accountId: owner.accountId,
        update: { [kept ?? ""]: { parentId: old } },
      },
      "u",
    ],
  ]);
  expect(nested.body.methodResponses[0]?.[1].updated).toHaveProperty(
    kept ?? ""
  );
  // The newest Mailbox is destroyed: its id must stay used after a move.
  const { gone: goneId = "" } = await createMailboxes(owner, {
    gone: { name: "Gone" },
  });
  await jmap(owner, [
    ["Mailbox/set", { accountId: owner.accountId, destroy: [goneId] }, "d"],
  ]);
  await jmap(owner, [
    [
      "Email/set",
      {
        accountId: owner.accountId,
        update: { [first ?? ""]: { "keywords/$flagged": true } },
      },
      "u",
    ],
  ]);
  return { goneId };
};

/**
 * A slice of the copy waits on the source, which is still held, while the discard lands: the
 * slice ends without writing, logged as overtaken, and the target stays empty and discarded.
 * `prepare` sets the copy up before that slice, which runs after an eviction.
 *
 * The slice and the discard start in one turn of the target: the slice asks the source and
 * waits, and the discard is in before the object takes the answer, whatever the machine's load.
 * Sent as two calls from here they reached the object in either order: a discard first left no
 * slice to run, and an answer first let the slice finish before the discard.
 */
const discardMidSlice = async (
  local: string,
  prepare: (target: DurableObjectStub) => Promise<void>
) => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const owner = await newOwner(local);
  await populate(owner);
  const route = `/admin/accounts/${owner.accountId}/move`;
  expect((await admin("POST", route, { region: "weur" })).status).toBe(202);
  await runDirectoryAlarm(directoryStub());
  // The job's own poll would give the move up on the discarded target before the cancel below.
  await pollMoveAt(owner, Date.now() + OUT_OF_REACH_MS);
  const target = objectStub(owner, 1);
  expect(await runTargetAlarm(target)).toBe(true);
  await prepare(target);
  await evictDurableObject(target);
  const discarded = await runInDurableObject(
    target,
    async (instance, state) => {
      // Deletes the target's pending alarm so workerd starts no slice of its own; a slice it
      // already started is joined by `alarm()`, and it too is waiting on the source.
      await state.storage.deleteAlarm();
      const slice = instance.alarm?.();
      const answer = await (instance as unknown as AccountRpc).move(ctx, {
        step: "discard",
        to: 1,
      });
      await slice;
      return answer;
    }
  );
  expect(discarded).toEqual({ state: "discarded" });
  const rpc = target as unknown as AccountRpc;
  const overtaken = errors.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.includes("moveCopyOvertaken"));
  expect(overtaken.map((line) => JSON.parse(line))).toEqual([
    {
      accountId: owner.accountId,
      generation: 1,
      outcome: "moveCopyOvertaken",
      state: "discarded",
    },
  ]);
  // What it was waiting for is dropped: no row lands, the mark stays, no alarm is left.
  expect(await rowsLeft(target)).toBe(0);
  expect(await rpc.move(ctx, { step: "status", to: 1 })).toEqual({
    state: "discarded",
  });
  expect(
    await runInDurableObject(target, (_o, state) => state.storage.getAlarm())
  ).toBeNull();
  // The job gives the move up; its own discard repeats harmlessly.
  expect((await admin("DELETE", route)).status).toBe(202);
  expect((await drive(owner, "failed"))?.error).toBe("canceled");
  expect(await rowsLeft(target)).toBe(0);
};

describe("moving an Account", () => {
  test("happy path: writes wait, mail is queued, the copy is checked, the former object refers and is wiped", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const owner = await newOwner("mover");
    const { goneId } = await populate(owner);
    const before = await snapshot(owner);
    // Sieve script ids were handed out and every script is gone: the target, which has no row for
    // the table, takes the mark too.
    await runInDurableObject(objectStub(owner, 0), (_o, state) => {
      state.storage.sql.exec(
        "INSERT INTO sqlite_sequence (name, seq) VALUES ('sieve_scripts', 42)"
      );
    });

    const started = await admin(
      "POST",
      `/admin/accounts/${owner.accountId}/move`,
      { region: "weur" }
    );
    expect(started.status).toBe(202);
    expect(started.body.move).toMatchObject({
      fromGeneration: 0,
      phase: "holding",
      toGeneration: 1,
    });
    // A repeat while the move runs answers the same move.
    const again = await admin(
      "POST",
      `/admin/accounts/${owner.accountId}/move`,
      {
        region: "weur",
      }
    );
    expect(again).toMatchObject({
      body: { move: { toGeneration: 1 } },
      status: 202,
    });
    expect(
      (
        await admin("POST", `/admin/accounts/${owner.accountId}/move`, {
          region: "enam",
        })
      ).status
    ).toBe(409);

    // The hold: reads answer, writes are refused as retryable, mail goes to the retry queue.
    await runDirectoryAlarm(directoryStub());
    // The job's own poll would commit the copy under the checks of the hold.
    await pollMoveAt(owner, Date.now() + OUT_OF_REACH_MS);
    expect((await moveOf(owner)).move?.phase).toBe("copying");
    expect(await snapshot(owner)).toEqual(before);
    const write = await jmap(owner, [
      [
        "Mailbox/set",
        { accountId: owner.accountId, create: { x: { name: "Refused" } } },
        "c",
      ],
    ]);
    expect(write.status).toBe(503);
    expect(write.retryAfter).toBe("2");
    const queued: DeliveryRetryMessage[] = [];
    const capturing = {
      ...bindings,
      DELIVERY_RETRY: {
        send: (message: DeliveryRetryMessage) => {
          queued.push(message);
          return Promise.resolve();
        },
      },
    } as unknown as Env;
    expect(await receive(owner, "Delta during hold", capturing)).toEqual([]);
    expect(queued).toHaveLength(1);

    // The copy runs in slices on the target's alarm, then commits.
    const grace = await drive(owner, "grace");
    expect(grace?.phase).toBe("grace");
    // Past its commit a move can no longer be canceled, and the answer says so.
    expect(
      await admin("DELETE", `/admin/accounts/${owner.accountId}/move`)
    ).toMatchObject({ body: { code: "moveCommitted" }, status: 409 });
    expect((await moveOf(owner)).account).toMatchObject({
      generation: 1,
      locationHint: "weur",
    });
    const placed = await admin("GET", `/admin/accounts/${owner.accountId}`);
    expect(placed.body.placement).toMatchObject({ via: "move" });
    // Same messages, folders, flags, search results and state strings.
    expect(await snapshot(owner)).toEqual(before);
    const marks = await sequencesOf(objectStub(owner, 0));
    expect(marks.sieve_scripts).toBe(42);
    // Its activation queues one job more: the rebuild of the Directory's share edges (ADR 0031).
    expect(await sequencesOf(objectStub(owner, 1))).toMatchObject({
      ...marks,
      jobs: (marks.jobs ?? 0) + 1,
    });

    // The queued delivery lands in the new object.
    const ack = vi.fn();
    await consumeDeliveryRetries(
      {
        messages: queued.map((body, index) => ({
          ack,
          attempts: 1,
          body,
          id: `retry-${index}`,
          retry: vi.fn(),
          timestamp: new Date(),
        })),
        queue: "cubby-dev-delivery-retry",
      } as unknown as MessageBatch<unknown>,
      bindings
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(await receive(owner, "Epsilon after move")).toEqual([]);
    const after = await jmap(owner, [
      ["Email/query", { accountId: owner.accountId }, "q"],
    ]);
    expect(after.body.methodResponses[0]?.[1].ids).toHaveLength(5);
    // No id is given twice: the destroyed Mailbox's id stays used on the new object.
    const fresh = await jmap(owner, [
      [
        "Mailbox/set",
        { accountId: owner.accountId, create: { n: { name: "New" } } },
        "c",
      ],
    ]);
    const freshId = String(
      (
        fresh.body.methodResponses[0]?.[1].created as Record<
          string,
          { id: string }
        >
      )?.n?.id
    );
    expect(Number(freshId)).toBeGreaterThan(Number(goneId));

    // The former object refers every call; the wrapper follows it.
    const former = objectStub(owner, 0) as unknown as AccountRpc;
    expect(await refusal(former)).toContain("accountMoved:1");
    const followed = await account(bindings, owner.accountId).currentState(ctx);
    expect(followed.accountId).toBe(owner.accountId);

    // A repeat after the commit asks for nothing new.
    expect(
      (
        await admin("POST", `/admin/accounts/${owner.accountId}/move`, {
          region: "weur",
        })
      ).status
    ).toBe(200);

    // After the grace the job wipes the former object, which keeps refusing.
    const rpc = directoryStub() as unknown as PushDirectoryRpc;
    const { move: graced } = await moveOf(owner);
    const { wipeAt } = graced as unknown as {
      committedAt: number;
      wipeAt: number;
    };
    expect(
      wipeAt - (graced as unknown as { committedAt: number }).committedAt
    ).toBe(MOVE_GRACE_MS);
    await rpc.runScheduled(ctx, wipeAt - 1000);
    expect((await moveOf(owner)).move?.phase).toBe("grace");
    await rpc.runScheduled(ctx, wipeAt + 1000);
    expect((await moveOf(owner)).move).toBeNull();
    const left = await runInDurableObject(
      objectStub(owner, 0),
      (_o, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT (SELECT count(*) FROM emails) + (SELECT count(*) FROM mailboxes) AS n"
          )
          .one().n
    );
    expect(left).toBe(0);
    // A repeat of the wipe finds nothing more to do, and the object still refers.
    expect(await former.move(ctx, { step: "wipe", to: 1 })).toEqual({
      state: "wiped",
    });
    expect(await refusal(former)).toContain("accountMoved:1");
  });

  test("a crash after every step resumes, and each step repeats harmlessly", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const owner = await newOwner("crasher");
    await populate(owner);
    const before = await snapshot(owner);
    expect(
      (
        await admin("POST", `/admin/accounts/${owner.accountId}/move`, {
          region: "apac",
        })
      ).status
    ).toBe(202);
    // Every step run twice: the Directory's alarm runs the phase again after each eviction.
    const source = objectStub(owner, 0) as unknown as AccountRpc;
    await runDirectoryAlarm(directoryStub());
    expect(await source.move(ctx, { step: "hold", to: 1 })).toMatchObject({
      state: "held",
    });
    const target = objectStub(owner, 1) as unknown as AccountRpc;
    await runDirectoryAlarm(directoryStub());
    const started = await target.move(ctx, {
      source: owner.accountId,
      step: "import",
      to: 1,
    });
    expect(["copying", "copied"]).toContain(started.state);
    expect((await drive(owner, "grace", true))?.phase).toBe("grace");
    expect(await source.move(ctx, { step: "commit", to: 1 })).toEqual({
      state: "committed",
    });
    expect(await target.move(ctx, { step: "activate", to: 1 })).toEqual({
      state: "active",
    });
    expect(await snapshot(owner)).toEqual(before);
    // A wipe cut short after its first tables: the former object still refers, and the repeat
    // empties the rest.
    await runInDurableObject(objectStub(owner, 0), (_o, state) => {
      state.storage.sql.exec("DELETE FROM emails");
    });
    await evictDurableObject(objectStub(owner, 0));
    expect(await rowsLeft(objectStub(owner, 0))).toBeGreaterThan(0);
    expect(await refusal(source)).toContain("accountMoved:1");
    expect(await source.move(ctx, { step: "wipe", to: 1 })).toEqual({
      state: "wiped",
    });
    expect(await rowsLeft(objectStub(owner, 0))).toBe(0);
    expect(await refusal(source)).toContain("accountMoved:1");
  });

  test("a crash after the source's commit and before the activation is finished by the next run", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const owner = await newOwner("halfway");
    await populate(owner);
    const before = await snapshot(owner);
    const route = `/admin/accounts/${owner.accountId}/move`;
    expect((await admin("POST", route, { region: "weur" })).status).toBe(202);
    await runDirectoryAlarm(directoryStub());
    // The job's own poll would commit and activate the copy before the test's crash.
    await pollMoveAt(owner, Date.now() + OUT_OF_REACH_MS);
    const source = objectStub(owner, 0) as unknown as AccountRpc;
    const target = objectStub(owner, 1) as unknown as AccountRpc;
    // Each run waits for one whole slice, so the runs never outnumber the slices the copy counted;
    // a slice that lands nothing is not counted, which ends the loop.
    for (let runs = 1; ; runs += 1) {
      await runTargetAlarm(objectStub(owner, 1));
      const copy = await target.move(ctx, { step: "status", to: 1 });
      expect(runs).toBeLessThanOrEqual(copy.progress?.slices ?? 0);
      if (copy.state === "copied") {
        break;
      }
    }
    // The commit step's first call lands, then every object is lost.
    expect(await source.move(ctx, { step: "commit", to: 1 })).toEqual({
      state: "committed",
    });
    for (const stub of [
      directoryStub(),
      objectStub(owner, 0),
      objectStub(owner, 1),
    ]) {
      await evictDurableObject(stub);
    }
    // Neither object serves meanwhile: the former refers, the target is not yet active.
    expect(await refusal(source)).toContain("accountMoved:1");
    expect(await refusal(target)).toContain("accountMoving");
    expect((await drive(owner, "grace"))?.phase).toBe("grace");
    expect((await moveOf(owner)).account.generation).toBe(1);
    expect(await snapshot(owner)).toEqual(before);
  });

  test("a copy that does not match is given up and the source serves again", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const owner = await newOwner("mismatch");
    await populate(owner);
    expect(
      (
        await admin("POST", `/admin/accounts/${owner.accountId}/move`, {
          region: "enam",
        })
      ).status
    ).toBe(202);
    await runDirectoryAlarm(directoryStub());
    // Once the target has copied do_send_events, the source changes behind the hold: the counts
    // no longer match the copy.
    const target = objectStub(owner, 1);
    // Each run waits for one whole slice: the runs never outnumber the slices the copy counted.
    for (let runs = 1; ; runs += 1) {
      await runTargetAlarm(target);
      const done = await runInDurableObject(target, (_o, state) => {
        const copy = JSON.parse(
          state.storage.sql
            .exec<{ value: string }>(
              "SELECT value FROM meta WHERE key = 'do_move_import'"
            )
            .one().value
        ) as { slices?: number; table: number; state: string };
        expect(runs).toBeLessThanOrEqual(copy.slices ?? 0);
        const names = state.storage.sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND (name = 'fts_docs' OR name NOT LIKE 'fts%') AND name <> 'meta' AND name <> 'do_dqs_cache' ORDER BY name"
          )
          .toArray()
          .map((row) => row.name);
        expect(copy.state).toBe("copying");
        return copy.table > names.indexOf("do_send_events");
      });
      if (done) {
        break;
      }
    }
    await runInDurableObject(objectStub(owner, 0), (_o, state) => {
      state.storage.sql.exec(
        "INSERT INTO do_send_events (providerId, recipient, kind, at) VALUES ('x', 'y', 'z', 1)"
      );
    });
    const failed = await drive(owner, "failed");
    expect(failed?.error).toMatch(/Mismatch/u);
    expect((await moveOf(owner)).account.generation).toBe(0);
    // Writes work again on the source; the next move takes a fresh generation.
    const write = await jmap(owner, [
      [
        "Mailbox/set",
        { accountId: owner.accountId, create: { x: { name: "Again" } } },
        "c",
      ],
    ]);
    expect(write.status).toBe(200);
    const retried = await admin(
      "POST",
      `/admin/accounts/${owner.accountId}/move`,
      { region: "enam" }
    );
    expect(retried.body.move).toMatchObject({ toGeneration: 2 });
    // The given-up target stays empty and refusing; a repeat of its discard changes nothing.
    const given = objectStub(owner, 1) as unknown as AccountRpc;
    expect(await given.move(ctx, { step: "discard", to: 1 })).toEqual({
      state: "discarded",
    });
    expect(await refusal(given)).toContain("accountMoving");
  });

  test("a discard while a slice waits on the source for a page ends the slice, and the target stays empty", async () => {
    await discardMidSlice("racer", () => Promise.resolve());
  });

  test("a discard while a slice waits on the source's counts ends the slice, and the target stays empty", async () => {
    // The copy's position is put past its last table: the next slice only asks for the counts. The
    // slice under way is joined first and the alarm it leaves taken, so none saves over the edit.
    await discardMidSlice("counter", (target) =>
      runInDurableObject(target, async (instance, state) => {
        await instance.alarm?.();
        await state.storage.deleteAlarm();
        const { sql } = state.storage;
        const copy = JSON.parse(
          sql
            .exec<{ value: string }>(
              "SELECT value FROM meta WHERE key = 'do_move_import'"
            )
            .one().value
        ) as Record<string, unknown>;
        const tables = sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'"
          )
          .one().n;
        sql.exec(
          "UPDATE meta SET value = ? WHERE key = 'do_move_import'",
          JSON.stringify({ ...copy, after: null, table: tables })
        );
      })
    );
  });

  test("a move is canceled before its commit, and given up past its deadline", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const owner = await newOwner("cancel");
    await populate(owner);
    const route = `/admin/accounts/${owner.accountId}/move`;
    expect((await admin("POST", route, { region: "weur" })).status).toBe(202);
    await runDirectoryAlarm(directoryStub());
    expect((await moveOf(owner)).move?.phase).toBe("copying");
    const target = objectStub(owner, 1);
    await runTargetAlarm(target);
    expect(await admin("DELETE", route)).toMatchObject({
      body: { move: { error: "canceled", phase: "aborting" } },
      status: 202,
    });
    // The cancel makes the move due; the job's own run would empty the target before the cut.
    await pollMoveAt(owner, Date.now() + OUT_OF_REACH_MS);
    // A discard cut short after its mark and its first table: the repeat empties the rest.
    await runInDurableObject(target, (_o, state) => {
      state.storage.sql.exec(
        "UPDATE meta SET value = ? WHERE key = 'do_move_import'",
        JSON.stringify({ state: "discarded", to: 1 })
      );
      state.storage.sql.exec("DELETE FROM changes");
    });
    await evictDurableObject(target);
    expect(await rowsLeft(target)).toBeGreaterThan(0);
    expect((await drive(owner, "failed"))?.error).toBe("canceled");
    expect(await rowsLeft(target)).toBe(0);
    expect(await refusal(target as unknown as AccountRpc)).toContain(
      "accountMoving"
    );
    expect((await admin("DELETE", route)).status).toBe(409);
    const write = await jmap(owner, [
      [
        "Mailbox/set",
        { accountId: owner.accountId, create: { x: { name: "Free" } } },
        "c",
      ],
    ]);
    expect(write.status).toBe(200);
    // A move that is still holding its source two hours on is given up the same way.
    const again = await admin("POST", route, { region: "weur" });
    expect(again.status).toBe(202);
    const rpc = directoryStub() as unknown as PushDirectoryRpc;
    await rpc.runScheduled(ctx, Date.now() + MOVE_DEADLINE_MS + 60_000);
    await rpc.runScheduled(ctx, Date.now() + MOVE_DEADLINE_MS + 120_000);
    expect((await moveOf(owner)).move).toMatchObject({
      error: "deadline",
      phase: "failed",
    });
  });

  test("a hold its move left for three hours lapses, and a late commit is refused", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const owner = await newOwner("lapse");
    await populate(owner);
    const route = `/admin/accounts/${owner.accountId}/move`;
    expect((await admin("POST", route, { region: "weur" })).status).toBe(202);
    await runDirectoryAlarm(directoryStub());
    // The job's own poll would commit the copy while the hold still stands.
    await pollMoveAt(owner, Date.now() + OUT_OF_REACH_MS);
    expect((await moveOf(owner)).move?.phase).toBe("copying");
    // Through SELF, so the edge's call ends with its request: a refused call made from the test's
    // own context keeps the source referenced, and evictDurableObject waits on it until it fails.
    const create = async (name: string) => {
      const response = await SELF.fetch(`${ORIGIN}/jmap/api`, {
        body: JSON.stringify({
          methodCalls: [
            [
              "Mailbox/set",
              { accountId: owner.accountId, create: { x: { name } } },
              "c",
            ],
          ],
          using: USING,
        }),
        headers: {
          authorization: owner.auth,
          "content-type": "application/json",
        },
        method: "POST",
      });
      await response.arrayBuffer();
      return response;
    };
    const refused = await create("Refused");
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("2");
    // The Directory's job stalls; the hold was taken more than three hours ago.
    const source = objectStub(owner, 0);
    await runInDurableObject(source, (_o, state) => {
      state.storage.sql.exec(
        "UPDATE meta SET value = ? WHERE key = 'do_move_hold_at'",
        Date.now() - 3 * 3_600_000 - 1000
      );
    });
    await evictDurableObject(source);
    expect(await runDurableObjectAlarm(source)).toBe(true);
    expect((await create("Free")).status).toBe(200);
    // A commit after the hold lapsed is refused, and the job gives the move up.
    const rpc = source as unknown as AccountRpc;
    expect(await rpc.move(ctx, { step: "commit", to: 1 })).toEqual({
      state: "released",
    });
    const failed = await drive(owner, "failed");
    expect(failed?.error).toBe("sourceNotHeld");
    expect((await moveOf(owner)).account.generation).toBe(0);
    expect(await refusal(rpc)).toBe("answered");
  });

  test("an object of a generation no move activated refuses every call and never serves", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const owner = await newOwner("stray");
    await populate(owner);
    const placed = (await admin("GET", `/admin/accounts/${owner.accountId}`))
      .body.placement;
    // A first use, as the edge would send it, to `<id>-g5`, which no move made.
    const stray = objectStub(owner, 5) as unknown as AccountRpc;
    const first = {
      ...ctx,
      entry: { colo: "SIN", continent: "AS" },
      role: "admin" as const,
      via: "jmap" as const,
    };
    for (const call of [
      () => stray.ping(first),
      () => stray.currentState(first),
      () =>
        stray.jmap(first, {
          methodCalls: [
            [
              "Mailbox/set",
              { accountId: owner.accountId, create: { x: { name: "X" } } },
              "c",
            ],
          ],
          using: USING,
        }),
    ]) {
      let answer = "answered";
      try {
        await call();
      } catch (error) {
        answer = String(error);
      }
      expect(answer).toContain("accountMoving");
    }
    // It set up no Account of its own, and the Directory's record is the real object's.
    const held = await runInDurableObject(
      objectStub(owner, 5),
      (_o, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT (SELECT count(*) FROM mailboxes) + (SELECT count(*) FROM jobs) + (SELECT count(*) FROM meta WHERE key IN ('settings_json', 'do_placement')) AS n"
          )
          .one().n
    );
    expect(held).toBe(0);
    expect(
      (await admin("GET", `/admin/accounts/${owner.accountId}`)).body.placement
    ).toEqual(placed);
    // The Directory answers a first use only from the Account's current generation.
    const rpc = directoryStub() as unknown as DirectoryRpc;
    expect(
      await rpc.accountPlaced(ctx, owner.accountId, {
        colo: "SIN",
        continent: "AS",
        generation: 5,
        via: "jmap",
      })
    ).toBeNull();
    // The real object still serves.
    expect((await snapshot(owner))[2]?.[0]).toBe("Mailbox/get");
  });

  test("an Account never used takes the new hint for its first use", async () => {
    const owner = await newOwner("unused");
    const moved = await admin(
      "POST",
      `/admin/accounts/${owner.accountId}/move`,
      { region: "oc" }
    );
    expect(moved).toMatchObject({
      body: { account: { locationHint: "oc" }, state: "unplaced" },
      status: 200,
    });
  });
});

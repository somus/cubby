// The admin routes of Account placement (ADR 0013, docs/adr/0013-durable-object-placement.md) and
// moves (docs/ops/account-move.md); the move routes are Operator only:
//
// - `GET /admin/placement`: every Account's placement, where its object runs and where its users
//   enter Cloudflare, for `cubby doctor`;
// - `POST /admin/accounts/:id/move` with `{ region }`: starts a move, which the Directory's alarm
//   drives (`../directory/moves.ts`);
// - `GET /admin/accounts/:id/move`: the Account's generation and its move, if any.
import type { AccountView, Db, DirectoryStore } from "@cubby/directory";

import type { InternalContext } from "../contracts";
import {
  cancelMove,
  isActiveMove,
  moveRow,
  moveView,
  recordMove,
} from "../directory/moves";
import type { MoveRow } from "../directory/moves";
import { settingsRecord } from "../directory/settings";
import type { Env } from "../env";
import { accountObjectName, locationHint } from "../http/rpc";
import {
  entryColos,
  graphQl,
  observedColos,
  regionOfColo,
  regionsDrift,
} from "../metrics/placement";
import type { ColoCount, PlacementRegion } from "../metrics/placement";
import { analyticsSql, datasetName } from "../metrics/query";
import { cloudflareBudget } from "./cloudflare-budget";
import { problem } from "./http";
import { isOperator } from "./restore";
import type { AdminRequest, AdminResponse } from "./types";

type Json = Record<string, unknown>;

/** Entry colos of every Account over the last 7 days, or why there are none. */
const entries = async (
  store: DirectoryStore,
  env: Env,
  now: number
): Promise<Map<string, ColoCount[]> | "notConfigured" | "failed"> => {
  const sql = analyticsSql(env, settingsRecord(store), cloudflareBudget);
  if (!sql) {
    return "notConfigured";
  }
  try {
    return await entryColos(sql, datasetName(env), now);
  } catch {
    return "failed";
  }
};

/** Where most of an Account's JMAP requests entered, with its share of them. */
const dominant = (counts: ColoCount[] | undefined) => {
  const total = (counts ?? []).reduce((sum, row) => sum + row.requests, 0);
  const [top] = counts ?? [];
  if (!top || total === 0) {
    return null;
  }
  return {
    colo: top.colo,
    region: regionOfColo(top.colo),
    requests: total,
    share: Math.round((top.requests / total) * 100) / 100,
  };
};

/** What the report says of the observed object. */
const observedOf = (observed: ColoCount | null | "notObserved") => {
  if (observed === "notObserved" || observed === null) {
    return observed;
  }
  return { colo: observed.colo, invocations: observed.requests };
};

/** Which of the two the placed region was read from. */
const regionSource = (
  observedColo: string | null,
  created: string | null
): "observed" | "createdFrom" | null => {
  if (observedColo !== null) {
    return "observed";
  }
  return created === null ? null : "createdFrom";
};

/** The colo the analytics saw run the object, if they were read and saw it. */
const observedColoOf = (
  observed: ColoCount | null | "notObserved"
): string | null =>
  observed === null || observed === "notObserved" ? null : observed.colo;

/** Where the Account runs and where its users enter, and whether those regions are far apart. */
const regions = (
  placedColo: string | null,
  entry: ReturnType<typeof dominant>
) => {
  const placedRegion: PlacementRegion | null = regionOfColo(placedColo);
  const entryRegion = entry?.region ?? null;
  const drift =
    placedRegion !== null &&
    entryRegion !== null &&
    regionsDrift(placedRegion, entryRegion);
  return { drift, entryRegion, placedRegion };
};

/** One Account's placement report, with a warning and a suggested move when they drift apart. */
const report = (
  account: AccountView,
  entry: ReturnType<typeof dominant>,
  observed: ColoCount | null | "notObserved"
) => {
  const observedColo = observedColoOf(observed);
  const created = account.placement?.colo ?? null;
  // The observed colo is where the object runs; without it, where its first use came from.
  const { drift, entryRegion, placedRegion } = regions(
    observedColo ?? created,
    entry
  );
  return {
    createdFrom: account.placement,
    drift,
    entry,
    generation: account.generation,
    id: account.id,
    kind: account.kind,
    locationHint: account.locationHint,
    name: account.name,
    observed: observedOf(observed),
    placedRegion,
    placedRegionFrom: regionSource(observedColo, created),
    ...(drift
      ? {
          suggestion: `cubby account move ${account.id} --region ${entryRegion}`,
        }
      : {}),
  };
};

/** `GET /admin/placement`. */
const placementReport = async (
  store: DirectoryStore,
  env: Env,
  now: number
): Promise<AdminResponse> => {
  const accounts = store.listAccounts().filter((row) => !row.disabled);
  const settings = settingsRecord(store);
  const accountTag = settings["cloudflare.accountId"];
  const scriptName = settings["cloudflare.workerName"];
  const query = graphQl(env.CLOUDFLARE_API_TOKEN, accountTag, cloudflareBudget);
  let observed: Map<string, ColoCount> | "notConfigured" | "failed" =
    "notConfigured";
  if (query && typeof scriptName === "string") {
    try {
      observed = await observedColos(
        query,
        String(accountTag),
        scriptName,
        accounts
          .filter((row) => row.placement !== null)
          .map((row) => accountObjectName(row.id, row.generation)),
        now
      );
    } catch {
      observed = "failed";
    }
  }
  const entered = await entries(store, env, now);
  return {
    body: {
      accounts: accounts.map((row) =>
        report(
          row,
          typeof entered === "string" ? null : dominant(entered.get(row.id)),
          typeof observed === "string"
            ? "notObserved"
            : (observed.get(accountObjectName(row.id, row.generation)) ?? null)
        )
      ),
      entryColos: typeof entered === "string" ? entered : "read",
      observed: typeof observed === "string" ? observed : "read",
      windowDays: 7,
    },
    status: 200,
  };
};

/** The region `auto` stands for: where most of the Account's requests entered. */
const autoRegion = async (
  store: DirectoryStore,
  env: Env,
  accountId: string,
  now: number
): Promise<PlacementRegion | AdminResponse> => {
  const entered = await entries(store, env, now);
  if (typeof entered === "string") {
    return problem(
      409,
      "noEntryData",
      `Entry colos are unavailable (${entered}); pass a region`
    );
  }
  const region = dominant(entered.get(accountId))?.region;
  return (
    region ??
    problem(
      409,
      "noEntryData",
      "No JMAP request of this Account entered at a known colo in 7 days; pass a region"
    )
  );
};

const accountState = (account: AccountView) => ({
  generation: account.generation,
  id: account.id,
  locationHint: account.locationHint,
  placement: account.placement,
});

/** `GET /admin/accounts/:id/move`. */
const moveStatus = (
  store: DirectoryStore,
  db: Db,
  accountId: string
): AdminResponse => {
  const account = store.getAccount(accountId);
  if (account.isErr()) {
    return problem(404, "notFound", `Unknown Account ${accountId}`);
  }
  const row = moveRow(db, accountId);
  return {
    body: {
      account: accountState(account.value),
      move: row === null ? null : moveView(row),
    },
    status: 200,
  };
};

/** The region a move asks for: a location hint, or `auto`; else the problem to answer. */
const requestedRegion = (
  store: DirectoryStore,
  env: Env,
  accountId: string,
  value: unknown,
  now: number
): Promise<string | AdminResponse> => {
  if (value === "auto") {
    return autoRegion(store, env, accountId, now);
  }
  return Promise.resolve(
    locationHint(value) ??
      problem(400, "invalidArguments", "region must be a location hint or auto")
  );
};

/** The answer to a move asked for while another, or its grace, is under way; null when none is. */
const pendingMove = (
  row: MoveRow | null,
  account: AccountView,
  region: string,
  now: number
): AdminResponse | null => {
  if (row === null || !(isActiveMove(row) || row.phase === "grace")) {
    return null;
  }
  const active = isActiveMove(row);
  if (row.region === region) {
    return {
      body: { account: accountState(account), move: moveView(row) },
      status: active ? 202 : 200,
    };
  }
  return active
    ? problem(409, "moveInProgress", `The Account is moving to ${row.region}`)
    : problem(
        409,
        "moveInGrace",
        `The Account moved to ${row.region}; its former object is wiped at ${new Date(row.wipeAt ?? now).toISOString()}, after which it can move again`
      );
};

/** An Account never used has nothing to copy: its object is created with the hint at first use. */
const hintUnused = (
  store: DirectoryStore,
  accountId: string,
  region: string
): AdminResponse => {
  const updated = store.setUnplacedHint(accountId, region);
  return updated.isErr()
    ? problem(409, "accountPlaced", "The Account was placed meanwhile")
    : {
        body: {
          account: accountState(updated.value),
          move: null,
          state: "unplaced",
        },
        status: 200,
      };
};

/** A deleted Account, or one being erased, is not moved. */
const deleted = (account: AccountView): boolean =>
  account.disabled || account.erasing;

/** Who asked for a move, for its audit row. */
const moveAudit = (ctx: InternalContext, request: AdminRequest) => ({
  action: "move",
  actorUserId: ctx.userId,
  ...(request.clientIp === undefined ? {} : { clientIp: request.clientIp }),
  requestId: ctx.requestId,
  resourceId: request.id as string,
  resourceType: "accounts",
});

/**
 * A move with nothing to copy: an Account never used takes the hint for its first use, and one
 * whose recorded hint is the region already is left alone. Null when a copy is needed.
 */
const noCopyNeeded = (
  store: DirectoryStore,
  account: AccountView,
  region: string,
  audit: (after: Json) => void
): AdminResponse | null => {
  if (account.placement === null) {
    const hinted = hintUnused(store, account.id, region);
    if (hinted.status === 200) {
      audit({ locationHint: region, unplaced: true });
    }
    return hinted;
  }
  return account.locationHint === region
    ? {
        body: { account: accountState(account), move: null, state: "inRegion" },
        status: 200,
      }
    : null;
};

/** Records the move, audited, unless erasure began while the region was looked up. */
const recordNewMove = (
  store: DirectoryStore,
  db: Db,
  ctx: InternalContext,
  account: AccountView,
  region: string,
  now: number,
  audit: (after: Json) => void
): AdminResponse => {
  const recorded = db.transaction(() => {
    const current = store.getAccount(account.id);
    if (current.isErr() || deleted(current.value)) {
      return null;
    }
    const created = recordMove(db, {
      accountId: account.id,
      generation: account.generation,
      now,
      region,
      requestedBy: ctx.userId,
    });
    audit({ from: created.fromGeneration, region, to: created.toGeneration });
    return created;
  });
  return recorded === null
    ? problem(409, "accountDisabled", "A deleted Account is not moved")
    : {
        body: { account: accountState(account), move: moveView(recorded) },
        status: 202,
      };
};

/** `POST /admin/accounts/:id/move`. */
const startMove = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): Promise<AdminResponse> => {
  const accountId = request.id as string;
  const found = store.getAccount(accountId);
  if (found.isErr()) {
    return problem(404, "notFound", `Unknown Account ${accountId}`);
  }
  const account = found.value;
  if (deleted(account)) {
    return problem(409, "accountDisabled", "A deleted Account is not moved");
  }
  const now = Date.now();
  const region = await requestedRegion(
    store,
    env,
    accountId,
    ((request.body ?? {}) as Json).region,
    now
  );
  if (typeof region !== "string") {
    return region;
  }
  const pending = pendingMove(moveRow(db, accountId), account, region, now);
  if (pending) {
    return pending;
  }
  const audit = (after: Json) =>
    store.appendAudit({ ...moveAudit(ctx, request), after: after as never });
  return (
    noCopyNeeded(store, account, region, audit) ??
    recordNewMove(store, db, ctx, account, region, now, audit)
  );
};

/** `DELETE /admin/accounts/:id/move`: gives up a move that has not committed. */
const stopMove = (
  store: DirectoryStore,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): AdminResponse => {
  const accountId = request.id as string;
  const stopped = cancelMove(db, accountId, Date.now());
  if (stopped === null) {
    const phase = moveRow(db, accountId)?.phase;
    return phase === "committing" || phase === "grace"
      ? problem(
          409,
          "moveCommitted",
          "The move has reached its commit and will finish; it cannot be canceled"
        )
      : problem(
          409,
          "noMoveToCancel",
          "The Account has no move before its commit to cancel"
        );
  }
  store.appendAudit({ ...moveAudit(ctx, request), action: "move/cancel" });
  return { body: { move: moveView(stopped) }, status: 202 };
};

/** The placement routes; null for any other request. */
export const placementRoute = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): Promise<AdminResponse> | AdminResponse | null => {
  if (
    request.resource === "placement" &&
    !request.id &&
    request.method === "GET"
  ) {
    return placementReport(store, env, Date.now());
  }
  if (
    request.resource !== "accounts" ||
    request.action !== "move" ||
    !request.id
  ) {
    return null;
  }
  // Operator only, as its POST and DELETE are and as a restore's state is: it names placement.
  if (!isOperator(store, ctx)) {
    return problem(403, "forbidden", "This operation requires an Operator");
  }
  if (request.method === "GET") {
    return moveStatus(store, db, request.id);
  }
  if (request.method === "POST") {
    return startMove(store, env, ctx, request, db);
  }
  if (request.method === "DELETE") {
    return stopMove(store, ctx, request, db);
  }
  return problem(405, "invalidMethod", "Use GET, POST or DELETE for move");
};

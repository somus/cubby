/* oxlint-disable no-await-in-loop -- jobs persist ordered progress and bound external calls per alarm */
import type { Db, DirectoryStore, DomainView } from "@cubby/directory";

import { erasureRoutingEffects } from "../admin/domains";
import { startedAt, uploadLost } from "../backup/cby1";
import type { InternalContext, PushHubRpc } from "../contracts";
import type { Env } from "../env";
import { account, objectOf } from "../http/rpc";
import { PLACEMENT_DEADLINE_MS } from "../http/rpc-call";
import { noMetrics } from "../metrics/points";
import type { MetricOutcomes, Metrics } from "../metrics/points";
import { analyticsConditions, MetricsQueryError } from "../metrics/query";
import type { MetricsSql } from "../metrics/query";
import { boundedBucket } from "../r2-deadline";
import { raceTimer } from "../timeout";
import { postAlertWebhook } from "./alert-webhook";
import { directoryBackupSlice, startDirectoryBackup } from "./backup";
import type { DirectoryBackupState } from "./backup";
import { checkMailHost, mailHostConditions } from "./mail-host-probe";
import type { ProbeConnect } from "./mail-host-probe";
import {
  advanceMoves,
  eraseMovedObjects,
  isActiveMove,
  stalledRecoveries,
  moveRow,
} from "./moves";
import { effectsFailing, enqueueEffects, readinessEffects } from "./outbox";
import { secretSetting, settingsRecord } from "./settings";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TICK = 300_000;
const BATCH = 8;
/** Interval of routing-readiness polls while a Domain waits. */
const ROUTING_POLL = 30_000;
/**
 * Retry interval for due erasures after one failed: soon enough that the others are not held a
 * whole tick, not so soon that an Account that keeps failing spins the Directory every second.
 */
const ERASE_RETRY = 30_000;
/**
 * How long after an Account's erasure its R2 prefix is listed and cleared once more: an inbound
 * message resolved just before the delete writes its object after the first sweep.
 */
export const ERASE_RECHECK = 300_000;
/** Erased Account ids, each with the time its prefix is to be cleared once more. */
const RECHECK_KEY = "jobs.eraseRecheck";

/** A mail alert, delivered through the `SEND` binding by the production wiring. */
export interface AlertMail {
  from: string;
  to: string;
  subject: string;
  text: string;
}

/**
 * External effects of the Directory jobs, injected so the jobs stay testable. The Directory DO wires
 * the production implementations; any member left out does nothing.
 */
export interface DirectoryJobServices {
  /** Reads Cloudflare for one Domain; null when it is not provisioned or Cloudflare is not configured. */
  reconcile: (domain: DomainView) => Promise<{ error: string | null } | null>;
  /** Active alert conditions derived from Analytics Engine (see `analyticsAlerts`). */
  alerts: () => Promise<string[]>;
  /** Continues a Domain waiting for routing readiness; true while it is still waiting. */
  resumeRouting?: (domain: DomainView) => Promise<boolean>;
  sendMail?: (mail: AlertMail) => Promise<void>;
  /** Counts reconcile and backup results and job latencies. */
  metrics?: Metrics;
  /**
   * The mail host probe's `connect`; tests pass a fake. Left out, it is `cloudflare:sockets`, loaded
   * only when there is a port to probe, as only workerd has it.
   */
  connect?: ProbeConnect;
}
const idleJobServices: DirectoryJobServices = {
  alerts: () => Promise.resolve([]),
  reconcile: () => Promise.resolve(null),
};
interface Target {
  kind: "account" | "hub";
  id: string;
}
const TARGET_TABLES = { account: "accounts", hub: "users" } as const;
/**
 * The post-deploy sweep's pass, the same size however many Accounts and Users there are: it walks
 * Account ids and then User ids in order from a cursor, and keeps each failed target with retries
 * left under its own `SWEEP_RETRY` key.
 */
interface Sweep {
  version: string;
  start: number;
  /** Accounts and Users when the pass began, which paces it over the hour. */
  total: number;
  done: number;
  /** The last target swept, `{ kind, id: "" }` before a kind's first; null once the pass is over. */
  cursor: Target | null;
  /** Whether a target failed its third attempt, which raises the alert until the next pass. */
  exhausted: boolean;
  retryAt: number;
}
const SWEEP_KEY = "jobs.sweepPass";
const SWEEP_RETRY = "jobs.sweepRetry:";

/**
 * Lists and deletes one page of `acct/<id>/` in each bucket, the buckets at once, up to `budget`
 * pages in all; true when the prefix is empty in every bucket. It returns only once every bucket
 * has answered, and throws the first failure then. Each call is bounded (`boundedBucket`): one past
 * its deadline throws, so the prefix is listed again from its start on the next run, and a delete
 * that R2 applies late removes only objects the erasure deletes anyway (ADR 0039).
 */
const clearPrefix = async (
  env: Env,
  id: string,
  budget: { pages: number }
): Promise<boolean> => {
  const cleared = await Promise.allSettled(
    (env.MAIL_REPLICA ? [env.MAIL, env.MAIL_REPLICA] : [env.MAIL]).map(
      async (raw) => {
        const bucket = boundedBucket(raw);
        let truncated = true;
        while (truncated && budget.pages < BATCH) {
          budget.pages += 1;
          const page = await bucket.list({
            limit: 1000,
            prefix: `acct/${id}/`,
          });
          if (page.objects.length > 0) {
            await bucket.delete(page.objects.map((object) => object.key));
          }
          ({ truncated } = page);
        }
        return !truncated;
      }
    )
  );
  for (const result of cleared) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
  return cleared.every(
    (result) => result.status === "fulfilled" && result.value
  );
};

/**
 * Erases one Account whose erasure has begun: its R2 prefix in every bucket, then its object, then
 * its row. A prefix longer than the budget is left for the next run.
 */
const eraseAccount = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  storage: DurableObjectStorage,
  db: Db | undefined,
  id: string,
  budget: { pages: number }
): Promise<void> => {
  // The primary and the replica: an erased Account leaves no copy in either bucket.
  if (!(await clearPrefix(env, id, budget))) {
    return;
  }
  // A former object still in its grace after a move goes too.
  if (db) {
    await eraseMovedObjects(db, env, ctx, id);
  }
  // The Directory's erasing flag is authoritative: the Account skips its cached hold and keeps no
  // personal settings. An Account never used has no object to empty, and none is created.
  const row = store.getAccount(id);
  if (row.isOk() && row.value.placement !== null) {
    await account(env, id, objectOf(row.value)).deleteAll(ctx);
  }
  // The Addresses go with the Account; a rules Domain's rule sync is queued in the same write.
  const erase = () => {
    const effects = erasureRoutingEffects(store, id);
    store.eraseAccount(id).unwrap();
    if (db) {
      enqueueEffects(db, effects, Date.now());
    }
  };
  if (db) {
    db.transaction(erase);
  } else {
    erase();
  }
  const recheck =
    (await storage.get<Record<string, number>>(RECHECK_KEY)) ?? {};
  recheck[id] = Date.now() + ERASE_RECHECK;
  await storage.put(RECHECK_KEY, recheck);
};

/** Bound R2 pages and rotate past failed or large Accounts between invocations. */
export const eraseDueAccounts = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  storage: DurableObjectStorage,
  db?: Db
): Promise<void> => {
  const budget = { pages: 0 };
  const faults: unknown[] = [];
  const ids = store.dueErasures().toSorted();
  const cursor = (await storage.get<string>("jobs.eraseCursor")) ?? "";
  const start = ids.findIndex((id) => id > cursor);
  const ordered =
    start === -1 ? ids : [...ids.slice(start), ...ids.slice(0, start)];
  for (const id of ordered) {
    if (budget.pages >= BATCH) {
      break;
    }
    // An Account being moved is erased once the move has committed or been given up.
    if (db && isActiveMove(moveRow(db, id))) {
      continue;
    }
    if (store.beginErasure(id).isErr()) {
      continue;
    }
    await storage.put("jobs.eraseCursor", id);
    try {
      await eraseAccount(store, env, ctx, storage, db, id, budget);
    } catch (error) {
      console.error(
        JSON.stringify({
          accountId: id,
          error: String(error),
          outcome: "accountErasureFailed",
        })
      );
      faults.push(error);
    }
  }
  if (faults.length > 0) {
    throw new AggregateError(faults, "Account erasure failed");
  }
};

/**
 * Clears the R2 prefix of each erased Account once more when its recheck is due, within `BATCH`
 * pages a run; an id stays until a pass finds its prefix empty in every bucket, so a fault or a
 * long prefix is retried, and a repeat finds nothing to delete. Returns when the next recheck is
 * due, or null when none is left.
 */
export const recheckErasedAccounts = async (
  storage: DurableObjectStorage,
  env: Env,
  now: number
): Promise<number | null> => {
  const recheck = await storage.get<Record<string, number>>(RECHECK_KEY);
  if (recheck === undefined) {
    return null;
  }
  const budget = { pages: 0 };
  const left: [string, number][] = [];
  let fault: { error: unknown } | null = null;
  for (const [id, dueAt] of Object.entries(recheck)) {
    let done = false;
    try {
      done =
        dueAt <= now &&
        budget.pages < BATCH &&
        (await clearPrefix(env, id, budget));
    } catch (error) {
      // One id's failure keeps it for the next pass and does not hold the others.
      fault ??= { error };
    }
    if (!done) {
      left.push([id, dueAt]);
    }
  }
  await (left.length === 0
    ? storage.delete(RECHECK_KEY)
    : storage.put(RECHECK_KEY, Object.fromEntries(left)));
  if (fault) {
    throw fault.error;
  }
  return left.length === 0
    ? null
    : Math.max(now, Math.min(...left.map(([, dueAt]) => dueAt)));
};

/** Records a reconcile and, in the same transaction, the settings pushes a readiness change needs. */
const recordCheck = (
  store: DirectoryStore,
  db: Db | undefined,
  domain: DomainView,
  drift: string | null
): void => {
  const write = () => {
    const after = store.recordDomainCheck(domain.id, drift).unwrap();
    if (db) {
      enqueueEffects(db, readinessEffects(store, domain, after), Date.now());
    }
  };
  if (db) {
    db.transaction(write);
  } else {
    write();
  }
};

/** Continues Domains waiting for routing readiness; true when one still waits. */
const resumeRouting = async (
  store: DirectoryStore,
  services: DirectoryJobServices
): Promise<boolean> => {
  if (!services.resumeRouting) {
    return false;
  }
  let waiting = false;
  for (const domain of store.listRoutingDomains()) {
    try {
      waiting = (await services.resumeRouting(domain)) || waiting;
    } catch {
      // The failure is recorded in the Domain row; the next tick polls again while the wait lasts.
      waiting = true;
    }
  }
  return waiting;
};

/** A backup started longer ago than this is abandoned: its upload may be gone, and its day is long past. */
const BACKUP_STALE = 3 * DAY;

/** The start of the UTC day after `now`'s. */
export const nextUtcDay = (now: number): number =>
  Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`) + DAY;

/**
 * Nightly from the first tick of each UTC day, one bounded slice per run with the
 * position saved in `jobs.backupState`. Returns true while a backup is in progress, so the next
 * slice runs soon. A slice whose upload R2 no longer has restarts the backup from the beginning; any
 * other failure keeps the position for the next tick and raises `directoryBackupFailed`.
 */
const backup = async (
  storage: DurableObjectStorage,
  env: Env,
  now: number,
  db: Db | undefined,
  metrics: Metrics
): Promise<boolean> => {
  if (!db) {
    return false;
  }
  const counted = (outcome: MetricOutcomes["backups"]): void =>
    metrics.count({ metric: "backups", outcome, reason: "directory" });
  // Bounded: a call past its deadline fails the slice, which keeps its saved position.
  const bucket = boundedBucket(env.MAIL);
  let state = await storage.get<DirectoryBackupState>("jobs.backupState");
  if (state && now - startedAt(state) > BACKUP_STALE) {
    counted("abandoned");
    await bucket
      .resumeMultipartUpload(state.key, state.uploadId)
      .abort()
      .catch(() => {
        // An expired upload is already gone.
      });
    await storage.delete("jobs.backupState");
    state = undefined;
  }
  if (!state) {
    if (now < ((await storage.get<number>("jobs.backupAt")) ?? 0)) {
      return false;
    }
    // Until the start succeeds, a later run today tries again.
    await storage.put("jobs.backupAt", now + TICK);
  }
  try {
    if (!state) {
      state = await startDirectoryBackup(db, bucket, env.BACKUP_KEY, now);
      await storage.put("jobs.backupState", state);
      await storage.put("jobs.backupAt", nextUtcDay(now));
    }
    const slice = await directoryBackupSlice(
      db,
      bucket,
      env.BACKUP_KEY,
      state,
      await storage.get<string>("jobs.backupDigest")
    );
    if (slice.next) {
      await storage.put("jobs.backupState", slice.next);
      return true;
    }
    await storage.delete("jobs.backupState");
    if (slice.written) {
      await storage.put("jobs.backupDigest", slice.digest);
      counted("written");
    } else {
      counted("skipped");
    }
    await storage.put("jobs.backupFailed", false);
    return false;
  } catch (error) {
    if (state && uploadLost(error)) {
      // The multipart upload is gone, so the saved parts are too: start again from the beginning.
      console.warn(JSON.stringify({ outcome: "directoryBackupRestarted" }));
      counted("restarted");
      await storage.delete("jobs.backupState");
      await storage.put("jobs.backupAt", now);
      return true;
    }
    counted("failed");
    await storage.put("jobs.backupFailed", true);
    return false;
  }
};

/** A reconcile that found drift counts as `degraded`. */
const reconciled = (error: string | null): MetricOutcomes["domainReconcile"] =>
  error === null ? "clean" : "degraded";

const reconcileDomains = async (
  store: DirectoryStore,
  storage: DurableObjectStorage,
  now: number,
  services: DirectoryJobServices,
  db: Db | undefined,
  metrics: Metrics
): Promise<boolean> => {
  const due = (await storage.get<number>("jobs.reconcileAt")) ?? 0;
  if (now < due) {
    return false;
  }
  const domains = store.listDomains();
  const cursor = (await storage.get<number>("jobs.reconcileCursor")) ?? 0;
  const batch = domains.slice(cursor, cursor + BATCH);
  let failed = false;
  for (const domain of batch) {
    const counted = (outcome: MetricOutcomes["domainReconcile"]): void =>
      metrics.count({
        domain: domain.name,
        metric: "domainReconcile",
        outcome,
      });
    try {
      const observation = await services.reconcile(domain);
      if (observation) {
        recordCheck(store, db, domain, observation.error);
        counted(reconciled(observation.error));
      }
    } catch {
      failed = true;
      recordCheck(store, db, domain, "Domain reconcile failed");
      counted("failed");
    }
  }
  const pending = cursor + batch.length < domains.length;
  await storage.put(
    "jobs.reconcileCursor",
    pending ? cursor + batch.length : 0
  );
  if (!pending) {
    await storage.put("jobs.reconcileAt", now + DAY);
  }
  if (failed) {
    await storage.put("jobs.failed", true);
  }
  return pending;
};

const LATE = Symbol("late");

/**
 * Waits for a ping at most `PLACEMENT_DEADLINE_MS`; one past it fails its target, which the pass
 * retries, so one object that answers nothing does not hold up the rest of the pass.
 */
const pingWithin = async (ping: Promise<unknown>): Promise<void> => {
  if ((await raceTimer(ping, PLACEMENT_DEADLINE_MS, LATE)) === LATE) {
    throw new Error(`ping gave no answer within ${PLACEMENT_DEADLINE_MS} ms`);
  }
};

const pingTarget = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  target: Target
): Promise<void> => {
  if (target.kind === "account") {
    // Only an object that exists has a migration to run; the sweep never creates one.
    const row = store.getAccount(target.id);
    if (row.isOk() && row.value.placement !== null) {
      await pingWithin(account(env, target.id, objectOf(row.value)).ping(ctx));
    }
    return;
  }
  if (store.getUser(target.id).isOk()) {
    await pingWithin(
      (
        env.PUSH_HUB.get(
          env.PUSH_HUB.idFromName(target.id)
        ) as unknown as PushHubRpc
      ).ping(ctx)
    );
  }
};

/** A new pass for `version`, without the retries the last one left. */
const startPass = async (
  store: DirectoryStore,
  storage: DurableObjectStorage,
  version: string,
  now: number
): Promise<Sweep> => {
  // Durable Object storage deletes at most 128 keys a call.
  let stale = await storage.list({ limit: 128, prefix: SWEEP_RETRY });
  while (stale.size > 0) {
    await storage.delete([...stale.keys()]);
    stale = await storage.list({ limit: 128, prefix: SWEEP_RETRY });
  }
  return {
    cursor: { id: "", kind: "account" },
    done: 0,
    exhausted: false,
    retryAt: now + TICK,
    start: now,
    total: store.rowCount("accounts") + store.rowCount("users"),
    version,
  };
};

/**
 * Pings up to `budget` targets after the cursor, Accounts and then Users, keeping each failure for
 * a retry; returns how many it swept. The cursor becomes null when the pass is over.
 */
const sweepFresh = async (
  store: DirectoryStore,
  storage: DurableObjectStorage,
  env: Env,
  ctx: InternalContext,
  sweep: Sweep,
  budget: number
): Promise<number> => {
  let swept = 0;
  while (sweep.cursor !== null) {
    const { id: after, kind } = sweep.cursor;
    const left = budget - swept;
    // One more id than the budget shows whether the kind ends within it.
    const ids = store.idsAfter(TARGET_TABLES[kind], after, left + 1);
    for (const id of ids.slice(0, left)) {
      const target = { id, kind };
      const key = `${SWEEP_RETRY}${kind}:${id}`;
      const failed = await pingTarget(store, env, ctx, target)
        .then(() => false)
        .catch(() => true);
      // A success also drops a retry entry a run cut short before saving its cursor left behind.
      await (failed
        ? storage.put(key, { attempts: 1, target })
        : storage.delete(key));
      sweep.cursor = target;
      swept += 1;
    }
    if (ids.length > left) {
      return swept;
    }
    // Users follow the Accounts, then the pass is over.
    sweep.cursor = kind === "account" ? { id: "", kind: "hub" } : null;
  }
  return swept;
};

/** Retries up to `budget` failed targets, three attempts in all; a target given up is recorded. */
const retryFailed = async (
  store: DirectoryStore,
  storage: DurableObjectStorage,
  env: Env,
  ctx: InternalContext,
  sweep: Sweep,
  budget: number
): Promise<void> => {
  const retry = await storage.list<{ attempts: number; target: Target }>({
    limit: budget,
    prefix: SWEEP_RETRY,
  });
  for (const [key, entry] of retry) {
    try {
      await pingTarget(store, env, ctx, entry.target);
      await storage.delete(key);
    } catch {
      const attempts = entry.attempts + 1;
      if (attempts < 3) {
        await storage.put(key, { ...entry, attempts });
      } else {
        await storage.delete(key);
        sweep.exhausted = true;
      }
    }
  }
};

const sweepObjects = async (
  store: DirectoryStore,
  storage: DurableObjectStorage,
  env: Env,
  ctx: InternalContext,
  now: number
): Promise<boolean> => {
  const version = String(store.getSetting("deployment.version") ?? "initial");
  const saved = await storage.get<Sweep>(SWEEP_KEY);
  const sweep =
    saved?.version === version
      ? saved
      : await startPass(store, storage, version, now);
  const elapsed = (now - sweep.start + TICK) / HOUR;
  // From the hour on, every target left is due, including those added since the pass began.
  const due =
    elapsed >= 1 ? Number.POSITIVE_INFINITY : Math.ceil(sweep.total * elapsed);
  const swept = await sweepFresh(
    store,
    storage,
    env,
    ctx,
    sweep,
    Math.max(0, Math.min(BATCH, due - sweep.done))
  );
  sweep.done += swept;
  // Failed targets never block fresh targets: they are retried once the pass is over.
  if (sweep.cursor === null && now >= sweep.retryAt && swept < BATCH) {
    await retryFailed(store, storage, env, ctx, sweep, BATCH - swept);
    sweep.retryAt = now + TICK;
  }
  await storage.put(SWEEP_KEY, sweep);
  const failed = await storage.list({ limit: 1, prefix: SWEEP_RETRY });
  await storage.put("jobs.sweepFailed", sweep.exhausted || failed.size > 0);
  return sweep.cursor !== null && sweep.done < due;
};

/** Alert conditions available from the Directory's own state. */
export const localConditions = async (
  store: DirectoryStore,
  storage: DurableObjectStorage,
  db: Db | undefined
): Promise<string[]> => [
  ...((await storage.get<boolean>("jobs.failed"))
    ? ["directoryMaintenanceFailed"]
    : []),
  ...((await storage.get<boolean>("jobs.sweepFailed"))
    ? ["postDeploySweepFailed"]
    : []),
  ...((await storage.get<boolean>("jobs.backupFailed"))
    ? ["directoryBackupFailed"]
    : []),
  ...(db && effectsFailing(db) ? ["adminSideEffectsFailing"] : []),
  ...(db ? stalledRecoveries(db).map((id) => `pitrRecoveryStalled:${id}`) : []),
  ...(await mailHostConditions(storage)),
  ...store.listDegradedDomainNames().map((name) => `domain:${name}`),
  ...store.listSuspendedAccountIds().map((id) => `suspended:${id}`),
];

/**
 * The active Analytics Engine conditions. None when the SQL API is not configured (local dev); a
 * failed query (a refusal, a network fault or the 10 s timeout) raises `metricsUnavailable`
 * instead, so a broken token cannot silence the alerts.
 */
export const analyticsAlerts = async (
  sql: MetricsSql | null,
  dataset: string,
  now: number,
  requestId: string,
  expectEvents: boolean
): Promise<string[]> => {
  if (!sql) {
    return [];
  }
  try {
    const conditions = await analyticsConditions(
      sql,
      dataset,
      now,
      expectEvents
    );
    return conditions
      .filter((entry) => entry.active)
      .map((entry) => entry.condition);
  } catch (error) {
    console.error(
      JSON.stringify({
        outcome: "metricsQueryFailed",
        requestId,
        status: error instanceof MetricsQueryError ? error.status : null,
      })
    );
    return ["metricsUnavailable"];
  }
};

/**
 * Conditions raised only when two evaluations in a row find them. The retry queue's depth is
 * derived from data points that Analytics Engine may still be ingesting, one failed SQL API call is
 * usually a blip, and a sampled p95 can jump once, so one evaluation alone could alert on nothing.
 */
const CONFIRMED_CONDITIONS: ReadonlySet<string> = new Set([
  "deliveryRetryBacklog",
  "metricsUnavailable",
  "performanceRegression",
]);

/** Of the conditions found now, those to raise: a confirmed one only if the last evaluation found it. */
export const confirmedAlerts = async (
  storage: DurableObjectStorage,
  found: string[]
): Promise<string[]> => {
  const previous = (await storage.get<string[]>("jobs.alertsFound")) ?? [];
  return found.filter(
    (condition) =>
      !CONFIRMED_CONDITIONS.has(condition) || previous.includes(condition)
  );
};

const alertText = (conditions: string[], requestId: string): string =>
  [
    "Cubby raised these alert conditions:",
    "",
    ...conditions.map((condition) => `- ${condition}`),
    "",
    `Request id: ${requestId}`,
    "Run `cubby doctor` for details.",
  ].join("\n");

/**
 * Every 5 minutes. Each condition is sent at most once per hour per channel: the webhook (JSON) and
 * mail to every Operator's External identity from the `alerts.from` setting.
 */
const evaluateAlerts = async (
  store: DirectoryStore,
  storage: DurableObjectStorage,
  env: Env,
  ctx: InternalContext,
  now: number,
  services: DirectoryJobServices,
  db: Db | undefined
): Promise<void> => {
  const alertAt = (await storage.get<number>("jobs.alertAt")) ?? 0;
  if (now < alertAt) {
    return;
  }
  // Behind Spectrum `mail.host` resolves to Cloudflare's addresses, which a Worker's socket may not
  // dial (Workers TCP sockets docs, 2026-11-19): no settings, so nothing is probed and the state clears.
  await checkMailHost(
    storage,
    env.SPECTRUM_EDGE_TLS === "1" ? {} : settingsRecord(store),
    async () => {
      if (services.connect) {
        return services.connect;
      }
      const sockets = await import("cloudflare:sockets");
      return sockets.connect;
    },
    ctx.requestId
  );
  const found = [
    ...(await services.alerts()),
    ...(await localConditions(store, storage, db)),
  ];
  const conditions = await confirmedAlerts(storage, found);
  await storage.put(
    "jobs.alertsFound",
    found.filter((condition) => CONFIRMED_CONDITIONS.has(condition))
  );
  const sent =
    (await storage.get<Record<string, number>>("jobs.alertsSent")) ?? {};
  const channels: [string, (fresh: string[]) => Promise<void>][] = [];
  const webhook =
    env.ALERT_WEBHOOK_URL ?? secretSetting(store, "alertWebhookUrl");
  if (webhook) {
    channels.push([
      "webhook",
      (fresh) =>
        postAlertWebhook(webhook, {
          conditions: fresh,
          requestId: ctx.requestId,
        }),
    ]);
  }
  const from = store.getSetting("alerts.from");
  const { sendMail } = services;
  const operators = store.listOperatorIdentities();
  if (sendMail && typeof from === "string" && operators.length > 0) {
    channels.push([
      "mail",
      async (fresh) => {
        for (const to of new Set(operators)) {
          await sendMail({
            from,
            subject: `cubby alert: ${fresh.join(", ")}`.slice(0, 200),
            text: alertText(fresh, ctx.requestId),
            to,
          });
        }
      },
    ]);
  }
  let failure: unknown;
  for (const [channel, deliver] of channels) {
    const fresh = conditions.filter(
      (condition) => now - (sent[`${channel}:${condition}`] ?? 0) >= HOUR
    );
    if (fresh.length === 0) {
      continue;
    }
    try {
      await deliver(fresh);
      for (const condition of fresh) {
        sent[`${channel}:${condition}`] = now;
      }
    } catch (error) {
      failure = error;
    }
  }
  await storage.put(
    "jobs.alertsSent",
    Object.fromEntries(Object.entries(sent).filter(([, at]) => now - at < DAY))
  );
  await storage.put("jobs.alertAt", now + TICK);
  if (failure !== undefined) {
    throw failure;
  }
};

/** When the job runs next: soon while work is pending, and no later than any time in `due`. */
const nextWake = (
  now: number,
  pending: boolean,
  routingWaits: boolean,
  due: (number | null)[]
): number => {
  let next = now + TICK;
  if (pending) {
    next = now + 1000;
  } else if (routingWaits) {
    next = now + ROUTING_POLL;
  }
  for (const at of due) {
    if (at !== null) {
      next = Math.min(next, Math.max(at, now + 1000));
    }
  }
  return next;
};

/**
 * Advances the Account moves (`./moves.ts`); when the job should run again for them, or null. A
 * fault of the moves' own table marks the run failed; a failed step is retried by the move itself.
 */
const runMoves = async (
  store: DirectoryStore,
  storage: DurableObjectStorage,
  env: Env,
  ctx: InternalContext,
  now: number,
  db: Db | undefined
): Promise<number | null> => {
  if (!db) {
    return null;
  }
  try {
    return await advanceMoves(db, store, env, ctx, now);
  } catch {
    await storage.put("jobs.failed", true);
    return now + TICK;
  }
};

export const runDirectoryJobs = async (
  store: DirectoryStore,
  storage: DurableObjectStorage,
  env: Env,
  ctx: InternalContext,
  now: number,
  services: DirectoryJobServices = idleJobServices,
  db?: Db
): Promise<void> => {
  const pruneAt = (await storage.get<number>("jobs.pruneAt")) ?? 0;
  if (now >= pruneAt) {
    store.pruneExpired();
    await storage.put("jobs.pruneAt", now + HOUR);
  }
  const started = Date.now();
  await storage.put("jobs.failed", false);
  const metrics = services.metrics ?? noMetrics;
  const domainsPending = await reconcileDomains(
    store,
    storage,
    now,
    services,
    db,
    metrics
  );
  const routingWaits = await resumeRouting(store, services);
  let fault: unknown;
  let eraseFailed = false;
  try {
    await eraseDueAccounts(store, env, ctx, storage, db);
  } catch (error) {
    fault = error;
    eraseFailed = true;
    await storage.put("jobs.failed", true);
  }
  let recheckAt: number | null = null;
  try {
    recheckAt = await recheckErasedAccounts(storage, env, now);
  } catch (error) {
    fault ??= error;
    await storage.put("jobs.failed", true);
  }
  const erasing = store.hasDueErasure();
  const sweepPending = await sweepObjects(store, storage, env, ctx, now);
  const moveAt = await runMoves(store, storage, env, ctx, now, db);
  const backupPending = await backup(storage, env, now, db, metrics);
  const pending =
    domainsPending ||
    sweepPending ||
    backupPending ||
    (!eraseFailed && erasing);
  const next = nextWake(now, pending, routingWaits, [
    recheckAt,
    eraseFailed && erasing ? now + ERASE_RETRY : null,
    moveAt,
  ]);
  await storage.put("jobs.nextWakeAt", next);
  let alerted = false;
  try {
    await evaluateAlerts(store, storage, env, ctx, now, services, db);
    alerted = true;
  } finally {
    // Counted even when an alert channel failed, as a failed run.
    metrics.count({
      metric: "jobs",
      outcome: fault === undefined && alerted ? "done" : "failed",
      reason: "directory",
      value: Date.now() - started,
    });
  }
  if (fault !== undefined) {
    throw fault;
  }
};

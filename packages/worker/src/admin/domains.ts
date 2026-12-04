/* oxlint-disable complexity, no-use-before-define -- applyDomain runs every provisioning step in order, and helpers follow their first caller */
// Domain provisioning and routing: the plan, the apply steps, the Address rule
// sync and the Directory alarm's continue and reconcile steps. The admin API and the Directory
// Durable Object both drive it.
import { normalizeAddress } from "@cubby/directory";
import type {
  Db,
  DirectoryStore,
  DomainView,
  Json,
  JsonObject,
} from "@cubby/directory";
import { Conflict } from "@cubby/result";
import type { Result } from "@cubby/result";

import type { InternalContext } from "../contracts";
import { readinessEffects } from "../directory/outbox";
import type { AdminEffects } from "../directory/outbox";
import { settingsRecord } from "../directory/settings";
import { canonicalHostName, mailHost } from "../directory/settings-schema";
import type { Env } from "../env";
import { audited } from "./audit";
import {
  CloudflareApiError,
  cloudflareClient,
  discoveryRecords,
  routingMode,
} from "./cloudflare";
import type {
  CloudflareAdminClient,
  Discovery,
  DomainPlan,
  PlannedRecord,
} from "./cloudflare";
import {
  cloudflareMessage,
  fromCloudflareError,
  fromError,
  json,
  object,
  problem,
  responseOf,
  unwrap,
} from "./http";
import { ROUTING_LITERAL_MAX, ROUTING_RULE_LIMIT } from "./routing-rules";
import type { AdminRequest, AdminResponse } from "./types";

/** A recorded entry for the .well-known/jmap placeholder, the only AAAA Cubby creates. */
const isPlaceholder = (record: Json) => object(record)?.type === "AAAA";

const recordIds = (records: Json[]) =>
  records.map((record) => object(record)?.id).join(",");

/**
 * The recorded entries whose discovery record the plan still finds in the zone. The plan lists only
 * the current discovery names, so an entry at a name Cubby no longer publishes (`_jmap._tcp`,
 * `_carddavs._tcp`, ADR 0062) is dropped whether or not its record is still there.
 */
const stillPresent = (records: Json[], plan: DomainPlan): Json[] =>
  records.filter((entry) => {
    const type = object(entry)?.type;
    return (
      plan.discoveryIds === undefined ||
      (type !== "SRV" && type !== "WORKER_ROUTE") ||
      plan.discoveryIds.includes(String(object(entry)?.id))
    );
  });

/** The row's entry for a planned discovery record: same type, same name or route pattern. */
const recordedDiscovery = (domain: DomainView, planned: PlannedRecord) =>
  domain.createdRecords
    .map(object)
    .find(
      (record): record is JsonObject =>
        record?.type === planned.type &&
        String(record.name).toLowerCase() === planned.name.toLowerCase()
    );

/**
 * What discovery records point at, from the server settings; null without canonicalHost, where the
 * well-known routes send clients.
 */
export const discoveryOf = (
  settings: Record<string, unknown>
): Discovery | null =>
  canonicalHostName(settings) === null
    ? null
    : {
        imap: settings["imap.enabled"] === true,
        mailHost: mailHost(settings),
        smtp: settings["smtp.enabled"] === true,
      };

/**
 * Warnings for a ready Domain whose recorded discovery records fall short of what the settings
 * ask for now: one missing (IMAP or SMTP turned on since the last apply) or an SRV record aimed at
 * another host than the settings name. Never drift: mail flows without them.
 */
export const discoveryWarnings = (
  domain: DomainView,
  settings: Record<string, unknown>
): string[] => {
  const discovery = discoveryOf(settings);
  const workerName = settings["cloudflare.workerName"];
  if (
    domainStatus(domain) !== "ready" ||
    discovery === null ||
    typeof workerName !== "string"
  ) {
    return [];
  }
  return discoveryRecords(domain.name, discovery, workerName).flatMap(
    (planned) => {
      const recorded = recordedDiscovery(domain, planned);
      if (recorded === undefined) {
        return [
          `${planned.name} (${planned.type}) is not published; rerun domain add --apply`,
        ];
      }
      const target = object(recorded.data ?? null)?.target;
      return typeof target === "string" &&
        target.toLowerCase().replace(/\.$/u, "") !==
          planned.content.toLowerCase()
        ? [
            `${planned.name} points at ${target}, not ${planned.content}; edit its target in the Cloudflare dashboard`,
          ]
        : [];
    }
  );
};

/** The `plan` step a planned Domain records: its zone, which decides its routing mode. */
export const plannedZone = (plan: DomainPlan) => ({
  detail: { routing: plan.routing, zoneName: plan.zoneName },
  name: "plan",
  status: "planned" as const,
});

/** Records the plan's zone on a planned Domain that has not recorded it yet. */
const recordPlannedZone = (
  store: DirectoryStore,
  db: Db,
  ctx: InternalContext,
  request: AdminRequest,
  domain: DomainView,
  plan: DomainPlan
): DomainView => {
  const recorded = object(object(domain.stepResults.plan)?.detail);
  if (
    domainStatus(domain) !== "planned" ||
    recorded?.zoneName === plan.zoneName
  ) {
    return domain;
  }
  return unwrap(
    audited(store, db, ctx, request, () =>
      store
        .recordDomainStep(domain.id, plannedZone(plan))
        .map((value) => ({ after: json(value), resourceId: value.id, value }))
    )
  );
};

export const planDomain = async (
  client: CloudflareAdminClient,
  store: DirectoryStore,
  ctx: InternalContext,
  request: AdminRequest,
  name: string,
  discovery: Discovery,
  apply: boolean,
  db: Db
): Promise<AdminResponse> => {
  const plan = await client.plan(name, discovery);
  const existing = store.findDomain(name);
  if (
    plan.conflicts.length > 0 &&
    (existing.isErr() || domainStatus(existing.value) === "planned")
  ) {
    return problem(
      422,
      "domainConflicts",
      "Domain plan has conflicts",
      plan.conflicts
    );
  }
  const domain = existing.isOk()
    ? recordPlannedZone(store, db, ctx, request, existing.value, plan)
    : (() => {
        const added = audited(store, db, ctx, request, () =>
          store
            .addDomain(name, plan.zoneId)
            .andThen((value) =>
              store.recordDomainStep(value.id, plannedZone(plan))
            )
            .map((value) => ({
              after: json(value),
              resourceId: value.id,
              value,
            }))
        );
        if (added.isErr()) {
          throw added.error;
        }
        return added.value;
      })();
  if (!apply) {
    // A ready Domain's rerun adopts what it recorded and the placeholder it made, so its plan lists
    // only what an apply would create.
    const shown =
      domainStatus(domain) === "ready"
        ? {
            ...plan,
            create: plan.create.filter((planned) =>
              planned.type === "AAAA"
                ? (plan.placeholderIds ?? []).length === 0
                : recordedDiscovery(
                    {
                      ...domain,
                      createdRecords: stillPresent(domain.createdRecords, plan),
                    },
                    planned
                  ) === undefined
            ),
          }
        : plan;
    return {
      body: { domain, plan: shown },
      status: existing.isOk() ? 200 : 201,
    };
  }
  return applyDomain(client, store, ctx, request, domain.id, plan, db);
};

const domainStatus = (domain: {
  status: string;
  statusBeforeDegraded: string | null;
}) =>
  domain.status === "degraded"
    ? (domain.statusBeforeDegraded ?? domain.status)
    : domain.status;

const ROUTED_STATUSES = new Set(["routed", "sending", "ready"]);

/**
 * A Domain whose Addresses each need an Email Routing rule now (ADR 0017,
 * docs/adr/0017-subdomain-domains-route-by-address-rules.md).
 */
const routesByRules = (domain: DomainView): boolean =>
  routingMode(domain) === "rules" && ROUTED_STATUSES.has(domainStatus(domain));

/** The rule sync a newly written Address needs, if any. */
export const addressRoutingEffects = (
  store: DirectoryStore,
  address: string
): AdminEffects => {
  const row = store.getAddress(address);
  return row.isOk() ? routingEffects(store, row.value.domainId) : {};
};

/** The rule sync an Address added to or removed from the Domain needs, if any. */
export const routingEffects = (
  store: DirectoryStore,
  domainId: string
): AdminEffects => {
  const domain = store.getDomain(domainId);
  return domain.isOk() && routesByRules(domain.value)
    ? { routingDomainIds: [domainId] }
    : {};
};

/**
 * The rule syncs erasing an Account needs: one per Domain routed by Address rules that loses an
 * Address with it, so its rules are deleted now rather than at the next reconcile.
 */
export const erasureRoutingEffects = (
  store: DirectoryStore,
  accountId: string
): AdminEffects => {
  const domainIds = [
    ...new Set(store.listAddresses({ accountId }).map((row) => row.domainId)),
  ].filter((domainId) => routingEffects(store, domainId).routingDomainIds);
  return domainIds.length > 0 ? { routingDomainIds: domainIds } : {};
};

/**
 * Refuses a new Address that Cloudflare could not route on a Domain routed by Address rules: one
 * longer than a literal matcher takes, or one past the rule cap, counted per zone. Foreign rules
 * Cubby cannot see here also count; the sync reports a create the cap leaves no room for.
 */
export const routingRefusal = (
  store: DirectoryStore,
  input: string
): AdminResponse | null => {
  const normalized = normalizeAddress(input);
  if (normalized.isErr()) {
    return null;
  }
  const { address, domain: name } = normalized.value;
  const domain = store.listDomains().find((row) => row.name === name);
  // Checked from the plan on, not only once routed, so step 3 never meets an Address it can't route.
  if (!(domain && routingMode(domain) === "rules")) {
    return null;
  }
  if (address.length > ROUTING_LITERAL_MAX) {
    return problem(
      422,
      "routingAddressTooLong",
      `${address} is longer than the ${ROUTING_LITERAL_MAX} characters an Email Routing rule can match`
    );
  }
  // The cap is counted per zone: every rules Domain of the zone shares it.
  const inZone = store
    .listDomains()
    .filter(
      (row) => row.zoneId === domain.zoneId && routingMode(row) === "rules"
    )
    .reduce(
      (count, row) => count + store.listAddresses({ domainId: row.id }).length,
      0
    );
  if (inZone >= ROUTING_RULE_LIMIT) {
    return problem(
      409,
      "routingRuleLimit",
      `The zone of ${name} already has ${inZone} Addresses on Domains routed by Address rules, at Cloudflare's limit of ${ROUTING_RULE_LIMIT} routing rules`
    );
  }
  return null;
};

/** The Domain's Addresses, which its Address rules follow. */
export const domainAddresses = (
  store: DirectoryStore,
  domainId: string
): string[] => store.listAddresses({ domainId }).map((row) => row.address);

/**
 * Outbox step: syncs a Domain's Address rules with its Addresses. Anything the sync could not bring
 * in line fails the row, so it backs off and retries and, after three attempts, raises
 * `adminSideEffectsFailing`; the daily reconcile records it as drift.
 */
export const syncDomainRouting = async (
  store: DirectoryStore,
  env: Env,
  domainId: string
): Promise<void> => {
  const domain = store.getDomain(domainId);
  if (!(domain.isOk() && routesByRules(domain.value))) {
    return;
  }
  let client: CloudflareAdminClient;
  try {
    client = cloudflareClient(env, settingsRecord(store));
  } catch {
    // Cloudflare is not configured: there are no rules to keep.
    return;
  }
  const { problems } = await client.syncRoutingRules(
    { name: domain.value.name, zoneId: domain.value.zoneId },
    () => domainAddresses(store, domainId)
  );
  if (problems.length > 0) {
    throw new Error(problems.join("; "));
  }
};

/**
 * Step 3: points the Domain's mail at the Worker, by the zone catch-all for an apex Domain or by
 * Address rules below it, and returns what the `routing-ready` step records.
 */
const routeMail = async (
  client: CloudflareAdminClient,
  plan: DomainPlan,
  addresses: () => readonly string[]
): Promise<Json> => {
  if (plan.routing === "catchAll") {
    return {
      response: await client.setCatchAll(plan),
      wasConfigured: plan.catchAllTarget !== null,
    };
  }
  // The limits again: Addresses written before the plan named the zone were not checked.
  const current = addresses();
  const limits = [
    ...current
      .filter((address) => address.length > ROUTING_LITERAL_MAX)
      .map(
        (address) =>
          `${address} is longer than the ${ROUTING_LITERAL_MAX} characters a routing rule can match`
      ),
    ...(current.length > ROUTING_RULE_LIMIT
      ? [
          `${plan.name} has ${current.length} Addresses, more than Cloudflare's ${ROUTING_RULE_LIMIT} routing rules`,
        ]
      : []),
  ];
  if (limits.length > 0) {
    throw new Conflict({
      description: limits.join("; "),
      reason:
        current.length > ROUTING_RULE_LIMIT
          ? "routingRuleLimit"
          : "routingAddressTooLong",
    });
  }
  const sync = await client.syncRoutingRules(plan, addresses);
  if (sync.problems.length > 0) {
    throw new Error(sync.problems.join("; "));
  }
  return {
    created: sync.created,
    deleted: sync.deleted,
    repaired: sync.repaired,
    routing: "rules",
  };
};

// fallow-ignore-next-line complexity -- the provisioning steps in order, moved from admin/service.ts
const applyDomain = async (
  client: CloudflareAdminClient,
  store: DirectoryStore,
  ctx: InternalContext,
  request: AdminRequest,
  id: string,
  plan: DomainPlan,
  db: Db
): Promise<AdminResponse> => {
  let domain = unwrap(store.getDomain(id));
  if (domain.zoneId !== plan.zoneId) {
    if (!domain.zoneId.startsWith("pending:")) {
      return problem(
        409,
        "zoneMismatch",
        `Domain ${domain.name} is already bound to a different Cloudflare zone`
      );
    }
    const before = domain;
    const synced = audited(store, db, ctx, request, () => {
      db.run("UPDATE domains SET zoneId = ? WHERE id = ?", plan.zoneId, id);
      return store.getDomain(id).map((value) => ({
        after: json(value),
        before: json(before),
        resourceId: id,
        value,
      }));
    });
    if (synced.isErr()) {
      return fromError(synced.error);
    }
    domain = synced.value;
  }
  const save = (
    write: () => Result<DomainView, unknown>,
    more: (after: DomainView) => AdminEffects = () => ({})
  ) => {
    const before = domain;
    domain = unwrap(
      audited(
        store,
        db,
        ctx,
        request,
        () =>
          write().map((value) => ({
            after: json(value),
            resourceId: id,
            value,
          })),
        (value) => ({
          ...readinessEffects(store, before, value),
          ...more(value),
        })
      )
    );
  };
  // Every step failure is recorded in the row (step, message, time) before it propagates.
  const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      const failed = audited(store, db, ctx, request, () =>
        store
          .recordDomainStep(id, {
            error: cloudflareMessage(error),
            name,
            status: domain.status,
          })
          .map((value) => ({ after: json(value), resourceId: id, value }))
      );
      if (failed.isOk()) {
        domain = failed.value;
      }
      throw error;
    }
  };
  /**
   * Step 7: drops the entries of discovery records that are gone from the zone, then creates each
   * one the plan lists and the row has not recorded, adopting one Cubby made before. True when the
   * entries changed; a record for a switch turned off stays while it exists.
   */
  const publishDiscovery = async (): Promise<boolean> => {
    const kept = stillPresent(domain.createdRecords, plan);
    let published = kept.length !== domain.createdRecords.length;
    if (published) {
      save(() => store.setDomainCreatedRecords(id, kept));
    }
    for (const planned of plan.create) {
      if (
        planned.type === "AAAA" ||
        recordedDiscovery(domain, planned) !== undefined
      ) {
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- one at a time, each recorded before the next
      const record = await step("discovery", () =>
        planned.type === "SRV"
          ? client.createSrvRecord(plan, planned)
          : client.createWorkerRoute(plan, planned.name)
      );
      // oxlint-disable-next-line no-loop-func -- the save runs now, against the row as it stands
      save(() =>
        store.setDomainCreatedRecords(id, [
          ...domain.createdRecords,
          json(record),
        ])
      );
      published = true;
    }
    return published;
  };
  /**
   * Step 7, last: brings the recorded placeholder in line with the zone. When the plan lists it, the
   * entry becomes the record `createPlaceholderRecord` adopts or creates; otherwise an entry whose
   * record is gone or no longer Cubby's is dropped. True when the recorded entries changed.
   */
  const syncPlaceholder = async (): Promise<boolean> => {
    const recorded = domain.createdRecords.filter(isPlaceholder);
    let kept: Json[];
    if (plan.create.some((record) => record.type === "AAAA")) {
      const record = json(
        await step("discovery", () => client.createPlaceholderRecord(plan))
      );
      kept = [record];
    } else {
      const owned = plan.placeholderIds ?? [];
      kept = recorded.filter((record) => {
        const recordId = object(record)?.id;
        return typeof recordId === "string" && owned.includes(recordId);
      });
    }
    if (recordIds(kept) === recordIds(recorded)) {
      return false;
    }
    save(() =>
      store.setDomainCreatedRecords(id, [
        ...domain.createdRecords.filter((record) => !isPlaceholder(record)),
        ...kept,
      ])
    );
    return true;
  };
  // A ready Domain gets the discovery records it lacks (IMAP or SMTP turned on since) and a missing
  // placeholder back, or drops one that is no longer Cubby's, on its next apply.
  if (
    domainStatus(domain) === "ready" &&
    [await publishDiscovery(), await syncPlaceholder()].includes(true)
  ) {
    save(() =>
      store.recordDomainStep(id, {
        detail: {
          eventSubscriptionId: domain.eventSubscriptionId,
          records: domain.createdRecords,
        },
        name: "discovery",
        status: domain.status,
      })
    );
  }
  if (domainStatus(domain) === "planned") {
    const subdomain = plan.name !== plan.zoneName;
    let enabled: Json;
    try {
      enabled = await step("enable-routing", () => client.enableRouting(plan));
    } catch (error) {
      if (
        subdomain &&
        error instanceof CloudflareApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 429
      ) {
        return problem(
          422,
          "domainConflicts",
          "Cloudflare refused Email Routing for a hostname below the zone apex",
          [
            {
              code: error.code,
              content: plan.zoneName,
              name: plan.name,
              reason: error.message,
              type: "EMAIL_ROUTING_SCOPE",
            },
          ]
        );
      }
      throw error;
    }
    save(() =>
      store.recordDomainStep(id, {
        detail: {
          response: enabled,
          subdomain,
          wasEnabled: plan.routingEnabled,
        },
        name: "enable-routing",
        status: "routing",
      })
    );
  }
  if (domainStatus(domain) === "routing") {
    // One poll per run; the Directory alarm keeps polling for up to 10 minutes.
    const ready = await step("routing-ready", () => client.routingReady(plan));
    if (!ready) {
      const since = routingWaitSince(domain);
      if (since === null || Date.now() - since > ROUTING_WAIT) {
        save(() =>
          store.recordDomainStep(id, {
            detail: { since: Date.now() },
            name: "routing-wait",
            status: "routing",
          })
        );
      }
      return {
        body: {
          domain,
          plan,
          resume: true,
          status: "routing",
        },
        status: 202,
      };
    }
    const detail = await step("routing-ready", () =>
      routeMail(client, plan, () => domainAddresses(store, id))
    );
    // An Address created while step 3 ran queued no sync (the Domain was not yet routed), so one
    // more sync, queued with the status change, covers it.
    save(
      () =>
        store.recordDomainStep(id, {
          detail,
          name: "routing-ready",
          status: "routed",
        }),
      (after) => (routesByRules(after) ? { routingDomainIds: [id] } : {})
    );
  }
  if (domainStatus(domain) === "routed") {
    if (!domain.sendingSubdomainId) {
      const sending = await step("sending-subdomain", () =>
        client.createSendingSubdomain(plan)
      );
      // Checkpoint the remote id at once, so a rerun adopts rather than recreates it.
      save(() =>
        store.setDomainSending(id, {
          dkimSelector: sending.dkimSelector,
          returnPathDomain: sending.returnPathDomain,
          sendingSubdomainId: sending.id,
        })
      );
    }
    save(() =>
      store.recordDomainStep(id, {
        detail: {
          dkimSelector: domain.dkimSelector,
          id: domain.sendingSubdomainId,
          returnPathDomain: domain.returnPathDomain,
        },
        name: "sending-subdomain",
        status: "sending",
      })
    );
  }
  if (domainStatus(domain) === "sending") {
    const subdomainId = domain.sendingSubdomainId;
    if (!subdomainId) {
      throw new Error("Domain sending state is missing its subdomain id");
    }
    await step("sending-dns", () => client.verifySendingDns(plan, subdomainId));
    if (!domain.eventSubscriptionId) {
      const subscription = await step("event-subscription", () =>
        client.createEventSubscription(plan)
      );
      save(() =>
        store.setDomainSending(id, { eventSubscriptionId: subscription.id })
      );
    }
    await publishDiscovery();
    await syncPlaceholder();
    save(() =>
      store.recordDomainStep(id, {
        detail: {
          eventSubscriptionId: domain.eventSubscriptionId,
          records: domain.createdRecords,
        },
        name: "discovery",
        status: "ready",
      })
    );
  }
  return { body: { domain, plan }, status: 200 };
};

/** Sets or clears the Domain's Catch-all Account; a Domain routed by Address rules has none. */
export const setDomainCatchAll = (
  store: DirectoryStore,
  db: Db,
  ctx: InternalContext,
  request: AdminRequest,
  domain: DomainView,
  accountId: string | null
): AdminResponse =>
  accountId !== null && routingMode(domain) === "rules"
    ? problem(
        422,
        "catchAllUnsupported",
        `${domain.name} is routed by Address rules, so mail for unknown local parts never reaches Cubby`
      )
    : responseOf(
        audited(store, db, ctx, request, () =>
          store
            .setCatchAll(domain.id, accountId)
            .map((value) => ({ after: json(value), value }))
        )
      );

/** How long the Directory alarm keeps polling routing readiness after an apply. */
const ROUTING_WAIT = 10 * 60_000;

/** When the current routing-readiness wait began, from the `routing-wait` step. */
const routingWaitSince = (domain: DomainView): number | null => {
  const step = object(domain.stepResults["routing-wait"]);
  const since = object(step?.detail ?? null)?.since;
  return typeof since === "number" ? since : null;
};

/** Plans the stored Domain again and applies or resumes it. */
export const applyStoredDomain = async (
  client: CloudflareAdminClient,
  store: DirectoryStore,
  ctx: InternalContext,
  request: AdminRequest,
  domain: DomainView,
  db: Db
): Promise<AdminResponse> => {
  const discovery = discoveryOf(settingsRecord(store));
  if (discovery === null) {
    return problem(
      400,
      "invalidConfiguration",
      "canonicalHost must be configured before adding a Domain"
    );
  }
  let plan: DomainPlan;
  try {
    plan = await client.plan(domain.name, discovery);
  } catch (error) {
    return fromCloudflareError(error);
  }
  if (plan.conflicts.length > 0 && domainStatus(domain) === "planned") {
    return problem(
      422,
      "domainConflicts",
      "Domain plan has conflicts",
      plan.conflicts
    );
  }
  try {
    return await applyDomain(client, store, ctx, request, domain.id, plan, db);
  } catch (error) {
    return fromCloudflareError(error);
  }
};

/**
 * Directory alarm step: continues a Domain waiting for routing readiness. Within 10 minutes of the
 * wait starting it polls again and, once ready, runs the remaining steps; after that it records the
 * timeout once and stops until an Operator reruns `domain add`. Returns true while still waiting.
 */
export const continueRouting = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  domain: DomainView,
  db: Db,
  now: number
): Promise<boolean> => {
  if (domain.status !== "routing") {
    return false;
  }
  const request: AdminRequest = {
    action: "add",
    id: domain.id,
    method: "POST",
    resource: "domains",
  };
  const since = routingWaitSince(domain);
  if (since === null || now - since > ROUTING_WAIT) {
    const timeout =
      "Email Routing did not become ready within 10 minutes; run domain add again";
    if (object(domain.stepResults["routing-ready"])?.error !== timeout) {
      audited(store, db, ctx, request, () =>
        store
          .recordDomainStep(domain.id, {
            error: timeout,
            name: "routing-ready",
            status: "routing",
          })
          .map((value) => ({ after: json(value), value }))
      );
    }
    return false;
  }
  let client: CloudflareAdminClient;
  try {
    client = cloudflareClient(env, settingsRecord(store));
  } catch {
    return false;
  }
  const response = await applyStoredDomain(
    client,
    store,
    ctx,
    request,
    domain,
    db
  );
  return response.status === 202;
};

/** Daily reconcile of one Domain with the real client; null when the Domain is not provisioned. */
export const reconcileDomain = async (
  store: DirectoryStore,
  env: Env,
  domain: DomainView
): Promise<{ error: string | null } | null> => {
  if (domainStatus(domain) !== "ready") {
    return null;
  }
  let client: CloudflareAdminClient;
  try {
    client = cloudflareClient(env, settingsRecord(store));
  } catch {
    // Cloudflare is not configured: nothing to observe, and no drift to report.
    return null;
  }
  const { drift } = await client.check(domain, () =>
    domainAddresses(store, domain.id)
  );
  return { error: drift };
};

/* oxlint-disable max-classes-per-file, typescript/method-signature-style, no-promise-executor-return, promise/avoid-new, typescript/parameter-properties, prefer-destructuring, no-await-in-loop -- one bounded client seam and its real adapter */
import type { DomainView, Json, JsonObject } from "@cubby/directory";

import type { Env } from "../env";
import { cloudflareBudget } from "./cloudflare-budget";
import {
  actionLabel,
  foreignRule,
  ROUTING_LITERAL_MAX,
  ROUTING_RULE_LIMIT,
  ROUTING_RULE_PREFIX,
  routesAs,
  ruleName,
  rulesOnHost,
  rulesWarnings,
  workerTarget,
} from "./routing-rules";
import type { HostRule, RoutingRule } from "./routing-rules";

/** A 429 is retried after its block window at most this many times, then surfaces as an error. */
const MAX_RATE_LIMIT_RETRIES = 3;
const RULES_PAGE = 50;
/** Cloudflare's "Duplicated Zone rule": a rule with the same matchers exists already. */
const DUPLICATE_RULE = 2014;
/** A guard against a list endpoint that ignores paging: 2,000 rules is ten times the cap. */
const RULES_MAX_PAGES = 40;
/** The address of the proxied placeholder that lets a mail-only hostname reach its Worker route. */
const PLACEHOLDER_CONTENT = "100::";
/** Record types that already give a hostname an address; the placeholder is never added beside one. */
const ADDRESS_TYPES = new Set(["A", "AAAA", "CNAME"]);

/** Cloudflare's cap on a DNS record comment on the Free plan. */
const DNS_COMMENT_MAX = 100;

/**
 * The comment that marks the placeholder record as made by Cubby for `worker`, cut to the Free
 * plan's 100 characters. A Worker name has at most 63, so the cut never reaches the name, and the
 * same cut comment is what ownership is matched against.
 */
const placeholderComment = (worker: string): string =>
  `${ROUTING_RULE_PREFIX}[${worker}]: .well-known/jmap placeholder`.slice(
    0,
    DNS_COMMENT_MAX
  );

/** Why a recorded placeholder is no longer the one Cubby made, or null when it still is. */
const placeholderDrift = (
  record: DomainRecord,
  worker: string
): string | null => {
  if (record.type !== "AAAA" || record.content !== PLACEHOLDER_CONTENT) {
    return `now ${record.type} ${record.content}`;
  }
  if (record.proxied !== true) {
    return "no longer proxied";
  }
  return record.comment === placeholderComment(worker)
    ? null
    : "its Cubby comment was changed";
};

/** The names Email Sending reserves below a Domain: its bounce return path and its DKIM key. */
const isReservedSendingName = (recordName: string, name: string): boolean => {
  const lower = recordName.toLowerCase();
  return (
    lower === `cf-bounce.${name}`.toLowerCase() ||
    lower === `cf2024-1._domainkey.${name}`.toLowerCase()
  );
};

/**
 * The records in the way of a Domain's setup: an MX not at Email Routing, and anything at a name
 * Email Sending reserves unless the zone's sending subdomain for the Domain made it. An SPF or
 * DMARC record is the zone's own and Cubby never writes either.
 */
const recordConflicts = (
  records: DomainRecord[],
  name: string,
  sendingAdopted: boolean
): (DomainRecord & { reason: string })[] =>
  records.flatMap((record) => {
    let reason: string | null = null;
    if (isReservedSendingName(record.name, name)) {
      reason = sendingAdopted
        ? null
        : "a reserved Email Sending record already exists";
    } else if (
      record.type === "MX" &&
      !/^route[123]\.mx\.cloudflare\.net\.?$/u.test(
        record.content.toLowerCase()
      )
    ) {
      reason = "MX does not point at Cloudflare Email Routing";
    }
    return reason ? [{ ...record, reason }] : [];
  });

/** A warning for an SPF record at the Domain's name that leaves out Email Routing's include. */
const spfWarnings = (records: DomainRecord[], name: string): string[] =>
  records
    .filter(
      (record) =>
        record.type === "TXT" &&
        record.name.toLowerCase() === name.toLowerCase() &&
        record.content.toLowerCase().includes("v=spf1") &&
        !record.content.toLowerCase().includes("include:_spf.mx.cloudflare.net")
    )
    .map(
      (record) =>
        `the SPF record at ${name} does not include Email Routing's _spf.mx.cloudflare.net, so forwarded mail may fail SPF; Cubby leaves it as is: ${record.content}`
    );

/**
 * How a Domain's mail reaches the Worker: the zone-wide catch-all rule for the zone apex, one literal
 * rule per Address below it (ADR 0017, docs/adr/0017-subdomain-domains-route-by-address-rules.md).
 */
export type RoutingMode = "catchAll" | "rules";

/** Where a Domain's routing rules live. */
export interface RoutingTarget {
  name: string;
  zoneId: string;
}

/** One sync of a Domain's owned rules; `problems` are what it could not bring in line. */
export interface RoutingSync {
  created: number;
  repaired: number;
  deleted: number;
  problems: string[];
}

export interface DomainRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  /** An SRV record's fields, which Cloudflare takes and lists here. */
  data?: { target?: unknown; port?: unknown };
  proxied?: boolean;
  comment?: string | null;
}

/** What a Domain's discovery records point at, from the server settings (ADR 0045). */
export interface Discovery {
  /** `mail.host`: the host IMAP and SMTP clients connect to; null until the Operator sets it. */
  mailHost: string | null;
  imap: boolean;
  smtp: boolean;
}

/** An SRV record the plan lists; `content` is its target. */
export interface PlannedSrv {
  type: "SRV";
  name: string;
  content: string;
  port: number;
}

/** A record the plan lists for creation; a Worker route's `name` is its pattern. */
export type PlannedRecord =
  | PlannedSrv
  | { type: "WORKER_ROUTE" | "AAAA"; name: string; content: string };

/** The SRV names discovery may publish, below the Domain's name. */
const DISCOVERY_SRV = ["_imaps._tcp", "_submissions._tcp"];

/**
 * The Worker routes and SRV records that let clients find the Domain's services: the JMAP (RFC 8620
 * §2.2), Thunderbird autoconfig, CardDAV and CalDAV (RFC 6764) well-known routes always, the IMAP
 * and submission SRV records (RFC 6186, RFC 8314) only while `mail.host` is set and each is on (ADR
 * 0045). JMAP, CardDAV and CalDAV get no SRV record: Cloudflare answers one aimed at the proxied canonical
 * host with a generated `_dc-srv` target that resolves only to the Custom Domain's `100::`, which
 * reaches nothing (measured 2026-12-02, ADR 0062).
 */
export const discoveryRecords = (
  name: string,
  discovery: Discovery,
  workerName: string
): PlannedRecord[] => {
  const { imap, mailHost, smtp } = discovery;
  return [
    {
      content: workerName,
      name: `${name}/.well-known/jmap*`,
      type: "WORKER_ROUTE",
    },
    {
      content: workerName,
      name: `${name}/.well-known/autoconfig/*`,
      type: "WORKER_ROUTE",
    },
    {
      content: workerName,
      name: `${name}/.well-known/carddav*`,
      type: "WORKER_ROUTE",
    },
    {
      content: workerName,
      name: `${name}/.well-known/caldav*`,
      type: "WORKER_ROUTE",
    },
    ...(imap && mailHost !== null
      ? [
          {
            content: mailHost,
            name: `_imaps._tcp.${name}`,
            port: 993,
            type: "SRV" as const,
          },
        ]
      : []),
    ...(smtp && mailHost !== null
      ? [
          {
            content: mailHost,
            name: `_submissions._tcp.${name}`,
            port: 465,
            type: "SRV" as const,
          },
        ]
      : []),
  ];
};

/** An SRV target as compared: lowercased, without a trailing dot. */
const srvTarget = (value: unknown): string | null =>
  typeof value === "string" ? value.toLowerCase().replace(/\.$/u, "") : null;

/** Whether a listed SRV record is the one Cubby would make for `planned`: same target and port. */
const srvMatches = (record: DomainRecord, planned: PlannedSrv): boolean =>
  srvTarget(record.data?.target) === srvTarget(planned.content) &&
  record.data?.port === planned.port;

/** A Worker route as the routes API lists it. */
interface WorkerRoute {
  id: string;
  pattern?: string;
  script?: string;
}

export interface DomainPlan {
  name: string;
  zoneId: string;
  /** The Cloudflare zone holding `name`; differs from `name` for a Domain below the zone apex. */
  zoneName: string;
  records: DomainRecord[];
  /** The ids of records at `name` that are Cubby's placeholder as it made them. */
  placeholderIds?: string[];
  /** The ids of every SRV record at a discovery name and route at a discovery pattern, by anyone. */
  discoveryIds?: string[];
  create: PlannedRecord[];
  conflicts: { type: string; name: string; content: string; reason: string }[];
  routingEnabled: boolean;
  catchAllTarget: string | null;
  routing: RoutingMode;
  /** The zone's `support_subaddress` Email Routing setting: plus-addressing on a `rules` Domain. */
  subaddressing: boolean;
  warnings: string[];
}

/** A Domain check: `drift` is null when nothing is wrong; `warnings` never degrade the Domain. */
export interface DomainCheck {
  drift: string | null;
  warnings: string[];
}

export interface TokenCheck {
  ok: boolean;
  missing: string[];
  sendingEnabled: boolean;
  checks: Record<string, { ok: boolean; code?: number; message?: string }>;
}

export interface CloudflareAdminClient {
  plan(name: string, discovery: Discovery): Promise<DomainPlan>;
  checkToken(): Promise<TokenCheck>;
  enableRouting(plan: DomainPlan): Promise<Json>;
  routingReady(plan: DomainPlan): Promise<boolean>;
  setCatchAll(plan: DomainPlan): Promise<Json>;
  /**
   * Brings the owned rules on a `rules` Domain's hostname in line with its Addresses: creates missing
   * rules, repairs and deletes stale ones, and never touches a rule it does not own. `addresses` is
   * read after the rules are listed, so a rule another sync created for a new Address in between is
   * never taken for stale.
   */
  syncRoutingRules(
    target: RoutingTarget,
    addresses: () => readonly string[]
  ): Promise<RoutingSync>;
  /** Each create first adopts an existing resource of this Domain that Cubby made, so a rerun never duplicates. */
  createSendingSubdomain(plan: DomainPlan): Promise<{
    id: string;
    dkimSelector: string;
    returnPathDomain: string;
  }>;
  verifySendingDns(plan: DomainPlan, subdomainId: string): Promise<Json>;
  createEventSubscription(plan: DomainPlan): Promise<{ id: string }>;
  /** Step 7: one of the plan's discovery SRV records. */
  createSrvRecord(plan: DomainPlan, record: PlannedSrv): Promise<DomainRecord>;
  /** Step 7: one of the plan's discovery Worker routes, by its pattern. */
  createWorkerRoute(plan: DomainPlan, pattern: string): Promise<DomainRecord>;
  /**
   * Step 7, last: the proxied `AAAA 100::` placeholder that lets the route answer on a hostname
   * with no address record. Called only when the plan lists it under `create`.
   */
  createPlaceholderRecord(plan: DomainPlan): Promise<DomainRecord>;
  /**
   * `addresses` reads the Domain's Addresses, which a `rules` Domain's check syncs its rules to.
   * `drift` is what is recorded and degrades the Domain; `warnings` (the placeholder's state) never are.
   */
  check(
    domain: DomainView,
    addresses: () => readonly string[]
  ): Promise<DomainCheck>;
  remove(domain: DomainView): Promise<void>;
}

interface CloudflareEnvelope<T> {
  success: boolean;
  result: T;
  errors?: { code: number; message: string }[];
}

export class CloudflareApiError extends Error {
  readonly code: number;
  /** HTTP status of the failed response. */
  readonly status: number;

  constructor(code: number, message: string, status = 0) {
    super(`Cloudflare ${code}: ${message}`);
    this.code = code;
    this.status = status;
    this.name = "CloudflareApiError";
  }
}

interface CloudflareProbe {
  ok: boolean;
  status: number;
  /** The envelope's result, when the probe passed. */
  result?: unknown;
  code?: number;
  message?: string;
}

/** The detail of a step that succeeded, or null: teardown acts only on such positive evidence. */
const stepDetail = (
  domain: DomainView,
  stepName: string
): JsonObject | null => {
  const step = domain.stepResults[stepName];
  if (
    !(typeof step === "object" && step !== null && !Array.isArray(step)) ||
    step.ok !== true
  ) {
    return null;
  }
  const { detail } = step;
  return typeof detail === "object" && detail !== null && !Array.isArray(detail)
    ? detail
    : null;
};

/** How the Domain's mail reaches the Worker, from what its row records. */
export const routingMode = (domain: DomainView): RoutingMode => {
  const routed = stepDetail(domain, "routing-ready");
  // A Domain routed before Address rules existed recorded the catch-all, even below the apex.
  if (routed !== null && "wasConfigured" in routed) {
    return "catchAll";
  }
  // Otherwise the zone decides, from the plan on: a Domain below its zone apex is routed by rules.
  const subdomain = stepDetail(domain, "enable-routing")?.subdomain;
  if (typeof subdomain === "boolean") {
    return subdomain ? "rules" : "catchAll";
  }
  const zoneName = stepDetail(domain, "plan")?.zoneName;
  return typeof zoneName === "string" && zoneName !== domain.name
    ? "rules"
    : "catchAll";
};

/** Real Cloudflare adapter. Endpoint-specific response parsing stays behind this interface. */
export class CloudflareHttpAdminClient implements CloudflareAdminClient {
  private readonly queueId: string | null;

  constructor(
    private readonly token: string,
    private readonly accountId: string,
    private readonly workerName: string,
    queueId?: string
  ) {
    this.queueId = queueId ?? null;
  }

  private async request(
    path: string,
    init?: RequestInit,
    retries = MAX_RATE_LIMIT_RETRIES
  ): Promise<Response> {
    await cloudflareBudget();
    const response = await fetch(
      `https://api.cloudflare.com/client/v4${path}`,
      {
        ...init,
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
          ...init?.headers,
        },
      }
    );
    if (response.status !== 429 || retries <= 0) {
      return response;
    }
    const retryAfter = Number(response.headers.get("retry-after") ?? "1");
    await response.body?.cancel();
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Number.isFinite(retryAfter) ? Math.max(0, retryAfter) * 1000 : 1000
      )
    );
    return this.request(path, init, retries - 1);
  }

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await this.request(path, init);
    const envelope = (await response.json()) as CloudflareEnvelope<T>;
    if (!response.ok || !envelope.success) {
      const error = envelope.errors?.[0];
      throw new CloudflareApiError(
        error?.code ?? response.status,
        error?.message ?? "request failed",
        response.status
      );
    }
    return envelope.result;
  }

  private async deleteIfPresent(path: string): Promise<void> {
    const response = await this.request(path, { method: "DELETE" });
    if (response.status === 404) {
      return;
    }
    const envelope = (await response.json()) as CloudflareEnvelope<unknown>;
    if (!response.ok || !envelope.success) {
      const error = envelope.errors?.[0];
      throw new CloudflareApiError(
        error?.code ?? response.status,
        error?.message ?? "request failed",
        response.status
      );
    }
  }

  private async probe(
    path: string,
    init?: RequestInit
  ): Promise<CloudflareProbe> {
    const response = await this.request(path, init);
    const envelope = (await response.json().catch(() => ({}))) as Partial<
      CloudflareEnvelope<unknown>
    >;
    const error = envelope.errors?.[0];
    const ok = response.ok && envelope.success === true;
    return {
      ok,
      status: response.status,
      ...(ok ? { result: envelope.result } : {}),
      ...(error?.code === undefined ? {} : { code: error.code }),
      ...(error?.message === undefined ? {} : { message: error.message }),
    };
  }

  async plan(name: string, discovery: Discovery): Promise<DomainPlan> {
    let candidate = name;
    let zone: { id: string; name: string } | undefined;
    while (candidate.includes(".")) {
      const zones = await this.call<{ id: string; name: string }[]>(
        `/zones?name=${encodeURIComponent(candidate)}`
      );
      [zone] = zones;
      if (zone) {
        break;
      }
      candidate = candidate.slice(candidate.indexOf(".") + 1);
    }
    if (!zone) {
      throw new Error(`Cloudflare zone not found for ${name}`);
    }
    const names = [
      name,
      `_dmarc.${name}`,
      `cf-bounce.${name}`,
      `cf2024-1._domainkey.${name}`,
    ];
    const recordSets = await Promise.all(
      names.map((recordName) =>
        this.call<DomainRecord[]>(
          `/zones/${zone.id}/dns_records?name=${encodeURIComponent(recordName)}`
        )
      )
    );
    const records = recordSets.flat();
    const conflicts = await this.planConflicts(zone.id, name, records);
    const zoneName = zone.name.toLowerCase();
    const atName = records.filter(
      (record) => record.name.toLowerCase() === name.toLowerCase()
    );
    const placeholderIds = atName
      .filter((record) => placeholderDrift(record, this.workerName) === null)
      .map((record) => record.id);
    // A hostname that already has an address keeps it: the placeholder goes only where none is,
    // counting one Cubby made as absent so a rerun adopts it. A wildcard one label up gives the
    // name an address too, by DNS rules only while the name has no record of its own.
    const addressed =
      atName.some(
        (record) =>
          ADDRESS_TYPES.has(record.type) && !placeholderIds.includes(record.id)
      ) ||
      (atName.length === 0 &&
        zoneName !== name.toLowerCase() &&
        (await this.wildcardAddressed(zone.id, name)));
    const mode: RoutingMode =
      zoneName === name.toLowerCase() ? "catchAll" : "rules";
    const routing = await this.call<{
      enabled: boolean;
      status?: string;
      support_subaddress?: boolean;
    }>(`/zones/${zone.id}/email/routing`);
    const subaddressing = routing.support_subaddress === true;
    const discovered = await this.planDiscovery(zone.id, name, discovery);
    const { catchAllTarget, warnings } =
      mode === "catchAll"
        ? await this.planCatchAll(zone.id, conflicts)
        : await this.planRules(
            { id: zone.id, name: zoneName },
            name,
            subaddressing,
            conflicts
          );
    return {
      catchAllTarget,
      conflicts,
      create: [
        ...discovered.create,
        ...(addressed
          ? []
          : [{ content: PLACEHOLDER_CONTENT, name, type: "AAAA" as const }]),
      ],
      discoveryIds: discovered.ids,
      name,
      placeholderIds,
      records,
      routing: mode,
      routingEnabled: routing.enabled,
      subaddressing,
      warnings: [
        ...spfWarnings(records, name),
        ...warnings,
        ...discovered.warnings,
      ],
      zoneId: zone.id,
      zoneName,
    };
  }

  /**
   * The records in the way of the Domain's setup. Records at Email Sending's reserved names are its
   * own when the zone has a sending subdomain of this name, which apply adopts.
   */
  private async planConflicts(
    zoneId: string,
    name: string,
    records: DomainRecord[]
  ): Promise<(DomainRecord & { reason: string })[]> {
    const sendingAdopted =
      records.some((record) => isReservedSendingName(record.name, name)) &&
      (await this.findListed<{ name?: string }>(
        `/zones/${zoneId}/email/sending/subdomains`,
        (subdomain) => subdomain.name?.toLowerCase() === name.toLowerCase()
      )) !== undefined;
    return recordConflicts(records, name, sendingAdopted);
  }

  /**
   * The discovery records to create, and the ids of every record at a discovery name or pattern
   * now, Cubby's or not, which tells apply which recorded ones are gone. An SRV record at the name
   * with another target or port, or a route of the pattern bound to another Worker, is not
   * Cubby's: it is left alone, nothing is created beside it, and a warning names it.
   */
  private async planDiscovery(
    zoneId: string,
    name: string,
    discovery: Discovery
  ): Promise<{ create: PlannedRecord[]; ids: string[]; warnings: string[] }> {
    const planned = discoveryRecords(name, discovery, this.workerName);
    const srvNames = DISCOVERY_SRV.map((prefix) => `${prefix}.${name}`);
    const [routes, ...srvSets] = await Promise.all([
      this.call<unknown>(`/zones/${zoneId}/workers/routes`),
      ...srvNames.map((srvName) =>
        this.call<DomainRecord[]>(
          `/zones/${zoneId}/dns_records?type=SRV&name=${encodeURIComponent(srvName)}`
        )
      ),
    ]);
    const patterns = new Set(
      planned.flatMap((record) =>
        record.type === "WORKER_ROUTE" ? [record.name] : []
      )
    );
    const listedRoutes = (
      Array.isArray(routes) ? (routes as WorkerRoute[]) : []
    ).filter((route) => patterns.has(String(route.pattern)));
    const srvAt = new Map(
      srvNames.map((srvName, index) => [
        srvName,
        (srvSets[index] ?? []) as DomainRecord[],
      ])
    );
    const create: PlannedRecord[] = [];
    const warnings: string[] = [];
    for (const record of planned) {
      const foreign = this.foreignDiscovery(record, srvAt, listedRoutes);
      if (foreign === null) {
        create.push(record);
      } else {
        warnings.push(foreign);
      }
    }
    return {
      create,
      ids: [
        ...[...srvAt.values()].flat().map((record) => record.id),
        ...listedRoutes.map((route) => route.id),
      ],
      warnings,
    };
  }

  /** Why a planned discovery record would sit beside one that is not Cubby's, or null. */
  private foreignDiscovery(
    record: PlannedRecord,
    srvAt: Map<string, DomainRecord[]>,
    routes: WorkerRoute[]
  ): string | null {
    if (record.type === "SRV") {
      const atName = srvAt.get(record.name) ?? [];
      return atName.length > 0 &&
        !atName.some((item) => srvMatches(item, record))
        ? `${record.name} already has an SRV record (${atName.map((item) => `${String(item.data?.port)} ${String(item.data?.target)}`).join(", ")}) that is not Cubby's ${record.port} ${record.content}; it is left as it is`
        : null;
    }
    const atPattern = routes.filter((route) => route.pattern === record.name);
    return atPattern.length > 0 &&
      !atPattern.some((route) => route.script === this.workerName)
      ? `The Worker route ${record.name} is bound to ${atPattern.map((route) => String(route.script)).join(", ")}, not ${this.workerName}; it is left as it is`
      : null;
  }

  /** True when `*.<parent>` has an address record, which answers for a name with no record of its own. */
  private async wildcardAddressed(
    zoneId: string,
    name: string
  ): Promise<boolean> {
    const wildcard = await this.call<DomainRecord[]>(
      `/zones/${zoneId}/dns_records?name=${encodeURIComponent(`*${name.slice(name.indexOf("."))}`)}`
    );
    return wildcard.some((record) => ADDRESS_TYPES.has(record.type));
  }

  async checkToken(): Promise<TokenCheck> {
    const checks: TokenCheck["checks"] = {};
    const record = (name: string, probe: CloudflareProbe) => {
      checks[name] = {
        ok: probe.ok,
        ...(probe.code === undefined ? {} : { code: probe.code }),
        ...(probe.message === undefined ? {} : { message: probe.message }),
      };
      return probe;
    };
    record("token", await this.probe("/user/tokens/verify"));
    const zonesProbe = record(
      "zones.read",
      await this.probe("/zones?per_page=1")
    );
    const [zone] = (zonesProbe.result ?? []) as { id: string }[];
    const zoneId = zone?.id ?? null;
    let sendingRead: CloudflareProbe | undefined;
    if (zoneId) {
      await Promise.all([
        this.probe(`/zones/${zoneId}/dns_records?per_page=1`).then((value) =>
          record("dns.read", value)
        ),
        this.probe(`/zones/${zoneId}/email/routing`).then((value) =>
          record("email-routing.read", value)
        ),
        this.probe(`/zones/${zoneId}/email/routing/rules/catch_all`).then(
          (value) => record("email-routing-rules.read", value)
        ),
      ]);
      sendingRead = record(
        "email-sending.read",
        await this.probe(`/zones/${zoneId}/email/sending/subdomains`)
      );
    }
    const sendProbe = await this.probe(
      `/accounts/${this.accountId}/email/sending/send`,
      {
        body: "{}",
        method: "POST",
      }
    );
    const sendingDisabled =
      sendingRead?.code === 2036 ||
      sendProbe.code === 2036 ||
      (sendProbe.code === 10_203 &&
        sendProbe.message?.includes("email.sending_disabled") === true);
    record("email-sending.send", {
      ...sendProbe,
      ok: sendProbe.ok || (sendProbe.status === 400 && !sendingDisabled),
    });
    const missing = Object.entries(checks)
      .filter(([, check]) => !check.ok)
      .filter(
        ([name]) =>
          !(
            (name === "email-sending.send" || name === "email-sending.read") &&
            sendingDisabled
          )
      )
      .map(([name]) => name);
    return {
      checks,
      missing,
      ok: missing.length === 0 && !sendingDisabled,
      sendingEnabled: !sendingDisabled,
    };
  }

  /** The apex Domain's routing plan: the zone catch-all must be free or already ours. */
  private async planCatchAll(
    zoneId: string,
    conflicts: (DomainRecord & { reason: string })[]
  ): Promise<{ catchAllTarget: string | null; warnings: string[] }> {
    const catchAll = await this.call<{
      actions?: { type: string; value?: string[] }[];
      enabled?: boolean;
    }>(`/zones/${zoneId}/email/routing/rules/catch_all`);
    const catchAllTarget =
      catchAll.enabled === true ? workerTarget(catchAll.actions) : null;
    if (catchAll.enabled === true && catchAllTarget !== this.workerName) {
      conflicts.push({
        content: actionLabel(catchAll.actions),
        id: "catch_all",
        name: "catch_all",
        reason: "the existing catch-all rule does not target this Worker",
        type: "EMAIL_ROUTING_RULE",
      });
    }
    return { catchAllTarget, warnings: [] };
  }

  /**
   * A subdomain Domain's routing plan: no foreign rule may match an address on the hostname. The
   * zone catch-all is left alone, wherever it points.
   */
  private async planRules(
    zone: { id: string; name: string },
    name: string,
    subaddressing: boolean,
    conflicts: (DomainRecord & { reason: string })[]
  ): Promise<{ catchAllTarget: null; warnings: string[] }> {
    const zoneRules = await this.listRules(zone.id);
    const onHost = rulesOnHost(zoneRules, name, this.workerName);
    for (const entry of onHost) {
      const { address, rule } = entry;
      if (foreignRule(entry)) {
        conflicts.push({
          content: actionLabel(rule.actions),
          id: rule.id ?? rule.tag ?? address,
          name: address,
          reason:
            "a routing rule Cubby did not create matches an address on this hostname",
          type: "EMAIL_ROUTING_RULE",
        });
      }
    }
    return {
      catchAllTarget: null,
      warnings: rulesWarnings(zone.name, zoneRules.length, subaddressing),
    };
  }

  /**
   * Step 1. `name` targets a hostname below the zone apex; Cloudflare refuses the apex's own name
   * there (2007 "must be a subdomains of", measured 2026-11-30 on a staging zone), so the apex sends none,
   * and an apex whose routing is already on sends nothing at all.
   */
  enableRouting(plan: DomainPlan): Promise<Json> {
    const apex = plan.name.toLowerCase() === plan.zoneName;
    if (apex && plan.routingEnabled) {
      return Promise.resolve({ alreadyEnabled: true });
    }
    return this.call(`/zones/${plan.zoneId}/email/routing/dns`, {
      body: JSON.stringify(apex ? {} : { name: plan.name }),
      method: "POST",
    });
  }

  async routingReady(plan: DomainPlan): Promise<boolean> {
    const routing = await this.call<{ enabled: boolean; status?: string }>(
      `/zones/${plan.zoneId}/email/routing`
    );
    return routing.enabled && routing.status === "ready";
  }

  setCatchAll(plan: DomainPlan): Promise<Json> {
    return this.call(`/zones/${plan.zoneId}/email/routing/rules/catch_all`, {
      body: JSON.stringify({
        actions: [{ type: "worker", value: [this.workerName] }],
        enabled: true,
        matchers: [{ type: "all" }],
      }),
      method: "PUT",
    });
  }

  /**
   * Every Email Routing rule of the zone, page by page. Throws past the page guard rather than
   * return a truncated list, which would make the sync create rules that exist already.
   */
  private async listRules(zoneId: string): Promise<RoutingRule[]> {
    const rules: RoutingRule[] = [];
    for (let page = 1; page <= RULES_MAX_PAGES; page += 1) {
      const result = await this.call<unknown>(
        `/zones/${zoneId}/email/routing/rules?page=${page}&per_page=${RULES_PAGE}`
      );
      const batch = Array.isArray(result) ? (result as RoutingRule[]) : [];
      rules.push(...batch);
      if (batch.length < RULES_PAGE) {
        return rules;
      }
    }
    throw new Error(
      `Email Routing rules of zone ${zoneId} run past ${RULES_MAX_PAGES} pages of ${RULES_PAGE}`
    );
  }

  private ruleBody(address: string): string {
    return JSON.stringify({
      actions: [{ type: "worker", value: [this.workerName] }],
      enabled: true,
      matchers: [{ field: "to", type: "literal", value: address }],
      name: ruleName(this.workerName, address),
    });
  }

  async syncRoutingRules(
    target: RoutingTarget,
    addresses: () => readonly string[]
  ): Promise<RoutingSync> {
    const path = `/zones/${target.zoneId}/email/routing/rules`;
    const zoneRules = await this.listRules(target.zoneId);
    const onHost = rulesOnHost(zoneRules, target.name, this.workerName);
    // Read after the list: every listed rule was made for an Address that existed before this read,
    // so one is stale only if its Address is gone now, never because it is newer than our snapshot.
    const wanted = new Set(addresses().map((address) => address.toLowerCase()));
    const sync: RoutingSync = {
      created: 0,
      deleted: 0,
      problems: [],
      repaired: 0,
    };
    // An Address a foreign rule routes gets no rule of ours; which rule would win is not ours to pick.
    const foreign = new Set(
      onHost.filter(foreignRule).map(({ address }) => address)
    );
    for (const address of foreign) {
      if (wanted.has(address)) {
        sync.problems.push(
          `${address} is routed by a rule Cubby did not create`
        );
      }
    }
    const covered = await this.keepOwnedRules(path, onHost, wanted, sync);
    // Every rule of the zone, ours and foreign, counts against the cap.
    let room = ROUTING_RULE_LIMIT - (zoneRules.length - sync.deleted);
    for (const address of wanted) {
      if (covered.has(address) || foreign.has(address)) {
        continue;
      }
      if (room <= 0) {
        sync.problems.push(
          `${address} has no routing rule: the zone already has Cloudflare's ${ROUTING_RULE_LIMIT} routing rules`
        );
        continue;
      }
      room -= 1;
      await this.createRule(target.zoneId, address, sync);
    }
    return sync;
  }

  /**
   * Keeps one owned rule per wanted address, enabling it if it was disabled, and deletes the rest.
   * Returns the addresses left with a rule.
   */
  private async keepOwnedRules(
    path: string,
    onHost: HostRule[],
    wanted: ReadonlySet<string>,
    sync: RoutingSync
  ): Promise<Set<string>> {
    const covered = new Set<string>();
    for (const { address, owned, rule } of onHost) {
      const id = rule.id ?? rule.tag;
      if (!(owned && id)) {
        continue;
      }
      const rulePath = `${path}/${encodeURIComponent(id)}`;
      if (!wanted.has(address) || covered.has(address)) {
        await this.deleteIfPresent(rulePath);
        sync.deleted += 1;
        continue;
      }
      covered.add(address);
      if (rule.enabled !== true) {
        await this.call(rulePath, {
          body: this.ruleBody(address),
          method: "PUT",
        });
        sync.repaired += 1;
      }
    }
    return covered;
  }

  /**
   * Creates the Address's rule, recording a refusal as a problem rather than throwing. A duplicate
   * refusal is success when the rule it collided with is the one Cubby would make: another sync
   * (the outbox's or a Domain check's) created it first.
   */
  private async createRule(
    zoneId: string,
    address: string,
    sync: RoutingSync
  ): Promise<void> {
    if (address.length > ROUTING_LITERAL_MAX) {
      sync.problems.push(
        `${address} is longer than the ${ROUTING_LITERAL_MAX} characters a routing rule can match`
      );
      return;
    }
    try {
      await this.call(`/zones/${zoneId}/email/routing/rules`, {
        body: this.ruleBody(address),
        method: "POST",
      });
      sync.created += 1;
    } catch (error) {
      if (!(error instanceof CloudflareApiError)) {
        throw error;
      }
      if (error.code === DUPLICATE_RULE) {
        const rules = await this.listRules(zoneId);
        if (rules.some((rule) => routesAs(rule, address, this.workerName))) {
          return;
        }
      }
      sync.problems.push(
        `Cloudflare refused the routing rule for ${address}: ${error.message}`
      );
    }
  }

  /** The first item of a list endpoint's result that matches; a non-array result matches nothing. */
  private async findListed<T>(
    path: string,
    match: (item: T) => boolean
  ): Promise<T | undefined> {
    const result = await this.call<unknown>(path);
    return Array.isArray(result) ? (result as T[]).find(match) : undefined;
  }

  async createSendingSubdomain(
    plan: DomainPlan
  ): Promise<{ id: string; dkimSelector: string; returnPathDomain: string }> {
    interface Subdomain {
      tag: string;
      name?: string;
      dkim_selector?: string;
      return_path_domain?: string;
    }
    const path = `/zones/${plan.zoneId}/email/sending/subdomains`;
    const existing = await this.findListed<Subdomain>(
      path,
      (candidate) => candidate.name?.toLowerCase() === plan.name.toLowerCase()
    );
    const value =
      existing ??
      (await this.call<Subdomain>(path, {
        body: JSON.stringify({ name: plan.name }),
        method: "POST",
      }));
    return {
      dkimSelector: value.dkim_selector ?? "cf2024-1",
      id: value.tag,
      returnPathDomain: value.return_path_domain ?? `cf-bounce.${plan.name}`,
    };
  }

  verifySendingDns(plan: DomainPlan, subdomainId: string): Promise<Json> {
    return this.call(
      `/zones/${plan.zoneId}/email/sending/subdomains/${encodeURIComponent(subdomainId)}/dns`
    );
  }

  async createEventSubscription(plan: DomainPlan): Promise<{ id: string }> {
    if (!this.queueId) {
      throw new Error(
        "Email Sending event subscription requires cloudflare.sendEventsQueueId"
      );
    }
    const path = `/accounts/${this.accountId}/event_subscriptions/subscriptions`;
    const name = `cubby ${plan.name}`;
    const existing = await this.findListed<{ id: string; name?: string }>(
      path,
      (candidate) => candidate.name === name
    );
    if (existing) {
      return { id: existing.id };
    }
    return this.call(path, {
      body: JSON.stringify({
        destination: { queue_id: this.queueId, type: "queues.queue" },
        enabled: true,
        events: [
          "message.delivered",
          "message.deferred",
          "message.bounced",
          "message.failed",
          "message.rejected",
          "message.complained",
        ],
        name,
        source: {
          domain: plan.name,
          type: "email.sending",
          zone_id: plan.zoneId,
        },
      }),
      method: "POST",
    });
  }

  async createSrvRecord(
    plan: DomainPlan,
    planned: PlannedSrv
  ): Promise<DomainRecord> {
    const { content: target, name, port } = planned;
    const existing = await this.findListed<DomainRecord>(
      `/zones/${plan.zoneId}/dns_records?type=SRV&name=${encodeURIComponent(name)}`,
      (record) => srvMatches(record, planned)
    );
    return (
      existing ??
      this.call<DomainRecord>(`/zones/${plan.zoneId}/dns_records`, {
        // Cloudflare takes an SRV record's fields in `data` only; a `content` string is refused
        // with 9101 "weight is a required data field".
        body: JSON.stringify({
          data: { port, priority: 0, target, weight: 1 },
          name,
          type: "SRV",
        }),
        method: "POST",
      })
    );
  }

  async createWorkerRoute(
    plan: DomainPlan,
    pattern: string
  ): Promise<DomainRecord> {
    const existing = await this.findListed<WorkerRoute>(
      `/zones/${plan.zoneId}/workers/routes`,
      (candidate) =>
        candidate.pattern === pattern && candidate.script === this.workerName
    );
    const route =
      existing ??
      (await this.call<WorkerRoute>(`/zones/${plan.zoneId}/workers/routes`, {
        body: JSON.stringify({ pattern, script: this.workerName }),
        method: "POST",
      }));
    return {
      content: route.script ?? this.workerName,
      id: route.id,
      name: route.pattern ?? pattern,
      type: "WORKER_ROUTE",
    };
  }

  async createPlaceholderRecord(plan: DomainPlan): Promise<DomainRecord> {
    const comment = placeholderComment(this.workerName);
    const existing = await this.findListed<DomainRecord>(
      `/zones/${plan.zoneId}/dns_records?type=AAAA&name=${encodeURIComponent(plan.name)}`,
      (record) => placeholderDrift(record, this.workerName) === null
    );
    return (
      existing ??
      this.call<DomainRecord>(`/zones/${plan.zoneId}/dns_records`, {
        body: JSON.stringify({
          comment,
          content: PLACEHOLDER_CONTENT,
          name: plan.name,
          proxied: true,
          ttl: 1,
          type: "AAAA",
        }),
        method: "POST",
      })
    );
  }

  /**
   * The recorded placeholder as Cloudflare has it now, or null when it is gone. `remove` and
   * `check` act on what this returns, never on the recorded id alone.
   */
  private async placeholder(
    zoneId: string,
    id: string
  ): Promise<DomainRecord | null> {
    const response = await this.request(
      `/zones/${zoneId}/dns_records/${encodeURIComponent(id)}`
    );
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    const envelope =
      (await response.json()) as CloudflareEnvelope<DomainRecord>;
    if (!(response.ok && envelope.success)) {
      const error = envelope.errors?.[0];
      throw new CloudflareApiError(
        error?.code ?? response.status,
        error?.message ?? "request failed",
        response.status
      );
    }
    return envelope.result;
  }

  /**
   * The recorded placeholder's state as warnings: gone, changed, or with an address record now beside
   * it. A warning never degrades the Domain, since only the discovery route depends on the record.
   */
  private async checkPlaceholder(
    domain: DomainView,
    id: string
  ): Promise<string[]> {
    let atName: DomainRecord[];
    try {
      atName = await this.call<DomainRecord[]>(
        `/zones/${domain.zoneId}/dns_records?name=${encodeURIComponent(domain.name)}`
      );
    } catch (error) {
      return [
        `The .well-known/jmap placeholder record for ${domain.name} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      ];
    }
    const record = atName.find((item) => item.id === id);
    const drift =
      record === undefined ? null : placeholderDrift(record, this.workerName);
    if (record === undefined || drift !== null) {
      return [
        `The .well-known/jmap placeholder record for ${domain.name} is ${record === undefined ? "missing" : `changed: ${drift}`}; rerun domain add --apply`,
      ];
    }
    const beside = atName.filter(
      (item) => item.id !== id && (item.type === "A" || item.type === "AAAA")
    );
    return beside.length > 0
      ? [
          `${domain.name} now has its own ${beside.map((item) => `${item.type} ${item.content}`).join(", ")} beside the .well-known/jmap placeholder AAAA 100::; delete the placeholder (record ${id}) so its traffic is not split`,
        ]
      : [];
  }

  /**
   * A recorded discovery SRV record or Worker route that is gone or unreadable, as a warning: mail
   * flows without it, so it never degrades the Domain or stops sending (ADR 0045). A rerun of
   * apply makes a missing one again.
   */
  private async checkDiscovery(
    domain: DomainView,
    id: string,
    route: boolean,
    name: string
  ): Promise<string[]> {
    const response = await this.request(
      route
        ? `/zones/${domain.zoneId}/workers/routes/${encodeURIComponent(id)}`
        : `/zones/${domain.zoneId}/dns_records/${encodeURIComponent(id)}`
    );
    await response.body?.cancel();
    if (response.ok) {
      return [];
    }
    return [
      response.status === 404
        ? `${name} (${route ? "Worker route" : "SRV"} ${id}) is missing; rerun domain add --apply`
        : `${name} (${route ? "Worker route" : "SRV"} ${id}) could not be read: HTTP ${response.status}`,
    ];
  }

  /** Deletes the placeholder only while it is still the one Cubby made. */
  private async removePlaceholder(domain: DomainView, id: string) {
    const record = await this.placeholder(domain.zoneId, id);
    if (record !== null && placeholderDrift(record, this.workerName) === null) {
      await this.deleteIfPresent(
        `/zones/${domain.zoneId}/dns_records/${encodeURIComponent(id)}`
      );
    }
  }

  /** A `rules` Domain's check repairs its rules; an apex Domain's reads the catch-all. */
  private async checkRouting(
    domain: DomainView,
    addresses: () => readonly string[]
  ): Promise<void> {
    if (routingMode(domain) === "catchAll") {
      await this.checkCatchAll(domain);
      return;
    }
    const { problems } = await this.syncRoutingRules(
      { name: domain.name, zoneId: domain.zoneId },
      addresses
    );
    if (problems.length > 0) {
      throw new Error(problems.join("; "));
    }
  }

  private async checkCatchAll(domain: DomainView): Promise<void> {
    const catchAll = await this.call<{
      actions?: { type: string; value?: string[] }[];
      enabled?: boolean;
    }>(`/zones/${domain.zoneId}/email/routing/rules/catch_all`);
    const action = catchAll.actions?.[0];
    if (!(
      catchAll.enabled === true &&
      action?.type === "worker" &&
      action.value?.[0] === this.workerName
    )) {
      throw new Error("Catch-all no longer targets this Worker");
    }
  }

  async check(
    domain: DomainView,
    addresses: () => readonly string[]
  ): Promise<DomainCheck> {
    const effectiveStatus =
      domain.status === "degraded"
        ? domain.statusBeforeDegraded
        : domain.status;
    if (effectiveStatus !== "ready") {
      return {
        drift: `Provisioning is incomplete at ${effectiveStatus ?? domain.status}`,
        warnings: [],
      };
    }
    const warnings: Promise<string[]>[] = [];
    const checks: Promise<void>[] = [
      (async () => {
        const routing = await this.call<{
          enabled: boolean;
          status?: string;
        }>(`/zones/${domain.zoneId}/email/routing`);
        if (!(routing.enabled && routing.status === "ready")) {
          throw new Error("Email Routing is not ready");
        }
      })(),
      this.checkRouting(domain, addresses),
    ];
    if (domain.sendingSubdomainId) {
      checks.push(
        (async () => {
          await this.call(
            `/zones/${domain.zoneId}/email/sending/subdomains/${encodeURIComponent(domain.sendingSubdomainId as string)}/dns`
          );
        })()
      );
    } else {
      checks.push(Promise.reject(new Error("Sending subdomain is missing")));
    }
    if (domain.eventSubscriptionId) {
      checks.push(
        (async () => {
          await this.call(
            `/accounts/${this.accountId}/event_subscriptions/subscriptions/${encodeURIComponent(domain.eventSubscriptionId as string)}`
          );
        })()
      );
    } else {
      checks.push(Promise.reject(new Error("Event subscription is missing")));
    }
    for (const record of domain.createdRecords) {
      if (!(typeof record === "object" && record !== null)) {
        continue;
      }
      const id = (record as JsonObject).id;
      const type = (record as JsonObject).type;
      if (typeof id === "string" && type === "AAAA") {
        warnings.push(this.checkPlaceholder(domain, id));
      } else if (typeof id === "string") {
        warnings.push(
          this.checkDiscovery(
            domain,
            id,
            type === "WORKER_ROUTE",
            String((record as JsonObject).name)
          )
        );
      }
    }
    const results = await Promise.allSettled(checks);
    const failures = results.flatMap((result) =>
      result.status === "rejected"
        ? [
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason),
          ]
        : []
    );
    const warned = await Promise.all(warnings);
    return {
      drift: failures.length > 0 ? failures.join("; ") : null,
      warnings: warned.flat(),
    };
  }

  async remove(domain: DomainView): Promise<void> {
    await Promise.all(
      domain.createdRecords.map(async (record) => {
        const id =
          typeof record === "object" && record !== null
            ? (record as JsonObject).id
            : undefined;
        const type =
          typeof record === "object" && record !== null
            ? (record as JsonObject).type
            : undefined;
        if (typeof id === "string" && type === "AAAA") {
          await this.removePlaceholder(domain, id);
        } else if (typeof id === "string") {
          await this.deleteIfPresent(
            type === "WORKER_ROUTE"
              ? `/zones/${domain.zoneId}/workers/routes/${id}`
              : `/zones/${domain.zoneId}/dns_records/${id}`
          );
        }
      })
    );
    if (domain.eventSubscriptionId) {
      await this.deleteIfPresent(
        `/accounts/${this.accountId}/event_subscriptions/subscriptions/${domain.eventSubscriptionId}`
      );
    }
    if (domain.sendingSubdomainId) {
      await this.deleteIfPresent(
        `/zones/${domain.zoneId}/email/sending/subdomains/${domain.sendingSubdomainId}`
      );
    }
    if (routingMode(domain) === "rules") {
      // With no Addresses left, the sync deletes every rule Cubby owns on the hostname.
      await this.syncRoutingRules(
        { name: domain.name, zoneId: domain.zoneId },
        () => []
      );
    }
    // The catch-all and zone routing are reset only when the row records that Cubby changed them.
    if (stepDetail(domain, "routing-ready")?.wasConfigured === false) {
      await this.call(`/zones/${domain.zoneId}/email/routing/rules/catch_all`, {
        body: JSON.stringify({
          actions: [{ type: "drop" }],
          enabled: false,
          matchers: [{ type: "all" }],
        }),
        method: "PUT",
      });
    }
    const enabled = stepDetail(domain, "enable-routing");
    // DELETE disables Email Routing for the whole zone, so a Domain below the apex never calls it.
    if (enabled?.wasEnabled === false && enabled.subdomain === false) {
      await this.deleteIfPresent(`/zones/${domain.zoneId}/email/routing/dns`);
    }
  }
}

export const cloudflareClient = (
  env: Env,
  settings: Record<string, unknown>
): CloudflareAdminClient => {
  const accountId = settings["cloudflare.accountId"];
  const workerName = settings["cloudflare.workerName"];
  const queueId = settings["cloudflare.sendEventsQueueId"];
  if (
    !env.CLOUDFLARE_API_TOKEN ||
    typeof accountId !== "string" ||
    typeof workerName !== "string"
  ) {
    throw new Error(
      "Cloudflare provisioning requires CLOUDFLARE_API_TOKEN and cloudflare.accountId/cloudflare.workerName settings"
    );
  }
  return new CloudflareHttpAdminClient(
    env.CLOUDFLARE_API_TOKEN,
    accountId,
    workerName,
    typeof queueId === "string" ? queueId : undefined
  );
};

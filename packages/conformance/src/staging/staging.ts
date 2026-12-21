/* oxlint-disable no-await-in-loop -- the target is polled one request at a time */
// Tier 4: the suites against the deployed staging Worker instead of `wrangler dev`.
// The Operator's credential comes from the CLI profile (its tokenCommand reads a secret store) and is
// used only by the harness's own admin calls; the third-party suites get a run-scoped Operator app
// password, revoked at the end. Every test User is made for this run under one prefix,
// `ct-<time>-<random>-`, and erased at the end, even after a failure; what earlier runs left is swept
// when a run connects. Nothing here prints a credential.
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { USING } from "../seed";
import type { Fixtures, SeededUser } from "../seed";
import type { DevServer } from "../server";
import { ACCOUNT_BUDGETS } from "../smtp/smtp";
import { log } from "../suite";
import type { Mode } from "../suite";
import type { TlsFiles } from "../tls";
import { stagingCredential } from "./credential";
import { isStaleRunName, newRunPrefix } from "./names";

/** A deployed Worker reached as a test target, with the Operator credential and this run's prefix. */
export interface Staging {
  server: DevServer;
  /** The profile's Operator credential: the harness's own admin calls only, never a suite. */
  operatorToken: string;
  /**
   * The Operator app password minted for this run's suites (the Fastmail adapter makes Users with
   * it), labelled with the prefix and revoked by `cleanupStaging`.
   */
  suiteToken: { id: string; secret: string };
  domain: { id: string; name: string };
  /** `ct-<time>-<random>-`: every User, Account and app password this run makes starts with it. */
  prefix: string;
  /** What the sweep of earlier runs' leftovers retired, for the summary. */
  swept: string;
}

const PROFILE = process.env.CUBBY_STAGING_PROFILE ?? "staging";
/**
 * How long the end-of-run cleanup waits for the Directory to erase this run's Accounts. The suites
 * delete hundreds of Users as they go, and the Directory erases them one by one; on staging on
 * 2026-11-30 a run's last 14 were still queued after 5 minutes and gone shortly after, with no
 * erasure failing.
 */
const ERASE_TIMEOUT_MS = 900_000;
/**
 * How long a new Address's routing rule takes to route: mail sent to one 10 to 20 s after the rule
 * was made bounced, at 60 s and later it was delivered (measured on staging, 2026-10-15). Mail is
 * sent to the run's Users only after this, since a bounce counts against the sender.
 */
const ROUTING_SETTLE_MS = Number(
  process.env.CUBBY_STAGING_ROUTING_SETTLE_MS ?? 90_000
);
/** How long the probe waits for its own message to come back through Email Routing. */
const PROBE_RECEIVE_MS = 120_000;
/** The address the sandbox probe submits to; outside every Domain staging holds. */
const PROBE_OUTSIDE = "sandbox-probe@example.com";
const OUTSIDE_SANDBOX_REPLY =
  "550 5.7.1 Recipient outside the outbound sandbox (E_RECIPIENT_OUTSIDE_SANDBOX)";

/** A `DevServer` for a deployed Worker: requests trust the system CAs and there is nothing to stop. */
const deployedServer = (url: string): DevServer => {
  const { origin } = new URL(url);
  return {
    bootstrapToken: "",
    canonicalHost: new URL(url).host,
    logPath: "(none: a deployed Worker)",
    origin,
    request: (pathname, init = {}) => fetch(new URL(pathname, origin), init),
    stop: () => Promise.resolve(),
  };
};

/**
 * The trust a suite gets against a deployed Worker: the system CA bundle (Node's own roots stay
 * trusted too), in place of the harness CA. Only `caPath` is used by the suites that run there.
 */
export const systemTrust = (): TlsFiles => {
  const caPath = [
    process.env.SSL_CERT_FILE,
    "/etc/ssl/cert.pem",
    "/etc/ssl/certs/ca-certificates.crt",
  ].find((file) => file !== undefined && existsSync(file));
  if (caPath === undefined) {
    throw new Error(
      "No system CA bundle found; set SSL_CERT_FILE to one for the staging target"
    );
  }
  return { ca: "", caPath, certPath: "", keyPath: "" };
};

/**
 * The test deployment's placement (docs/ops/test-deployment.md): every object in Western Europe. A
 * User made with no hint is placed where its first request enters Cloudflare, which on 2026-10-27
 * was 8 colos.
 */
const STAGING_LOCATION_HINT = "weur";

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Waits before each resend of a request that failed below HTTP (`send`). */
const BACKOFF_MS = [1000, 2000, 4000];
/** Fetch error codes of a connection that never opened, so the request never left. */
const UNOPENED = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
]);

/**
 * Sends a request and reads its body. A failure below HTTP (on staging on 2026-10-27: refused,
 * closed and reset connections, truncated bodies) is retried after each of `BACKOFF_MS`: always
 * when the connection never opened, and otherwise only when `resend` says repeating the request
 * changes nothing.
 */
const send = async (
  request: () => Promise<Response>,
  resend: boolean
): Promise<{ response: Response; text: string }> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await request();
      return { response, text: await response.text() };
    } catch (error) {
      const wait = BACKOFF_MS[attempt];
      const code = (error as { code?: unknown } | null)?.code;
      if (wait === undefined || !(resend || UNOPENED.has(String(code)))) {
        throw error;
      }
      log(`retrying in ${wait / 1000} s after ${messageOf(error)}`);
      await sleep(wait);
    }
  }
};

/**
 * One admin call as the Operator; the error names the route and status, never the credential. A
 * POST is resent only when it never left (`send`).
 */
const admin = async <T>(
  staging: Pick<Staging, "server" | "operatorToken">,
  method: string,
  pathname: string,
  body?: unknown
): Promise<T> => {
  const { response, text } = await send(
    () =>
      staging.server.request(pathname, {
        headers: {
          authorization: `Bearer ${staging.operatorToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    method !== "POST"
  );
  if (!response.ok) {
    throw new Error(
      `${method} ${pathname}: HTTP ${response.status} ${text.slice(0, 300)}`
    );
  }
  return (text === "" ? null : JSON.parse(text)) as T;
};

interface DomainRow {
  id: string;
  name: string;
  status: string;
  catchAllAccountId: string | null;
}

const chooseDomain = (domains: DomainRow[]): DomainRow => {
  const wanted = process.env.CUBBY_STAGING_DOMAIN?.toLowerCase();
  const ready = domains.filter((domain) => domain.status === "ready");
  const only = ready.length === 1 ? ready[0] : undefined;
  const chosen = wanted
    ? ready.find((domain) => domain.name.toLowerCase() === wanted)
    : only;
  if (!chosen) {
    throw new Error(
      wanted
        ? `staging has no ready Domain ${wanted}`
        : `staging has ${ready.length} ready Domains; set CUBBY_STAGING_DOMAIN`
    );
  }
  return chosen;
};

interface UserRow {
  id: string;
  isOperator: boolean;
  personalAccountId: string;
  primaryAddress: string;
}

interface AccountRow {
  id: string;
  name: string;
  disabled: boolean;
  eraseAfter: number | null;
  erasing: boolean;
}

/** One User or Shared Account of a run, with the Account whose erasure removes it. */
interface Ours {
  route: "users" | "accounts";
  id: string;
  label: string;
  account: AccountRow | undefined;
  operator: boolean;
}

/** Every User (by its lowercased Address) and Shared Account (by its name) `matches` accepts. */
const listMatching = async (
  target: Pick<Staging, "server" | "operatorToken">,
  matches: (name: string) => boolean
): Promise<Ours[]> => {
  const users = await admin<UserRow[]>(target, "GET", "/admin/users");
  const accounts = await admin<AccountRow[]>(target, "GET", "/admin/accounts");
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const personal = new Set(users.map((user) => user.personalAccountId));
  return [
    ...users
      .filter((user) => matches(user.primaryAddress.toLowerCase()))
      .map((user) => ({
        account: byId.get(user.personalAccountId),
        id: user.id,
        label: `User ${user.primaryAddress} (${user.id})`,
        operator: user.isOperator,
        route: "users" as const,
      })),
    ...accounts
      .filter((account) => !personal.has(account.id) && matches(account.name))
      .map((account) => ({
        account,
        id: account.id,
        label: `Account ${account.name} (${account.id})`,
        operator: false,
        route: "accounts" as const,
      })),
  ];
};

/** Every User and Shared Account this run made that still exists. */
const listOurs = (staging: Staging): Promise<Ours[]> =>
  listMatching(staging, (name) => name.startsWith(staging.prefix));

/** Within a minute: an erasure due later than that was asked for by something else. */
const ERASE_SOON_MS = 60_000;

/** Erased between the list and the call: nothing left to do. */
const isGone = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("HTTP 404");

/** What `retire` did with its rows. */
interface Retired {
  /** Deleted for erasure at once. */
  deleted: number;
  /** Already due for erasure: left as they are. */
  due: number;
  /** Labels of the rows whose delete failed. */
  failed: string[];
}

/**
 * Deletes, for erasure at once, each of `rows` not yet due for it: an enabled one, or one a suite
 * deleted with the default 30-day window, which is undeleted first. The delete after an undelete is
 * tried twice, since a failure there leaves the row enabled again. A failure is logged and left to
 * the next pass.
 */
const retire = async (
  target: Pick<Staging, "server" | "operatorToken">,
  rows: Ours[]
): Promise<Retired> => {
  const retired: Retired = { deleted: 0, due: 0, failed: [] };
  for (const { account, id, label, route } of rows) {
    const lateErasure =
      account?.disabled === true &&
      !account.erasing &&
      (account.eraseAfter ?? 0) > Date.now() + ERASE_SOON_MS;
    if (account?.disabled === true && !lateErasure) {
      retired.due += 1;
      continue;
    }
    const remove = () =>
      admin(target, "DELETE", `/admin/${route}/${id}`, { eraseAfterMs: 0 });
    try {
      if (lateErasure) {
        await admin(
          target,
          "POST",
          `/admin/accounts/${account.id}/undelete`,
          {}
        );
        await remove().catch((error: unknown) => {
          log(`cleanup: ${messageOf(error)}; deleting ${label} once more`);
          return remove();
        });
      } else {
        await remove();
      }
      retired.deleted += 1;
    } catch (error) {
      if (isGone(error)) {
        retired.due += 1;
      } else {
        log(`cleanup: ${label}: ${messageOf(error)}`);
        retired.failed.push(label);
      }
    }
  }
  return retired;
};

/** Revokes an app password; one already gone is not an error. */
const revoke = async (
  target: Pick<Staging, "server" | "operatorToken">,
  id: string
): Promise<void> => {
  try {
    await admin(target, "DELETE", `/admin/app-passwords/${id}`);
  } catch (error) {
    if (!isGone(error)) {
      throw error;
    }
  }
};

/** The Operator's User id: the Session names its User by primary Address. */
const operatorUserId = async (
  target: Pick<Staging, "server" | "operatorToken">
): Promise<string> => {
  const { response, text } = await send(
    () =>
      target.server.request("/.well-known/jmap", {
        headers: { authorization: `Bearer ${target.operatorToken}` },
      }),
    true
  );
  if (!response.ok) {
    throw new Error(`GET /.well-known/jmap: HTTP ${response.status}`);
  }
  const { username } = JSON.parse(text) as { username: string };
  const users = await admin<UserRow[]>(target, "GET", "/admin/users");
  const found = users.find(
    (user) => user.primaryAddress.toLowerCase() === username.toLowerCase()
  );
  if (!found?.isOperator) {
    throw new Error("the profile's credential is not an Operator's");
  }
  return found.id;
};

/**
 * Retires what runs that started more than six hours ago left behind (`isStaleRunName`): their
 * Users and Shared Accounts, deleted for erasure at once through the admin API, so erasure removes
 * their Addresses and routing rules, and their Operator app passwords. Never an Operator, a
 * Domain's catch-all Account, or a name not in the harness's exact shape; a matching name skipped
 * for either reason is logged. Returns a summary line counting what was done.
 */
export const sweepStale = async (
  target: Pick<Staging, "server" | "operatorToken">,
  operatorId: string,
  domains: Pick<DomainRow, "catchAllAccountId">[],
  now: number = Date.now()
): Promise<string> => {
  const catchAll = new Set(domains.map((domain) => domain.catchAllAccountId));
  const matching = await listMatching(target, (name) =>
    isStaleRunName(name, now)
  );
  const stale: Ours[] = [];
  for (const row of matching) {
    if (row.operator || catchAll.has(row.account?.id ?? null)) {
      log(
        `staging sweep: NOT retiring ${row.label}: it is ${row.operator ? "an Operator" : "a Domain's catch-all Account"}`
      );
    } else {
      log(`staging sweep: retiring ${row.label}, left by an earlier run`);
      stale.push(row);
    }
  }
  const retired = await retire(target, stale);
  const passwords = await admin<{ id: string; label: string }[]>(
    target,
    "GET",
    `/admin/app-passwords?userId=${encodeURIComponent(operatorId)}`
  );
  let revoked = 0;
  const unrevoked: string[] = [];
  for (const password of passwords) {
    if (!isStaleRunName(password.label, now)) {
      continue;
    }
    log(
      `staging sweep: revoking the Operator app password ${password.label}, left by an earlier run`
    );
    try {
      await revoke(target, password.id);
      revoked += 1;
    } catch (error) {
      log(`staging sweep: ${password.label}: ${messageOf(error)}`);
      unrevoked.push(password.label);
    }
  }
  const skipped = matching.length - stale.length;
  const failed = [...retired.failed, ...unrevoked];
  return [
    `sweep: retired ${retired.deleted} Users and Shared Accounts left by earlier runs`,
    retired.due > 0 ? `, ${retired.due} already being erased` : "",
    skipped > 0 ? `, skipped ${skipped} (Operator or catch-all)` : "",
    `; revoked ${revoked} Operator app passwords`,
    failed.length > 0 ? `; FAILED for ${failed.join(", ")}` : "",
  ].join("");
};

/**
 * Connects to the Worker the `staging` CLI profile names, as its Operator. Refuses a server that is
 * not `staging` or that runs without the outbound sandbox, which would let the suites' submissions
 * to arbitrary addresses leave. Then sweeps earlier runs' leftovers (`sweepStale`) and mints this
 * run's suite credential.
 */
export const connectStaging = async (): Promise<Staging> => {
  const credential = await stagingCredential(PROFILE, log);
  const target = {
    operatorToken: credential.token,
    server: deployedServer(credential.url),
  };
  const settings = await admin<Record<string, unknown>>(
    target,
    "GET",
    "/admin/settings"
  );
  if (settings["deployment.environment"] !== "staging") {
    throw new Error(
      `profile '${PROFILE}' reaches a ${String(settings["deployment.environment"])} server, not staging`
    );
  }
  if (settings["deployment.outboundRecipientScope"] !== "own-domains") {
    throw new Error(
      "staging runs without the outbound sandbox (deployment.outboundRecipientScope is not own-domains); refusing to submit mail through it"
    );
  }
  const domains = await admin<DomainRow[]>(target, "GET", "/admin/domains");
  const domain = chooseDomain(domains);
  const operatorId = await operatorUserId(target);
  const swept = await sweepStale(target, operatorId, domains);
  const prefix = newRunPrefix();
  const minted = await admin<{ id: string; secret: string }>(
    target,
    "POST",
    "/admin/app-passwords",
    { label: `${prefix}operator`, userId: operatorId }
  );
  return {
    ...target,
    domain: { id: domain.id, name: domain.name },
    prefix,
    suiteToken: { id: minted.id, secret: minted.secret },
    swept,
  };
};

interface CreatedUser {
  user: { id: string };
  account: { id: string };
}

/** A User with a Personal Account and Address, an app password and an Identity for the Address. */
const createUser = async (
  staging: Staging,
  local: string,
  displayName: string
): Promise<SeededUser> => {
  const address = `${staging.prefix}${local}@${staging.domain.name}`;
  const created = await admin<CreatedUser>(staging, "POST", "/admin/users", {
    address,
    displayName,
    locationHint: STAGING_LOCATION_HINT,
  });
  const { secret } = await admin<{ secret: string }>(
    staging,
    "POST",
    "/admin/app-passwords",
    { label: "conformance", userId: created.user.id }
  );
  return {
    accountId: created.account.id,
    address,
    appPassword: secret,
    userId: created.user.id,
  };
};

/**
 * Runs the Domain check, which syncs its Address routing rules in place, so the rules of Users just
 * made exist before a suite sends them mail. A Domain the check leaves other than `ready` stops the
 * run.
 */
const syncRouting = async (staging: Staging): Promise<void> => {
  const checked = await admin<{ status: string; lastError: unknown }>(
    staging,
    "POST",
    `/admin/domains/${staging.domain.id}/check`,
    {}
  );
  if (checked.status !== "ready") {
    throw new Error(
      `${staging.domain.name} is ${checked.status} after its check: ${JSON.stringify(checked.lastError)}`
    );
  }
};

/**
 * The staging counterpart of `seedFixtures`: a primary and a secondary User and a Shared Account
 * the primary User holds a `member` Grant on, all named for this run and mode. The Users' send
 * budgets are raised before any suite uses them, so their Accounts read them when first placed.
 * Raised later, by the smtp suite's own PATCH after jmapio and fastmail had used the Accounts, the
 * Directory's outbox pushed them 9 to 13 s into the suite on 2026-12-18 to 20, and the
 * recipient-cap transcript met the default burst of 20 a minute.
 */
const provisionMode = async (
  staging: Staging,
  mode: Mode
): Promise<Fixtures> => {
  const primary = await createUser(staging, `${mode}-a`, "Primary");
  const secondary = await createUser(staging, `${mode}-b`, "Secondary");
  for (const user of [primary, secondary]) {
    await admin(
      staging,
      "PATCH",
      `/admin/accounts/${user.accountId}`,
      ACCOUNT_BUDGETS
    );
  }
  const shared = await admin<{ id: string }>(
    staging,
    "POST",
    "/admin/accounts",
    { displayName: "Shared", name: `${staging.prefix}${mode}-shared` }
  );
  await admin(staging, "POST", "/admin/grants", {
    accountId: shared.id,
    role: "member",
    userId: primary.userId,
  });
  return {
    addressPrefix: `${staging.prefix}${mode}-`,
    domain: staging.domain.name,
    eraseAfterMs: 0,
    locationHint: STAGING_LOCATION_HINT,
    operator: { appPassword: staging.suiteToken.secret },
    primary,
    secondary,
    sharedAccountId: shared.id,
  };
};

/** One JMAP request as `user`; returns the method responses. */
const jmap = async (
  staging: Staging,
  user: SeededUser,
  methodCalls: unknown[]
): Promise<[string, Record<string, unknown>, string][]> => {
  const response = await staging.server.request("/jmap/api", {
    body: JSON.stringify({ methodCalls, using: USING }),
    headers: {
      authorization: `Bearer ${user.appPassword}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`JMAP: HTTP ${response.status} ${text.slice(0, 300)}`);
  }
  return (
    JSON.parse(text) as {
      methodResponses: [string, Record<string, unknown>, string][];
    }
  ).methodResponses;
};

interface DeliveryStatus {
  delivered: string;
  smtpReply: string;
}

/** Polls the Submission until every recipient has an outcome other than `queued` without a reply. */
const settledSubmission = async (
  staging: Staging,
  user: SeededUser,
  submissionId: string
): Promise<Record<string, DeliveryStatus>> => {
  const deadline = Date.now() + 60_000;
  let status: Record<string, DeliveryStatus> = {};
  while (Date.now() < deadline) {
    const [[, got]] = (await jmap(staging, user, [
      [
        "EmailSubmission/get",
        { accountId: user.accountId, ids: [submissionId] },
        "0",
      ],
    ])) as [
      [
        string,
        { list: { deliveryStatus: Record<string, DeliveryStatus> | null }[] },
        string,
      ],
    ];
    status = got.list[0]?.deliveryStatus ?? {};
    if (
      Object.keys(status).length === 2 &&
      Object.values(status).every((entry) => entry.smtpReply !== "")
    ) {
      return status;
    }
    await Bun.sleep(1000);
  }
  return status;
};

/**
 * Waits for a received message with `subject` anywhere in the User's Account (the draft, which keeps
 * `$draft`, is left out); true once it is there.
 */
const received = async (
  staging: Staging,
  user: SeededUser,
  subject: string
): Promise<boolean> => {
  const deadline = Date.now() + PROBE_RECEIVE_MS;
  while (Date.now() < deadline) {
    const [[, got]] = (await jmap(staging, user, [
      [
        "Email/query",
        {
          accountId: user.accountId,
          filter: { notKeyword: "$draft", subject },
        },
        "0",
      ],
    ])) as [[string, { ids: string[] }, string]];
    if (got.ids.length > 0) {
      return true;
    }
    await Bun.sleep(2000);
  }
  return false;
};

/**
 * Proves the outbound sandbox on the live Worker before any suite runs. A probe User submits one
 * message to an address at example.com and to itself: the first must be refused before any send
 * (`delivered: "no"`, `E_RECIPIENT_OUTSIDE_SANDBOX`, no provider attempt), the second must be
 * accepted and come back through Email Routing, which also shows that a new Address's routing rule
 * works. Throws, ending the run before any suite, when the sandbox lets the outside recipient through
 * or the copy does not come back.
 */
const proveSandbox = async (
  staging: Staging,
  probe: SeededUser
): Promise<string> => {
  const subject = `cubby outbound sandbox probe ${staging.prefix}`;
  const responses = await jmap(staging, probe, [
    [
      "Mailbox/query",
      { accountId: probe.accountId, filter: { role: "drafts" } },
      "m",
    ],
    ["Identity/get", { accountId: probe.accountId }, "i"],
  ]);
  const mailboxId = (responses[0]?.[1].ids as string[] | undefined)?.[0];
  const identityId = (
    responses[1]?.[1].list as { id: string }[] | undefined
  )?.[0]?.id;
  // A Mailbox id cannot be result-referenced inside a map key, so the draft comes in a second request.
  const draft = await jmap(staging, probe, [
    [
      "Email/set",
      {
        accountId: probe.accountId,
        create: {
          draft: {
            bodyValues: {
              "1": { value: "This message checks the outbound sandbox." },
            },
            from: [{ email: probe.address }],
            keywords: { $draft: true },
            mailboxIds: { [mailboxId ?? ""]: true },
            subject,
            textBody: [{ partId: "1", type: "text/plain" }],
            to: [{ email: PROBE_OUTSIDE }, { email: probe.address }],
          },
        },
      },
      "e",
    ],
    [
      "EmailSubmission/set",
      {
        accountId: probe.accountId,
        create: {
          send: {
            emailId: "#draft",
            envelope: {
              mailFrom: { email: probe.address },
              rcptTo: [{ email: PROBE_OUTSIDE }, { email: probe.address }],
            },
            identityId,
          },
        },
      },
      "s",
    ],
  ]);
  const submissionId = (
    draft[1]?.[1].created as Record<string, { id: string }> | undefined
  )?.send?.id;
  if (!submissionId) {
    throw new Error(
      `sandbox probe: the submission was not created: ${JSON.stringify(draft.map(([name, args]) => [name, args.notCreated ?? null]))}`
    );
  }
  const status = await settledSubmission(staging, probe, submissionId);
  const outside = status[PROBE_OUTSIDE];
  if (
    outside?.delivered !== "no" ||
    outside.smtpReply !== OUTSIDE_SANDBOX_REPLY
  ) {
    throw new Error(
      `sandbox probe: ${PROBE_OUTSIDE} was not refused by the outbound sandbox: ${JSON.stringify(outside ?? null)}; stopping before any suite`
    );
  }
  // A self-copy that does not come back means new routing rules do not route: every suite's
  // delivery test would fail, with less obvious errors, so the run stops here instead.
  if (!(await received(staging, probe, subject))) {
    throw new Error(
      `sandbox probe: the copy to ${probe.address} was not received back through Email Routing within ${PROBE_RECEIVE_MS / 1000} s; the run's routing rules do not route, stopping before any suite`
    );
  }
  return `outbound sandbox: ${PROBE_OUTSIDE} refused (${outside.smtpReply}, no provider attempt); ${probe.address} ${status[probe.address]?.smtpReply ?? "?"} and received back through Email Routing`;
};

/** A run's Users, made before any suite: each mode's fixtures, and the sandbox probe's report. */
export interface StagingRun {
  fixtures: Map<Mode, Fixtures>;
  probe: string;
}

/**
 * Makes every User the run needs up front, so their routing rules settle once: each mode's fixtures
 * and the sandbox probe User. Then syncs the Domain's rules, waits for them to route, and proves the
 * outbound sandbox (`proveSandbox`), which throws before any suite runs when it does not hold.
 */
export const prepareStaging = async (
  staging: Staging,
  modes: Mode[]
): Promise<StagingRun> => {
  const fixtures = new Map<Mode, Fixtures>();
  for (const mode of modes) {
    fixtures.set(mode, await provisionMode(staging, mode));
  }
  const probe = await createUser(staging, "probe", "Sandbox probe");
  await syncRouting(staging);
  log(
    `staging: waiting ${ROUTING_SETTLE_MS / 1000} s for the new routing rules to route`
  );
  await Bun.sleep(ROUTING_SETTLE_MS);
  return { fixtures, probe: await proveSandbox(staging, probe) };
};

/**
 * The end of a staging run, after a failure too: revokes the suites' Operator app password, retires
 * what is left, waits for the Directory to erase every User and Account of this run (their
 * Addresses and routing rules go with them), then syncs the Domain's rules once more. Returns what
 * is still there, empty when the cleanup is done.
 */
export const cleanupStaging = async (staging: Staging): Promise<string[]> => {
  const revoked = await revoke(staging, staging.suiteToken.id)
    .then(() => true)
    .catch((error: unknown) => {
      log(
        `cleanup: revoking the suites' app password: ${error instanceof Error ? error.message : String(error)}`
      );
      return false;
    });
  let left = await listOurs(staging);
  await retire(staging, left);
  const deadline = Date.now() + ERASE_TIMEOUT_MS;
  left = await listOurs(staging);
  while (left.length > 0 && Date.now() < deadline) {
    await Bun.sleep(5000);
    await retire(staging, left);
    left = await listOurs(staging);
  }
  const listed = await admin<{ address: string }[]>(
    staging,
    "GET",
    `/admin/addresses?domainId=${encodeURIComponent(staging.domain.id)}`
  );
  const addresses = listed.filter((row) =>
    row.address.toLowerCase().startsWith(staging.prefix)
  );
  await syncRouting(staging).catch((error: unknown) => {
    log(
      `cleanup: routing sync: ${error instanceof Error ? error.message : String(error)}`
    );
  });
  return [
    ...(revoked ? [] : [`Operator app password ${staging.prefix}operator`]),
    ...left.map((row) => row.label),
    ...addresses.map((row) => `Address ${row.address}`),
  ];
};

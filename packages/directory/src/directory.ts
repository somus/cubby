// The Directory store: every operation is one synchronous transaction over a Db.
// Secrets arrive already hashed (see ./crypto.ts): WebCrypto is async and a transaction must not await,
// so the Directory DO hashes first and then calls in here.
import { isPermission, sendOnly } from "@cubby/model";
import type { Permission, Role } from "@cubby/model";
import {
  Forbidden,
  InvalidArguments,
  NotFound,
  RateLimit,
  Result,
} from "@cubby/result";
import { inTransaction } from "@cubby/sql";
import type { Db, SqlValue } from "@cubby/sql";

import { Conflict } from "./errors";
import type { ConflictReason } from "./errors";
import { randomId } from "./ids";
import {
  normalizeAddress,
  normalizeDomain,
  normalizeLoginName,
} from "./normalize";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SESSION_IDLE = 30 * DAY;
const WS_TICKET_TTL = 60_000;
const OUTBOUND_TTL = 14 * DAY;
const IDEMPOTENCY_TTL = DAY;
const AUDIT_TTL = 365 * DAY;
const SEND_COUNTER_DAYS = 7;
const TRACE_MAX = DAY;
const DEFAULT_GRANT_CAP = 200;
const DEFAULT_ERASURE_DAYS = 30;
const MAX_AUDIT_PAGE = 1000;

/** Setting keys the Directory itself reads, with their defaults. */
const SETTING_KEYS = {
  defaultLocationHint: "placement.defaultLocationHint",
  erasureDays: "retention.erasureDays",
  grantsPerAccount: "grants.maxPerAccount",
  grantsPerUser: "grants.maxPerUser",
  principalsVisibility: "principals.visibility",
} as const;

/**
 * Which Users each User sees as Principals (`principals.visibility`, ADR 0031): every User, those
 * with a Primary Address on a Domain where the viewer's Personal Account has an Address, or none.
 * Under each, the viewer also sees every Principal they reach (`DirectoryStore.visiblePrincipals`).
 */
export const PRINCIPAL_VISIBILITIES = ["all", "domain", "none"] as const;
type PrincipalVisibility = (typeof PRINCIPAL_VISIBILITIES)[number];
const DEFAULT_PRINCIPAL_VISIBILITY: PrincipalVisibility = "domain";

export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };
export type JsonObject = Record<string, Json>;

export type UserKind = "human" | "agent";
export type AccountKind = "personal" | "shared";
export type DomainStatus =
  | "planned"
  | "routing"
  | "routed"
  | "sending"
  | "ready"
  | "degraded"
  | "removing";
export type SendScope = "domain" | "server";

export interface SendReservation {
  scope: SendScope;
  key: string;
  count: number;
  limit: number;
}

/**
 * Statuses at which new Addresses may be created on a Domain. A degraded Domain is judged by the
 * status it had before it degraded.
 */
const ADDRESSABLE: ReadonlySet<DomainStatus> = new Set([
  "routed",
  "sending",
  "ready",
]);

/** Statuses a reconcile may degrade; the Domain returns to the stored status when the drift clears. */
const DEGRADABLE: ReadonlySet<DomainStatus> = ADDRESSABLE;

/**
 * Allowed status moves; a step may also repeat its own status when it resumes. From `degraded` the
 * moves are those of the stored status before it degraded, plus that status itself.
 */
const TRANSITIONS: Record<DomainStatus, readonly DomainStatus[]> = {
  degraded: [],
  planned: ["routing", "removing"],
  ready: ["sending", "degraded", "removing"],
  removing: [],
  routed: ["sending", "degraded", "removing"],
  routing: ["routed", "removing"],
  sending: ["ready", "degraded", "removing"],
};

/** The status that decides what a Domain may do: the stored one while degraded. */
const effectiveStatus = (row: {
  status: DomainStatus;
  statusBeforeDegraded: DomainStatus | null;
}): DomainStatus =>
  row.status === "degraded" && row.statusBeforeDegraded !== null
    ? row.statusBeforeDegraded
    : row.status;

const canMove = (
  row: { status: DomainStatus; statusBeforeDegraded: DomainStatus | null },
  target: DomainStatus
): boolean => {
  if (target === row.status) {
    return true;
  }
  const from = effectiveStatus(row);
  return target === from || TRANSITIONS[from].includes(target);
};

export interface DirectoryOptions {
  /** Clock in epoch milliseconds; injected so tests are deterministic. */
  now?: () => number;
  /** Id generator; random 128-bit base32 by default. */
  newId?: () => string;
}

export interface UserView {
  id: string;
  kind: UserKind;
  isOperator: boolean;
  displayName: string;
  externalIdentity: string;
  personalAccountId: string;
  /** The Session `username` and the Basic login name. */
  primaryAddress: string;
  createdAt: number;
  /** True while the Personal Account is soft-deleted. */
  disabled: boolean;
}

/** A User as JMAP Sharing names them (RFC 9670 Principal), seen by one viewer. */
export interface PrincipalView {
  /** The Principal id: the User's Personal Account id (ADR 0031). */
  id: string;
  /** The User's display name, or their Primary Address when they have none. */
  name: string;
  /** The User's ACL identifier (RFC 4314 §2): their Primary Address, lowercased. */
  email: string;
  /** The display name of the User's Personal Account. */
  accountName: string;
  /** The Personal Account's `timeZone` setting, or null when it has none. */
  timeZone: string | null;
  /**
   * The User's Primary Address is on a Domain where the viewer's Personal Account has an Address:
   * `principals.visibility` and `availability.default` `domain` read the same (ADR 0031).
   */
  sameDomain: boolean;
}

/**
 * One Grant on an Account with who holds it, as a member of the Account reads it (JMAP Grant/get,
 * IMAP GETACL; ADR 0069).
 */
export interface GrantHolder {
  /** The Grant's id; null for a Personal Account owner's implicit admin Grant, which is not stored. */
  id: string | null;
  /** The holder's Principal: their Personal Account id. */
  principalId: string;
  /** Their ACL identifier: their Primary Address, lowercased, as `PrincipalView.email`. */
  email: string;
  /** Their display name, or their Primary Address when they have none. */
  name: string;
  role: Role;
}

/** What names an Account a User reaches in IMAP's shared namespaces (ADR 0038). */
export interface ImapAccountName {
  accountId: string;
  kind: AccountKind;
  /** The Account's name, a Shared Account's label when it has no Address. */
  name: string;
  /**
   * Another User's Personal Account: its owner's ACL identifier. A Shared Account: its oldest
   * Address, or null without one.
   */
  address: string | null;
}

/**
 * Where an Account's Durable Object was first used from (ADR 0013,
 * docs/adr/0013-durable-object-placement.md).
 */
export interface AccountPlacement {
  /** Epoch ms of the first use; for Accounts older than placement tracking, their creation. */
  at: number;
  /** The Cloudflare colo the creating request entered at (`request.cf.colo`); null when unknown. */
  colo: string | null;
  /** The client's continent from the same request; null when unknown. */
  continent: string | null;
  /** What made the first use: `login`, `jmap`, `upload`, `eventSource`, `delivery`, `admin`, `move`, or `unrecorded`. */
  via: string;
}

export interface AccountView {
  id: string;
  kind: AccountKind;
  ownerUserId: string | null;
  name: string;
  displayName: string;
  createdAt: number;
  locationHint: string | null;
  settings: JsonObject;
  traceUntil: number | null;
  disabled: boolean;
  eraseAfter: number | null;
  hold: boolean;
  /** Erasure has begun; hold and undelete are refused from then on. */
  erasing: boolean;
  usageBytes: number;
  usageUpdatedAt: number | null;
  /** The Account's Durable Object is named by its id at 0, by `<id>-g<generation>` after a move. */
  generation: number;
  /** Null until the Account's Durable Object is first used. */
  placement: AccountPlacement | null;
}

export interface DomainView {
  id: string;
  name: string;
  zoneId: string;
  status: DomainStatus;
  /** The status a degraded Domain returns to when its drift clears; null unless degraded. */
  statusBeforeDegraded: DomainStatus | null;
  stepResults: JsonObject;
  createdRecords: Json[];
  sendingSubdomainId: string | null;
  dkimSelector: string | null;
  returnPathDomain: string | null;
  eventSubscriptionId: string | null;
  catchAllAccountId: string | null;
  lastCheckedAt: number | null;
  lastError: string | null;
  createdAt: number;
}

export interface AddressView {
  address: string;
  localPart: string;
  domainId: string;
  accountId: string;
  createdAt: number;
}

export interface GrantView {
  /** Null for the owner's implicit admin Grant, which is not stored. */
  id: string | null;
  userId: string;
  accountId: string;
  role: Role;
  implicit: boolean;
}

/**
 * What an app password keeps of its User's rights (ADR 0056, ADR 0065), fixed when it is created:
 * `readOnly` makes each Role it reaches a reader's and each Object share a read; `accountIds`, when
 * not null, are the only Accounts it reaches; and `allow`, when not null, the only Permissions it
 * holds. It only ever takes rights away.
 */
export interface AppPasswordScope {
  readOnly: boolean;
  accountIds: string[] | null;
  allow: Permission[] | null;
}

/** The most Accounts one app password's scope names. */
const MAX_SCOPE_ACCOUNTS = 100;

/** The scope of an app password that keeps every right of its User. */
const UNSCOPED: AppPasswordScope = {
  accountIds: null,
  allow: null,
  readOnly: false,
};

export interface AppPasswordView extends AppPasswordScope {
  id: string;
  userId: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** A stored `accountIdsJson`. */
const storedAccountIds = (json: string | null): string[] | null =>
  json === null ? null : (JSON.parse(json) as string[]);

/**
 * A stored `allowJson`: the Permissions this build knows. A name it does not know grants nothing,
 * and a value it cannot read grants none, so a restricted password never holds more than it says.
 */
const storedAllow = (json: string | null): Permission[] | null => {
  if (json === null) {
    return null;
  }
  try {
    const names: unknown = JSON.parse(json);
    return Array.isArray(names) ? names.filter(isPermission) : [];
  } catch {
    return [];
  }
};

/** An app password row's scope; null when it keeps every right of its User. */
export const appPasswordScope = (row: {
  readOnly: number;
  accountIdsJson: string | null;
  allowJson: string | null;
}): AppPasswordScope | null =>
  row.readOnly === 0 && row.accountIdsJson === null && row.allowJson === null
    ? null
    : {
        accountIds: storedAccountIds(row.accountIdsJson),
        allow: storedAllow(row.allowJson),
        readOnly: row.readOnly === 1,
      };

/**
 * A User's reach as a scoped app password has it: only the scope's Accounts, each Role a
 * reader's when it is read only. Object shares keep their kinds; the Account caps their rights.
 * A restricted password keeps its Roles: its Permissions cap them on every route (ADR 0065).
 */
export const scopedReach = (
  scope: AppPasswordScope | null,
  roles: Record<string, Role>,
  shares: Record<string, ShareEdge>
): { roles: Record<string, Role>; shares: Record<string, ShareEdge> } => {
  if (scope === null) {
    return { roles, shares };
  }
  const { accountIds, readOnly } = scope;
  const kept = ([id]: [string, unknown]): boolean =>
    accountIds === null || accountIds.includes(id);
  return {
    roles: Object.fromEntries(
      Object.entries(roles)
        .filter(kept)
        .map(([id, role]) => [id, readOnly ? "reader" : role])
    ),
    shares: Object.fromEntries(Object.entries(shares).filter(kept)),
  };
};

export interface VerifiedCredential {
  kind: "appPassword" | "sessionToken";
  user: UserView;
  /**
   * Grants on enabled Accounts, including the implicit admin Grant on the Personal Account, as the
   * app password's scope leaves them.
   */
  grants: GrantView[];
  /** Account id to Role, from `grants`. */
  roles: Record<string, Role>;
  /** Enabled Accounts the User reaches by Object shares (`shareEdgesForUser`), by id, in scope. */
  shares: Record<string, ShareEdge>;
  /** The app password's scope; null for an unscoped one and for a session token. */
  scope: AppPasswordScope | null;
  /** The app password's label; null for a session token. */
  label: string | null;
}

/** A User's reach of one Account by Object shares (ADR 0031): the kinds shared, and whether they are subscribed. */
export interface ShareEdge {
  kinds: string[];
  subscribed: boolean;
}

/** One share change made on an Account, as `recentShares` lists it from the audit log. */
export interface RecentShare {
  time: number;
  accountId: string;
  /** The audit row's `after`: the collection, the Principal, the letters and the credential. */
  change: Json | undefined;
}

/** How to reach an Account's object: its generation, hint and whether it was ever used. */
export interface AccountRoute {
  generation: number;
  locationHint: string | null;
  placed: boolean;
}

export interface RecipientHit extends AccountRoute {
  accountId: string;
  /** True when no Address matched and the Domain's Catch-all took the message. */
  catchAll: boolean;
  usageBytes: number;
  settings: JsonObject;
}

export interface ShareTokenView {
  token: string;
  accountId: string;
  shareId: string;
  expiresAt: number;
}

export interface OutboundHit {
  accountId: string;
  submissionId: string;
  recipients: string[];
}

export interface AuditEntry {
  actorUserId: string | null;
  action: string;
  resourceType: string;
  resourceId: string;
  before?: Json | undefined;
  after?: Json | undefined;
  requestId?: string | undefined;
  clientIp?: string | undefined;
}

/** Who did what to which resource, for `withAudit`. */
export interface AuditContext {
  actorUserId: string | null;
  action: string;
  resourceType: string;
  /** May be left empty when the write creates the resource; the callback then supplies it. */
  resourceId: string;
  requestId?: string | undefined;
  clientIp?: string | undefined;
}

/** What a `withAudit` callback returns: its value and the snapshots to record. */
export interface Audited<T> {
  value: T;
  before?: Json | undefined;
  after?: Json | undefined;
  /** Overrides the context's resourceId, for writes that create the resource. */
  resourceId?: string | undefined;
}

export interface AuditRow extends AuditEntry {
  id: number;
  time: number;
}

export interface AuditFilter {
  actorUserId?: string | undefined;
  action?: string | undefined;
  resourceType?: string | undefined;
  resourceId?: string | undefined;
  /** Inclusive lower bound on `time`. */
  since?: number | undefined;
  /** Exclusive upper bound on `time`. */
  until?: number | undefined;
  /** Return rows with an id below this, for paging newest first. */
  beforeId?: number | undefined;
  limit?: number | undefined;
}

export interface IdempotentResponse {
  status: number;
  body: string;
}

export interface WorkerVersionView {
  workerVersionId: string;
  schemaVersion: number;
  deployedAt: number;
}

export interface PruneCounts {
  sessionTokens: number;
  wsTickets: number;
  shareTokens: number;
  outbound: number;
  idempotencyKeys: number;
  audit: number;
  sendCounters: number;
}

interface UserRow {
  id: string;
  kind: UserKind;
  isOperator: number;
  displayName: string;
  externalIdentity: string;
  personalAccountId: string;
  primaryAddress: string;
  createdAt: number;
  disabled: number;
}

interface AccountRow {
  id: string;
  kind: AccountKind;
  ownerUserId: string | null;
  name: string;
  displayName: string;
  createdAt: number;
  locationHint: string | null;
  settingsJson: string;
  traceUntil: number | null;
  disabled: number;
  eraseAfter: number | null;
  removedGrantsJson: string | null;
  hold: number;
  erasing: number;
  usageBytes: number;
  usageUpdatedAt: number | null;
  generation: number;
  placedAt: number | null;
  placedColo: string | null;
  placedContinent: string | null;
  placedVia: string | null;
}

interface DomainRow {
  id: string;
  name: string;
  zoneId: string;
  status: DomainStatus;
  statusBeforeDegraded: DomainStatus | null;
  stepResultsJson: string;
  createdRecordsJson: string;
  sendingSubdomainId: string | null;
  dkimSelector: string | null;
  returnPathDomain: string | null;
  eventSubscriptionId: string | null;
  catchAllAccountId: string | null;
  lastCheckedAt: number | null;
  lastError: string | null;
  createdAt: number;
}

interface GrantRow {
  id: string;
  userId: string;
  accountId: string;
  role: Role;
}

interface RemovedGrant {
  userId: string;
  accountId: string;
  role: Role;
}

const USER_SELECT = `SELECT u.*, a.disabled AS disabled FROM users u
  JOIN accounts a ON a.id = u.personalAccountId`;

const parseObject = (text: string | null): JsonObject => {
  const value: unknown = text === null ? {} : JSON.parse(text);
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
};

const parseJson = (text: string | null): Json | undefined =>
  text === null ? undefined : (JSON.parse(text) as Json);

/** The Domain part of an Address, lowercased. */
const domainOf = (address: string): string =>
  address.slice(address.lastIndexOf("@") + 1).toLowerCase();

/**
 * A User's ACL identifier (RFC 4314 §2): their Primary Address, lowercased, the name Basic accepts
 * at login. JMAP shows it as `Principal.email`; IMAP GETACL prints it.
 */
const aclIdentifier = (primaryAddress: string): string =>
  primaryAddress.toLowerCase();

const toUser = (row: UserRow): UserView => ({
  createdAt: row.createdAt,
  disabled: row.disabled === 1,
  displayName: row.displayName,
  externalIdentity: row.externalIdentity,
  id: row.id,
  isOperator: row.isOperator === 1,
  kind: row.kind,
  personalAccountId: row.personalAccountId,
  primaryAddress: row.primaryAddress,
});

/** Whether the Account's object has been used: it has a first-use record. */
const isPlaced = (row: AccountRow): boolean =>
  row.placedAt !== null && row.placedAt !== undefined;

const toAccount = (row: AccountRow): AccountView => ({
  createdAt: row.createdAt,
  disabled: row.disabled === 1,
  displayName: row.displayName,
  eraseAfter: row.eraseAfter,
  erasing: row.erasing === 1,
  generation: row.generation,
  hold: row.hold === 1,
  id: row.id,
  kind: row.kind,
  locationHint: row.locationHint,
  name: row.name,
  ownerUserId: row.ownerUserId,
  placement:
    row.placedAt === null || row.placedAt === undefined
      ? null
      : {
          at: row.placedAt,
          colo: row.placedColo ?? null,
          continent: row.placedContinent ?? null,
          via: row.placedVia ?? "unrecorded",
        },
  settings: parseObject(row.settingsJson),
  traceUntil: row.traceUntil,
  usageBytes: row.usageBytes,
  usageUpdatedAt: row.usageUpdatedAt,
});

const toDomain = (row: DomainRow): DomainView => {
  const records: unknown = JSON.parse(row.createdRecordsJson);
  return {
    catchAllAccountId: row.catchAllAccountId,
    createdAt: row.createdAt,
    createdRecords: Array.isArray(records) ? (records as Json[]) : [],
    dkimSelector: row.dkimSelector,
    eventSubscriptionId: row.eventSubscriptionId,
    id: row.id,
    lastCheckedAt: row.lastCheckedAt,
    lastError: row.lastError,
    name: row.name,
    returnPathDomain: row.returnPathDomain,
    sendingSubdomainId: row.sendingSubdomainId,
    status: row.status,
    statusBeforeDegraded: row.statusBeforeDegraded,
    stepResults: parseObject(row.stepResultsJson),
    zoneId: row.zoneId,
  };
};

const toGrant = (row: GrantRow): GrantView => ({
  accountId: row.accountId,
  id: row.id,
  implicit: false,
  role: row.role,
  userId: row.userId,
});

const implicitGrant = (userId: string, accountId: string): GrantView => ({
  accountId,
  id: null,
  implicit: true,
  role: "admin",
  userId,
});

const notFound = (description: string) =>
  Result.err(new NotFound({ description }));
const conflict = (reason: ConflictReason, description: string) =>
  Result.err(new Conflict({ description, reason }));
const invalid = (description: string) =>
  Result.err(new InvalidArguments({ description }));

/**
 * The `allow` an app password is created with, deduplicated and sorted: known Permissions, `read`
 * among them unless it is `mail:send` alone, and not with `readOnly` (ADR 0065). Null is
 * unrestricted.
 */
const checkedAllow = (
  given: readonly string[] | null,
  readOnly: boolean
): Result<Permission[] | null, InvalidArguments> => {
  if (given === null) {
    return Result.ok(null);
  }
  const unknown = given.find((name) => !isPermission(name));
  if (unknown !== undefined) {
    return invalid(`unknown Permission ${unknown}`);
  }
  const allow = [...new Set(given)].filter(isPermission).toSorted();
  if (!(allow.includes("read") || sendOnly(allow))) {
    return invalid("allow must include read, unless it is mail:send alone");
  }
  if (readOnly) {
    return invalid("allow and readOnly cannot both be set");
  }
  return Result.ok(allow);
};

/** UTC day `YYYY-MM-DD` of an epoch-ms time. */
export const utcDay = (time: number): string =>
  new Date(time).toISOString().slice(0, 10);

const normalizeIdentity = (value: string): string => value.trim().toLowerCase();

export class DirectoryStore {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(db: Db, options: DirectoryOptions = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomId;
  }

  // ---------------------------------------------------------------- reads used by several groups

  private userRow(id: string): UserRow | undefined {
    return this.db.exec<UserRow>(`${USER_SELECT} WHERE u.id = ?`, id)[0];
  }

  private accountRow(id: string): AccountRow | undefined {
    return this.db.exec<AccountRow>(
      "SELECT * FROM accounts WHERE id = ?",
      id
    )[0];
  }

  private domainRow(id: string): DomainRow | undefined {
    return this.db.exec<DomainRow>("SELECT * FROM domains WHERE id = ?", id)[0];
  }

  /** A User whose Personal Account is not deleted; credentials are only issued to these. */
  private activeUser(userId: string): Result<UserRow, NotFound | Conflict> {
    const user = this.userRow(userId);
    if (!user) {
      return notFound(`unknown User ${userId}`);
    }
    return user.disabled === 1
      ? conflict("accountDisabled", `User ${userId} is deleted`)
      : Result.ok(user);
  }

  private settingNumber(key: string, fallback: number): number {
    const value = this.getSetting(key);
    return typeof value === "number" && Number.isFinite(value)
      ? value
      : fallback;
  }

  /** Checks an Address can be created: normalized, unique and on a Domain that has reached `routed`. */
  private checkNewAddress(
    input: string
  ): Result<
    { address: string; localPart: string; domainId: string },
    InvalidArguments | NotFound | Conflict
  > {
    const normalized = normalizeAddress(input);
    if (normalized.isErr()) {
      return Result.err(normalized.error);
    }
    const { address, domain, localPart } = normalized.value;
    const [row] = this.db.exec<{
      id: string;
      status: DomainStatus;
      statusBeforeDegraded: DomainStatus | null;
    }>(
      "SELECT id, status, statusBeforeDegraded FROM domains WHERE name = ?",
      domain
    );
    if (!row) {
      return notFound(`unknown Domain ${domain}`);
    }
    if (!ADDRESSABLE.has(effectiveStatus(row))) {
      return conflict(
        "domainNotRouted",
        `Domain ${domain} is ${row.status}; Addresses need it at least routed`
      );
    }
    if (
      this.db.exec("SELECT 1 FROM addresses WHERE address = ?", address)
        .length > 0
    ) {
      return conflict("duplicateAddress", `${address} already exists`);
    }
    return Result.ok({ address, domainId: row.id, localPart });
  }

  private insertAddress(
    address: { address: string; localPart: string; domainId: string },
    accountId: string,
    at: number
  ): void {
    this.db.run(
      "INSERT INTO addresses (address, localPart, domainId, accountId, createdAt) VALUES (?, ?, ?, ?, ?)",
      address.address,
      address.localPart,
      address.domainId,
      accountId,
      at
    );
  }

  /** Points a User's primary Address at the oldest remaining Address of their Personal Account. */
  private repointPrimary(accountId: string): void {
    this.db.run(
      `UPDATE users SET primaryAddress = (
         SELECT address FROM addresses WHERE accountId = ? ORDER BY createdAt, address LIMIT 1)
       WHERE personalAccountId = ?
         AND primaryAddress NOT IN (SELECT address FROM addresses WHERE accountId = ?)`,
      accountId,
      accountId,
      accountId
    );
  }

  // ---------------------------------------------------------------- users

  /** Creates a User with its Personal Account and Primary Address in one transaction. */
  createUser(input: {
    address: string;
    kind?: UserKind | undefined;
    isOperator?: boolean | undefined;
    displayName?: string | undefined;
    externalIdentity?: string | undefined;
    locationHint?: string | undefined;
  }): Result<
    { user: UserView; account: AccountView },
    InvalidArguments | NotFound | Conflict
  > {
    return inTransaction(this.db, () => {
      const address = this.checkNewAddress(input.address);
      if (address.isErr()) {
        return Result.err(address.error);
      }
      const externalIdentity = normalizeIdentity(
        input.externalIdentity ?? address.value.address
      );
      if (!externalIdentity.includes("@")) {
        return invalid(`externalIdentity is not an email: ${externalIdentity}`);
      }
      if (
        this.db.exec(
          "SELECT 1 FROM users WHERE externalIdentity = ?",
          externalIdentity
        ).length > 0
      ) {
        return conflict(
          "duplicateExternalIdentity",
          `${externalIdentity} already logs in another User`
        );
      }
      const at = this.now();
      const userId = this.newId();
      const accountId = this.newId();
      const displayName = input.displayName ?? "";
      const hint =
        input.locationHint ?? this.getSetting(SETTING_KEYS.defaultLocationHint);
      this.db.run(
        `INSERT INTO accounts (id, kind, ownerUserId, name, displayName, createdAt, locationHint)
         VALUES (?, 'personal', ?, ?, ?, ?, ?)`,
        accountId,
        userId,
        address.value.address,
        displayName === "" ? address.value.address : displayName,
        at,
        typeof hint === "string" ? hint : null
      );
      this.db.run(
        `INSERT INTO users (id, kind, isOperator, displayName, externalIdentity, personalAccountId, primaryAddress, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        userId,
        input.kind ?? "human",
        input.isOperator === true ? 1 : 0,
        displayName,
        externalIdentity,
        accountId,
        address.value.address,
        at
      );
      this.insertAddress(address.value, accountId, at);
      return Result.ok({
        account: toAccount(this.accountRow(accountId) as AccountRow),
        user: toUser(this.userRow(userId) as UserRow),
      });
    });
  }

  getUser(id: string): Result<UserView, NotFound> {
    const row = this.userRow(id);
    return row ? Result.ok(toUser(row)) : notFound(`unknown User ${id}`);
  }

  listUsers(): UserView[] {
    return this.db
      .exec<UserRow>(`${USER_SELECT} ORDER BY u.createdAt, u.id`)
      .map(toUser);
  }

  /** The External identities of enabled Operators, in `listUsers` order: the alert mail's recipients. */
  listOperatorIdentities(): string[] {
    return this.db
      .exec<{ externalIdentity: string }>(
        `SELECT u.externalIdentity FROM users u JOIN accounts a ON a.id = u.personalAccountId
         WHERE u.isOperator = 1 AND a.disabled = 0 ORDER BY u.createdAt, u.id`
      )
      .map((row) => row.externalIdentity);
  }

  /** The enabled User an Access email claim logs in; NotFound is the "not linked" outcome. */
  findUserByExternalIdentity(email: string): Result<UserView, NotFound> {
    const [row] = this.db.exec<UserRow>(
      `${USER_SELECT} WHERE u.externalIdentity = ? AND a.disabled = 0`,
      normalizeIdentity(email)
    );
    return row ? Result.ok(toUser(row)) : notFound("not linked");
  }

  // ---------------------------------------------------------------- principals

  /** `principals.visibility`, or its default when unset or unknown. */
  private principalVisibility(): PrincipalVisibility {
    const value = this.getSetting(SETTING_KEYS.principalsVisibility);
    return (
      PRINCIPAL_VISIBILITIES.find((known) => known === value) ??
      DEFAULT_PRINCIPAL_VISIBILITY
    );
  }

  /**
   * The Principals `viewerUserId` may see, by Primary Address, or the one of them with `id`. Under
   * every `principals.visibility` the viewer sees each Principal they reach: themselves and the
   * owner of every Personal Account they hold a Grant on (ADR 0031). Users whose Personal Account is
   * deleted are never Principals; a deleted viewer sees none.
   */
  private principalRows(
    viewerUserId: string,
    id?: string
  ): Omit<PrincipalView, "sameDomain">[] {
    const visible = this.visibleUsers(viewerUserId);
    if (!visible) {
      return [];
    }
    return this.db
      .exec<Omit<PrincipalView, "sameDomain">>(
        `SELECT u.personalAccountId AS id, u.displayName AS name, u.primaryAddress AS email,
           a.displayName AS accountName, a.settingsJson ->> '$.timeZone' AS timeZone
         FROM users u JOIN accounts a ON a.id = u.personalAccountId
         WHERE a.disabled = 0 AND ${visible.where}${id === undefined ? "" : " AND u.personalAccountId = ?"}
         ORDER BY u.primaryAddress`,
        ...visible.params,
        ...(id === undefined ? [] : [id])
      )
      .map((row) => ({
        ...row,
        email: aclIdentifier(row.email),
        name: row.name === "" ? row.email : row.name,
      }));
  }

  /**
   * The SQL condition on `users u` (joined to its Personal Account `a`) that holds for the Users
   * `viewerUserId` may see as Principals; null when the viewer is unknown or disabled.
   */
  private visibleUsers(
    viewerUserId: string
  ): { where: string; params: SqlValue[] } | null {
    const viewer = this.userRow(viewerUserId);
    if (!viewer || viewer.disabled === 1) {
      return null;
    }
    // Reached: themselves, the owner of every Personal Account they hold a Grant on or are shared
    // in, and every User an Object share of an Account they reach names (`shareWith` keys).
    const reached = `(u.id = ? OR u.personalAccountId IN
      (SELECT accountId FROM grants WHERE userId = ?
       UNION SELECT accountId FROM share_edges WHERE userId = ?)
      OR u.id IN (SELECT e.userId FROM share_edges e WHERE e.accountId IN
        (SELECT accountId FROM grants WHERE userId = ?
         UNION SELECT accountId FROM share_edges WHERE userId = ?
         UNION SELECT ?)))`;
    const reach = [
      viewerUserId,
      viewerUserId,
      viewerUserId,
      viewerUserId,
      viewerUserId,
      viewer.personalAccountId,
    ];
    const visible: Record<
      PrincipalVisibility,
      { where: string; params: SqlValue[] }
    > = {
      all: { params: [], where: "1" },
      domain: {
        params: [viewer.personalAccountId, ...reach],
        // The viewer's Domains are read once; each User then costs one Address lookup.
        where: `(EXISTS (SELECT 1 FROM addresses p WHERE p.address = u.primaryAddress
          AND p.domainId IN (SELECT domainId FROM addresses WHERE accountId = ?)) OR ${reached})`,
      },
      none: { params: reach, where: reached },
    };
    return visible[this.principalVisibility()];
  }

  /**
   * Every Principal `viewerUserId` may see under `principals.visibility`, by Primary Address, and
   * whether each is on one of the viewer's Domains: their Personal Account's Addresses', read once.
   */
  visiblePrincipals(viewerUserId: string): PrincipalView[] {
    const domains = new Set(
      this.db
        .exec<{ address: string }>(
          `SELECT a.address FROM users u JOIN addresses a ON a.accountId = u.personalAccountId
           WHERE u.id = ?`,
          viewerUserId
        )
        .map((row) => domainOf(row.address))
    );
    return this.principalRows(viewerUserId).map((row) => ({
      ...row,
      sameDomain: domains.has(domainOf(row.email)),
    }));
  }

  /**
   * What names each Account `userId` reaches by a Grant or an Object share, but their own Personal
   * Account, in IMAP's Other Users and Shared namespaces (ADR 0038).
   */
  imapAccountNames(userId: string): ImapAccountName[] {
    return this.db
      .exec<ImapAccountName>(
        `SELECT a.id AS accountId, a.kind, a.name,
           CASE a.kind WHEN 'personal'
             THEN (SELECT u.primaryAddress FROM users u WHERE u.personalAccountId = a.id)
             ELSE (SELECT ad.address FROM addresses ad WHERE ad.accountId = a.id
                   ORDER BY ad.createdAt, ad.address LIMIT 1) END AS address
         FROM accounts a
         WHERE a.id IN (SELECT accountId FROM grants WHERE userId = ?
                        UNION SELECT accountId FROM share_edges WHERE userId = ?)
           AND a.ownerUserId IS NOT ?
         ORDER BY a.id`,
        userId,
        userId,
        userId
      )
      .map((row) => ({
        ...row,
        address:
          row.kind === "personal" && row.address !== null
            ? aclIdentifier(row.address)
            : row.address,
      }));
  }

  /**
   * The Principal an ACL identifier names for `viewerUserId`: any Address of a Personal Account
   * that Basic accepts as a login (after SASLprep's NFKC), when the viewer may see its owner; null
   * otherwise. `anyone` is no Address, and an identifier starting with `-` (a negative right, RFC
   * 4314 §2) is refused before the lookup.
   */
  principalOfAclIdentifier(
    viewerUserId: string,
    identifier: string
  ): string | null {
    if (identifier.startsWith("-")) {
      return null;
    }
    const address = this.lookupAddress(identifier.normalize("NFKC"), true);
    if (address.isErr()) {
      return null;
    }
    const account = this.accountRow(address.value.accountId);
    return account?.kind === "personal" &&
      this.principalRows(viewerUserId, account.id).length > 0
      ? account.id
      : null;
  }

  /**
   * The Principal and User an IMAP SETACL's identifier names for `viewerUserId`: the identifier
   * GETACL prints, a User's Primary Address in any case (`principalOfAclIdentifier`), else null. An
   * alias or other login Address answers null, so a SETACL confirms no Address as one User's.
   */
  aclTarget(
    viewerUserId: string,
    identifier: string
  ): { principalId: string; userId: string } | null {
    const principalId = this.principalOfAclIdentifier(viewerUserId, identifier);
    const user = principalId === null ? null : this.principalUser(principalId);
    return user !== null &&
      aclIdentifier(user.primaryAddress) ===
        identifier.normalize("NFKC").toLowerCase()
      ? { principalId: user.personalAccountId, userId: user.id }
      : null;
  }

  updateUser(
    id: string,
    patch: {
      externalIdentity?: string | undefined;
      kind?: UserKind | undefined;
      isOperator?: boolean | undefined;
      displayName?: string | undefined;
    }
  ): Result<UserView, NotFound | InvalidArguments | Conflict> {
    return inTransaction(this.db, () => {
      const row = this.userRow(id);
      if (!row) {
        return notFound(`unknown User ${id}`);
      }
      if (patch.externalIdentity !== undefined) {
        const identity = normalizeIdentity(patch.externalIdentity);
        if (!identity.includes("@")) {
          return invalid(`externalIdentity is not an email: ${identity}`);
        }
        if (
          this.db.exec(
            "SELECT 1 FROM users WHERE externalIdentity = ? AND id <> ?",
            identity,
            id
          ).length > 0
        ) {
          return conflict(
            "duplicateExternalIdentity",
            `${identity} already logs in another User`
          );
        }
        this.db.run(
          "UPDATE users SET externalIdentity = ? WHERE id = ?",
          identity,
          id
        );
      }
      if (patch.kind !== undefined) {
        this.db.run("UPDATE users SET kind = ? WHERE id = ?", patch.kind, id);
      }
      if (patch.isOperator !== undefined) {
        this.db.run(
          "UPDATE users SET isOperator = ? WHERE id = ?",
          patch.isOperator ? 1 : 0,
          id
        );
      }
      if (patch.displayName !== undefined) {
        this.db.run(
          "UPDATE users SET displayName = ? WHERE id = ?",
          patch.displayName,
          id
        );
      }
      return Result.ok(toUser(this.userRow(id) as UserRow));
    });
  }

  /**
   * Soft-deletes a User: disables the Personal Account. Grants on that Account and held by the User
   * are removed and remembered for undelete; session tokens and ws tickets go.
   */
  deleteUser(
    id: string,
    options: { eraseAfterMs?: number | undefined } = {}
  ): Result<AccountView, NotFound | InvalidArguments | Conflict> {
    return inTransaction<AccountView, NotFound | InvalidArguments | Conflict>(
      this.db,
      () => {
        const row = this.userRow(id);
        if (!row) {
          return notFound(`unknown User ${id}`);
        }
        return this.disable(row.personalAccountId, options.eraseAfterMs);
      }
    );
  }

  // ---------------------------------------------------------------- accounts

  /** Creates a Shared Account. Only Operators may call this; the admin API checks the caller. */
  createSharedAccount(input: {
    name: string;
    displayName?: string | undefined;
    locationHint?: string | undefined;
  }): Result<AccountView, InvalidArguments> {
    const name = input.name.trim();
    if (name === "") {
      return invalid("name is required");
    }
    return inTransaction(this.db, () => {
      const id = this.newId();
      const hint =
        input.locationHint ?? this.getSetting(SETTING_KEYS.defaultLocationHint);
      this.db.run(
        `INSERT INTO accounts (id, kind, ownerUserId, name, displayName, createdAt, locationHint)
         VALUES (?, 'shared', NULL, ?, ?, ?, ?)`,
        id,
        name,
        input.displayName ?? name,
        this.now(),
        typeof hint === "string" ? hint : null
      );
      return Result.ok(toAccount(this.accountRow(id) as AccountRow));
    });
  }

  getAccount(id: string): Result<AccountView, NotFound> {
    const row = this.accountRow(id);
    return row ? Result.ok(toAccount(row)) : notFound(`unknown Account ${id}`);
  }

  listAccounts(): AccountView[] {
    return this.db
      .exec<AccountRow>("SELECT * FROM accounts ORDER BY createdAt, id")
      .map(toAccount);
  }

  /** Accounts whose `sendingSuspended` setting is true, in `listAccounts` order. */
  listSuspendedAccountIds(): string[] {
    return this.db
      .exec<{ id: string }>(
        `SELECT id FROM accounts WHERE json_type(settingsJson, '$.sendingSuspended') = 'true'
         ORDER BY createdAt, id`
      )
      .map((row) => row.id);
  }

  /** Up to `limit` Account or User ids after `after`, in id order: a cursor that is one id. */
  idsAfter(
    table: "accounts" | "users",
    after: string,
    limit: number
  ): string[] {
    return this.db
      .exec<{ id: string }>(
        `SELECT id FROM ${table} WHERE id > ? ORDER BY id LIMIT ?`,
        after,
        limit
      )
      .map((row) => row.id);
  }

  /** How many rows the accounts or users table holds: a cursor's total. */
  rowCount(table: "accounts" | "users"): number {
    const [row] = this.db.exec<{ n: number }>(
      `SELECT count(*) AS n FROM ${table}`
    );
    return row?.n ?? 0;
  }

  /** Runs `fn` on the Account's row in one transaction; NotFound for an unknown Account. */
  private withAccountRow<E>(
    id: string,
    fn: (row: AccountRow) => Result<AccountView, E>
  ): Result<AccountView, E | NotFound> {
    return inTransaction<AccountView, E | NotFound>(this.db, () => {
      const row = this.accountRow(id);
      return row ? fn(row) : notFound(`unknown Account ${id}`);
    });
  }

  /**
   * Records where the Account's Durable Object was first used from, once: a later call leaves the
   * first record as it is. Returns the Account as it is now.
   */
  recordPlacement(
    id: string,
    placement: AccountPlacement
  ): Result<AccountView, NotFound> {
    return this.withAccountRow(id, (row) => {
      if (isPlaced(row)) {
        return Result.ok(toAccount(row));
      }
      this.db.run(
        "UPDATE accounts SET placedAt = ?, placedColo = ?, placedContinent = ?, placedVia = ? WHERE id = ?",
        placement.at,
        placement.colo,
        placement.continent,
        placement.via,
        id
      );
      return Result.ok(toAccount(this.accountRow(id) as AccountRow));
    });
  }

  /**
   * Points the Account at the Durable Object of a move: its generation, the hint it was created
   * with and the placement the move recorded. A repeat with the same generation changes nothing; an
   * older generation is refused.
   */
  repointAccount(
    id: string,
    generation: number,
    placement: AccountPlacement & { locationHint: string | null }
  ): Result<AccountView, NotFound | Conflict> {
    return this.withAccountRow(id, (row) => {
      if (row.generation > generation) {
        return conflict(
          "staleGeneration",
          `Account ${id} is already at generation ${row.generation}`
        );
      }
      this.db.run(
        `UPDATE accounts SET generation = ?, locationHint = ?, placedAt = ?, placedColo = ?,
           placedContinent = ?, placedVia = ? WHERE id = ? AND generation <= ?`,
        generation,
        placement.locationHint,
        placement.at,
        placement.colo,
        placement.continent,
        placement.via,
        id,
        generation
      );
      return Result.ok(toAccount(this.accountRow(id) as AccountRow));
    });
  }

  /**
   * Sets the hint an unplaced Account's Durable Object will be created with. A placed Account's
   * object has its location already, so it is refused: only a move changes it.
   */
  setUnplacedHint(
    id: string,
    locationHint: string | null
  ): Result<AccountView, NotFound | Conflict> {
    return this.withAccountRow(id, (row) => {
      if (isPlaced(row)) {
        return conflict("accountPlaced", `Account ${id} is placed already`);
      }
      this.db.run(
        "UPDATE accounts SET locationHint = ? WHERE id = ?",
        locationHint,
        id
      );
      return Result.ok(toAccount(this.accountRow(id) as AccountRow));
    });
  }

  setAccountDisplayName(
    id: string,
    displayName: string
  ): Result<AccountView, NotFound> {
    return inTransaction(this.db, () => {
      if (
        this.db.run(
          "UPDATE accounts SET displayName = ? WHERE id = ?",
          displayName,
          id
        ).changes === 0
      ) {
        return notFound(`unknown Account ${id}`);
      }
      return Result.ok(toAccount(this.accountRow(id) as AccountRow));
    });
  }

  /** Merges `patch` into the Account settings; a null value removes the key. Returns the new settings. */
  setAccountSettings(
    id: string,
    patch: JsonObject
  ): Result<JsonObject, NotFound> {
    return inTransaction(this.db, () => {
      const row = this.accountRow(id);
      if (!row) {
        return notFound(`unknown Account ${id}`);
      }
      const settings = Object.fromEntries(
        Object.entries({ ...parseObject(row.settingsJson), ...patch }).filter(
          ([, value]) => value !== null
        )
      );
      this.db.run(
        "UPDATE accounts SET settingsJson = ? WHERE id = ?",
        JSON.stringify(settings),
        id
      );
      return Result.ok(settings);
    });
  }

  /** Soft-deletes a Shared Account. A Personal Account goes only with its User (deleteUser). */
  markAccountDisabled(
    id: string,
    options: { eraseAfterMs?: number | undefined } = {}
  ): Result<AccountView, NotFound | InvalidArguments | Conflict> {
    return inTransaction<AccountView, NotFound | InvalidArguments | Conflict>(
      this.db,
      () => {
        const row = this.accountRow(id);
        if (!row) {
          return notFound(`unknown Account ${id}`);
        }
        if (row.kind === "personal") {
          return conflict(
            "personalAccount",
            "a Personal Account is deleted with its User"
          );
        }
        return this.disable(id, options.eraseAfterMs);
      }
    );
  }

  private disable(
    accountId: string,
    eraseAfterMs: number | undefined
  ): Result<AccountView, InvalidArguments | Conflict> {
    const row = this.accountRow(accountId) as AccountRow;
    if (row.disabled === 1) {
      return conflict(
        "accountDisabled",
        `Account ${accountId} is already deleted`
      );
    }
    const window =
      eraseAfterMs ??
      this.settingNumber(SETTING_KEYS.erasureDays, DEFAULT_ERASURE_DAYS) * DAY;
    if (!Number.isFinite(window) || window < 0) {
      return invalid("eraseAfterMs must be zero or more");
    }
    const at = this.now();
    const removed = this.db.exec<RemovedGrant>(
      row.ownerUserId === null
        ? "SELECT userId, accountId, role FROM grants WHERE accountId = ? ORDER BY id"
        : "SELECT userId, accountId, role FROM grants WHERE accountId = ? OR userId = ? ORDER BY id",
      ...(row.ownerUserId === null ? [accountId] : [accountId, row.ownerUserId])
    );
    if (row.ownerUserId === null) {
      this.db.run("DELETE FROM grants WHERE accountId = ?", accountId);
    } else {
      this.db.run(
        "DELETE FROM grants WHERE accountId = ? OR userId = ?",
        accountId,
        row.ownerUserId
      );
      this.db.run(
        "DELETE FROM session_tokens WHERE userId = ?",
        row.ownerUserId
      );
      this.db.run("DELETE FROM ws_tickets WHERE userId = ?", row.ownerUserId);
      // Their Object shares go with them, unlike Grants not kept for an undelete (ADR 0031).
      this.db.run("DELETE FROM share_edges WHERE userId = ?", row.ownerUserId);
    }
    // Share tokens stay so an undelete brings the links back; resolveShareToken refuses them while the
    // Account is deleted, and the expiry prune and erasure (by cascade) remove them.
    this.db.run("DELETE FROM outbound WHERE accountId = ?", accountId);
    this.db.run(
      `UPDATE accounts SET disabled = 1, disabledAt = ?, eraseAfter = ?, removedGrantsJson = ?
       WHERE id = ?`,
      at,
      at + window,
      JSON.stringify(removed),
      accountId
    );
    return Result.ok(toAccount(this.accountRow(accountId) as AccountRow));
  }

  /**
   * Restores a soft-deleted Account and the Grants removed with it, while the erasure window is open
   * or a hold is set. A Grant is skipped when its other side is gone or deleted, or the pair exists.
   */
  undeleteAccount(
    id: string
  ): Result<AccountView, NotFound | Forbidden | Conflict> {
    return inTransaction(this.db, () => {
      const row = this.accountRow(id);
      if (!row) {
        return notFound(`unknown Account ${id}`);
      }
      if (row.disabled === 0) {
        return conflict("accountNotDeleted", `Account ${id} is not deleted`);
      }
      if (row.erasing === 1) {
        return conflict("accountErasing", `Account ${id} is being erased`);
      }
      if (
        row.hold === 0 &&
        row.eraseAfter !== null &&
        this.now() >= row.eraseAfter
      ) {
        return Result.err(
          new Forbidden({ description: "the erasure window has passed" })
        );
      }
      this.db.run(
        `UPDATE accounts SET disabled = 0, disabledAt = NULL, eraseAfter = NULL, removedGrantsJson = NULL
         WHERE id = ?`,
        id
      );
      const removed = JSON.parse(
        row.removedGrantsJson ?? "[]"
      ) as RemovedGrant[];
      for (const grant of removed) {
        this.restoreGrant(grant);
      }
      return Result.ok(toAccount(this.accountRow(id) as AccountRow));
    });
  }

  /**
   * Restores one remembered Grant. When the other side is still deleted, the Grant is handed to that
   * side's remembered list so it returns with it; when either side is gone or the pair exists, it is dropped.
   */
  private restoreGrant(grant: RemovedGrant): void {
    const user = this.userRow(grant.userId);
    const account = this.accountRow(grant.accountId);
    if (!user || !account || account.ownerUserId === grant.userId) {
      return;
    }
    const pending = [
      account,
      this.accountRow(user.personalAccountId) as AccountRow,
    ].find((side) => side.disabled === 1);
    if (pending) {
      const list = JSON.parse(
        pending.removedGrantsJson ?? "[]"
      ) as RemovedGrant[];
      list.push(grant);
      this.db.run(
        "UPDATE accounts SET removedGrantsJson = ? WHERE id = ?",
        JSON.stringify(list),
        pending.id
      );
      return;
    }
    this.db.run(
      `INSERT INTO grants (id, userId, accountId, role, createdAt) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (userId, accountId) DO NOTHING`,
      this.newId(),
      grant.userId,
      grant.accountId,
      grant.role,
      this.now()
    );
  }

  /** Sets or lifts the legal hold, which suspends erasure and auto-empty. Refused once erasure began. */
  setHold(id: string, hold: boolean): Result<AccountView, NotFound | Conflict> {
    return inTransaction(this.db, () => {
      const row = this.accountRow(id);
      if (!row) {
        return notFound(`unknown Account ${id}`);
      }
      if (row.erasing === 1) {
        return conflict("accountErasing", `Account ${id} is being erased`);
      }
      this.db.run(
        "UPDATE accounts SET hold = ? WHERE id = ?",
        hold ? 1 : 0,
        id
      );
      return Result.ok(toAccount(this.accountRow(id) as AccountRow));
    });
  }

  /** Turns tracing on until `until` (at most 24 h ahead) or off with null. */
  setTrace(
    id: string,
    until: number | null
  ): Result<AccountView, NotFound | InvalidArguments> {
    if (until !== null && until > this.now() + TRACE_MAX) {
      return invalid("trace lasts at most 24 h");
    }
    return inTransaction(this.db, () => {
      if (
        this.db.run(
          "UPDATE accounts SET traceUntil = ? WHERE id = ?",
          until,
          id
        ).changes === 0
      ) {
        return notFound(`unknown Account ${id}`);
      }
      return Result.ok(toAccount(this.accountRow(id) as AccountRow));
    });
  }

  /** Records the Account DO's usage snapshot; an older snapshot than the stored one is ignored. */
  updateUsage(
    id: string,
    usageBytes: number,
    at: number
  ): Result<void, NotFound> {
    return inTransaction(this.db, () => {
      const row = this.accountRow(id);
      if (!row) {
        return notFound(`unknown Account ${id}`);
      }
      if (row.usageUpdatedAt === null || at >= row.usageUpdatedAt) {
        this.db.run(
          "UPDATE accounts SET usageBytes = ?, usageUpdatedAt = ? WHERE id = ?",
          usageBytes,
          at,
          id
        );
      }
      return Result.ok();
    });
  }

  /**
   * Accounts whose erasure is due and not held, plus those whose erasure already began, in
   * `eraseAfter` order. Each branch reads its own partial index (`accounts_erasing`, `accounts_due`);
   * one WHERE with an OR across them scans every Account.
   */
  dueErasures(): string[] {
    return this.db
      .exec<{ id: string }>(
        `SELECT id, eraseAfter FROM accounts WHERE erasing = 1
         UNION ALL
         SELECT id, eraseAfter FROM accounts
         WHERE disabled = 1 AND hold = 0 AND erasing = 0 AND eraseAfter <= ?
         ORDER BY eraseAfter, id`,
        this.now()
      )
      .map((row) => row.id);
  }

  /** Whether any Account is due for erasure (`dueErasures` is not empty), reading at most one row. */
  hasDueErasure(): boolean {
    return (
      this.db.exec(
        `SELECT 1 FROM accounts WHERE erasing = 1
         UNION ALL
         SELECT 1 FROM accounts
         WHERE disabled = 1 AND hold = 0 AND erasing = 0 AND eraseAfter <= ?
         LIMIT 1`,
        this.now()
      ).length > 0
    );
  }

  /**
   * Marks a due, unheld, deleted Account as erasing, before the first erasure step (deleting the R2
   * prefix). From then on hold and undelete are refused and eraseAccount proceeds. Repeating it is a no-op.
   */
  beginErasure(id: string): Result<AccountView, NotFound | Forbidden> {
    return inTransaction(this.db, () => {
      const row = this.accountRow(id);
      if (!row) {
        return notFound(`unknown Account ${id}`);
      }
      if (
        row.erasing === 0 &&
        (row.disabled === 0 ||
          row.hold === 1 ||
          (row.eraseAfter ?? Number.POSITIVE_INFINITY) > this.now())
      ) {
        return Result.err(
          new Forbidden({ description: `Account ${id} is not due for erasure` })
        );
      }
      this.db.run("UPDATE accounts SET erasing = 1 WHERE id = ?", id);
      return Result.ok(toAccount(this.accountRow(id) as AccountRow));
    });
  }

  /**
   * The last erasure step: deletes the Account row with its Addresses, and for a Personal Account the
   * User with its credentials. Requires beginErasure; the caller has since deleted the R2 prefix and run
   * deleteAll on the DO. Audit rows are kept.
   */
  eraseAccount(id: string): Result<void, NotFound | Forbidden> {
    return inTransaction(this.db, (): Result<void, NotFound | Forbidden> => {
      const row = this.accountRow(id);
      if (!row) {
        return notFound(`unknown Account ${id}`);
      }
      if (row.erasing === 0) {
        return Result.err(
          new Forbidden({ description: `Account ${id} has not begun erasure` })
        );
      }
      this.db.run("DELETE FROM addresses WHERE accountId = ?", id);
      this.db.run(
        "UPDATE domains SET catchAllAccountId = NULL WHERE catchAllAccountId = ?",
        id
      );
      if (row.ownerUserId !== null) {
        this.db.run("DELETE FROM users WHERE id = ?", row.ownerUserId);
      }
      this.db.run("DELETE FROM accounts WHERE id = ?", id);
      return Result.ok();
    });
  }

  // ---------------------------------------------------------------- domains

  /** Records a planned Domain. */
  addDomain(
    name: string,
    zoneId: string
  ): Result<DomainView, InvalidArguments | Conflict> {
    const normalized = normalizeDomain(name);
    if (normalized.isErr()) {
      return Result.err(normalized.error);
    }
    return inTransaction(this.db, () => {
      if (
        this.db.exec("SELECT 1 FROM domains WHERE name = ?", normalized.value)
          .length > 0
      ) {
        return conflict(
          "duplicateDomain",
          `${normalized.value} already exists`
        );
      }
      const id = this.newId();
      this.db.run(
        "INSERT INTO domains (id, name, zoneId, status, createdAt) VALUES (?, ?, ?, 'planned', ?)",
        id,
        normalized.value,
        zoneId,
        this.now()
      );
      return Result.ok(toDomain(this.domainRow(id) as DomainRow));
    });
  }

  getDomain(id: string): Result<DomainView, NotFound> {
    const row = this.domainRow(id);
    return row ? Result.ok(toDomain(row)) : notFound(`unknown Domain ${id}`);
  }

  findDomain(name: string): Result<DomainView, NotFound> {
    const normalized = normalizeDomain(name);
    const [row] = normalized.isOk()
      ? this.db.exec<DomainRow>(
          "SELECT * FROM domains WHERE name = ?",
          normalized.value
        )
      : [];
    return row ? Result.ok(toDomain(row)) : notFound(`unknown Domain ${name}`);
  }

  listDomains(): DomainView[] {
    return this.db
      .exec<DomainRow>("SELECT * FROM domains ORDER BY name")
      .map(toDomain);
  }

  /** The Domains waiting for routing readiness, in `listDomains` order. */
  listRoutingDomains(): DomainView[] {
    return this.db
      .exec<DomainRow>(
        "SELECT * FROM domains WHERE status = 'routing' ORDER BY name"
      )
      .map(toDomain);
  }

  /** The names of degraded Domains, in `listDomains` order. */
  listDegradedDomainNames(): string[] {
    return this.db
      .exec<{ name: string }>(
        "SELECT name FROM domains WHERE status = 'degraded' ORDER BY name"
      )
      .map((row) => row.name);
  }

  /**
   * Records one provisioning step's result. A successful step moves the Domain to `status`; a failed
   * step records its error and keeps the current status, so a rerun resumes from it.
   */
  recordDomainStep(
    id: string,
    step: {
      name: string;
      status: DomainStatus;
      error?: string | undefined;
      detail?: Json | undefined;
    }
  ): Result<DomainView, NotFound | InvalidArguments> {
    return inTransaction(this.db, () => {
      const row = this.domainRow(id);
      if (!row) {
        return notFound(`unknown Domain ${id}`);
      }
      const failed = step.error !== undefined;
      if (!(failed || canMove(row, step.status))) {
        return invalid(
          `Domain cannot move from ${row.status} to ${step.status}`
        );
      }
      const results = parseObject(row.stepResultsJson);
      results[step.name] = {
        at: this.now(),
        ok: !failed,
        ...(step.error === undefined ? {} : { error: step.error }),
        ...(step.detail === undefined ? {} : { detail: step.detail }),
      };
      const status = failed ? row.status : step.status;
      this.db.run(
        `UPDATE domains SET status = ?, statusBeforeDegraded = ?, stepResultsJson = ?, lastError = ?
         WHERE id = ?`,
        status,
        status === "degraded" ? effectiveStatus(row) : null,
        JSON.stringify(results),
        step.error ?? null,
        id
      );
      return Result.ok(toDomain(this.domainRow(id) as DomainRow));
    });
  }

  /** Stores what Email Sending onboarding and the event subscription returned (steps 4 and 6). */
  setDomainSending(
    id: string,
    fields: {
      sendingSubdomainId?: string | undefined;
      dkimSelector?: string | undefined;
      returnPathDomain?: string | undefined;
      eventSubscriptionId?: string | undefined;
    }
  ): Result<DomainView, NotFound> {
    return inTransaction(this.db, () => {
      const row = this.domainRow(id);
      if (!row) {
        return notFound(`unknown Domain ${id}`);
      }
      this.db.run(
        `UPDATE domains SET sendingSubdomainId = ?, dkimSelector = ?, returnPathDomain = ?,
           eventSubscriptionId = ? WHERE id = ?`,
        fields.sendingSubdomainId ?? row.sendingSubdomainId,
        fields.dkimSelector ?? row.dkimSelector,
        fields.returnPathDomain ?? row.returnPathDomain,
        fields.eventSubscriptionId ?? row.eventSubscriptionId,
        id
      );
      return Result.ok(toDomain(this.domainRow(id) as DomainRow));
    });
  }

  /** Replaces the list of records Cubby created, which teardown deletes. */
  setDomainCreatedRecords(
    id: string,
    records: Json[]
  ): Result<DomainView, NotFound> {
    return inTransaction(this.db, () => {
      if (
        this.db.run(
          "UPDATE domains SET createdRecordsJson = ? WHERE id = ?",
          JSON.stringify(records),
          id
        ).changes === 0
      ) {
        return notFound(`unknown Domain ${id}`);
      }
      return Result.ok(toDomain(this.domainRow(id) as DomainRow));
    });
  }

  /**
   * Records a reconcile. Drift on a routed, sending or ready Domain sets `degraded` and remembers the
   * status; a clean check restores that status. On other statuses only the error and time are recorded.
   */
  recordDomainCheck(
    id: string,
    drift: string | null
  ): Result<DomainView, NotFound> {
    return inTransaction(this.db, () => {
      const row = this.domainRow(id);
      if (!row) {
        return notFound(`unknown Domain ${id}`);
      }
      let { status, statusBeforeDegraded } = row;
      if (drift !== null && DEGRADABLE.has(row.status)) {
        statusBeforeDegraded = row.status;
        status = "degraded";
      } else if (drift === null && row.status === "degraded") {
        status = effectiveStatus(row);
        statusBeforeDegraded = null;
      }
      this.db.run(
        `UPDATE domains SET lastCheckedAt = ?, lastError = ?, status = ?, statusBeforeDegraded = ?
         WHERE id = ?`,
        this.now(),
        drift,
        status,
        statusBeforeDegraded,
        id
      );
      return Result.ok(toDomain(this.domainRow(id) as DomainRow));
    });
  }

  /** Sets or clears the Domain's Catch-all Account. */
  setCatchAll(
    domainId: string,
    accountId: string | null
  ): Result<DomainView, NotFound | Conflict> {
    return inTransaction(this.db, () => {
      if (!this.domainRow(domainId)) {
        return notFound(`unknown Domain ${domainId}`);
      }
      if (accountId !== null) {
        const account = this.accountRow(accountId);
        if (!account) {
          return notFound(`unknown Account ${accountId}`);
        }
        if (account.disabled === 1) {
          return conflict("accountDisabled", `Account ${accountId} is deleted`);
        }
      }
      this.db.run(
        "UPDATE domains SET catchAllAccountId = ? WHERE id = ?",
        accountId,
        domainId
      );
      return Result.ok(toDomain(this.domainRow(domainId) as DomainRow));
    });
  }

  /** Deletes a Domain row after teardown. It must be `removing` and carry no Addresses. */
  removeDomain(id: string): Result<void, NotFound | Conflict> {
    return inTransaction(this.db, (): Result<void, NotFound | Conflict> => {
      const row = this.domainRow(id);
      if (!row) {
        return notFound(`unknown Domain ${id}`);
      }
      if (row.status !== "removing") {
        return conflict("domainInUse", "move the Domain to removing first");
      }
      if (
        this.db.exec("SELECT 1 FROM addresses WHERE domainId = ? LIMIT 1", id)
          .length > 0
      ) {
        return conflict(
          "domainInUse",
          `Domain ${row.name} still has Addresses`
        );
      }
      this.db.run("DELETE FROM domains WHERE id = ?", id);
      return Result.ok();
    });
  }

  // ---------------------------------------------------------------- addresses

  addAddress(
    input: string,
    accountId: string
  ): Result<AddressView, InvalidArguments | NotFound | Conflict> {
    return inTransaction(this.db, () => {
      const account = this.accountRow(accountId);
      if (!account) {
        return notFound(`unknown Account ${accountId}`);
      }
      if (account.disabled === 1) {
        return conflict("accountDisabled", `Account ${accountId} is deleted`);
      }
      const address = this.checkNewAddress(input);
      if (address.isErr()) {
        return Result.err(address.error);
      }
      this.insertAddress(address.value, accountId, this.now());
      return Result.ok(this.addressRow(address.value.address) as AddressView);
    });
  }

  private addressRow(address: string): AddressView | undefined {
    return this.db.exec<AddressView>(
      "SELECT * FROM addresses WHERE address = ?",
      address
    )[0];
  }

  /** Finds a stored Address; `login` applies the login name rule, which drops a `+tag` first. */
  private lookupAddress(
    input: string,
    login = false
  ): Result<AddressView, NotFound> {
    const normalized = login
      ? normalizeLoginName(input)
      : normalizeAddress(input);
    const row = normalized.isOk()
      ? this.addressRow(normalized.value.address)
      : undefined;
    return row ? Result.ok(row) : notFound(`unknown Address ${input}`);
  }

  getAddress(input: string): Result<AddressView, NotFound> {
    return this.lookupAddress(input);
  }

  listAddresses(
    filter: {
      accountId?: string | undefined;
      domainId?: string | undefined;
    } = {}
  ): AddressView[] {
    if (filter.accountId !== undefined) {
      return this.db.exec<AddressView>(
        "SELECT * FROM addresses WHERE accountId = ? ORDER BY createdAt, address",
        filter.accountId
      );
    }
    if (filter.domainId !== undefined) {
      return this.db.exec<AddressView>(
        "SELECT * FROM addresses WHERE domainId = ? ORDER BY address",
        filter.domainId
      );
    }
    return this.db.exec<AddressView>(
      "SELECT * FROM addresses ORDER BY address"
    );
  }

  private isLastPersonalAddress(address: AddressView): boolean {
    const [row] = this.db.exec<{ n: number }>(
      `SELECT count(*) AS n FROM addresses ad JOIN accounts a ON a.id = ad.accountId
       WHERE ad.accountId = ? AND a.kind = 'personal'`,
      address.accountId
    );
    return row?.n === 1;
  }

  /**
   * Moves an Address to another Account in one transaction. The caller then tells the old Account DO
   * to remove Identities with this address. A Personal Account's last Address cannot move.
   */
  moveAddress(
    input: string,
    accountId: string
  ): Result<
    { address: AddressView; fromAccountId: string },
    NotFound | Conflict
  > {
    return inTransaction(this.db, () => {
      const found = this.lookupAddress(input);
      if (found.isErr()) {
        return Result.err(found.error);
      }
      const target = this.accountRow(accountId);
      if (!target) {
        return notFound(`unknown Account ${accountId}`);
      }
      if (target.disabled === 1) {
        return conflict("accountDisabled", `Account ${accountId} is deleted`);
      }
      const from = found.value.accountId;
      if (from === accountId) {
        return Result.ok({ address: found.value, fromAccountId: from });
      }
      if (this.isLastPersonalAddress(found.value)) {
        return conflict(
          "lastAddress",
          "a Personal Account keeps at least one Address"
        );
      }
      this.db.run(
        "UPDATE addresses SET accountId = ?, createdAt = ? WHERE address = ?",
        accountId,
        this.now(),
        found.value.address
      );
      this.repointPrimary(from);
      return Result.ok({
        address: this.addressRow(found.value.address) as AddressView,
        fromAccountId: from,
      });
    });
  }

  /** Removes an Address; a Personal Account's last Address answers Conflict (409). */
  removeAddress(input: string): Result<AddressView, NotFound | Conflict> {
    return inTransaction(this.db, () => {
      const found = this.lookupAddress(input);
      if (found.isErr()) {
        return Result.err(found.error);
      }
      if (this.isLastPersonalAddress(found.value)) {
        return conflict(
          "lastAddress",
          "a Personal Account keeps at least one Address"
        );
      }
      this.db.run(
        "DELETE FROM addresses WHERE address = ?",
        found.value.address
      );
      this.repointPrimary(found.value.accountId);
      return Result.ok(found.value);
    });
  }

  // ---------------------------------------------------------------- inbound

  /**
   * Resolves a normalized envelope recipient to its Account, falling back to the Domain's Catch-all.
   * Uncached by design. A deleted Account is an unknown recipient.
   */
  resolveRecipient(input: string): Result<RecipientHit, NotFound> {
    const normalized = normalizeAddress(input, { stripTag: true });
    if (normalized.isErr()) {
      return notFound(`unknown recipient ${input}`);
    }
    const [direct] = this.db.exec<{ accountId: string }>(
      "SELECT accountId FROM addresses WHERE address = ?",
      normalized.value.address
    );
    let accountId = direct?.accountId;
    if (accountId === undefined) {
      const [domain] = this.db.exec<{ catchAllAccountId: string | null }>(
        "SELECT catchAllAccountId FROM domains WHERE name = ?",
        normalized.value.domain
      );
      accountId = domain?.catchAllAccountId ?? undefined;
    }
    const account =
      accountId === undefined ? undefined : this.accountRow(accountId);
    if (!account || account.disabled === 1) {
      return notFound(`unknown recipient ${input}`);
    }
    return Result.ok({
      accountId: account.id,
      catchAll: direct === undefined,
      generation: account.generation,
      locationHint: account.locationHint,
      placed: isPlaced(account),
      settings: parseObject(account.settingsJson),
      usageBytes: account.usageBytes,
    });
  }

  // ---------------------------------------------------------------- grants

  /** Creates a Grant or changes its Role. Creation is subject to the per-Account and per-User caps. */
  grant(
    userId: string,
    accountId: string,
    role: Role
  ): Result<{ grant: GrantView; created: boolean }, NotFound | Conflict> {
    return inTransaction<
      { grant: GrantView; created: boolean },
      NotFound | Conflict
    >(this.db, () => {
      const user = this.userRow(userId);
      if (!user) {
        return notFound(`unknown User ${userId}`);
      }
      const account = this.accountRow(accountId);
      if (!account) {
        return notFound(`unknown Account ${accountId}`);
      }
      if (user.disabled === 1 || account.disabled === 1) {
        return conflict(
          "accountDisabled",
          "the User or the Account is deleted"
        );
      }
      if (account.ownerUserId === userId) {
        return conflict(
          "ownerGrant",
          "the owner holds an implicit admin Grant"
        );
      }
      const [existing] = this.db.exec<GrantRow>(
        "SELECT * FROM grants WHERE userId = ? AND accountId = ?",
        userId,
        accountId
      );
      if (existing) {
        this.db.run(
          "UPDATE grants SET role = ? WHERE id = ?",
          role,
          existing.id
        );
        return Result.ok({
          created: false,
          grant: toGrant({ ...existing, role }),
        });
      }
      const perAccount = this.settingNumber(
        SETTING_KEYS.grantsPerAccount,
        DEFAULT_GRANT_CAP
      );
      const perUser = this.settingNumber(
        SETTING_KEYS.grantsPerUser,
        DEFAULT_GRANT_CAP
      );
      const [counts] = this.db.exec<{ onAccount: number; byUser: number }>(
        `SELECT (SELECT count(*) FROM grants WHERE accountId = ?) AS onAccount,
                (SELECT count(*) FROM grants WHERE userId = ?) AS byUser`,
        accountId,
        userId
      );
      if ((counts?.onAccount ?? 0) >= perAccount) {
        return conflict(
          "grantCap",
          `Account ${accountId} already has ${perAccount} Grants`
        );
      }
      if ((counts?.byUser ?? 0) >= perUser) {
        return conflict(
          "grantCap",
          `User ${userId} already holds ${perUser} Grants`
        );
      }
      const id = this.newId();
      this.db.run(
        "INSERT INTO grants (id, userId, accountId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
        id,
        userId,
        accountId,
        role,
        this.now()
      );
      return Result.ok({
        created: true,
        grant: toGrant({ accountId, id, role, userId }),
      });
    });
  }

  /** Removes a Grant. The owner's implicit Grant cannot be revoked. */
  revoke(
    userId: string,
    accountId: string
  ): Result<GrantView, NotFound | Conflict> {
    return inTransaction(this.db, () => {
      if (
        this.db.exec(
          "SELECT 1 FROM accounts WHERE id = ? AND ownerUserId = ?",
          accountId,
          userId
        ).length > 0
      ) {
        return conflict("ownerGrant", "the owner's Grant cannot be revoked");
      }
      const [row] = this.db.exec<GrantRow>(
        "SELECT * FROM grants WHERE userId = ? AND accountId = ?",
        userId,
        accountId
      );
      if (!row) {
        return notFound("no such Grant");
      }
      this.db.run("DELETE FROM grants WHERE id = ?", row.id);
      return Result.ok(toGrant(row));
    });
  }

  /** The User's Grants on enabled Accounts, the implicit owner Grant first. */
  listGrantsForUser(userId: string): GrantView[] {
    const user = this.userRow(userId);
    if (!user || user.disabled === 1) {
      return [];
    }
    return [
      implicitGrant(userId, user.personalAccountId),
      ...this.db
        .exec<GrantRow>(
          `SELECT g.* FROM grants g JOIN accounts a ON a.id = g.accountId
           WHERE g.userId = ? AND a.disabled = 0 ORDER BY g.accountId`,
          userId
        )
        .map(toGrant),
    ];
  }

  // ---------------------------------------------------------------- object shares (ADR 0031)

  /**
   * An enabled User's Grants on enabled Accounts, the implicit owner Grant first, and the Accounts
   * they reach by Object shares, in one statement: every authenticated request that misses the
   * caller cache asks it.
   */
  private reachOfUser(user: UserRow): {
    grants: GrantView[];
    shares: Record<string, ShareEdge>;
  } {
    const rows = this.db.exec<{
      source: "grant" | "share";
      id: string | null;
      accountId: string;
      role: Role | null;
      kinds: string | null;
      subscribed: number | null;
    }>(
      `SELECT 'grant' AS source, g.id, g.accountId, g.role, NULL AS kinds, NULL AS subscribed
         FROM grants g JOIN accounts a ON a.id = g.accountId WHERE g.userId = ? AND a.disabled = 0
       UNION ALL
       SELECT 'share', NULL, e.accountId, NULL, e.kinds, e.subscribed
         FROM share_edges e JOIN accounts a ON a.id = e.accountId WHERE e.userId = ? AND a.disabled = 0
       ORDER BY 1, 3`,
      user.id,
      user.id
    );
    const grants = [implicitGrant(user.id, user.personalAccountId)];
    const shares: Record<string, ShareEdge> = {};
    for (const row of rows) {
      if (row.source === "grant") {
        grants.push(
          toGrant({
            accountId: row.accountId,
            id: row.id ?? "",
            role: row.role ?? "reader",
            userId: user.id,
          })
        );
      } else {
        shares[row.accountId] = {
          kinds: JSON.parse(row.kinds ?? "[]") as string[],
          subscribed: row.subscribed === 1,
        };
      }
    }
    return { grants, shares };
  }

  /**
   * The Users the Principals `ids` are, of those `viewerUserId` may see: the targets of a
   * `shareWith` write (ADR 0031). Any other id is left out, as no Principal.
   */
  shareTargets(
    viewerUserId: string,
    ids: readonly string[]
  ): Record<string, string> {
    const visible = ids.length === 0 ? null : this.visibleUsers(viewerUserId);
    if (!visible) {
      return {};
    }
    // One statement for every id, over the same visibility as the Principal listing.
    const rows = this.db.exec<{ id: string; userId: string }>(
      `SELECT u.personalAccountId AS id, u.id AS userId
       FROM users u JOIN accounts a ON a.id = u.personalAccountId
       WHERE a.disabled = 0 AND ${visible.where}
         AND u.personalAccountId IN (SELECT value FROM json_each(?))`,
      ...visible.params,
      JSON.stringify(ids)
    );
    return Object.fromEntries(rows.map((row) => [row.id, row.userId]));
  }

  /** The User whose Personal Account a Principal id names; null for any other id. */
  principalUser(principalId: string): UserView | null {
    const [row] = this.db.exec<UserRow>(
      `${USER_SELECT} WHERE u.personalAccountId = ?`,
      principalId
    );
    return row ? toUser(row) : null;
  }

  /**
   * Records what an Account's `share edge` job says of a Principal's reach of it, or forgets it
   * (`edge` null). Returns the User and the edge before. A Principal that names no User is NotFound.
   */
  setShareEdge(
    accountId: string,
    principalId: string,
    edge: ShareEdge | null
  ): Result<{ userId: string; before: ShareEdge | null }, NotFound> {
    return inTransaction(this.db, () => {
      const user = this.principalUser(principalId);
      // A User being deleted (Personal Account disabled) gets no new edge before `forgetSharee`.
      const leaving =
        edge !== null && this.accountRow(principalId)?.disabled === 1;
      if (!(user && this.accountRow(accountId)) || leaving) {
        return notFound(`no share edge from ${principalId} to ${accountId}`);
      }
      const before = this.shareEdge(user.id, accountId);
      if (edge === null) {
        this.db.run(
          "DELETE FROM share_edges WHERE userId = ? AND accountId = ?",
          user.id,
          accountId
        );
      } else {
        this.db.run(
          `INSERT INTO share_edges (userId, accountId, kinds, subscribed, updatedAt) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (userId, accountId) DO UPDATE SET kinds = excluded.kinds,
             subscribed = excluded.subscribed, updatedAt = excluded.updatedAt`,
          user.id,
          accountId,
          JSON.stringify(edge.kinds),
          Number(edge.subscribed),
          this.now()
        );
      }
      return Result.ok({ before, userId: user.id });
    });
  }

  /** A User's edge to one Account, or null. */
  shareEdge(userId: string, accountId: string): ShareEdge | null {
    const [row] = this.db.exec<{ kinds: string; subscribed: number }>(
      "SELECT kinds, subscribed FROM share_edges WHERE userId = ? AND accountId = ?",
      userId,
      accountId
    );
    return row
      ? {
          kinds: JSON.parse(row.kinds) as string[],
          subscribed: row.subscribed === 1,
        }
      : null;
  }

  /** The enabled Accounts a User reaches by Object shares, by id. */
  shareEdgesForUser(userId: string): Record<string, ShareEdge> {
    return Object.fromEntries(
      this.db
        .exec<{ accountId: string; kinds: string; subscribed: number }>(
          `SELECT e.accountId, e.kinds, e.subscribed FROM share_edges e
           JOIN accounts a ON a.id = e.accountId
           WHERE e.userId = ? AND a.disabled = 0 ORDER BY e.accountId`,
          userId
        )
        .map((row) => [
          row.accountId,
          {
            kinds: JSON.parse(row.kinds) as string[],
            subscribed: row.subscribed === 1,
          },
        ])
    );
  }

  /** Every User an Account's Object shares reach, with their Principal id. */
  shareEdgesForAccount(
    accountId: string
  ): { userId: string; principalId: string }[] {
    return this.db.exec<{ userId: string; principalId: string }>(
      `SELECT e.userId, u.personalAccountId AS principalId FROM share_edges e
       JOIN users u ON u.id = e.userId WHERE e.accountId = ? ORDER BY e.userId`,
      accountId
    );
  }

  /**
   * Every Account a User reaches by Object shares, deleted ones too: when the User's Personal
   * Account is deleted, each is asked to forget their shares (`forgetSharee`).
   */
  shareEdgeAccountsOf(userId: string): string[] {
    return this.db
      .exec<{ accountId: string }>(
        "SELECT accountId FROM share_edges WHERE userId = ? ORDER BY accountId",
        userId
      )
      .map((row) => row.accountId);
  }

  /**
   * The share changes made on Accounts `userId` administers (their Personal Account, and any with
   * an admin Grant) at or after `since`, newest first, from the audit log.
   */
  recentShares(userId: string, since: number): RecentShare[] {
    const accounts = this.listGrantsForUser(userId)
      .filter((grant) => grant.role === "admin")
      .map((grant) => grant.accountId);
    if (accounts.length === 0) {
      return [];
    }
    return this.db
      .exec<{ time: number; resourceId: string; afterJson: string | null }>(
        `SELECT time, resourceId, afterJson FROM audit
         WHERE resourceType = 'objectShare' AND resourceId IN (SELECT value FROM json_each(?))
           AND time >= ? AND action = 'share'
         ORDER BY time DESC, id DESC LIMIT 100`,
        JSON.stringify(accounts),
        since
      )
      .map((row) => ({
        accountId: row.resourceId,
        change: parseJson(row.afterJson),
        time: row.time,
      }));
  }

  /** The Account's Grants, the implicit owner Grant first for a Personal Account. */
  listGrantsForAccount(accountId: string): GrantView[] {
    const account = this.accountRow(accountId);
    if (!account) {
      return [];
    }
    const stored = this.db
      .exec<GrantRow>(
        "SELECT * FROM grants WHERE accountId = ? ORDER BY userId",
        accountId
      )
      .map(toGrant);
    return account.ownerUserId === null || account.disabled === 1
      ? stored
      : [implicitGrant(account.ownerUserId, accountId), ...stored];
  }

  /**
   * Who holds a Grant on the Account, the owner's implicit one first for a Personal Account, then
   * by ACL identifier, in one statement: every Grant/get and GETACL asks it.
   */
  grantHolders(accountId: string): GrantHolder[] {
    return this.db
      .exec<GrantHolder & { owner: number }>(
        `SELECT 0 AS owner, g.id AS id, g.role AS role, u.personalAccountId AS principalId,
           u.primaryAddress AS email, u.displayName AS name
         FROM grants g JOIN users u ON u.id = g.userId WHERE g.accountId = ?
         UNION ALL
         SELECT 1, NULL, 'admin', u.personalAccountId, u.primaryAddress, u.displayName
         FROM accounts a JOIN users u ON u.id = a.ownerUserId
         WHERE a.id = ? AND a.disabled = 0
         ORDER BY owner DESC, email`,
        accountId,
        accountId
      )
      .map(({ owner: _owner, ...row }) => ({
        ...row,
        email: aclIdentifier(row.email),
        name: row.name === "" ? row.email : row.name,
      }));
  }

  /** A stored Grant by its id; null for an unknown id. An implicit Grant has none. */
  getGrant(id: string): GrantView | null {
    const [row] = this.db.exec<GrantRow>(
      "SELECT g.* FROM grants g JOIN accounts a ON a.id = g.accountId WHERE g.id = ?",
      id
    );
    return row ? toGrant(row) : null;
  }

  // ---------------------------------------------------------------- credentials

  /**
   * Stores an app password by its hash. The secret itself was shown to the caller and never arrives
   * here. `allow` is checked here: known Permissions, `read` among them unless it is `mail:send`
   * alone, and not with `readOnly`.
   */
  createAppPassword(
    userId: string,
    label: string,
    hash: string,
    scope: Omit<AppPasswordScope, "allow"> & {
      allow?: readonly string[] | null;
    } = UNSCOPED
  ): Result<AppPasswordView, NotFound | Conflict | InvalidArguments> {
    return inTransaction<
      AppPasswordView,
      NotFound | Conflict | InvalidArguments
    >(this.db, () => {
      const user = this.activeUser(userId);
      if (user.isErr()) {
        return Result.err(user.error);
      }
      const accountIds =
        scope.accountIds === null ? null : [...new Set(scope.accountIds)];
      if (accountIds !== null) {
        if (accountIds.length === 0 || accountIds.length > MAX_SCOPE_ACCOUNTS) {
          return invalid(
            `accountIds must name 1 to ${MAX_SCOPE_ACCOUNTS} Accounts`
          );
        }
        const { grants, shares } = this.reachOfUser(user.value);
        const reached = new Set([
          ...grants.map((grant) => grant.accountId),
          ...Object.keys(shares),
        ]);
        const unreached = accountIds.find((id) => !reached.has(id));
        if (unreached !== undefined) {
          return invalid(`User ${userId} does not reach Account ${unreached}`);
        }
        accountIds.sort();
      }
      const checked = checkedAllow(scope.allow ?? null, scope.readOnly);
      if (checked.isErr()) {
        return Result.err(checked.error);
      }
      const allow = checked.value;
      const id = this.newId();
      const createdAt = this.now();
      this.db.run(
        "INSERT INTO app_passwords (id, hash, userId, label, createdAt, readOnly, accountIdsJson, allowJson) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        hash,
        userId,
        label,
        createdAt,
        scope.readOnly ? 1 : 0,
        accountIds === null ? null : JSON.stringify(accountIds),
        allow === null ? null : JSON.stringify(allow)
      );
      return Result.ok({
        accountIds,
        allow,
        createdAt,
        id,
        label,
        lastUsedAt: null,
        readOnly: scope.readOnly,
        userId,
      });
    });
  }

  listAppPasswords(userId: string): AppPasswordView[] {
    return this.db
      .exec<
        Omit<AppPasswordView, "readOnly" | "accountIds" | "allow"> & {
          readOnly: number;
          accountIdsJson: string | null;
          allowJson: string | null;
        }
      >(
        "SELECT id, userId, label, createdAt, lastUsedAt, readOnly, accountIdsJson, allowJson FROM app_passwords WHERE userId = ? ORDER BY createdAt, id",
        userId
      )
      .map(({ accountIdsJson, allowJson, readOnly, ...row }) => ({
        ...row,
        accountIds: storedAccountIds(accountIdsJson),
        allow: storedAllow(allowJson),
        readOnly: readOnly === 1,
      }));
  }

  /** Revokes an app password; when `userId` is given the password must belong to that User. */
  revokeAppPassword(id: string, userId?: string): Result<void, NotFound> {
    return inTransaction(this.db, () => {
      const deleted =
        userId === undefined
          ? this.db.run("DELETE FROM app_passwords WHERE id = ?", id)
          : this.db.run(
              "DELETE FROM app_passwords WHERE id = ? AND userId = ?",
              id,
              userId
            );
      return deleted.changes === 0
        ? notFound(`unknown app password ${id}`)
        : Result.ok();
    });
  }

  /**
   * Revokes every app password of every User holding a Grant on the Account, including the owner of a
   * Personal Account (`unsuspend --revoke-app-passwords`). Returns the number revoked.
   */
  revokeAppPasswordsForAccountGrantees(
    accountId: string
  ): Result<number, NotFound> {
    return inTransaction(this.db, () => {
      if (!this.accountRow(accountId)) {
        return notFound(`unknown Account ${accountId}`);
      }
      const { changes } = this.db.run(
        `DELETE FROM app_passwords WHERE userId IN (
           SELECT userId FROM grants WHERE accountId = ?
           UNION SELECT ownerUserId FROM accounts WHERE id = ? AND ownerUserId IS NOT NULL)`,
        accountId,
        accountId
      );
      return Result.ok(changes);
    });
  }

  /** Stores a new session token by hash with a 30-day idle expiry. */
  createSessionToken(
    userId: string,
    hash: string
  ): Result<{ expiresAt: number }, NotFound | Conflict> {
    return inTransaction(this.db, () => {
      const user = this.activeUser(userId);
      if (user.isErr()) {
        return Result.err(user.error);
      }
      const at = this.now();
      this.db.run(
        "INSERT INTO session_tokens (hash, userId, createdAt, lastUsedAt, expiresAt) VALUES (?, ?, ?, ?, ?)",
        hash,
        userId,
        at,
        at,
        at + SESSION_IDLE
      );
      return Result.ok({ expiresAt: at + SESSION_IDLE });
    });
  }

  /** Logout. Deleting an unknown token is not an error. */
  deleteSessionToken(hash: string): void {
    this.db.transaction(() =>
      this.db.run("DELETE FROM session_tokens WHERE hash = ?", hash)
    );
  }

  /**
   * Looks up a hashed app password or session token and returns the User with their Grants and Roles.
   * Last-used stamps (and a session token's renewal) are written at most once an hour, and never
   * with `stamp: false` (a frozen Directory, which takes no write).
   * With `basicUsername`, the credential must be an app password and the username an Address of the
   * User's Personal Account.
   */
  verifyCredential(
    hash: string,
    options: { basicUsername?: string | undefined; stamp?: boolean } = {}
  ): Result<VerifiedCredential, NotFound> {
    const stampDue = (lastUsedAt: number | null, at: number): boolean =>
      options.stamp !== false &&
      (lastUsedAt === null || at - lastUsedAt >= HOUR);
    return inTransaction(this.db, () => {
      const at = this.now();
      let kind: VerifiedCredential["kind"];
      let userId: string;
      let label: string | null = null;
      let scope: AppPasswordScope | null = null;
      const [password] = this.db.exec<{
        id: string;
        userId: string;
        label: string;
        lastUsedAt: number | null;
        readOnly: number;
        accountIdsJson: string | null;
        allowJson: string | null;
      }>(
        "SELECT id, userId, label, lastUsedAt, readOnly, accountIdsJson, allowJson FROM app_passwords WHERE hash = ?",
        hash
      );
      if (password) {
        kind = "appPassword";
        ({ userId, label } = password);
        scope = appPasswordScope(password);
        if (stampDue(password.lastUsedAt, at)) {
          this.db.run(
            "UPDATE app_passwords SET lastUsedAt = ? WHERE id = ?",
            at,
            password.id
          );
        }
      } else {
        const [session] = this.db.exec<{
          userId: string;
          lastUsedAt: number;
          expiresAt: number;
        }>(
          "SELECT userId, lastUsedAt, expiresAt FROM session_tokens WHERE hash = ?",
          hash
        );
        if (!session || options.basicUsername !== undefined) {
          return notFound("unknown credential");
        }
        if (at >= session.expiresAt) {
          // The hourly prune deletes the row.
          return notFound("session expired");
        }
        kind = "sessionToken";
        ({ userId } = session);
        if (stampDue(session.lastUsedAt, at)) {
          this.db.run(
            "UPDATE session_tokens SET lastUsedAt = ?, expiresAt = ? WHERE hash = ?",
            at,
            at + SESSION_IDLE,
            hash
          );
        }
      }
      const user = this.userRow(userId);
      if (!user || user.disabled === 1) {
        return notFound("unknown credential");
      }
      if (options.basicUsername !== undefined) {
        const address = this.lookupAddress(options.basicUsername, true);
        if (
          address.isErr() ||
          address.value.accountId !== user.personalAccountId
        ) {
          return notFound("username does not match the app password");
        }
      }
      const reach = this.reachOfUser(user);
      const all: Record<string, Role> = {};
      for (const grant of reach.grants) {
        all[grant.accountId] = grant.role;
      }
      const { roles, shares } = scopedReach(scope, all, reach.shares);
      return Result.ok({
        grants: reach.grants.flatMap((grant) => {
          const role = roles[grant.accountId];
          return role === undefined ? [] : [{ ...grant, role }];
        }),
        kind,
        label,
        roles,
        scope,
        shares,
        user: toUser(user),
      });
    });
  }

  /** Stores a single-use WebSocket ticket valid for 60 s. */
  createWsTicket(
    userId: string,
    token: string
  ): Result<{ expiresAt: number }, NotFound | Conflict> {
    return inTransaction(this.db, () => {
      const user = this.activeUser(userId);
      if (user.isErr()) {
        return Result.err(user.error);
      }
      const expiresAt = this.now() + WS_TICKET_TTL;
      this.db.run(
        "INSERT INTO ws_tickets (token, userId, expiresAt) VALUES (?, ?, ?)",
        token,
        userId,
        expiresAt
      );
      return Result.ok({ expiresAt });
    });
  }

  /** Deletes the ticket and returns its User when it was still valid. */
  consumeWsTicket(token: string): Result<{ userId: string }, NotFound> {
    // The delete must commit even when the ticket has expired, so this is not an inTransaction call.
    return this.db.transaction(() => {
      const [row] = this.db.exec<{ userId: string; expiresAt: number }>(
        "SELECT userId, expiresAt FROM ws_tickets WHERE token = ?",
        token
      );
      this.db.run("DELETE FROM ws_tickets WHERE token = ?", token);
      return row && row.expiresAt > this.now()
        ? Result.ok({ userId: row.userId })
        : notFound("unknown or expired ticket");
    });
  }

  /**
   * Records the token of a Share (posted by the Account DO). One token per Share: a later post for the
   * same Share replaces its token and expiry.
   */
  putShareToken(input: ShareTokenView): Result<void, NotFound | Conflict> {
    return inTransaction(this.db, (): Result<void, NotFound | Conflict> => {
      const account = this.accountRow(input.accountId);
      if (!account) {
        return notFound(`unknown Account ${input.accountId}`);
      }
      if (account.disabled === 1) {
        return conflict(
          "accountDisabled",
          `Account ${input.accountId} is deleted`
        );
      }
      this.db.run(
        `INSERT INTO share_tokens (token, accountId, shareId, expiresAt) VALUES (?, ?, ?, ?)
         ON CONFLICT (accountId, shareId) DO UPDATE SET
           token = excluded.token, expiresAt = excluded.expiresAt`,
        input.token,
        input.accountId,
        input.shareId,
        input.expiresAt
      );
      return Result.ok();
    });
  }

  /** A live share link, with how to reach its Account's object from the same row read. */
  resolveShareToken(
    token: string
  ): Result<ShareTokenView & AccountRoute, NotFound> {
    const [row] = this.db.exec<
      ShareTokenView & Omit<AccountRoute, "placed"> & { placed: number }
    >(
      `SELECT s.*, a.generation, a.locationHint, a.placedAt IS NOT NULL AS placed
       FROM share_tokens s JOIN accounts a ON a.id = s.accountId
       WHERE s.token = ? AND s.expiresAt > ? AND a.disabled = 0`,
      token,
      this.now()
    );
    return row
      ? Result.ok({ ...row, placed: row.placed === 1 })
      : notFound("unknown share link");
  }

  deleteShareToken(token: string): void {
    this.db.transaction(() =>
      this.db.run("DELETE FROM share_tokens WHERE token = ?", token)
    );
  }

  // ---------------------------------------------------------------- outbound

  /** Records one sent recipient so delivery-status events find their Account. Kept 14 days. */
  recordOutbound(input: {
    providerMessageId: string;
    accountId: string;
    submissionId: string;
    recipient: string;
  }): Result<void, NotFound> {
    return inTransaction(this.db, () => {
      const account = this.accountRow(input.accountId);
      if (!account || account.disabled === 1) {
        return notFound(`unknown Account ${input.accountId}`);
      }
      this.db.run(
        `INSERT INTO outbound (providerMessageId, recipient, accountId, submissionId, expiresAt)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (providerMessageId, recipient) DO UPDATE SET
           accountId = excluded.accountId, submissionId = excluded.submissionId, expiresAt = excluded.expiresAt`,
        input.providerMessageId,
        input.recipient.toLowerCase(),
        input.accountId,
        input.submissionId,
        this.now() + OUTBOUND_TTL
      );
      return Result.ok();
    });
  }

  /**
   * A sent message's Account and recipients, by its provider message id, with how to reach the
   * Account's object; a deleted Account resolves to nothing, as recordOutbound refuses it.
   */
  resolveOutbound(
    providerMessageId: string
  ): Result<OutboundHit & AccountRoute, NotFound> {
    const rows = this.db.exec<{
      accountId: string;
      submissionId: string;
      recipient: string;
      generation: number;
      locationHint: string | null;
      placed: number;
    }>(
      `SELECT o.accountId, o.submissionId, o.recipient, a.generation, a.locationHint,
         a.placedAt IS NOT NULL AS placed
       FROM outbound o JOIN accounts a ON a.id = o.accountId
       WHERE o.providerMessageId = ? AND o.expiresAt > ? AND a.disabled = 0
       ORDER BY o.recipient`,
      providerMessageId,
      this.now()
    );
    const [first] = rows;
    return first
      ? Result.ok({
          accountId: first.accountId,
          generation: first.generation,
          locationHint: first.locationHint,
          placed: first.placed === 1,
          recipients: rows.map((row) => row.recipient),
          submissionId: first.submissionId,
        })
      : notFound(`unknown provider message ${providerMessageId}`);
  }

  // ---------------------------------------------------------------- send counters

  /**
   * Reserves recipients against today's ceilings for several (scope, key) counters in one transaction:
   * all or nothing. The RateLimit names the first ceiling hit, in item order, so callers list the
   * tightest limit first. Returns the day reserved against, which `releaseSend` needs on cancel, and
   * each counter's new total.
   */
  reserveSends(
    items: readonly SendReservation[]
  ): Result<{ day: string; counts: number[] }, RateLimit | InvalidArguments> {
    if (items.some((item) => !Number.isInteger(item.count) || item.count < 1)) {
      return invalid("count must be a positive integer");
    }
    return inTransaction(this.db, () => {
      const day = utcDay(this.now());
      const counts: number[] = [];
      for (const { count, key, limit, scope } of items) {
        const [row] = this.db.exec<{ count: number }>(
          "SELECT count FROM send_counters WHERE scope = ? AND key = ? AND day = ?",
          scope,
          key,
          day
        );
        const total = (row?.count ?? 0) + count;
        if (total > limit) {
          return Result.err(
            new RateLimit({
              description: `${scope} ${key} allows ${limit} recipients per day`,
            })
          );
        }
        this.db.run(
          `INSERT INTO send_counters (scope, key, day, count) VALUES (?, ?, ?, ?)
           ON CONFLICT (scope, key, day) DO UPDATE SET count = excluded.count`,
          scope,
          key,
          day,
          total
        );
        counts.push(total);
      }
      return Result.ok({ counts, day });
    });
  }

  /** Releases a reservation made on `day`; the counter never goes below zero. */
  releaseSend(
    scope: SendScope,
    key: string,
    day: string,
    count: number
  ): Result<void, InvalidArguments> {
    if (!Number.isInteger(count) || count < 1) {
      return invalid("count must be a positive integer");
    }
    this.db.transaction(() =>
      this.db.run(
        "UPDATE send_counters SET count = max(0, count - ?) WHERE scope = ? AND key = ? AND day = ?",
        count,
        scope,
        key,
        day
      )
    );
    return Result.ok();
  }

  // ---------------------------------------------------------------- settings

  getSetting(key: string): Json | undefined {
    const [row] = this.db.exec<{ value: string }>(
      "SELECT value FROM settings WHERE key = ?",
      key
    );
    return row ? (JSON.parse(row.value) as Json) : undefined;
  }

  listSettings(): {
    key: string;
    value: Json;
    updatedAt: number;
    updatedBy: string | null;
  }[] {
    return this.db
      .exec<{
        key: string;
        value: string;
        updatedAt: number;
        updatedBy: string | null;
      }>("SELECT * FROM settings ORDER BY key")
      .map((row) => ({ ...row, value: JSON.parse(row.value) as Json }));
  }

  /** Writes a server-wide setting; null deletes it. */
  setSetting(key: string, value: Json, updatedBy: string | null): void {
    this.db.transaction(() => {
      if (value === null) {
        this.db.run("DELETE FROM settings WHERE key = ?", key);
        return;
      }
      this.db.run(
        `INSERT INTO settings (key, value, updatedAt, updatedBy) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt,
           updatedBy = excluded.updatedBy`,
        key,
        JSON.stringify(value),
        this.now(),
        updatedBy
      );
    });
  }

  // ---------------------------------------------------------------- worker versions

  /**
   * Records the schema version a Worker version runs, for the rollback gate. Recording the same pair
   * again is a no-op; a different schema version for a known Worker version is a Conflict.
   */
  recordWorkerVersion(
    workerVersionId: string,
    schemaVersion: number
  ): Result<WorkerVersionView, InvalidArguments | Conflict> {
    if (!Number.isInteger(schemaVersion) || schemaVersion < 0) {
      return invalid("schemaVersion must be a non-negative integer");
    }
    return inTransaction(this.db, () => {
      const existing = this.getWorkerVersion(workerVersionId);
      if (existing.isOk()) {
        return existing.value.schemaVersion === schemaVersion
          ? Result.ok(existing.value)
          : conflict(
              "workerVersionSchema",
              `Worker version ${workerVersionId} already records schema ${existing.value.schemaVersion}`
            );
      }
      const row = { deployedAt: this.now(), schemaVersion, workerVersionId };
      this.db.run(
        "INSERT INTO worker_versions (workerVersionId, schemaVersion, deployedAt) VALUES (?, ?, ?)",
        row.workerVersionId,
        row.schemaVersion,
        row.deployedAt
      );
      return Result.ok(row);
    });
  }

  getWorkerVersion(
    workerVersionId: string
  ): Result<WorkerVersionView, NotFound> {
    const [row] = this.db.exec<WorkerVersionView>(
      "SELECT workerVersionId, schemaVersion, deployedAt FROM worker_versions WHERE workerVersionId = ?",
      workerVersionId
    );
    return row
      ? Result.ok(row)
      : notFound(`unknown Worker version ${workerVersionId}`);
  }

  // ---------------------------------------------------------------- audit

  /**
   * Runs an admin write and its audit row in one transaction: the one way the admin layer audits.
   * `fn` performs the write with DirectoryStore operations (they nest as savepoints) and returns its
   * value with before and after snapshots. On Ok the audit row is appended and both commit; on Err or a
   * throw, the write rolls back and no row is written.
   */
  withAudit<T, E>(
    context: AuditContext,
    fn: () => Result<Audited<T>, E>
  ): Result<T, E> {
    return inTransaction(this.db, (): Result<T, E> => {
      const result = fn();
      if (result.isErr()) {
        return Result.err(result.error);
      }
      const { after, before, resourceId, value } = result.value;
      this.appendAudit({
        ...context,
        after,
        before,
        resourceId: resourceId ?? context.resourceId,
      });
      return Result.ok(value);
    });
  }

  /** Appends one audit row. Prefer `withAudit`, which commits the row with its write. */
  appendAudit(entry: AuditEntry): number {
    return this.db.transaction(() => {
      const [row] = this.db.exec<{ id: number }>(
        `INSERT INTO audit (time, actorUserId, action, resourceType, resourceId, beforeJson, afterJson, requestId, clientIp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        this.now(),
        entry.actorUserId,
        entry.action,
        entry.resourceType,
        entry.resourceId,
        entry.before === undefined ? null : JSON.stringify(entry.before),
        entry.after === undefined ? null : JSON.stringify(entry.after),
        entry.requestId ?? null,
        entry.clientIp ?? null
      );
      return row?.id ?? 0;
    });
  }

  /** Audit rows matching every given filter, newest first. */
  listAudit(filter: AuditFilter = {}): AuditRow[] {
    const where: string[] = [];
    const params: SqlValue[] = [];
    const add = (clause: string, value: SqlValue | undefined) => {
      if (value !== undefined) {
        where.push(clause);
        params.push(value);
      }
    };
    add("actorUserId = ?", filter.actorUserId);
    add("action = ?", filter.action);
    add("resourceType = ?", filter.resourceType);
    add("resourceId = ?", filter.resourceId);
    add("time >= ?", filter.since);
    add("time < ?", filter.until);
    add("id < ?", filter.beforeId);
    const limit = Math.min(Math.max(1, filter.limit ?? 100), MAX_AUDIT_PAGE);
    const rows = this.db.exec<{
      id: number;
      time: number;
      actorUserId: string | null;
      action: string;
      resourceType: string;
      resourceId: string;
      beforeJson: string | null;
      afterJson: string | null;
      requestId: string | null;
      clientIp: string | null;
    }>(
      `SELECT * FROM audit ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY id DESC LIMIT ?`,
      ...params,
      limit
    );
    return rows.map((row) => ({
      action: row.action,
      actorUserId: row.actorUserId,
      after: parseJson(row.afterJson),
      before: parseJson(row.beforeJson),
      clientIp: row.clientIp ?? undefined,
      id: row.id,
      requestId: row.requestId ?? undefined,
      resourceId: row.resourceId,
      resourceType: row.resourceType,
      time: row.time,
    }));
  }

  // ---------------------------------------------------------------- idempotency

  /**
   * Stores the response for (actor, key) for 24 h, bound to the request's fingerprint (see
   * `idempotencyFingerprint`). When an unexpired response is already stored for the same fingerprint, it
   * is kept and returned, so a racing duplicate replays the first response. A different fingerprint is a
   * Conflict with reason `idempotencyMismatch`.
   */
  putIdempotent(
    actorUserId: string,
    key: string,
    fingerprint: string,
    response: IdempotentResponse
  ): Result<IdempotentResponse, Conflict> {
    return inTransaction(this.db, () => {
      const existing = this.getIdempotent(actorUserId, key, fingerprint);
      if (existing.isErr()) {
        return Result.err(existing.error);
      }
      if (existing.value !== null) {
        return Result.ok(existing.value);
      }
      this.db.run(
        `INSERT INTO idempotency_keys (actorUserId, key, fingerprint, status, body, expiresAt)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (actorUserId, key) DO UPDATE SET fingerprint = excluded.fingerprint,
           status = excluded.status, body = excluded.body, expiresAt = excluded.expiresAt`,
        actorUserId,
        key,
        fingerprint,
        response.status,
        response.body,
        this.now() + IDEMPOTENCY_TTL
      );
      return Result.ok(response);
    });
  }

  /**
   * The stored response for (actor, key) to replay, or null when there is none. A stored response for a
   * different request fingerprint is a Conflict with reason `idempotencyMismatch`.
   */
  getIdempotent(
    actorUserId: string,
    key: string,
    fingerprint: string
  ): Result<IdempotentResponse | null, Conflict> {
    const [row] = this.db.exec<IdempotentResponse & { fingerprint: string }>(
      `SELECT fingerprint, status, body FROM idempotency_keys
       WHERE actorUserId = ? AND key = ? AND expiresAt > ?`,
      actorUserId,
      key,
      this.now()
    );
    if (!row) {
      return Result.ok(null);
    }
    if (row.fingerprint !== fingerprint) {
      return conflict(
        "idempotencyMismatch",
        "this Idempotency-Key was used for a different request"
      );
    }
    return Result.ok({ body: row.body, status: row.status });
  }

  // ---------------------------------------------------------------- jobs

  /** The hourly prune job: expired credentials, links, outbound rows, idempotency keys and old audit. */
  pruneExpired(): PruneCounts {
    return this.db.transaction(() => {
      const at = this.now();
      const expired = (table: string) =>
        this.db.run(`DELETE FROM ${table} WHERE expiresAt <= ?`, at).changes;
      return {
        audit: this.db.run("DELETE FROM audit WHERE time < ?", at - AUDIT_TTL)
          .changes,
        idempotencyKeys: expired("idempotency_keys"),
        outbound: expired("outbound"),
        sendCounters: this.db.run(
          "DELETE FROM send_counters WHERE day < ?",
          utcDay(at - SEND_COUNTER_DAYS * DAY)
        ).changes,
        sessionTokens: expired("session_tokens"),
        shareTokens: expired("share_tokens"),
        wsTickets: expired("ws_tickets"),
      };
    });
  }
}

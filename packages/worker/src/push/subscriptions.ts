/* oxlint-disable complexity, no-await-in-loop -- Set validation is intentionally explicit; key validation and verification must remain ordered with each durable write. */
import {
  READ_NEEDS,
  setResponse,
  utcDate,
  validEmailPushFilter,
  validEmailPushProperties,
} from "@cubby/jmap";
import type { MethodNeeds } from "@cubby/jmap";
import { Result } from "@cubby/result";

import { base64url, decodeBase64url } from "../encoding";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LIFETIME_MS = 7 * DAY_MS;

/** A subscription past its expiry, or unverified a day after it was created. */
export const subscriptionExpired = (
  sub: Pick<Subscription, "createdAt" | "expires" | "verified">,
  now: number
): boolean =>
  sub.expires <= now || (!sub.verified && sub.createdAt + DAY_MS <= now);

const GET_PROPERTIES = new Set([
  "id",
  "deviceClientId",
  "verificationCode",
  "expires",
  "types",
]);
const PRIVATE_PROPERTIES = new Set(["url", "keys"]);
const CREATE_PROPERTIES = new Set([
  "deviceClientId",
  "url",
  "keys",
  "verificationCode",
  "expires",
  "types",
]);
const UPDATE_PROPERTIES = new Set(["verificationCode", "expires", "types"]);
const CONFIG_PROPERTIES = new Set(["filter", "properties", "urgency"]);
/** RFC 8030 §5.3 `urgency-option`, as an EmailPushConfig's `urgency` takes it. */
const URGENCIES = new Set(["very-low", "low", "normal", "high"]);
/** The most properties one EmailPushConfig names, and the most JSON its filter holds. */
const MAX_CONFIG_PROPERTIES = 64;
const MAX_FILTER_JSON = 8192;
/**
 * The properties a subscription without `keys` may ask for: they say which Email arrived, never
 * what it says, since its pushes travel unencrypted to the push service (owner's decision,
 * 2026-10-23; ADR 0030).
 */
const KEYLESS_PROPERTIES: ReadonlySet<string> = new Set([
  "id",
  "threadId",
  "mailboxIds",
  "keywords",
  "receivedAt",
  "size",
]);

/** What a subscription asks of one Account's new mail (draft-ietf-jmap-emailpush-03 §4). */
export interface EmailPushConfig {
  filter: Record<string, unknown> | null;
  properties: string[];
  urgency: string;
}

/**
 * Who calls a push method: the Accounts their credential reaches, and whether the Request's
 * `using` names `urn:ietf:params:jmap:emailpush`, without which `emailPush` is no property.
 */
export interface PushScope {
  accounts: ReadonlySet<string>;
  emailPush: boolean;
}

interface ProtocolError {
  type: string;
  [key: string]: unknown;
}

export interface Subscription {
  id: string;
  credentialId: string;
  deviceClientId: string;
  url: string;
  keys: { p256dh: string; auth: string } | null;
  verificationCode: string;
  verified: boolean;
  createdAt: number;
  expires: number;
  types: string[] | null;
  emailPush: Record<string, EmailPushConfig> | null;
}

export interface SubscriptionStore {
  list: () => Subscription[];
  get: (id: string) => Subscription | undefined;
  put: (row: Subscription) => void;
  delete: (id: string) => void;
}

export const PUSH_METHODS = {
  "PushSubscription/get": "get",
  "PushSubscription/set": "set",
} as const;

/**
 * What a restricted app password needs for each push method (ADR 0065): a subscription is the
 * credential's own configuration, not an Account's data (ADR 0056), so reading is enough.
 */
export const PUSH_NEEDS: Record<keyof typeof PUSH_METHODS, MethodNeeds> = {
  "PushSubscription/get": READ_NEEDS,
  "PushSubscription/set": READ_NEEDS,
};

const error = (type: string, details: Record<string, unknown> = {}) => ({
  type,
  ...details,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const hasOnly = (value: Record<string, unknown>, allowed: Set<string>) =>
  Object.keys(value).every((key) => allowed.has(key));

const base64urlBytes = (value: unknown): Uint8Array | undefined => {
  if (typeof value !== "string" || !/^[\w-]+$/u.test(value)) {
    return undefined;
  }
  try {
    return decodeBase64url(value);
  } catch {
    return undefined;
  }
};

const validKeys = async (value: unknown): Promise<boolean> => {
  if (!isRecord(value) || !hasOnly(value, new Set(["p256dh", "auth"]))) {
    return false;
  }
  const publicKey = base64urlBytes(value.p256dh);
  const auth = base64urlBytes(value.auth);
  if (
    !publicKey ||
    publicKey.byteLength !== 65 ||
    publicKey[0] !== 4 ||
    !auth ||
    auth.byteLength !== 16
  ) {
    return false;
  }
  try {
    await crypto.subtle.importKey(
      "raw",
      publicKey.buffer as ArrayBuffer,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      []
    );
    return true;
  } catch {
    return false;
  }
};

const isLocalIpv4 = (hostname: string): boolean => {
  if (!/^\d+\.\d+\.\d+\.\d+$/u.test(hostname)) {
    return false;
  }
  const [first = 0, second = 0] = hostname.split(".").map(Number);
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 198 && (second === 18 || second === 19)) ||
    first >= 224
  );
};

const isLocalIpv6 = (hostname: string): boolean => {
  if (!(hostname.startsWith("[") && hostname.endsWith("]"))) {
    return false;
  }
  const address = hostname.slice(1, -1).toLowerCase();
  return (
    address === "::" ||
    address === "::1" ||
    address.startsWith("fc") ||
    address.startsWith("fd") ||
    /^fe[89ab]/u.test(address) ||
    address.startsWith("::ffff:")
  );
};

/**
 * An `https:` URL without credentials whose host is no localhost name or literal private address. A
 * name that resolves to a private address is not caught here: destination enforcement is the Workers
 * runtime's.
 */
const validUrl = (value: unknown): value is string => {
  if (typeof value !== "string") {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.hostname !== "localhost" &&
      !url.hostname.endsWith(".localhost") &&
      !isLocalIpv4(url.hostname) &&
      !isLocalIpv6(url.hostname)
    );
  } catch {
    return false;
  }
};

const validTypes = (value: unknown): value is string[] | null =>
  value === null ||
  (Array.isArray(value) && value.every((type) => typeof type === "string"));

const parseExpires = (value: unknown, now: number): number | undefined => {
  const maximum = now + MAX_LIFETIME_MS;
  if (value === undefined || value === null) {
    return maximum;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const match =
    /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})T(?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})(?:\.\d+)?Z$/u.exec(
      value
    );
  if (!match) {
    return undefined;
  }
  const parsed = Date.parse(value);
  const parsedDate = new Date(parsed);
  const { day, hour, minute, month, second, year } = match.groups as Record<
    "day" | "hour" | "minute" | "month" | "second" | "year",
    string
  >;
  if (
    !Number.isFinite(parsed) ||
    parsed <= now ||
    parsedDate.getUTCFullYear() !== Number(year) ||
    parsedDate.getUTCMonth() + 1 !== Number(month) ||
    parsedDate.getUTCDate() !== Number(day) ||
    parsedDate.getUTCHours() !== Number(hour) ||
    parsedDate.getUTCMinutes() !== Number(minute) ||
    parsedDate.getUTCSeconds() !== Number(second)
  ) {
    return undefined;
  }
  return Math.min(parsed, maximum);
};

/** An Email/query filter of bounded size, or null. */
const validConfigFilter = (
  filter: unknown
): filter is Record<string, unknown> | null =>
  filter === null ||
  (isRecord(filter) &&
    JSON.stringify(filter).length <= MAX_FILTER_JSON &&
    validEmailPushFilter(filter));

/**
 * Distinct Email/get properties, a bounded number of them; for a subscription without `keys`
 * (`keyed` false) only those of `KEYLESS_PROPERTIES`.
 */
const validConfigProperties = (
  value: unknown,
  keyed: boolean
): value is string[] =>
  Array.isArray(value) &&
  value.length <= MAX_CONFIG_PROPERTIES &&
  value.every(
    (property) =>
      typeof property === "string" &&
      (keyed || KEYLESS_PROPERTIES.has(property))
  ) &&
  new Set(value).size === value.length &&
  validEmailPushProperties(value);

/** An EmailPushConfig with its defaults, or undefined when it is not one. */
const parseEmailPushConfig = (
  value: unknown,
  keyed: boolean
): EmailPushConfig | undefined => {
  if (!isRecord(value) || !hasOnly(value, CONFIG_PROPERTIES)) {
    return undefined;
  }
  const filter = value.filter ?? null;
  const { properties } = value;
  const urgency = value.urgency ?? "normal";
  return validConfigFilter(filter) &&
    validConfigProperties(properties, keyed) &&
    typeof urgency === "string" &&
    URGENCIES.has(urgency)
    ? { filter, properties, urgency }
    : undefined;
};

/**
 * A PushSubscription's `emailPush`: null, or a config per Account. A malformed value is
 * `invalidProperties`; an Account the caller cannot reach is `forbidden`.
 */
const parseEmailPush = (
  value: unknown,
  accounts: ReadonlySet<string>,
  keyed: boolean
):
  | { value: Record<string, EmailPushConfig> | null }
  | { error: "invalidProperties" | "forbidden" } => {
  if (value === null || value === undefined) {
    return { value: null };
  }
  if (!isRecord(value)) {
    return { error: "invalidProperties" };
  }
  const configs: Record<string, EmailPushConfig> = {};
  for (const [accountId, config] of Object.entries(value)) {
    const parsed = parseEmailPushConfig(config, keyed);
    if (!parsed) {
      return { error: "invalidProperties" };
    }
    configs[accountId] = parsed;
  }
  return Object.keys(configs).every((id) => accounts.has(id))
    ? { value: configs }
    : { error: "forbidden" };
};

/** The stored `emailPush` when it differs from what the client sent: the defaults it filled in. */
const filledIn = (
  sent: unknown,
  stored: Record<string, EmailPushConfig> | null
): Record<string, unknown> =>
  JSON.stringify(sent) === JSON.stringify(stored) ? {} : { emailPush: stored };

/** A create's or update's `emailPush`, and what the response says of it. */
interface EmailPushField {
  value: Record<string, EmailPushConfig> | null;
  /** `["emailPush"]` when the value is malformed. */
  invalid: string[];
  /** `forbidden` when it names an Account the caller cannot reach. */
  refusal: ProtocolError | null;
  /** `{ emailPush }` when the server filled in defaults (RFC 8620 §5.3). */
  echo: Record<string, unknown>;
}

/**
 * The `emailPush` that `source` (a create or a patch) sets, or `current` when it sets none, for a
 * subscription with `keys` or without (`keyed`). Without the capability in `using` the property is
 * unknown, refused with the others.
 */
const emailPushField = (
  source: Record<string, unknown>,
  scope: PushScope,
  current: Record<string, EmailPushConfig> | null,
  keyed: boolean
): EmailPushField => {
  const unchanged = { echo: {}, invalid: [], refusal: null, value: current };
  if (!(scope.emailPush && Object.hasOwn(source, "emailPush"))) {
    return unchanged;
  }
  const parsed = parseEmailPush(source.emailPush, scope.accounts, keyed);
  if (!("error" in parsed)) {
    return {
      ...unchanged,
      echo: filledIn(source.emailPush, parsed.value),
      value: parsed.value,
    };
  }
  return parsed.error === "forbidden"
    ? {
        ...unchanged,
        refusal: error("forbidden", {
          description: "emailPush names an Account the caller cannot reach",
        }),
      }
    : { ...unchanged, invalid: ["emailPush"] };
};

/** An update's refusal: its invalid properties first, else what its `emailPush` refused. */
const updateRefusal = (
  invalid: readonly string[],
  field: EmailPushField
): ProtocolError | null =>
  invalid.length > 0
    ? error("invalidProperties", { properties: [...new Set(invalid)] })
    : field.refusal;

/** The properties each method takes, with `emailPush` when the Request names its capability. */
const withEmailPush = (properties: ReadonlySet<string>) =>
  new Set([...properties, "emailPush"]);
const ALLOWED = {
  emailPush: {
    create: withEmailPush(CREATE_PROPERTIES),
    get: withEmailPush(GET_PROPERTIES),
    update: withEmailPush(UPDATE_PROPERTIES),
  },
  plain: {
    create: CREATE_PROPERTIES,
    get: GET_PROPERTIES,
    update: UPDATE_PROPERTIES,
  },
};
const allowedFor = (scope: PushScope) =>
  scope.emailPush ? ALLOWED.emailPush : ALLOWED.plain;

const randomToken = (): string =>
  base64url(crypto.getRandomValues(new Uint8Array(16)));

const getView = (
  row: Subscription,
  properties: Set<string> | null,
  emailPush: boolean
): Record<string, unknown> => {
  const view: Record<string, unknown> = { id: row.id };
  const include = (property: string) =>
    properties === null || properties.has(property);
  if (include("deviceClientId")) {
    view.deviceClientId = row.deviceClientId;
  }
  if (include("verificationCode")) {
    view.verificationCode = row.verified ? row.verificationCode : null;
  }
  if (include("expires")) {
    view.expires = utcDate(row.expires);
  }
  if (include("types")) {
    view.types = row.types;
  }
  if (emailPush && include("emailPush")) {
    view.emailPush = row.emailPush;
  }
  return view;
};

export class PushSubscriptions {
  readonly #store: SubscriptionStore;
  readonly #hooks: {
    verify: (sub: Subscription) => Promise<void>;
    changed: () => Promise<void>;
  };
  readonly #limit: number;

  constructor(
    store: SubscriptionStore,
    hooks: {
      verify: (sub: Subscription) => Promise<void>;
      changed: () => Promise<void>;
    },
    limit = 16
  ) {
    this.#store = store;
    this.#hooks = hooks;
    this.#limit = limit;
  }

  async execute(
    method: string,
    args: Record<string, unknown>,
    credentialId: string,
    now: number,
    scope: PushScope
  ): Promise<Result<Record<string, unknown>, ProtocolError>> {
    const mutated = { value: this.#prune(now) };
    try {
      if (method === "PushSubscription/get") {
        return this.#get(args, credentialId, scope);
      }
      if (method === "PushSubscription/set") {
        return await this.#set(args, credentialId, now, mutated, scope);
      }
      return Result.err(error("unknownMethod"));
    } finally {
      if (mutated.value) {
        await this.#hooks.changed();
      }
    }
  }

  #prune(now: number): boolean {
    let mutated = false;
    for (const row of this.#store.list()) {
      if (subscriptionExpired(row, now)) {
        this.#store.delete(row.id);
        mutated = true;
      }
    }
    return mutated;
  }

  /** A well-formed create's refusal: what its `emailPush` refused, else the User's limit. */
  #createRefusal(field: EmailPushField): ProtocolError | null {
    if (field.refusal) {
      return field.refusal;
    }
    return this.#store.list().length >= this.#limit ? error("overQuota") : null;
  }

  #get(
    args: Record<string, unknown>,
    credentialId: string,
    scope: PushScope
  ): Result<Record<string, unknown>, ProtocolError> {
    if (!hasOnly(args, new Set(["ids", "properties"]))) {
      return Result.err(error("invalidArguments"));
    }
    const ids = args.ids ?? null;
    if (
      ids !== null &&
      (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
    ) {
      return Result.err(error("invalidArguments"));
    }
    const requestedProperties = args.properties ?? null;
    if (
      requestedProperties !== null &&
      (!Array.isArray(requestedProperties) ||
        requestedProperties.some((property) => typeof property !== "string"))
    ) {
      return Result.err(error("invalidArguments"));
    }
    const properties =
      requestedProperties === null
        ? null
        : new Set(requestedProperties as string[]);
    if (
      properties &&
      [...properties].some((name) => PRIVATE_PROPERTIES.has(name))
    ) {
      return Result.err(error("forbidden"));
    }
    if (
      properties &&
      [...properties].some((name) => !allowedFor(scope).get.has(name))
    ) {
      return Result.err(error("invalidArguments"));
    }

    const available = new Map(
      this.#store
        .list()
        .filter((row) => row.credentialId === credentialId)
        .map((row) => [row.id, row])
    );
    const selectedIds =
      ids === null ? [...available.keys()] : (ids as string[]);
    const list: Record<string, unknown>[] = [];
    const notFound: string[] = [];
    for (const id of selectedIds) {
      const row = available.get(id);
      if (row) {
        list.push(getView(row, properties, scope.emailPush));
      } else {
        notFound.push(id);
      }
    }
    return Result.ok({ list, notFound });
  }

  async #set(
    args: Record<string, unknown>,
    credentialId: string,
    now: number,
    mutated: { value: boolean },
    scope: PushScope
  ): Promise<Result<Record<string, unknown>, ProtocolError>> {
    if (!hasOnly(args, new Set(["create", "update", "destroy"]))) {
      return Result.err(error("invalidArguments"));
    }
    const create = args.create ?? {};
    const update = args.update ?? {};
    const destroy = args.destroy ?? [];
    if (
      !isRecord(create) ||
      !isRecord(update) ||
      !Array.isArray(destroy) ||
      destroy.some((id) => typeof id !== "string")
    ) {
      return Result.err(error("invalidArguments"));
    }

    const created: Record<string, unknown> = {};
    const notCreated: Record<string, ProtocolError> = {};
    const updated: Record<string, Record<string, unknown> | null> = {};
    const notUpdated: Record<string, ProtocolError> = {};
    const destroyed: string[] = [];
    const notDestroyed: Record<string, ProtocolError> = {};
    const createdIds = new Map<string, string>();

    for (const [creationId, candidate] of Object.entries(create)) {
      if (!isRecord(candidate)) {
        notCreated[creationId] = error("invalidProperties");
        continue;
      }
      const invalid = Object.keys(candidate).filter(
        (property) => !allowedFor(scope).create.has(property)
      );
      if (
        typeof candidate.deviceClientId !== "string" ||
        candidate.deviceClientId.length === 0
      ) {
        invalid.push("deviceClientId");
      }
      if (!validUrl(candidate.url)) {
        invalid.push("url");
      }
      if (
        candidate.verificationCode !== undefined &&
        candidate.verificationCode !== null
      ) {
        invalid.push("verificationCode");
      }
      if (!validTypes(candidate.types ?? null)) {
        invalid.push("types");
      }
      const expires = parseExpires(candidate.expires, now);
      if (expires === undefined) {
        invalid.push("expires");
      }
      const keys = candidate.keys ?? null;
      if (keys !== null && !(await validKeys(keys))) {
        invalid.push("keys");
      }
      const emailPush = emailPushField(candidate, scope, null, keys !== null);
      invalid.push(...emailPush.invalid);
      if (invalid.length > 0 || expires === undefined) {
        notCreated[creationId] = error("invalidProperties", {
          properties: [...new Set(invalid)],
        });
        continue;
      }
      const refusal = this.#createRefusal(emailPush);
      if (refusal) {
        notCreated[creationId] = refusal;
        continue;
      }

      let id = `P${randomToken()}`;
      while (this.#store.get(id)) {
        id = `P${randomToken()}`;
      }
      const row: Subscription = {
        createdAt: now,
        credentialId,
        deviceClientId: candidate.deviceClientId as string,
        emailPush: emailPush.value,
        expires,
        id,
        keys: keys as { p256dh: string; auth: string } | null,
        types: (candidate.types ?? null) as string[] | null,
        url: candidate.url as string,
        verificationCode: randomToken(),
        verified: false,
      };
      this.#store.put(row);
      createdIds.set(creationId, id);
      mutated.value = true;
      created[creationId] = {
        expires: utcDate(row.expires),
        id,
        keys: row.keys,
        ...emailPush.echo,
      };
      await this.#hooks.verify(row);
    }

    const resolveId = (id: string) =>
      id.startsWith("#") ? createdIds.get(id.slice(1)) : id;
    const destroying = new Set(
      (destroy as string[])
        .map(resolveId)
        .filter((id): id is string => id !== undefined)
    );

    for (const [requestedId, patch] of Object.entries(update)) {
      const id = resolveId(requestedId);
      if (id === undefined) {
        notUpdated[requestedId] = error("notFound");
        continue;
      }
      if (destroying.has(id)) {
        notUpdated[requestedId] = error("willDestroy");
        continue;
      }
      const row = this.#store.get(id);
      if (!row || row.credentialId !== credentialId) {
        notUpdated[id] = error("notFound");
        continue;
      }
      if (!isRecord(patch)) {
        notUpdated[id] = error("invalidProperties");
        continue;
      }
      if (Object.keys(patch).some((property) => property.includes("/"))) {
        notUpdated[id] = error("invalidPatch");
        continue;
      }
      // RFC 8620 §5.3: an immutable property the client repeats unchanged is not an error.
      const invalid = Object.keys(patch).filter(
        (property) =>
          !(
            allowedFor(scope).update.has(property) ||
            (property === "id" && patch.id === row.id) ||
            (property === "deviceClientId" &&
              patch.deviceClientId === row.deviceClientId)
          )
      );
      let { expires } = row;
      if (Object.hasOwn(patch, "expires")) {
        const parsed = parseExpires(patch.expires, now);
        if (parsed === undefined) {
          invalid.push("expires");
        } else {
          expires = parsed;
        }
      }
      let { types } = row;
      if (Object.hasOwn(patch, "types")) {
        const { types: patchedTypes } = patch;
        if (validTypes(patchedTypes)) {
          types = patchedTypes;
        } else {
          invalid.push("types");
        }
      }
      // `keys` is immutable (not in UPDATE_PROPERTIES), so the row's decide.
      const emailPush = emailPushField(
        patch,
        scope,
        row.emailPush,
        row.keys !== null
      );
      invalid.push(...emailPush.invalid);
      let { verified } = row;
      if (Object.hasOwn(patch, "verificationCode")) {
        if (
          typeof patch.verificationCode !== "string" ||
          patch.verificationCode !== row.verificationCode
        ) {
          invalid.push("verificationCode");
        } else {
          verified = true;
        }
      }
      const refusal = updateRefusal(invalid, emailPush);
      if (refusal) {
        notUpdated[id] = refusal;
        continue;
      }
      const next: Subscription = {
        ...row,
        emailPush: emailPush.value,
        expires,
        types,
        verified,
      };
      const stored: Subscription = {
        ...row,
        emailPush: row.emailPush,
        expires: row.expires,
        types: row.types,
        verified: row.verified,
      };
      if (JSON.stringify(next) !== JSON.stringify(stored)) {
        this.#store.put(next);
        mutated.value = true;
      }
      const serverSet: Record<string, unknown> = { ...emailPush.echo };
      if (
        Object.hasOwn(patch, "expires") &&
        patch.expires !== utcDate(expires)
      ) {
        serverSet.expires = utcDate(expires);
      }
      updated[id] = Object.keys(serverSet).length === 0 ? null : serverSet;
    }

    for (const requestedId of destroy as string[]) {
      const id = resolveId(requestedId);
      if (id === undefined) {
        notDestroyed[requestedId] = error("notFound");
        continue;
      }
      const row = this.#store.get(id);
      if (!row || row.credentialId !== credentialId) {
        notDestroyed[id] = error("notFound");
        continue;
      }
      this.#store.delete(id);
      mutated.value = true;
      destroyed.push(id);
    }

    return Result.ok(
      setResponse({
        created,
        destroyed,
        notCreated,
        notDestroyed,
        notUpdated,
        updated,
      })
    );
  }
}

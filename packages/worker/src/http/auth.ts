import {
  canonicalSecret,
  hashSecret,
  normalizeLoginName,
} from "@cubby/directory";

import type { InternalContext, VerifiedCaller } from "../contracts";
import type { Env } from "../env";
import { directory } from "./rpc";

interface CachedCredential {
  expiresAt: number;
  caller: VerifiedCaller;
  /** When the Directory last answered for it, or was last asked again after a miss. */
  askedAt: number;
}
/** A cached caller that does not reach an Account is asked of the Directory again at most this often. */
const REVALIDATE_MS = 5000;
const caches = new WeakMap<object, Map<string, CachedCredential>>();
/** Bumped by every clear, so a verification already in flight cannot store what the clear dropped. */
const generations = new WeakMap<object, number>();

const cacheOf = (env: Env): Map<string, CachedCredential> => {
  let cache = caches.get(env.DIRECTORY);
  if (!cache) {
    cache = new Map();
    caches.set(env.DIRECTORY, cache);
  }
  return cache;
};

const generationOf = (env: Env): number => generations.get(env.DIRECTORY) ?? 0;

/**
 * Keeps a verified caller for 60 s, unless a clear came while it was being verified. A disabled
 * Account is refused by its Account DO (410) once the settings push lands, but a cached caller can
 * still list it in the Session for up to those 60 s.
 */
const remember = (
  env: Env,
  hash: string,
  caller: VerifiedCaller,
  generation: number
): void => {
  if (generationOf(env) !== generation) {
    return;
  }
  const cache = cacheOf(env);
  if (cache.size >= 1000) {
    cache.delete(cache.keys().next().value ?? "");
  }
  const now = Date.now();
  cache.set(hash, { askedAt: now, caller, expiresAt: now + 60_000 });
};

/** The credential's caller, from this isolate's cache or the Directory; null when unknown. */
const verified = async (
  env: Env,
  ctx: InternalContext,
  hash: string,
  secret: string
): Promise<VerifiedCaller | null> => {
  const hit = cacheOf(env).get(hash);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.caller;
  }
  const generation = generationOf(env);
  const caller = await directory(env).verifyCredential(ctx, secret);
  if (caller) {
    remember(env, hash, caller, generation);
  } else {
    cacheOf(env).delete(hash);
  }
  return caller;
};

/** Whether the caller reaches the Account at all: by a Grant, or by an Object share. */
export const reaches = (caller: VerifiedCaller, accountId: string): boolean =>
  Object.hasOwn(caller.roles, accountId) ||
  caller.shares?.[accountId] !== undefined;

/**
 * The caller for a request naming `accountIds`. A cached caller that reaches them all is returned
 * as it is. One that does not may be up to 60 s behind a Grant or a share made since, so the
 * Directory is asked again and its answer cached, at most once per `REVALIDATE_MS` for a
 * credential: a client naming an Account it does not reach costs no more than that. What the
 * Directory just answered, in this request or another, is not asked again.
 */
export const callerReaching = async (
  env: Env,
  ctx: InternalContext,
  secret: string,
  caller: VerifiedCaller,
  accountIds: readonly string[]
): Promise<VerifiedCaller> => {
  if (accountIds.every((id) => reaches(caller, id))) {
    return caller;
  }
  const hash = await hashSecret(secret);
  const entry = cacheOf(env).get(hash);
  const now = Date.now();
  if (!entry || now - entry.askedAt < REVALIDATE_MS) {
    return entry?.caller ?? caller;
  }
  // Marked before the call, so requests arriving while it is in flight do not ask too.
  entry.askedAt = now;
  const generation = generationOf(env);
  const fresh = await directory(env).verifyCredential(ctx, secret);
  if (!fresh) {
    cacheOf(env).delete(hash);
    return caller;
  }
  remember(env, hash, fresh, generation);
  return fresh;
};

/**
 * The caller of a secret, with `username` (Basic, IMAP LOGIN) one of their Personal Account's
 * Addresses for an app password; null when either fails. Checked on cache hits too, with the
 * Directory's own login name rule, so a `+tag` username the Directory accepts is not refused here.
 */
export const verifySecret = async (
  env: Env,
  ctx: InternalContext,
  username: string | null,
  given: string
): Promise<{ caller: VerifiedCaller; secret: string } | null> => {
  const secret = canonicalSecret(given);
  if (!secret || secret.length > 256) {
    return null;
  }
  const caller = await verified(env, ctx, await hashSecret(secret), secret);
  if (!caller) {
    return null;
  }
  if (username !== null) {
    const normalized = normalizeLoginName(username);
    if (
      caller.kind !== "appPassword" ||
      normalized.isErr() ||
      !(caller.personalAddresses ?? [caller.primaryAddress]).includes(
        normalized.value.address
      )
    ) {
      return null;
    }
  }
  return { caller, secret };
};

/**
 * The caller as a route that does not enforce a restricted app password's Permissions yet takes it
 * (IMAP, SMTP and DAV, ADR 0065): each Role a reader's, as a read-only password's are, so it
 * writes nothing there. Its context is read only there too (`writesNothing`).
 */
export const readerUntilOpen = (caller: VerifiedCaller): VerifiedCaller =>
  caller.scope?.allow
    ? {
        ...caller,
        roles: Object.fromEntries(
          Object.keys(caller.roles).map((id) => [id, "reader" as const])
        ),
      }
    : caller;

export const authenticate = async (
  request: Request,
  env: Env,
  ctx: InternalContext
): Promise<{ caller: VerifiedCaller; secret: string } | null> => {
  const authorization = request.headers.get("authorization") ?? "";
  const separator = authorization.indexOf(" ");
  const scheme = authorization.slice(0, separator).toLowerCase();
  let secret = authorization.slice(separator + 1).trim();
  let username: string | null = null;
  if (scheme === "basic") {
    let decoded: string;
    try {
      decoded = atob(secret);
    } catch {
      return null;
    }
    const colon = decoded.indexOf(":");
    if (colon === -1) {
      return null;
    }
    username = decoded.slice(0, colon);
    secret = decoded.slice(colon + 1);
  } else if (scheme !== "bearer") {
    return null;
  }
  return await verifySecret(env, ctx, username, secret);
};

export const invalidateCredential = async (
  env: Env,
  secret: string
): Promise<void> => {
  generations.set(env.DIRECTORY, generationOf(env) + 1);
  caches.get(env.DIRECTORY)?.delete(await hashSecret(secret));
};

/**
 * Forgets cached credentials in this isolate after a write that may revoke one: those of `userId`
 * after the User's own account write, every one after an admin write.
 */
export const forgetCredentials = (env: Env, userId?: string): void => {
  generations.set(env.DIRECTORY, generationOf(env) + 1);
  const cache = caches.get(env.DIRECTORY);
  if (userId === undefined) {
    cache?.clear();
    return;
  }
  for (const [hash, entry] of cache ?? []) {
    if (entry.caller.userId === userId) {
      cache?.delete(hash);
    }
  }
};

export const unauthorized = async (
  request: Request,
  env: Env
): Promise<Response> => {
  const { success } = await env.AUTH_LIMIT.limit({
    key: request.headers.get("cf-connecting-ip") ?? "unknown",
  });
  return Response.json(
    {
      code: success ? "unauthorized" : "rateLimit",
      details: null,
      message: success
        ? "Missing or invalid credential"
        : "Too many authentication failures",
    },
    {
      headers: success
        ? {
            // Both schemes are named so clients such as Ltt.rs and meli can choose.
            "WWW-Authenticate": 'Basic realm="cubby", Bearer realm="cubby"',
          }
        : { "Retry-After": "60" },
      status: success ? 401 : 429,
    }
  );
};

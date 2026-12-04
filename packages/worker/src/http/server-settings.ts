import type { InternalContext } from "../contracts";
import type { Env } from "../env";
import { directory } from "./rpc";

/**
 * How long an isolate answers from its copy of the server settings: the credential cache's 60 s
 * (`auth.ts`), so the Session document and the Session `state` it carries are each at most 60 s old
 * (ADR 0002, docs/adr/0002-single-directory-durable-object.md). After the VAPID key pair is
 * replaced, an isolate other than the one that took the write advertises the old public key for up
 * to this long; a client that subscribes in that window has its pushes refused by the push service
 * until it fetches the Session again and subscribes with the new key. The Push hub signs with the new
 * pair from its next drain batch.
 */
const SETTINGS_TTL_MS = 60_000;

/**
 * The only settings the edge caches, for the Session document, the upload limit, the longest
 * delayed send it advertises (`outbound.maxDelayedSendSeconds`), whose free/busy a User may read
 * (`availability.default`), whether IMAP and SMTP are on (`imap.enabled`, `smtp.enabled`) and where
 * autoconfig points their clients (`mail.host`). The Directory returns
 * just these, so no secret (`vapid.privateJwk`, a webhook URL) reaches or stays in an isolate.
 */
const EDGE_SETTINGS = [
  "availability.default",
  "canonicalHost",
  "maxSizeUpload",
  "outbound.maxDelayedSendSeconds",
  "vapid.publicKey",
  "sharing.objects",
  "imap.enabled",
  "smtp.enabled",
  "mail.host",
];

interface CachedSettings {
  expiresAt: number;
  value: Record<string, unknown>;
}
// Values only, never a pending promise: a promise one request started must not be awaited by another.
const caches = new WeakMap<object, CachedSettings>();
/** Bumped by every clear, so a read already in flight cannot store what the clear dropped. */
const generations = new WeakMap<object, number>();

/** `keys` of the Directory's settings, read now and never cached. */
export const freshSettings = (
  env: Env,
  ctx: InternalContext,
  keys: readonly string[]
): Promise<Record<string, unknown>> => directory(env).serverSettings(ctx, keys);

/** The edge's settings, from the Directory at most once per `SETTINGS_TTL_MS` in this isolate. */
export const serverSettings = async (
  env: Env,
  ctx: InternalContext
): Promise<Record<string, unknown>> => {
  const hit = caches.get(env.DIRECTORY);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.value;
  }
  const generation = generations.get(env.DIRECTORY) ?? 0;
  const value = await freshSettings(env, ctx, EDGE_SETTINGS);
  if ((generations.get(env.DIRECTORY) ?? 0) === generation) {
    caches.set(env.DIRECTORY, {
      expiresAt: Date.now() + SETTINGS_TTL_MS,
      value,
    });
  }
  return value;
};

/** Drops this isolate's copy, after an admin write through it that may have changed a setting. */
export const forgetServerSettings = (env: Env): void => {
  generations.set(env.DIRECTORY, (generations.get(env.DIRECTORY) ?? 0) + 1);
  caches.delete(env.DIRECTORY);
};

// Spamhaus DQS lookups: the DBL and ZRD zones over DNS-over-HTTPS (RFC 8484, GET with `?dns=`),
// cached for one hour in `do_dqs_cache`. Every lookup for one message shares a 2 second budget; a
// timeout, a resolver error, an oversized, truncated or mismatched response, or a `127.255.255.x`
// answer is `unknown`, is not cached and never fails the caller.
import { concatBytes } from "@cubby/mime";
import type { DqsAnswer } from "@cubby/spam";
import type { Db } from "@cubby/store";

import type { AccountSettings } from "../contracts";
import { dqsResolverUrl } from "../dqs-resolver";
import { base64url } from "../encoding";
import { HOUR } from "./persistence";

/** All lookups for one message share this budget. */
const DQS_BUDGET_MS = 2000;
const CACHE_MS = HOUR;
const ZONES = ["dbl", "zrd"] as const;
/** A DNS message never exceeds 65,535 bytes. */
const MAX_RESPONSE_BYTES = 65_535;
const DQS_KEY = /^[A-Za-z0-9]{1,63}$/u;
const ASCII_LABEL = /^[!-~]{1,63}$/u;

type DqsResult = DqsAnswer["result"];

export type DqsFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Looks up domains for one message; resolves within the budget and never rejects for the network. */
export type DqsLookup = (domains: readonly string[]) => Promise<DqsAnswer[]>;

export interface DqsConfig {
  key: string;
  /** The DoH endpoint, an https URL. */
  resolver: string;
}

/**
 * DQS is on only with both a key and a resolver. The key is the `DQS_KEY` Worker secret only, which
 * the Account reads from its own `env`; the resolver is the `spam.dqsResolver` setting.
 */
export const dqsConfig = (
  secret: string | undefined,
  settings: Pick<AccountSettings, "dqsResolver">
): DqsConfig | null => {
  const key = secret?.trim() ?? "";
  const resolver = dqsResolverUrl(settings.dqsResolver);
  return DQS_KEY.test(key) && resolver !== null ? { key, resolver } : null;
};

/** An RFC 1035 query for the A records of `name`, id 0 as RFC 8484 recommends; null if not a valid name. */
const dnsQuery = (name: string): Uint8Array | null => {
  const labels = name.split(".");
  if (name.length > 253 || !labels.every((label) => ASCII_LABEL.test(label))) {
    return null;
  }
  const bytes = [0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0];
  for (const label of labels) {
    bytes.push(
      label.length,
      ...[...label].map((char) => char.codePointAt(0) ?? 0)
    );
  }
  bytes.push(0, 0, 1, 0, 1);
  return Uint8Array.from(bytes);
};

/** The offset after a (possibly compressed) domain name, or null when it runs off the message. */
const skipName = (bytes: Uint8Array, start: number): number | null => {
  let at = start;
  for (let labels = 0; labels < 128; labels += 1) {
    const length = bytes[at];
    if (length === undefined) {
      return null;
    }
    if (length === 0) {
      return at + 1;
    }
    if (length >= 0xc0) {
      return at + 2 <= bytes.length ? at + 2 : null;
    }
    if (length > 63) {
      return null;
    }
    at += length + 1;
  }
  return null;
};

/** The question's name, read without compression; null when malformed. */
const questionName = (
  bytes: Uint8Array,
  start: number
): { name: string; end: number } | null => {
  const labels: string[] = [];
  let at = start;
  for (let count = 0; count < 128; count += 1) {
    const length = bytes[at];
    if (length === undefined || length > 63) {
      return null;
    }
    if (length === 0) {
      return { end: at + 1, name: labels.join(".") };
    }
    if (at + 1 + length > bytes.length) {
      return null;
    }
    labels.push(
      String.fromCodePoint(...bytes.subarray(at + 1, at + 1 + length))
    );
    at += length + 1;
  }
  return null;
};

/**
 * Checks the header and question of a response to the A query for `name` (id 0): a complete,
 * untruncated standard-query response with one question matching the query's name, type and
 * class. Returns the RCODE and where the answer section starts, or null for anything else.
 */
const responseTo = (
  bytes: Uint8Array,
  name: string
): { rcode: number; answers: number } | null => {
  if (bytes.length < 12) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint16(2);
  const response = flags >= 0x80_00;
  const opcode = Math.floor(flags / 0x8_00) % 16;
  const truncated = Math.floor(flags / 0x2_00) % 2 === 1;
  if (
    view.getUint16(0) !== 0 ||
    !response ||
    opcode !== 0 ||
    truncated ||
    view.getUint16(4) !== 1
  ) {
    return null;
  }
  const question = questionName(bytes, 12);
  if (
    question === null ||
    question.end + 4 > bytes.length ||
    question.name.toLowerCase() !== name.toLowerCase() ||
    view.getUint16(question.end) !== 1 ||
    view.getUint16(question.end + 2) !== 1
  ) {
    return null;
  }
  return { answers: question.end + 4, rcode: flags % 16 };
};

/**
 * One zone's answer to the A query for `name`, counted only once the response matches the query
 * (`responseTo`). NXDOMAIN and an empty answer are clean; an A record in `127.0.1.0/24` (DBL) or
 * `127.0.2.0/24` (ZRD), from .2 to .254, is listed; `127.255.255.x` (query refused, key invalid,
 * rate limited), any other address, another RCODE, and a truncated, malformed or mismatched
 * message are unknown.
 */
export const zoneAnswer = (bytes: Uint8Array, name: string): DqsResult => {
  const header = responseTo(bytes, name);
  if (header === null || (header.rcode !== 0 && header.rcode !== 3)) {
    return "unknown";
  }
  if (header.rcode === 3) {
    return "clean";
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at: number | null = header.answers;
  const addresses: number[][] = [];
  for (let index = 0; index < view.getUint16(6); index += 1) {
    at = skipName(bytes, at);
    if (at === null || at + 10 > bytes.length) {
      return "unknown";
    }
    const type = view.getUint16(at);
    const length = view.getUint16(at + 8);
    const data = at + 10;
    if (data + length > bytes.length) {
      return "unknown";
    }
    if (type === 1 && length === 4) {
      addresses.push([...bytes.subarray(data, data + 4)]);
    }
    at = data + length;
  }
  if (addresses.length === 0) {
    return "clean";
  }
  return addresses.some(
    ([a, b, c, d = 0]) =>
      a === 127 && b === 0 && (c === 1 || c === 2) && d >= 2 && d < 255
  )
    ? "listed"
    : "unknown";
};

/**
 * The response body, read up to `limit` bytes; null, with the body cancelled, when it declares or
 * reaches more, so an oversized answer is never read whole.
 */
const readLimited = async (
  response: Response,
  limit: number
): Promise<Uint8Array | null> => {
  if (!response.body) {
    return new Uint8Array();
  }
  if (Number(response.headers.get("content-length") ?? "0") > limit) {
    await response.body.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- the body is read in order up to the limit
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > limit) {
      // oxlint-disable-next-line no-await-in-loop -- the loop ends here
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return concatBytes(chunks);
};

const queryZone = async (
  config: DqsConfig,
  name: string,
  fetcher: DqsFetch,
  signal: AbortSignal
): Promise<DqsResult> => {
  const query = dnsQuery(name);
  if (query === null) {
    return "unknown";
  }
  const url = new URL(config.resolver);
  url.searchParams.set("dns", base64url(query));
  try {
    const response = await fetcher(url.href, {
      headers: { accept: "application/dns-message" },
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return "unknown";
    }
    const bytes = await readLimited(response, MAX_RESPONSE_BYTES);
    return bytes === null ? "unknown" : zoneAnswer(bytes, name);
  } catch {
    return "unknown";
  }
};

/** A domain is listed by either zone; otherwise unknown if either zone could not answer. */
const queryDomain = async (
  config: DqsConfig,
  domain: string,
  fetcher: DqsFetch,
  signal: AbortSignal
): Promise<DqsResult> => {
  const results = await Promise.all(
    ZONES.map((zone) =>
      queryZone(
        config,
        `${domain}.${config.key}.${zone}.dq.spamhaus.net`,
        fetcher,
        signal
      )
    )
  );
  if (results.includes("listed")) {
    return "listed";
  }
  return results.includes("unknown") ? "unknown" : "clean";
};

const readCache = (
  db: Db,
  domains: readonly string[],
  now: number
): Map<string, DqsResult> =>
  new Map(
    db
      .exec<{ domain: string; result: DqsResult }>(
        `SELECT domain, result FROM do_dqs_cache WHERE expiresAt > ? AND domain IN (${domains.map(() => "?").join(", ")})`,
        now,
        ...domains
      )
      .map((row) => [row.domain, row.result])
  );

/** Caches definite answers for an hour and drops expired rows; unknown answers are not cached. */
const writeCache = (db: Db, answers: readonly DqsAnswer[], now: number) => {
  const definite = answers.filter((answer) => answer.result !== "unknown");
  if (definite.length === 0) {
    return;
  }
  db.transaction(() => {
    db.run("DELETE FROM do_dqs_cache WHERE expiresAt <= ?", now);
    for (const answer of definite) {
      db.run(
        "INSERT INTO do_dqs_cache (domain, result, expiresAt) VALUES (?, ?, ?) ON CONFLICT(domain) DO UPDATE SET result = excluded.result, expiresAt = excluded.expiresAt",
        answer.domain,
        answer.result,
        now + CACHE_MS
      );
    }
  });
};

/**
 * A promise resolving to `value` once `ms` have passed (calling `onExpire` first), and the function
 * that cancels its timer. It bounds work that may ignore an abort signal.
 */
export const deadline = <T>(
  ms: number,
  value: T,
  onExpire?: () => void
): { expired: Promise<T>; cancel: () => void } => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // oxlint-disable-next-line promise/avoid-new -- a timer has no promise API in every runtime this runs on
  const expired = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      onExpire?.();
      resolve(value);
    }, ms);
  });
  return { cancel: () => clearTimeout(timer), expired };
};

/** Each pending lookup resolves `unknown` when the budget runs out; the requests are aborted. */
const lookupWithin = async (
  config: DqsConfig,
  domains: readonly string[],
  fetcher: DqsFetch,
  budgetMs: number
): Promise<DqsAnswer[]> => {
  const controller = new AbortController();
  const budget = deadline<DqsResult>(budgetMs, "unknown", () =>
    controller.abort()
  );
  try {
    return await Promise.all(
      domains.map(async (domain) => ({
        domain,
        result: await Promise.race([
          queryDomain(config, domain, fetcher, controller.signal),
          budget.expired,
        ]),
      }))
    );
  } finally {
    budget.cancel();
  }
};

/**
 * The DQS lookup for one Account, or null when DQS is off. Cached answers younger than an hour are
 * used as they are; the rest are queried within `budgetMs`.
 */
export const dqsLookup = (
  db: Db,
  config: DqsConfig | null,
  fetcher: DqsFetch,
  now: () => number = Date.now,
  budgetMs: number = DQS_BUDGET_MS
): DqsLookup | null =>
  config === null
    ? null
    : async (domains) => {
        const unique = [...new Set(domains)];
        if (unique.length === 0) {
          return [];
        }
        const cached = readCache(db, unique, now());
        const fresh = await lookupWithin(
          config,
          unique.filter((domain) => !cached.has(domain)),
          fetcher,
          budgetMs
        );
        writeCache(db, fresh, now());
        const answers = new Map([
          ...cached,
          ...fresh.map((answer) => [answer.domain, answer.result] as const),
        ]);
        return unique.map((domain) => ({
          domain,
          result: answers.get(domain) ?? "unknown",
        }));
      };

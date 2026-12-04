const HOSTNAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu;

/**
 * The one reading of the DQS resolver setting (`spam.dqsResolver`), shared by
 * the admin settings validation and the Account's DQS lookup: an `https:` DoH URL without
 * credentials as given, or a bare host name as `https://<host>/dns-query`. Anything else (another
 * scheme, credentials, not a URL) is null.
 */
export const dqsResolverUrl = (value: unknown): string | null => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (HOSTNAME.test(trimmed)) {
    return `https://${trimmed.toLowerCase()}/dns-query`;
  }
  if (!URL.canParse(trimmed)) {
    return null;
  }
  const url = new URL(trimmed);
  return url.protocol === "https:" && url.username === "" && url.password === ""
    ? url.href
    : null;
};

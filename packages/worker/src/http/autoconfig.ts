// Thunderbird's autoconfig file (`config-v1.1.xml`), served unauthenticated at
// `https://<domain>/.well-known/autoconfig/mail/config-v1.1.xml` through the route domain setup
// creates (ADR 0045). The answer depends only on the Domain and the settings, never on the
// `emailaddress` a client sends, so it tells nobody whether an address exists.
import type { InternalContext } from "../contracts";
import { mailHost } from "../directory/settings-schema";
import type { Env } from "../env";
import { directory } from "./rpc";
import { serverSettings } from "./server-settings";

/** How long an isolate answers from its copy of the Domain names: the settings' 60 s. */
const DOMAINS_TTL_MS = 60_000;

const domainCaches = new WeakMap<
  object,
  { expiresAt: number; names: ReadonlySet<string> }
>();

/** Every Domain name, lowercased, from the Directory at most once a minute in this isolate. */
const domainNames = async (
  env: Env,
  ctx: InternalContext
): Promise<ReadonlySet<string>> => {
  const hit = domainCaches.get(env.DIRECTORY);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.names;
  }
  const names = new Set(await directory(env).sandboxDomains(ctx));
  domainCaches.set(env.DIRECTORY, {
    expiresAt: Date.now() + DOMAINS_TTL_MS,
    names,
  });
  return names;
};

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

/** One server element; the app password signs in, so the client sends it as a plain password over TLS. */
const server = (
  element: "incomingServer" | "outgoingServer",
  type: "imap" | "smtp",
  host: string,
  port: number
) => `    <${element} type="${type}">
      <hostname>${host}</hostname>
      <port>${port}</port>
      <socketType>SSL</socketType>
      <username>%EMAILADDRESS%</username>
      <authentication>password-cleartext</authentication>
    </${element}>
`;

/**
 * The autoconfig answer for the request's host: IMAP on 993 while `imap.enabled`, submission on 465
 * while `smtp.enabled`, both implicit TLS on `mail.host`. 404 for a host that is not a Domain, while
 * `mail.host` is unset (the bridge alone serves IMAP and SMTP), or when neither service is on.
 */
export const autoconfig = async (
  request: Request,
  env: Env,
  ctx: InternalContext
): Promise<Response> => {
  const settings = await serverSettings(env, ctx);
  const imap = settings["imap.enabled"] === true;
  const smtp = settings["smtp.enabled"] === true;
  const host = mailHost(settings);
  const domain = new URL(request.url).hostname.toLowerCase();
  if (!(imap || smtp) || host === null) {
    return new Response("Not Found", { status: 404 });
  }
  const served = await domainNames(env, ctx);
  if (!served.has(domain)) {
    return new Response("Not Found", { status: 404 });
  }
  // Escaped anyway: a value stored before validation, or a Domain name, must not shape the XML.
  const name = escapeXml(domain);
  const target = escapeXml(host);
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${name}">
    <domain>${name}</domain>
    <displayName>${name}</displayName>
    <displayShortName>${name}</displayShortName>
${imap ? server("incomingServer", "imap", target, 993) : ""}${smtp ? server("outgoingServer", "smtp", target, 465) : ""}  </emailProvider>
</clientConfig>
`;
  return new Response(body, {
    headers: { "content-type": "application/xml; charset=utf-8" },
  });
};

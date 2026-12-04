// An Apple configuration profile (`.mobileconfig`) with one IMAP mail account (IMAP on 993 and
// submission on 465, both implicit TLS) and one CardDAV and one CalDAV account at the canonical host
// on 443 (ADR 0061), each signing in with the address and the same app password. The profile is unsigned;
// without a password the device asks for the app password while installing it.
import { Result } from "@cubby/result";
import { z } from "zod";

import { invalid } from "./client";
import type { CliProblem } from "./client";

const profileSettings = z.object({
  canonicalHost: z.string().optional(),
  "imap.enabled": z.boolean().optional(),
  "mail.host": z.string().optional(),
  "smtp.enabled": z.boolean().optional(),
});

/** The hosts the profile points at. */
export interface ProfileHosts {
  /** `mail.host`, for IMAP and submission. */
  mail: string;
  /** canonicalHost as a bare host name, for CardDAV and CalDAV. */
  dav: string;
}

/**
 * From `GET /admin/settings`, the hosts the profile points at: `mail.host`, once IMAP and SMTP are
 * both on, and canonicalHost. Until the Operator sets `mail.host`, the switches serve only the
 * bridge and there is no public host to point a device at (ADR 0045).
 */
export const profileHosts = (
  settings: unknown
): Result<ProfileHosts, CliProblem> => {
  const read = profileSettings.safeParse(settings);
  const host = read.success ? read.data["mail.host"] : undefined;
  if (!(read.success && host)) {
    return Result.err(
      invalid(
        "mail.host is not set: IMAP and SMTP have no public host yet (docs/ops/go-live.md)"
      )
    );
  }
  const off = (["imap.enabled", "smtp.enabled"] as const).filter(
    (key) => read.data[key] !== true
  );
  if (off.length > 0) {
    return Result.err(
      invalid(
        `${off.join(" and ")} must be on: the profile sets up both IMAP and SMTP`
      )
    );
  }
  // As the Worker's canonicalHostName: the host name alone, without a scheme, port or path.
  const dav = read.data.canonicalHost
    ?.replace(/^https?:\/\//u, "")
    .replace(/[/:].*$/u, "");
  return dav
    ? Result.ok({ dav, mail: host })
    : Result.err(
        invalid(
          "canonicalHost is not set: the CardDAV account has no host (setup writes it)"
        )
      );
};

export interface MobileconfigInput {
  address: string;
  hosts: ProfileHosts;
  /** Embedded in clear in the file when given; left out, the device prompts for it. */
  password: string | undefined;
}

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

type PlistValue = string | number | boolean | PlistDict | PlistDict[];
interface PlistDict {
  [key: string]: PlistValue;
}

const plistValue = (value: PlistValue, indent: string): string => {
  if (typeof value === "string") {
    return `${indent}<string>${escapeXml(value)}</string>\n`;
  }
  if (typeof value === "number") {
    return `${indent}<integer>${value}</integer>\n`;
  }
  if (typeof value === "boolean") {
    return `${indent}<${value}/>\n`;
  }
  if (Array.isArray(value)) {
    return `${indent}<array>\n${value.map((item) => plistValue(item, `${indent}\t`)).join("")}${indent}</array>\n`;
  }
  const entries = Object.entries(value)
    .map(
      ([key, item]) =>
        `${indent}\t<key>${escapeXml(key)}</key>\n${plistValue(item, `${indent}\t`)}`
    )
    .join("");
  return `${indent}<dict>\n${entries}${indent}</dict>\n`;
};

/** The profile's XML property list. */
export const mobileconfig = ({
  address,
  hosts,
  password,
}: MobileconfigInput): string => {
  const host = hosts.mail;
  const secrets: PlistDict =
    password === undefined
      ? {}
      : { IncomingPassword: password, OutgoingPassword: password };
  const mail: PlistDict = {
    EmailAccountDescription: address,
    EmailAccountType: "EmailTypeIMAP",
    EmailAddress: address,
    IncomingMailServerAuthentication: "EmailAuthPassword",
    IncomingMailServerHostName: host,
    IncomingMailServerPortNumber: 993,
    IncomingMailServerUseSSL: true,
    IncomingMailServerUsername: address,
    OutgoingMailServerAuthentication: "EmailAuthPassword",
    OutgoingMailServerHostName: host,
    OutgoingMailServerPortNumber: 465,
    OutgoingMailServerUseSSL: true,
    OutgoingMailServerUsername: address,
    OutgoingPasswordSameAsIncomingPassword: true,
    ...secrets,
    PayloadDisplayName: `Mail (${address})`,
    PayloadIdentifier: `cubby.mail.${address}`,
    PayloadType: "com.apple.mail.managed",
    PayloadUUID: crypto.randomUUID().toUpperCase(),
    PayloadVersion: 1,
  };
  // The principal URL is the DAV root, which answers current-user-principal.
  const carddav: PlistDict = {
    CardDAVAccountDescription: `Contacts (${address})`,
    CardDAVHostName: hosts.dav,
    ...(password === undefined ? {} : { CardDAVPassword: password }),
    CardDAVPort: 443,
    CardDAVPrincipalURL: `https://${hosts.dav}/dav/`,
    CardDAVUseSSL: true,
    CardDAVUsername: address,
    PayloadDisplayName: `Contacts (${address})`,
    PayloadIdentifier: `cubby.carddav.${address}`,
    PayloadType: "com.apple.carddav.account",
    PayloadUUID: crypto.randomUUID().toUpperCase(),
    PayloadVersion: 1,
  };
  const caldav: PlistDict = {
    CalDAVAccountDescription: `Calendar (${address})`,
    CalDAVHostName: hosts.dav,
    ...(password === undefined ? {} : { CalDAVPassword: password }),
    CalDAVPort: 443,
    CalDAVPrincipalURL: `https://${hosts.dav}/dav/`,
    CalDAVUseSSL: true,
    CalDAVUsername: address,
    PayloadDisplayName: `Calendar (${address})`,
    PayloadIdentifier: `cubby.caldav.${address}`,
    PayloadType: "com.apple.caldav.account",
    PayloadUUID: crypto.randomUUID().toUpperCase(),
    PayloadVersion: 1,
  };
  const profile: PlistDict = {
    PayloadContent: [mail, carddav, caldav],
    PayloadDisplayName: `${address} mail`,
    PayloadIdentifier: `cubby.profile.${address}`,
    PayloadRemovalDisallowed: false,
    PayloadType: "Configuration",
    PayloadUUID: crypto.randomUUID().toUpperCase(),
    PayloadVersion: 1,
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${plistValue(profile, "")}</plist>
`;
};

import type { AppPasswordScope } from "@cubby/directory";
import {
  allowsNoWrite,
  bufferedLimits,
  CALENDARS,
  CALENDARS_PARSE,
  CAPABILITIES,
  COLLATIONS,
  CONTACTS,
  CORE,
  CUBBY_EXT,
  DEFAULT_LIMITS,
  EMAIL_PUSH,
  GRANTS,
  MAIL,
  MAIL_SHARE,
  MAX_DATA_SOURCES,
  MAX_AVAILABILITY_DURATION,
  MAX_SEND_ATTACHMENTS,
  MAX_SIEVE_NAME_BYTES,
  PRINCIPALS,
  PRINCIPALS_AVAILABILITY,
  PRINCIPALS_OWNER,
  SUBMISSION,
} from "@cubby/jmap";
import type { Permission, Role } from "@cubby/model";
import { LIMITS, SUPPORTED_EXTENSIONS } from "@cubby/sieve";
import {
  CALENDAR_LIMITS,
  dataKinds,
  MAX_BOOKS_PER_CARD,
  MAX_MAILBOX_DEPTH,
  MAX_MAILBOX_NAME_OCTETS,
  MAX_SIEVE_SCRIPTS,
  MAILBOX_WRITES,
} from "@cubby/store";

import type { VerifiedCaller } from "../contracts";
import { futureReleaseArgs, maxDelayedSend } from "../delayed-send";
import { maxSizeUpload } from "../upload-limit";

const urn = "urn:ietf:params:jmap:";
export const capabilityNames: ReadonlySet<string> = new Set([
  ...CAPABILITIES,
  `${urn}vacationresponse`,
  `${urn}sieve`,
  `${urn}quota`,
  `${urn}blob`,
  `${urn}websocket`,
  `${urn}webpush-vapid`,
  EMAIL_PUSH,
  PRINCIPALS_OWNER,
  CUBBY_EXT,
]);
export const MAX_REQUEST = 10_000_000;

/**
 * Capabilities whose methods need the admin Role: only an admin's Account advertises them
 * (docs/jmap-conformance.md item V1). Mail sharing too: only an admin, the owner included, holds
 * `mayShare` on a Mailbox (ADR 0033), and Bulwark Lite 1.17.1 offers its Mailbox share dialog on
 * the capability alone.
 */
const ADMIN_ONLY: ReadonlySet<string> = new Set([`${urn}sieve`, MAIL_SHARE]);
const belowAdmin: ReadonlySet<string> = new Set(
  [...capabilityNames].filter((name) => !ADMIN_ONLY.has(name))
);

/**
 * The capabilities an Account supports for a caller with this Role. A method of any other is
 * `accountNotSupportedByMethod` there (RFC 8620 §3.6.2), and the Session leaves it out of that
 * Account's `accountCapabilities`.
 */
export const capabilitiesForRole = (role: Role): ReadonlySet<string> =>
  role === "admin" ? capabilityNames : belowAdmin;

/** The account capability member that says whether the Role may create collections. */
const MAY_CREATE: Readonly<Record<string, string>> = {
  [CALENDARS]: "mayCreateCalendar",
  [CONTACTS]: "mayCreateAddressBook",
};

/**
 * The account capabilities advertised to a caller with this Role. Contacts' and Calendars' values
 * differ by Role: a reader may not create an Address book or a Calendar (RFC 9610 §1.4.1
 * `mayCreateAddressBook`, JMAP Calendars §1.5.1 `mayCreateCalendar`).
 */
const accountCapabilitiesFor = (
  accountCapabilities: Record<string, unknown>,
  role: Role
): Record<string, unknown> => {
  const supported = capabilitiesForRole(role);
  return Object.fromEntries(
    Object.entries(accountCapabilities)
      .filter(([name]) => supported.has(name))
      .map(([name, value]) => {
        const member = MAY_CREATE[name];
        return member === undefined
          ? [name, value]
          : [name, { ...(value as object), [member]: role !== "reader" }];
      })
  );
};

/**
 * The capability set the Session advertises for these settings: the one source for both the Session
 * document and its `state` hash, so any change to what clients see (limits, URLs, the VAPID key)
 * changes `state`.
 */
export const advertisedCapabilities = (
  settings: Record<string, unknown>,
  origin: string,
  now: number
) => {
  const configured = settings.canonicalHost;
  const base =
    typeof configured === "string"
      ? `https://${configured.replace(/^https?:\/\//u, "").replace(/\/$/u, "")}`
      : origin;
  const uploadLimit = maxSizeUpload(settings);
  // What the Account enforces for this setting: buffered methods stop at MAX_BUFFERED (ADR 0015,
  // docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
  const buffered = bufferedLimits(uploadLimit);
  const maxDelayed = maxDelayedSend(settings);
  const accountCapabilities: Record<string, unknown> = {
    [MAIL]: {
      emailQuerySortOptions: [
        "receivedAt",
        "sentAt",
        "size",
        "from",
        "to",
        "subject",
        "hasKeyword",
        "allInThreadHaveKeyword",
        "someInThreadHaveKeyword",
      ],
      maxMailboxDepth: MAX_MAILBOX_DEPTH,
      maxMailboxesPerEmail: null,
      // The send cap, so a client warns at attach time; drafts may be larger (urn:cubby:ext).
      maxSizeAttachmentsPerEmail: Math.min(MAX_SEND_ATTACHMENTS, uploadLimit),
      maxSizeMailboxName: MAX_MAILBOX_NAME_OCTETS,
      mayCreateTopLevelMailbox: true,
    },
    // Send later (docs/jmap-conformance.md item S3): FUTURERELEASE is the one extension.
    [SUBMISSION]: {
      maxDelayedSend: maxDelayed,
      submissionExtensions:
        maxDelayed > 0
          ? { FUTURERELEASE: futureReleaseArgs(maxDelayed, now) }
          : {},
    },
    // RFC 9007 §1.3: an empty object, in the Session and per Account; every Role may parse.
    [`${urn}mdn`]: {},
    // RFC 9610 §1.4.1; `mayCreateAddressBook` is set per Role (`accountCapabilitiesFor`).
    [CONTACTS]: { maxAddressBooksPerCard: MAX_BOOKS_PER_CARD },
    // JMAP Calendars §1.5.1 (ADR 0027); `mayCreateCalendar` is set per Role.
    [CALENDARS]: { ...CALENDAR_LIMITS },
    // JMAP Calendars §1.5.3: an empty object, in the Session and per Account.
    [CALENDARS_PARSE]: {},
    // draft-ietf-jmap-mail-sharing §2: an empty object; not while the Operator stops sharing.
    ...(settings["sharing.objects"] === "off" ? {} : { [MAIL_SHARE]: {} }),
    [`${urn}vacationresponse`]: {},
    [`${urn}sieve`]: {
      externalLists: null,
      implementation: "cubby-sieve/1",
      maxNumberRedirects: LIMITS.maxRedirects,
      maxNumberScripts: MAX_SIEVE_SCRIPTS,
      maxSizeScript: LIMITS.maxScriptBytes,
      maxSizeScriptName: MAX_SIEVE_NAME_BYTES,
      notificationMethods: ["mailto"],
      sieveExtensions: [...SUPPORTED_EXTENSIONS],
    },
    [`${urn}quota`]: {},
    // draft-ietf-jmap-emailpush-03 §2.1: an empty object, in the Session and per Account; every
    // Role reads mail, so every Account takes `emailPush` (docs/jmap-conformance.md item P9).
    [EMAIL_PUSH]: {},
    [`${urn}blob`]: {
      // RFC 9404 §3 MUST: the most data sources one Blob/upload object may name.
      maxDataSources: MAX_DATA_SOURCES,
      maxSizeBlobSet: buffered.maxSizeBlobSet,
      supportedDigestAlgorithms: ["sha-256"],
      // The types Blob/lookup answers for (RFC 9404 §3), all from the Mail capability.
      supportedTypeNames: ["Email", "Mailbox", "Thread"],
    },
    // Drafts may carry more than the send cap, for the opt-in rewrite into Share links, up to what
    // a draft build may hold in memory; an imported message may be at most maxSizeImport.
    [CUBBY_EXT]: {
      maxSizeAttachmentsPerDraft: buffered.maxSizeAttachmentsPerDraft,
      maxSizeImport: buffered.maxSizeImport,
    },
    // An empty object, on every Account the caller holds a Role on; a sharee's shows no Grants
    // (ADR 0069). Whether they may change them is their Role's (`admin`).
    [GRANTS]: {},
  };
  const capabilities: Record<string, unknown> = Object.fromEntries(
    [...capabilityNames]
      // RFC 9670 §1.5.2: an account capability only; `using` may still name it.
      .filter((name) => name !== PRINCIPALS_OWNER)
      .map((name) => [name, {}])
  );
  capabilities[CORE] = {
    // Exactly the collations the sorts implement (docs/jmap-conformance.md item Q2).
    collationAlgorithms: [...COLLATIONS],
    maxCallsInRequest: DEFAULT_LIMITS.maxCallsInRequest,
    // Enforced only by the Push hub, per User across its WebSocket connections
    // (`MAX_RUNNING_REQUESTS` running plus `WAITING_REQUESTS` waiting); HTTP requests are not counted.
    maxConcurrentRequests: 4,
    maxConcurrentUpload: 4,
    maxObjectsInGet: DEFAULT_LIMITS.maxObjectsInGet,
    maxObjectsInSet: DEFAULT_LIMITS.maxObjectsInSet,
    maxSizeRequest: MAX_REQUEST,
    maxSizeUpload: uploadLimit,
  };
  capabilities[`${urn}websocket`] = {
    supportsPush: true,
    url: `${base.replace(/^http/u, "ws")}/jmap/ws`,
  };
  if (typeof settings["vapid.publicKey"] === "string") {
    capabilities[`${urn}webpush-vapid`] = {
      applicationServerKey: settings["vapid.publicKey"],
    };
  } else {
    delete capabilities[`${urn}webpush-vapid`];
  }
  return { accountCapabilities, base, capabilities };
};

/**
 * The account capabilities of an Account the caller reaches by Object shares alone (ADR 0031): the
 * types it shares, Mail for Mailboxes, Contacts for Address books and Calendars for Calendars, and
 * nothing else, so no other method runs there. A sharee creates no collection, and with no
 * `mayShare` gets no `mail:share`.
 */
const shareCapabilitiesFor = (
  accountCapabilities: Record<string, unknown>,
  edgeKinds: readonly string[]
): Record<string, unknown> => {
  // A Calendar shared for free/busy alone is no data access (JMAP Calendars 2.1).
  const kinds = dataKinds(edgeKinds);
  return {
    ...(kinds.includes("Mailbox")
      ? {
          [MAIL]: {
            ...(accountCapabilities[MAIL] as object),
            mayCreateTopLevelMailbox: false,
          },
        }
      : {}),
    ...(kinds.includes("AddressBook")
      ? {
          [CONTACTS]: {
            ...(accountCapabilities[CONTACTS] as object),
            mayCreateAddressBook: false,
          },
        }
      : {}),
    ...(kinds.includes("Calendar")
      ? {
          [CALENDARS]: {
            ...(accountCapabilities[CALENDARS] as object),
            mayCreateCalendar: false,
          },
        }
      : {}),
  };
};

/**
 * The collection a capability makes, as its `may` member names it, and the Permission that lets a
 * restricted app password make it (ADR 0065).
 */
const MAY_CREATE_WITH: Readonly<
  Record<string, { member: string; needs: Permission }>
> = {
  [CALENDARS]: { member: "mayCreateCalendar", needs: "calendars:write" },
  [CONTACTS]: { member: "mayCreateAddressBook", needs: "contacts:write" },
  [MAIL]: { member: "mayCreateTopLevelMailbox", needs: "manage" },
};

/**
 * An Account's capabilities as a restricted app password holds them (ADR 0065): its Permissions in
 * `urn:cubby:ext`; without `manage`, no Sieve and no mail sharing, which need it, as below the admin
 * Role; and a collection made only with the Permission that makes it (`MAY_CREATE_WITH`).
 */
const withAllow = (
  capabilities: Record<string, unknown>,
  allow: readonly Permission[] | null
): Record<string, unknown> => {
  if (allow === null) {
    return capabilities;
  }
  const manages = allow.includes("manage");
  return Object.fromEntries(
    Object.entries(capabilities)
      .filter(([name]) => manages || !ADMIN_ONLY.has(name))
      .map(([name, value]) => {
        if (name === CUBBY_EXT) {
          return [name, { ...(value as object), appPassword: { allow } }];
        }
        const create = MAY_CREATE_WITH[name];
        return create === undefined || allow.includes(create.needs)
          ? [name, value]
          : [name, { ...(value as object), [create.member]: false }];
      })
  );
};

/**
 * Whether every Object share a caller holds in an Account is read-only: Mailbox shares none of which
 * writes (`MAILBOX_WRITES`, ADR 0057), whose one write, the sharee's own `$seen`, a reader makes
 * too. An Address book or Calendar share keeps the Account writable, as a share may write there.
 */
const readOnlyShares = (kinds: readonly string[]): boolean => {
  const data = dataKinds(kinds);
  return (
    data.length > 0 &&
    data.every((kind) => kind === "Mailbox") &&
    !kinds.includes(MAILBOX_WRITES)
  );
};

/**
 * One Account as the Session lists it, and as `Principal.accounts` repeats it. RFC 9670 §1.5: the
 * caller's Personal Account holds their Principal data (`principals`, and with it
 * Principal/getAvailability's `principals:availability`), and every Personal Account
 * names the Principal that owns it, its own id (`principals:owner`, ADR 0031); a Shared Account has
 * no owner and neither capability. With no Role, the caller reaches it by Object shares alone, and
 * it shows only the shared types; whether a share lets them write is per collection (`myRights`).
 * A reader whose Mailbox share writes (`MAILBOX_WRITES`) may write there too (ADR 0057). A read-only
 * app password (ADR 0056) reads every Account it reaches, as does a restricted one whose Permissions
 * allow no write; a restricted one's capabilities are cut to its Permissions (`withAllow`).
 */
export const sessionAccount = (
  id: string,
  entry: VerifiedCaller["accounts"][string],
  role: Role | null,
  personalAccountId: string | undefined,
  accountCapabilities: Record<string, unknown>,
  kinds: readonly string[] = [],
  scope?: AppPasswordScope
) => ({
  accountCapabilities: {
    ...withAllow(
      role === null
        ? shareCapabilitiesFor(accountCapabilities, kinds)
        : accountCapabilitiesFor(accountCapabilities, role),
      scope?.allow ?? null
    ),
    ...(entry.isPersonal
      ? {
          [PRINCIPALS]: { currentUserPrincipalId: id },
          [PRINCIPALS_AVAILABILITY]: {
            maxAvailabilityDuration: MAX_AVAILABILITY_DURATION,
          },
        }
      : {}),
    ...(entry.isShared || personalAccountId === undefined
      ? {}
      : {
          [PRINCIPALS_OWNER]: {
            accountIdForPrincipal: personalAccountId,
            principalId: id,
          },
        }),
  },
  isPersonal: entry.isPersonal,
  isReadOnly:
    scope?.readOnly === true ||
    (scope?.allow ? allowsNoWrite(scope.allow) : false) ||
    (role === "reader" && !kinds.includes(MAILBOX_WRITES)) ||
    (role === null && readOnlyShares(kinds)),
  name: entry.name,
});

export const sessionDocument = (
  caller: VerifiedCaller,
  settings: Record<string, unknown>,
  origin: string
) => {
  const { accountCapabilities, base, capabilities } = advertisedCapabilities(
    settings,
    origin,
    Date.now()
  );
  const personal = Object.entries(caller.accounts).find(
    ([, entry]) => entry.isPersonal
  )?.[0];
  return {
    accounts: Object.fromEntries(
      Object.entries(caller.accounts).map(([id, entry]) => [
        id,
        sessionAccount(
          id,
          entry,
          caller.roles[id] ?? null,
          personal,
          accountCapabilities,
          caller.shares?.[id]?.kinds,
          caller.scope
        ),
      ])
    ),
    apiUrl: `${base}/jmap/api`,
    capabilities,
    downloadUrl: `${base}/jmap/download/{accountId}/{blobId}/{name}?type={type}`,
    // The placeholders sit in the query string because aerc rewrites them there.
    eventSourceUrl: `${base}/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
    primaryAccounts: Object.fromEntries(
      Object.keys(capabilities).map((name) => [name, personal])
    ),
    state: caller.sessionState,
    uploadUrl: `${base}/jmap/upload/{accountId}`,
    username: caller.primaryAddress,
  };
};

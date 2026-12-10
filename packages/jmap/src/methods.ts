import type { Permission } from "@cubby/model";

// The method registry: every method this slice implements, by name.
import {
  CALENDARS,
  CALENDARS_PARSE,
  calendarMethods,
} from "./calendars/calendar";
import {
  CALENDAR_EVENT_SET_NEEDS,
  calendarEventMethods,
} from "./calendars/calendar-event";
import { calendarEventCopyMethods } from "./calendars/calendar-event-copy";
import { calendarEventParse } from "./calendars/calendar-event-parse";
import { calendarEventQueryMethods } from "./calendars/calendar-event-query";
import {
  notificationMethods,
  participantIdentityMethods,
} from "./calendars/participant-identity";
import { addressBookMethods, CONTACTS } from "./contacts/address-book";
import { contactCardMethods } from "./contacts/contact-card";
import { contactCardCopyMethods } from "./contacts/contact-card-copy";
import { contactCardQueryMethods } from "./contacts/contact-card-query";
import { CORE, coreMethods } from "./core/echo";
import { restrictedRefusal } from "./core/permissions";
import { READ_NEEDS } from "./core/types";
import type { MethodDefinition, MethodNeeds } from "./core/types";
import { BLOB, blobMethods } from "./mail/blob";
import { blobLookup } from "./mail/blob-lookup";
import { SHARE_WITH_NEEDS } from "./mail/collection";
import { changesHandler, MAIL } from "./mail/common";
import { emailGetMethod } from "./mail/email-get";
import {
  EMAIL_COPY_NEEDS,
  EMAIL_IMPORT_NEEDS,
  emailImportMethods,
} from "./mail/email-import";
import { emailParseMethod } from "./mail/email-parse";
import { emailQueryMethods } from "./mail/email-query";
import { EMAIL_SET_NEEDS, emailSetMethod } from "./mail/email-set";
import { identityMethods, SUBMISSION } from "./mail/identity";
import { importMethods } from "./mail/import";
import { mailboxReadMethods } from "./mail/mailbox";
import { MAILBOX_SET_NEEDS, mailboxSetMethod } from "./mail/mailbox-set";
import { MDN, mdnParse, mdnSend } from "./mail/mdn";
import { QUOTA, quotaMethods } from "./mail/quota";
import { CUBBY_EXT, shareMethods } from "./mail/share";
import { MAIL_SHARE, mailChangesReader } from "./mail/sharing";
import { SIEVE, sieveMethods } from "./mail/sieve";
import { searchSnippetMethods } from "./mail/snippet";
import { submissionReadMethods } from "./mail/submission-read";
import { SUBMISSION_SET_NEEDS, submissionSet } from "./mail/submission-set";
import { threadMethods } from "./mail/thread";
import { VACATION, vacationMethods } from "./mail/vacation";
import { PRINCIPALS_AVAILABILITY } from "./principals/availability";
import { GRANTS } from "./principals/grant";
import { PRINCIPALS } from "./principals/principal";
import { shareNotificationMethods } from "./principals/share-notification";

/** A method that writes, with what a restricted app password needs for it (ADR 0065). */
const on = (
  capability: string,
  handler: Extract<MethodDefinition, { kind: "account" }>["handler"],
  needs: MethodNeeds
): MethodDefinition => ({
  capability,
  handler,
  kind: "account",
  needs,
});

/** A method that changes nothing in the Account (`MethodDefinition.readOnly`). */
const read = (
  capability: string,
  handler: Extract<MethodDefinition, { kind: "account" }>["handler"]
): MethodDefinition => ({
  ...on(capability, handler, READ_NEEDS),
  readOnly: true,
});

// What each write needs (ADR 0065).
const MANAGE: MethodNeeds = { all: ["manage"] };
/** Sieve and the vacation response send as the User with no further call. */
const AUTOMATIC_SEND: MethodNeeds = { all: ["manage", "mail:send"] };
const BLOB_WRITE: MethodNeeds = {
  all: [],
  any: ["mail:compose", "contacts:write", "calendars:write"],
};
const CONTACTS_WRITE: MethodNeeds = { all: ["contacts:write"] };
const CALENDARS_WRITE: MethodNeeds = { all: ["calendars:write"] };

/**
 * Whether an app password may upload a blob, which HTTP upload needs as Blob/upload does: always
 * when unrestricted (`allow` absent), else with one of its Permissions (ADR 0065).
 */
export const mayUpload = (allow: readonly Permission[] | undefined): boolean =>
  allow === undefined ||
  restrictedRefusal(allow, "Blob/upload", BLOB_WRITE) === null;

export const METHODS: ReadonlyMap<string, MethodDefinition> = new Map<
  string,
  MethodDefinition
>([
  ...Object.entries(coreMethods),
  ["Mailbox/get", read(MAIL, mailboxReadMethods.get)],
  ["Mailbox/changes", read(MAIL, mailboxReadMethods.changes)],
  ["Mailbox/query", read(MAIL, mailboxReadMethods.query)],
  ["Mailbox/queryChanges", read(MAIL, mailboxReadMethods.queryChanges)],
  ["Mailbox/set", on(MAIL, mailboxSetMethod, MAILBOX_SET_NEEDS)],
  ["Thread/get", read(MAIL, threadMethods.get)],
  ["Thread/changes", read(MAIL, threadMethods.changes)],
  ["Email/get", read(MAIL, emailGetMethod)],
  [
    "Email/changes",
    read(MAIL, changesHandler("Email", {}, mailChangesReader("Email"))),
  ],
  ["Email/query", read(MAIL, emailQueryMethods.query)],
  ["Email/queryChanges", read(MAIL, emailQueryMethods.queryChanges)],
  ["Email/set", on(MAIL, emailSetMethod, EMAIL_SET_NEEDS)],
  ["Email/copy", on(MAIL, emailImportMethods.copy, EMAIL_COPY_NEEDS)],
  ["Email/import", on(MAIL, emailImportMethods.import, EMAIL_IMPORT_NEEDS)],
  ["Email/parse", read(MAIL, emailParseMethod)],
  ["SearchSnippet/get", read(MAIL, searchSnippetMethods.get)],
  ["Identity/get", read(SUBMISSION, identityMethods.get)],
  ["Identity/changes", read(SUBMISSION, identityMethods.changes)],
  ["Identity/set", on(SUBMISSION, identityMethods.set, MANAGE)],
  ["EmailSubmission/get", read(SUBMISSION, submissionReadMethods.get)],
  ["EmailSubmission/changes", read(SUBMISSION, submissionReadMethods.changes)],
  ["EmailSubmission/query", read(SUBMISSION, submissionReadMethods.query)],
  [
    "EmailSubmission/queryChanges",
    read(SUBMISSION, submissionReadMethods.queryChanges),
  ],
  ["EmailSubmission/set", on(SUBMISSION, submissionSet, SUBMISSION_SET_NEEDS)],
  ["MDN/send", on(MDN, mdnSend, { all: ["mail:send"] })],
  ["MDN/parse", read(MDN, mdnParse)],
  ["SieveScript/get", read(SIEVE, sieveMethods.get)],
  ["SieveScript/changes", read(SIEVE, sieveMethods.changes)],
  ["SieveScript/query", read(SIEVE, sieveMethods.query)],
  ["SieveScript/queryChanges", read(SIEVE, sieveMethods.queryChanges)],
  ["SieveScript/set", on(SIEVE, sieveMethods.set, AUTOMATIC_SEND)],
  ["SieveScript/validate", read(SIEVE, sieveMethods.validate)],
  ["VacationResponse/get", read(VACATION, vacationMethods.get)],
  ["VacationResponse/set", on(VACATION, vacationMethods.set, AUTOMATIC_SEND)],
  ["Quota/get", read(QUOTA, quotaMethods.get)],
  ["Quota/changes", read(QUOTA, quotaMethods.changes)],
  ["Quota/query", read(QUOTA, quotaMethods.query)],
  ["Quota/queryChanges", read(QUOTA, quotaMethods.queryChanges)],
  ["Share/get", read(CUBBY_EXT, shareMethods.get)],
  ["Share/changes", read(CUBBY_EXT, shareMethods.changes)],
  ["Share/query", read(CUBBY_EXT, shareMethods.query)],
  ["Share/set", on(CUBBY_EXT, shareMethods.set, MANAGE)],
  ["Share/uploadUrl", on(CUBBY_EXT, shareMethods.uploadUrl, MANAGE)],
  ["Import/get", read(CUBBY_EXT, importMethods.get)],
  ["Import/changes", read(CUBBY_EXT, importMethods.changes)],
  ["Import/set", on(CUBBY_EXT, importMethods.set, MANAGE)],
  ["Blob/upload", on(BLOB, blobMethods.upload, BLOB_WRITE)],
  ["Blob/get", read(BLOB, blobMethods.get)],
  ["Blob/lookup", read(BLOB, blobLookup)],
  ["AddressBook/get", read(CONTACTS, addressBookMethods.get)],
  ["AddressBook/changes", read(CONTACTS, addressBookMethods.changes)],
  [
    "AddressBook/set",
    on(CONTACTS, addressBookMethods.set, {
      ...CONTACTS_WRITE,
      when: { shareWith: SHARE_WITH_NEEDS },
    }),
  ],
  ["ContactCard/get", read(CONTACTS, contactCardMethods.get)],
  ["ContactCard/changes", read(CONTACTS, contactCardMethods.changes)],
  ["ContactCard/query", read(CONTACTS, contactCardQueryMethods.query)],
  [
    "ContactCard/queryChanges",
    read(CONTACTS, contactCardQueryMethods.queryChanges),
  ],
  ["ContactCard/set", on(CONTACTS, contactCardMethods.set, CONTACTS_WRITE)],
  [
    "ContactCard/copy",
    on(CONTACTS, contactCardCopyMethods.copy, CONTACTS_WRITE),
  ],
  ["Calendar/get", read(CALENDARS, calendarMethods.get)],
  ["Calendar/changes", read(CALENDARS, calendarMethods.changes)],
  [
    "Calendar/set",
    on(CALENDARS, calendarMethods.set, {
      ...CALENDARS_WRITE,
      when: { shareWith: SHARE_WITH_NEEDS },
    }),
  ],
  ["CalendarEvent/get", read(CALENDARS, calendarEventMethods.get)],
  ["CalendarEvent/changes", read(CALENDARS, calendarEventMethods.changes)],
  [
    "CalendarEvent/set",
    on(CALENDARS, calendarEventMethods.set, CALENDAR_EVENT_SET_NEEDS),
  ],
  [
    "CalendarEvent/copy",
    on(CALENDARS, calendarEventCopyMethods.copy, CALENDARS_WRITE),
  ],
  ["CalendarEvent/query", read(CALENDARS, calendarEventQueryMethods.query)],
  [
    "CalendarEvent/queryChanges",
    read(CALENDARS, calendarEventQueryMethods.queryChanges),
  ],
  [
    "CalendarEvent/parse",
    { ...read(CALENDARS_PARSE, calendarEventParse), alsoUsing: CALENDARS },
  ],
  ["ParticipantIdentity/get", read(CALENDARS, participantIdentityMethods.get)],
  [
    "ParticipantIdentity/changes",
    read(CALENDARS, participantIdentityMethods.changes),
  ],
  [
    "ParticipantIdentity/set",
    on(CALENDARS, participantIdentityMethods.set, CALENDARS_WRITE),
  ],
  ["CalendarEventNotification/get", read(CALENDARS, notificationMethods.get)],
  [
    "CalendarEventNotification/changes",
    read(CALENDARS, notificationMethods.changes),
  ],
  [
    "CalendarEventNotification/query",
    read(CALENDARS, notificationMethods.query),
  ],
  [
    "CalendarEventNotification/queryChanges",
    read(CALENDARS, notificationMethods.queryChanges),
  ],
  [
    "CalendarEventNotification/set",
    on(CALENDARS, notificationMethods.set, CALENDARS_WRITE),
  ],
  ["ShareNotification/get", read(PRINCIPALS, shareNotificationMethods.get)],
  [
    "ShareNotification/changes",
    read(PRINCIPALS, shareNotificationMethods.changes),
  ],
  ["ShareNotification/query", read(PRINCIPALS, shareNotificationMethods.query)],
  [
    "ShareNotification/queryChanges",
    read(PRINCIPALS, shareNotificationMethods.queryChanges),
  ],
  [
    "ShareNotification/set",
    on(PRINCIPALS, shareNotificationMethods.set, { all: ["mail:organise"] }),
  ],
  ["Blob/copy", on(CORE, blobMethods.copy, BLOB_WRITE)],
]);

/**
 * True for a registered method marked `readOnly`; any other name, an unknown or an extension method
 * among them, counts as a write.
 */
export const isReadOnlyMethod = (name: string): boolean =>
  METHODS.get(name)?.readOnly === true;

/** The capabilities whose methods this package implements. */
export const CAPABILITIES: ReadonlySet<string> = new Set([
  CORE,
  MAIL,
  MAIL_SHARE,
  SUBMISSION,
  MDN,
  SIEVE,
  VACATION,
  QUOTA,
  BLOB,
  CONTACTS,
  CALENDARS,
  CALENDARS_PARSE,
  // Principal's methods are answered at the edge (PRINCIPAL_METHODS, Principal/getAvailability);
  // ShareNotification's by the Personal Account.
  PRINCIPALS,
  PRINCIPALS_AVAILABILITY,
  CUBBY_EXT,
  // Grant's methods are answered at the edge too, from the Directory (ADR 0069).
  GRANTS,
]);

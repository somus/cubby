// The method registry: every method this slice implements, by name.
import {
  CALENDARS,
  CALENDARS_PARSE,
  calendarMethods,
} from "./calendars/calendar";
import { calendarEventMethods } from "./calendars/calendar-event";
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
import type { MethodDefinition } from "./core/types";
import { BLOB, blobMethods } from "./mail/blob";
import { blobLookup } from "./mail/blob-lookup";
import { changesHandler, MAIL } from "./mail/common";
import { emailGetMethod } from "./mail/email-get";
import { emailImportMethods } from "./mail/email-import";
import { emailParseMethod } from "./mail/email-parse";
import { emailQueryMethods } from "./mail/email-query";
import { emailSetMethod } from "./mail/email-set";
import { identityMethods, SUBMISSION } from "./mail/identity";
import { importMethods } from "./mail/import";
import { mailboxReadMethods } from "./mail/mailbox";
import { mailboxSetMethod } from "./mail/mailbox-set";
import { MDN, mdnParse, mdnSend } from "./mail/mdn";
import { QUOTA, quotaMethods } from "./mail/quota";
import { CUBBY_EXT, shareMethods } from "./mail/share";
import { MAIL_SHARE, mailChangesReader } from "./mail/sharing";
import { SIEVE, sieveMethods } from "./mail/sieve";
import { searchSnippetMethods } from "./mail/snippet";
import { submissionReadMethods } from "./mail/submission-read";
import { submissionSet } from "./mail/submission-set";
import { threadMethods } from "./mail/thread";
import { VACATION, vacationMethods } from "./mail/vacation";
import { PRINCIPALS_AVAILABILITY } from "./principals/availability";
import { PRINCIPALS } from "./principals/principal";
import { shareNotificationMethods } from "./principals/share-notification";

const on = (
  capability: string,
  handler: Extract<MethodDefinition, { kind: "account" }>["handler"]
): MethodDefinition => ({
  capability,
  handler,
  kind: "account",
});

/** A method that changes nothing in the Account (`MethodDefinition.readOnly`). */
const read = (
  capability: string,
  handler: Extract<MethodDefinition, { kind: "account" }>["handler"]
): MethodDefinition => ({ ...on(capability, handler), readOnly: true });

export const METHODS: ReadonlyMap<string, MethodDefinition> = new Map<
  string,
  MethodDefinition
>([
  ...Object.entries(coreMethods),
  ["Mailbox/get", read(MAIL, mailboxReadMethods.get)],
  ["Mailbox/changes", read(MAIL, mailboxReadMethods.changes)],
  ["Mailbox/query", read(MAIL, mailboxReadMethods.query)],
  ["Mailbox/queryChanges", read(MAIL, mailboxReadMethods.queryChanges)],
  ["Mailbox/set", on(MAIL, mailboxSetMethod)],
  ["Thread/get", read(MAIL, threadMethods.get)],
  ["Thread/changes", read(MAIL, threadMethods.changes)],
  ["Email/get", read(MAIL, emailGetMethod)],
  [
    "Email/changes",
    read(MAIL, changesHandler("Email", {}, mailChangesReader("Email"))),
  ],
  ["Email/query", read(MAIL, emailQueryMethods.query)],
  ["Email/queryChanges", read(MAIL, emailQueryMethods.queryChanges)],
  ["Email/set", on(MAIL, emailSetMethod)],
  ["Email/copy", on(MAIL, emailImportMethods.copy)],
  ["Email/import", on(MAIL, emailImportMethods.import)],
  ["Email/parse", read(MAIL, emailParseMethod)],
  ["SearchSnippet/get", read(MAIL, searchSnippetMethods.get)],
  ["Identity/get", read(SUBMISSION, identityMethods.get)],
  ["Identity/changes", read(SUBMISSION, identityMethods.changes)],
  ["Identity/set", on(SUBMISSION, identityMethods.set)],
  ["EmailSubmission/get", read(SUBMISSION, submissionReadMethods.get)],
  ["EmailSubmission/changes", read(SUBMISSION, submissionReadMethods.changes)],
  ["EmailSubmission/query", read(SUBMISSION, submissionReadMethods.query)],
  [
    "EmailSubmission/queryChanges",
    read(SUBMISSION, submissionReadMethods.queryChanges),
  ],
  ["EmailSubmission/set", on(SUBMISSION, submissionSet)],
  ["MDN/send", on(MDN, mdnSend)],
  ["MDN/parse", read(MDN, mdnParse)],
  ["SieveScript/get", read(SIEVE, sieveMethods.get)],
  ["SieveScript/changes", read(SIEVE, sieveMethods.changes)],
  ["SieveScript/query", read(SIEVE, sieveMethods.query)],
  ["SieveScript/queryChanges", read(SIEVE, sieveMethods.queryChanges)],
  ["SieveScript/set", on(SIEVE, sieveMethods.set)],
  ["SieveScript/validate", read(SIEVE, sieveMethods.validate)],
  ["VacationResponse/get", read(VACATION, vacationMethods.get)],
  ["VacationResponse/set", on(VACATION, vacationMethods.set)],
  ["Quota/get", read(QUOTA, quotaMethods.get)],
  ["Quota/changes", read(QUOTA, quotaMethods.changes)],
  ["Quota/query", read(QUOTA, quotaMethods.query)],
  ["Quota/queryChanges", read(QUOTA, quotaMethods.queryChanges)],
  ["Share/get", read(CUBBY_EXT, shareMethods.get)],
  ["Share/changes", read(CUBBY_EXT, shareMethods.changes)],
  ["Share/query", read(CUBBY_EXT, shareMethods.query)],
  ["Share/set", on(CUBBY_EXT, shareMethods.set)],
  ["Share/uploadUrl", on(CUBBY_EXT, shareMethods.uploadUrl)],
  ["Import/get", read(CUBBY_EXT, importMethods.get)],
  ["Import/changes", read(CUBBY_EXT, importMethods.changes)],
  ["Import/set", on(CUBBY_EXT, importMethods.set)],
  ["Blob/upload", on(BLOB, blobMethods.upload)],
  ["Blob/get", read(BLOB, blobMethods.get)],
  ["Blob/lookup", read(BLOB, blobLookup)],
  ["AddressBook/get", read(CONTACTS, addressBookMethods.get)],
  ["AddressBook/changes", read(CONTACTS, addressBookMethods.changes)],
  ["AddressBook/set", on(CONTACTS, addressBookMethods.set)],
  ["ContactCard/get", read(CONTACTS, contactCardMethods.get)],
  ["ContactCard/changes", read(CONTACTS, contactCardMethods.changes)],
  ["ContactCard/query", read(CONTACTS, contactCardQueryMethods.query)],
  [
    "ContactCard/queryChanges",
    read(CONTACTS, contactCardQueryMethods.queryChanges),
  ],
  ["ContactCard/set", on(CONTACTS, contactCardMethods.set)],
  ["ContactCard/copy", on(CONTACTS, contactCardCopyMethods.copy)],
  ["Calendar/get", read(CALENDARS, calendarMethods.get)],
  ["Calendar/changes", read(CALENDARS, calendarMethods.changes)],
  ["Calendar/set", on(CALENDARS, calendarMethods.set)],
  ["CalendarEvent/get", read(CALENDARS, calendarEventMethods.get)],
  ["CalendarEvent/changes", read(CALENDARS, calendarEventMethods.changes)],
  ["CalendarEvent/set", on(CALENDARS, calendarEventMethods.set)],
  ["CalendarEvent/copy", on(CALENDARS, calendarEventCopyMethods.copy)],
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
  ["ParticipantIdentity/set", on(CALENDARS, participantIdentityMethods.set)],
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
  ["CalendarEventNotification/set", on(CALENDARS, notificationMethods.set)],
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
  ["ShareNotification/set", on(PRINCIPALS, shareNotificationMethods.set)],
  ["Blob/copy", on(CORE, blobMethods.copy)],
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
]);

# Cubby

A self-hosted mail, contacts and calendar server on Cloudflare that serves JMAP, IMAP, SMTP submission, CardDAV and
CalDAV from one store per Account.

## Language

### People and access

**User**:
A person or agent who logs in. Has credentials and app passwords; owns one personal Account and may hold Grants on others.
_Avoid_: login, member, mailbox owner

**Account**:
A set of Mailboxes and Emails with its own change history; what JMAP calls an account and what one Durable Object stores. Personal (owned by one User) or shared (no owner, reached by Grants).
_Avoid_: mailbox (as a whole inbox), tenant

**App password**:
A revocable credential issued to a User for one client, used by third-party clients instead of the User's main login. It may carry a scope, fixed when it is made, that only takes rights away: read only (it writes nothing, not even its own `$seen`), the only Accounts it reaches, and the only Permissions it holds (`allow`, a restricted app password).
_Avoid_: API key, token

**Permission**:
One kind of thing a restricted app password may do with the rights its User already has: `read`, `mail:organise`, `mail:compose`, `mail:destroy`, `mail:send`, `contacts:write`, `calendars:write` or `manage`. A password names its Permissions in `allow`, `read` among them unless it holds `mail:send` alone, a send-only password that reaches SMTP submission only, over SMTP or `POST /submit`; it never gains a right its Role or Object shares do not give.
_Avoid_: capability (reserve for a JMAP capability URI), scope (the whole of what a password keeps), right (reserve for JMAP `myRights`)

**External identity**:
The email a User's identity provider presents through Cloudflare Access; the only way a human logs in to our client.
_Avoid_: SSO account, login email

**Session token**:
The credential our own client holds after an Access login; expires after 30 idle days.
_Avoid_: cookie, JWT (reserve for the Access assertion)

**Identity**:
An address, with display name, that a User may send from within an Account. Belongs to the Account and is managed by its admins. A Personal Account starts with one, for its owner's Primary Address; a Shared Account gets one for the first Address added while it has none.
_Avoid_: alias (when meaning a sending address), sender

**Personal Account**:
The one Account every User owns, created with the User and deleted with them.
_Avoid_: home account, primary account (reserve for JMAP `primaryAccounts`)

**Shared Account**:
An Account with no owning User, reached only through Grants; a team inbox such as support@.
_Avoid_: group mailbox, team account

**Grant**:
The fact that a User may use an Account, with one Role. A personal Account's owner holds an implicit admin Grant.
_Avoid_: permission, ACL, share

**Role**:
The level a Grant confers: reader (read only), member (read, change, send) or admin (member plus manage Grants, Identities and Sieve scripts, and list Addresses; only an Operator changes Addresses). Members may also edit the vacation response.
_Avoid_: right (reserve for JMAP `myRights`), permission level

**Object share**:
The fact that a User may use one Mailbox, Calendar or Address book of another Account, with that collection type's rights. Comes on top of any Grant; the User's rights there are the union of both.
_Avoid_: share (that is a Share link, an expiring download link), Grant, ACL

**Sharee**:
A User holding an Object share.
_Avoid_: delegate (a Grant holder), recipient

**Share notification**:
The record in a Sharee's Personal Account that their rights on another Account's collection changed (JMAP ShareNotification).
_Avoid_: share alert, invitation

**Event notification**:
The record in an Account that a User other than its owner created, changed or destroyed one of its events (JMAP CalendarEventNotification). Every other User who reads that Calendar sees it, but its author, and only the owner sees one of a private event; each dismisses it for themselves.
_Avoid_: share notification (that is about rights), alert (a reminder of an event)

**Principal**:
A User as JMAP Sharing names them, identified by their Personal Account's id. Shared Accounts are not Principals.
_Avoid_: contact, directory entry, member

**Operator**:
A User who may administer the whole server: Users, Domains, Accounts and Grants. The first User created at setup.
_Avoid_: superuser, root, server admin

**Agent**:
A User that is software rather than a person; identical in the model, marked by its kind for display and audit. Authorization never reads the kind. An Agent logs in with app passwords, never Access service tokens.
_Avoid_: bot account, service account

### Mail

**Email**:
One immutable message, stored once per Account as a Blob plus parsed fields, with a permanent id. May be in several Mailboxes. The same bytes are one Email, except that an IMAP APPEND always makes its own Email on the stored Blob.
_Avoid_: message (in prose about the store), mail item

**Mailbox**:
A named container of Emails with a role (inbox, drafts, sent, trash, junk, archive) or none. Labels are Mailboxes; an Email in three Mailboxes carries three labels. There is no stored All Mail Mailbox.
_Avoid_: folder, label (as a separate concept)

**Membership**:
The fact that an Email is in a Mailbox; carries that Mailbox's UID for the Email and the `\Deleted` state.
_Avoid_: copy, placement

**Expunge**:
Removing a Mailbox's `\Deleted` Memberships, each with its Tombstone; an Email left in no Mailbox is destroyed.
_Avoid_: purge, delete (alone)

**Keyword**:
A flag on an Email shared across all its Mailboxes, such as `$seen`, `$flagged`, `$junk`. Every User of the Account shares it, except `$seen`, which is each User's Own state over the shared value.
_Avoid_: flag (reserve for IMAP wire format), tag

**Own state**:
What one User of an Account has apart from its other Users: their `isSubscribed` of each Mailbox and Address book, their `$seen` of each Email, their per-user values of each Calendar and event (name, color, alerts, keywords and the like), the Event notifications they dismissed, and their Mailbox, Email, Calendar, CalendarEvent, AddressBook and CalendarEventNotification states. Without a value of their own a User has the default: subscribed to a Mailbox, a Calendar or an Address book for a Grant holder on a Shared Account and unsubscribed for anyone else, the shared `$seen`, or a Calendar's name, color and time zone with the defaults for the rest. The Personal Account's owner keeps theirs in the shared rows.
_Avoid_: private flag, user keyword, per-user state (alone)

**Viewer**:
The User whose Own state a read or write takes: the calling User, or none for the Personal Account's owner and for the server's own calls.
_Avoid_: reader (reserve for the Role), subscriber (it covers more than subscriptions)

**Thread**:
The set of Emails in an Account grouped by reply headers, with a subject fallback.

**Object id**:
The IMAP OBJECTID of a Mailbox, Email or Thread: its JMAP id qualified by the Account, and a Mailbox's also by the Epoch. An Email's THREADID is the Thread it was first placed in, which merges never change.
_Avoid_: IMAP id, global id

**Blob**:
Raw bytes an Account can reference by blobId: a full message, a pending Upload, a body part of a message, or a Contact card's inline photo.
_Avoid_: file, object

**Upload**:
A Blob a client has sent but not yet used in an Email; expires after a day if unused.
_Avoid_: temp file, staging blob

**Share link**:
An unauthenticated, expiring download link to one stored file, made by a member or admin of an Account for a file too large to send as an attachment. It is not an Object share: it gives no rights in the Account.
_Avoid_: share (alone), public link, attachment link

**Import**:
A copy of mail into an Account from elsewhere: a pull the server makes from another IMAP server, or messages a client pushes with Email/import. Either takes bytes from a party Cubby does not trust, within the bounds of ADR 0016.
_Avoid_: migration, sync

**Quota**:
The storage an Account may use: every stored byte, in R2 and in the Account's own database, counts, mail, contacts and calendars alike (ADR 0028). Past the soft limit new content is refused; past the hard limit so is inbound mail.
_Avoid_: mailbox size, plan

### Contacts

**Address book**:
A named collection of Contact cards in an Account (JMAP AddressBook); exactly one is the Account's default, which cannot be destroyed.
_Avoid_: contact list, folder

**Contact card**:
One person, organisation or group as a JSContact Card (JMAP ContactCard), in one or more Address books of its Account, kept whole with any properties the server does not know.
_Avoid_: contact (alone), vCard (reserve for the file format)

**Correspondent**:
An address the Account has sent mail to, recorded for the spam score and the send-risk check; not a Contact card.
_Avoid_: contact

### Calendars

**Calendar**:
A named collection of Calendar events in an Account (JMAP Calendar); exactly one is the Account's default, which cannot be destroyed.
_Avoid_: agenda, schedule

**Calendar event**:
One event or recurring series as a JSCalendar Event (JMAP CalendarEvent), in exactly one Calendar of its Account, kept whole with any properties the server does not know.
_Avoid_: appointment, meeting, iCalendar (reserve for the file format)

**Occurrence**:
One instance of a recurring Calendar event, made by its rule or added by an override, and computed when read, never stored; a query that expands recurrences names it by a synthetic id.
_Avoid_: instance row, expansion

**Participant identity**:
An address the Account acts as in an event's participants, derived from one of its Identities as a `mailto:` URI.
_Avoid_: attendee identity, organizer address

**Scheduling message**:
An iTIP message (REQUEST, CANCEL or REPLY) that a change of a Calendar event sends to its participants or its organizer, as Email (iMIP); never filed in Sent. One received is applied to the Account's events only when it passes the authentication gate.
_Avoid_: invitation (only a REQUEST), iMIP (the transport)

**Known sender**:
An address a received invitation may be added from without the User: a Correspondent, a Contact card's address, or a User of this server the Account's owner may see as a Principal.
_Avoid_: trusted sender, contact (alone)

**Free/busy**:
A Principal's busy time in a window, as times and a status per busy period and never the events behind them, read by those the Principal's Grants, Calendar shares or the Operator's default allow (JMAP Principal/getAvailability).
_Avoid_: availability (the JMAP method and capability), calendar view

### Sync

**Change**:
A recorded modification to an Account's objects, numbered by the Account's change counter.
_Avoid_: event, revision

**Tombstone**:
A Change recording that an Email left a Mailbox, keeping its UID so clients can learn of the removal.
_Avoid_: deletion record, expunge log

**Tombstone floor**:
The lowest change id from which every Membership removal still has its Tombstone; Tombstones are pruned on their own retention, apart from Changes.
_Avoid_: oldest change (that bounds Changes)

**Epoch**:
The Account-wide number bumped whenever the store is restored, so state strings from before the restore are recognised as stale.
_Avoid_: generation, UIDVALIDITY (reserve for the IMAP per-Mailbox value)

**Move**:
Copying an Account's store to a new object in another region and pointing the Account at it; the Account's ids, states and Blobs are unchanged.
_Avoid_: migration, transfer

**Restore**:
Rebuilding an Account's store from a nightly backup or from an earlier point in time; it bumps the Epoch.
_Avoid_: rollback, recovery (alone)

**Erasure**:
The removal of a deleted Account's data, every row and every object under its prefix (ADR 0003), once the retention window after its deletion has passed. Until it begins the Account can be undeleted, and a legal hold keeps it from beginning.
_Avoid_: purge, hard delete

**Job**:
A unit of deferred work an Account or the Directory queues for itself and runs from its alarm, retried with backoff until it completes; an alarm does a counted amount of such work (ADR 0050).
_Avoid_: task, cron, queue message (reserve for Cloudflare Queues)

**Object generation**:
The count of times an Account's store was copied to a new object (a move, or a restore from a backup); it names the object serving the Account. Not the Epoch: a move keeps the Epoch and every state string.
_Avoid_: generation alone (it reads as the Epoch), incarnation, version

**Change counter**:
The Account-wide number that only increases, stamped on every Change; the source of JMAP state strings and of IMAP MODSEQ.
_Avoid_: version, revision number

**Push hub**:
The per-User object that holds a User's push connections and subscriptions and receives Changes from every Account the User can reach.
_Avoid_: notifier, event bus, session DO

**Email push**:
A push subscription's request to be sent the new Emails a filter matches, with chosen properties, as EmailPush objects (draft-ietf-jmap-emailpush); the Push hub asks the Account for them after each delivery.
_Avoid_: new-mail notification (the EmailDelivery state change is that), preview push

### Delivery

**Submission**:
A request to send an Email through the outbound path, with its envelope and delivery status.
_Avoid_: send job, outgoing message

**Held Submission**:
A Submission whose client asked to send it later (FUTURERELEASE): it waits, pending and cancelable, until its send time, and takes its send budgets and Directory reservation only when it is released.
_Avoid_: scheduled job, delayed draft, queued send

**MDN**:
A message disposition notification (RFC 8098): a read receipt the server sends only when a client asks for one with MDN/send, at most one per Email. It stores no Email and no Submission.
_Avoid_: read receipt (alone), return receipt

**DSN**:
A delivery status notification (RFC 3464): how an SMTP Submission's outcomes after the 250 reach its client, filed by the server into the sending Account's Inbox as NOTIFY asks, at most once per recipient and action, never for a null reverse path.
_Avoid_: bounce (alone; a DSN also reports delays and deliveries), NDR

**Suspension**:
A stop on an Account's outbound mail, set when its bounces, complaints or outbound risk pass a threshold; there is no manual suspend. It cancels what is waiting to send and stays until the Operator lifts it; inbound mail and reading go on.
_Avoid_: ban, block, disabled (a disabled Account is a different state)

**Directory**:
The record of Users, Accounts, Domains, Addresses, Grants and credentials that routes inbound mail and logins to the right Account. Exactly one Directory is live at a time.
_Avoid_: registry, control plane, user database

**Directory switch**:
Moving the live Directory to a new copy of itself, taken while it is frozen (reads answer, writes wait), so no write is lost.
_Avoid_: failover, migration

**Domain**:
A DNS domain the server receives and sends mail for, with an optional catch-all Account.
_Avoid_: zone, tenant

**Address**:
A normalized email address (lowercase, no `+tag`) on a Domain the server handles, mapped to exactly one Account.
_Avoid_: alias (when meaning a receiving address), recipient

**Primary Address**:
The Address a personal Account was created with; the User's login name for Basic authentication and the default external identity.
_Avoid_: main email, username

**Catch-all**:
The Account on a Domain that receives mail for any local part with no Address.
_Avoid_: wildcard, default mailbox

# Received scheduling messages apply behind an authentication gate

Status: Accepted (decided 2026-10-23)

A scheduling message (iTIP over iMIP, RFC 5546 and RFC 6047) arrives as Email. Applying it changes a Calendar event
without the User's say:

- a forged REPLY would mark someone accepted;
- a forged CANCEL would cancel a meeting;
- a forged REQUEST would put events in the Calendar.

RFC 6047 §3 leaves the trust check to the receiver. The owner approved processing them on 2026-10-23; this ADR records
the policy. It completes the scheduling part of [ADR 0027](0027-calendars-store-jscalendar-and-expand-on-read.md) and
uses the CalendarEventNotifications of [ADR 0031](0031-objects-are-shared-per-collection-on-top-of-account-grants.md).

## Decision

- **Extraction at the edge, decision in a job.**
  - The inbound Worker adds the first text/calendar part with a `method` parameter, at most 256 KiB decoded, to the
    delivery record.
  - A delivery queues one `itip` job in its transaction when all of these hold:
    - it is stored, scores clean and is not filed in Junk or Trash (the vacation reply's rule);
    - its header has one From field of one address;
    - the job's payload would not pass 1 MiB of JSON.
  - The R2 write stays the point of acceptance (ADR 0005). A scheduling object that cannot be read is left out of the
    record with a warning, a refusal leaves an ordinary Email, and Bulwark's invitation banner is the manual path.
  - A job that keeps throwing is dropped after five failed runs.
- **The gate**:
  - The header From is one address, and its domain passes one of two tests:
    - It passes DMARC, the verdict's `header.from` being that domain. Both are compared in ASCII, so an SMTPUTF8 From
      matches its A-label.
    - When that domain publishes no DMARC policy, it has a passing DKIM signature whose `d=` is the From domain or its
      organizational domain. The Public Suffix List's private suffixes are counted, so a hosting platform's signature
      aligns with none of its tenants.
  - SPF never counts: a forwarder passes it for any From.
  - The actor equals From (the ORGANIZER of a REQUEST or CANCEL, the one ATTENDEE of a REPLY), and a `SENT-BY` never
    qualifies (RFC 6047 §3 asks for the User's decision).
  - The other side is the envelope recipient's Address or an Identity of the Account.
  - Only REQUEST, CANCEL and REPLY are processed; PUBLISH, ADD, REFRESH, COUNTER and DECLINECOUNTER stay with the
    client.
- **Caps per sender address and per Account**: 50 processed messages a UTC day from one address, 500 that changed
  something for the Account in all. So one noisy colleague cannot block a whole company, and refusals from many
  addresses cannot use up the Account's day. The caps are checked before any Directory call. Migration v29 adds
  `itip_inbound`, today's counts.
- **Policy**, ordered by SEQUENCE then DTSTAMP (RFC 5546 §2.1.5), in one transaction:
  - REPLY: only on an event the Account organizes, only for a participant it already has, and only for the event's
    (or the occurrence's) current SEQUENCE. That participant gets the status, `scheduleSequence` and
    `scheduleUpdated`; the event's SEQUENCE does not move.
  - CANCEL: only from the stored organizer, and no older than the stored SEQUENCE. For one occurrence, that is the
    occurrence's own SEQUENCE (Google and Outlook keep one an instance). The series or the one occurrence becomes
    `cancelled` and stays for the User to delete. A CANCEL for an unknown uid is dropped, not held.
  - An occurrence's CANCEL whose DTSTAMP is older than the occurrence's, or else the event's, `updated` is a replay and
    is refused, so an occurrence the organizer restored stays restored.
  - A REPLY or CANCEL with a RECURRENCE-ID applies only to an occurrence the series makes: anything else would add one,
    which the organizer's next change would send out.
  - REQUEST for an event held: only from the stored organizer.
    - A new organizer is refused (RFC 5546 §6.1.3) and noted in a notification once a day for each uid and sender.
      The note is made only for a known sender, who is named by their address.
    - Shared properties are replaced, per-user ones and `privacy` are kept, and the Account's own replies are kept
      unless SEQUENCE rose.
  - REQUEST for a new uid: added only from a known sender, and only while the Account's `itipAutoAdd` is on.
    - A known sender is a Correspondent, a card's address or a User the Account's owner may see under
      `principals.visibility`. The review: under `none` or across Domains, no User is trusted by being on the server.
    - `itipAutoAdd` is on unless an Account admin sets it false.
    - The event goes into the default Calendar, alerts stripped, `useDefaultAlerts` true.
- **Every applied change is a CalendarEventNotification**, carrying the message's COMMENT and the sender as
  `changedBy`. A message that changes nothing, a duplicate delivery's included, writes nothing and notifies no one.
- **Nothing is ever answered.** Processing sends no message, so there is no backscatter and no loop with the outbound
  side.
- **Received events have their own limits**: 500 participants, against the 100 an event the Account
  organizes keeps; past 500 participants, 2,000 overrides or 256 KiB the message is not processed. A client's create
  of a received event, Bulwark's import, takes the same 500.

## Choices made in the code

- The auto-add switch is a per-Account setting (`itipAutoAdd`) an Account admin patches, on by default.
- A REQUEST naming only some occurrences of a series the Account holds whole is left to the client: an occurrence's
  override would have to be rebuilt against the stored series.
- A REQUEST at the stored SEQUENCE is stale when its DTSTAMP is older than the stored `updated`. That value holds what
  the last message applied carried (LAST-MODIFIED, else DTSTAMP). A REPLY compares with the participant's
  `scheduleSequence` and `scheduleUpdated`.
- Bulwark Lite 1.17.1 needs no special case for an event the server added first. Before Accept, when the event is
  outside the loaded window, its banner looks the uid up with `CalendarEvent/query` (`filter.uid`). It answers an event
  it finds with an RSVP update rather than a create (read 2026-10-24 in its bundle, `34fntode0ew-y.js`). A create with
  a taken uid stays `alreadyExists`.

## Why not the alternatives

- DMARC pass alone: refuses every small domain that publishes no DMARC record. Any DKIM or SPF pass: a forwarder or
  an unrelated signer passes it for any From.
- Caps per sender domain: one busy colleague would stop processing for everyone at that company.
- Auto-adding from any authenticated sender: any domain with DMARC could fill a Calendar; the banner covers the rest.
- Processing in the delivery's transaction: a parser fault would refuse mail, and the delivery hot path would carry
  iCalendar parsing.

## Consequences

- Invitations through mailing lists that rewrite From, or from Google Workspace on a domain without its own DKIM
  (signed as `gappssmtp.com`), fail the gate and take the manual path.
- The gate rests on Cloudflare's DMARC verdict in the trusted Authentication-Results; a regression there would let a
  forged REPLY or CANCEL apply.
- A deliver flow with an invitation does one statement more, the job's row; ordinary mail walks its part list and
  decodes nothing more.
- The trusted Authentication-Results is the topmost one stamped `mx.cloudflare.net`. A sender who writes one above
  where Cloudflare puts its own would be read instead (true of the spam score before this ADR; not changed here).
- A known sender who learns a uid before the real organizer's invitation arrives can add it first, so the real
  REQUEST is refused as an organizer change. Accepted: the sender is known, and the note tells the User.

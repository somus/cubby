# CalDAV with macOS and iOS Calendar

Run against a test deployment ([docs/ops/test-deployment.md](../ops/test-deployment.md)) before each release that
touches CalDAV (`docs/caldav-conformance.md`). Note the macOS and iOS versions, the Cubby release and the date in the
release's entry in [CHANGELOG.md](../../CHANGELOG.md), with any item that failed.

## Before you start

- A test User with a Personal Account on a `ready` Domain whose discovery records include the
  `/.well-known/caldav*` route (rerun `cubby domain add <domain> --apply` once after the deploy that added it).
- An unscoped app password, and a read-only one (ADR 0056).
- In Bulwark: a second Calendar beside the default one, a weekly recurring event with one moved and one cancelled
  occurrence, and an event with an alert 15 minutes before.

## Adding the account

- [ ] macOS, by profile: `cubby address mobileconfig <address> --out <file> --password-stdin`, open the file and
      install it in System Settings. Calendar shows the account with both Calendars, their names and colors, without
      asking for anything else.
- [ ] iOS, by profile: AirDrop or mail the same kind of file (without `--password-stdin`, so the device asks for the
      app password), install it in Settings. Calendar shows both Calendars.
- [ ] macOS, by hand: Calendar, Settings, Accounts, add an Other CalDAV Account, type Automatic, with the address, the
      app password and the Domain as server address. Discovery completes (`/.well-known/caldav`, then PROPFIND with
      OPTIONS behind the 401 challenge) and the account appears. Repeat with type Manual and the canonical host.
- [ ] iOS, by hand: Settings, Apps, Calendar, Calendar Accounts, Add Account, choose from a list, Add Other Account,
      CalDAV Account, with the canonical host (`mail.<domain>`) as server. The account verifies, offers Calendars and
      Reminders, and its Calendars appear. The Domain as server does not work on iOS: it follows the
      `/.well-known/caldav` redirect, then sends the principal's requests to the host typed, which serves no `/dav/`
      (iOS 27.2, 2026-12-03).
- [ ] The events made in Bulwark show on both: the series on every week but the cancelled one, the moved occurrence at
      its new time, and the alert set to 15 minutes before.
- [ ] Calendar offers no Reminders list in the account (VEVENT only). The account still verifies and syncs with the
      scheduling Inbox and Outbox it now finds (ADR 0063), and Calendar shows no error for the empty Inbox.

## Each side's edits reach the other

- [ ] macOS: make an event with a location, notes, a URL and two alerts. Within a minute it shows in Bulwark and on
      iOS, with all four.
- [ ] iOS: move that event an hour later and change its title. macOS and Bulwark show the change; the notes and
      alerts are unchanged.
- [ ] Bulwark: add something Calendar does not show (a second location, or a virtual location), then edit the event's
      title on macOS. Bulwark still shows it afterwards.
- [ ] macOS: make a daily recurring event for a week. Drag one occurrence to another time and choose This Event Only;
      delete another, This Event Only. Bulwark and iOS show the moved and the missing occurrence.
- [ ] iOS: edit the series' title, All Future Events from its first occurrence. The moved occurrence keeps its time.
- [ ] An all-day event made on iOS shows on its day in Bulwark and on macOS, in another time zone too (change the
      Mac's time zone and back).
- [ ] An alert: set one on macOS for two minutes ahead. The Mac fires it; Bulwark shows the alert on the event.
- [ ] Move an event from one Calendar to the other on macOS: it leaves the first and shows in the second, on iOS and
      in Bulwark, once.
- [ ] Delete an event on macOS: it leaves iOS and Bulwark. Delete another in Bulwark: it leaves macOS and iOS.
- [ ] Organize on iOS: a new event with an external attendee (a Gmail address). Within a minute the attendee's
      mailbox receives one invitation from the address, with Accept in Gmail; the organizer's own address receives
      none, and Calendar sends none by mail itself (ADR 0063).
- [ ] Add an alert to that event on macOS, then change its travel time: the attendee receives nothing more.
- [ ] Move it an hour later on macOS: the attendee receives one update, and Gmail shows the new time.
- [ ] Accept it in Gmail: within a minute iOS and macOS show the attendee as accepted, and Bulwark too.
- [ ] Add a second external attendee, then remove the first on iOS: the second receives an invitation, the first a
      cancellation, and nothing else goes out.
- [ ] Delete one occurrence of a weekly event with an attendee (Delete This Event Only): the attendee receives a
      cancellation of that date alone. Delete the event: the attendee receives a cancellation, and Gmail removes it.
- [ ] An invitation sent by mail from another account to the address: it shows in Calendar on both devices, with
      Accept, Maybe and Decline.
- [ ] Accept it on iOS. The organizer's mailbox receives a REPLY from the address within a minute, and its calendar
      shows the attendee as accepted; macOS and Bulwark show it accepted. Calendar shows no error, and the event's
      attendee shows no failed delivery.
- [ ] Change the answer to Decline on macOS: the organizer receives a second REPLY, declined.
- [ ] Accept another invitation, then delete it on macOS: the organizer receives a REPLY, declined.
- [ ] The organizer moves the event an hour later and sends the update: both devices show the new time and keep the
      answer.
- [ ] macOS: in a new event, add a User of the same Domain as invitee and open Availability. Their busy time shows,
      without titles; a Gmail invitee is answered `3.7` and Calendar shows it as Available. The organizer's row
      shows no Conflict with the event being edited (`X-CALENDARSERVER-MASK-UID`). Set `availability.default` to none
      in the admin and reopen: the User is answered `3.8` and shows no busy time. iOS offers no Availability for a CalDAV account.
- [ ] Rename a Calendar and change its color on macOS (Get Info). Bulwark shows the new name and color.

## Refusals

- [ ] macOS: File, New Calendar, in the account. Note what Calendar shows (Cloudflare answers MKCALENDAR with 501,
      ADR 0061) and whether a calendar appears locally, offers to retry, or is dropped; nothing appears in Bulwark,
      and the account keeps syncing afterwards.
- [ ] iOS: Calendars, Add Calendar. With the Cubby account the only writable one, iOS offers no Add Calendar, since
      the calendar home grants no `bind` (iOS 27.2, 2026-12-03).
- [ ] macOS and iOS: a Calendar's Get Info or Edit Calendar offers no Delete Calendar, since the calendar home grants
      no `unbind`. A Calendar is deleted in Bulwark; it and its events then leave both devices.
- [ ] With the read-only app password on a second device: the Calendars and events show; making or editing an event
      fails with an error, and nothing changes in Bulwark.
- [ ] Revoke the app password (`cubby app-password delete <id>`, the id from `cubby app-password list --user-id <id>`):
      within a minute or two both devices ask for the password.

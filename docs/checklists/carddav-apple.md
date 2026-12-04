# CardDAV with macOS Contacts and iOS

Run against a test deployment ([docs/ops/test-deployment.md](../ops/test-deployment.md)) before each release that
touches CardDAV (`docs/carddav-conformance.md`). Note the macOS and iOS versions, the Cubby release and the date in
the release's entry in [CHANGELOG.md](../../CHANGELOG.md), with any item that failed.

## Before you start

- A test User with a Personal Account on a `ready` Domain whose discovery records include the
  `/.well-known/carddav*` route (rerun `cubby domain add <domain> --apply` once after the deploy that added it).
- An unscoped app password, and a read-only one (ADR 0056).
- Two or three contacts made in Bulwark first, one with a photo.

## Adding the account

- [ ] macOS, by profile: `cubby address mobileconfig <address> --out <file> --password-stdin`, open the file and
      install it in System Settings. Contacts shows the account and its cards without asking for anything else.
- [ ] iOS, by profile: AirDrop or mail the same kind of file (without `--password-stdin`, so the device asks for the
      app password), install it in Settings. Contacts shows the account's cards.
- [ ] macOS, by hand: Contacts, Settings, Accounts, add a CardDAV account, type Automatic, with the address and the app
      password and server address the Domain only. Discovery completes (the well-known redirect, then PROPFIND with
      OPTIONS behind the 401 challenge, ADR 0061) and the account appears. Repeat with type Manual and the canonical
      host.
- [ ] iOS, by hand: Settings, Apps, Contacts, Contacts Accounts, Add Account, choose from a list, Add Other Account,
      CardDAV Account, with the canonical host (`mail.<domain>`) as server. The account verifies and its cards appear.
      The Domain as server does not work on iOS: it follows the `/.well-known/carddav` redirect, then sends the
      principal's requests to the host typed, which serves no `/dav/` (iOS 27.2, 2026-12-03).
- [ ] The cards made in Bulwark show on both, with their photos, and only the default book's cards on macOS.

## Each side's edits reach the other

- [ ] macOS: make a card with two phone numbers with labels, an email, an address and a birthday without a year.
      Within a minute it shows in Bulwark and on iOS, with the labels, the country and the birthday's month and day.
- [ ] iOS: edit that card's phone number. macOS and Bulwark show the change; nothing else on the card is lost.
- [ ] Bulwark: add a field Contacts does not show (a pronoun or a second organization unit), then edit the card's
      name on macOS. The field is still there in Bulwark afterwards.
- [ ] Delete a card on macOS: it leaves iOS and Bulwark. Delete another in Bulwark: it leaves macOS and iOS.
- [ ] A group: make one on macOS with two members. Bulwark shows a group card with both members; add a third in
      Bulwark and macOS shows it.
- [ ] A photo: set one on iOS. It shows on macOS and in Bulwark; replace it in Bulwark and both devices show the new
      one.
- [ ] The me card: on macOS, Card, Make This My Card. Quit and reopen Contacts: it is still the me card. Choose
      another: the first is no longer marked.
- [ ] Rename the book on macOS (if offered) and check Bulwark shows the new name.

## Refusals

- [ ] With the read-only app password on a second device: the cards show; an edit fails with an error, and nothing
      changes in Bulwark.
- [ ] Add an address book on macOS or iOS if either offers it: it fails, and nothing appears in Bulwark.
- [ ] Revoke the app password (`cubby app-password delete <id>`, the id from `cubby app-password list --user-id <id>`):
      within a minute or two both devices ask for the password.

## Open with macOS Contacts (test deployment, macOS 27.2, 2026-12-02)

- The account is not offered as the Default Account (only iCloud, Google and On My Mac are), though new cards made
  with the account selected are written. Granting the owner write on the address book home did not change it.
- A list (group) made in the account has no Rename or Delete List in its menu; its card is created and its members
  change. Not yet compared against another CardDAV server to tell a macOS limit from a missing property.

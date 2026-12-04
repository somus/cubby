# Thunderbird release checklist

Run against a test deployment ([docs/ops/test-deployment.md](../ops/test-deployment.md)) before each release.
Thunderbird reaches Cubby over JMAP and the RFC 8887 WebSocket. Note the Thunderbird version, the Cubby release and
the date in the release's entry in [CHANGELOG.md](../../CHANGELOG.md), with any item that failed.

## Before you start

- A test User with a Personal Account on a `ready` Domain, and a Shared Account the User holds a Grant
  on.
- An app password for the User (`cubby app-password create <client> --user-id <id>`), or a session token from an Access login.
- Browser developer tools open on the network tab, or a proxy, to read the WebSocket upgrade request.

## Connect

- [ ] Thunderbird signs in, given the Address (discovery through `/.well-known/jmap` on the Domain) or
      the canonical host. Record which one it needed.
- [ ] Every URL in the Session points at the canonical host.
- [ ] The Personal Account and the Shared Account both appear.

## WebSocket

- [ ] Record the `Origin` header the WebSocket upgrade to `/jmap/ws` sends: none, the canonical host's
      origin, or another origin (write it down).
- [ ] Record whether Thunderbird first calls `POST /jmap/ws-ticket` and opens
      `wss://<host>/jmap/ws?ticket=...`, or sends `Authorization` on the upgrade itself.
- [ ] The upgrade succeeds with subprotocol `jmap`. A ticketless upgrade from another origin is refused
      with 403 (ADR 0014); if Thunderbird sends one, the connection fails and
      that is a release blocker to raise, not to work around on the server.
- [ ] A message delivered to the test Address shows up without a manual refresh (push over the socket).

## Mail

- [ ] The Inbox lists messages; opening one shows its body and attachments.
- [ ] Flag, mark read and unread, and move to another Mailbox; the change shows in a second client.
- [ ] Create, rename and delete a Mailbox.
- [ ] Send a message from an Identity on the `ready` Domain; it arrives, and a copy is in Sent.
- [ ] Save a draft, edit it and send it.
- [ ] Search finds a message by a word in its body.
- [ ] Mail in the Shared Account can be read, and written as the Grant's Role allows.

## Contacts

- [ ] Record whether Thunderbird uses JMAP Contacts at all: whether its address book lists the Account's
      AddressBooks (and the Shared Account's), and whether the network log shows `urn:ietf:params:jmap:contacts`
      in `using` or any `AddressBook/` or `ContactCard/` call. If it does, a card created in Thunderbird shows in
      Bulwark, and one created in Bulwark shows in Thunderbird.

## Record

- [ ] Thunderbird version, operating system, the `Origin` value and the ticket answer above.

Run 2026-12-04 in a Boat sandbox (Ubuntu 24.04.4 LTS) at commit 8a042a46, driven by `.boat/checklists/thunderbird`:
0 pass, 0 fail, 15 not run. No Thunderbird channel ships JMAP mail, so every step is not run, the `Origin` value and
the ticket answer among them.

- Builds checked: release 161.0 (comm-central f53f287971ba), beta 162.0b4 (7bd0ab1fdd7a) and daily 164.0a1
  (366ebfe52c99), each Mozilla's Linux build: none has "jmap" in `libxul.so` or in the file names of `omni.ja`.
- Sources, read 2026-12-04: [bug 1322991](https://bugzilla.mozilla.org/show_bug.cgi?id=1322991) ("Add support for new
  JMAP protocol") is NEW and unassigned, with no patch; the
  [desktop roadmap](https://roadmaps.thunderbird.net/en-US/desktop) (updated 2026-10-22) lists JMAP as planned, "a
  priority in 2027"; the release notes of [161.0](https://www.thunderbird.net/en-US/thunderbird/161.0/releasenotes/)
  and [162.0 beta](https://www.thunderbird.net/en-US/thunderbird/162.0beta/releasenotes/) do not mention it; and
  comm-central (the [releases-comm-central](https://github.com/mozilla/releases-comm-central) mirror at 4ad60c4b28ce)
  mentions JMAP only in a design note, a test and a test message, with no account type or pref.
- not run: Connect: Thunderbird signs in, given the Address or the canonical host.
- not run: Connect: Every URL in the Session points at the canonical host.
- not run: Connect: The Personal Account and the Shared Account both appear.
- not run: WebSocket: Record the Origin header the WebSocket upgrade sends.
- not run: WebSocket: Record whether Thunderbird calls POST /jmap/ws-ticket or sends Authorization on the upgrade.
- not run: WebSocket: The upgrade succeeds with subprotocol jmap.
- not run: WebSocket: A delivered message shows up without a manual refresh.
- not run: Mail: The Inbox lists messages; opening one shows its body and attachments.
- not run: Mail: Flag, mark read and unread, and move; the change shows in a second client.
- not run: Mail: Create, rename and delete a Mailbox.
- not run: Mail: Send a message from an Identity; it arrives, and a copy is in Sent.
- not run: Mail: Save a draft, edit it and send it.
- not run: Mail: Search finds a message by a word in its body.
- not run: Mail: Mail in the Shared Account can be read, and written as the Grant's Role allows.
- not run: Contacts: Record whether Thunderbird uses JMAP Contacts.

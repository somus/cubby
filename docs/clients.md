# Connecting clients

How a User connects the mail, calendar and contacts clients they already have. Cubby ships no client of its own.

Placeholders: `example.com` is a Domain the deployment serves, `you@example.com` an Address on it,
`mail.example.com` the deployment's canonical host (the Worker's Custom Domain, the `canonicalHost` setting), and
`imap.example.com` its mail host (the `mail.host` setting), where IMAP and SMTP submission are served. The mail host
is a separate name: its record points at the relay and is not proxied, so it cannot be the canonical host
([ops/go-live.md](ops/go-live.md)).

## What you need first

- **An Address.** Sign in with one of your Personal Account's Addresses, the full address, on every protocol.
- **An app password**, one per client, so each can be revoked alone. The Operator creates it; a User has no command
  of their own (`/account/app-passwords` needs a session token from an Access login, and Cubby ships no client that
  uses it):

  ```sh
  cubby user list                                        # the User's id
  cubby app-password create <label> --user-id <user id>  # printed once
  cubby app-password delete <app password id>            # revoke
  ```

  `--read-only` makes a password write nothing, `--account <id>` limits it to those Accounts, and `--allow <names>`
  restricts it to named Permissions, such as `read,mail:organise` to file mail without sending, or `mail:send` alone
  for SMTP submission (over SMTP or `POST /submit`) and nothing else; IMAP and DAV need
  the Personal Account in the Account list ([building.md](building.md), "Credentials";
  [ADR 0056](adr/0056-app-passwords-carry-a-fixed-scope.md),
  [ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md)). A restricted password suits an agent
  or a single-purpose client: a full mail client editing drafts over IMAP needs `mail:destroy` too. A revoked password may still be accepted for up to
  60 s.

## Settings

| Protocol | Host | Port | Security | Username | Password |
| --- | --- | --- | --- | --- | --- |
| IMAP (IMAP4rev1, IMAP4rev2) | `imap.example.com` | 993 | Implicit TLS (SSL/TLS) | `you@example.com` | App password, sent as a normal (cleartext over TLS) password |
| SMTP submission | `imap.example.com` | 465 | Implicit TLS (SSL/TLS) | `you@example.com` | App password, AUTH PLAIN or LOGIN |
| JMAP | `https://mail.example.com/.well-known/jmap`, or `https://example.com/.well-known/jmap` | 443 | HTTPS | `you@example.com` (Basic) | App password, as Basic or as `Bearer <app password>` |
| CalDAV | `https://mail.example.com/dav/` | 443 | HTTPS | `you@example.com` | App password (Basic or Bearer) |
| CardDAV | `https://mail.example.com/dav/` | 443 | HTTPS | `you@example.com` | App password (Basic or Bearer) |

There is no STARTTLS and no port 587 or 143: a client set to 587 with STARTTLS fails to connect. A device that can
only use STARTTLS on 587 needs a relay of its own in front ([ops/imap.md](ops/imap.md), "Port 587"). CRAM-MD5 and
SCRAM are not offered.

SMTP submission files no Sent copy in your own Account: the client saves its own over IMAP, and one set not to has no
Sent copy. A message sent as a Shared Account's address is also filed in that Account's Sent, read, for the whole
team; keep the client's own copy in your Sent, not the shared one, or it is there twice.

CalDAV and CardDAV serve only your Personal Account's own Calendars and Address books. Shared Calendars and books,
tasks (VTODO) and making a new Calendar or Address book from a DAV client are not available: use a JMAP client such
as Bulwark for those ([caldav-conformance.md](caldav-conformance.md), [carddav-conformance.md](carddav-conformance.md)).

## What each client needs from the deployment

- **IMAP and SMTP clients** need the Operator to have put public IMAP and SMTP in front of the Worker: the TLS relay
  ([ops/go-live.md](ops/go-live.md)) or Cloudflare Spectrum ([ops/spectrum.md](ops/spectrum.md)), with
  `imap.enabled`, `smtp.enabled` and `mail.host` set. Until then nothing listens on 993 or 465.
- **JMAP, CalDAV and CardDAV clients** need only HTTPS to the Worker, which every deployment has.

## Discovery

What a client can find from the address alone:

| Mechanism | Serves | Read by | Present when |
| --- | --- | --- | --- |
| `https://example.com/.well-known/autoconfig/mail/config-v1.1.xml` | IMAP 993 and SMTP 465, SSL, at the mail host | Thunderbird, Thunderbird for Android (K-9), FairEmail | `mail.host` is set and the service's switch is on; 404 otherwise |
| `_imaps._tcp.example.com`, `_submissions._tcp.example.com` SRV | IMAP 993, SMTP 465 at the mail host | Clients that read RFC 6186 and RFC 8314 records | `mail.host` is set, the switch is on, and `cubby domain add example.com --apply` has run since |
| `https://example.com/.well-known/jmap` | The JMAP Session | JMAP clients given an address | Every ready Domain |
| `https://example.com/.well-known/caldav`, `/.well-known/carddav` | A 301 to `https://mail.example.com/dav/` | DAV clients given the Domain as server | Every ready Domain whose routes were applied |
| Apple configuration profile | IMAP, SMTP, CalDAV and CardDAV in one file | macOS and iOS | The Operator writes it (below) |

There are no SRV records for JMAP, CalDAV or CardDAV: Cloudflare rewrites an SRV target that is proxied, so a client
that reads only SRV records and never tries the well-known URL finds nothing
([ADR 0062](adr/0062-https-services-get-no-srv-records.md)). Outlook's Autodiscover is not served
([ADR 0045](adr/0045-mail-client-discovery-follows-the-switches.md)).

**The Apple profile.** Apple Mail on a Mac, iPhone or iPad reads neither autoconfig nor the SRV records (measured
2026-11-28, macOS 27.2, Mail 16.0), so the profile is its only setup without typing hosts. The Operator writes one
per Address:

```sh
cubby address mobileconfig you@example.com --out you.mobileconfig
```

It holds one IMAP account (993 and 465 at the mail host) and one CalDAV and one CardDAV account (443 at the canonical
host). It is refused until `mail.host` is set and both `imap.enabled` and `smtp.enabled` are on. The file is
unsigned: AirDrop or mail it to the device, or on a Mac add it in System Settings > General > Device Management. The
device shows it as "Not Signed" and asks for the app password while installing it. `--password-stdin` embeds the
password in the file in clear instead; treat such a file as the password.

## Clients

Each client below has a checklist in [checklists/](checklists/) that is run by hand against a test deployment before a
release; a result is recorded only where this page says so.

### Over IMAP and SMTP (needs the relay or Spectrum)

- **Apple Mail, macOS.** Automatic setup always fails for a Cubby Domain, since Mail asks only Apple's own lookup.
  Install the profile, or enter `imap.example.com` for both servers with TLS/SSL on and password authentication.
  Checklists: [IMAP](checklists/imap-apple-mail.md), [SMTP](checklists/smtp-apple-mail.md).
- **iOS and iPadOS Mail.** As on macOS: the profile, or Add Account > Other with the mail host for both servers. iOS
  gets no background push from Cubby and fetches new mail at its own interval
  ([imap-conformance.md](imap-conformance.md), D2). Checklist: [iOS Mail](checklists/imap-ios-mail.md).
- **Thunderbird (desktop).** Reads autoconfig, so the address and app password are enough once `mail.host` is set;
  by hand, SSL/TLS and "Normal password" on both. Checklists: [IMAP](checklists/imap-thunderbird.md),
  [SMTP](checklists/smtp-thunderbird.md).
- **Thunderbird for Android and K-9 Mail** (the same code). Reads autoconfig, so the address and app password are
  enough once `mail.host` is set. Checklist: [Android](checklists/imap-android.md).
- **FairEmail.** Quick setup ("Other provider") with the address and app password, through autoconfig or the SRV
  records. Store a sent copy, since the server files none. Checklist: [Android](checklists/imap-android.md).
- **mutt and neomutt.** `folder = "imaps://imap.example.com:993/"` and
  `smtp_url = "smtps://you@example.com@imap.example.com:465/"`. Set
  `mail_check_recent = no`: Cubby never sets `\Recent`, and with the default neomutt does not report new mail
  ([imap-conformance.md](imap-conformance.md), F1). Body search matches whole words only (S1). Checklists:
  [IMAP](checklists/imap-mutt.md), [SMTP](checklists/smtp-msmtp-mutt.md).
- **aerc over IMAP.** `source = imaps://you%40example.com@imap.example.com:993`. A `:copy` shares flags with the
  original (W1). Checklist: [aerc](checklists/imap-aerc.md).
- **msmtp.** `port 465`, `tls on`, `tls_starttls off`; with STARTTLS on, the connection fails. Checklist:
  [msmtp and mutt](checklists/smtp-msmtp-mutt.md).
- **Scanners and printers.** Only SSL/TLS on 465 works directly; a device limited to STARTTLS, TLS 1.0 or CRAM-MD5
  needs a relay of its own. Checklist: [scanner](checklists/smtp-scanner.md).

### A Shared Account as a client account of its own

A Shared Account appears in every IMAP client under `Shared Folders/<label>/`, its label the Account's oldest Address,
but its Sent, Drafts and Trash are not marked there, so the client keeps those in your own Account. To use the team's
own folders, add the Shared Account to the client as an account of its own, logging in acting as it. The session then
holds that Account alone, as if it were your Personal Account, with its Sent, Drafts, Trash and Junk marked; your Role
there decides what you may do ([imap-conformance.md](imap-conformance.md), X3, N1). There are two ways in:

- **An app password for that Account alone**, which works in every client
  ([ADR 0072](adr/0072-an-app-password-scoped-to-one-shared-account-logs-in-as-it.md)). Create one whose `accountIds`
  is the Shared Account's id alone, as the JMAP Session lists it: `POST /account/app-passwords`
  ([admin-api.md](admin-api.md)), or an Operator's `cubby app-password create --user-id <your id> --account <id>`.
  The username is your own address and the password that app password. A scope of two or more Accounts without your
  own is refused: `This app password reaches neither the Personal Account nor exactly one Shared Account`.
- **A SASL authorization identity (authzid)** with AUTHENTICATE PLAIN, for a client that can send one: the authzid is
  the Shared Account's label (`team@example.com`), the username your own address and the password any app password
  that reaches the Account ([ADR 0071](adr/0071-an-imap-login-may-act-as-a-shared-account.md)). A refusal says `Not
  authorized to act as that account`: you hold no Grant there, or the authzid is not its label.

For SMTP submission the username is again your own address. A password for the Shared Account alone sends as its
addresses and no other; SMTP takes no authzid, so with that route log in to SMTP with an app password that reaches
the Account, as the neomutt setup below does.

The server files a copy of every message sent as the Shared Account's address in its Sent, so set such a client to
keep no Sent copy of its own, or there are two.

- **neomutt built with a SASL library**: `neomutt -v` lists `+sasl` (Cyrus) or `+gsasl` (GNU SASL, as Ubuntu's
  package is built). The library sends `imap_user` as the authzid and `imap_login` as who logs in. neomutt tries its
  own PLAIN first, which sends `imap_user` for both, so each connection begins with one `NO [AUTHENTICATIONFAILED]`
  before the library's PLAIN logs in; failures are counted per client address and username, here the label, so the
  login that follows is never held back. neomutt finds Drafts and Trash by `postponed` and `trash`, not by special
  use; set as below, they are the Shared Account's. mutt as Ubuntu packages it has no SASL library and cannot send
  an authzid. Run in the mutt checklist ([checklists/imap-mutt.md](checklists/imap-mutt.md), Shared Account).

  ```
  set folder = "imaps://imap.example.com:993/"
  set imap_user = "team@example.com"   # the authzid: the Shared Account's label
  set imap_login = "you@example.com"   # who logs in
  set from = "team@example.com"
  set smtp_url = "smtps://you@example.com@imap.example.com:465/"
  set record = ""                      # the server files the Sent copy
  set postponed = "+Drafts"
  set trash = "+Trash"
  set mail_check_recent = no
  ```

- **Thunderbird, Apple Mail, iOS Mail, Android clients and aerc** have no authzid setting: add the account with an
  app password for the Shared Account alone, as above. In Thunderbird, turn off the account's Copies & Folders
  "Place a copy in". Whether Apple Mail and iOS Mail can be kept from saving a Sent copy is not yet checked; if they
  cannot, each send is in the shared Sent twice.

### Over HTTPS only

- **Bulwark** ([bulwarkmail/webmail](https://github.com/bulwarkmail/webmail)), a JMAP web client you host yourself
  and point at the deployment's JMAP endpoint. It covers mail, contacts, calendars, shares and scheduled send. Its
  reschedule needs 1.17.0 or later. How to host Bulwark is outside this repository. Checklist:
  [Bulwark](checklists/bulwark.md).
- **Thunderbird over JMAP.** No Thunderbird channel ships JMAP yet (release 161, beta 162 and daily 164 checked on
  2026-12-04), so this is untested. Its checklist covers sign-in with the address (through `/.well-known/jmap`) or the
  canonical host, and push over the RFC 8887 WebSocket. Checklist: [Thunderbird JMAP](checklists/thunderbird.md).
- **Ltt.rs** (Android, JMAP). Finds the server from the address; push needs a UnifiedPush distributor such as ntfy.
  Not run for 0.1.0. Checklist: [Ltt.rs](checklists/ltt-rs.md).
- **aerc over JMAP.** aerc sends Email/query without a `limit`, so it lists only the newest 50 messages of a folder
  ([jmap-conformance.md](jmap-conformance.md), Q3). The conformance suite runs aerc over JMAP; it has no checklist.
- **macOS Calendar and Contacts.** Install the profile, or add an Other CalDAV (or CardDAV) account, type Automatic,
  with the address, the app password and the Domain as server address. File > New Calendar fails, since Cloudflare's
  edge answers MKCALENDAR with 501; make Calendars in a JMAP client. Recorded on a test deployment (macOS 27.2,
  2026-12-02): the account is not offered as Contacts' Default Account, and a list made in it has no Rename or
  Delete. Checklists: [Calendar](checklists/caldav-apple.md),
  [Contacts](checklists/carddav-apple.md).
- **iOS Calendar and Contacts.** Install the profile, or add a CalDAV (or CardDAV) account with the canonical host,
  `mail.example.com`, as server. The Domain as server does not work on iOS: it follows the well-known redirect, then
  sends its requests to the host typed, which serves no `/dav/` (iOS 27.2, 2026-12-03). iOS offers no Add Calendar
  and no Availability for a CalDAV account. Same checklists as macOS.

## When something fails

- Sign-in refused: the address is not one of the User's Personal Account Addresses, or the app password is
  revoked or mistyped. Over HTTPS, more than ten failed logins a minute from one IP address are answered 429 with
  `Retry-After: 60`.
- The client cannot reach 993 or 465: ask the Operator whether public IMAP and SMTP are on. While `mail.host` is
  set, the deployment probes it every five minutes and `cubby doctor` reports a port that fails.
- Autoconfig answers 404: `mail.host` is unset or both switches are off. Enter the settings above by hand.

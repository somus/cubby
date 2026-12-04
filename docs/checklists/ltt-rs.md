# Ltt.rs release checklist

Run against a test deployment ([docs/ops/test-deployment.md](../ops/test-deployment.md)) before each release. Ltt.rs
runs in an Android emulator and gets push through UnifiedPush. Note the Ltt.rs version, the UnifiedPush distributor,
the Cubby release and the date in the release's entry in [CHANGELOG.md](../../CHANGELOG.md), with any item that
failed.

## Before you start

- An Android emulator with Ltt.rs and a UnifiedPush distributor (for example ntfy) installed.
- A test User with a Personal Account on a `ready` Domain, and a Shared Account the User holds a Grant
  on.
- An app password for the User (`cubby app-password create <client> --user-id <id>`).

## Connect

- [ ] Sign in with the Primary Address and the app password; Ltt.rs finds the server from the Address
      (`/.well-known/jmap` on the Domain).
- [ ] A wrong password is refused with 401, and Ltt.rs shows a sign-in error rather than looping. The 401
      carries `WWW-Authenticate: Basic realm="cubby", Bearer realm="cubby"`.
- [ ] The Personal Account and the Shared Account both appear.

## Push

- [ ] Ltt.rs creates a `PushSubscription` through the distributor, and it becomes verified (the
      `verificationCode` is echoed back).
- [ ] With Ltt.rs in the background, a message delivered to the test Address raises a notification
      within a minute.
- [ ] After the emulator restarts, push still arrives (the subscription is renewed or recreated).

## Mail

- [ ] The Inbox lists messages; opening one shows its body and attachments.
- [ ] Flag, mark read and unread, archive and move to Trash; the change shows in a second client.
- [ ] Send a message from an Identity on the `ready` Domain, with an attachment; it arrives, and a copy
      is in Sent.
- [ ] Reply and forward keep the thread together.
- [ ] Search finds a message by a word in its subject.
- [ ] Mail in the Shared Account can be read, and written as the Grant's Role allows.

## Record

- [ ] Ltt.rs version, Android version, the UnifiedPush distributor and its version.

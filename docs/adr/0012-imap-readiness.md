# The store keeps the state a native IMAP layer needs, and IMAP waits for inbound TCP

Status: Partly superseded by ADR 0024, ADR 0033, ADR 0034 and ADR 0035 (decided 2026-10-13)

The title's "IMAP waits for inbound TCP" is superseded by [ADR 0034](0034-imap-runs-in-the-worker-holding-the-socket.md) (2026-10-25) and [ADR
0058](0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md) (2026-11-27). IMAP and SMTP submission run in the Worker's `connect()` handler, and
public clients reach it through a TLS relay.

JMAP ships first and IMAP comes later on the same store. So the store already records what IMAP4rev2 with CONDSTORE and QRESYNC needs, and a guard test keeps it true, rather than leaving IMAP to synthesise UIDs and MODSEQ later.

A synthesising layer was rejected. Stalwart's IMAP-to-JMAP proxy (archived, AGPL-3.0-only) maps JMAP ids to UIDs in a local cache and numbers observed state strings as an account-wide MODSEQ. So its UIDs reset when the cache is lost and it ignores the store's own.

The IMAP and SMTP submission phase waits on inbound TCP for Workers, in beta when this was decided (2026-10-13). Superseded for the transport by [ADR 0034](0034-imap-runs-in-the-worker-holding-the-socket.md) (2026-10-25): IMAP and SMTP submission run in the Worker's `connect()` handler, reached through a service binding, the WebSocket bridge or Spectrum.

## Decision

- The Change counter is IMAP MODSEQ. `emails.updatedChange` is the per-message MODSEQ. A Mailbox's HIGHESTMODSEQ is the maximum of `updatedChange` over its member Emails and of `changeId` over its Tombstones, derived at SELECT and cacheable on the Mailbox row later. Stored on the Mailbox row since [ADR 0035](0035-imap-mailbox-state.md) (2026-10-25).
- A Membership's `uid` is the IMAP UID. A new Membership takes its Mailbox's `uidNext`; moving or re-adding an Email allocates a new uid. `mailboxes.uidValidity` is the change id at the Mailbox's creation and never changes. Superseded in part by [ADR 0035](0035-imap-mailbox-state.md) (2026-10-25): it never changes within an Epoch, and a Restore raises it.
- `memberships.deleted` is IMAP `\Deleted` and is never a JMAP Keyword.
- Every Membership removal, whatever its cause, writes a Tombstone (mailboxId, uid, emailId, changeId). Tombstones serve IMAP only, as the VANISHED source for QRESYNC; JMAP never reads them. Superseded by [ADR 0033](0033-mailbox-shares-see-an-email-through-its-memberships.md) (2026-10-24): a sharee's Email and Thread changes over JMAP are read from them too.
- The Epoch feeds UIDVALIDITY after a restore ([ADR 0007](0007-state-strings-carry-an-epoch.md)).
- A later per-User `$seen` overlay is a `user_keywords` (userId, emailId, keyword) table that never changes the `emails` row ([ADR 0001](0001-account-access-model.md)). Superseded by [ADR 0024](0024-per-user-seen-overlay.md) (2026-10-21): `user_seen` holds a User's own `$seen`, 0 or 1, over the shared one. An Email's MODSEQ for a User also takes their row's change id.
- The Grant table may gain a `mailboxId` column for per-Mailbox rights.
- A virtual `\All` folder is computed by query, never stored ([ADR 0011](0011-no-stored-all-mail-mailbox.md)).

## Consequences

- `packages/store/src/invariants/invariants.ts` checks these rules: uids only increase and are never reused in a Mailbox, `uidValidity` never changes within an Epoch, the counter covers every Change, every expunge leaves a Tombstone. Read it before changing Membership, Change or Tombstone code.
- ~~Release gate before the IMAP phase begins: the Tier 2 guard tests pass with fresh seeds for 7 consecutive nights~~. Waived 2026-10-25 by the owner: the guard tests run with fresh seeds in every `test` gate, and the nightly schedule was removed on 2026-10-23.
- Dovecot ImapTest is the external suite for the IMAP phase.

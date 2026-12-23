# Grants are a JMAP type of their own, read by every member and changed by an admin

Status: Accepted (decided 2026-12-10)

Decided 2026-12-10 by the owner. Amends [ADR 0031](0031-objects-are-shared-per-collection-on-top-of-account-grants.md),
under which IMAP GETACL lists no Grant, and [ADR 0038](0038-imap-names-namespaces-labels-flattened-shares-and-slashes.md)'s
ACL views.

## Context

A Grant gives one User one Role over a whole Account (ADR 0001). Until now Grants were set and listed only through the
admin API (`/admin/grants`, `cubby grant`), which answers the Operator and an admin of the Account.

So no mail protocol could answer "who reaches this Account":

- a JMAP client such as Bulwark could not show a Shared Account's members;
- an MCP agent could not see or change them;
- IMAP GETACL left them out.

`docs/parity.md` listed it as the most blocking gap for shared mailboxes.

Grants live in the Directory. The Account's Durable Object never reads the Directory for authorization (ADR 0031), so
anything that lists or changes Grants is answered at the edge, as Principal/get is.

Three shapes were weighed:

- **Fold Grants into `shareWith`.** Every collection's `shareWith` would list the Account's Grant holders with their
  Role's rights. But `shareWith` is per collection and a Grant is the whole Account, so a client would show one change
  as many and could not write it. A `shareWith` patch naming a Grant holder would have to change their Grant, or a
  share, and either surprises. A Role also carries powers no collection right names (Identities, Sieve, submission,
  vacation, settings). JMAP conformance SH9 keeps `shareWith` to Object shares for these reasons.
- **RFC 9670 Principals.** A Principal describes a User or group and the Accounts it reaches (`accounts`), seen from
  the caller. It has no list of an Account's members and no Role, and a Shared Account is no Principal (ADR 0031). So
  the members of a Shared Account cannot be read from it, let alone changed.
- **A Cubby type of its own**, scoped to the Account the Grants give access to, with get, changes and set.

## Decision

- **`urn:cubby:ext:grants` names a `Grant` type**: Grant/get, Grant/changes and Grant/set, in the Session and as an
  empty account capability on every Account the caller holds a Role on. A Grant has `id`, `principalId` (the holder,
  by Principal id, as RFC 9670 Principal/get names Users), `role`, and read-only `email`, `name` and `isOwner`. A
  Personal Account's owner's implicit admin Grant, which the Directory does not store, is listed with the id `owner`
  and `isOwner: true`, and never changes.
- **Every member reads; only an admin writes.** Any Grant holder on the Account, a reader included, and a Personal
  Account's owner read its Grants. Creating one, changing its Role and destroying it need the admin Role on the
  Account, the owner's included, or the Operator with an unscoped credential, as `/admin/grants` allows. Anyone else's
  change is `forbidden` object by object. A sharee with Object shares alone sees no Grants: the capability is not on
  their view of the Account and the methods answer `accountNotSupportedByMethod`.
- **Writes are the admin API's.** The edge plans a Grant/set against the current list:
  - a create names a `principalId` and a `role` and nothing else;
  - an update names the `role` alone;
  - a Principal already holding a Grant is `alreadyExists`.

  The edge then runs each change as the caller through the Directory's admin entry: `POST`, `PATCH` and
  `DELETE /admin/grants`. So these are the same as for the admin API:
  - the checks (caps, a deleted User or Account, the owner's Grant);
  - the audit row;
  - the outbox effects that push the change to the Accounts and the grantee.

  A create names a Principal the caller may see under `principals.visibility`, as `shareWith` does.
- **No history.** The state is a hash of the list, and /changes knows only the current state, as for Principals
  (conformance SH2): a client reads Grant/get again on `cannotCalculateChanges`.
- **App passwords.** Grant/get and Grant/changes need `read`; Grant/set needs `manage` (ADR 0065). A read-only
  password's Grant/set is `accountReadOnly` (ADR 0056). A scoped password never writes as the Operator.
- **MCP** offers `list_grants` and `set_grant` over these methods, each only to a password whose Permissions cover it.
- **IMAP GETACL lists Grant holders**, read only, after the owner and before the other sharees. Each has the letters
  their MYRIGHTS would show on that Mailbox: their Role's, with any Mailbox share of theirs (ADR 0031's union), never
  `x` on a role Mailbox. SETACL and DELETEACL still write only Object shares: on a Grant holder's identifier they set
  that User's Mailbox share and leave the Grant as it is.

## Consequences

- A JMAP client or an agent can show and manage a Shared Account's members without the admin API. `cubby grant` and
  `/admin/grants` stay, for the Operator and for scripts.
- Every member learns who else holds a Grant on the Account and with which Role, under any `principals.visibility`.
  The Principal behind a `principalId` may still be one Principal/get does not show them.
- A Grant/set of several changes is not atomic: each runs as its own admin write, and a change whose request got no
  answer is `serverFail`, to be checked with Grant/get. The Directory's per-change transaction is what each change
  holds to.
- No StateChange carries the Grant type. A Grant change moves the Session state of those it touches, which tells their
  clients to read the Session. The other members see it on their next Grant/get.
- GETACL asks the Directory once more per call. It needs `a`, which only an admin holds, so it stays rare.

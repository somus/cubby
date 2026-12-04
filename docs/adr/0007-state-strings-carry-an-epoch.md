# State strings carry a restore epoch in front of the change id

Status: Accepted

Every JMAP state string is `<epoch>.<changeId>` rather than the bare change counter, because point-in-time recovery of a Durable Object rolls the counter backwards and a client holding a higher state would otherwise miss every change until the counter caught up. The restore procedure increments the epoch, and any state with a different epoch is answered with `cannotCalculateChanges`, forcing a clean resync. The same epoch will feed IMAP UIDVALIDITY on restore.

## Consequences

- A restored Account keeps the live object's Push hub registrations and posts every type's state to each registered hub from a job due at activation, which the alarm runs, so clients learn of the new Epoch at once and resync.
- A move copies the Epoch and the Change counter, so it changes no state string.

# The Directory is one Durable Object, read through a short isolate cache

Status: Accepted

Users, Accounts, Domains, Addresses, Grants and credentials live in a single Directory Durable Object rather than D1 or KV, because the data is small, admin writes must be transactional across entities, and the same SQLite tooling and point-in-time recovery serve the Account stores. Its cost, one extra hop on every request, is paid by a 60 s in-isolate cache of credential lookups, which means a revoked credential or Grant may keep working for up to a minute; inbound address lookups stay uncached because a stale miss would permanently reject mail. The operator pins the Directory's location at setup.

## Consequences

- One Directory object is live at a time, named by the Worker variable `DIRECTORY_NAME` (`directory` when unset). Only it runs jobs or answers calls; any other Directory object answers 503 `directoryNotLive`. The live Directory can be moved to a new object, for a new region or a restore, by a switch under a freeze ([Directory switch](../ops/directory-switch.md)); `DIRECTORY_LOCATION_HINT` places only an object its first call creates.
- Accepted race: mail resolved just before an Address moves lands in the old Account.

## Considered options

- D1 with read replicas: eventual consistency on replicas and a second storage engine.
- KV as an edge cache: up to 60 s lag on address moves and revocations anyway, plus a third engine.

# @cubby/jmap

The JMAP method layer for one Account over the synchronous `AccountStore` of `@cubby/store`. No HTTP,
authentication, Session or Directory: the Account Durable Object supplies those. Interpretations of and deviations
from the RFCs are in `docs/jmap-conformance.md`.

## Caller contract

The hooks, and what each method does without them, are JSDoc on `AccountBinding` and `BlobAccess` in
`src/core/types.ts`. Beyond those, the Account DO:

- runs each Account's asynchronous mutations, cancellations and blob GC one at a time in its operation gate, so an
  R2 deletion cannot race a new reference and a reservation release stays atomic with the local cancel;
- constructs `AccountStore(db, { databaseSize: () => ctx.storage.sql.databaseSize })` and writes the Directory
  settings with `store.writeSettings`; their `sendingDomains` (none by default) gate EmailSubmission/set;
- owns Directory Share-token registration and removal, and the R2 cleanup that follows a Share change.

## Tests

```sh
bunx vitest run --project fast packages/jmap
QC_RUNS=300 bunx vitest run --project fast packages/jmap/test/query-changes.test.ts
```

`test/query-changes.test.ts` replays random mutation sequences with a fixed seed (50 runs by default, `QC_RUNS` to
change) and checks, for each query shape, that the `/queryChanges` result applied to the old ids equals a fresh
query.

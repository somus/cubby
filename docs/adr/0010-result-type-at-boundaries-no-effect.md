# Protocol errors are Results at the boundaries; platform faults throw; no Effect

Status: Accepted

A function fails in one of two ways, and no function does both:

- A function that can fail in a way the JMAP protocol names returns a `Result` from `better-result`. Those ways are SetErrors, method errors, Sieve outcomes and per-recipient send status. The tagged error classes are defined once in the shared package.
- A function that can only fail by platform fault (R2, SQLite, a Durable Object call) throws.

We chose this over Effect for two reasons:

- Every store mutation runs inside `transactionSync`, which forbids the async fiber runtime Effect needs.
- Effect would wrap the Workers bindings without making the Durable Object constraints expressible.

`better-result` gives the useful parts with zero dependencies and stays synchronous where the store needs it. Those parts are tagged errors, generator composition, retry with backoff, and codecs across RPC and Queue boundaries. It is a young single-maintainer library, so only one module imports it directly and vendoring is the fallback.

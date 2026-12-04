## What changed

## How it was verified

<!-- The checks run, and anything run by hand against a deployment or a client. -->

## Checklist

Tick what applies; delete the rest (CONTRIBUTING.md, "What a change carries with it").

- [ ] The six checks pass (`check`, `typecheck`, `test`, `audit`, `dead-code`, `architecture`).
- [ ] Observable protocol behaviour: its item in `docs/<protocol>-conformance.md` is updated.
- [ ] A decision with a trade-off: a new ADR in `docs/adr/`, added to `docs/adr/README.md`.
- [ ] A change an Operator or a builder will notice: an entry under "Unreleased" in `CHANGELOG.md`.
- [ ] A change to what a route can do: its cell in `docs/parity.md`.
- [ ] A hot-path file (`AGENTS.md`): the before and after `perf-budgets` counts of every flow that moved are below.

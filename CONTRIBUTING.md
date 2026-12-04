# Contributing to Cubby

Pull requests are welcome. Cubby is alpha, so for anything larger than a fix, open an issue first and say what you
want to change: a decision with a trade-off needs an ADR, and the hot paths carry pinned work budgets.

Read the [README](README.md) for what Cubby is and where it is going, and [AGENTS.md](AGENTS.md) for the rules that
apply to a change: which files are hot paths, what to read before touching memberships, migrations or delivery, and
where each kind of fact is written down. Those rules apply to people as much as to coding agents.

## Set up

You need [Bun](https://bun.sh) at the version in `package.json` (`packageManager`) and Node at the version in
`.node-version`. Then:

```sh
bun install
bun run test:fast
```

Nothing needs a Cloudflare account: the Worker's tests run in workerd on your machine.

## Checks

Run these from the repository root before opening a pull request; CI runs the same six. Each fails with a non-zero
exit code, and that code, not the summary line, is the result.

```sh
bun run check          # formatting and lint (Ultracite); `bun run fix` applies what it can
bun run typecheck      # tsc in every package
bun run test           # every vitest project: fast, the workerd pools, then perf
bun run audit          # fallow audit of the changes against origin/main
bun run dead-code
bun run architecture   # the package boundaries in .fallowrc.jsonc
```

`typecheck`, `test` and `test:fast` first run `bun install --frozen-lockfile`, so a merge that changed a
dependency cannot leave `node_modules` stale. It takes some 15 ms when nothing changed, and fails when a
`package.json` asks for a package or version `bun.lock` does not have. Two test runs started at once in the same
worktree right after a lockfile change can race on `node_modules`; run `bun install` once first.

Vitest exits non-zero when a test file fails to load as well as when a test fails, so a missing module counts as a
failure; its summary reports the file under "Test Files", not "Tests".

## Tests

Tests live in each package's `test/` directory.

- `test/**/*.test.ts` run under Node in the `fast` project. `bun run test:fast` runs only these.
- `test/workerd/**` run inside workerd, through the `vitest.workers.config.ts` of the package.
- `*.perf.test.ts` form the `perf` project, which runs after all other projects have finished, one file at a time.
- `*.bench.ts` are benches, run by `bun run bench:all` and not by `bun run test`.
- `property.test.ts` in a parser package is its property test, which also counts the parser's work.

The per-test timeout is 30 s (5 minutes in perf), there only to stop a test that never ends.

A performance test asserts on counted work: statements, rows read or returned, bytes, calls, header bytes scanned.
Wall time is benchmark output only, never an assertion: inside a Durable Object `Date.now()` advances only across
I/O, so a regression in SQL or CPU work alone is invisible in time, and a loaded machine or CI runner cannot fail a
count.

## Performance budgets

`bun run test` includes `packages/worker/test/workerd/perf-budgets.test.ts`, which runs the hot paths in workerd
on fixed, seeded fixtures and counts their work: SQL statements, rows read, written and returned, the largest
row set one statement handed over, the string and blob bytes returned, R2 operations and bytes, and MIME header
bytes scanned. The counts are compared with `packages/worker/perf-budgets.json`: a number more than 5% above its pin
fails the test with a list of what grew; a number more than 5% below prints a hint to re-pin. The test itself takes
about 2 seconds, plus vitest and workerd startup.

A change to a hot-path file (the list is in [AGENTS.md](AGENTS.md)):

1. Run `bunx vitest run --project worker-workers perf-budgets` before and after the change.
2. Put the before and after counts of every flow that moved in the commit message or pull request description.

`bun run perf:pin` reruns the suite and rewrites the table. Review the table's diff like a conformance table: a
commit that changes it says in its message which flow moved, by how much, and why. Adding a flow means adding it to
the test and pinning.

The workerd benches (`*.bench.ts`, with `vitest.bench.config.ts` in `packages/store` and `packages/worker`) measure
the same paths at target scale. `bun run bench:all` runs them all at 250,000 Emails (about three minutes), writes
`.conformance/bench/<time>/results.json` with each case's median time and its counts, and compares them with
`packages/worker/bench-baseline.json`: a count more than 5% above the baseline exits non-zero; time more than 20%
and 10 ms above it only warns, as time depends on the machine. `bun run bench:all --update` makes the run the new
baseline; as with a re-pin, the commit says why.

## What a change carries with it

- **Observable protocol behaviour**: update the item in the matching `docs/<protocol>-conformance.md` in the same
  commit.
- **A decision with a trade-off**: a new ADR in `docs/adr/`, numbered next, added to
  [docs/adr/README.md](docs/adr/README.md).
- **A new domain term**: [CONTEXT.md](CONTEXT.md).
- **A change an Operator or a builder will notice**: an entry in the topmost section of [CHANGELOG.md](CHANGELOG.md),
  the release being prepared.
- **A change to what a route can do**: its cell in [docs/parity.md](docs/parity.md).

## Commits and pull requests

Small, focused commits in the style of `git log`: the subject names the area and states what is now true, for example
`worker: the calendar home answers free-busy-query`. Commit messages and pull request descriptions carry no
attribution to an AI tool.

A pull request says what changed and how it was verified. The six checks must pass.

## Releases

The version lives in the root `package.json`. A release is a pull request that sets the new version there and dates
that version's section in `CHANGELOG.md` (`## [0.2.0] - 2027-01-15`). Merging it is the release:
`.github/workflows/release.yml` sees a version with no tag, runs the checks, builds the `cubby` binaries and the relay
archive with `bun run build:release`, and publishes a GitHub Release, which creates the tag `v<version>` on the merged
commit. A version bump whose section is still `Unreleased` releases nothing. Pushing a `v<version>` tag by hand does
the same. The client checklists in `docs/checklists/` are run by hand against a test deployment before the release
pull request is merged.

## Security

Do not open a public issue for a vulnerability; see [SECURITY.md](SECURITY.md).

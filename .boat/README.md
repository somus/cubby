# Boat sandboxes for Cubby

A maintainer's PR can carry evidence from `boat-kit verify --pr <n>`; the client checklists in
`docs/checklists/` can be run in a sandbox too. boat-kit is a maintainer's tool, outside this repository; a
contributor without it relies on CI and the conformance suites (`packages/conformance/README.md`). Push first: the
sandboxes check the commit out from origin.

- **Snapshot.** `provision` installs the Bun and Node that CI pins (`package.json`, `.node-version`), aerc and meli
  built at the releases `packages/conformance/src/aerc.ts` and `meli/meli.ts` pin, neomutt, mutt, msmtp, swaks and
  tmux from Ubuntu, Thunderbird's current release from Mozilla, NSS's certutil, Bulwark Lite with its Chromium
  (`--fetch-bulwark`) and the jmap-client crate built.
- **Up.** `up` starts `bun run conformance --serve` on port 8443 (forwarded with IMAP on 1993 and submission on
  1465), writes the endpoints, the CA and the seeded credentials to `~/cubby-run/env`, and delivers the harness's four
  inbound messages to each User. Running it again starts over on fresh state.
- **Tests.** `test` runs the conformance suites a Mac run lacks or cannot start: aerc, meli (their pseudo-terminal
  sessions), bulwark, cubby-mcp, jmap-client and smtp, each one test in `tests/tests.json`, passed when its run
  matched `packages/conformance/expected/<suite>.json`. Arguments name others: `boat-kit verify --pr 12 smtp`.
- There is no `capture`: Cubby has no screens of its own to compare between the merge base and the head.

## The client checklists

`checklists/run [driver ...]` starts Cubby with `up`, runs each driver (all with no arguments), then prints each
checklist's Record text, also written to `~/cubby-run/checklists/<checklist>/record.md`. Each driver drives the
real client through its checklist against the local bridge and checks each step on the server over JMAP
(`checklists/cubby.ts`, which uses the harness's own helpers):

| Driver | Client | How |
| --- | --- | --- |
| `smtp-msmtp-mutt` | msmtp, neomutt, mutt | non-interactive sends, msmtp's `--debug` |
| `imap-mutt` | neomutt, mutt | in tmux, keys sent and screens read (`transcript.txt`) |
| `imap-aerc` | aerc | in tmux, commands through its IPC socket (`aerc :<command>`) |
| `imap-thunderbird`, `smtp-thunderbird` | Thunderbird | Marionette in the chrome context, through Thunderbird's own mail APIs (`checklists/tb/ops.js`); screenshots, and IMAP and SMTP protocol logs |
| `thunderbird` | Thunderbird over JMAP | records every step not run while the installed build has no JMAP |
| `bulwark` | Bulwark Lite | Playwright's headless Chromium through the harness's browser driver (`checklists/bulwark-ui.ts`): two Users in two browsers for read state, a second browser as the same User for contacts; scheduled sends checked in the send stub's output |
| `bulwark-invitations` | Bulwark Lite against the test deployment | not a sandbox driver: run from a maintainer's machine with the deployment's Operator profile (`.boat/checklists/bulwark-invitations <profile> <origin> <alice> <bob>`); alice and bob in two browsers on app passwords made for the run and revoked after, each iTIP message checked over JMAP |

A step a driver cannot drive reliably is recorded `not run` with its reason, never `pass`. Steps that need a public
host, real DNS or another provider's mailbox are `not run` too. The Android, Apple and scanner checklists need a
device or the owner.

`CUBBY_SYNC_COUNT` (default 10000) sizes the sync steps. The messages go in by Email/import (`checklists/bulk`),
since local delivery takes about a second a message; the import takes about 0.1 to 0.3 s a message.

Results go to `~/cubby-run/checklists/<checklist>/`: `result.json` (each step's section, title, status, detail and
evidence files), `record.md`, the step logs, and screenshots or the terminal transcript. `checklists/record.ts`
writes the Record text from the result files; with `--write` it also replaces each checklist's Record section in
`docs/checklists/`, for a real run only.

```sh
boat-kit start <branch>               # a sandbox from the snapshot: prepare, then up
boat ssh <id> 'cd ~/repo && .boat/checklists/run imap-mutt'
boat scp -r <id>:/home/user/cubby-run/checklists ./checklist-results
```

## The scenario

None: with no `capture`, `verify --scenario` has nothing to run. Name conformance suites as test arguments instead.

# Dependencies are MIT or Apache-2.0, and what no such library does is written in-house

Status: Accepted

Cubby is MIT-licensed and meant to be deployed by any Operator, so every dependency, and any code borrowed from another project, is MIT or Apache-2.0, and borrowed code is attributed. GPL code, AGPL included, is never used. Bun is the toolchain (workspaces, scripts, the CLI binary), never the runtime: the server runs on Workers.

## Decision

- Used (versions live in the root `package.json` catalog):
  - `postal-mime`: address parsing only; MIME is parsed in-house
  - `imapflow`: pull import ([ADR 0016](0016-import-bounds.md))
  - `hono`
  - `jose`: Access JWTs
  - `zod`
  - `tldts`
  - `fflate`: tests only, as backups are compressed by the runtime's `CompressionStream` since ADR 0050
  - `citty`: CLI
  - `@modelcontextprotocol/sdk`: the CLI's MCP server (ADR 0055)
  - `html-to-text`
  - `better-result` ([ADR 0010](0010-result-type-at-boundaries-no-effect.md))
  - `vitest` with the Workers pool
- Written in-house:
  - JMAP core
  - the Sieve interpreter
  - Web Push crypto
  - the naive Bayes classifier
  - a confusables table generated from Unicode data
  - MIME scanning and assembly
  - the CLI's mbox and Maildir export
  - the SQL helper and migrations
- Not used: Effect, ORMs, `neverthrow`, `@ladjs/naivebayes`, `confusables` and `email-addresses`.
- Sieve is in-house for two reasons (npm and crates.io searched 2026-10-13):
  - No JavaScript or TypeScript package parses and runs RFC 5228 Sieve against a message.
  - The one mature interpreter, Stalwart's `sieve-rs` (Rust, runs as WASM), is AGPL-3.0-only.
- No pre-trained spam model and no corpus is shipped or committed. TREC 2005 to 2007 permits research use only and forbids publishing "any material portion", which a Bayes token table would; Enron-Spam and the SpamAssassin public corpus carry no licence. Each Account's model starts empty and learns from its own Junk moves.
- No reputation feed is on by default (terms read 2026-10-13). Spamhaus DQS is free only for non-commercial small organisations under 100,000 queries a day, so each Operator registers their own key and Cubby never ships or proxies one. AbuseIPDB's free plan, Google Safe Browsing and the Spamhaus Intelligence API free tier are non-commercial or evaluation-only.

## Consequences

- `tldts` embeds the Public Suffix List, which is MPL-2.0: its notice stays in `packages/spam/THIRD_PARTY_NOTICES.md`.
- The JMAP conformance suites declare no licence; they run from a pinned checkout and are never vendored (`packages/conformance/README.md`). Ask their maintainers for a licence before the first release.

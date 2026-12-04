/**
 * `vi.waitFor` options for a condition a test reaches through workerd I/O: a Durable Object round
 * trip, a socket event, or a Durable Object's background work. Vitest's 1 s default is shorter than
 * one such round trip took in a full `bun run test` at load average 25 to 30 (2026-10-21); a waitFor
 * whose only check is still pending at its deadline fails with "Timed out in waitFor!". Like the
 * 30 s test timeout, this bound only stops a wait that never ends.
 */
export const IO_WAIT = { timeout: 10_000 };

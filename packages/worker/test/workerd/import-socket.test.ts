// The pull import's IMAP session in workerd, over `connect()` of `cloudflare:sockets` as the Worker
// runs it, against the fake server of the project's global setup (test/support/fake-imap-global.ts).
// Cleartext: TLS with certificate validation is the Dovecot test's (`bun run test:import-dovecot`).
import { connect } from "cloudflare:sockets";
import type { SocketsConnect } from "imapflow";
import { expect, inject, test } from "vitest";

import { imapSource } from "../../src/account/import/source";

const login = () =>
  imapSource(
    {
      host: "127.0.0.1",
      password: "p",
      port: inject("fakeImapPort"),
      username: "u",
    },
    { connect: connect as SocketsConnect, secure: false }
  );

test("a session lists, selects, searches and fetches over connect(), then logs out", async () => {
  const source = await login();
  expect(await source.folders()).toMatchObject([{ path: "INBOX" }]);
  expect(await source.open("INBOX")).toEqual({
    exists: 3,
    uidValidity: 7,
  });
  const uids = await source.uids(1, 3, 0);
  expect(uids).toEqual([1, 2, 3]);
  expect(await source.describe(uids)).toMatchObject([
    { subject: "Message 1", uid: 1 },
    { subject: "Message 2", uid: 2 },
    { subject: "Message 3", uid: 3 },
  ]);
  const bodies: string[] = [];
  for await (const body of source.bodies(uids)) {
    bodies.push(new TextDecoder().decode(body.source));
  }
  expect(bodies).toHaveLength(3);
  expect(bodies[2]).toContain("Body 3");
  // A streamed message's partial FETCHes: a range, then an empty answer past the end.
  const head = await source.chunk(1, 0, 16);
  expect(new TextDecoder().decode(head ?? undefined)).toBe("From: a@fake.tes");
  expect(await source.chunk(1, 10_000, 16)).toEqual(new Uint8Array());
  await source.close();
});

/** The fake server's open connections; with `idle`, once none is left. */
const connections = async (idle = false): Promise<string> => {
  const path = idle ? "idle" : "connections";
  const response = await fetch(
    `http://127.0.0.1:${inject("fakeImapControlPort")}/${path}`
  );
  return await response.text();
};

test("abort closes the connection at the server", async () => {
  expect(await connections(true)).toBe("0");
  const source = await login();
  expect(await connections()).toBe("1");
  source.abort();
  expect(await connections(true)).toBe("0");
  await expect(source.folders()).rejects.toThrow();
});

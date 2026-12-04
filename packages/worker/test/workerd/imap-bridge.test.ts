/// <reference types="@cloudflare/vitest-plugin/types" />
// The IMAP WebSocket bridge (src/imap/bridge.ts) in front of the Worker's connect(), reached here
// through SELF as the bridge's IMAP service binding.
import { createExecutionContext, env, SELF } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Env } from "../../src/env";
import bridge, { asserted } from "../../src/imap/bridge";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "bridge-marker";
bindings.IMAP_PREAMBLE_SECRET = "bridge-preamble";

const bridgeEnv = {
  IMAP: SELF,
  IMAP_BRIDGE_SECRET: "bridge-secret",
  IMAP_PREAMBLE_SECRET: "bridge-preamble",
};

const request = (headers: Record<string, string>) =>
  new Request("https://bridge.example/imap/bridge", { headers });

const upgrade = { authorization: "Bearer bridge-secret", upgrade: "websocket" };

test("the bridge refuses without its secret, a wrong bearer or an upgrade", async () => {
  const ctx = createExecutionContext();
  const off = {
    IMAP: bridgeEnv.IMAP,
    IMAP_PREAMBLE_SECRET: bridgeEnv.IMAP_PREAMBLE_SECRET,
  };
  const unset = await bridge.fetch(request(upgrade), off, ctx);
  expect(unset.status).toBe(404);
  const wrong = { ...upgrade, authorization: "Bearer other" };
  const refused = await bridge.fetch(request(wrong), bridgeEnv, ctx);
  expect(refused.status).toBe(401);
  const plain = { authorization: upgrade.authorization };
  const notUpgrade = await bridge.fetch(request(plain), bridgeEnv, ctx);
  expect(notUpgrade.status).toBe(426);
});

/** The first frame `connect()` answers after the relay's assertion `first`. */
const firstAnswer = async (first: Record<string, unknown>) => {
  const response = await bridge.fetch(
    request(upgrade),
    bridgeEnv,
    createExecutionContext()
  );
  expect(response.status).toBe(101);
  const socket = response.webSocket as WebSocket;
  socket.accept();
  socket.binaryType = "arraybuffer";
  // oxlint-disable-next-line promise/avoid-new -- settled by the first frame back
  const answer = new Promise<string>((resolve) => {
    socket.addEventListener("message", (event) => {
      resolve(
        typeof event.data === "string"
          ? event.data
          : new TextDecoder().decode(event.data as ArrayBuffer)
      );
    });
  });
  socket.send(JSON.stringify(first));
  const text = await answer;
  socket.close();
  return text;
};

test("frames after the relay's first are piped to connect() behind the preamble", async () => {
  // imap.enabled is off in this Directory, so the session's first line says so.
  expect(await firstAnswer({ remoteAddress: null, secure: true })).toMatch(
    /^\* BYE \[UNAVAILABLE\] /u
  );
});

test("a first frame naming submission reaches the SMTP session", async () => {
  // smtp.enabled is off too.
  expect(
    await firstAnswer({
      remoteAddress: null,
      secure: true,
      service: "submission",
    })
  ).toBe("421 4.3.2 Service not available\r\n");
});

test("a first frame that is not the relay's assertion closes the WebSocket", async () => {
  const response = await bridge.fetch(
    request(upgrade),
    bridgeEnv,
    createExecutionContext()
  );
  const socket = response.webSocket as WebSocket;
  socket.accept();
  socket.binaryType = "arraybuffer";
  // oxlint-disable-next-line promise/avoid-new -- settled by the close
  const closed = new Promise<number>((resolve) => {
    socket.addEventListener("close", (event) => resolve(event.code));
  });
  socket.send("a1 CAPABILITY\r\n");
  expect(await closed).toBe(1008);
});

/** `asserted` of a relay frame with `fields` beside its address and `secure`. */
const frame = (fields: Record<string, unknown>) =>
  asserted(
    JSON.stringify({ remoteAddress: "203.0.113.9", secure: true, ...fields })
  );

test("the first frame's certExpiresAt is optional, and passed on only as an integer", () => {
  expect(frame({ certExpiresAt: 1_796_070_308_000 })).toEqual({
    address: "imap:993",
    certExpiresAt: 1_796_070_308_000,
    remoteAddress: "203.0.113.9",
    secure: true,
  });
  expect(frame({})?.certExpiresAt).toBeNull();
  expect(frame({ certExpiresAt: "soon" })?.certExpiresAt).toBeNull();
  expect(frame({ certExpiresAt: 1.5 })?.certExpiresAt).toBeNull();
});

test("a first frame with the relay's certificate expiry reaches the session", async () => {
  expect(
    await firstAnswer({
      certExpiresAt: 1_796_070_308_000,
      remoteAddress: null,
      secure: true,
    })
  ).toMatch(/^\* BYE \[UNAVAILABLE\] /u);
});

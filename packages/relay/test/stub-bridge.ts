// A stand-in for the bridge Worker, run with Bun by relay.test.ts: it accepts `/imap/bridge` with
// the bearer `STUB_SECRET`, prints its port and then one JSON line per frame and close, echoes each
// byte frame back after "echo:", and answers "quit\r\n" with "bye\r\n" and a close.
const secret = process.env.STUB_SECRET;

const server = Bun.serve({
  fetch: (request, srv) => {
    const { pathname } = new URL(request.url);
    if (
      pathname !== "/imap/bridge" ||
      request.headers.get("authorization") !== `Bearer ${secret}`
    ) {
      return new Response(null, { status: 401 });
    }
    return srv.upgrade(request, { data: { first: true } })
      ? undefined
      : new Response(null, { status: 400 });
  },
  hostname: "127.0.0.1",
  port: 0,
  websocket: {
    close: () => {
      console.log(JSON.stringify({ closed: true }));
    },
    data: {} as { first: boolean },
    message: (ws, message) => {
      const text =
        typeof message === "string" ? message : message.toString("utf-8");
      if (ws.data.first) {
        ws.data.first = false;
        console.log(JSON.stringify({ first: JSON.parse(text) }));
        return;
      }
      console.log(JSON.stringify({ data: text }));
      if (text === "quit\r\n") {
        ws.send(new TextEncoder().encode("bye\r\n"));
        ws.close();
      } else {
        ws.send(new TextEncoder().encode(`echo:${text}`));
      }
    },
  },
});
console.log(JSON.stringify({ port: server.port }));

// The harness's two helper Workers for the local mail bridge (src/mail-bridge.ts writes their
// configs), one file because each is a few lines:
// - Beside Cubby and its bridge in Cubby's own `wrangler dev`, with SEND_EVENTS, a producer on
//   `cubby-dev-send-events`: `POST /send-event` queues its JSON body, as Email Sending's event
//   subscription would. That queue lives only in this `wrangler dev`.
// - In a second `wrangler dev`, the one the harness reaches: `/send-event` goes to EVENTS and every
//   other request to BRIDGE, both on Cubby's process through the dev registry. A service binding
//   across two `wrangler dev` processes forwards fetch, a WebSocket upgrade included, but not a
//   socket from `connect()` (wrangler 4.151, 2026-10-25), and `wrangler dev` serves only its first
//   config, so the bridge runs in Cubby's process and this Worker only fronts it.
const SEND_EVENT = "/send-event";

const queueEvent = async (request, env) => {
  if (
    new URL(request.url).pathname !== SEND_EVENT ||
    request.method !== "POST"
  ) {
    return new Response("Not found", { status: 404 });
  }
  await env.SEND_EVENTS.send(await request.json());
  return new Response(null, { status: 204 });
};

export default {
  fetch(request, env) {
    if (env.SEND_EVENTS) {
      return queueEvent(request, env);
    }
    const sendEvent = new URL(request.url).pathname === SEND_EVENT;
    return (sendEvent ? env.EVENTS : env.BRIDGE).fetch(request);
  },
};

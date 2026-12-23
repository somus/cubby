# Push connections live in a per-User hub, not in the Account store

Status: Accepted

A small Durable Object per User holds every push connection and Web Push subscription. It registers as a subscriber with each Account DO the User can reach, and Account DOs post a StateChange to registered hubs after every commit.

We chose this over holding sockets in the Account DO because a JMAP client opens one stream for all its Accounts, so fan-in has to happen somewhere. Putting it in the User's hub keeps the mail store free of socket handling, Web Push crypto and any knowledge of Users beyond subscriber ids.

The hub also runs the JMAP dispatcher for RFC 8887 request frames, so our client needs one connection for everything. The cost is one more DO class and a subscriber table and post-commit hook in every Account DO.

## Consequences

- Sockets use the WebSocket hibernation API, so an idle hub costs no duration. A deploy restarts every Durable Object and disconnects every WebSocket, hibernated or not (Cloudflare's WebSocket best practices, checked 2026-10-21); EventSource streams get the platform's 30 s; clients reconnect. An open EventSource response keeps the hub in memory.
- A socket carries one tag, `user:<id>`: the push types, more than ten, exceed the ten-tag cap, so each socket's type filter lives in its attachment.

## Platform facts

- Hibernation limits (Cloudflare docs, read 2026-10-13):
  - 10 tags of at most 256 characters per socket
  - a 16 KiB `serializeAttachment`
  - received messages up to 32 MiB
  - 32,768 sockets per object
  - `setWebSocketAutoResponse` strings up to 2,048 characters
- No limit is documented for sent WebSocket messages (checked 2026-10-14); workerd sent a 40 MiB frame locally. A send that threw after a Request's writes committed would answer an internal-failure `RequestError`, and a client retrying could repeat the writes; this is not handled further.
- Web Push fan-out from one invocation is bounded by 50 subrequests on Free and 6 connections waiting on headers at once, hence at most 16 subscriptions per User.

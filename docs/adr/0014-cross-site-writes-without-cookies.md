# Cross-site writes are refused by body type, Origin and Fetch Metadata, although no credential is a cookie

Status: Accepted

No credential is a cookie, and the first design concluded that Cubby needed no CSRF defence. The security review of 2026-10-14 found that wrong:

- A browser that has cached HTTP Basic credentials for the host attaches them to requests another site makes it send. Those are an HTML form post, `navigator.sendBeacon`, a `no-cors` fetch or a WebSocket upgrade.
- CORS stops only the reading of the answer, not the request.
- A `text/plain` form can carry valid JSON by padding the form's `=` into a dummy string.

So every path that changes state refuses what only ambient credentials could send, using signals a browser sets and a page cannot forge.

## Decision

- JMAP API, upload and WebSocket ticket POSTs: `POST /jmap/api` refuses any body not typed `application/json` (`notJSON`). All three answer 403 before reading the body when `Sec-Fetch-Mode` is present and is neither `cors` nor `same-origin`. A browser client sets `Authorization` itself, which makes its cross-origin request `cors`; non-browser clients send no Fetch Metadata.
- The ticket POST needs a Bearer credential, which a browser never caches, and its answer carries no `Access-Control-Allow-Credentials`.
- WebSocket: CORS does not apply, so an upgrade to `/jmap/ws` without a ticket answers 403 when its `Origin` is present and not the request's own. Browsers use the single-use ticket, taken from any origin.
- Downloads are not checked: they are GETs without effects, opened as links. They answer `Cross-Origin-Resource-Policy: same-origin`, so another site cannot embed one as an image or script. Public Share links stay embeddable.
- `/admin` and `/account/*` send no CORS headers. A write (any method but GET, HEAD, OPTIONS) whose `Origin` is not the request's own, or whose `Sec-Fetch-Site` is neither `same-origin` nor `none`, gets 403. A write body must be `application/json` (`notJSON` otherwise).
- `/admin` answers any internal `self-` resource as unknown (404), so an ordinary app password cannot reach the session-token-only `/account/*` resources through it.

## Consequences

- Browsers without Fetch Metadata (Safari before 16.4) leave the JMAP rules without their signal; nothing distinguishes their legitimate CORS requests from forged ones there, and only the body-type rule applies.
- A webview or native wrapper that sends its own `Origin` (`tauri://localhost`, `null`) is refused admin and account writes; no such client is specified.
- The CLI and other non-browser clients send no `Origin` and type their bodies, so they pass.
- Code: `packages/worker/src/http/app.ts` (`sameOriginWrites`, `SCRIPTED_MODES`), `packages/worker/src/admin/service.ts` (`self-` resources).

# Humans log in only through Cloudflare Access; machines use app passwords

Status: Accepted

The server stores no human passwords: our client's login endpoint sits behind a Cloudflare Access application, the Worker validates the Access JWT and maps its email claim to a User's linked external identity, then issues a session token. Third-party JMAP clients and software agents authenticate with server-generated app passwords over Basic or Bearer, because those clients cannot complete an Access flow and the API host therefore cannot sit behind Access. We accepted that every operator must configure a Zero Trust application in exchange for never building password hashing, second factors, lockout or recovery, and for getting passkeys and SSO from the identity provider.

## Consequences

- A User needs an `externalIdentity` to log in to the client; it defaults to the primary Address and is set by the operator.
- A broken Access configuration cannot lock the operator out of administration, since the CLI uses an app password.
- Throttling is a per-IP rate limit on 401s only; there is no per-User lockout because nothing guessable is stored per User.

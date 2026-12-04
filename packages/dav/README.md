# @cubby/dav

The wire format of CalDAV and CardDAV, as [ADR 0061](../../docs/adr/0061-caldav-and-carddav-convert-the-stored-json-on-every-read.md)
places it: a bounded, namespace-aware XML parser, the readers that turn a request body into a typed request, the
multistatus writer, and the registry of the properties each kind of resource answers. It is a pure library: no I/O,
no clock reads, no Workers APIs; it type-checks against the Workers types only for the platform globals `TextEncoder`
and `TextDecoder`. What a property's value is, which resource an href names and who may change what are the Worker's
and the Account's.

## Reading a body

`parseXml` takes the body's bytes and returns its root element or a refusal; the readers (`readPropfind`,
`readProppatch`, `readMkcalendar`, `readReport`) take that root, or null for an empty body where the method allows
one. Every refusal is a tagged error, answered as:

- `davLimitExceeded`: 413. The body passed 1 MiB, 32 levels or 10,000 elements, or a multiget named more than 1,000
  hrefs (`LIMITS`). A body over 1 MiB is refused before it is decoded, so the Worker may stop reading it there.
- `malformedXml` and `invalidDavRequest`: 400.
- `failedPrecondition`: 403 with `writeDavError(condition)` as the body.

The parser keeps no prefixes: names are (namespace, local name) pairs, compared with `clark` keys. Readers return
hrefs as sent, trimmed and percent-encoded; resolving one to a resource is the Worker's.

## Writing a multistatus

`writeMultistatus` takes each response's href as a decoded path and percent-encodes it; a property's element is its
value (`element` builds one), empty for a name, a 404 or a refusal. Properties are grouped into one propstat per
status in the order statuses first appear. A sync-collection stopped at its limit ends with `truncatedResponse` for
the collection and the token to continue from.

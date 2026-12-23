# Email push is read by the Push hub after delivery, not built in the delivery

Status: Accepted (decided 2026-10-23)

JMAP Email Delivery Push (draft-ietf-jmap-emailpush-03) lets a PushSubscription ask, per Account, for an EmailPush
object whenever a new message matching a filter arrives, carrying chosen Email properties. The filter and the
properties are those of Email/query and Email/get, and the Email is read as the subscription's User sees it (their own
`$seen`, ADR 0024). The subscriptions live in the User's Push hub (ADR 0008); the Emails live in the Account. Decided
2026-10-23 with the owner's approval of the slice.

## Decision

- The Account knows nothing of subscriptions. Inbound delivery notes the ids of the Emails it stored, in memory, and
  the next StateChange post to the hubs carries them (`AccountStateChange.delivered`). No statement is added to a
  delivery, whatever the subscriptions.
- A hub keeps the ids only for an Account some verified subscription asks email push of, a set it holds in memory
  until a subscription is written. It reads its subscriptions for that once after waking, at the first delivery, and
  reads its kept ids only in a round after it kept some.
- After each delivery round has queued its StateChange posts and started them, an email push round runs off that
  chain, one after another. It calls the Account once per Account (`AccountRpc.emailPush`) with every distinct config,
  and waits at most 10 s for the answer.
- The Account decides each filter over the delivered ids alone (`emailsMatching`), and reads them with one Email/get
  per config, as the User. `emailsMatching` is the header scan's evaluator over those rows. A full-text condition
  probes the index at each row, `rowid = e.id`, rather than reading every match in the Account.
- The hub packs the results into EmailPush posts per subscription.
- Batching (§3): Emails that arrive while a subscription's EmailPush post waits, in flight or in backoff, join it while
  it fits one Web Push message (3,993 bytes of JSON). Past that they start a new post, at most 8 waiting per
  subscription. An Email too large alone keeps its properties in the config's order, each left out when it would pass
  the limit (§3).
- A subscription without `keys` posts in the clear to its push service. So its configs may name only properties that
  say which Email arrived, not what it says: `id`, `threadId`, `mailboxIds`, `keywords`, `receivedAt` and `size`. Any
  other is `invalidProperties` on create and update; `keys` cannot change after create. Decided by the owner,
  2026-10-23. Bulwark's relay subscribes without keys and asks for `id` and `threadId`.

## Pulled by the hub, not pushed by the Account

Building the objects in the delivery would need each subscription's configs in every Account it names:

- a new table or column (a migration)
- a re-registration whenever a config changes
- a filter run inside the delivery's operation for every subscription

Pulling keeps configs where subscriptions already are, needs no Account migration, and costs a delivery nothing when
no subscription asks.

The cost is one Account call per delivery round per Account with email push, and the filter is decided a moment after
the commit rather than in it. An Email read, moved or destroyed in between is seen as it is then, and one destroyed is
not pushed.

## Consequences

- A failed, refused or timed-out Account call drops that round's Emails for email push (counted as
  `pushAccountFailures`, `emailPush`). The EmailDelivery StateChange still reaches subscriptions that ask for it, and a
  hung Account delays no StateChange.
- Delivered ids are lost, with no EmailPush for them, in the other ways a StateChange's are:
  - an Account evicted between the commit and its post to the hub
  - a post to the hub that fails or times out
  - a delivery repeated under its recorded delivery id after a crash, which reports the recorded outcome and notes
    nothing
- A hub holds at most 256 delivered ids per Account between rounds, the newest.
- EventSource and WebSocket connections carry no EmailPush: the draft extends only the PushSubscription.
